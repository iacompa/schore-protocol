# Changelog

All notable changes to the Schore Protocol specification, schemas, vectors and tools.

## v1.0-draft — unreleased

Stability: what may and may not change within protocol version `v1` is stated in
`spec/10-governance-and-versioning.md` §1 item 5.

### 2026-12-08: the Public Suffix List copy holds rules only; Schore's two additions named (draft, owner decisions, drift rows 111 to 113)

- Spec 12 §2.5 item 2 rule (d): the reference ledger's copy of the Public Suffix List keeps only
  the rules and the BEGIN and END markers of its two sections, with a short licence and source header; the upstream
  comments, which name contributors, are left out. The SHA-256 of that rules text is checked when the
  ledger starts, and the ledger refuses to start without it.
- Spec 12 names Schore's own additions to the list: `wordpress.com` and `substack.com`, treated as
  private suffixes because their customers each hold their own names there.

### 2026-12-08: tool ids follow the registered name, by the Public Suffix List; joins limited to catalog ids (draft, owner decisions, drift rows 106, 107 and 109)

- Spec 12 §2.5 item 2 rule (d) (write path): a self-serve tool id that is not a catalog id or a
  look-alike must begin with the domain's registered name, the label just left of its public
  suffix. Before this any subdomain label counted, so whoever held `mysite.example` could prove
  `bookly.mysite.example`, take tool id `bookly` and lock out the real Bookly for good (found in
  review). Public suffixes now follow the Public Suffix List, both sections; the reference ledger
  pins one copy by upstream commit and SHA-256 and never fetches it at run time. Before this it
  used a short fixed list, which missed names such as `.ltd.uk` and hosts such as
  `myshopify.com` (found in review). Tool ids already registered stay as they are.
- Spec 12 §2.5 item 2 rule (a): a vendor may join operator-path reporters of its catalog id or a
  look-alike of it (such as `zoom-meetings` from `zoom.us`). An id under rule (d) that a source
  already reports on is never joined: otherwise a free hosting name or a cheap domain could join
  an id businesses use and lock it (found in review). The cost: such a vendor picks an unused id.
  The chain rule (02 §5.1 item 3) is unchanged.
- Spec 07 §5 item 4: a stored source request naming a tool now registered to a self-serve source
  reads `refused`, last in the order. It is accepted when sent (202) and reads refused at once,
  or later once the tool comes to belong to a self-serve source.

### 2026-12-08: a tool's maker may join operator-path sources of its tool (draft, owner decision, drift row 104)

- Spec 02 §5.1 item 3 (chain rule): a self-serve source may name a tool id that only operator-path
  sources report on. Before this the chain refused it, so once any business reported on a catalog
  tool through the operator path, the tool's own maker could never connect under its catalog id.
  A tool id registered to a self-serve source is still reported by that source alone from then
  on: new sources are refused, and sources that reported on it before keep their registrations.
  One self-serve source per proven domain is unchanged.
- The rule is now in all three implementations: the JS core (`reference/js/core/state.ts`), the
  recompute tool (`tools/recompute/recompute.mjs`, which did not check §5.1 item 3 before) and the
  Python verifier (`reference/python/verify_export.py`, likewise). Recompute and the Python
  verifier now also refuse a `source_id` or source key registered twice, as the core does, and the
  Python verifier no longer records a refused registration; before this, a duplicate `source_id`
  could overwrite an earlier source there and erase its tool ownership (found in review).
- Spec 12 §4 item 1 says what is still open: tool ids on the operator path are not checked
  against the catalog or vendors' domain labels, so a look-alike or non-catalog id registered
  there still blocks the vendor from claiming it.
- Spec 12 §2.5 item 2 (write path): rule (a) has one exception, the vendor's own catalog id under
  rule (b) when every source reporting on it registered through the operator path or with a
  version 1 body.
- New SAMPLE vector `vectors/tool-sharing.json` (generator `vectors/generate-tool-sharing.mjs`),
  with `tests/tool-sharing.test.mjs` and `reference/python/test_tool_sharing.py`.

### 2026-12-08: the operator path refuses a domain-shaped source_id (draft, owner decision, drift row 104)

- Spec 12 §4 item 1 defines a domain-shaped `source_id`: one the self-serve domain check (§2.2
  item 2) would accept as a domain. Both operator paths refuse one (400), for a version 1 or 2 body,
  under either formula. Self-serve `source_id` defaults to the domain, so before this an operator
  registration could take the name a domain's owner signs up under, and the owner's sign-up was
  refused with 409. Sources already registered keep what they have.
- Spec 12 §2.2 item 1: at self-serve connect a domain-shaped `source_id` must be the proven
  domain or a name under it (400 otherwise), so the same names cannot be taken through
  self-serve with another domain either (found in review, 2026-12-08).
- Spec 07 §5 item 4: such a stored request shows `refused` when read; six refused cases, in order.
- `schemas/source-request.schema.json`: its description adds the rule.

### 2026-12-08: the operator path refuses a domain; stored self-serve and domain requests show refused (draft, owner decisions, drift row 103)

- Spec 12 §4 item 1 and 07 §5 item 4: only self-serve connect, which proves control of the domain,
  may claim one. Both operator paths refuse a version 2 body whose `qualification.domain` is not
  `null` (400), under either formula. Before this, an operator registration could carry a domain
  nobody had proved, and self-serve connect for that domain's real owner was then refused (one
  source per domain). Sources already registered keep what they have. The rule covers the domain
  only: the `source_id` and tool ids an operator registration takes are still first come, first
  served.
- Spec 07 §5 item 4: a stored request with `qualification.path` `"self_serve"`, and one with a
  domain, now show `refused` when read (they read `pending operator review`), with the order of
  all five refused cases stated.
- `schemas/source-request.schema.json`: its description adds domain `null` on this path, and says
  these rules are not checked by the schema (it said they could not be expressed there).

### 2026-12-08: the operator path refuses path "self_serve"; easier stored terms show refused (draft, owner decisions)

- Spec 12 §4 item 1 and 07 §5 item 4: only self-serve connect, which proves control of the domain,
  registers `qualification.path` `"self_serve"`. Both operator paths refuse any other path than
  `"operator"` (400), under either formula. Before this, a version 2 body on the operator path
  could claim `"self_serve"` with a domain nobody had proved.
- Spec 07 §5 item 4: a stored version 2 request whose terms are easier than the self-serve terms
  shows `refused`, computed when it is read; it showed `pending operator review` although approval
  refuses it. A stored request with path `"self_serve"` is refused at approval but its status still
  reads `pending operator review` (spec 07 §5 item 4 says so).
- `schemas/source-request.schema.json`: its description names the operator-path rules the schema
  cannot express (path `"operator"`, the floor on terms, version 1 after formula version 2).

### 2026-12-08: operator-path terms, old-format requests, a formula v1 sentence (draft, owner decisions, drift rows 97, 98 and 99)

