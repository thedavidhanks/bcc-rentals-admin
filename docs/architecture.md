# BCC Rentals Admin — architecture

What the admin app is, the parts it is built from, and how they work
together, drawn for someone who has never seen it. This page holds the
design, not its status: [the roadmap](./roadmap.md) holds the plan and
why it comes in that order, and
[GitHub](https://github.com/thedavidhanks/bcc-rentals-admin/issues)
holds the issues and progress. Where this page and GitHub disagree,
GitHub is current.

Change this page when a component or a process is added, removed, or
changes state, not as issues close. The system context, container,
and component diagrams always show every planned part, and grow as the
plan does. Edits ride on the branch whose change they describe, so this
page can lag GitHub by one pull request.

Drawn as of 2026-12-30.

## What it is

The Bachman Community Center rents tables, chairs, tents and rooms to
the community. Two apps run that program and they share one database:
a public **storefront**, where a customer browses the catalog and books
and pays, and this **admin app**, where center staff do everything
else.

Staff sign in with a Google account or an email and password and get a
calendar of everything booked, a way to add or edit a reservation, and
screens for prices, products, categories and staff accounts. A
*scheduler* sees the calendar, reservations and prices. An *admin* sees
those plus products, categories and users. Every change records who
made it.

The two apps write the same reservation rows, seconds apart — a staff
member blocking twenty chairs and a customer booking those same chairs
are competing for the same capacity. Almost every design decision here
follows from that: writes take a per-product lock, money is whole
cents, and times are stored as real instants. The app runs on Google
Cloud Run in the center's own GCP organization, and the database is a
Neon Postgres the storefront owns.

## How to read the diagrams

The diagrams follow two standards. The system diagrams use the
[C4 model](https://c4model.com/): a *context* level (the system, its
users, and the systems it talks to), a *container* level (each
separately deployed part), and a *component* level (the parts inside
one container). The process diagrams are
[UML sequence diagrams](https://www.omg.org/spec/UML/). All are
[Mermaid](https://mermaid.js.org/) source in this file, so GitHub
renders them, and every change to one is a reviewed diff.

Every part carries its state in its outline, not only its color, so
the state survives a greyscale print and a colorblind reader:

| State | Drawn as | Means |
|---|---|---|
| Complete | solid green outline, filled | On the base branch, and no open issue changes it |
| In progress | dashed amber outline | On the base branch or an open branch, and an open issue still changes it |
| Planned | dotted grey outline, faint text | Not built yet; a phase or an issue plans it |

Things outside the system (its users, other teams' services, vendors,
GitHub) have a plain outline: their state is not this team's. A solid
arrow is an interaction that runs today; a dotted arrow is planned.

## System context

```mermaid
flowchart LR
  classDef complete fill:#e6f4ea,stroke:#1e7e34,stroke-width:2px,color:#000
  classDef inprogress fill:#fff8e1,stroke:#b8860b,stroke-width:2px,stroke-dasharray:6 3,color:#000
  classDef planned fill:#f8f9fa,stroke:#6c757d,stroke-width:1.5px,stroke-dasharray:2 3,color:#6c757d
  classDef external fill:#ffffff,stroke:#444,stroke-width:1px,color:#000

  staff(["Center staff<br/><i>scheduler or admin</i>"]):::external
  public(["The public"]):::external

  admin["<b>BCC Rentals Admin</b><br/>Manage the catalog, prices and<br/>the reservation calendar"]:::complete

  storefront["BCC Rentals Storefront<br/><i>separate repo</i>"]:::external
  db[("Rentals database<br/><i>Neon Postgres</i>")]:::external
  firebase["Firebase Authentication<br/><i>GCP Identity Platform</i>"]:::external
  email["Email delivery<br/><i>for staff invitations</i>"]:::planned

  staff -- "signs in and administers" --> admin
  public -- "browses, books and pays" --> storefront

  admin -- "reads and writes the shared<br/>catalog and reservations" --> db
  storefront -- "reads and writes the same rows" --> db
  admin -- "verifies who the signer is" --> firebase
  admin -. "invitation to a new staff member" .-> email
```

## Containers

```mermaid
flowchart TB
  classDef complete fill:#e6f4ea,stroke:#1e7e34,stroke-width:2px,color:#000
  classDef inprogress fill:#fff8e1,stroke:#b8860b,stroke-width:2px,stroke-dasharray:6 3,color:#000
  classDef planned fill:#f8f9fa,stroke:#6c757d,stroke-width:1.5px,stroke-dasharray:2 3,color:#6c757d
  classDef external fill:#ffffff,stroke:#444,stroke-width:1px,color:#000

  staff(["Center staff"]):::external

  subgraph browser["Staff browser"]
    client["Admin web pages<br/><i>Next.js App Router, React</i>"]:::complete
    websdk["Sign-in widget<br/><i>Firebase Web SDK</i>"]:::complete
  end

  subgraph gh["GitHub"]
    repo["Repository and pull requests"]:::external
    ci["Test and deploy pipeline<br/><i>GitHub Actions</i>"]:::inprogress
  end

  subgraph prod["GCP project bcc-admin-prod"]
    run["Admin service<br/><i>Cloud Run, Next.js standalone,<br/>scales to zero</i>"]:::complete
    ar["Container image<br/><i>Artifact Registry</i>"]:::complete
    sm["Database password<br/><i>Secret Manager</i>"]:::complete
    domain["admin.bachmancc.org<br/><i>custom domain</i>"]:::planned
  end

  subgraph staging["GCP project bcc-admin-staging"]
    stagerun["Staging service<br/><i>Cloud Run</i>"]:::planned
  end

  subgraph vendors["Shared and vendor services"]
    db[("Rentals database<br/><i>Neon Postgres, pooled</i>")]:::external
    idp["Firebase Authentication"]:::external
    sfront["Storefront service<br/><i>Cloud Run, separate repo</i>"]:::external
  end

  staff -- "HTTPS" --> client
  client -- "page requests and form posts" --> run
  websdk -- "signs in, returns an ID token" --> idp
  client -- "posts the ID token for a<br/>session cookie" --> run

  run -- "verifies tokens, mints the<br/>session cookie" --> idp
  run -- "reads and writes over TLS" --> db
  run -- "reads the password at start" --> sm
  sfront -- "reads and writes the same rows" --> db

  repo -- "every pull request and merge" --> ci
  ci -- "pushes the image" --> ar
  ci -- "deploys the image" --> run
  ci -. "deploys first to staging" .-> stagerun
  domain -. "will route staff traffic" .-> run
  stagerun -. "reads a separate database branch" .-> db
```

## Components of the admin service

```mermaid
flowchart TB
  classDef complete fill:#e6f4ea,stroke:#1e7e34,stroke-width:2px,color:#000
  classDef inprogress fill:#fff8e1,stroke:#b8860b,stroke-width:2px,stroke-dasharray:6 3,color:#000
  classDef planned fill:#f8f9fa,stroke:#6c757d,stroke-width:1.5px,stroke-dasharray:2 3,color:#6c757d
  classDef external fill:#ffffff,stroke:#444,stroke-width:1px,color:#000

  envcfg["Settings check<br/><i>lib/env, lib/public-env</i><br/>refuses to start if one is missing"]:::complete
  mw["First-pass gate<br/><i>middleware.ts, edge runtime</i><br/>cookie present or go to login"]:::complete
  sessionapi["Session endpoint<br/><i>/api/auth/session</i>"]:::complete
  guards["Permission guards<br/><i>lib/auth/guards</i><br/>the real boundary"]:::complete

  pages["Screens<br/><i>calendar, reservations, prices,<br/>products, categories, users, profile</i>"]:::complete
  actions["Form handlers<br/><i>server actions, one set per screen</i>"]:::complete

  calendarlogic["Calendar layout<br/><i>lib/calendar</i><br/>week, month, bars"]:::complete
  booking["Booking engine<br/><i>lib/scheduler/client</i><br/>locks, capacity, inserts"]:::complete
  shared["Shared rules<br/><i>@bcc/scheduler</i><br/>also the storefront's"]:::inprogress
  repos["Table access<br/><i>lib/repositories</i>"]:::complete
  audit["Audit writer<br/><i>admin_audit_log</i>"]:::complete
  pool["Database pool<br/><i>lib/db</i>"]:::complete

  mw --> pages
  pages --> guards
  actions --> guards
  pages --> calendarlogic
  pages --> repos
  actions --> booking
  actions --> repos
  actions --> audit
  sessionapi --> guards
  booking --> shared
  booking --> pool
  repos --> pool
  audit --> pool
  guards --> repos
  envcfg -. "validated before anything serves" .-> pool
```

## Processes

One sequence diagram per process, in the order a staff member meets
them. Each heading carries the process's state. A process whose work
has begun has its sequence drawn, with guesses marked where the issues
have not settled it. A process whose work has not begun is a
placeholder linking its phase, so the page never draws a design nobody
has started.

### Sign in and get the right permissions (complete)

The cookie check at the edge only redirects; it is not what keeps
anyone out. Every screen and every form handler asks the guards again,
on the server, and the role comes from the database, not from the
token.

```mermaid
sequenceDiagram
  autonumber
  actor S as Center staff
  participant B as Browser
  participant M as First-pass gate
  participant A as Session endpoint
  participant F as Firebase Authentication
  participant G as Permission guards
  participant DB as Rentals database

  S->>B: open the calendar
  B->>M: GET /calendar
  M-->>B: no session cookie, redirect to /login
  S->>B: Google sign-in, or email and password
  B->>F: sign in
  F-->>B: ID token
  B->>A: POST /api/auth/session with the ID token
  A->>F: verify the token, mint a session cookie
  F-->>A: session cookie
  A-->>B: httpOnly cookie, 14 days
  B->>M: GET /calendar again
  M->>G: cookie present, hand to the page
  G->>F: verify the session cookie
  F-->>G: Firebase UID
  G->>DB: look up the UID in app_users
  DB-->>G: role, exemption flag, or nothing
  alt no row, or the account is inactive
    G-->>S: access denied
  else outside the allowed email domain, and not an invited account
    G-->>S: access denied
  else scheduler or admin
    G-->>S: the calendar, with only what the role allows
  end
```

### Book or block products without double-booking (complete)

The one process the whole app is shaped around. A staff member and a
customer can ask for the last twenty chairs at the same instant, and
exactly one of them may get them. Every product in the booking is
locked before any capacity is read, and the locks are taken in a fixed
order so two bookings that overlap can never deadlock. Nothing is
written unless every product on every date fits.

```mermaid
sequenceDiagram
  autonumber
  actor S as Scheduler
  participant P as Add reservation screen
  participant H as Form handler
  participant E as Booking engine
  participant DB as Rentals database

  S->>P: products, quantities, date, start and end time, repeat rule
  P->>H: submit
  H->>H: check the fields, expand the repeat into occurrences
  H->>H: turn Eastern local times into real instants
  H->>DB: BEGIN
  loop each product, in a fixed order
    H->>DB: take that product's lock until commit
  end
  loop each product on each occurrence
    H->>DB: how much is already reserved in the window, plus its buffer
    DB-->>H: quantity already taken
  end
  alt anything would exceed capacity
    H->>DB: ROLLBACK
    H-->>S: which product and date clashed, with the form still filled in
  else everything fits
    E->>DB: insert the reservation rows, grouped as one booking
    H->>DB: record who did it in the audit log
    H->>DB: COMMIT
    H-->>S: booked, and visible on the calendar
  end
```

### Cancel without losing the history (complete)

Nothing is ever deleted. A cancelled reservation keeps its row and its
contact details, and capacity comes back because only non-cancelled
rows count toward a product's limit. Retiring a product works the same
way: it is marked inactive, and its booking history survives.

```mermaid
sequenceDiagram
  autonumber
  actor S as Scheduler
  participant P as Reservation screen
  participant H as Form handler
  participant DB as Rentals database

  S->>P: cancel this booking
  P->>H: submit, with the booking's id
  H->>DB: set every row in the group to cancelled
  H->>DB: record who did it in the audit log
  DB-->>H: committed together
  H-->>S: shown as cancelled, and the capacity is free again
```

### Invite a staff member (in progress)

An admin invites someone by email address before that person has ever
signed in. The invitation is a real row with no Firebase UID yet; the
UID is bound the first time they sign in and prove the address. Two
An invitation is also the center's way of letting in someone whose
address is outside its own email domain: inviting a person is an
explicit decision about that person, so their account is marked exempt
from the domain check once, when the invitation is made, and stays
exempt. One thing is still open — no invitation email is actually sent
yet, so the admin has to tell the person some other way
([Issue #2](https://github.com/thedavidhanks/bcc-rentals-admin/issues/2)).

```mermaid
sequenceDiagram
  autonumber
  actor A as Admin
  participant U as Users screen
  participant H as Form handler
  participant DB as Rentals database
  actor N as The invited person
  participant G as Permission guards

  A->>U: invite this email address, as scheduler or admin
  U->>H: submit
  H->>DB: add an account row with no UID, not yet active,<br/>exempt from the email-domain check
  H->>DB: record who did it in the audit log
  H-->>A: shown as a pending invitation
  Note over H,N: planned - send the invitation email
  N->>G: signs in for the first time with that address
  G->>DB: match the verified address to the pending row
  G->>DB: bind the Firebase UID and activate the account
  G-->>N: signed in, with the role the admin chose
```

### An edit here reaches the storefront (in progress)

There is no message between the two apps and no deploy involved. They
share rows, and the storefront re-reads the catalog about every thirty
seconds per running instance, so a price change or a staff block shows
up on the public site within roughly that long.
[Issue #3](https://github.com/thedavidhanks/bcc-rentals-admin/issues/3)
is the check that proves it against the running systems.

```mermaid
sequenceDiagram
  autonumber
  actor S as Center staff
  participant AD as Admin service
  participant DB as Rentals database
  participant SF as Storefront service
  actor C as A customer

  S->>AD: change a price, or block out twenty chairs
  AD->>DB: write the shared rows
  Note over SF: its catalog cache expires, about every 30 seconds
  SF->>DB: re-read the catalog and availability
  C->>SF: browse, and try to book those chairs
  SF->>DB: check capacity under the same per-product lock
  DB-->>SF: the blocked quantity is already taken
  SF-->>C: the new price, and only what is really free
```

### Ship a change to production (in progress)

Only a reviewed pull request whose tests passed can become the trunk,
and merging the trunk deploys it. The deploy asserts its own result
rather than trusting the exit code, because the deploy command can
report success for a service that answers every visitor with a refusal.
Still open: a staging service to deploy to first
([Issue #25](https://github.com/thedavidhanks/bcc-rentals-admin/issues/25)),
and a required approval before production
([Issue #27](https://github.com/thedavidhanks/bcc-rentals-admin/issues/27)).

```mermaid
sequenceDiagram
  autonumber
  actor D as Developer
  participant GH as GitHub
  participant CI as Test and deploy pipeline
  participant AR as Artifact Registry
  participant R as Admin service

  D->>GH: open a pull request
  GH->>CI: run lint, types and tests
  CI-->>GH: green
  D->>GH: a human reads the diff and merges
  GH->>CI: deploy the trunk
  CI->>CI: sign in to Google Cloud with a short-lived token
  CI->>AR: build and push the image
  Note over CI: planned - deploy to staging and wait for an approval
  CI->>R: deploy, with the database password from Secret Manager
  CI->>R: is the public invoker binding really there
  CI->>R: can an anonymous visitor actually reach it
  alt either check fails
    CI-->>D: the deploy fails loudly
  else both pass
    R-->>D: the new revision is live
  end
```
