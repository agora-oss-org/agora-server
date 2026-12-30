# 🗺️ Agora Roadmap

The living index of where Agora is headed — what's designed and ready to build, what's committed
but not yet designed, and what's on the research horizon. Each item links to its real document;
this file holds **no content of its own**, only pointers + status, so it can't drift far.

> **How work flows here:** an idea is brainstormed into a **spec**
> (`docs/superpowers/specs/YYYY-MM-DD-<topic>-design.md`), the spec becomes an executable **plan**
> (`docs/superpowers/plans/YYYY-MM-DD-<topic>.md`), and the plan is executed task-by-task (TDD,
> per-task commits when authorized). When something ships it moves to `CHANGELOG.md` and drops off
> this page. Update this file whenever a spec/plan lands or ships.

_Last updated: 2026-12-30_

## 🔨 Ready to execute (spec + plan approved)

| Item | Spec | Plan |
|---|---|---|
| **Space-scoped stewards** — steward grants bound to a space: scoped caseload, scoped case-opened notifications, space-admin-managed benches, admin SPA scoping. Foundation for per-space self-governance. | [spec](docs/superpowers/specs/2026-07-17-space-scoped-stewards-design.md) | [plan](docs/superpowers/plans/2026-07-17-space-scoped-stewards.md) |
| **Store Phase 1** — per-project opt-in store: coin economy + digital cosmetics, append-only ledger, atomic purchases, equip/render contract. | [spec](docs/superpowers/specs/2026-07-17-store-marketplace-design.md) | [plan](docs/superpowers/plans/2026-07-18-store-phase1.md) |

## 🧭 Committed follow-ons (design owed, seams already reserved)

- **Space self-governance, phases 2–3** — the per-space opt-in flag gating bench management, then
  **elections** (members electing their stewards/moderators; terms, quorums). Both build on the
  space-scoped-stewards foundation's `grantProjectRole` seam — see that spec's §9 for the reserved
  seams. A possible phase 4 generalizes the `StewardScope` pattern to space-scoped views of the
  other admin tabs (dashboard/moderation/settings).
- **Store Phase 2** — the real-money rail: coin top-ups + fulfilled physical merch. Same spec as
  Phase 1 ([design §Phase 2](docs/superpowers/specs/2026-07-17-store-marketplace-design.md)).
- **Store follow-ons** — the admin SPA **Store tab** (spec §3.7; plans separately once the Phase 1
  API lands), SDK `useStore*` hooks + demo Store tab (sibling-repo cycles), and the reserved
  `item-back-in-stock` / `stipend-available` notification kinds (deferred in the
  [Phase 1 plan](docs/superpowers/plans/2026-07-18-store-phase1.md) → "Deliberately NOT in this plan").
- **Stewardship "Watch"** — proactive harm-pattern spotting, the 🔜-marked tier of
  [STEWARDSHIP.md](docs/STEWARDSHIP.md) (the caseload + mediation channels are live).
- **Secure-chat diag harness** — shared `traceparent` correlation id + `chat-diag` emitting the
  normalized event schema natively: [SECURE-CHAT-DIAG-HARNESS.md](docs/SECURE-CHAT-DIAG-HARNESS.md).

## 📚 Design backlog (proposals, not yet committed)

- **[PROPOSED.md](docs/PROPOSED.md)** — server changes surfaced by the `agora-demo` compatibility
  harness, tagged by contract impact (🟢 compat / 🟡 additive / 🔴 hard divergence). Several sections
  have since shipped (see its in-file status banners); the rest remain the contract-facing backlog.

