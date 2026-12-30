# Abuse Defense & Detection — Brainstorm

> **Status:** BRAINSTORM (2026-12-29). Ideas and decisions captured from discussion. This is **not**
> an approved design and nothing here is built. No approach has been chosen for any of the four
> projects below; each gets its own design + plan before code.
>
> **This is the "forthcoming abuse-deterrence spec"** that
> `2026-07-16-search-auth-and-abuse-defaults-design.md` deferred to. Its carried-over obligations are
> listed under [Inherited obligations](#inherited-obligations).

Items are marked **[Decided]** (Jenova's call) or **[Proposed]** (Claude's suggestion, not yet agreed).

## Intent

Agora is not yet in production. The goal is to have **defenses and detection in place before launch**,
so that when abuse starts we at least *know it is happening*, and can respond.

- **[Decided]** Protection outranks privacy. Recording IPs, user agents, device identifiers, and
  behaviour to protect members is acceptable.
- **[Decided]** When something is detected the system should do all three: **record and display** it
  in admin, **wake someone**, and **act by itself**.
- **[Decided]** Drastic protective measures are acceptable.
- **[Decided]** Restrictions are **visible** to the affected member (no silent shadow restrictions as
  the default), and there is an **appeal path in the SDK**.
- **[Decided]** There is an **allowlist for our own automated scripts**, should we ever run any.
- **[Decided — later]** An LLM deciding which action to take is a future step, not part of the first
  build.
- **[Decided — later]** Identifying one person behind several accounts, and banned users signing up
  again, is its own discussion (project 4).

## Threat catalogue

### Automated, after data or resources

| Actor | What they do | How it looks |
|---|---|---|
| Scrapers | Bulk-harvest posts, profiles, the member graph (AI training, resale, doxxing) | Sequential pagination over list endpoints; reads, never writes |
| Credential stuffers | Replay leaked email/password pairs against `/auth/*` | Low volume per IP, spread over thousands of residential proxies |
| Enumerators | Probe signup / reset / username lookup to learn which emails or handles exist | Many distinct identifiers, few successes |
| Resource abusers | Use the server as free infrastructure | Uploads as file hosting; link-preview as a proxy; signup emails aimed at a victim's inbox; LLM/embedding endpoints driven in a loop |

### Automated, after the audience

| Actor | What they do | How it looks |
|---|---|---|
| Spam bots | Links, SEO junk, promos, DM spam | Often register, stay quiet for weeks, then burst |
| Fake engagement rings | Vote / follow / reputation manipulation | Coordinated accounts acting on the same targets in a tight window |
| LLM-driven personas | Plausible accounts building history before being used for spam or influence | Content looks fine; behaviour and graph shape give them away |

### Humans, after members

| Actor | What they do |
|---|---|
| Scammers | Romance, investment, fake-support scams; move to DMs quickly |
| Predators and harassers | Targeted harassment, stalking, off-site brigading, doxxing |
| Trolls and ban evaders | Return under new accounts; sockpuppets to fake consensus or dodge blocks |
| Report abusers | Mass-report to turn moderation against a target |
| Account takeover | Hijack established accounts, whose age and reputation bypass trust checks |

## Where Agora stands today

Verified in code or `docs/SECURITY.md` on 2026-12-29 unless marked otherwise.

**Already there**

- Auth wall: nearly every request needs an account (`AUTH_WALL_ALLOWLIST` is the whole anonymous surface).
- Per-IP rate limiting with a stricter cap on `/auth/*`; spoof-resistant IP read; optional Redis store.
- Suspension: bites on the next request, revokes refresh tokens, covers the secure-chat socket, fails
  closed on a configured-but-down Redis. Operators and owners are immune.
- Content moderation via `services/scorer` (classifiers gating a Claude adjudication).
- FRICTION edges in the social graph (Neo4j).
- Signed outbound webhooks and web push (useful for alerting).
- SSRF guard, upload caps, uniform auth responses against email enumeration.

**Gaps**

- **Nothing records who a request came from.** No table stores an IP, user agent, or device
  identifier. Request logs carry method/path/status/duration only. After an incident there is no data
  to investigate with.
- Rate limiting is **off unless `RATE_LIMIT_MAX` is set**, keyed on IP only, and falls back to
  per-process memory if Redis is down. `/public/*` is unlimited in the default configuration.
- No per-account limits and no new-account trust tiers.
- No signup friction (captcha, proof-of-work, disposable-email check).
- No login lockout or MFA mentioned in `SECURITY.md` (auth code not yet checked).
- Role revocation takes up to ~30 minutes (documented known gap) — relevant to account takeover.
- `CORS_ORIGIN` defaults to `*`.
- The anonymous allowlist includes the dev JWT-signing stub — confirm it is inert in production
  (not yet checked).

**Consequence of the auth wall:** scraping and spam become an *account-quality* problem. The cheap
attack is "register 500 accounts", so signup cost and per-account behaviour limits matter more than
IP limits.

**Constraint:** the server is AGPL, so attackers can read every detection rule. Defences must work
when known. Thresholds and trap locations should be per-deployment configuration, not constants.

## Shape of the work [Proposed]

Four projects, each building on the one before. Proposed build order is 1 → 2 → 3 → 4; projects 1
and 2 alone satisfy "at least we know".

1. **Signal ledger.** Record security-relevant events — signup, login, failed login, token refresh,
   password reset, write bursts, heavy reads — with IP, network owner, user agent, and timing. The
   foundation for everything else, including project 4.
2. **Detection and awareness.** Rules over the ledger that raise flags; an admin view; paging.
3. **Actions and friction.** The action menu below, the autonomy rules, visible restrictions, and the
   SDK appeal path.
4. **Account linking.** Same person behind multiple accounts; banned users returning.

**[Proposed]** Start with signals the server can see alone (IP, network, user agent, timing). A
device identifier sent by the SDK is the strongest linking signal but needs changes in
`../agora-sdk`; reserve a slot for it in the ledger and add it with project 4.

**[Proposed]** Scope split: network-level actions (IP / range / network-owner blocks) belong to the
platform operator; account-level and project-wide actions belong to project owners/admins.

## Detection ideas

- Signup floods: many signups per IP, range, network owner, or email domain in a window.
- Credential stuffing: high failed-login ratio; many distinct accounts tried from one source, or one
  account tried from many sources.
- Scraper-shaped reading: deep sequential pagination, high read volume with no writes, list endpoints
  walked exhaustively.
- Spam: a new account posting links or opening many DMs to strangers; identical or near-identical
  content across accounts.
- Sleeper wake-up: a dormant account suddenly bursting.
- Engagement rings: the same set of accounts reacting to the same targets together (graph query).
- Report abuse: many reports from one account or cluster against one target; low upheld-report ratio.
- Takeover hints: login from a new network followed by email/password change or mass DMs.
- Honeypot touches (below) — near-certain automation.

## Action menu

| Target | Action | Notes |
|---|---|---|
| One account | Throttle | Per-account limits, tightened on suspicion |
| | Probation | Remove specific abilities: DMs, links, uploads, follows, or all writes |
| | Hold for review | Posts go to a review queue before publishing. **Visible** to the member per the decision above |
| | Challenge | Force re-login, re-verify email, or solve a proof-of-work |
| | Suspend | Exists today; add automatic expiry |
| | Purge | Hide everything the account posted in one sweep (reversible, via moderation status) |
| A network | Block or throttle | By IP, range, or network owner |
| | Signup-only block | Refuse signups from datacenters, Tor, or disposable email domains; existing members on VPNs untouched |
| Whole project | Signup freeze | Or invite-only / approval queue |
| | New-account lockdown | Accounts younger than N days become read-only |
| | DM lockdown | DMs only between existing connections |
| | Read budget | Daily cap on list-endpoint reads per account — the scraper brake |
| | Under-attack mode | One switch applying all of the above at strict settings |
| Traps | Honeypots | Hidden form fields, endpoints no real client calls, bait accounts nobody should DM |
| | Tarpit | Answer suspected bots very slowly instead of refusing |

Honeypots are the standout: a touch is near-certain proof of automation, so they justify instant
drastic action with almost no false positives, even with public source.

## Waking someone [Proposed]

- Web push to operators' / owners' devices (VAPID dispatch already exists).
- The existing signed outbound webhook, pointed at whatever pages a human (ntfy, Slack, PagerDuty).
- Severity levels so that only real incidents page; the rest land in the admin view.

## Acting autonomously [Proposed]

- **Reversible actions fire automatically** (throttle, probation, hold, signup freeze).
- **Suspension fires automatically only on near-certain signals** (e.g. a honeypot touch).
- **Irreversible actions never fire automatically.**
- **Every action is a ledger row** with its reason and evidence, and a one-click undo in admin.
- **Staff are never auto-actioned** (operator, owner, admin, steward).
- **Circuit breaker:** if automation wants to act on more than a small share of members in an hour,
  it stops and pages a human. This is what makes "drastic" safe.
- **Actions are a fixed, typed menu.** A later LLM decider picks from the same menu; the scorer's
  classifier-then-Claude pipeline is the natural home, so it is an extension rather than a rewrite.

## Visible restrictions and appeals

**[Decided]** A restricted member is told, and can appeal from inside the app via the SDK.

**[Proposed]** details still to design:

- A restricted request returns a distinct, stable error code carrying *what* is restricted and
  *until when* — never the detection rule or evidence (that would teach attackers).
- An endpoint for the member to read their own current restrictions.
- An appeal endpoint: one open appeal per restriction, free-text statement, rate-limited.
- Appeals land in an admin queue; a decision lifts or upholds, and notifies the member.
- This is a contract addition: `docs/MANIFEST.md`, `packages/contract`, and `../agora-sdk` all change.

## Admin UI

**[Decided]** Everything here is **visible and controlled from the admin UI** — not env vars, config
files, or SQL. An operator or project owner must be able to see what is happening and change the
response without a deploy.

**[Proposed]** shape, following the existing admin layout (`apps/admin/src/routes/`, where
Moderation and Steward are top-level tabs and tuning lives in Settings panels):

- **A new top-level "Security" tab** (sibling of Moderation / Steward):
  - *Overview* — live counters (signups, failed logins, flags raised, actions taken) and the current
    project mode (normal / under attack / signup frozen).
  - *Flags* — the detection feed: what fired, on whom, with the evidence; one click to act or dismiss.
  - *Actions* — the action ledger: every automatic and manual action, its reason, and its **undo**.
  - *Appeals* — the queue of member appeals, with lift / uphold.
  - *Accounts* — per-account view: signals, restrictions, history; apply or lift any account action.
  - *Networks* — blocked / throttled IPs, ranges, and network owners (operator-only).
  - *Panic buttons* — signup freeze, new-account lockdown, DM lockdown, under-attack mode.
- **A new Settings panel "Security"** (alongside Feed / Moderator / Steward / Social / Webhooks):
  per-rule on/off, thresholds, which action each rule triggers and whether it fires automatically,
  circuit-breaker limit, paging targets, and the automation allowlist.
- Per-project tuning stored on the project like `moderator_config` / `social_config`, overlaid on
  deployment defaults.

Consequences to carry into the designs:

- Every control is an API endpoint first; the UI is a consumer. Gates follow the existing tiers:
  project admin to view, project owner to change settings, operator for network-level controls.
- The settings-read-only demo login (`OPERATOR_RO_EMAILS`) must be blocked from saving the new
  settings panel, like the other five.
- Honeypot locations and thresholds become stored configuration, so they must never be returned to
  non-admin callers.
- Evidence shown in admin includes IPs and device data — restrict by role and keep it out of logs.

## Allowlist for our own automation

**[Decided]** Our own scripts must be exemptable.

**[Proposed]** Make it an **identity**, not an address: a service account with its own credential and
an explicit grant, rather than an IP allowlist (IPs change, and an allowlisted IP exempts anyone
behind it). Exempt accounts skip throttles and detection rules, but their activity is still recorded
in the ledger and each exemption is listed in admin, so a leaked credential is noticeable.

## Multi-account and ban evasion (project 4)

Both problems reduce to one question — *is this account the same person as that one?* No single
signal answers it; several are collected and the combination is scored.

- **[Decided]** Having more than one account is **allowed** when nobody is banned. (This is the
  common practice on pseudonymous platforms; members have legitimate reasons for separate identities.)
- **[Decided]** Accounts are **linked quietly** — no notice, no restriction, simply recorded.
- **[Decided]** Linked accounts are **banned together**: a sanction follows the person, not the account.

### Linking signals

| Family | Signal | Strength | Notes |
|---|---|---|---|
| Identity | Normalised email (Gmail dots, `+tags`) | Strong | Cheap; server-only |
| | Sign-in provider identity (Google / GitHub / Apple account ID) | Certain | Survives email change |
| | Verified phone number | Certain | Costliest to replace; adds an SMS provider and signup friction |
| Device | SDK device ID | Strong–certain | Needs `../agora-sdk`; reset by clearing storage on web |
| | Push registration token/endpoint | Strong | Already stored per device — a free device link |
| | Browser fingerprint | Medium | Survives cleared storage; fuzzy; privacy browsers defeat it |
| | Ban marker planted on the device at suspension | Strong | Checked at signup |
| Network | IP, neighbouring range, network owner | Weak | Shared by households; changed by any VPN |
| Behaviour | Who they seek out first (same spaces, same target) | Medium | Visible in the social graph |
| | Writing-style similarity | Medium | Content is already embedded |
| | Activity rhythm (hours, session shape) | Weak | |
| | Reused avatar, bio text, username pattern | Medium | |

### Confidence tiers [Proposed]

- **Certain** — same sign-in provider identity or verified phone.
- **Strong** — device ID, push token, or fingerprint match, alone or with network/behaviour.
- **Suspicious** — network or behaviour alone. Enough to flag, never enough to act on.

### A link is not a verdict

A link records *what two accounts share* ("same device", "same sign-in identity"), not "same person".
Housemates sharing a laptop **will** have a device link. That is acceptable because a link alone does
nothing; it only matters when one of the accounts is sanctioned.

- **[Decided]** When an account is banned and another links to it **by device only**, the linked
  account is **restricted (probation, e.g. read-only) and queued for a human decision** — not banned
  outright. Certain links (identity) are banned together automatically.
- **[Proposed]** Links are typed by signal, so "shares a device" and "shares an identity" are never
  conflated.
- **[Proposed]** An admin can mark two accounts **confirmed different people**. That override is
  permanent and suppresses future action from the same link (the housemate is cleared once, not every
  time).
- **[Proposed]** Evidence *against* same-person is recorded too: different sign-in identities,
  different verified phones, both accounts active in overlapping sessions.
- **[Proposed]** Quiet enforcement (blocks following the person, votes counting once) applies only
  to **certain** links. Device-only links are never enforced quietly, because a quiet false positive
  cannot be seen or appealed.
- **[Proposed]** A new signup that links to a banned account follows the same rule: certain →
  refused; device-only → admitted on probation and queued.

### Phone verification

- **[Decided]** Phone verification is used **only when needed, never at signup**.
- **[Proposed]** "When needed" means: as a way to clear an appeal ("prove you are a different
  person"), and as a challenge action from the action menu.
- **[Proposed]** Store a keyed hash of the number (HMAC with a server secret), not the number — the
  space of phone numbers is small enough that a plain hash can be reversed by brute force. Enough to
  detect "this number is already tied to a banned account"; nothing to leak.
- **[Proposed]** Refuse disposable / internet-only (VoIP) numbers via the SMS provider's line-type
  lookup, or the check is cheap for an evader to pass.
- **[Proposed]** SMS sending is itself abusable (cost, harassment of a victim's phone): strict
  per-account and per-number limits, and it must sit behind the SSRF-style "outbound cost" budgets.
- Open: which SMS provider; what a member without a usable phone does (falls back to human review).

### Behavioural matching against banned accounts [Proposed]

How a new account with a fresh device, network, and email is still recognised.

**Mechanics**

- At ban time, freeze a **behaviour profile** of the banned account, stored with the ban record so it
  survives account deletion: who they interacted with, who reported/blocked them, spaces, writing
  features, activity histogram, avatar hash, bio, username.
- Compare **new accounts against banned profiles only** — never every account against every other.
  The candidate set is small, which keeps it cheap and keeps false positives down.
- Re-score at milestones, since behaviour needs data: at signup, after the first DM, after ~10 posts,
  at 7 days. Accounts created shortly after a ban start with a raised prior.
- Natural home: `services/scorer`, which already consumes the event queue and writes the graph.

**Signals, strongest first**

1. **Target overlap.** Does the new account go to the same places and people? Weighted by rarity:
   joining the largest space means nothing; DMing the two members who reported the banned account
   means a great deal. Contact with the banned account's prior victims (reporters, blockers, FRICTION
   edges) is the single most telling behavioural signal.
2. **Writing style.** Habits that are independent of topic: punctuation, capitalisation, emoji use,
   recurring misspellings, sentence length, favourite filler words, character patterns. The existing
   content embeddings mostly capture *topic*, so style needs its own features. Needs a few hundred
   words before it is meaningful. An LLM side-by-side comparison is a later refinement.
3. **Reused material.** Avatar image (perceptual hash, so resizing/cropping still matches), bio text,
   username pattern, the link domains they post.
4. **Activity rhythm.** Hour-of-week histogram and inferred timezone. Weak alone; useful as a
   tie-breaker.
5. **Client traits.** Language, timezone, screen, browser family — halfway between device and
   behaviour.

**Limits (accepted)**

- Slow: days, not seconds. Device and identity signals are the fast layer; behaviour is the backstop.
- Community members genuinely resemble each other (shared slang, shared spaces), so behaviour alone
  stays in the **suspicious** tier: it raises a flag with the evidence side by side, a human decides.
- An evader who returns and behaves differently is not caught — and is also no longer causing the
  harm the ban was for.

### Where links are enforced [Proposed]

Because alts are allowed, a link does nothing until the accounts are *used together to cause harm*:

- **Ban evasion** — a project suspension or a space ban applies to every linked account, and to a new
  account that links to a banned one.
- **Block evasion** — when a member blocks an account, its linked accounts cannot reach that member
  either (without revealing to anyone that the accounts are linked).
- **Double voting / fake consensus** — linked accounts reacting to, reporting, or voting on the same
  target count once.
- **Restriction evasion** — probation or throttles on one account apply to its links.

### Hazards to design for

- **Shared devices and networks.** Sober-living houses, shelters, libraries, and couples share wifi
  and sometimes a device. One banned resident must not lock out the house — the appeal path is the
  safety valve.
- **Deletion must not launder a ban.** Account deletion is a hard delete, so a ban needs its own
  record of identifiers (hashed) that outlives the account.
- **The link data is itself dangerous.** "These two accounts are one person" can out someone who
  keeps a separate identity on purpose. Visible to very few roles; every view logged; never exposed
  through any member-facing API or to other members by inference (e.g. block behaviour).
- **What a caught evader is told.** Visible restriction says "linked to a suspended account", never
  which signal matched.
- **Storage.** Links are a graph, but Neo4j is optional in Agora, so the base record must live in
  Postgres.

## Inherited obligations

Carried over from `2026-07-16-search-auth-and-abuse-defaults-design.md` (superseded):

- Per-user budgets for cost-asymmetric endpoints (`/search/ask` and other LLM/embedding paths).
- Limiters default **closed** rather than off (`RATE_LIMIT_MAX`, the embed-throttle breaker).
- The integration suite shares one rate-limit bucket — `clientIp` falls back to `"unknown"` with no
  `X-Forwarded-For`. Pin `RATE_LIMIT_MAX=0` / `RATE_LIMIT_AUTH_MAX=0` in the integration env.
- The same `"unknown"` bucket turns a per-IP default into a deployment-wide cap when no proxy writes
  `X-Forwarded-For` — needs a startup warning and docs.

## Open questions

- Retention: how long are ledger rows kept, and are IPs stored raw or also in a truncated form for
  long-term linking?
- Network-owner lookup: which IP-to-network data source, bundled or operator-supplied?
- Signup friction: proof-of-work (no third party) versus a captcha service?
- Who receives pages on a hosted multi-project deployment — the platform operator, the project owner,
  or both?
- Which detection rules ship enabled by default, and with what thresholds?
- What may an appealing member still do while restricted (read only? contact stewards?)?
- Does account takeover defence (login lockout, MFA, new-network alerts) belong here or in its own
  project?
- Project 4 in full: linking signals, confidence levels, and what happens on a match.
