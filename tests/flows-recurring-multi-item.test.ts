import { beforeEach, describe, expect, it, vi } from "vitest";

import { GroupBookingConflictError } from "@bcc/scheduler/scheduler/errors";

import { createFakeDb, type FakeDb, type Row } from "./helpers/fake-db";

// P6.7 — CROSS-SCREEN FLOW: ONE submission of the Add Reservation form that is
// BOTH multi-item AND recurring, driven all the way through the race-safe
// commit path of docs/ADMIN_APP_SPEC.md §8 ("Writing to the calendar (race
// safety)"):
//
//   1. acquire the per-item advisory lock for every DISTINCT item, in stable
//      slug order (ascending) — deadlock avoidance between concurrent writers;
//   2. re-check buffered-window capacity for EVERY (item × occurrence) pair;
//   3. insert only if every single window has room — otherwise all-or-nothing:
//      the transaction rolls back and NOTHING is written.
//
// tests/add-reservation-action.test.ts covers multi-item and recurrence
// separately with a hand-routed `txQuery`; tests/recurrence.test.ts covers the
// expansion maths. What is missing — and what this file adds — is the two
// composed in one call against a store that actually keeps rows, so the
// all-or-nothing claim is checked by looking at the committed state after a
// conflict rather than by counting mock calls. ./helpers/fake-db models
// rollback for real: writes are staged on a clone and discarded on a throw.

const { db, requireScheduler, revalidatePath, redirect, RedirectSignal } = vi.hoisted(
  () => {
    class RedirectSignal extends Error {
      digest: string;
      constructor(path: string) {
        super(`NEXT_REDIRECT;${path}`);
        this.digest = `NEXT_REDIRECT;replace;${path};307;`;
      }
    }
    const db: { current: FakeDb | null } = { current: null };
    return {
      db,
      requireScheduler: vi.fn(async () => ({
        uid: "uid-sched",
        email: "sched@bachmancc.org",
        role: "scheduler" as const,
      })),
      revalidatePath: vi.fn(),
      redirect: vi.fn((path: string) => {
        throw new RedirectSignal(path);
      }),
      RedirectSignal,
    };
  },
);

vi.mock("@/lib/db", () => ({
  getPool: () => db.current!.getPool(),
  withTransaction: <T>(fn: (client: { query: unknown }) => Promise<T>) =>
    db.current!.withTransaction(fn as never),
}));
vi.mock("@/lib/auth/guards", () => ({
  requireScheduler,
  requireAdmin: requireScheduler,
}));
vi.mock("next/cache", () => ({ revalidatePath }));
vi.mock("next/navigation", () => ({ redirect }));

import { createReservationAction } from "@/app/reservations/new/actions";
import { initialCreateReservationState } from "@/app/reservations/new/types";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** A minimal `items` row, in the shared storefront shape (spec §4). */
function itemRow(
  slug: string,
  over: { total_stock?: number; buffer_minutes?: number } = {},
): Row {
  return {
    id: `item-${slug}`,
    slug,
    name: slug,
    type: "fungible",
    total_stock: over.total_stock ?? 10,
    active: true,
    short_description: null,
    long_description: null,
    highlights: null,
    image: null,
    pricing_unit: "hour",
    min_minutes: null,
    max_minutes: null,
    buffer_minutes: over.buffer_minutes ?? 0,
    lead_hours: 0,
    horizon_days: 365,
    available_hours: null,
    resource_id: null,
    sort_order: 0,
    updated_at: new Date("2026-07-01T00:00:00.000Z"),
  };
}

const ITEMS = [
  itemRow("auditorium", { total_stock: 1 }),
  itemRow("chairs", { total_stock: 10 }),
  itemRow("tent", { total_stock: 1, buffer_minutes: 30 }),
];

// Weekly × 3 from Wed 2026-08-05, 09:00–12:00 Eastern (EDT = UTC-4).
const OCCURRENCES = ["2026-08-05", "2026-08-12", "2026-08-19"];
const startISO = (date: string) => `${date}T13:00:00.000Z`;
const endISO = (date: string) => `${date}T16:00:00.000Z`;

// Line items are submitted in deliberately NON-alphabetical order so "locks in
// stable slug order" is a real assertion and not an accident of the payload.
const RECURRING_MULTI_ITEM_FORM = {
  date: "2026-08-05",
  startMinute: "09:00",
  endMinute: "12:00",
  title: "Wednesday night youth",
  contactName: "Pat Staff",
  "line-0-itemSlug": "tent",
  "line-0-quantity": "1",
  "line-1-itemSlug": "chairs",
  "line-1-quantity": "5",
  "line-2-itemSlug": "auditorium",
  "line-2-quantity": "1",
  recurring: "on",
  "recurrence-freq": "weekly",
  "recurrence-interval": "1",
  "recurrence-endMode": "count",
  "recurrence-count": "3",
};

function form(fields: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) {
    if (Array.isArray(v)) v.forEach((x) => fd.append(k, x));
    else fd.set(k, v);
  }
  return fd;
}