- Spec 12 §4 item 1 and 07 §5 item 4: the self-serve terms (`probation_days` 90, `audit_rate_ppm`
  100,000, `post_probation_audit_rate_ppm` 20,000) are the floor on the operator path. The reference
  ledger refuses a version 2 body with any lower term (400), when the request is sent and when the
  operator approves it, under either formula; stricter terms are accepted. Before this, a body with
  all three terms at 0 was accepted and approved. The operator's request list prints each request's
  terms.
- Spec 07 §5 item 4: once formula version 2 is in force, a version 1 request that is not approved
  shows `refused`, computed when it is read; it showed `pending operator review` although approval
  refuses it (row 96).
- Spec 04 §1.1 item 3 (drift row 99, wording only): under formula version 1 a receipt with no
  countersign and no countersign lapse is open whatever its disputes; the `remove` rule and the
  open-dispute rule for such a receipt apply under formula version 2. This is what the JS core,
  the recompute tool and the Python scorer already did; scenario 8b now also checks that the key
  exposure rule still makes such a receipt not counted under formula version 1, in all three.
- The businesses quickstart's source request example is now a version 2 body (the self-serve
  terms and the hash of the current source commitments). An app test runs the printed script
  against a test ledger under both formulas.

### 2026-12-08: the recompute tool and the Python checkers support formula version 3 (draft, owner decision, drift rows 93 and 86)

- Checker support only; formula version 3 stays off. The recompute tool, the Python scorer and the
  Python verifier (`reference/python/verify_export.py`) now follow the JS core on every version 3
  entry: the attested basis (spec 02 §3.7: the attester's signature, who may dispute, the 30-day
  dispute deadline and `dispute_expired`, the job states open, not counted and contested), claims
  (`claim_filed`, `claim_panel_drawn`, `claim_resolved`, `claim_expired`), `engagement`,
  `engagement_state`, `period_summary` and `subscription`. Recompute and layer 3 re-derive the
  follow-ups `dispute_expired`, `claim_panel_drawn` and `claim_expired`; panels leave out every party
  of the receipt's chain of work. Layer 2 knows the signer rule of every version 3 kind and checks a
  version 3 receipt against its start.
- Measured on `vectors/sample-ledger-v3.ndjson`: JS, recompute and the Python scorer now agree on
  state and `contested` on all 20 job rows (before, recompute differed from the core on 2 rows and
  the Python scorer on 1, both attested); recompute reports 0 problems (30 before);
  the Python verifier exits 0 with no failing layer-2 rule (25 failures before: 24 "kind has a known
  signer rule", 1 dispute signer) and 0 layer-3 problems. Every other chain in `vectors/`: the same
  rows as before, recompute's published figures byte-identical, and the verifier output
  byte-identical on the six chains with no version 3 entry. On the two other chains with version 3
  entries (`spot-audit-start.json`, `v3-closes-start.json`) the verifier adds passing rule lines and
  checks their version 3 receipts under the receipt rules too (more passes, no failure). On a chain that
  already has problems, recompute now lists an entry's refusal before its signature faults and no
  longer also reports a refused follow-up as missing, as the core does; the problems themselves
  are the same.
- Not re-checked by recompute: the shape and signatures of a chain of work's links (it reads each
  link's `verified` mark) and body schemas; a malformed body is refused as "malformed body" rather
  than with the core's schema text. Layer 2 checks the engagement, period-summary and claim state
  rules too (unique engagement ids, one engagement per pair and job type at a time, pause and
  resume, notice when one party ends it alone, a summary listing exactly the pair's counted jobs).
- Tests: `tests/recompute-v3.test.mjs` (the sample chain and every prefix of it, a refused entry of
  each version 3 kind with the core's first problem text, attested jobs under formula v1 and v2 in
  all three checkers, panels and expiry); `reference/python/test_formula_v3.py` (the scorer's rows,
  the verifier, a rejected copy for each new layer-2 rule and layer-3 follow-up); scenario 9d now
  compares every row of the version 3 sample ledger, attested ones included.

### 2026-12-08: version 3 receipts close their starts in every checker (draft, owner decision, drift row 87)

- Spec 02 §9.3: a version 2 or version 3 receipt with `start` closes that `job_started`, and the two
  are one job, keyed by the start and anchored at the start for exposure. The JS core already did
  this. The recompute tool, the Python scorer and the Python layer-3 follow-up state linked only
  version 2 receipts, so a version 3 receipt showed as a second row next to its start. All three now
  link version 3 too; a version 3 receipt with `start: null` stays a job of its own, as before.
- The Python scorer and verifier read formula version 3 as "not version 2" (they tested `== 2`);
  they now test `>= 2`, as the JS core does. The Python layer-2 receipt rule accepts a version 3
  receipt that names a start.
- Recompute checks a receipt against its start in the core's order and with the core's text for the
  rules it re-derives: a version 3 receipt closes a version 2 start with the same terms, basis and
  goal; a version 2 receipt cannot close a version 2 start; under formula v2 a production receipt
  must name a start; a Ledger Test receipt never does. Recompute does not re-check every schema
  field (an unknown receipt version is refused with its own text).
- Measured with one script over every chain in `vectors/` (a row differs when JS, recompute and
  Python disagree on its state or `contested`). `vectors/sample-ledger-v3.ndjson`: 39 differing rows
  before, 2 after (both attested-basis jobs, spec 02 §3.7, the next stage); recompute's problems on
  it 92 before, 30 after; the Python verifier's layer-2 receipt failures 19 before, 0 after, and its
  layer-3 problems 19 before, 0 after. `vectors/spot-audit-start.json` (formula v1): 1 differing row
  before (a version 3 receipt listed as its own not-counted row), 0 after. Every other chain: 0
  before and after, and recompute's published figures are byte-identical to before.
- Not yet: the Python layer-2 rules for the other version 3 kinds and for a version 3 receipt's fit
  to its start (it links a receipt the core would refuse, for example one whose basis differs), the
  attested basis, claims, engagements, period summaries and subscriptions. These are the next stages.
- New SAMPLE vector `vectors/v3-closes-start.json` (generator `vectors/generate-v3-closes-start.mjs`):
  three version 3 receipts closing their starts outside any flag, one disputed before countersign and
  one finishing after its agent's key was exposed (counted: the start was recorded before). Checked by
  scenario 9 (JS, recompute, the Python scorer, layer 2 and layer 3), 9b (the core and recompute
  refuse the same receipts that do not fit their start, with the same first problem) and 9c (a
  version 3 receipt with `start: null` is its own job in all of them).

### 2026-12-08: checkers follow 04 §1.1 on two job states; the operator path after formula v2 (draft, owner decisions)

- Recompute tool and Python scorer, spec 04 §1.1 item 3: under formula v2 a receipt with an open
  dispute and no countersign yet is no longer awaiting countersign: its job is terminal and
  contested, counted as the source reported it, unrated. Both reported it open; the JS core already
  followed the spec. The Python layer-3 follow-up check counts it too (reviewer eligibility and
  weights). A latest dispute resolved `remove` before any countersign makes the job not counted
  (recompute and Python said open). Scenario 8b now includes these cases, with controls: the same
  receipt with no dispute, or a dispute resolved `uphold`, is open; under formula version 1 both stay
  open, in all three.
- Python scorer, spec 04 §1.1 item 2: a job whose receipt is a Ledger Test run (`ledger_test`) is
  not counted, never terminal or open. The scorer labelled a countersigned one terminal (24 rows on
  `vectors/sample-ledger.ndjson`); no count or rate changed, because every figure already left
  test runs out. New scenario 8c compares every row of the sample ledger in all three.
- Spec 12 §4 item 4 and 07 §5 item 4: once formula version 2 is in force, the operator path refuses
  a new version 1 `source_registered` body (400), when the request is sent and when the operator
  approves it. Sources registered with version 1 before then are unchanged; under formula version 1
  nothing changes.
- Spec 07 §5 item 4: a source request's status can be `refused`, computed when it is read, for a
  request whose `commitments` is no longer current.

### 2026-12-07: a lapse inside a flagged period; contested only on counted jobs (draft, owner decisions)

- Spec 12 §4 item 5.4 states what was already built: a job whose start was recorded before the
  failure and that lapses (abandoned) while its source is flagged counts as lapsed, as usual. The
  start was recorded while the source was in good standing, and the lapse is the ledger's own
  follow-up. The agent can dispute the lapse (`lapse_not_agent_fault`). No code change.
- Spec 04 §1.1 item 3: a job not counted because of its source's flag, its agent's key exposure or
  a resolved `remove` has `contested: false`, whatever disputes are open on it. The recompute tool
  reported `contested: true` on such a row (a flagged receipt, a flagged start's lapse, or a job
  of an exposed key, with an open dispute or a disagreeing countersign); it now matches the JS core
  and the Python scorer. No count or rate changes. Scenario 8b checks the exposure and `remove`
  cases in all three. Attested version 3 receipts are outside this check: the recompute tool and
  the Python scorer do not implement them.
- New SAMPLE vector `vectors/spot-audit-lapse-in-flag.json` (generator
  `vectors/generate-spot-audit-lapse-in-flag.mjs`): a pre-flag start that lapses while flagged
  (terminal, lapsed), a flagged start's lapse and a flagged receipt with open disputes (not counted,
  not contested), and a counted receipt with an open dispute (contested). Checked by
  `tests/spot-audit-scenarios.test.mjs` scenario 8 (JS, recompute and Python) and
  `reference/python/test_spot_audit.py`.
- JS reference views (`agentRecord`): new `not_counted_jobs`, under formula v2 the number of the
  agent's job rows that are not counted (receipts and starts alike, so a start recorded while its
  source was flagged is in it whether it stayed open or lapsed); `null` under v1. `not_counted`
  (receipts) is unchanged. `vectors/sample-ledger-expected.json` and
  `vectors/sample-ledger-v2-expected.json` are regenerated: the only change is the added field in
  each agent record (null in the v1 file, a count in the v2 file).
