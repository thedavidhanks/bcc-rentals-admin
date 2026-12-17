# GitHub workflow config

<!--
Per-repo configuration for the `github-workflow` plugin
(thedavidhanks/github-workflows). The plugin's skills are
project-agnostic; everything BCC-specific lives here, in CLAUDE.md, or
is auto-detected. Values here win over CLAUDE.md.

Contains no secrets — only the names and locations of secrets.
-->

## Repository

- **Base branch:** master            <!-- protected; changes arrive by PR, a human merges -->
- **Visibility:** PUBLIC — every issue, comment, edit and committed file is
  world-readable, indexed, and permanent (edit history and notification
  emails keep the original text)
- **Companion repos:** `thedavidhanks/bcc-rentals-frontend` — the storefront
  (also public). It **shares this app's Neon Postgres database** and owns the
  `items` / `item_prices` / `categories` / `item_categories` / `reservations`
  tables. A bug in storefront behaviour is filed there with `--repo`; a bug
  that spans both is filed in the repo that must change, and cross-linked.
- **Default assignee:** thedavidhanks
- **Audience:** Bachman Community Center staff — the people who administer the
  rental catalog and calendar. Write summaries so a staff member or a future
  maintainer can follow them.

## Planning

- **Board:** user:thedavidhanks / 4 — <https://github.com/users/thedavidhanks/projects/4>
- **Phase source:** board-field:Phase     <!-- there are no GitHub milestones -->
- **Phase ID in titles:** `P<n>.<m> — ` prefix on every issue title, so plan
  IDs stay greppable (`gh issue list --search "P11.5 in:title"`)
- **Board fields:**
  - `Status` — Backlog · Ready · In progress · In review · Blocked · Done
  - `Priority` — High · Medium · Low
  - `Phase` — P6 — Admin CRUD · P7 — Cross-system · P8 — Deployment ·
    P9 — Shared code · P10 — GCP org · P11 — UX polish
  - `Owner` — code-writer · test-engineer · graphic-designer · human
  - `Auto-add to project` is **enabled**: a new issue in either linked repo
    lands on the board automatically, but with **empty** Phase and Owner. Set
    both when filing or triaging.
- **Roadmap:** docs/roadmap.md
- **Spec:** docs/ADMIN_APP_SPEC.md — cite sections as `§N`
- **Critical path:** P8's deploy chain (runbook → deploy → domain → smoke
  test) and the P7 cross-system check. These gate real use by staff and
  outrank `Priority` when picking the next issue; everything else is polish
  or tech debt.
- **Owner: human means not delegable.** Deploys, DDL against the shared
  database, GCP/Firebase console changes and cross-system checks are work for
  the developer, not a prompt to launch.

## Architecture

- **Architecture page:** docs/architecture.md   <!-- not drafted yet; ask update-architecture to create it, or set this to `none` to opt out -->
- **Architecture sources:** `db/schema.sql`, `app/**/{page.tsx,actions.ts}`,
  `middleware.ts`, `lib/repositories/*`, `lib/auth/{session,guards}.ts`,
  `lib/scheduler/*`, `packages/scheduler`, `Dockerfile`,
  `.github/workflows/ci.yml`, `docs/DEPLOY_CLOUD_RUN.md`
