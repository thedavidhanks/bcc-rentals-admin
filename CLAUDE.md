# CLAUDE.md — BCC Rentals Admin

Guidance for Claude Code working in this repo. Read this before touching code.

## What this is

An authenticated web app for **Bachman Community Center staff** to administer the BCC Rentals catalog and
calendar. It is a **separate repo** from the storefront (`bcc-rentals-frontend`) but
**shares the storefront's Neon Postgres database** as the single source of truth. The
admin app is a **second writer** to the same catalog + reservation tables; the storefront
is unchanged by anything here.

- **Full spec:** [docs/ADMIN_APP_SPEC.md](./docs/ADMIN_APP_SPEC.md) — authoritative requirements.
- **Open work:** [Project #4](https://github.com/users/thedavidhanks/projects/4) + the repo's
  [issues](https://github.com/thedavidhanks/bcc-rentals-admin/issues) — the task tracker since
  **2026-10-05**. Issue titles keep their plan-ID prefix (`P11.5 — …`), so plan IDs stay greppable.
- **Roadmap:** [docs/roadmap.md](./docs/roadmap.md) — what each phase is *for*, in plain
  English, plus "Where the system is today". Owned by `github-workflow:update-roadmap`. **Not** a
  status table and **not** an archive.
- **Archive / agent notes:** [docs/EXECUTION_PLAN.md](./docs/EXECUTION_PLAN.md) — the
  completed-task → commit archive, agent-wave working notes, open questions, unfiled findings.
- **Progress log:** [docs/LOG.md](./docs/LOG.md) — dated narrative of what landed and why.

## The three things that will corrupt data if you skip them

1. **Reservation writes must be race-safe.** The storefront books the same rows under a
   per-item Postgres **advisory lock** (`pg_advisory_xact_lock`). Every reservation row
   this app writes MUST use the identical pattern — lock → re-check buffered-window
   capacity → insert — inside **one transaction**. Multi-item bookings: acquire locks in
   **stable slug order**, check every (item × occurrence), all-or-nothing. See spec §8.
   Skip this and a staff block + a customer booking can both claim the last unit.
2. **Money is integer cents; time is minutes since local midnight in `America/New_York`.**
   No floats, no stored UTC offsets. `days_of_week` is `smallint[]`, `0=Sun..6=Sat`,
   `null`=every day. `start_minute`/`end_minute` are 0–1440, both-null-or-both-set,
   `end > start`. Reservation `start_at`/`end_at` are `timestamptz` (real instants) —
   convert to Eastern only for display and hours validation.
3. **Do not assume users have Google accounts.** Auth is Firebase Authentication / GCP
   Identity Platform, provider-agnostic (Google, GitHub, Facebook, Apple, Email/Password).
   The Firebase **UID** is the durable account id; `app_users.role` in the DB is the
   canonical permission store. Verify tokens server-side; deny unknown users.
   **Current state (Q2 answered 2026-07-26, staging):** Firebase config for project
   **`bcc-admin-staging`** is in `.env.local` (`NEXT_PUBLIC_FIREBASE_*`); enabled sign-in
   methods for launch are **Google + Email/Password** (GitHub/Facebook/Apple deferred —
   re-add to `PROVIDERS` when their OAuth apps are registered). Both halves are now **real**:
   the **client** (`lib/auth/firebase-client.ts` — real Web SDK; `firebase` installed) does
   Google popup + `signInWithEmailPassword`, `app/login` renders Email/Password inputs + the
   Google button, and the **server** (`lib/auth/session.ts`, **P4.2 done**; `firebase-admin`
   installed) does real `verifyIdToken` → `createSessionCookie` → `verifySessionCookie` (ADC on
   Cloud Run; `GOOGLE_APPLICATION_CREDENTIALS` key only for local dev). UID→role lookup and
   `requireScheduler`/`requireAdmin` guards are real. The dev-bypass role picker still coexists
   in the seam locally (`AUTH_DEV_BYPASS`; forced off in prod). Only remaining Q2 item: add
   Authorized Domains at deploy (P8.3). End-to-end real sign-in works today against localhost.
   **First admin bootstrapped (Q3, 2026-08-05):** a `role=admin` row exists in the **prod**
   `app_users`. One follow-up in flight (see EXECUTION_PLAN P4.4/P8.4): the interim admin is a
   Gmail identity (`dphanks@gmail.com`) being **swapped for a `@bachmancc.org` identity** — the
   replacement Firebase user already exists in `bcc-admin-staging`
   (`uid=aOcGPdPctZMhw6TFeMqgIkyvLio1`, `dhanks@bachmancc.org`); the idempotent swap SQL (upsert
   new + delete Gmail row) is the last step, followed by a prod sign-in before
   `ALLOWED_EMAIL_DOMAIN=bachmancc.org` is set (a Gmail admin is locked out the moment that guard
   is enabled). Note the running app authorizes against `DATABASE_URL` only (never `DATABASE_URL_DEV`),
   and local `.env.local` `DATABASE_URL` points at **prod** — so local sign-in works via
   `bcc-admin-staging` + prod roles with no deploy. The **dev** branch has **0** `app_users`; only
   add an admin there if `DATABASE_URL` is later repointed at dev for local development.

## Architecture

- **Stack:** Next.js (App Router) + TypeScript + `pg`. Deploys to GCP Cloud Run
  (`us-east1`, scale-to-zero), `output: 'standalone'`. Secrets in Secret Manager.
- **Monorepo:** npm workspaces. Shared code lives in `packages/scheduler` (`@bcc/scheduler`,
  P9.2) and is consumed via workspaces + `tsconfig` paths / `transpilePackages` — **no build
  step**. Import the common scheduler/product surface from `@bcc/scheduler`; do **not**
  re-duplicate it. Consolidating the remaining `TODO(P9)` copies is P9.3/P9.4.
- **DB:** the storefront's Neon Postgres. Runtime uses the **pooled** endpoint
  (`DATABASE_URL`); `DATABASE_URL_DEV` is for one-off DDL/tooling only. Access via `pg`
  `Pool`; wrap multi-statement writes in a transaction. **Dev-branch-first still holds** —
  the Neon **dev** branch is live and carries the full §5 schema (verified 2026-08-05; it did
  **not** auto-delete). The **prod** branch also has the §5 schema now (P8.4). Note the apply
  script (`scripts/db/apply-schema.mjs`) **prefers `DATABASE_URL_DEV` whenever it is set**, so
  targeting prod requires clearing it for that one call:
  `DATABASE_URL_DEV= APPLY_TO_PROD=1 npm run db:apply`.
- **Auth model on Cloud Run:** `--allow-unauthenticated` at the platform layer; the
  **app** is the gate (Firebase verify in middleware → `app_users` lookup authorizes).
- **Roles:** `scheduler` (calendar, reservations, prices) and `admin` (all that + products,
  categories, users). Enforce on the **server** in every mutating route/action —
  `requireScheduler` / `requireAdmin`. Never rely on hidden UI.

## GCP layout (org `bachmancc.org`, id `513346324292`)

Built under phase P10. Folder **`bcc-rentals`** (`873642981137`) holds four projects, one
per app × environment, all on billing account `01E5FF-02B2AA-CE23CF` (`bachmancc-billing`):

- `bcc-storefront-prod` (`259601604284`) · `bcc-storefront-staging` (`78017895905`)
- **`bcc-admin-prod` (`305395393303`)** ← this app's deploy target · `bcc-admin-staging` (`612782676839`)

Each project has APIs enabled (`run`, `artifactregistry`, `identitytoolkit`, `secretmanager`,
`iam`, `cloudbuild`) and a least-privilege `run-runtime@<project>.iam.gserviceaccount.com` SA
(deploy Cloud Run **as this SA**, not the default compute SA). `bcc-admin-prod` Secret Manager
holds the `DATABASE_URL` secret with `run-runtime` granted `secretAccessor` on it.

- The **storefront** now also runs in the org — redeployed to `bcc-storefront-staging`
  (`https://bcc-rentals-78017895905.us-east1.run.app`). Its personal-account original
  (`dphanks@gmail.com`) was **not** migrated: the org enforces **domain-restricted sharing**
  (`iam.allowedPolicyMemberDomains`) by default, which blocks moving externally-owned projects
  in or adding non-`@bachmancc.org` identities to any org resource.
- **Deploy gotcha:** keep every IAM *identity* member `@bachmancc.org` — and
  `--allow-unauthenticated` is **not** exempt. **Corrected 2026-11-10**, after the first
  production deploy proved otherwise: the `allUsers` invoker binding is *rejected* by
  `iam.allowedPolicyMemberDomains` with `FAILED_PRECONDITION: One or more users named in the
  policy do not belong to a permitted customer`. Worse, `gcloud run deploy` downgrades that to a
  **warning** and still exits `0`, so a deploy reports success while the service returns `403`
  to every caller — see
  [Issue #21](https://github.com/thedavidhanks/bcc-rentals-admin/issues/21). **Prerequisite for
  the first public deploy:** a **human** holding org-level `roles/orgpolicy.policyAdmin` applies
  a **project-scoped exception** to that constraint on `bcc-admin-prod`, then re-runs the
  `allUsers`/`run.invoker` binding — commands and verification in
  [docs/DEPLOY_CLOUD_RUN.md §3.3](./docs/DEPLOY_CLOUD_RUN.md) (§5.2 is the same remedy for the
  WIF binding). Note `roles/resourcemanager.organizationAdmin` is **not** sufficient: it carries
  only `orgpolicy.policy.get` / `policies.list`. CI asserts the service is reachable after every
  deploy (P8.7), so this failure mode can no longer ship green.

## Schema

- **Existing (storefront-owned), read the spec §4:** `items`, `item_prices`, `categories`,
  `item_categories`, `reservations`. Respect the check constraints.
- **New (this app adds, spec §5):** `app_users`, `reservation_groups`, `reservation_series`,
  plus `reservations.group_id` / `reservations.series_id`, and `admin_audit_log`. All
  idempotent (`CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`). FK creation order:
  `reservation_series` → `reservation_groups` → `ALTER reservations` → `admin_audit_log`.
- Lives in `db/schema.sql`, applied by `scripts/db/apply-schema.mjs`. **Dev branch first.**
- Write to `admin_audit_log` on **every** mutation.

## Conventions

- Deactivate, don't delete: products use `active=false`; cancelled reservations use
  `status='cancelled'` (keeps history + frees capacity via the partial index). Set
  `items.updated_at = now()` on every edit.
- `import "server-only"` in any module that touches the DB or secrets.
- Validate env with Zod at boot — the app must **fail to start** if a required var is
  missing (see spec §11 for the var list).
- Match storefront row shapes when reading/writing shared tables — when unsure, mirror
  the storefront's `seed-products.mjs` / `repository.ts` shapes described in the spec.

## Commands

```bash
npm install            # first, in a fresh checkout (node_modules is not committed)
npm run dev            # local dev server
npm run build          # standalone production build
npm run lint           # eslint
npm run typecheck      # tsc --noEmit
npm test               # vitest run
npm run db:apply       # apply db/schema.sql to DATABASE_URL_DEV (dev branch); refuses
                       # prod unless APPLY_TO_PROD=1. Never run against prod without go-ahead.
npm run gcp:adc        # re-mint the local Firebase Admin credential (see below)
npm run gcp:logins     # renew BOTH ADC files: gcp-admin → bcc-admin-adc.json, then dh55 → default
```

### When Dave asks you to renew the Google logins — `npm run gcp:logins`

[scripts/gcp/refresh-gcp-logins.sh](./scripts/gcp/refresh-gcp-logins.sh) renews both ADC files.
It backs up the default ADC, logs in as the account in `GCP_RENTALS_ACCOUNT` with the same
impersonation as `gcp:adc`, moves that file to `bcc-admin-adc.json`, and then logs in as the
account in `GCP_VERTEX_ACCOUNT`. It verifies the account after each login and restores the
backup on failure. The full procedure is in
[README.md § Renewing both Google logins](./README.md#renewing-both-google-logins--npm-run-gcplogins).
Both account emails live in `.env.local`, never in tracked files.

**Dave always runs this script himself. Never run it, or `npm run gcp:adc`, yourself.** gcloud
in this container cannot open a browser, so each sign-in waits for a verification code typed
into the terminal, and your shell has no terminal input. When Dave asks you to renew the
logins, or when a command fails with an expired Google credential (for example `invalid_grant`
or `Reauthentication is needed`), follow these rules:

1. Give Dave these commands to run in a VS Code terminal inside this container:
   `cd /workspaces/bcc-rentals-admin` and then `npm run gcp:logins`.
2. Tell Dave the order of the two sign-ins. He signs in as the account in
   `GCP_RENTALS_ACCOUNT` first and as the account in `GCP_VERTEX_ACCOUNT` second. For each
   one, he opens the printed URL, signs in, and pastes the verification code back into the
   terminal.
3. Tell Dave that a successful run ends with `Done.` and the paths of both credential files.
4. If Dave pastes an error, explain it. Each error names the failed step and what to rerun.
5. If only the admin credential expired, give Dave `npm run gcp:adc` instead. It never touches
   the `GCP_VERTEX_ACCOUNT` credential.
6. This container's gcloud config is its own Docker volume. If the `bcc-rentals-frontend`
   container also needs a login, remind Dave to run the script there too.
7. Never print the contents of any credential file or its `.bak` copies.

An identical copy of the script lives in `bcc-rentals-frontend`. Edit both copies together.

### Refreshing the local Firebase Admin credential — `npm run gcp:adc`

Two ADC files live side by side in `~/.config/gcloud`, and only one of them is ours:

| file | identity | used for |
| --- | --- | --- |
| `application_default_credentials.json` | `dh55@rice.edu` | GCP agents — **not this project; must survive** |
| `bcc-admin-adc.json` | `gcp-admin@bachmancc.org` impersonating `firebase-adminsdk-fbsvc@bcc-admin-staging` | this app's local `GOOGLE_APPLICATION_CREDENTIALS` |

When the admin credential expires, run **`npm run gcp:adc`**
([scripts/gcp/refresh-admin-adc.sh](./scripts/gcp/refresh-admin-adc.sh)) and sign in as
**`gcp-admin@bachmancc.org`**. Add `-- --no-launch-browser` if the devcontainer's localhost
callback never returns; `-- --help` lists the rest.

Two things the script exists to get right — reproduce them if you ever do this by hand:

- **It must be an impersonated SA credential, not a plain user login.**
  `gcloud auth application-default login` *without* `--impersonate-service-account` yields
  `type: "authorized_user"`, which **cannot sign** — so `createSessionCookie()` fails at
  runtime (see the credential-resolution comment in `lib/auth/session.ts`). The script
  defaults to impersonation and refuses to install anything of the wrong `type`.
- **The default ADC must not be collateral damage.** `gcloud` always writes the *default*
  path, so the script runs the login inside a throwaway `CLOUDSDK_CONFIG` dir and copies the
  result to `bcc-admin-adc.json`; the rice.edu file is never written (a sha256 guard restores
  it if that ever stops being true). It keeps **one** rolling `bcc-admin-adc.json.bak` — don't
  go back to hand-made `.bak2`/`.bak3` piles.

Signing in as the wrong Google account fails the impersonation check *before* anything is
installed, so a misfire leaves the working credential in place. `.env.local` is never touched.

## Safety rails

- **`.env.local` contains live production secrets** (Neon prod creds, etc.). Never commit
  it, never paste its contents into agent prompts, PRs, or logs.
- **No agent runs DDL against the shared DB or deploys** without explicit human approval.
  Agents may *write* `schema.sql` and the apply script; a human *runs* it, dev branch first.
- The storefront caches the catalog ~30s per instance, so catalog/price/category edits
  appear on the storefront within ~30s automatically — no redeploy needed.

## Working style

- **Delegate to agents by default.** The agents now ship with the **`github-workflow` plugin**,
  not this repo: `code-writer` (branch → test-engineer → stop), `test-engineer`,
  `code-improvement-advisor`, `ui-ux-front-end-test-engineer`, `general-worker`,
  `work-distributor`. Reserve `main` for decisions, wiring, and anything touching the shared
  production DB or deployment. (`graphic-designer` was never in `.claude/agents/` and is not in
  the plugin — the board's `Owner: graphic-designer` means a human design pass.)
- **Agent model:** the plugin's agents use the bare `opus` / `sonnet` aliases, which this
  Vertex deployment cannot resolve on its own — so `.claude/settings.json` maps them with
  `ANTHROPIC_DEFAULT_OPUS_MODEL=claude-opus-5-5` and
  `ANTHROPIC_DEFAULT_SONNET_MODEL=claude-sonnet-5`. Don't remove either. Verified 2026-09-02:
  `claude-sonnet-5` and `claude-opus-5` **work** as full IDs; bare `claude-sonnet`, bare
  `claude-opus`, and the Agent-tool enum `sonnet` (it resolves to `claude-sonnet-4-5@20250929`)
  all fail instantly with `model_not_found` — so never pass a bare alias as a per-call `model:`
  override. Two gotchas: **agent definitions are cached at session start**, so a plugin update
  or a settings change needs a session restart before it takes effect; and `code-writer` spawns
  `test-engineer` internally, so a `model:` override on the parent does **not** rescue a broken
  child pin. When in doubt, smoke-test with a one-line "reply OK" agent before launching a long
  wave.
- **Branches reach `master` through a pull request, merged by a human.** The permission guard
  denies both `git merge` and `gh pr merge` to agents. Agents build/verify on a branch and
  stop; `github-workflow:open-pull-request` opens the PR with `Closes #<N>` in its body (so the merge
  closes the issue and flips the board to `Done`); a human reads the diff and merges.
- **Resume from the board, not a file:**
  `gh issue list --repo thedavidhanks/bcc-rentals-admin --state open`. The `Status` field
  distinguishes `Ready` from `Blocked`; each issue is a self-contained briefing. Reading the
  project needs the `project` token scope (`gh auth refresh -s project`).

### Skills — one job each, no overlap

Most of the workflow comes from the **`github-workflow` plugin**
([thedavidhanks/github-workflows](https://github.com/thedavidhanks/github-workflows)), enabled
for this repo in `.claude/settings.json`. Its skills are project-agnostic and are namespaced
`github-workflow:<name>`; everything BCC-specific — board, phases, checks and their caveats,
secrets, PII, human-only paths, deploy commands, labels, agent rails — lives in
[.claude/github-workflow.md](./.claude/github-workflow.md), which takes precedence over this
file. **Change a project fact there, not in a copy of a skill.**

| Want to… | Skill | Writes |
| --- | --- | --- |
| know where the project stands | `github-workflow:project-status` | nothing (read-only) |
| know only what to work on next | `github-workflow:next-issue` | nothing (read-only) |
| file a bug, finding, or new task | `github-workflow:create-github-issue` | a GitHub issue |
| turn an issue into an agent work order | `next-task-prompt` *(local)* | `docs/prompts/*.md` |
| ship a finished branch | `github-workflow:open-pull-request` | a PR; calls `update-roadmap` + `update-architecture` |
| sync the phase plan with GitHub | `github-workflow:update-roadmap` | `docs/roadmap.md` only |
| sync the C4 / sequence diagrams | `github-workflow:update-architecture` | `docs/architecture.md` only |
| record work that just merged | `update-plan` *(local)* | the issue, the board, `docs/LOG.md`, the archive |

`next-issue` is the single definition of "what's next" — `project-status` §5,
`next-task-prompt`, and `update-plan` all defer to it rather than re-deriving it.
`update-roadmap` is the only writer of `docs/roadmap.md`. `update-plan` and `next-task-prompt`
stay **local** because the plugin has no equivalent: nothing in it writes `docs/LOG.md`, the
`docs/EXECUTION_PLAN.md` archive, or a work-order file. `update-plan` runs **after** a human
merge, never before.

The plugin also installs a `PreToolUse` hook that **denies `gh pr create`** until
`update-roadmap` and `update-architecture` have checked their pages at the branch's current
`HEAD`. Running `github-workflow:open-pull-request` satisfies both; a hand-rolled `gh pr create`
will be blocked until they run. `docs/architecture.md` does not exist yet, so every PR reports
"No architecture page yet" until it is drafted or
`.claude/github-workflow.md` sets **Architecture page: none**.

## Storefront reference files (per spec — repo now available, not vendored here)

The spec cites `lib/scheduler/{db,client,policy}.ts`, `lib/products/{types,repository}.ts`,
`lib/env.ts`, `scripts/db/apply-schema.mjs`, `docs/DEPLOY_CLOUD_RUN.md` from the storefront.

**Storefront repo:** https://github.com/thedavidhanks/bcc-rentals-frontend (public,
default branch `main`). It is not vendored into this repo. **Copy** the scheduler module
from there rather than reimplementing (spec §8: "Copying is safer than reimplementing"),
and reconcile any spec-pseudocode reimplementations against it.

The shared-code consolidation (execution-plan phase P9) is the durable home for this common
surface. **P9.2 has landed:** the shared package `@bcc/scheduler` (`packages/scheduler`) now
exports `scheduler/{errors,policy,types}` + `products/types` — import from it, don't
duplicate. Remaining: P9.3 refactors **both** storefront and admin to consume the package and
removes the duplicated copies; P9.4 reconciles the `TODO(P9)` markers against the canonical
implementation. Q1 is answered.
</content>
