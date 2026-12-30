import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

// P6.7 — SERVER-SIDE ROLE-DENIAL MATRIX.
//
// Each screen's own test file asserts that screen's guard. Nothing asserted
// that EVERY mutating action in the app is guarded — a new `actions.ts` export
// that forgets `requireScheduler()` / `requireAdmin()` would have shipped green.
// This file is that checklist, and it is SELF-POLICING: it scans
// app/, components/ and lib/ for "use server" modules and fails if an export is
// missing from (or stale in) the table below. Adding an action without adding a
// row here is a test failure, not a silent coverage hole.
//
// HOW DENIAL IS DRIVEN. The guards are NOT mocked. `lib/auth/guards.ts` runs for
// real; only the session underneath it is faked (`verifySession`, like the
// dev-bypass cookie, yields an identity that already carries a role — see
// lib/auth/guards.ts getSessionUser). That matters: mocking the guard to throw
// would prove only "the action called something that threw". Driving the real
// guard with a real role proves WHICH guard each action uses, because the two
// behave differently for the same caller:
//
//   • a `scheduler` caller must PASS `requireScheduler` and be REJECTED by
//     `requireAdmin` (ForbiddenError, "Admin role required");
//   • an unauthenticated caller must be redirected to /login by BOTH.
//
// And on denial, nothing downstream may run: no `withTransaction`, no pooled
// `query`, no repository call (every repository funnels through `@/lib/db`),
// and no `admin_audit_log` write (spec §3/§10, CLAUDE.md "Enforce on the server
// in every mutating route/action … Never rely on hidden UI").

type Role = "scheduler" | "admin";

const { session, poolQuery, txQuery, withTransaction, revalidatePath, redirect, RedirectSignal } =
  vi.hoisted(() => {
    class RedirectSignal extends Error {
      digest: string;
      constructor(path: string) {
        super(`NEXT_REDIRECT;${path}`);
        this.digest = `NEXT_REDIRECT;replace;${path};307;`;
      }
    }
    const session: { current: { uid: string; email: string | null; email_verified: boolean; role?: Role } | null } =
      { current: null };
    const poolQuery = vi.fn(async () => ({ rows: [], rowCount: 0 }));
    const txQuery = vi.fn(async () => ({ rows: [], rowCount: 0 }));
    return {
      session,
      poolQuery,
      txQuery,
      withTransaction: vi.fn(async (fn: (client: { query: typeof txQuery }) => unknown) =>
        fn({ query: txQuery }),
      ),
      revalidatePath: vi.fn(),
      redirect: vi.fn((path: string) => {
        throw new RedirectSignal(path);
      }),
      RedirectSignal,
    };
  });

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => ({ value: "session-cookie" }) }),
}));
vi.mock("@/lib/auth/session", () => ({
  verifySession: vi.fn(async () => session.current),
}));
vi.mock("@/lib/env", () => ({ env: { ALLOWED_EMAIL_DOMAIN: undefined } }));
vi.mock("@/lib/db", () => ({
  getPool: () => ({ query: poolQuery }),
  withTransaction,
}));
vi.mock("next/cache", () => ({ revalidatePath }));
vi.mock("next/navigation", () => ({ redirect }));

// Wrap (don't replace) the audit writer so a denied action can be shown not to
// have audited anything, while the real implementation still runs when allowed.
const { auditSpy } = vi.hoisted(() => ({ auditSpy: vi.fn() }));
vi.mock("@/lib/repositories/audit-log", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/repositories/audit-log")>();
  return {
    ...actual,
    writeAuditLog: vi.fn((...args: Parameters<typeof actual.writeAuditLog>) => {
      auditSpy(...args);
      return actual.writeAuditLog(...args);
    }),
  };
});

import { ForbiddenError } from "@/lib/auth/guards";

import * as categories from "@/app/categories/actions";
import { initialCategoriesActionState } from "@/app/categories/state";
import * as prices from "@/app/prices/actions";
import { initialPriceActionState } from "@/app/prices/state";
import * as products from "@/app/products/actions";
import { initialProductsActionState } from "@/app/products/state";
import * as profile from "@/app/profile/actions";
import { initialProfileActionState } from "@/app/profile/state";
import * as reservationEdit from "@/app/reservations/[groupId]/actions";
import { initialEditReservationState } from "@/app/reservations/[groupId]/types";
import * as reservationNew from "@/app/reservations/new/actions";
import { initialCreateReservationState } from "@/app/reservations/new/types";
import * as users from "@/app/users/actions";
import { initialUsersActionState } from "@/app/users/state";