- **[Abuse defense & detection](docs/superpowers/specs/2026-12-29-abuse-defense-brainstorm.md)** —
  threat catalogue, signal ledger → detection → actions/appeals → account linking. Inherits the deferred
  items from the superseded search-auth/abuse-defaults spec. Project 1 —
  [signal ledger](docs/superpowers/specs/2026-12-29-signal-ledger-design.md) — shipped in 0.24.0. Project 2 — detection
  and awareness ([spec](docs/superpowers/specs/2026-12-30-security-detection-design.md),
  [plan](docs/superpowers/plans/2026-12-30-security-detection.md)) — shipped in 0.26.0. Project 3 (actions/appeals) is split into three slices; the first — manual actions,
  visible restrictions and appeals, and suspension corrected to the SDK's contract — is DESIGNED, not built
  ([spec](docs/superpowers/specs/2026-12-30-security-actions-design.md),
  [SDK hand-off](docs/SDK-RESTRICTIONS-HANDOFF.md)); slices 2 (automation) and 3 (wider responses) and
  project 4 (account linking) are still BRAINSTORM only: no design, no plan.
  - **Signal ledger follow-ups** (deferred by its final review; none designed):
    flush the in-memory activity counters at shutdown (needs the wonder-logger signal handling replaced
    in both entrypoints; covers `lib/metrics.ts` too) · batch the retention purge and purge external
    per-tenant databases · name the account on `email_verify` rows · count suspended requests on the
    root-mounted connection routes · log the event-insert/project-delete race at `debug` like the
    activity path · deploy a secure-chat image that has the ledger to production: it runs a pre-ledger one, so
    its requests are not recorded there.
  - **Security detection follow-ups** (deferred by its reviews; none designed):
    - *Flags and alerts:* a dismissal that lands at the same moment as a match can leave a new open flag (both need one lock
      per subject) · a longer retry window for alerts, which are lost after about 10 minutes · tell someone when detection
      itself stops · a project whose own run takes over 5 minutes can lose its lease · the 10 s timeout is per statement, not
      per rule, and writing flags has none.
    - *API:* `GET /admin/security/status` counts ledger rows without a timeout · an IPv6 filter ending in a dotted quad with
      leading zeros passes validation and may `500` · two `PATCH /settings/security` at once can lose one change, as on the
      other settings routes · settings are cached for 30 s per process, so a replica can use the old alert address that long ·
      `maxWriteRatio: 0` is accepted though the rule can then never fire.
    - *Outbound requests:* `isPrivateIp` misses local-use NAT64 (`64:ff9b:1::/48`) and SIIT (`::ffff:0:a.b.c.d`) · the alert host's
      DNS lookup is still traced, and the HTTP client's metrics may name the host.
    - *Admin app:* component tests need a setup first; rendering is untested · removing the secret, typing a new one and then
      removing the address still saves the typed secret, though the form says it will be removed · the flag list is replaced by an
      error when a background refresh fails.
    - *Check on a live system:* Slack honours `mrkdwn: false` · the deployed Umami honours `data-exclude-search`.
    - *Tests:* some older cases in `packages/core/src/lib/env.test.ts` print the whole environment when they fail, secrets
      included · the alert budget test (60 ms) may be flaky on a slow database.
  - **Found on the way, not ledger or detection work** (pre-existing; each needs its own decision): the rate limiter
    trusts `X-Real-IP` when the forwarded chain is short · secure-chat checks a token's project
    on REST and at the `/secure` handshake, but a token without a `pid` claim still passes · `/oauth/authorize` stores an unvalidated provider name · `readPagination` accepts
    fractional/huge values (`limit=1.5`, `page=1e30`), which probably `500` · `purge-tokens` is not in `apps/api/crontab` · `/auth/verify-external-user`
    500s for a returning user with nothing to update · `/auth/sign-out` skips the token-project check ·
    the `--profile demo` template pre-fills the full-operator `agora-admin` login · a
    `DrizzleQueryError` keeps the driver's code on its `cause`, so a lost database connection may answer 500 instead of 503,
    and `app.onError` logs the failed query's parameters at `debug` (read in the code, not tested) · link previews
    (`safeFetchText`) are traced with their full URLs.

## 🔬 Research horizon

- **[PRIVACY-ROADMAP.md](docs/PRIVACY-ROADMAP.md)** — the tier above
  [PRIVACY-POSTURE.md](docs/PRIVACY-POSTURE.md): can the square be made **operator-blind**, not just
  world-invisible? Nothing committed; maps the exotic-crypto candidates and the one bet worth
  prototyping.

## 🕳️ Known gaps (accepted or minor, tracked in CLAUDE.md → Status)

- `@mention` link-resolution/validation endpoint unimplemented (tokens stored + fan-out fires).
- RLS **write** policies unset — accepted: the server is the trust boundary
  ([SECURITY.md](docs/SECURITY.md)).
- Live-credential E2E tests (Supabase auth/Storage/Voyage/Anthropic) are opt-in, skipped in CI.

## 🏘️ Ecosystem (tracked elsewhere)

- **Managed hosting** — per-tenant runtime routing builds in the private `../agora-hosting` repo on
  the server's hosting-enablement seam (`setDbResolver`/`AGORA_BOOT_MODULE` — see
  [the seam design](docs/superpowers/specs/2026-07-06-hosting-enablement-seam-design.md)). This repo
  stays single-tenant.
- **SDK** (`../agora-sdk`) and **demo harness** (`../agora-demo`) have their own cycles; server-side
  obligations from SDK syncs arrive as `docs/SDK-V*-SERVER-SPEC.md` files.
