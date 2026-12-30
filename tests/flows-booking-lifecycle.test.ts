import { beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeDb, type FakeDb } from "./helpers/fake-db";

// P6.7 — CROSS-SCREEN FLOW: create a product → price it → book it → cancel it.
//
// Every other action test in tests/ mocks the repository layer and exercises ONE
// action in isolation. This file does the opposite: it mocks only the lowest
// seam (`@/lib/db`) with an in-memory Postgres emulation (./helpers/fake-db) and
// then chains four actions from FOUR different screens in one sequence, exactly
// as a staff member would walk the app:
//
//   app/products/actions.ts   createProductAction
//   app/prices/actions.ts     createPriceAction
//   app/reservations/new/actions.ts        createReservationAction
//   app/reservations/[groupId]/actions.ts  deleteReservationAction
//
// Because real rows are stored, "state threads between steps" is a claim about
// data, not about mock call arguments: step N+1 is handed the id step N
// generated, and it finds the row step N wrote.
//
// Conventions asserted along the way (CLAUDE.md):
//   • money is integer cents — "125.00" must land as 12500, never a float;
//   • the audit log gets a row for EVERY mutation, on the mutation's own txn
//     client (spec §5, CLAUDE.md "Write to admin_audit_log on every mutation");
//   • "deactivate, don't delete" — cancelling a booking sets status='cancelled'
//     and never issues a DELETE against `reservations`.

const { db, requireAdmin, requireScheduler, revalidatePath, redirect, RedirectSignal } =
  vi.hoisted(() => {
    class RedirectSignal extends Error {
      digest: string;
      constructor(path: string) {
        super(`NEXT_REDIRECT;${path}`);
        this.digest = `NEXT_REDIRECT;replace;${path};307;`;
      }
    }
    // Mutable holder so each test can install a fresh fake DB.
    const db: { current: FakeDb | null } = { current: null };
    return {
      db,
      requireAdmin: vi.fn(async () => ({
        uid: "uid-admin",
        email: "admin@bachmancc.org",
        role: "admin" as const,
      })),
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
  });

vi.mock("@/lib/db", () => ({
  getPool: () => db.current!.getPool(),
  withTransaction: <T>(fn: (client: { query: unknown }) => Promise<T>) =>
    db.current!.withTransaction(fn as never),
}));
vi.mock("@/lib/auth/guards", () => ({ requireAdmin, requireScheduler }));
vi.mock("next/cache", () => ({ revalidatePath }));
vi.mock("next/navigation", () => ({ redirect }));

import { createPriceAction } from "@/app/prices/actions";
import { initialPriceActionState } from "@/app/prices/state";
import { createProductAction } from "@/app/products/actions";
import { initialProductsActionState } from "@/app/products/state";
import { deleteReservationAction } from "@/app/reservations/[groupId]/actions";
import { initialEditReservationState } from "@/app/reservations/[groupId]/types";
import { createReservationAction } from "@/app/reservations/new/actions";
import { initialCreateReservationState } from "@/app/reservations/new/types";

function form(fields: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) {
    if (Array.isArray(v)) v.forEach((x) => fd.append(k, x));
    else fd.set(k, v);
  }
  return fd;
}

/** The Add Product form's payload for a bookable, in-stock room. */
const PRODUCT_FORM = {
  slug: "party-room",
  name: "Party Room",
  type: "fungible",
  totalStock: "2",
  active: "on",
  pricingUnit: "hour",
  basePrice: "125.00", // → 12500 integer cents
  bufferMinutes: "0",
  sortOrder: "10",
};

/** A weekend override rate for the SAME item (scope=custom, all hours). */
const weekendPriceForm = (itemId: string) => ({
  itemId,
  price: "175.50", // → 17550 integer cents
  priority: "10",
  label: "Weekend rate",
  scope: "custom",
  days: ["0", "6"],
  allHours: "on",
  startMinute: "",
  endMinute: "",
});

/** The Add Reservation form for the product created above. P11.9: one shared window. */
const BOOKING_FORM = {
  date: "2026-08-05",
  startMinute: "09:00",
  endMinute: "12:00",
  title: "Youth group",
  contactName: "Pat Staff",
  contactEmail: "pat@bachmancc.org",
  "line-0-itemSlug": "party-room",
  "line-0-quantity": "1",
};

/** Run an action that ends in redirect(), returning the redirect target. */
async function expectRedirect(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof RedirectSignal) return err.message.replace("NEXT_REDIRECT;", "");
    throw err;
  }
  throw new Error("expected the action to redirect, but it returned normally");
}