// ---------------------------------------------------------------------------
// THE MATRIX — the single source of truth for "every mutating action, and the
// guard it must enforce". Keep it in sync with app/**/actions.ts; the
// "enumerates every action" test below fails if you don't.
//
// `requireScheduler` = scheduler OR admin may call it (spec §1 role matrix).
// `requireAdmin`     = admin only.
// ---------------------------------------------------------------------------

interface MatrixRow {
  file: string;
  action: string;
  guard: Role;
  invoke: () => Promise<unknown>;
}

const empty = () => new FormData();

const MATRIX: MatrixRow[] = [
  // --- reservations (scheduler or admin) ---------------------------------
  {
    file: "app/reservations/new/actions.ts",
    action: "createReservationAction",
    guard: "scheduler",
    invoke: () => reservationNew.createReservationAction(initialCreateReservationState, empty()),
  },
  {
    file: "app/reservations/[groupId]/actions.ts",
    action: "updateContactAction",
    guard: "scheduler",
    invoke: () => reservationEdit.updateContactAction(initialEditReservationState, empty()),
  },
  {
    file: "app/reservations/[groupId]/actions.ts",
    action: "editLinesAction",
    guard: "scheduler",
    invoke: () => reservationEdit.editLinesAction(initialEditReservationState, empty()),
  },
  {
    file: "app/reservations/[groupId]/actions.ts",
    action: "deleteReservationAction",
    guard: "scheduler",
    invoke: () => reservationEdit.deleteReservationAction(initialEditReservationState, empty()),
  },
  // --- prices (scheduler or admin) ---------------------------------------
  {
    file: "app/prices/actions.ts",
    action: "createPriceAction",
    guard: "scheduler",
    invoke: () => prices.createPriceAction(initialPriceActionState, empty()),
  },
  {
    file: "app/prices/actions.ts",
    action: "updatePriceAction",
    guard: "scheduler",
    invoke: () => prices.updatePriceAction(initialPriceActionState, empty()),
  },
  {
    file: "app/prices/actions.ts",
    action: "deletePriceAction",
    guard: "scheduler",
    invoke: () => prices.deletePriceAction(initialPriceActionState, empty()),
  },
  // --- profile (scheduler or admin, self-service) ------------------------
  {
    file: "app/profile/actions.ts",
    action: "updateProfileAction",
    guard: "scheduler",
    invoke: () =>
      // A >200-char name fails validation right after the guard, so the
      // "allowed" case never reaches the DB.
      profile.updateProfileAction(
        initialProfileActionState,
        formOf({ name: "x".repeat(201) }),
      ),
  },
  // --- products (admin only) ---------------------------------------------
  {
    file: "app/products/actions.ts",
    action: "createProductAction",
    guard: "admin",
    invoke: () => products.createProductAction(initialProductsActionState, empty()),
  },
  {
    file: "app/products/actions.ts",
    action: "updateProductAction",
    guard: "admin",
    invoke: () => products.updateProductAction(initialProductsActionState, empty()),
  },
  {
    file: "app/products/actions.ts",
    action: "setProductActiveAction",
    guard: "admin",
    invoke: () => products.setProductActiveAction(initialProductsActionState, empty()),
  },
  // --- categories (admin only) -------------------------------------------
  {
    file: "app/categories/actions.ts",
    action: "createCategoryAction",
    guard: "admin",
    invoke: () => categories.createCategoryAction(initialCategoriesActionState, empty()),
  },
  {
    file: "app/categories/actions.ts",
    action: "updateCategoryAction",
    guard: "admin",
    invoke: () => categories.updateCategoryAction(initialCategoriesActionState, empty()),
  },
  {
    file: "app/categories/actions.ts",
    action: "deleteCategoryAction",
    guard: "admin",
    invoke: () => categories.deleteCategoryAction(initialCategoriesActionState, empty()),
  },
  {
    file: "app/categories/actions.ts",
    action: "assignItemAction",
    guard: "admin",
    invoke: () => categories.assignItemAction(initialCategoriesActionState, empty()),
  },
  {
    file: "app/categories/actions.ts",
    action: "unassignItemAction",
    guard: "admin",
    invoke: () => categories.unassignItemAction(initialCategoriesActionState, empty()),
  },
  {
    file: "app/categories/actions.ts",
    action: "setItemCategoriesAction",
    guard: "admin",
    invoke: () => categories.setItemCategoriesAction(initialCategoriesActionState, empty()),
  },
  // --- users (admin only) -------------------------------------------------
  {
    file: "app/users/actions.ts",
    action: "inviteUserAction",
    guard: "admin",
    invoke: () => users.inviteUserAction(initialUsersActionState, empty()),
  },
  {
    file: "app/users/actions.ts",
    action: "revokeInviteAction",
    guard: "admin",
    invoke: () => users.revokeInviteAction(initialUsersActionState, empty()),
  },
  {
    file: "app/users/actions.ts",
    action: "setRoleAction",
    guard: "admin",
    invoke: () => users.setRoleAction(initialUsersActionState, empty()),
  },
  {
    file: "app/users/actions.ts",
    action: "setActiveAction",
    guard: "admin",
    invoke: () => users.setActiveAction(initialUsersActionState, empty()),
  },
];