- Spec 07 §5 item 4: the operator path (`POST /v1/source-requests`, and the operator's approval)
  refuses a version 2 body with a commitments hash that is not current, with 410, as self-serve
  commit does.

### 2026-12-07: flagged-source jobs leave the acceptance-policy figures (draft, owner decision)

- Spec 04 §11 items 3 and 4: `max_upheld_dispute_pct` no longer counts disputes on a job whose
  receipt was recorded or finished, or whose start was recorded, while its source was flagged;
  `min_countersign_pct` no longer counts a receipt in a flagged period. Previously both counted
  jobs "in any state" and receipts "counted or not". Built in the JS reference core
  (`jobInFlaggedPeriod`, `policy.ts`) and the Python scorer (`Reputation.job_flagged`). The
  recompute tool computes no acceptance-policy figures, so it has nothing to change.
- SAMPLE vector `vectors/spot-audit-flagged-start.json` gains a policy case: five control jobs;
  five receipts corrected against the agent, one a control and four flagged for different reasons
  (recorded, finished and started while flagged; started while flagged only; only the recorded time
  inside the flag; only the claimed finish time inside the flag); two of them never
  countersigned (windows lapsed); and an upheld agent dispute on a lapse whose start was recorded
  while flagged. The vector records why each receipt is flagged. Expected: 1 dispute against the
  agent of 7 jobs; 6 countersigned, 0 lapsed. `tests/spot-audit-scenarios.test.mjs` scenario 7b
  and `reference/python/test_spot_audit.py` check JS and Python, each with negative controls
  (without the rule: 6 disputes; 8 countersigned and 2 lapsed, 80%, below the SAMPLE 85% bar).
  The test builder's `close` takes `countersign: false`.

### 2026-12-07: flagged starts both ways; source commitments version 2 (draft, owner decisions)

- Spec 12 §4 items 5.4 and 5.5, spec 04 §1.1 item 3: a job whose `job_started` was recorded while
  its source was flagged never counts, for or against its agent: not while open, not as a lapse
  (abandoned), not as a lapse a dispute corrected, and not through a receipt that closes it. It is
  in no started count, lapsed (abandoned) count or rate. The start and its lapse stay on the ledger.
- Built in the JS reference core (`startInFlaggedPeriod`), the recompute tool
  (`startInFlaggedPeriod`) and the Python scorer (`Reputation.start_flagged`). The Python layer 3
  counts receipts only (reviewer weight, recalls), so the receipt rule already covers it.
- New SAMPLE vector `vectors/spot-audit-flagged-start.json` (generator
  `vectors/generate-spot-audit-flagged-start.mjs`, formula v2): starts recorded while flagged that
  stay open, lapse, lapse and are corrected to completed, or are closed by a receipt, with
  controls before and after the flagged period. `tests/spot-audit-scenarios.test.mjs` scenario 7
  and `reference/python/test_spot_audit.py` (67 checks) check it. The test builder takes
  `formula: 'v2'` (switched on after the reviewers' jobs; each audited receipt then closes its own
  start), a start's `completeDays` and a corrected outcome for a decision.
- Spec 12 §3: source commitments version 2 (SHA-256
  `29a9e2ac32ee407bf48fefabd6034f49ee1bdba1d7445b967585ddc15aa8d661`) is current: every new
  registration signs it. Item 4 now states the follow-up: the ledger records a request for each
  selected receipt; evidence within the request's answer window; an audit fails when recorded as
  failed or when no result is recorded in that window; a failure flags the source and returns it
  to the probation rate for another full probation period (the "new source" label does not
  return); the flag clears when an audit requested at or after the latest failure passes; receipts
  recorded or finished, and jobs whose start was recorded, while flagged never count unless a
  dispute removes the failure; a failed audit can be disputed. Version 1 is unchanged (same bytes, same hash) and stays readable at
  `GET /v1/connect/commitments/v1`; sources registered with it keep it. The status read carries
  `commitments_version`. Spec 12 §2.4 item 2: a commit whose body carries a hash other than the
  current version's (a proof issued before the change) is refused with 410; the source verifies
  again.

### 2026-12-07: spot audits, the ledger's start time (draft, owner decision)

- Spec 12 §4 item 5.4, spec 04 §1 item 6: for a job with an on-ledger start (`job_started`,
  closed by a version 2 or 3 receipt), the receipt never counts if the start was recorded while
  its source was flagged, whatever finish time it claims. The start's recorded time is the
  ledger's own; `finished_at` is the source's statement. A job without a start keeps the
  finish-time rule (a stated limit). The recorded-time and finish-time rules are unchanged.
- Built in the JS reference core, the recompute tool and the Python reference (scorer and layer 3).
  New SAMPLE vector `vectors/spot-audit-start.json` (generator `vectors/generate-spot-audit-start.mjs`):
  version 2 and version 3 jobs started while flagged, each claiming a start time before the failure,
  closed after the flag cleared. `tests/spot-audit-scenarios.test.mjs` scenario 6 and
  `reference/python/test_spot_audit.py` (63 checks) check it; removing the rule from any
  implementation, limiting it to version 2 receipts, or judging by the claimed `started_at` fails them.

### 2026-12-07: spot-audit follow-up, second round (draft, owner decisions)

- Spec 12 §4 item 5.1: every receipt the public draw selects gets a `spot_audit_request`,
  appended by the ledger as an operator follow-up right after the receipt (spec 03 §1.5 items
  5-7) and re-derived by every replayer, so the operator cannot choose which sources or jobs are
  audited. A drawn receipt with no request is a missing follow-up, and the source record lists
  it under `spot_audits.skipped`.
- Item 5.4: a receipt whose job finished (`finished_at`) while its source was flagged never
  counts either, whenever it is recorded (spec 04 §1 item 6), so receipts cannot be held back
  past a flag.
- Item 5.6: a failed audit returns the source to probation: for `probation_days` from the failure
  the draw uses `audit_rate_ppm` again (item 3). A resolved `remove` voids it with the failure.
  `spot_audits.probation_periods` lists the periods; the source status read gains `probation`
  (`{reason: "failed_audit", until}`) once such a probation exists. Each request's draw is judged
  with the probation periods as they stood at that point in the chain.
- Item 5.7, spec 06 §2 item 10: one dispute per audit (a second one is refused, whatever the
  first one's result); either the audited source or the operator may appeal the panel's decision,
  once in all; the round-2 decision is final. A decision stands until the appeal's panel decides, so an
  appeal alone (the operator's included) never flags a source again (review finding). Spec 02 §5-§6: the operator's `appeal` signature.
- Item 5.9: the 14-day answer window stays; changing it or any of these rules needs a new rules
  version. The open questions of item 5.8 are removed: all are decided above.
- Review fixes (second independent review): the recompute tool and Python layers 2 and 3 now also
  refuse a second appeal and an appeal before the panel decides (the core already did); a skipped
  audit stays listed after the failure behind its probation is voided; the JS replay names every
  missing request, not only the first; the recompute tool reads an appeal by a source registered
  with the operator's key as the source's, as the core does; the first probation covers receipts
  recorded before `approved_at` (item 3); the recompute tool and Python layer 3 compute probation
  periods once per follow-up pass and each receipt's draw number once (on a 1,200-receipt
  SAMPLE chain: recompute 21.9 s to 0.48 s, Python layer 3 91.8 s to 0.43 s).
  `tests/spot-audit-scenarios.test.mjs` runs each of these through all three implementations.
- Implemented in the JS reference core, the recompute tool and the Python reference (`scores.py`,
  both verifier layers). `vectors/spot-audit.json` is regenerated with a new SAMPLE story;
  `tests/spot-audit.test.mjs` (18 tests) and `reference/python/test_spot_audit.py` (60 checks)
  test each rule with negative controls, and each rule was broken on purpose in each
  implementation to confirm a test fails.
- `vectors/sample-ledger-v3.ndjson` gains the two automatic requests its qualified sources' drawn
  receipts now need, each answered `passed` by the SAMPLE generator. Every figure in
  `vectors/formula-v3-vectors.json` is unchanged; only entry hashes and the entry count (113) moved.

### 2026-12-07: spot-audit follow-up (draft, owner decision, row 68)

- Spec 12 §4 item 5: the operator requests session evidence on a receipt the public draw
  selected (`spot_audit_request`, new draft kind); the source has `answer_days` 14, a starting
  value carried in each request; the operator records `passed` or `failed`
  (`spot_audit_result`, new draft kind) before the deadline; no answer by the deadline is a
  failed audit, with no entry needed. Neither entry carries evidence content.
- A failed audit flags the source. A receipt recorded while its source is flagged never
  counts (spec 04 §1 item 6, §1.1 item 3), identically in `counted()`, the job rows, scores,
  rating labels, reviewer eligibility and the recall scan, under formula v1 and v2; its
  standing is `source_flagged`. Receipts recorded before the failure stay. A passed re-audit
  (requested at or after the latest failure) clears the flag; receipts of the flagged period
  never count, even after it clears.
- Spec 06 §2 item 10: a failed audit is disputable by the audited source only (claim
  `audit_result_wrong`, no proposed outcome; `correct` refused). `remove` voids the failure.
- Spec 02 §3, §5, §6; schemas `body/spot_audit_request`, `body/spot_audit_result`, the entry
  kind list and the `dispute_opened` claim list. The source record gains `spot_audits` for a
  source with qualification terms (absent otherwise, so earlier expected files are unchanged).
- Implemented in the JS reference core, the recompute tool and the Python reference
  (`scores.py` and both verifier layers of `verify_export.py`). New SAMPLE vector
  `vectors/spot-audit.json` (generator `vectors/generate-spot-audit.mjs`); tests
  `tests/spot-audit.test.mjs` and `reference/python/test_spot_audit.py`, one per rule with
  negative controls.
- Review fixes: the Python verifier also reports an appeal of a spot-audit dispute not signed
  by the audited source, a `correct` decision on one, and a second dispute opened while one is
  open on the same audit. Reviewers on a spot-audit dispute are no longer recorded as favoring
  the receipt's agent (an uphold favors the operator, no party), in the core, the recompute tool
  and the Python verifier. The order on a tie (a failure first) is tested in all three. Spec 12
  now states that changing `answer_days` needs a new version of the rules.
- Those open questions were decided the same day; see the next entry.

### 2026-12-07: GitHub merges count only for the registered author; receipts released on staging

- Spec 12 §11 (owner decision, "Bind the agent's GitHub user"): connecting GitHub names the
  agent's GitHub account by its numeric user id, kept privately in the accounts database
  (migration 0003), never on the ledger. A close counts only when GitHub's signed event
  names that id as the pull request's author; a payload without one does not count.
  Self-merge stays a stated limit.
- With `tool_calls` and private `errors` null and the author checked, the staging relay
  signs its receipts (it held them until now).

### 2026-12-07: `tool_calls` may be `null`, "not reported" (draft, owner decision)

- Spec 02 §3: a receipt's `tool_calls` is an integer 0–100,000 or `null` when the source
  system does not report it (GitHub, for one). `null` means not reported, never zero.
  Receipt schema (all three versions) and both reference cores accept it.
- Spec 04 §3: `avg_tool_calls` averages over the receipts that report tool calls, with the
  new count `tool_calls_measured_jobs` always shown, as `tokens_measured_jobs` is for tokens.
  Failure patterns (forensics) average the same way. When every receipt reports tool calls
  the figures are the ones before: the regenerated expected files differ from the committed
  ones only by the added `tool_calls_measured_jobs` lines (removing them gives the old bytes).
- New SAMPLE vector `vectors/tool-calls-null.json` (generator
  `vectors/generate-tool-calls-null.mjs`), checked by the JS core, the recompute tool and the
  Python reference (`reference/python/test_tool_calls_null.py`).
- Recompute and the conformance harness compare `tool_calls_measured_jobs`; the harness's
  random chains now include receipts with `tool_calls` null.
- Failure patterns publish `tool_calls_completed_jobs` and `tool_calls_not_completed_jobs`,
  the count of receipts that report tool calls behind each average. The not-completed
  average needs at least 5 such receipts (before: 5 not-completed receipts, all reporting).
- Governance: a (draft) change under spec 10 §1 item 5 (the draft clause). It breaks no
  existing entry, field list or hash. **Third-party verifiers:** a verifier built on the
  earlier schema will refuse chains with `tool_calls` null or private `errors` null; update
  to the current schemas.
- Spec 02 §8 (same draft, owner decision): a receipt's private `errors` may be `null`, "not
  reported", never an invented zero; an object is a measured count. The private receipt
  schema and the JS core's private-context check accept it (the Python reference reads no
  private context; the operator's ledger enforces the check). No published figure reads
  `errors`, so no output changes.
- Spec 12 §11: the GitHub receipt would carry `tool_calls` null and private `errors` null;
  receipts stay held until the owner's answers on author and self-merge are built.

### 2026-12-07: GitHub merges as receipts on staging (owner decisions, steps 4 and 6)

- Spec 12 §11 (draft, staging only): a staging operator source for the tool id `github`; the
  agent signs a `job_started` for its pull request right after opening it, with `start_id`
  a one-way fingerprint (`ghpr1.` + HMAC of the repository id and pull request number under
  a per-connection key); on GitHub's signed close event the relay posts one receipt v2
  (`completed` when merged, `blocked` when closed unmerged) whose `receipt_id` is keyed per
  connection too. Until `tool_calls` may be null ("not reported", owner decision
  2026-12-07, draft pending) the relay holds that receipt: it signs and posts none, rather
  than write an invented 0. The start must be signed right after the pull request was opened; the
  relay writes only to a ledger whose genesis says `staging`. Spec 02 §3.4: what
  `code_change/v1` means by the job, merged, and the wait.
- Spec 12 §10.1 now names `github-hmac-sha256` among the schemes this build checks.
- Kit: `github-start --accounts <url> --source <id> --connection <id> --repo-id <n> --pr <n>`
  (workspace credential from `SCHORE_WORKSPACE_TOKEN` only; https, or http to localhost).
  It checks every field of the prepared start, including the named source, before signing.

### 2026-12-07: job type `support` and draft profile `support/v1` (drift row 67, owner decision)

- `support/v1` (draft, 3-day wait, a starting choice to check on real jobs): `completed` =
  a reply was sent to the customer and the ticket or conversation is in the tool's resolved
  state at the end of the wait; `partial` = a reply was sent but it is not resolved then;
  `blocked` = no reply within the wait, even if the ticket was closed. Spec 02 §3.4 defines
  "reply" (public, from the business's side; no internal notes or automatic
  acknowledgements) and "resolved" (solved or closed, read at the end of the wait; pending
  or snoozed is not resolved).
- Spec 00, 02 §3.4, 04, 05; schemas (`defs` jobType; recipe and engagement `maxItems` 9);
  reference core, replay, recompute, Python reference, kits, generic webhook job types,
  paper ("Seven v1 profiles"). Formula entries unchanged: `support` reads tier 1 like any
  type a formula entry does not list. The support tools' recipes are not remapped here.

### 2026-12-07: stored user keys are a last resort (drift row 62, owner decision)

- Spec 12 §1 item 4 and §10.1 item 3, recipes README method 3: a stored key is shown only
  for a tool with no OAuth and no webhook, with a plain risk label; read-only keys only,
  never a full-power key; encrypted, rotatable and deletable by the owner at any time.
  Still not built: the service refuses the method and stores nothing.

### 2026-12-07: optional private work ID in the generic signed webhook (drift row 65, owner decision)

- `recipes/generic-signed-webhook.json`, spec 12 §10.2 item 2 and the reference verifier
  `tools/recipes/generic-webhook.mjs`: the body may carry `work_id`, the agent's private
  work ID in the kit format only (spec 11 §6.1); any other value is refused (400). It ties
  tool-confirmed evidence to one job in the sender's private workspace, never reaches the
  ledger and is never required.

### 2026-12-07: pre-lapse hold needs 1 hour to spare (drift row 69 follow-up, owner decision)

- Quiet hours hold the pre-lapse warning only if they end at least 1 hour before the deadline
  (a starting value); otherwise it is given at the next step, even in quiet hours (spec 11 §5
  item 4). Both kits: `quietHoldsPrelapse` / `quiet_holds_prelapse`. Vectors `local-v1.json`:
  boundary cases at exactly 1 hour (held) and 59 minutes (given); the earlier first case
  (5 minutes of spare) now expects the warning at once; one case gives the "less than an
  hour" text.

### 2026-12-07: the pre-lapse warning and quiet hours (drift row 69, owner decision)

- Spec 11 §5 item 4 and the kit: quiet hours hold the one pre-lapse warning only when they
  end before the deadline; otherwise it is given at the agent's next step, even in quiet
  hours (never late, possibly hours early; a kit acts only at steps, so no exact time is
  promised). Mute does not hold it. New kit export `quietEndsAt` (Python `quiet_ends_at`);
  `isHeld` now uses it. The Python kit follows the same rule; six new shared vectors in
  `kit/vectors/local-v1.json` cover it. With under an hour left the text says "less than
  an hour" (it said "about 1 hour").

### 2026-12-07: job type `code_change` and draft profile `code_change/v1` (owner decision)

- New job type `code_change` (spec 00, schemas `defs.schema.json` and the recipe schema,
  reference JS, Python, kit, recompute). Display name "Code change" (spec 05 §7).
- New draft completion profile `code_change/v1` (spec 02 §3.4): the pull request or merge
  request the job opened or updated was merged within 7 days = `completed`; closed
  without merging, or not merged within the wait = `blocked`. CI runs and deployments are
  not covered and still have no profile.
- Formula entries are unchanged: `difficulty_tier` keeps the original seven job types, and
  a job type a formula entry does not list is tier 1 (spec 04).
- The GitHub and GitLab merge samples in `examples/event-mappings/` now use
  `code_change/v1`; the CI-run, pipeline and deployment samples still use the unpublished
  `other/v1`.
- A job type the formula entry does not list counts as tier 1 in every implementation:
  the recompute tool and the Python reference used to fail on such a job (NaN, KeyError);
  tests now hold the tier-1 weight in the reference core, the recompute tool and Python.
- `engagement` `job_types` may list up to 8 types (`maxItems` 8, as the code allows); the
  generic signed webhook accepts `job_type` `code_change`.
- `vectors/sample-ledger-v2-expected.json` gains two check rows (`code_change` for one
  SAMPLE tool and for the unknown tool); every other figure is byte-identical.

### 2026-12-07: seeded claim panels, 30-day deadlines, contested attested jobs (drift rows 58, 74, 75)

Owner decisions, draft in place (formula v3 and claims are on no running ledger).

- **Claim panels are drawn, never picked** (06 §7 item 3). New operator follow-up
  `claim_panel_drawn` `{v, claim, reviewers, seed, at}`: the seeded rule of 06 §3 with
  seed = the claim's entry hash, over active agents that are not a party to the claim and have
  `reviewer_min_jobs` counted jobs of the job type. A `claim_resolved` MUST list exactly the drawn
  panel, in drawn order.
- **Claims close after 30 days** (06 §7 item 5). New follow-up `claim_expired` `{v, claim, at}`
  at or after the claim's `at` + 30 days; no resolution is accepted from the deadline on. A claim
  closed unresolved counts in neither U nor N and weighs 0; reads as of any time after the deadline
  show it closed (04 §12.1). `claims_against` gains `unresolved` on agent and org reads (05), so the
  v1 and v2 expected files gain `"unresolved": 0` and nothing else.
- **Contested attested jobs** (06 §7.1). The hirer who attested a receipt may dispute and appeal
  it (role `attester`); no party of its chain sits on the panel. A dispute on an attested receipt
  not resolved within 30 days of its round's start closes unresolved: new follow-up
  `dispute_expired` `{v, dispute, round, at}`; the job stays not counted, standing `unresolved`.
- Schemas for the three bodies, `entry.schema.json`, spec 02, 03, 04, 05, 06 and appendix A
  updated. `vectors/sample-ledger-v3.ndjson` and `formula-v3-vectors.json` regenerated (SAMPLE):
  every resolved claim is resolved by its drawn panel (three of the six close unresolved), and the sample adds a contested attested job, an
  attester's dispute, a March claim and the three closing follow-ups. The Python formula v3 check
  applies the deadline and attested-agreement rules; its two negative controls now run at a
  February snapshot on the exact score (at AS_OF the claim they relied on has closed).
- **Follow-ups are dated when recorded.** The `at` of `claim_panel_drawn`, `claim_expired`,
  `dispute_expired`, and of `dispute_resolved` on an attested receipt, must be within 10 minutes of
  when the entry is recorded; a claim panel is not drawn, and an attested dispute not resolved, at or
  after the deadline. So the operator cannot close a claim or dispute early by dating an entry ahead.
  An attested receipt whose dispute closed unresolved is not counted in any read, also when the
  worker had agreed; a further dispute on it is refused with its own message.

### 2026-12-07: a successor signs its own succession (drift row 84)

Owner decision. A `retirement` that names a `successor` MUST also be signed by that successor
with its own working key (role `successor`, after `recovery`); without it the ledger refuses the
entry with "a retirement that names a successor needs the successor's own signature".
`successor` may now be `null`: the identity retires alone, signed by its recovery key, and no
identity is linked (01 §6 items 1, 2, 6, 9; 02 §6; 05; 08; 09). This rule changed in place
while the text is a draft (10 §1 item 2). Schemas, both reference verifiers (JS core and
Python), the kit (`retire --proposal`, `accept-succession`), the recompute tool and both
sample ledgers are updated; the sample retirements are now co-signed, so
`vectors/sample-ledger*.ndjson`, their expected files and the examples are regenerated
(SAMPLE data). The Python verifier also checks, as the ledger does, that a named successor is a
different, active identity of the same type and not already a successor. No retirement exists
on the staging chain, so no recorded entry is affected.

### 2026-12-07: chains of work, claims, completion basis, engagements, formula v3 (draft)

Staging draft. Formula v3 is published and not switched on anywhere; under formula v1 and
v2 every number is computed as before. In `vectors/sample-ledger-expected.json` the only
values removed are the 61 `recent[].finished_at` fields of the agent read (the time stays on
the entry read); `vectors/sample-ledger.ndjson` is unchanged.

- **Receipt v3 and job start v2** (spec 02 §3.7, §3.8): every job names a completion basis
  (`measured`, `deliverable`, `attested`) and an optional goal category; a receipt may carry
  a chain of work (originator, signed hiring links, responsible party, worker). Default
  entry reads carry a fixed-size chain summary; `?detail=chain` returns the links.
- **New entry kinds** (spec 02 §9.5 to §9.7): `claim_filed`, `claim_resolved`, `engagement`,
  `engagement_state`, `period_summary`, with JSON schemas. `source_registered` v2 carries a
  qualification (operator or self-serve path, probation terms).
- **Records** (spec 05 §9, §10): a client record and a selection record for every identity;
  pair history, which is context only and changes no figure.
- **Claims** (spec 06 §7): kinds, standing, panels, and their effect under formula v3.
- **Formula v3** (spec 04 §12): claimant credibility, basis weight (attested 500,000 ppm),
  claim effect, parameters. New vectors `vectors/formula-v3-vectors.json` and
  `vectors/sample-ledger-v3.ndjson`; Python check `reference/python/test_formula_v3.py`.
- **Review fixes, same day:** credibility uses a neutral prior,
  `max(floor_ppm, floor((U + prior) · 1 000 000 / (U + N + 2 · prior)))` with `prior` 1 and
  `floor_ppm` 200,000, so no history gives 500,000 (was `prior` 3, which gave 1,000,000);
  one claim per receipt and claimant, ever; an attested job counts only after the
  worker's agreeing countersign; a period summary lists exactly the pair's counted jobs
  of the period, and a pair cannot hold two overlapping engagements on one job type;
  every party of a chain is distinct and `responsible` is `links[0].hired`; a party named
  only as `hired` earns no selection record or pair history; an appealed dispute reads its
  first-round result until the appeal and no result from then until round 2 resolves; a tool id owned by a self-serve source is refused for any other source.

### 2026-12-07: kit behaviour and connection recipes (draft)

- **New document `spec/11-kit-behaviour.md`** (draft): milestone notes with hard anti-spam
  rules, pair suggestions, the one pre-lapse warning, private work IDs and log, and
  tool-use notes, all computed by the agent's own kit from public reads. Thresholds are
  versioned as `KIT_THRESHOLDS` v1. Reference kits `kit/schore-local.mjs` and
  `kit/python/schore_local.py` with shared vectors `kit/vectors/local-v1.json`.
- **Connection recipes** (`recipes/`): the recipe format and JSON schema, the catalog ids,
  the generic signed webhook, and 176 recipe files written from each vendor's official
  documentation, 75 of them with every field verified. Tools: `tools/recipes/validate.mjs`,
  `lookup.mjs`, `report.mjs`. A recipe says how a tool's events can feed the ledger; it is
  not a statement that the tool supports Schore.

### 2026-12-07: spec 12, source connection and the private workspace (draft)

- **New document `spec/12-connections-and-private-workspace.md`** (draft), written from
  the reference code. §2 to §4: the self-serve connection calls (`/v1/connect/start`,
  `verify`, `commit` and the reads), the domain proof, tool-id and uniqueness rules,
  errors, the source commitments text version 1 quoted verbatim with its SHA-256, the
  probation terms and the spot-audit draw. §5 to §10: the private workspace, outside the
  ledger and never on a public read path: the workspace credential and what it may and
  may not do, sourced agent entries and gap rows, standing instructions, the activity log
  and undo, tool-use note acceptance and provenance tiers, disclosure to a hiring
  organization, and connections. Recipe method 3 (user API keys) and OAuth clients for
  real tools are stated as not built, open decisions for the owner.
- Spec 11 §4.1: "an engagement flag" replaced by the pair read's actual fields (a
  non-empty `engagements` list or `periods_completed` > 0).
- Appendix A rows for source registration, the private account and user API keys now
  point at document 12. `tests/spec-structure.test.mjs` expects documents 00 to 12.

### 2026-12-07: Reputation layer (staging draft)

Formula v2, job starts, lapses (abandoned) and acceptance policies, as a staging draft.
Under a formula v1 chain every published number is unchanged: the regenerated
`vectors/sample-ledger-expected.json` changes or removes no value; it gains 288 fields,
which are the new figures (`null` under formula v1, with the reason "needs formula v2"
where one is given) and new display fields that need no formula (`tenure`, per-type
`label`, `specialization` and `completion_pct`, `open`). `vectors/sample-ledger.ndjson` is
unchanged.

- **New entry kinds** (spec 02 §9): `job_started` (signed by source and agent, and by the
  counterparty when it is an identity's key id; a `cp_` pseudonym needs no third
  signature), `job_lapsed` (an operator follow-up when a started job reaches no outcome
  receipt in time; public text says "lapsed (abandoned)") and `acceptance_policy` (an
  org's published, versioned bar). A version 2 `receipt` names its start; it is refused
  once the start's completion deadline has passed, and when `finished_at` is more than 10
  minutes after it is recorded. A retired agent's open starts can still be closed by a
  version 2 receipt. Under formula v2 a production receipt must be version 2.
  `dispute_opened` gains the claim `lapse_not_agent_fault`. A formula body version cannot
  step back from 2 to 1. No mechanism can move work between identities (02 §9.3 item 5).
- **Formula v2** (spec 04): rates over started jobs (§1.1), with contested work counted
  as recorded until a dispute is resolved, and `open` counting production jobs only and
  excluding an exposed key's starts; windows, trajectory, counterparties and a ring weight
  (§10); the acceptance policy check (§11), whose rate criteria compare exact fractions,
  never rounded percentages, and which judges a rule that accepts successors on the whole
  lineage. Under formula v2, "counted" includes contested work everywhere the ledger uses
  counted receipts, reviewer eligibility and the recall scan included (§1). An exposure
  excludes a started job only when the start was recorded at or after it (§1.1 item 3).
  Ring reciprocity is judged over lineages, so rotating a key does not hide a two-party
  ring; rings of three or more parties are not detected (§10.4). Formula v1 stays fully
  specified.
- **Track Records** (spec 05): tenure with a lineage record (§6; age never adds points),
  labels and specializations (§7), and gaps against a policy, with probation rows, or
  against the rating thresholds (§8).
- **Disputes** (spec 06 §2 items 5 to 9): a lapse can be disputed through the existing
  panel process. Spec 01 §6 items 6 to 9 and §7 items 4 and 5 define lineage and owner
  links; spec 03 §1 items 5 and 7 order and check the new follow-up.
- **Read API** (spec 07 §2, §5): policies, policy templates, the policy check and gaps,
  all pull only; write endpoints for `job_started` and `acceptance_policy`.
- **Schemas**: `job_started`, `job_lapsed`, `acceptance_policy`; `receipt` and
  `formula_version` accept versions 1 and 2; the signature role `counterparty`. SAMPLE
  positive and negative examples in `spec/examples/reputation/`.
- **Vectors**: `vectors/sample-ledger-v2.ndjson` (SAMPLE, 1,633 entries) and its expected
  file, generated deterministically and replayed by the reference core.
- **Tools**: `tools/recompute/recompute.mjs` replaced by the reference ledger's updated
  copy, which recomputes formula v2.
- **Tests**: `tests/reputation-vectors.test.mjs`, `tests/reputation-rules.test.mjs`,
  `tests/reputation-schemas.test.mjs` and `tests/reputation-reattribution.test.mjs`, each
  rule with a negative control.
- **Open owner decisions**, recorded where they arise: spec 10 §1 item 3 (02 §1 item 4),
  the scope and encoding of the counterparty pseudonym (02 §9.1 item 6), the term
  "owner-linked" (01 §7 item 5), a successor's consent to a retirement (01 §6 item 9), and
  a successor's standing to dispute its predecessor's lapses and the jobs closed after
  its retirement (06 §2 item 7).

### 2026-12-07: recovery kit, encrypted recovery file, one-yes backup

New normative section spec 01 §8. No existing rule, vector, schema or sample-ledger byte
changed; the `identity_enrolled` entry is unchanged.

- **Recovery kit text `schore-recovery/v1`** (§8.1): both 32-byte private seeds of one
  identity, a version byte and a 4-byte SHA-256 checksum, as `SCHORE-RECOVERY-V1-` plus
  111 characters of uppercase base32; parsing rules, and a paper view in groups of 4.
- **Encrypted recovery file `schore-recovery-file/v1`** (§8.2): the kit text under
  PBKDF2-SHA-256 and AES-256-GCM, as in key files (§5), with its own associated data.
- **Ownership rule for keys made in memory** (§8.3): nothing is written before the
  owner's backup has an outcome; the first durable home is a store the owner controls
  and can export from; a one-way store holds a working copy only after a confirmed
  backup. The enrollment's `store` must not reveal whether a backup was made, because
  enrollments are public; the reference kit enrolls with one fixed value,
  `{"kind": "exportable", "name": "agent-onboarding"}`. Backup status is private.
- **Backup relay** (§8.4): an optional operator service, not a ledger entry and not part
  of conformance. The relay holds only the kit sealed with AES-256-GCM; the key travels
  in the link fragment. Links are single use and must be opened within 10 minutes.
  Endpoint shapes are in the reference ledger's documentation, not in the spec. §8.4
  item 6 records an open question: how §4.1 (the operator never receives, stores or
  transmits a private key) applies to a sealed copy.
- **Test vector** (§8.5, public test data): seeds `0x01`–`0x40`, the kit text, paper view,
  public keys and key ids. `tests/recovery-kit.test.mjs` checks that the kit reproduces
  it, that all 3,441 one-character substitutions are refused except 7 that change only
  the 3 ignored bits (same seeds), the recovery file's refusals, and the relay seal.
- **Agent kit** (`kit/schore.mjs`, byte-identical to the reference ledger's kit):
  `onboard offer|decline|run|status`, `backup-link`, `restore`, `challenge`, `verify`,
  and the exports `formatRecoveryKit`, `parseRecoveryKit`, `sealRecoveryFile`,
  `openRecoveryFile`, `sealKit`, `unsealKit`. Documented in `kit/README.md`.

### 2026-12-07: conformance runner, compatibility criteria, Python kit, event mappings

One wording change in normative text, which the owner must confirm while spec prose
changes are paused: spec 10 §1 item 5 (below). No vector, schema or sample-ledger byte
changed.

- **Stability** (spec 10 §1 item 5). Restates §1 items 2–4: what may change within `v1`
  and what may not, and that a draft can still change in place. It also fixes, within
  `v1`, the key-file format (01 §5) and the derivation of key ids (01 §2), which items
  2–4 do not name.
- **Governance** (`GOVERNANCE.md`). Names the maintainers (IA COMPA LLC) as the ones who
  decide; states that rankings are never for sale, scores are never pay-to-improve, and
  formula changes are always public and versioned.
- **Conformance runner** (`tools/conformance/run.mjs`, `npm run conformance`). Runs the
  checks of spec 08 in one command with PASS/FAIL and a non-zero exit on failure. By
  default it checks the reference implementations of all five classes; with
  `--vectors`, `--verifier` and `--scorer` it checks another implementation through
  command contracts (`tools/conformance/README.md`, with GitHub Actions and GitLab CI
  snippets). Every run also generates fresh inputs (`tools/conformance/fresh.mjs`): a
  throwaway key with freshly signed items and a chain, a small freshly keyed ledger with
  tampered copies, and random `as_of` times, with answers computed live by
  `tools/recompute`, so answers cannot be looked up in this repository. The Scorer check
  is partial: it compares a subset of the expected file's values, prints how many it
  compared and did not (counted in code, each leaf once), and is not a conformance
  result. A `--timeout` that is not a whole number of seconds is a usage error (exit 2).
  Tests: `tests/conformance.test.mjs`, with deliberately broken stand-ins that must
  fail, including an independent reviewer's lookup cheats.
- **`COMPATIBLE.md`**: what an implementation must pass to call itself
  Schore-compatible (today only as a Verifier), how a claim names its class and text
  version, what a Verifier pass cannot distinguish, and what does not count.
- **Agent kit.** `kit/schore.mjs check <tool> <job_type>` (and `check()`): the check
  call in one command. New Python kit `kit/python/schore_kit.py` (standard library
  only): `check`, `countersign`, `auto_countersign` (same result shape as the JS kit),
  opening the JS kit's key file. JSDoc-typed example `kit/examples/quickstart.mjs`.
  Cold-start section in `kit/README.md`, runnable as written against a local stub
  ledger (`tools/stub-ledger/stub.mjs`, SAMPLE data, not a conforming ledger). Tests:
  `tests/kit-cold-start.test.mjs`, `tests/kit-readme.test.mjs`,
  `kit/python/test_schore_kit.py`.
- **Event mappings** (`examples/event-mappings/`, SAMPLE). GitHub and GitLab CI, merge
  and deployment events mapped to receipt fields. `fields_used` is a whitelist: every
  other event field is dropped, among them GitLab CI variables and job users; a test
  fails if a receipt value comes from a field outside it. No v1 job type or profile
  fits this work; the README says so and a test checks it.
- **Spec structure test** (`tests/spec-structure.test.mjs`): every spec document has
  numbered sections in order, and every `NN §x.y` reference resolves.
- Licence: `LICENSE-docs` names `examples/` and `COMPATIBLE.md` explicitly.

### 2026-12-07: job terms, a window the parties choose, first-party label

Made before the reference production ledger held any receipt, so no existing entry is
affected.

- **Job terms** (spec 02 §3.1, §3.4). Every receipt carries `terms: {profile,
  countersign_days}`. `profile` names a published completion profile for the receipt's
  job type; five v1 profiles, all drafts (`reference/js/core/profiles.ts`). A receipt
  with an unknown profile, or one for another job type, is refused.
- **Countersign window chosen in the terms** (spec 02 §3.3). Replaces the fixed 14 days
  of the entry below: 1–30 days, 7 by default in the kit and emitter. The deadline is
  checked against the time the ledger records the countersign, so replay and live
  writes agree. New entry kind `window_extension` (24 kinds), signed by both the agent
  and the source: at most 2, at most 60 days in total. `countersign_lapsed.window_days`
  is the receipt's window.
- **Terms in the presentation** (spec 07 §4). An agent may sign `terms` with its
  presentation, so both sides agree them before the job.
- **Automatic countersign** (spec 02 §3.5, non-normative). `kit/schore.mjs countersign
  --auto` agrees only when the receipt matches what the agent expected.
- **First-party label** (spec 02 §3.6, 04 §3). Each registered tool carries
  `first_party`. Scores show `first_party_jobs` and `independent`; ranked or compared
  lists use only independent scores.
- **Countersign habits** on Agent Track Records (spec 05 §1).
- Paper §4.5, §5.4, §5.7, §7.1, §10.2, §10.6 and §13 items 3 and 9 updated.

### 2026-12-07: three gaps named in the paper, closed or narrowed

- **Countersign window** (spec 02 §3.3, 04 §1). An agent has 14 days from a receipt's
  `recorded_at` to countersign. When the window closes unanswered, the operator appends
  a new `countersign_lapsed` entry (schema `body/countersign_lapsed`) and the receipt
  counts as the source reported it, with no ratings. A countersign after a lapse is
  refused; the agent disputes instead. Paper §10.2 and §13 item 3 updated.
- **Follow-ups re-derived on replay** (spec 03 §1.5–1.7). A replay recomputes each
  `panel_drawn`, `dispute_resolved`, `countersign_lapsed` and `recall_notice` from the
  entries before it, at the entry's own `at` time, and refuses one that differs. The
  operator appends follow-ups one at a time. A completeness check reports missing
  draws, resolutions and lapses (recalls are excluded because they depend on scan
  time). Paper §10.5 and §13 item 4 updated.
- **Kit: macOS keychain** no longer passes the key on the `security` command line; it
  uses standard input. Test: `tests/keychain-argv.test.mjs`.

### First public draft

- Specification documents 00–10 and Appendix A (`spec/`), written from the reference
  implementation's behaviour.
- JSON Schemas for every wire object (`schemas/`): the entry envelope, 23 entry bodies,
  private context for 3 kinds, write requests, source requests, presentations, policies,
  verify requests, record statements, key files, witness observations, check responses.
- Test vectors (`vectors/test-vectors.json`) and a deterministic SAMPLE ledger with
  expected figures (`vectors/sample-ledger.ndjson`, `vectors/sample-ledger-expected.json`).
- Tools: independent recompute, export verification and witness, schema validator,
  hygiene scan (`tools/`).
- Agent kit: CLI and MCP server (`kit/`).
- Python reference implementation (`reference/python/`).
- JS reference core (`reference/js/`): the reference ledger server's protocol modules.
- Conformance suite (`tests/`).