/** A pre-existing booking that eats capacity for one (item × occurrence). */
function blockerRow(slug: string, date: string, quantity: number): Row {
  return {
    id: `resv-blocker-${slug}-${date}`,
    item_id: `item-${slug}`,
    quantity,
    start_at: new Date(startISO(date)),
    end_at: new Date(endISO(date)),
    status: "block",
    order_id: null,
    customer_email: null,
    customer_name: null,
    customer_phone: null,
    notes: null,
    group_id: null,
    series_id: null,
    created_at: new Date("2026-07-01T00:00:00.000Z"),
  };
}

async function expectRedirect(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof RedirectSignal) return err.message.replace("NEXT_REDIRECT;", "");
    throw err;
  }
  throw new Error("expected the action to redirect, but it returned normally");
}

/** Every buffered capacity re-check, as `${itemId}|${bufStart}|${bufEnd}`. */
function capacityChecks(d: FakeDb): string[] {
  return d
    .matching("SUM(quantity)")
    .map((c) => `${String(c.params[0])}|${String(c.params[1])}|${String(c.params[2])}`);
}

beforeEach(() => {
  db.current = createFakeDb({ items: structuredClone(ITEMS) });
  revalidatePath.mockClear();
  redirect.mockClear();
  requireScheduler.mockClear();
});

