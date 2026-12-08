# Schore Protocol v1.0-draft — 12. Source connection and the private workspace

Status: draft, normative. Keywords as in 00 §1. Every section of this document is a
**(draft)**: defined and tested in the reference implementation, not in use on any
production ledger.

This document has two parts. §2 to §4 define how a tool becomes a receipt source by itself:
the connection calls, the commitments it signs, its probation and the spot-audit draw.
These touch a ledger. §5 to §10 define the private workspace: an optional account service
in which a party sees its own work and its own agent keeps that view current, and the
disclosure of tool names to a hiring organization. The private workspace is **outside the
ledger**.

## 1. Scope and status

1. **Reference implementation.** §2 to §4: the reference ledger, `app/src/server/connect.ts`
   and the routes under `app/src/app/v1/connect/`. §5 to §10: the account service,
   `accounts/src/lib/workspace/` and `accounts/src/lib/connections/`. The ledger entry that
   a connection ends in, `source_registered` version 2, is defined in 02 §5.1.
2. **Starting parameters.** The probation length and the audit rates in §4 are starting
   parameters, not measured findings. They are carried in each registration (02 §5.1
   item 1), so a change applies to later registrations only.
3. **Private stays private.** Nothing in the private workspace is a ledger entry, a field
   of one, or part of any ledger request. Its data is never on a public read path: no read
   of 07, no feed, badge or export carries it. The workspace reads the ledger like any third
   party and has no way to write to it (§5).
