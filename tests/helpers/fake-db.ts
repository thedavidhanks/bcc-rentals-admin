// An in-memory stand-in for the `@/lib/db` seam, used by the P6.7 cross-screen
// flow tests (tests/flows-*.test.ts).
//
// WHY THIS EXISTS. The per-screen unit tests mock each repository module and
// assert on typed repo calls. That works for one action in isolation, but it
// cannot express "the slug step N wrote is the row step N+1 reads", and it
// cannot express "a conflict rolled the whole transaction back" — because
// nothing is ever written anywhere. This helper replaces only the lowest seam
// (`getPool()` / `withTransaction()`), so the REAL repositories, the REAL
// `@bcc/scheduler` engine SQL, and the REAL action code all run against a tiny
// in-memory Postgres emulation that actually stores rows.
//
// It is deliberately NOT a general SQL engine: it routes the exact statements
// this app issues and THROWS on anything it does not recognize, so an
// unhandled query fails loudly instead of silently returning no rows (which
// would make a flow test pass for the wrong reason).
//
// Two behaviours this helper models on purpose, because P6.7's assertions
// depend on them (spec §8 "Writing to the calendar (race safety)"):
//
//   1. ADVISORY LOCKS are recorded in acquisition order (`db.locks`), so a test
//      can assert the engine locks every distinct item in stable slug order.
//   2. ROLLBACK IS REAL. `withTransaction` stages every write on a deep clone
//      of the committed state and only publishes it on success; a throw
//      discards the clone. So "a capacity conflict on one occurrence rolls back
//      the entire booking" is an assertion about state, not about call counts.
//
// No live database is ever contacted (CLAUDE.md safety rails; the real live-DB
// check is P7.1 and is owned by a human).

export type Row = Record<string, unknown>;

export interface Tables {
  items: Row[];
  item_prices: Row[];
  reservations: Row[];
  reservation_groups: Row[];
  reservation_series: Row[];
  admin_audit_log: Row[];
}

export interface QueryCall {
  sql: string;
  params: unknown[];
  /** True when the statement ran on a transaction client, not the pool. */
  inTransaction: boolean;
}

export interface QueryResult {
  rows: Row[];
  rowCount: number;
}

export interface FakeDb {
  /** The COMMITTED state. Reads outside a transaction see exactly this. */
  tables: Tables;
  /** Every statement issued, in order (committed or rolled back). */
  calls: QueryCall[];
  /** `pg_advisory_xact_lock` arguments, in acquisition order. */
  locks: string[];
  /** Transactions that committed / rolled back. */
  commits: number;
  rollbacks: number;
  /** The `@/lib/db` module surface to hand to `vi.mock("@/lib/db", ...)`. */
  getPool: () => { query: Query };
  withTransaction: <T>(fn: (client: { query: Query }) => Promise<T>) => Promise<T>;
  /** Convenience: every statement's normalized SQL text. */
  sql: () => string[];
  /** Convenience: statements whose SQL contains `needle`. */
  matching: (needle: string) => QueryCall[];
}

type Query = (sql: string, params?: unknown[]) => Promise<QueryResult>;

const EMPTY_TABLES = (): Tables => ({
  items: [],
  item_prices: [],
  reservations: [],
  reservation_groups: [],
  reservation_series: [],
  admin_audit_log: [],
});

/** Collapse whitespace so SQL written across lines matches a single pattern. */
function norm(sql: string): string {
  return String(sql).replace(/\s+/g, " ").trim();
}

function clone(tables: Tables): Tables {
  return structuredClone(tables);
}

function result(rows: Row[]): QueryResult {
  return { rows, rowCount: rows.length };
}

const asDate = (v: unknown): Date =>
  v instanceof Date ? v : new Date(String(v));

/**
 * Apply a `buildSet()`-produced SET clause (`col = $1, col = now()`) to a row.
 * Supports the literal forms this codebase emits: `$n`, `now()`, `false`,
 * `'cancelled'`.
 */