describe("flow: recurring + multi-item booking (spec §8)", () => {
  it("locks every distinct item once, in stable slug order, before any check or insert", async () => {
    const d = db.current!;

    expect(
      await expectRedirect(
        createReservationAction(
          initialCreateReservationState,
          form(RECURRING_MULTI_ITEM_FORM),
        ),
      ),
    ).toBe("/calendar");

    // Submitted as tent, chairs, auditorium across 3 occurrences (9 lines) —
    // locked as 3 distinct slugs, ascending, exactly once each.
    expect(d.locks).toEqual(["auditorium", "chairs", "tent"]);

    // Ordering: every lock precedes every capacity re-check, which precedes
    // every insert (spec §8: lock → re-check → insert).
    const classify = (s: string): "lock" | "check" | "insert" | null => {
      if (s.includes("pg_advisory_xact_lock")) return "lock";
      if (s.includes("SUM(quantity)")) return "check";
      if (s.startsWith("INSERT INTO reservations (")) return "insert";
      return null;
    };
    const kinds = d
      .sql()
      .map(classify)
      .filter((k): k is "lock" | "check" | "insert" => k !== null);
    expect(kinds.lastIndexOf("lock")).toBeLessThan(kinds.indexOf("check"));
    expect(kinds.lastIndexOf("check")).toBeLessThan(kinds.indexOf("insert"));
  });

  it("re-checks buffered capacity for EVERY (item × occurrence) window", async () => {
    const d = db.current!;

    await expectRedirect(
      createReservationAction(
        initialCreateReservationState,
        form(RECURRING_MULTI_ITEM_FORM),
      ),
    );

    // 3 items × 3 occurrences = 9 windows, each widened by that item's
    // buffer_minutes (tent = 30, the others 0).
    const shift = (iso: string, minutes: number) =>
      new Date(new Date(iso).getTime() + minutes * 60_000).toISOString();
    const expected = OCCURRENCES.flatMap((date) => [
      `item-auditorium|${startISO(date)}|${endISO(date)}`,
      `item-chairs|${startISO(date)}|${endISO(date)}`,
      `item-tent|${shift(startISO(date), -30)}|${shift(endISO(date), 30)}`,
    ]);

    expect(capacityChecks(d)).toHaveLength(9);
    expect([...capacityChecks(d)].sort()).toEqual([...expected].sort());
  });

  it("commits the series, one group per occurrence, and every line, atomically", async () => {
    const d = db.current!;

    await expectRedirect(
      createReservationAction(
        initialCreateReservationState,
        form(RECURRING_MULTI_ITEM_FORM),
      ),
    );

    expect(d.commits).toBe(1);
    expect(d.rollbacks).toBe(0);

    // One series row carrying the rule.
    expect(d.tables.reservation_series).toHaveLength(1);
    const series = d.tables.reservation_series[0];
    expect(series).toMatchObject({
      freq: "weekly",
      interval: 1,
      starts_on: "2026-08-05",
      count: 3,
      created_by: "uid-sched",
    });

    // One group per occurrence, each anchored at that occurrence's start.
    expect(d.tables.reservation_groups).toHaveLength(3);
    expect(d.tables.reservation_groups.map((g) => g.occurrence_at)).toEqual(
      OCCURRENCES.map(startISO),
    );
    expect(d.tables.reservation_groups.every((g) => g.series_id === series.id)).toBe(true);

    // 3 lines × 3 occurrences = 9 reservation rows, all linked to the series
    // and to their own occurrence's group.
    expect(d.tables.reservations).toHaveLength(9);
    expect(d.tables.reservations.every((r) => r.series_id === series.id)).toBe(true);
    for (const group of d.tables.reservation_groups) {
      const lines = d.tables.reservations.filter((r) => r.group_id === group.id);
      expect(lines.map((l) => l.item_id).sort()).toEqual([
        "item-auditorium",
        "item-chairs",
        "item-tent",
      ]);
      expect(lines.every((l) => l.status === "block")).toBe(true);
    }
    expect(
      d.tables.reservations.filter((r) => r.item_id === "item-chairs")[0].quantity,
    ).toBe(5);

    // One audit row for the whole booking, inside the same transaction.
    expect(d.tables.admin_audit_log).toHaveLength(1);
    expect(d.tables.admin_audit_log[0]).toMatchObject({
      action: "reservation.create",
      entity: "reservation_groups",
      entity_id: series.id,
    });
    expect(d.tables.admin_audit_log[0].detail).toMatchObject({
      after: { recurring: true, occurrences: OCCURRENCES, reservationCount: 9 },
    });
  });

  it("rolls the ENTIRE booking back when a single (item × occurrence) has no capacity", async () => {
    // The auditorium (stock 1) is already taken on the SECOND occurrence only.
    // Occurrences 1 and 3 have room for everything — none of them may commit.
    db.current = createFakeDb({
      items: structuredClone(ITEMS),
      reservations: [blockerRow("auditorium", "2026-08-12", 1)],
    });
    const d = db.current;

    const result = await createReservationAction(
      initialCreateReservationState,
      form(RECURRING_MULTI_ITEM_FORM),
    );

    expect(result.status).toBe("error");
    expect(result.message).toContain("Nothing was booked.");
    expect(result.conflicts).toEqual([
      { itemSlug: "auditorium", date: "2026-08-12", requested: 1, available: 0 },
    ]);

    // All-or-nothing: the transaction rolled back, so the series row, all three
    // groups, all nine reservation rows AND the audit row are gone — even the
    // two occurrences that had capacity.
    expect(d.rollbacks).toBe(1);
    expect(d.commits).toBe(0);
    expect(d.tables.reservation_series).toEqual([]);
    expect(d.tables.reservation_groups).toEqual([]);
    expect(d.tables.admin_audit_log).toEqual([]);
    expect(d.tables.reservations.map((r) => r.id)).toEqual([
      "resv-blocker-auditorium-2026-08-12",
    ]);

    // It still locked and checked everything first — the failure is decided
    // after all 9 windows are examined, not on first sight of trouble.
    expect(d.locks).toEqual(["auditorium", "chairs", "tent"]);
    expect(capacityChecks(d)).toHaveLength(9);
  });

  it("reports EVERY failing (item × occurrence), not just the first", async () => {
    db.current = createFakeDb({
      items: structuredClone(ITEMS),
      reservations: [
        blockerRow("auditorium", "2026-08-12", 1),
        blockerRow("tent", "2026-08-19", 1),
        blockerRow("chairs", "2026-08-05", 8), // 8 + 5 > 10
      ],
    });
    const d = db.current;

    const result = await createReservationAction(
      initialCreateReservationState,
      form(RECURRING_MULTI_ITEM_FORM),
    );

    expect(result.status).toBe("error");
    expect(
      result.conflicts?.map((c) => `${c.itemSlug}@${c.date}`).sort(),
    ).toEqual([
      "auditorium@2026-08-12",
      "chairs@2026-08-05",
      "tent@2026-08-19",
    ]);
    expect(result.conflicts?.find((c) => c.itemSlug === "chairs")).toMatchObject({
      requested: 5,
      available: 2,
    });
    expect(d.commits).toBe(0);
    expect(d.tables.reservation_groups).toEqual([]);
  });

  it("surfaces the all-or-nothing failure as GroupBookingConflictError from the engine", async () => {
    // Guards the taxonomy the action branches on: the shared @bcc/scheduler
    // error type, not a generic Error. (If this degraded to a plain Error the
    // action would show "Please try again" instead of the conflict lines.)
    db.current = createFakeDb({
      items: structuredClone(ITEMS),
      reservations: [blockerRow("auditorium", "2026-08-05", 1)],
    });
    const d = db.current;

    const { scheduler } = await import("@/lib/scheduler/client");
    const err = await d
      .withTransaction((client) =>
        scheduler.createBooking(
          {
            createdBy: "uid-sched",
            groups: [
              {
                occurrenceKey: "2026-08-05",
                occurrenceAt: startISO("2026-08-05"),
                lines: [
                  {
                    itemSlug: "auditorium",
                    quantity: 1,
                    startISO: startISO("2026-08-05"),
                    endISO: endISO("2026-08-05"),
                  },
                ],
              },
            ],
          },
          client as never,
        ),
      )
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GroupBookingConflictError);
    expect((err as GroupBookingConflictError).failures).toEqual([
      {
        itemSlug: "auditorium",
        occurrenceKey: "2026-08-05",
        startISO: startISO("2026-08-05"),
        endISO: endISO("2026-08-05"),
        requested: 1,
        available: 0,
      },
    ]);
    expect(d.rollbacks).toBe(1);
  });
});