4. **Not built.** Recipe method 3 (the user's own API key) is not built; when it is, it is
   a last resort under the owner's rules (§10.1 item 3). OAuth is built against a provider interface only: no OAuth client is
   registered with any real tool (§10.1). Also not built: DNS proof of domain control, the
   spot-audit follow-up (Appendix A), and a network interface for the private workspace
   (§5 item 5).

## 2. Self-serve source connection (draft)

### 2.1 The flow

A tool proves control of its domain, signs the published commitments with its source key,
and then submits receipts through the normal write API. No operator action is involved.

```
1. POST /v1/connect/start   { domain, name, source_key, tools, source_id? }   -> 201
2. publish the returned line at https://{domain}/.well-known/schore-source.txt
3. POST /v1/connect/verify  { connect_id }                                  -> 200
4. POST /v1/connect/commit  { body, signature, proof }                      -> 201
5. POST /v1/receipts        (unchanged, 07; signed with the source key)
```

1. The source key is an Ed25519 key pair made for the source, not an identity key. A key
   that is already a source key or an identity key on the ledger is refused (02 §5).
2. Every request body is JSON of at most 16,384 bytes; a larger body is refused with 413,
   a body that is not JSON with 400. A field the call does not define is refused with 400.
3. The ledger keeps no state for a connection outside the chain. `connect_id` and `proof`
   are opaque tokens that the ledger authenticates itself; a client MUST NOT parse them.
   The reference ledger seals them with an HMAC key derived from the operator key, so a
   ledger without an operator key refuses start, verify and commit with 503.

### 2.2 Start

1. Request: `domain`, `name`, `source_key` (43 base64url characters), `tools` (1 to 50 of
   `{ id, name, category }`) and an optional `source_id`, which defaults to `domain`. A
   `source_id` that is domain-shaped (§4 item 1) MUST be `domain` itself or a name under it;
   another domain's name is refused with 400, as it is kept for that domain's owner (owner
   decision 2026-12-08).
   Field formats are those of the `source_registered` schema
   (`../schemas/body/source_registered.schema.json`).
2. `domain` MUST be a public DNS name: lowercase; at least two labels; no IP address,
   scheme, port, path or trailing dot; an alphabetic top-level label; at most 253
   characters. Names under `localhost`, `local`, `internal`, `arpa`, `onion`, `home`,
   `lan`, `corp` and `intranet` are refused.
3. Every tool is registered with `first_party: true`: a self-serve source is the maker of
   the tools it lists. `first_party` may be left out or `true`; `false` is refused with 400.
   A business that reports on a tool it uses registers through the operator path
   (07 §5.4). The same tool id twice in one request is refused with 400.
4. The rules of §2.5 items 1 and 2 are checked against the ledger at start, again at verify
   and again at commit.
5. Answer 201: `status` `"challenge issued"`, `connect_id`, `source_id`, `publish`
   `{ url, line, content_type: "text/plain", note }`, `expires_at` (48 hours from now),
   `qualification` `{ path: "self_serve", domain, probation_days, audit_rate_ppm,
   post_probation_audit_rate_ppm }`, `commitments` `{ version, hash, url }` (the current version, §3
   item 3) and `next`. `line` is
   `schore-source-challenge=` followed by 64 hex characters; it is bound to this
   `connect_id`.

### 2.3 Domain proof

1. The source publishes `line` at `https://{domain}/.well-known/schore-source.txt`. Other
   lines may be in the file. The file may be removed after commit.
2. On `POST /v1/connect/verify` `{ connect_id }` the ledger fetches that URL: https only;
   every address the name resolves to MUST be globally routable (private, loopback,
   link-local and other special-purpose ranges, IPv4 and IPv6, are refused), and the
   connection is made only to an address checked at that moment; 5 seconds overall; at
   most 4,096 bytes; status 200. A redirect is followed only to https on the same host
   (port 443), at most 3 times.
3. The proof holds when a line of the file, with surrounding whitespace removed, equals
   `line`. Otherwise, and on any fetch failure of item 2, the answer is 422.
4. Answer 200: `status` `"domain verified"`; `body`, the exact `source_registered`
   version 2 body (02 §5.1) with `qualification.path` `self_serve`, the proven `domain`,
   the terms of §4 item 1, `commitments` = the hash of the current version (§3 item 3), and `approved_at` = the time of
   the verify; `signing` `{ kind: "source_registered", message, how }` where `message` is
   `schore:v1:source_registered:` followed by the canonical JSON of `body`; `commitments`
   `{ version, hash, text }`; `proof` (valid 1 hour); `proof_expires_at`; `next`.
5. Before signing, a client SHOULD check that `commitments.hash` is the SHA-256 of
   `commitments.text` and of `GET /v1/connect/commitments` (§3).

### 2.4 Commit

1. Request: `{ body, signature, proof }`. `body` MUST be the body returned by verify,
   unchanged (the ledger compares the SHA-256 of its canonical form with the one sealed in
   `proof`; any change is refused with 400). `signature` is Ed25519 over the UTF-8 bytes of
   `signing.message` with the source key, 86 base64url characters; one that does not
   verify against `body.source_key` is refused with 400.
2. A commit for a `source_id` that is already registered is refused with 409, so a replayed
   commit is accepted once. A body whose `commitments` is not the hash of the current version
   (§3 item 3), such as one verified before the commitments changed, is refused with 410; the
   source verifies again and signs the current text.
3. The ledger appends `source_registered` version 2 itself, with two signatures: role
   `operator` and role `source` (the client's signature, kept on the public ledger). The
   append is subject to every rule of 02 §5 and 02 §5.1.
4. Answer 201: `status` `"registered"`, `source_id`, `entry_hash`, `url` (the entry read),
   `label` `"new source"`, `probation_ends_at` (= `approved_at` + `probation_days` days)
   and `next`. From here the source submits receipts like every source.

### 2.5 Rules and limits

1. One source per domain. A source key is used for one registration only. `source_id`
   MUST be free.
2. Tool ids. (a) An id that another source already reports on is refused, with one exception: a
   catalog id, or a look-alike of one under rule (c), that the proven domain could claim under
   rules (b) and (c), when every source reporting on it registered through the operator path or
   with a version 1 body. The vendor then joins them as a source of that tool, and from then on
   no new source may report on it (02 §5.1 item 3); the sources already reporting keep their
   registrations (owner decisions 2026-12-08). An id under rule (d) that another source already
   reports on is never joined: a domain name proves too little to make an id that businesses
   use exclusive (anyone can hold a free name on a hosting service, or a cheap domain). The
   cost is plain: such a vendor picks an unused id. (b) An id of the tool catalog is accepted
   only when the proven domain is exactly that catalog entry's homepage host, its `www.` twin,
   or the homepage host's registrable domain (and its `www.` twin) — never any other subdomain.
   (c) An id that begins with a catalog id followed by `-`, `.` or `_` (a look-alike) is
   accepted only under rule (b) for that catalog entry. (d) Any other id MUST equal, or begin
   with followed by `-`, `.` or `_`, the **registered name** of the domain, which needs 3 or
   more characters: the label just left of the domain's public suffix. Other subdomain labels
   do not count: anyone who holds `mysite.example` can create `bookly.mysite.example`, so only
   `mysite` was registered (owner decision 2026-12-08). A domain that is itself a public suffix
   has no registered name. Public suffixes and registrable domains follow the Public Suffix
   List (https://publicsuffix.org), both its ICANN and its PRIVATE sections, so a customer of a
   shared-hosting service (`yourtool.github.io`) has its own label as its registered name and
   never the host's. The reference ledger pins one copy of the list by upstream commit and
   SHA-256, keeps only its rules and section markers (comments removed), checks the SHA-256 of that
   rules text when it starts, refuses to start without it, and never fetches it at run time.
   Schore adds two hosting services the list does not carry, and treats them as private
   suffixes too: `wordpress.com` and `substack.com` (owner decision 2026-12-08). For
   `booking.yourtool.example` (SAMPLE): `yourtool`, `yourtool-calendar`, never `booking`. Each
   failure is a 409.
3. Lifetimes: `connect_id` 48 hours, `proof` 1 hour. An expired token is refused with 410;
   the source starts again.
4. Rate limits in the reference ledger: a client address that has made more than 10
   rate-limited calls in the current minute is refused with 429 (the count is shared with
   the ledger's other rate-limited writes from that address, and the limit is a
   deployment setting); and more than 5 verify
   attempts for one domain within 10 minutes are refused with 429 (counted per server
   instance).

### 2.6 Errors

Every refusal is `{ "error": "<message>" }`.

| Status | When |
|---|---|
| 400 | a malformed body or field; an unknown field; a domain that is not a public DNS name (§2.2 item 2); a domain-shaped `source_id` that is not the domain or a name under it (§2.2 item 1); `first_party: false`; a duplicate tool id; a token that is malformed, not issued by this ledger or of the wrong type; a body changed after verify; a signature that does not verify |
| 409 | `source_id` already registered (also a replayed commit); the domain already has a source; the source key is already in use; tool id rule (a), (b), (c) or (d) |
| 410 | `connect_id` or `proof` expired; at commit, a body carrying a commitments hash that is no longer current (§2.4 item 2) |
| 413 | a body larger than 16,384 bytes |
| 422 | the file could not be fetched, answered other than 200, redirected to http or to another host, made more than 3 redirects, was larger than 4,096 bytes, or does not contain the line |
| 429 | a rate limit of §2.5 item 4 |
| 503 | the ledger has no operator key |

### 2.7 Reads

1. `GET /v1/connect`: the flow, rules, terms and commitments hash in a few hundred tokens.
2. `GET /v1/connect/commitments`: the current commitments text (§3) as `text/plain`, with
   the headers `x-schore-commitments-sha256` = its SHA-256 and `x-schore-commitments-version`;
   `GET /v1/connect/commitments/v{n}`: a published version (§3 item 2).
3. `GET /v1/connect/sources/{source_id}`: for a version 2 source, `source_id`, `path`,
   `domain`, `as_of` (start of the current UTC day), `label` (`"new source"` while
   `as_of` < `probation_ends_at`, else `null`), `approved_at`, `probation_days`,
   `probation_ends_at`, `audit_rate_ppm` (the rate in force at `as_of`), `rates`
   `{ probation_ppm, after_probation_ppm }`, `commitments` (the hash), and `spot_audits`
   `{ rule, receipts, selected, entries }` with at most 100 `entries`
   `{ entry_hash, rate_ppm }`, and `commitments_version` (§3 item 3). For a version 1 source: `{ source_id, path: "operator",
   qualification: null, note }`. An unknown source is 404; an id that is not a source id
   is 400.

## 3. Source commitments (draft)

1. A self-serve source signs the commitments text by its hash: the version 2 body carries
   `commitments`, the SHA-256 (hex) of the text, so a source signs the commitments by
   signing the body (§2.4 item 1). The signature stays on the public ledger.
2. The ledger serves the current text verbatim at `GET /v1/connect/commitments`, and every
   published version at `GET /v1/connect/commitments/v{n}` (`v1`, `v2`), with the headers
   `x-schore-commitments-sha256` and `x-schore-commitments-version`; an unknown version is 404.
   Any change to the text is a new version with a new hash. A published version is never
   edited and stays readable; a registration keeps the hash it was signed with.
3. **Version 2 is current** (owner decision 2026-12-07): every new registration signs it.
   It amends item 4 to state the spot-audit follow-up (item 4 of version 1 named only the
   two rates). Sources registered with version 1 keep version 1. The status read (§2.7
   item 3) carries `commitments_version`, the version of the hash the source signed (`null`
   for a hash the ledger never published).
4. The commitments text, version 2, follows exactly (UTF-8, with one final line feed). Its
   SHA-256 is `29a9e2ac32ee407bf48fefabd6034f49ee1bdba1d7445b967585ddc15aa8d661`.

```text
Schore source commitments, version 2

A source system that signs a source registration carrying the SHA-256 hash of this text commits to the following.

1. Receipts only from real events. Every receipt records a job that a system this source runs observed directly: completed, partial or blocked. No receipt is written from opinion, from an agent's self-report alone, or for a job that did not happen.
2. Metadata only. Receipts carry event types and performance numbers. They never carry customer names, contact details, message content, credentials, or a business's private prices.
3. The format. Receipts follow the published Schore receipt format and are signed with this source key. The ledger refuses anything else.
4. Spot audits. Receipts are selected for audit deterministically from their entry hash, at the rates published in this registration: the probation rate first, the lower rate after probation. The ledger records an audit request for each selected receipt. For a requested receipt, this source provides session evidence from its own system within the answer window stated in the request. An audit fails when the operator records it as failed, or when no result is recorded within that window. A failed audit flags this source, and returns it to the probation rate for another full probation period counted from the failure (the "new source" label does not return). The flag clears when an audit requested at or after the latest failure passes. A receipt recorded while this source is flagged, a receipt whose job finished while it is flagged, and a job whose start was recorded on the ledger while it is flagged never count, even after the flag clears, unless a dispute removes the failure. This source may dispute a failed audit through the published dispute process.
5. Disputes. Any receipt can be disputed with session evidence. This source accepts the published dispute process, and its results are shown on the entry.
6. New source. Until the probation period in this registration ends, every read of this source's receipts carries the label "new source". The period cannot be shortened.
7. Key custody. This source keeps its source key private and stops using it if it is exposed.
```

5. The commitments text, version 1 (no longer offered to new registrations), follows exactly
   (UTF-8, with one final line feed). Its SHA-256 is
   `1034cc987f00c3279316ba4c2a496dd8c4e932570c93380c7da990218ea3ba71`.

```text
Schore source commitments, version 1

A source system that signs a source registration carrying the SHA-256 hash of this text commits to the following.

1. Receipts only from real events. Every receipt records a job that a system this source runs observed directly: completed, partial or blocked. No receipt is written from opinion, from an agent's self-report alone, or for a job that did not happen.
2. Metadata only. Receipts carry event types and performance numbers. They never carry customer names, contact details, message content, credentials, or a business's private prices.
3. The format. Receipts follow the published Schore receipt format and are signed with this source key. The ledger refuses anything else.
4. Spot audits. Receipts are selected for audit deterministically from their entry hash, at the rate published in this registration: the probation rate first, the lower rate after probation. For a selected receipt, this source provides session evidence from its own system when asked.
5. Disputes. Any receipt can be disputed with session evidence. This source accepts the published dispute process, and its results are shown on the entry.
6. New source. Until the probation period in this registration ends, every read of this source's receipts carries the label "new source". The period cannot be shortened.
7. Key custody. This source keeps its source key private and stops using it if it is exposed.
```

## 4. Probation and spot audits (draft)

1. **Terms.** Every self-serve registration carries `probation_days` 90,
   `audit_rate_ppm` 100,000 (10%) and `post_probation_audit_rate_ppm` 20,000 (2%). The
   probation cannot be shortened: the terms are in the signed entry. On the operator path
   (07 §5 item 4) a version 2 body carries terms the business writes itself, and the self-serve
   terms are their floor: the reference ledger refuses a version 2 body with a lower
   `probation_days`, `audit_rate_ppm` or `post_probation_audit_rate_ppm` (400), when the request
   is sent and when the operator approves it, under either formula; stricter terms are accepted
   (owner decision 2026-12-08). A version 1 body carries no terms (item 4). Only self-serve
   connect, which proves control of the domain (§2.3), registers `qualification.path`
   `"self_serve"`: both operator paths refuse any path other than `"operator"` (400), under
   either formula. For the same reason only self-serve connect may claim a domain: both operator
   paths refuse a version 2 body whose `qualification.domain` is not `null` (400), under either
   formula (owner decision 2026-12-08). An unproved domain on an operator registration would
   otherwise block the domain's real owner at self-serve connect, one source per domain (§2.5).
   A `source_id` is **domain-shaped** when the check of §2.2 item 2 would accept it as a `domain`:
   two or more dot-separated labels of lowercase letters, digits and hyphens, an alphabetic
   top-level label, at most 253 characters, and not under a name that is not public. The
   reference ledger uses one function for this check wherever it applies. A domain-shaped
   `source_id` is kept for the domain's owner, whose self-serve `source_id` defaults to the domain
   (§2.2 item 1): both operator paths refuse one (400), for a version 1 or version 2 body, under
   either formula (owner decision 2026-12-08). The tool ids an operator registration lists are
   not checked against the catalog or against vendors' domain labels; only the chain rule applies
   (02 §5.1 item 3). A vendor may still join operator-path reporters of its catalog id or a look-alike
   of it (§2.5 item 2); an operator registration of any other id keeps it open to businesses and
   closed to self-serve sources.
   Like item 4, these are rules of the ledger's write paths, not of the chain: a
   replayer does not check them, and a source registered before them keeps the registration it
   has.
2. **New source.** Until `approved_at` + `probation_days` days, every read of the source
   and of its receipts carries the "new source" label (02 §5.1 item 4). Reads are
   day-granular (`as_of` is the start of a UTC day), so the label may outlast the exact end
   by less than a day and never ends early.
3. **The draw.** A receipt of the source is selected for spot audit if and only if

   ```
   parseInt(sha256hex('schore/spot-audit/v1:' + entry_hash).slice(0, 8), 16) % 1000000 < rate_ppm
   ```

   where `entry_hash` is the receipt's entry hash (lowercase hex) and `rate_ppm` is
   `audit_rate_ppm` when the receipt's `recorded_at` falls in one of the source's probation
   periods, else `post_probation_audit_rate_ppm`. The first probation period ends
   `probation_days` days after `approved_at` and covers every receipt recorded before then,
   including any recorded before `approved_at` (it starts at the earlier of `approved_at` and the
   registration's recorded time); a failed audit starts another (item 5.6). Anyone
   can recompute the draw; the source cannot choose the entry hash after the fact.
4. A version 1 source has no qualification terms: no label and no draw apply. Once formula
   version 2 is in force, a new source registers only with a version 2 body: the reference
   ledger's operator path refuses a version 1 `source_registered` body (07 §5 item 4), as self-serve
   connect already does. This is a rule of the ledger's write paths, not of the chain: a replayer
   does not check it, and a chain stays valid with a version 1 registration recorded after formula
   version 2. A source registered with version 1 before then keeps its registration unchanged.
   Under formula version 1 nothing changes (owner decision 2026-12-08).
5. **Follow-up (draft; owner decisions 2026-12-07).**
   1. **Request, for every drawn receipt.** Every receipt the draw in item 3 selects gets a
      `spot_audit_request` entry `{v: 1, receipt, source_id, answer_days, at}` (02 §3, §5). The
      ledger appends it as an operator follow-up (03 §1.5), right after the receipt, and every
      replayer recomputes it: the operator cannot skip a drawn receipt or request any other, so it
      cannot choose which sources or jobs are audited. A drawn receipt with no request is a missing
      follow-up for every replayer, and the source's record lists it as a **skipped** audit: a
      receipt the draw selected when it was recorded, or selects now, with no request. A later void
      of the failure behind its probation does not remove it from that list. A
      receipt is requested at most once. The draw is judged with the probation periods as they
      stand at that point in the chain: when a later dispute result restores a failure (item 7),
      receipts its probation now covers are drawn then and get their requests then; a request
      already made is never withdrawn. `answer_days` is **14, a starting value**, and a request with
      any other value is refused. The request's **deadline** is its recorded time plus
      `answer_days` days, computed from the request alone.
   2. **Result.** The operator records its finding with a `spot_audit_result` entry
      `{v: 1, request, result, at}`, `result` `passed` or `failed`, before the deadline. Neither
      entry carries evidence content: the evidence stays with the source and the operator.
   3. **No answer.** A request with no result at its deadline is a **failed audit**, failed at
      the deadline. No entry is needed, so anyone can check it from the export; a result recorded
      at or after the deadline is refused.
   4. **Flagged.** A failed audit flags the source from its failure time: the failed result's
      recorded time, or the deadline. A **receipt recorded while its source is flagged, or whose
      job finished (`finished_at`) while its source is flagged, never counts**, whenever it is
      recorded. For a job with an on-ledger start (a `job_started` entry, closed by a version 2 or
      3 receipt), the receipt also never counts if the start was recorded while its source was
      flagged, whatever finish time it claims: the start's recorded time is the ledger's, not the
      source's. A job without a start keeps the finish-time rule; its `finished_at` is the
      source's own statement (a stated limit). Such a receipt is not counted in scores, rating labels, `counted()`, the job rows,
      reviewer eligibility or any other figure (04 §1), under every formula version, and its standing reads
      `source_flagged`. It stays on the ledger. **A job whose `job_started` was recorded while its source was
      flagged never counts, for or against its agent** (owner decision 2026-12-07): its job row is not counted
      while it is open, when it lapses (abandoned), when a dispute corrects its lapse, and when a receipt closes
      it; so it is in no started count, no lapsed (abandoned) count and no rate. The start and its lapse stay on
      the ledger, and the lapse follow-up is still appended as usual. So a source cannot hold back receipts for work
      finished while flagged and submit them after the flag clears. Receipts recorded, started and finished
      before the failure stay as they are, including the audited receipt. A job whose start was recorded
      before the failure and that lapses (abandoned) while its source is flagged counts as lapsed, as usual
      (owner decision 2026-12-07): its start was recorded while the source was in good standing, and the lapse
      is the ledger's own follow-up, not data the flagged source sent. An agent whose job lapsed because the
      source held back its receipt can dispute the lapse (claim `lapse_not_agent_fault`, 06 §2 item 6).
   5. **Re-audit.** The flag clears at the recorded time of a `passed` result whose request was
      recorded at or after the latest failure so far. Failures and passes are taken in time order
      (a failure first on a tie). Receipts recorded, started or finished during the flagged period, and jobs
      started during it, **never count, even after the flag clears**: a passed re-audit cannot launder the period.
   6. **Return to probation.** A failed audit returns the source to probation: from its failure
      time, for `probation_days` days, the draw uses `audit_rate_ppm` again (item 3). A resolved
      `remove` voids this probation with the failure. The "new source" label (item 2) is not
      restored; the source's status read (`probation`) shows the latest such probation with reason
      `failed_audit` and its end.
   7. **Disputes.** A failed audit is disputable (06): by the audited source only, with claim
      `audit_result_wrong` and no proposed outcome, through its `spot_audit_result`, or through its
      `spot_audit_request` when it failed with no answer. **One dispute per audit**: a second
      dispute on the same audit is refused, whatever the first one's result. Either side may
      **appeal** the panel's decision **once**: the audited source, or the operator (signing as
      itself, `by` its key id), once the dispute is resolved. A second appeal, by either side, and
      an appeal before the panel decides are refused. The appeal's panel decides round 2 and that decision is final. A
      decision stands until the appeal's panel decides: a pending appeal changes nothing, so an
      appeal alone never flags a source again or restarts its probation. The
      panel's job type is the audited receipt's; the receipt's agent is not a party and may neither
      dispute nor appeal. A resolved `remove` voids the failure: the flag and the probation it
      started never existed, and receipts it kept out count again. `uphold` keeps it; `correct`
      does not apply.
   8. The source's public record lists its audits, flagged periods, probation periods and skipped
      audits (`spot_audits`). The SAMPLE chain `vectors/spot-audit.json` exercises every rule
      above; the reference core, the recompute tool and the Python reference agree on it.
   9. **Rules version.** These rules, including the 14-day answer window, are one version of the
      spot-audit rules. Changing `answer_days` or any rule above needs a new version of these
      rules: every checker compares each request to the one value 14 and replays every past entry
      under these rules, so a silent change would make old entries fail replay.

## 5. The private workspace: boundary (draft)

1. The private workspace is an account service built on top of the protocol. It is not a
   ledger and not part of one. A ledger stores nothing about it and serves no endpoint for
   it.
2. Its data lives in an account database separate from any ledger database, with
   row-level security: a signed-in person reads the rows of its own account, plus a view
   grant made to it and a disclosure share to an organization key it has linked (§9);
   connection secrets, tokens and the seen-event store have no client access at all.
3. The workspace reads the public ledger through the public read API with GET requests
   only, like any third party, and holds no ledger credential. It has no code path that
   writes to a ledger. A public entry is made only with the party's own keys through the
   normal signed flows (02, 07).
4. Private workspace data is **never on a public read path**: no read of 07, feed, badge,
   export or `llms.txt` carries it. The reference implementation tests this by seeding
   private strings into a workspace and searching the ledger's public outputs for them.
5. In this build the service is library code with tests. It offers no network endpoint at
   which a workspace credential (§6.1) can be presented, and no route answers at the
   webhook URL a connection is issued (§10.2). The account screen for the workspace says
   it is not switched on.
6. A party's view (the "private view") is assembled from the public receipts that involve
   a key the account has linked (as worker, hirer or chain originator) plus the account's
   own workspace items. It shows, per job: role, job type, outcome, the tool named on the
   receipt, the counterparty and any private name for it, private work IDs, tool use with
   tiers (§8), what a hired agent disclosed (§9), the log row and the hiring side's
   private terms; and drafts, milestones, connections and gap rows.
7. The account's human MAY share a read-only copy of the view with another account. Only a
   human may; the grant is recorded in the activity log.

## 6. The workspace credential (draft)

### 6.1 The credential

1. An account's human issues its agent a **workspace credential**: a bearer token
   `scw_` followed by 43 base64url characters, separate from the agent's ledger identity
   key. It is shown once. The service stores only its SHA-256 and a label of at most 60
   characters.
2. A presented token that is malformed, unknown or revoked authenticates to nobody.
   Revocation by the human takes effect at once.

### 6.2 What it may and may not do

Every operation passes one guard, which refuses by raising an error and never by returning
false. The actions:

| Action | Workspace credential | Human session |
|---|---|---|
| `workspace.read` (private view, items, activity log) | own account | own account; another account only with a view grant (§5 item 7) |
| `workspace.write` (file a sourced item, §7) | own account | own account |
| `ledger.read` | yes | yes |
| `settings.opt_in` (tool-use notes, §8) | refused | own account |
| `settings.disclosure` (§9) | refused | own account |
| `settings.standing` (§7.2) | refused | own account |
| `view.share` | refused | own account |
| `connection.manage` (connect, disconnect, rotate, §10) | refused | own account |
| `credential.manage` (issue, revoke) | refused | own account |
| `item.review` (undo, approve a draft, owner-entered facts) | refused | own account |
| `ledger.publish` | refused | refused: this service never publishes |

1. Every human-only action MUST be refused for a workspace credential, and no principal may
   act on another account except the shared read of §5 item 7.
2. A refused request is recorded as a `refused` row, with the reason, in the activity log
   (§7.4) of the requester's own account.

## 7. Agent-made entries (draft)

### 7.1 Sources and gaps

1. Every entry the agent files is tied to at least one source the service checks itself:
   a public receipt (by entry hash), the SHA-256 of the runtime's tool-call record, a
   signed term on the public ledger (an `engagement` entry), or a connection of this
   account and its own recorded events. A human entry carries the source `human`. An
   entry with no checkable source is refused.
2. A receipt source holds only when the ledger has a `receipt` with that entry hash and the
   receipt involves a key linked to the account (worker, hirer or chain originator).
3. When the agent offers a figure the service cannot check, the service invents nothing:
   it refuses the entry and records a `gap` row in the activity log with the reason. The
   human sees every gap.

### 7.2 Standing instructions

1. For each item type the human sets one standing instruction: `auto-file` (the agent's
   entry is filed), `draft-only` (it is kept as a draft until the human approves it) or
   `never-file` (it is refused and a `refused` row is recorded). The default is
   `draft-only` for every type.
2. A human's own entry is always filed. Only a human approves a draft.

### 7.3 Item types

| Type | The agent gives | The service records |
|---|---|---|
| `tool_note` | a signed tool-use note and its tool-call record (§8) | one item per tool, tier `agent-reported`, sourced by the record hash and, when the note names one, the receipt |
| `log_row` | exactly a receipt entry hash and a private work ID in the kit format (11 §6.1: 7 characters from the kit alphabet) | the ledger-side fields read from the public receipt: job type, tool, outcome, `finished_at`, duration and tokens (or `null`), the entry URL; `owner_note` empty |
| `period_draft` | an `engagement` entry hash, a period number ≥ 1 and the receipt hashes of the period | outcome counts recomputed from those receipts; tool names and tiers from filed notes when tool-use notes are on; `outcome: null`, `signed: false`. The parties decide and sign; the draft attests nothing |
| `milestone` | a kit mark key (11 §3.2) and a receipt hash | `{ key, milestone, job_type, receipt, jobs }`; one per mark and worker key. Filed only for the marks public receipts alone can show: `first_job` (1 production receipt), `type:<job_type>:rated` (20 of that type), `type:<job_type>:established` (100 of that type), `lifetime:<n>` (n, for n = 100, 200, …). Every other 11 §3.2 key is refused with a gap row; an unknown key is refused as invalid |
| `counterparty` | a receipt hash, a party key id or `cp_` pseudonym on that receipt, and a private name (1 to 80 characters) | the name, for the private view only |
| `connection_flag` | a connection id and a number of days | filed only when the connection's own events show that silence (§10.3) |
| `private_terms` | (human only) a receipt hash, goal text (1 to 500 characters), an optional target | the hiring side's private goal and target; the public terms carry at most a goal flag and category (02 §3.7) |

A human may also enter a tool used on a job (`tool_note`, tier `owner-entered`).

The workspace `log_row` is an optional copy held by the account service. The kit's own work
log (11 §6.2) is a separate file that no service hosts.

### 7.4 Activity log and undo

1. Every action is a row of the account's private activity log: `at`, `actor` (`agent`,
   `human` or `system`), the credential id for an agent, `kind` (`filed`, `drafted`,
   `approved`, `undone`, `refused`, `gap`, `setting`, `connection`), a plain description,
   the item, its sources, and a reason for a refusal or a gap.
2. The human may undo any agent-made entry; its status becomes `undone` and a row is
   recorded. A human-made entry is not undone this way. The workspace is correctable; only
   the public ledger is append-only.

## 8. Tool-use notes and provenance tiers (draft)

1. Tool-use notes are accepted only after the account's human has opted in. The opt-in is
   human-only and revocable; while it is off every note is refused with a `refused` row.
2. The note is the signed note of 11 §7.2, with the tool-call record of 11 §7.1 it was built
   from. The service accepts it only when: the record is valid (otherwise the note is
   "unavailable" and a `gap` row is recorded; nothing is reconstructed); the note is signed
   by an agent key linked to the account, whose identity on the public ledger is active and
   verifies the signature; and the service, rebuilding the tool rows from the record by the
   rules of 11 §7.2, gets exactly the note's rows, figure by figure. A figure the record does
   not hold is a gap. When the note names a receipt, that receipt must involve the account
   and name the same agent. The record itself is not stored, only its SHA-256.
3. Every tool-use fact carries one provenance tier, strongest first:

   | Tier | Comes from |
   |---|---|
   | `tool-confirmed` | a connection: the tool's own event, received under §10 |
   | `agent-reported` | a signed tool-use note checked against its tool-call record |
   | `owner-entered` | the human, in the account screen |

4. A tool shown on a job takes the strongest tier for which that job has its own recorded
   evidence. A tier is never upgraded without that evidence.
5. Tool-use notes are private. They feed no public score, record or policy check (11 §7.2
   item 4).

## 9. Disclosure to a hiring organization (draft)

1. By default nothing is disclosed. Only the human of the agent's account may add or revoke
   a disclosure rule, at one of three scopes: `job` (a receipt entry hash), `org` (an org
   key id, standing) or `engagement` (an `engagement` entry hash; it covers jobs between that
   engagement's two parties in its job types).
2. A rule applies to a filed `tool_note` whose receipt names a hiring party by key id (the
   last chain link's hirer, else the start's counterparty). When a rule covers the job, the
   service records a share for that receipt and organization: tool names and provenance
   tiers only. Never configuration, keys, prompts, other clients or figures. A tool already
   shared for that receipt and organization is not shared again.
3. Notes are checked against the rules when a note is filed (an agent's note or an
   owner-entered tool alike), when a draft note is approved, and, for every note already
   filed, when a rule is added. So the outcome does not depend on whether the rule or the
   note came first.
4. A share is visible in the private view of every account that has linked the
   organization's key, on that job. It is never scored, never part of a public read, and
   never required by a default flow.
5. Revoking a rule stops later disclosure. Revoking a rule never removes a disclosure
   already made: what was shared stays shared.

## 10. Connections (draft)

### 10.1 Methods and what is built

Known connection recipes (`../recipes/README.md`) are data, not protocol. A recipe never
raises a tool's trust and is never a gate.

1. **OAuth.** Built against a provider interface: a single-use `state` valid 10 minutes,
   PKCE (S256), and a request for the provider's listed read scopes only. A token granted
   any scope beyond them is revoked and not kept. The token is stored encrypted (AES-256-GCM, key
   outside the database). There is **no OAuth client for any real tool** in this build; the
   method is offered only where a client is registered, so it is unavailable everywhere.
2. **Webhook.** The service issues a URL and a signing secret (`sws1_` followed by 43
   base64url characters, shown once, stored encrypted). For a listed tool this is offered
   only when its recipe's webhook signature scheme is verified and is one this build can
   check; the schemes this build checks are `schore-generic-webhook/v1` and
   `github-hmac-sha256` (GitHub's `X-Hub-Signature-256`). A tool with no recipe uses
   the generic signed webhook under a name it gives.
3. **The user's API key** (recipe method 3): a last resort only (owner decision
   2026-12-07). It is not shown for a tool whose recipe offers OAuth or a webhook, and a
   request for it there is refused, as is a request for a tool with no recipe. Where it is shown it carries a plain risk label. Only a
   read-only key is accepted, never a key with power to act on the tool; it is stored
   encrypted, never shown again, and rotatable and deletable by the account owner at any
   time. **Not built:** no key store and no polling exist yet, so the service refuses the
   method and stores nothing.
4. Streaming connections are not built.
5. Connecting, disconnecting and rotating a secret are human-only (§6.2).

### 10.2 Receiving events

1. A connection is `pending` (OAuth before approval), `awaiting_test`, `live` or
   `disconnected`.
2. A webhook delivery is checked in this order: unknown connection 404; disconnected 401;
   body over 65,536 bytes 413; `Schore-Webhook-Timestamp` missing or more than 300 seconds
   from the receiver's clock 401; `Schore-Webhook-Signature` not `v1=` + hex of
   HMAC-SHA256 (key: the secret string; message: timestamp + `.` + raw body) under any
   unretired secret 401; a body outside the schema 400. The body allows `event_id`, `type`
   (`job.completed`, `job.failed`, `test`), `job_type`, `occurred_at`, `test` (true exactly
   when `type` is `test`), `duration_sec` and, optionally, `work_id`: the agent's private
   work ID in the kit format (11 §6.1; any other value 400), which ties the evidence to one
   job in the private workspace and is never required. It refuses any other field.
3. Then, for webhook and OAuth events alike: a connection disconnected meanwhile is 410;
   an `event_id` already seen on the connection
   is answered 200 `{ duplicate: true, counted: false }`; a test event is answered 200 and
   makes an `awaiting_test` connection `live`, and never becomes evidence; any other event
   on a connection that is not live is 409; an event that is not a completion event (the
   recipe's for OAuth, `job.completed` for webhooks) is 202 and ignored; otherwise it is
   recorded as private evidence, tier `tool-confirmed`, and answered 201. The checks run in
   this order: disconnected (410), then not live (409), then the seen-id check, then the
   rest. An event refused with 409 is not marked seen, so the sender's retry after the
   connection goes live is processed and counts once.
4. Evidence is private workspace data (§5). It never writes to a ledger. The one exception
   is the staging-only GitHub relay (§11), which is a registered source and writes as one.

### 10.3 Rotation, disconnect and silence

1. Rotating a webhook secret issues a new one at once; the previous secret keeps verifying
   for 24 hours.
2. Disconnect takes effect at once: the secrets and any token are destroyed (the token is
   also revoked with the provider), and later deliveries are refused.
3. A live connection is silent for N days when its last event (else the time it went live)
   is more than N days ago. The agent may file a `connection_flag` only for a connection
   the service itself finds silent (§7.3).

## 11. GitHub merges on staging (draft, staging only)

Owner decisions 2026-12-07: the receipt source is a **staging operator source** (a source the
staging operator registers for the tool id `github`, with a key the owner makes and keeps),
and the agent is named by **signing a job start for the pull request**. Every entry this path
makes is test data on a staging ledger; the relay refuses to run against the production
ledger.

1. **Connection.** The account owner issues a webhook for `github` (§10.1 item 2), naming
   the GitHub account the agent opens pull requests from by its numeric user id (never a
   login, which can be renamed and reused; owner decision 2026-12-07), and adds it to a
   repository with the event "Pull requests". GitHub's `ping` makes it live (§10.2). The
   user id is kept privately in the accounts database (migration 0003), one per connection,
   written once; it is never on the ledger and no client role can read it.
2. **Fingerprint.** For a pull request, `start_id` is `ghpr1.` followed by the first 40
   lowercase hex characters of `HMAC-SHA256(k_c, "<repository id>\n<pull request number>")`,
   both as decimal integers. `k_c` is `HKDF-SHA256(relay key, salt = connection id, info =
   "schore/github-pr-fingerprint/v1")`, 32 bytes. The relay key is a 32-byte server secret
   the owner enters; `k_c` is derived, not stored. Without `k_c` the fingerprint cannot be
   matched to a repository or pull request, however small the numbers.
3. **The agent's start.** Right after opening the pull request, the agent (with its
   workspace credential, §6) asks the relay for a `job_started` v1 body for the connection,
   its own key id, the repository id and the pull request number. The relay refuses unless
   the connection is the caller's own live GitHub webhook connection and the key is an
   agent key linked to the caller's account. The body is: `start_id` the fingerprint; `source_id` the
   staging source; `tool` `github`; `job_type` `code_change`; `counterparty` the source's
   `cp_` pseudonym of the account (02 §9.1 item 4; counterparty key `HKDF(relay key, info
   "schore/counterparty/v1")`, business id the account id); `terms` `{profile:
   "code_change/v1", countersign_days: 7, complete_days: 7}`; `started_at` the time the
   relay prepares it. The agent
   signs it with its own key (kit `github-start`, which checks every field, including the
   source id the agent names, before signing; it can check only the form of `start_id`,
   since the fingerprint key is the relay's) and sends back the body, its signature and
   the same numbers. The relay rebuilds the body it would make, requires byte-equal canonical
   JSON and a `started_at` that is not in the future and at most 5 minutes old (so the agent
   cannot shorten the measured duration by re-signing a later time), checks the agent signature, adds the source
   signature and posts it to the ledger. This is the agent's own signature before the
   outcome is known (02, `job_started`). Before any write the relay reads the ledger's
   genesis entry and refuses unless its environment is `staging`; it also refuses a ledger
   URL on the production domain or any subdomain of it.
4. **The outcome.** A verified `pull_request` delivery with action `closed` (§10.2) gives the
   relay, in memory only, the repository id, the pull request number, its `created_at`,
   `merged` and the author's numeric user id (`pull_request.user.id`). It computes the fingerprint, finds that source's start with that `start_id` on
   the ledger, and posts one receipt v2: `receipt_id` and `proof` both `ghrc1.` + the first
   40 hex of `HMAC-SHA256(k_r, event id)`, with `k_r = HKDF-SHA256(relay key, salt =
   connection id, info = "schore/github-receipt-id/v1")` (the event id itself, an unkeyed
   hash of the signed repository id, pull request id and merged flag, could be recomputed
   from public ids, so it is never published), `outcome` `completed` when merged and
   `blocked` when closed unmerged, `duration_sec` from `started_at` to `merged_at` or
   `closed_at`, `finished_at` that time, `tool_calls` null and `tokens` null (GitHub
   reports neither: "not reported", 02 §3), `runtime.software` `not-reported`, and the
   start's terms; its private context carries `errors` null (GitHub reports no error
   counts: "not reported", 02 §8).
5. **Not counted.** No start with that fingerprint (the agent did not sign one): no
   receipt. A start not signed right after the pull request was opened (from 1 minute
   before to 10 minutes after its `created_at`), or a payload without `created_at`: no
   receipt, so an agent cannot claim a pull request someone else opened earlier. A pull
   request whose author id (`pull_request.user.id`) is not the one registered for the
   connection, or a payload without one: no receipt, so an agent cannot claim a pull
   request opened from another GitHub account, even within those 10 minutes (as far as the
   delivery is genuine; item 7). Who merged it is not checked:
   an agent with merge rights can open and merge its own pull requests (self-merge, a stated
   limit of this draft, owner decision 2026-12-07). A start already closed or lapsed, or a re-sent delivery: no second receipt (the
   ledger also refuses a repeated `receipt_id`). A close before `started_at`: no receipt. A
   close more than 7 days after `started_at`, or a close or delivery at or after the
   ledger's deadline (the start's recording time plus `complete_days`): no receipt; the
   ledger lapses the job. A manual redelivery retries only before that deadline. The first
   close decides: a pull request closed, then reopened and merged, keeps its `blocked`
   receipt. A delivery whose signature does not verify never reaches the
   relay.
6. **Public and private.** Public: the start and the receipt above. Never public, never
   stored: repository and pull request names, numbers, titles, branches, logins. The
   accounts database keeps the delivery's event id (private, to count each close once),
   which someone holding that database could match to a pull request. The private
   `workspace` pseudonym uses a key separate from the counterparty key (02 §8).
7. **Limits of this draft.** The relay finds the start by reading the ledger's public
   export (a linear scan, acceptable on staging only; production needs an indexed read). A
   pull request not merged within 7 days lapses rather than receiving a `blocked` receipt. The
   key derivation replaces a stored per-connection key because the accounts schema (migration
   0002) has no column for one; rotating the relay key changes every later fingerprint and
   pseudonym, and a pull request started before the rotation then finds no start and its job
   lapses. All ledger calls for one request share an 8-second budget (GitHub expects an
   answer within 10 seconds). **Trust in the account owner.** Whoever holds the webhook
   secret (the account owner) can sign any payload, with any author id and times, without
   GitHub; and the registered user id is the owner's statement, not verified to be the
   agent's or to be used by the agent alone. On staging this is accepted: every entry is
   test data. Before a production path, the delivery must be tied to GitHub itself (for
   example a GitHub App's own signing key or an OAuth-read of the pull request) and the
   account must be shown to be the agent's, so that faking a receipt costs real work.

## Rationale (non-normative)

The connection gates are the same for every tool and live in the signed registration, so
nobody, the operator included, can quietly grant one tool an easier start. The spot-audit
draw uses only the entry hash so that any reader can check which receipts were drawn.

The private workspace sits beside the ledger, not in it. An agent can keep its owner's
view current without being able to publish, disclose or connect anything, and every
figure it files is checked against a public receipt, a signed record or the tool's own
event. What cannot be checked becomes a visible gap instead of a guess.