function formOf(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}

const key = (r: { file: string; action: string }) => `${r.file}:${r.action}`;

function signIn(role: Role): void {
  session.current = {
    uid: `uid-${role}`,
    email: `${role}@bachmancc.org`,
    email_verified: true,
    role,
  };
}

/** Assert nothing downstream of the guard ran. */
function expectNothingTouched(): void {
  expect(withTransaction).not.toHaveBeenCalled();
  expect(txQuery).not.toHaveBeenCalled();
  expect(poolQuery).not.toHaveBeenCalled();
  expect(auditSpy).not.toHaveBeenCalled();
  expect(revalidatePath).not.toHaveBeenCalled();
}

afterEach(() => {
  session.current = null;
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// 1. The matrix must cover the whole surface.
// ---------------------------------------------------------------------------

describe("role-denial matrix — coverage of the mutating-action surface", () => {
  /**
   * Every export of every module carrying a "use server" directive, from disk.
   * Keyed on the directive, not the file name, and on any export form, so an
   * action in an oddly named file or written `export const x = async …` counts.
   */
  function discoverActions(): string[] {
    const found: string[] = [];
    for (const dir of ["app", "components", "lib"]) {
      const root = join(process.cwd(), dir);
      for (const entry of readdirSync(root, { recursive: true, encoding: "utf8" })) {
        if (!/\.tsx?$/.test(entry)) continue;
        const src = readFileSync(join(root, entry), "utf8");
        if (!/^\s*["']use server["']/m.test(src)) continue;
        const rel = `${dir}/${entry.split("\\").join("/")}`;
        const names = [
          ...src.matchAll(/^export (?:default )?(?:async )?(?:function|const|let) (\w+)/gm),
        ].map((m) => m[1]);
        // A directive with no export we can name (an inline action, `export { x }`)
        // must surface as an unlisted entry rather than vanish.
        if (names.length === 0) names.push("<unrecognized server action>");
        found.push(...names.map((name) => `${rel}:${name}`));
      }
    }
    return found.sort();
  }

  it("enumerates EVERY exported server action — a new unlisted action fails here", () => {
    const discovered = discoverActions();
    // Sanity: the scan actually found files (a broken glob must not pass).
    expect(discovered.length).toBeGreaterThan(15);
    expect(discovered).toEqual(MATRIX.map(key).sort());
  });

  it("lists each action exactly once and only ones that really exist", () => {
    const keys = MATRIX.map(key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(MATRIX.filter((r) => r.guard === "admin")).not.toHaveLength(0);
    expect(MATRIX.filter((r) => r.guard === "scheduler")).not.toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 2. No session → every action bounces to /login, before touching anything.
// ---------------------------------------------------------------------------

describe.each(MATRIX)("$file › $action (requires $guard)", (row) => {
  it("redirects an unauthenticated caller to /login and writes nothing", async () => {
    session.current = null;

    await expect(row.invoke()).rejects.toBeInstanceOf(RedirectSignal);
    expect(redirect).toHaveBeenCalledWith("/login");
    expectNothingTouched();
  });

  it(
    row.guard === "admin"
      ? "rejects a scheduler caller with ForbiddenError and writes nothing"
      : "lets a scheduler caller through its guard (so it is requireScheduler, not requireAdmin)",
    async () => {
      signIn("scheduler");

      if (row.guard === "admin") {
        await expect(row.invoke()).rejects.toBeInstanceOf(ForbiddenError);
        await expect(row.invoke()).rejects.toThrow("Admin role required");
        expect(redirect).not.toHaveBeenCalled();
        expectNothingTouched();
      } else {
        const outcome = await row.invoke().catch((err: unknown) => err);
        expect(outcome).not.toBeInstanceOf(ForbiddenError);
        expect(outcome).not.toBeInstanceOf(RedirectSignal);
        // It got past the guard and returned a normal action state instead.
        expect(outcome).toMatchObject({ status: "error" });
      }
    },
  );

  it("lets an admin caller through its guard", async () => {
    signIn("admin");

    const outcome = await row.invoke().catch((err: unknown) => err);

    expect(outcome).not.toBeInstanceOf(ForbiddenError);
    expect(outcome).not.toBeInstanceOf(RedirectSignal);
  });
});