- **Container grouping:** outside GCP (the renter's browser, Neon Postgres,
  the storefront's Cloud Run service) vs. inside the `bcc-rentals` GCP folder,
  and inside that the `bcc-admin-prod` / `bcc-admin-staging` projects
  (Cloud Run, Secret Manager, Identity Platform)
- **Owned elsewhere — read, never edit:**
  - `docs/EXECUTION_PLAN.md` and `docs/LOG.md` — written by the repo's own
    `update-plan` skill, after a human merge
  - `docs/ARCHITECTURE_PLAN_B.md` — superseded historical storefront hosting
    plan; it is **not** this app's architecture page
- No **diagram check** script exists in this repo, so `update-architecture`
  falls back to the Mermaid CLI via `npx`, which downloads a headless
  Chromium on first run.

## Checks

```bash
npm run lint
npm run typecheck
npm test
```

- **Caveats:**
  - **Don't run `npm run build` in a worktree, and don't treat its failure as
    a defect.** Worktrees have no `.env.local`, and `app/layout.tsx` calls
    `getSessionUser()` on every route, so page-data collection aborts on
    `DATABASE_URL: Required`. Reproduces on clean `master` — an environment
    artifact, app-wide and pre-existing. Never copy `.env.local` into a
    worktree to get around it.
  - `vitest.config.ts` is `environment: "node"` with
    `include: ["tests/**/*.test.ts"]`, so **no `.tsx` is ever collected** and
    there is no jsdom or testing-library. A green suite is not evidence that
    a screen renders — when a change touches the calendar, a form, or any
    `.tsx`, say so explicitly and ask for a browser check.
  - Tests run against the database `DATABASE_URL` points at. Locally that is
    **prod**; use the Neon **dev** branch for anything that writes.

## Sensitive data

- **Secrets (by name and location, never value):**
  - `.env.local` — `DATABASE_URL` and `DATABASE_URL_DEV` (Neon Postgres
    connection strings with the password embedded in the URL),
    `NEXT_PUBLIC_FIREBASE_*`, `GOOGLE_APPLICATION_CREDENTIALS` (path to the
    Firebase Admin credential), `GCP_RENTALS_ACCOUNT` / `GCP_VERTEX_ACCOUNT`
  - Secret Manager in `bcc-admin-prod` and `bcc-admin-staging`
  - Firebase Admin service-account JSON, Firebase **ID tokens**, and
    `__session` cookies captured from a browser or `curl -v`
  - Raw `env` / `printenv` / `gcloud auth` output, Next.js stack traces, and
    Cloud Run or CI logs pasted unscrubbed — `psql` echoes its connection URL
    on error
  - Redact to the shape, not the value:
    `postgresql://<redacted>@ep-xxx.us-east-1.aws.neon.tech/neondb?sslmode=require`,
    `Cookie: __session=<redacted>`
  - A credential that is **already** committed or published is a rotation
    emergency (Neon password reset, key revocation), not an edit — say so
    immediately; removing the text does not un-publish it.
- **Customer / staff data:** `reservations` (renters' real names, emails,
  phone numbers, notes) and `app_users` (staff emails, Firebase UIDs). Never
  paste a production row, query result, or screenshot of one. Reproduce
  against the Neon **dev** branch with seeded data to get pasteable evidence.
  Internal `@bachmancc.org` identities already in the committed `CLAUDE.md`
  may be referenced by role ("the bootstrapped admin"); don't add new ones.
- **Synthetic example row:** `Jane Example | jane@example.com | 2026-10-12T14:00:00Z`
- **Unpatched-vulnerability examples for this app:** a mutating server action
  missing its `requireScheduler` / `requireAdmin` guard; a path that escalates
  `app_users.role`; session-cookie forgery or a middleware bypass; a route on
  the live Cloud Run URL reachable without auth; SQL injection into a shared
  table. Route these privately (GitHub Security → Report a vulnerability, or
  straight to the developer), never into a public issue.
  - **Not** in this category, and ordinary public issues: hardening *reviews*
    ("audit that every mutating action calls a role guard first"), and
    **data-integrity bugs** — a missed advisory lock, a capacity-recheck gap,
    a DST boundary error, a double-booking race. File those normally and be
    specific.

## Human-only changes

| Path / action | What a human must do |
|---|---|
| `db/schema.sql`, `scripts/db/` | run `npm run db:apply`, **Neon dev branch first**. An agent may write the schema and the apply script; nothing on a branch may have run DDL. The script prefers `DATABASE_URL_DEV` whenever it is set, so targeting prod needs `DATABASE_URL_DEV= APPLY_TO_PROD=1 npm run db:apply` |
| `Dockerfile`, `next.config.ts`, `.github/workflows/`, Cloud Run env vars, Secret Manager, Firebase console (Authorized Domains, sign-in providers) | deploy, or make the console change — merging alone changes nothing. Label the follow-up `ops` |
| new dependency in `package.json` | approve before it is added; an agent surfaces one rather than installing it |
| `npm run gcp:logins`, `npm run gcp:adc` | **Dave runs these himself.** gcloud here cannot open a browser, so each sign-in waits for a verification code typed into a terminal |
| merging | a human merges every PR. `git merge` and `gh pr merge` are denied to agents |

## Deploy targets

There are no GitHub Environments. CI (`.github/workflows/ci.yml`) builds and
deploys, and asserts the service is reachable afterwards (P8.7). Read Cloud
Run directly for what is actually running:

| Environment | Read-only command that shows what is running | Commit stamp |
|---|---|---|
| Staging | `gcloud run services list --project bcc-admin-staging --region us-east1 --format 'value(metadata.name,status.url,status.latestReadyRevisionName)'` | `commit-sha` revision label |
| Production | `gcloud run services list --project bcc-admin-prod --region us-east1 --format 'value(metadata.name,status.url,status.latestReadyRevisionName)'` | `commit-sha` revision label |

- **No service means "not deployed"** — say exactly that, not `unknown`.
- Don't infer the deployed commit from `master`'s tip; a local deploy can ship
  uncommitted work. If no `commit-sha` label is present, write `unknown`.
- **Access:** Cloud Run is `--allow-unauthenticated` by design and **the app
  is the gate** (Firebase session → `app_users` role), so an un-provisioned
  visitor is denied by the app, not by the platform.
- `gcloud` is often signed out in a fresh devcontainer. Check `gcloud auth
  list`; if it is out, report `unknown` and tell the developer to run
  `gcloud auth login` in their own terminal rather than driving it.

## Labels

Only the GitHub defaults plus these two — don't invent others without asking:

- **ops** — needs a change to live infrastructure (GCP console, DNS, Secret
  Manager, a Cloud Run deploy). Use alongside a kind label, not instead of one.
- **verification** — a manual check that a live system behaves correctly, and
  changes nothing.

A merely *human-owned* task gets neither: a Markdown-only runbook edit is
`documentation`, a decision conversation is `question`.

## Agent-prompt constraints

Every agent prompt carries the rails from
[CLAUDE.md](../CLAUDE.md) — restate the ones the task can actually violate
rather than pasting the whole list:

- **Reservation writes are race-safe** — `pg_advisory_xact_lock` → re-check
  buffered-window capacity → insert, in **one** transaction; multi-item locks
  acquired in stable slug order, all-or-nothing (spec §8).
- **Money is integer cents; time is minutes since local midnight in
  `America/New_York`.** No floats, no stored UTC offsets.
- **Server guards are the only real access boundary** —
  `requireScheduler` / `requireAdmin` first, before parsing input. Never rely
  on hidden UI.
- **Write `admin_audit_log` on every mutation**, on the same transaction
  client as the write.
- `import "server-only"` in any module touching the DB or secrets; env
  validated with Zod at boot (the app must fail to start if a var is missing).
- Tables are reached through `lib/repositories/*` only — no raw SQL in routes.
- **Deactivate, don't delete** (`active=false`, `status='cancelled'`); set
  `items.updated_at = now()` on every edit.
- Import shared scheduler/product types from `@bcc/scheduler`; don't duplicate.
- **No DDL, no deploy, no new dependencies, no merge** — build and verify on a
  branch, then stop.
- The storefront caches the catalog ~30s per instance, so catalog, price and
  category edits reach the storefront within ~30s with no redeploy.