function applySet(row: Row, setClause: string, params: unknown[]): void {
  for (const assignment of setClause.split(",")) {
    const [rawCol, rawExpr] = assignment.split("=");
    if (rawExpr === undefined) continue;
    const col = rawCol.trim();
    const expr = rawExpr.trim();
    const positional = /^\$(\d+)$/.exec(expr);
    if (positional) row[col] = params[Number(positional[1]) - 1];
    else if (expr === "now()") row[col] = new Date();
    else if (expr === "false") row[col] = false;
    else if (expr === "true") row[col] = true;
    else row[col] = expr.replace(/^'|'$/g, "");
  }
}

/**
 * Create a fake `@/lib/db`. `seed` pre-populates the committed tables (e.g. an
 * already-booked reservation that will exhaust capacity).
 */
export function createFakeDb(seed: Partial<Tables> = {}): FakeDb {
  const committed: Tables = { ...EMPTY_TABLES(), ...structuredClone(seed) };
  const db: FakeDb = {
    tables: committed,
    calls: [],
    locks: [],
    commits: 0,
    rollbacks: 0,
    getPool: () => ({ query: (sql, params) => run(db.tables, sql, params ?? [], false) }),
    withTransaction: async (fn) => {
      const staged = clone(db.tables);
      try {
        const out = await fn({
          query: (sql, params) => run(staged, sql, params ?? [], true),
        });
        // COMMIT: publish the staged copy.
        db.tables = staged;
        db.commits += 1;
        return out;
      } catch (err) {
        // ROLLBACK: discard the staged copy entirely. `db.tables` still points
        // at the pre-transaction state, so nothing the callback wrote survives.
        db.rollbacks += 1;
        throw err;
      }
    },
    sql: () => db.calls.map((c) => c.sql),
    matching: (needle) => db.calls.filter((c) => c.sql.includes(needle)),
  };

  let seq = 0;
  const uuid = (): string => {
    seq += 1;
    return `${String(seq).padStart(8, "0")}-0000-4000-8000-000000000000`;
  };

  async function run(
    tables: Tables,
    rawSql: string,
    params: unknown[],
    inTransaction: boolean,
  ): Promise<QueryResult> {
    const s = norm(rawSql);
    db.calls.push({ sql: s, params, inTransaction });

    // ---- advisory locks (spec §8 step 1) --------------------------------
    if (s.includes("pg_advisory_xact_lock")) {
      db.locks.push(String(params[0]));
      return result([]);
    }

    // ---- items ----------------------------------------------------------
    if (s.startsWith("INSERT INTO items (")) {
      const row: Row = {
        id: uuid(),
        slug: params[0],
        name: params[1],
        type: params[2],
        total_stock: params[3],
        active: params[4] ?? true,
        short_description: params[5],
        long_description: params[6],
        highlights: params[7],
        image: params[8],
        pricing_unit: params[9],
        min_minutes: params[10],
        max_minutes: params[11],
        buffer_minutes: params[12] ?? 0,
        lead_hours: params[13] ?? 0,
        horizon_days: params[14] ?? 365,
        available_hours: params[15],
        resource_id: params[16],
        sort_order: params[17] ?? 0,
        updated_at: new Date(),
      };
      tables.items.push(row);
      return result([{ ...row }]);
    }
    if (/FROM items WHERE slug = ANY\(\$1\)/.test(s)) {
      const slugs = (params[0] as string[]) ?? [];
      return result(tables.items.filter((i) => slugs.includes(i.slug as string)));
    }
    if (/FROM items WHERE slug = \$1/.test(s)) {
      return result(tables.items.filter((i) => i.slug === params[0]));
    }
    if (/FROM items WHERE id = \$1/.test(s)) {
      return result(tables.items.filter((i) => i.id === params[0]));
    }
    if (/^SELECT .* FROM items (WHERE active = true )?ORDER BY/.test(s)) {
      const onlyActive = s.includes("WHERE active = true");
      return result(tables.items.filter((i) => (onlyActive ? i.active === true : true)));
    }
    if (s.startsWith("UPDATE items SET")) {
      const m = /^UPDATE items SET (.*) WHERE id = \$(\d+)/.exec(s);
      if (!m) throw new Error(`fake-db: unparsed items UPDATE: ${s}`);
      const id = params[Number(m[2]) - 1];
      const hit = tables.items.filter((i) => i.id === id);
      for (const row of hit) applySet(row, m[1], params);
      return result(hit.map((r) => ({ ...r })));
    }

    // ---- item_prices ------------------------------------------------------
    if (s.startsWith("INSERT INTO item_prices (")) {
      const row: Row = {
        id: uuid(),
        item_id: params[0],
        price_cents: params[1],
        days_of_week: params[2],
        start_minute: params[3],
        end_minute: params[4],
        priority: params[5] ?? 0,
        label: params[6],
        created_at: new Date(),
        updated_at: new Date(),
      };
      tables.item_prices.push(row);
      return result([{ ...row }]);
    }
    if (/FROM item_prices WHERE item_id = \$1/.test(s)) {
      return result(tables.item_prices.filter((p) => p.item_id === params[0]));
    }
    if (/FROM item_prices WHERE id = \$1/.test(s)) {
      return result(tables.item_prices.filter((p) => p.id === params[0]));
    }
    if (s.startsWith("UPDATE item_prices SET")) {
      const m = /^UPDATE item_prices SET (.*) WHERE id = \$(\d+)/.exec(s);
      if (!m) throw new Error(`fake-db: unparsed item_prices UPDATE: ${s}`);
      const id = params[Number(m[2]) - 1];
      const hit = tables.item_prices.filter((p) => p.id === id);
      for (const row of hit) applySet(row, m[1], params);
      return result(hit.map((r) => ({ ...r })));
    }
    if (s.startsWith("DELETE FROM item_prices WHERE id = $1")) {
      const before = tables.item_prices.length;
      tables.item_prices = tables.item_prices.filter((p) => p.id !== params[0]);
      return { rows: [], rowCount: before - tables.item_prices.length };
    }

    // ---- reservation_series ----------------------------------------------
    if (s.startsWith("INSERT INTO reservation_series (")) {
      const row: Row = {
        id: uuid(),
        freq: params[0],
        interval: params[1] ?? 1,
        by_weekday: params[2],
        starts_on: params[3],
        until_date: params[4],
        count: params[5],
        created_by: params[6],
        created_at: new Date(),
      };
      tables.reservation_series.push(row);
      return result([{ ...row }]);
    }
    if (/FROM reservation_series WHERE id = \$1/.test(s)) {
      return result(tables.reservation_series.filter((r) => r.id === params[0]));
    }

    // ---- reservation_groups ----------------------------------------------
    if (s.startsWith("INSERT INTO reservation_groups")) {
      const row: Row = {
        id: uuid(),
        title: params[0],
        contact_name: params[1],
        contact_email: params[2],
        contact_phone: params[3],
        notes: params[4],
        series_id: params[5],
        occurrence_at: params[6],
        created_by: params[7],
        created_at: new Date(),
      };
      tables.reservation_groups.push(row);
      return result([{ ...row }]);
    }
    if (/FROM reservation_groups WHERE id = \$1/.test(s)) {
      return result(tables.reservation_groups.filter((g) => g.id === params[0]));
    }
    if (/FROM reservation_groups WHERE series_id = \$1/.test(s)) {
      return result(tables.reservation_groups.filter((g) => g.series_id === params[0]));
    }
    if (s.startsWith("UPDATE reservation_groups SET")) {
      const m = /^UPDATE reservation_groups SET (.*) WHERE id = \$(\d+)/.exec(s);
      if (!m) throw new Error(`fake-db: unparsed reservation_groups UPDATE: ${s}`);
      const id = params[Number(m[2]) - 1];
      const hit = tables.reservation_groups.filter((g) => g.id === id);
      for (const row of hit) applySet(row, m[1], params);
      return result(hit.map((r) => ({ ...r })));
    }

    // ---- reservations -----------------------------------------------------
    if (s.startsWith("INSERT INTO reservations (")) {
      const row: Row = {
        id: uuid(),
        item_id: params[0],
        quantity: params[1],
        start_at: asDate(params[2]),
        end_at: asDate(params[3]),
        status: params[4],
        order_id: params[5],
        customer_email: params[6],
        customer_name: params[7],
        customer_phone: params[8],
        notes: params[9],
        group_id: params[10],
        series_id: params[11],
        created_at: new Date(),
      };
      tables.reservations.push(row);
      return result([{ ...row }]);
    }
    // The §8 buffered-window capacity re-check.
    if (s.includes("SUM(quantity)") && s.includes("FROM reservations")) {
      const [itemId, startISO, endISO] = params as [string, string, string];
      const start = asDate(startISO).getTime();
      const end = asDate(endISO).getTime();
      const reserved = tables.reservations
        .filter((r) => r.item_id === itemId && r.status !== "cancelled")
        .filter((r) => {
          const rs = asDate(r.start_at).getTime();
          const re = asDate(r.end_at).getTime();
          return !(re <= start || rs >= end);
        })
        .reduce((sum, r) => sum + Number(r.quantity), 0);
      return result([{ reserved }]);
    }
    if (/FROM reservations WHERE group_id = \$1/.test(s)) {
      return result(tables.reservations.filter((r) => r.group_id === params[0]));
    }
    if (/FROM reservations WHERE series_id = \$1/.test(s)) {
      return result(tables.reservations.filter((r) => r.series_id === params[0]));
    }
    if (/FROM reservations WHERE id = \$1/.test(s)) {
      return result(tables.reservations.filter((r) => r.id === params[0]));
    }
    if (s.startsWith("UPDATE reservations SET status = 'cancelled' WHERE group_id = $1")) {
      const hit = tables.reservations.filter(
        (r) => r.group_id === params[0] && r.status !== "cancelled",
      );
      for (const row of hit) row.status = "cancelled";
      return { rows: hit.map((r) => ({ ...r })), rowCount: hit.length };
    }
    if (s.startsWith("UPDATE reservations SET status = 'cancelled' WHERE series_id = $1")) {
      const futureOnly = s.includes("start_at >= $2");
      const cutoff = futureOnly ? asDate(params[1]).getTime() : -Infinity;
      const hit = tables.reservations.filter(
        (r) =>
          r.series_id === params[0] &&
          r.status !== "cancelled" &&
          asDate(r.start_at).getTime() >= cutoff,
      );
      for (const row of hit) row.status = "cancelled";
      return { rows: hit.map((r) => ({ ...r })), rowCount: hit.length };
    }
    if (s.startsWith("UPDATE reservations SET")) {
      const m = /^UPDATE reservations SET (.*) WHERE id = \$(\d+)/.exec(s);
      if (!m) throw new Error(`fake-db: unparsed reservations UPDATE: ${s}`);
      const id = params[Number(m[2]) - 1];
      const hit = tables.reservations.filter((r) => r.id === id);
      for (const row of hit) applySet(row, m[1], params);
      return result(hit.map((r) => ({ ...r })));
    }

    // ---- admin_audit_log --------------------------------------------------
    if (s.startsWith("INSERT INTO admin_audit_log")) {
      const row: Row = {
        id: uuid(),
        actor_uid: params[0],
        actor_email: params[1],
        action: params[2],
        entity: params[3],
        entity_id: params[4],
        detail: typeof params[5] === "string" ? JSON.parse(params[5]) : params[5],
        created_at: new Date(),
      };
      tables.admin_audit_log.push(row);
      return result([{ ...row }]);
    }

    throw new Error(`fake-db: unhandled SQL: ${s}`);
  }

  return db;
}