const auditActions = (d: FakeDb) => d.tables.admin_audit_log.map((r) => r.action);

beforeEach(() => {
  db.current = createFakeDb();
  revalidatePath.mockClear();
  redirect.mockClear();
  requireAdmin.mockClear();
  requireScheduler.mockClear();
});

describe("flow: create product → price it → book it → cancel it", () => {
  it("threads the generated ids between screens and audits every step", async () => {
    const d = db.current!;

    // ---------------------------------------------------------------------
    // Step 1 (app/products) — create the product + its all-days base price.
    // ---------------------------------------------------------------------
    const created = await createProductAction(initialProductsActionState, form(PRODUCT_FORM));
    expect(created.status, JSON.stringify(created)).toBe("success");

    expect(d.tables.items).toHaveLength(1);
    const item = d.tables.items[0];
    expect(item.slug).toBe("party-room");
    expect(item.active).toBe(true);
    // The id the action REPORTS is the id actually written — this is the value
    // the rest of the flow is driven by.
    expect(created.itemId).toBe(item.id);

    // Integer cents, no floats (CLAUDE.md).
    expect(d.tables.item_prices).toHaveLength(1);
    expect(d.tables.item_prices[0]).toMatchObject({
      item_id: item.id,
      price_cents: 12500,
      days_of_week: null,
      start_minute: null,
      end_minute: null,
    });
    expect(Number.isInteger(d.tables.item_prices[0].price_cents)).toBe(true);

    // ---------------------------------------------------------------------
    // Step 2 (app/prices) — add a weekend override to the id from step 1.
    // ---------------------------------------------------------------------
    const priced = await createPriceAction(
      initialPriceActionState,
      form(weekendPriceForm(created.itemId as string)),
    );
    expect(priced.status, JSON.stringify(priced)).toBe("success");

    expect(d.tables.item_prices).toHaveLength(2);
    const override = d.tables.item_prices[1];
    expect(override.item_id).toBe(item.id); // threaded from step 1
    expect(override.price_cents).toBe(17550);
    expect(override.days_of_week).toEqual([0, 6]);

    // ---------------------------------------------------------------------
    // Step 3 (app/reservations/new) — book the item created in step 1. The
    // action resolves the slug against the ACTIVE catalog, so this only works
    // because step 1 really inserted an active row.
    // ---------------------------------------------------------------------
    expect(await expectRedirect(
      createReservationAction(initialCreateReservationState, form(BOOKING_FORM)),
    )).toBe("/calendar");

    expect(d.tables.reservation_groups).toHaveLength(1);
    const group = d.tables.reservation_groups[0];
    expect(group.title).toBe("Youth group");
    expect(group.created_by).toBe("uid-sched");

    expect(d.tables.reservations).toHaveLength(1);
    const reservation = d.tables.reservations[0];
    expect(reservation.item_id).toBe(item.id); // threaded: slug → the row from step 1
    expect(reservation.group_id).toBe(group.id);
    expect(reservation.status).toBe("block");
    // 09:00–12:00 Eastern on 2026-08-05 (EDT, UTC-4) → 13:00–16:00Z.
    expect((reservation.start_at as Date).toISOString()).toBe("2026-08-05T13:00:00.000Z");
    expect((reservation.end_at as Date).toISOString()).toBe("2026-08-05T16:00:00.000Z");

    // Race safety (spec §8): the booking took the per-item advisory lock first.
    expect(d.locks).toEqual(["party-room"]);

    // ---------------------------------------------------------------------
    // Step 4 (app/reservations/[groupId]) — cancel that booking.
    // ---------------------------------------------------------------------
    expect(await expectRedirect(
      deleteReservationAction(
        initialEditReservationState,
        form({ groupId: group.id as string, mode: "instance" }),
      ),
    )).toBe("/calendar");

    // Deactivate, don't delete: the row survives with status='cancelled'.
    expect(d.tables.reservations).toHaveLength(1);
    expect(d.tables.reservations[0].id).toBe(reservation.id);
    expect(d.tables.reservations[0].status).toBe("cancelled");
    expect(d.sql().some((s) => s.startsWith("DELETE FROM reservations"))).toBe(false);

    // ---------------------------------------------------------------------
    // Audit: one row per mutation, in flow order, each on a txn client.
    // ---------------------------------------------------------------------
    expect(auditActions(d)).toEqual([
      "item.create",
      "price.create", // the base price written by createProductAction
      "price.create", // the weekend override from app/prices
      "reservation.create",
      "reservation.cancel",
    ]);
    expect(
      d.matching("INSERT INTO admin_audit_log").every((c) => c.inTransaction),
    ).toBe(true);
    expect(d.tables.admin_audit_log.map((r) => r.actor_uid)).toEqual([
      "uid-admin", // products screen is admin-only
      "uid-admin",
      "uid-sched", // prices/reservations are scheduler-or-admin
      "uid-sched",
      "uid-sched",
    ]);
    // The cancel audit names the group the booking step produced.
    expect(d.tables.admin_audit_log[4].entity_id).toBe(group.id);
    expect(d.tables.admin_audit_log[4].detail).toMatchObject({
      after: { status: "cancelled", mode: "instance", cancelledCount: 1 },
    });

    // Four transactions committed (one per step), none rolled back.
    expect(d.commits).toBe(4);
    expect(d.rollbacks).toBe(0);
  });

  it("frees capacity: a cancelled booking lets the same window be re-booked", async () => {
    const d = db.current!;

    // A single-unit product, so the second booking can only succeed if the
    // first one's capacity was really released by the cancel.
    const onlyOne = await createProductAction(
      initialProductsActionState,
      form({ ...PRODUCT_FORM, slug: "gym", name: "Gym", type: "unique", totalStock: "1" }),
    );
    expect(onlyOne.status, JSON.stringify(onlyOne)).toBe("success");

    const booking = { ...BOOKING_FORM, "line-0-itemSlug": "gym" };
    await expectRedirect(
      createReservationAction(initialCreateReservationState, form(booking)),
    );
    const firstGroup = d.tables.reservation_groups[0];

    // Same window again while the first booking is live → capacity conflict,
    // nothing new written (all-or-nothing, spec §8).
    const clash = await createReservationAction(
      initialCreateReservationState,
      form(booking),
    );
    expect(clash.status).toBe("error");
    expect(clash.conflicts).toEqual([
      { itemSlug: "gym", date: "2026-08-05", requested: 1, available: 0 },
    ]);
    expect(d.tables.reservations).toHaveLength(1);
    expect(d.tables.reservation_groups).toHaveLength(1);

    // Cancel, then re-book the identical window — now it fits.
    await expectRedirect(
      deleteReservationAction(
        initialEditReservationState,
        form({ groupId: firstGroup.id as string, mode: "instance" }),
      ),
    );
    await expectRedirect(
      createReservationAction(initialCreateReservationState, form(booking)),
    );

    expect(d.tables.reservations).toHaveLength(2);
    expect(d.tables.reservations.map((r) => r.status)).toEqual(["cancelled", "block"]);
  });

  it("a conflict mid-flow leaves the catalog untouched and writes no audit row", async () => {
    const d = db.current!;

    await createProductAction(
      initialProductsActionState,
      form({ ...PRODUCT_FORM, slug: "gym", name: "Gym", type: "unique", totalStock: "1" }),
    );
    const booking = { ...BOOKING_FORM, "line-0-itemSlug": "gym" };
    await expectRedirect(
      createReservationAction(initialCreateReservationState, form(booking)),
    );

    const auditBefore = auditActions(d).length;
    const rollbacksBefore = d.rollbacks;

    const clash = await createReservationAction(
      initialCreateReservationState,
      form(booking),
    );

    expect(clash.status).toBe("error");
    // The failed transaction rolled back: no group, no reservation, NO audit row.
    expect(d.rollbacks).toBe(rollbacksBefore + 1);
    expect(auditActions(d)).toHaveLength(auditBefore);
    expect(d.tables.reservation_groups).toHaveLength(1);
    // The form echo (P11.10) survives so the user's input isn't wiped.
    expect(clash.values?.lines[0].itemSlug).toBe("gym");
  });

  it("rejects booking a product that was created inactive", async () => {
    const d = db.current!;

    const created = await createProductAction(
      initialProductsActionState,
      // `active` unchecked → the create form submits an inactive product.
      form({ ...PRODUCT_FORM, active: "" }),
    );
    expect(created.status).toBe("success");
    expect(d.tables.items[0].active).toBe(false);

    const result = await createReservationAction(
      initialCreateReservationState,
      form(BOOKING_FORM),
    );

    expect(result.status).toBe("error");
    expect(result.message).toContain("Unknown or inactive item(s): party-room");
    // Rejected at the catalog check — the engine never locked or wrote anything.
    expect(d.locks).toEqual([]);
    expect(d.tables.reservations).toHaveLength(0);
  });
});
