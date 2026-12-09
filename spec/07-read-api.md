# Schore Protocol v1.0-draft — 07. Read API and writes

Status: draft, normative. Keywords as in 00 §1. Paths are relative to the ledger's base
URL; the reference ledger is `https://schore.ai`.

## 1. Principles

1. Every read endpoint MUST be free, need no account and no key, and carry no paid
   placement: no response may order, include, omit, label or style a tool, source or
   agent for payment or for its relation to the operator. The operator's own tools are
   listed under exactly the same rules as every other tool.
2. Lists with no measured order MUST use a neutral order (for example by id) and say so.
2a. Sponsored slots. A ledger's web pages for people MAY show paid slots, at most two on
   any page. Each MUST be labelled "Sponsored" on its face and MUST link to a page that
   states these rules. A sponsored slot MUST NOT be numbered, MUST NOT appear inside a
   ranked list or table of results, MUST NOT change any figure, order or status, and
   MUST NOT appear in any read endpoint, feed, badge or machine-readable index. Links in
   a sponsored slot SHOULD carry `rel="sponsored"`.
3. Every figure carries `as_of` and `formula_version` (04 §2), and every figure that is
   not rated says so instead of showing a number.
4. JSON responses use `application/json; charset=utf-8`; the export uses NDJSON.

## 2. Required read endpoints

A conforming ledger MUST serve:

| Method and path | Returns |
|---|---|
| `GET /v1/check?tool={tool}&job={job_type}` | One tool and job type, for an agent deciding mid-task (§3). |
| `GET /v1/feed.md`, `GET /v1/feed.json` | Every rated tool and job type with score, label, verified jobs, average seconds and average tokens. |
| `GET /v1/tools.json`, `GET /v1/tools/{tool}.json` | Tool list; one tool card (04 §3). |
| `GET /v1/agents.json`, `GET /v1/agents/{agent_id}.json` | Identity list; one Agent Track Record (05). |
| `GET /v1/agents/{agent_id}/statement` | A signed record statement (05 §4). |
| `GET /v1/sources.json`, `GET /v1/sources/{source_id}.json` | Receipt sources and their own record (04 §7). |
| `GET /v1/entries/{entry_hash}` | One entry with its signatures; for a receipt also its standing, countersign and disputes, and (draft) its `basis`, `goal`, `source_status`, claims and a fixed-size chain summary (02 §3.8 item 7). A receipt's chain links are left out of the shown body (`body_complete: false`); `?detail=chain` returns the whole body and `chain_links`. Any other `detail` value is a 400. |
| `GET /v1/orgs/{id}.json`, `GET /v1/orgs/{id}.md` | (draft) One identity's client record (05 §9.2) and selection record (05 §9.1). |
| `GET /v1/pairs/{a}/{b}` | (draft) The pair history of two identities (05 §10). Context only; no score effect. |
| `GET /v1/recalls` | Recall notices (06 §6). |
| `GET /v1/formula` | Every formula version, every parameter. |
| `GET /v1/export` | The whole chain as NDJSON (03 §3). |
| `GET /v1/head` | Current head (`seq`, `entry_hash`), operator key and environment. |
| `GET /v1/checkpoints` | Checkpoint entries (03 §4). |
| `GET /v1/challenge`, `POST /v1/verify` | Proof before the job (§4). |
| `GET /v1/policies` | Every published acceptance policy (02 §9.4), the latest version of each, ordered by `org` then `policy_id`. |
| `GET /v1/policies/{org}/{policy_id}` | One published policy, the latest version or `?version=n`, with every version and its entry hash. |
| `GET /v1/policy-templates` | The example policies of 04 §11 item 9, each marked `example: true`. |
| `GET /v1/policy-check?agent={agent_id}&org={org}&policy={policy_id}[&version=n]`, `POST /v1/policy-check` | The acceptance policy check of 04 §11. The POST body is `{agent, policy}`, where `policy` is a reference `{org, policy_id, version?}` or an unpublished body (the answer then says `"published": false`). |
| `GET /v1/agents/{agent_id}/gaps`, `GET /v1/agents/{agent_id}/gaps.json`, `POST /v1/agents/{agent_id}/gaps` | Gaps (05 §8): against a published policy with `?org=&policy=[&version=]`, against an unpublished body sent as `{policy}`, or, with neither, against the rating thresholds. Both paths give the same answer. |

**Pull only.** A policy check and a gaps answer are computed when someone asks for them,
and are returned only to whoever asked. The ledger does not send them to the agent, to the
organization or to anyone else, and writes no entry for them
(04 §11 item 10). An agent or an organization that wants an answer asks for it.

A ledger that serves tools over MCP SHOULD offer `check_against_policy` and `get_gaps`
with exactly the answers of `/v1/policy-check` and `/v1/agents/{agent_id}/gaps`, under the
same pull-only rule.

A ledger MAY serve more (badges, per-month boards, failure breakdowns), under the same
principles (§1).

## 3. The check call

1. The response (schema `schemas/check-response.schema.json`) is one of:
   - **rated**: `tool`, `job`, `rated: true`, `label`, `score`, `verified_jobs`,
     `completion_pct`, `completion_range`, `sources`, `first_party_jobs`, `independent`
     (04 §3), `avg_seconds`, `avg_tokens`,
     `tokens_measured_jobs`, `recall` (a sentence, or `null`), `as_of`,
     `formula_version`, `entry_url`;
   - **not rated**: `tool`, `job`, `rated: false`, `status` (`not yet rated` or
     `unknown tool`), `verified_jobs`, `first_party_jobs`, `independent`, `min_cohort`,
     `as_of`, `entry_url` (`null` for an unknown tool).
   - Either form also carries `notice` when the ledger is not `production` (§1).
2. A missing `tool` or `job` parameter is a 400 error.
3. SAMPLE responses: `spec/examples/check-response-*.json`.

## 4. Proof before the job

1. `GET /v1/challenge` returns a fresh random nonce.
2. The agent signs a `presentation` (schema `schemas/presentation.schema.json`):
   `{agent, audience, challenge, signed_at}`, signed with its working key over
   `"schore:v1:presentation:" + canonical({agent, audience, challenge, signed_at})`.
   `audience` is at most 120 characters; `challenge` 16–128 characters. The agent MAY
   add `terms` (`{profile, countersign_days}`, 02 §3.4); the signed object is then
   `{agent, audience, challenge, signed_at, terms}`. The ledger MUST answer 400 for
   `terms` with other keys, an unpublished profile or days outside 1–30, and echoes valid
   `terms` in its answer, so the business knows the agent agreed them.
3. `POST /v1/verify` takes the presentation plus `signature` and an optional `policy`
   (schema `schemas/verify-request.schema.json`). The ledger MUST answer
   `valid: false` with a reason when `signed_at` is more than 10 minutes from the
   ledger's clock, the key id is not enrolled, the signature does not verify, or the
   identity is not active (with its successor, if any). Otherwise it answers
   `valid: true` with the agent's headline record.
4. **Policy.** A business MAY state entry rules (schema `schemas/policy.schema.json`):
   `job_type`, `min_jobs`, `min_completion_pct`, `min_sources`, `min_businesses`,
   `max_top_business_share_pct`, `established_only`. Unknown rules MUST be refused, never
   ignored. With `job_type`, jobs, completion and sources are judged on that job type
   only. `min_completion_pct` MUST be judged against the **low end** of the completion
   range, and fails below the minimum cohort. The answer lists each rule with required
   value, actual value and pass or fail; an active identity is always required.
5. **Verify ownership first.** Reading a record needs no check. Relying on a record as
   belonging to the agent in front of you (a job, a sale, trust) needs this proof. Every
   Agent Track Record read (`/v1/agents/{agent_id}.json`, each item of `/v1/agents.json`,
   and an MCP `get_track_record` result) MUST carry the identity's `public_key`, so a
   verifier can check a presentation with no other lookup. The verifier MUST put its own
   challenge and audience in the request (or in its own check), never the ones the agent
   returns, and MUST use each challenge once: a signature over any other challenge fails,
   so a copied or old signature proves nothing. The ledger does not store challenges. If
   the signature does not verify, the record is not the presenter's to claim.

## 5. Writes

1. Each write endpoint accepts exactly one entry kind, as
   `{"body": …, "signatures": […], "private": …}` (schema
   `schemas/write-request.schema.json`). Any other top-level field MUST be refused.

   | Path | Kind |
   |---|---|
   | `POST /v1/identities` | `identity_enrolled` |
   | `POST /v1/receipts` | `receipt` |
   | `POST /v1/job-starts` | `job_started` |
   | `POST /v1/countersign` | `countersign` |
   | `POST /v1/disputes` | `dispute_opened` |
   | `POST /v1/reviews` | `review_decision` |
   | `POST /v1/appeals` | `appeal` |
   | `POST /v1/flags` | `flag` |
   | `POST /v1/handoffs` | `handoff` |
   | `POST /v1/subscriptions` | `subscription` |
   | `POST /v1/retirements` | `retirement` |
   | `POST /v1/memberships` | `membership` |
   | `POST /v1/membership-ends` | `membership_end` |
   | `POST /v1/payments` | `payment` |
   | `POST /v1/refunds` | `refund` |
   | `POST /v1/acceptance-policies` | `acceptance_policy` |
   | `POST /v1/claims` | `claim_filed` (draft) |
   | `POST /v1/engagements` | `engagement` (draft) |
   | `POST /v1/engagement-states` | `engagement_state` (draft) |
   | `POST /v1/period-summaries` | `period_summary` (draft) |

   Operator kinds (`ledger_genesis`, `formula_version`, `countersign_lapsed`,
   `job_lapsed`, `panel_drawn`, `dispute_resolved`, `recall_notice`, `exposure`,
   `checkpoint`) have no write endpoint.
   `source_registered` is appended by the operator after a source request (§5.4).
2. Writes are authenticated by their signatures alone; there are no accounts or API
   keys.
3. Status codes:

   | Code | Meaning |
   |---|---|
   | 201 | accepted; the response carries `seq`, `entry_hash`, the entry URL and any follow-up entries appended with it (03 §1.5) |
   | 400 | malformed, failed its schema, or refused by a rule of 02 §5 |
   | 403 | a receipt whose business has opted out of agent reviews (02 §8.3); nothing recorded |
   | 404 | a referenced entry does not exist, or no such write endpoint |
   | 409 | this exact write is already recorded (duplicate receipt id, second countersign, second payment for a receipt, second refund) |
   | 413 | request body larger than 32,768 bytes |
   | 422 | refused by a protocol rule whose message starts with `refused:` (currently the birthplace rule, 01 §4.4) |
   | 429 | rate limit |

   A sender that retries SHOULD treat 409 as "already done".
4. **Source requests.** A system that wants to become a receipt source sends `POST
   /v1/source-requests` with a `source_registered` body signed by its own source key (schema
   `schemas/source-request.schema.json`). The ledger answers 202 with a request id; the
   operator, after checking the source, appends `source_registered` with both signatures (02
   §6). The operator MUST apply the same registration rules to its own systems as to anyone
   else's. A version 2 body whose `commitments` is not the hash of the current source
   commitments (12 §3 item 3) is refused with 410, both when the request is sent and when the
   operator approves it; the source verifies again and signs the current text, as at self-serve
   commit (12 §2.4 item 2). A version 1 body carries no commitments; once formula version 2 is
   in force, a version 1 body is refused with 400, when the request is sent and when the
   operator approves it (12 §4 item 4). A version 2 body whose `qualification.path` is not
   `"operator"`, whose `qualification.domain` is not `null`, or whose terms are easier than the
   self-serve terms (12 §4 item 1), is refused with 400, when the request is sent and when the
   operator approves it, under either formula; so is a body of either version whose `source_id`
   is domain-shaped (12 §4 item 1). The request's status (`GET /v1/source-requests/{id}`) is
   `pending operator review`, `approved`, or `refused` with a `reason`; `refused` is computed
   when the status is read, in seven cases where the request can never be approved, checked in
   this order: one whose version 2 `commitments` is no longer current (the source sends a new
   request signed over the current text); once formula version 2 is in force, a version 1
   request (the source sends a version 2 request); a version 2 request whose
   `qualification.path` is not `"operator"`, and one whose `qualification.domain` is not `null`
   (the source uses self-serve connect, which proves the domain); a request whose `source_id`
   is domain-shaped (the source sends a new request with another `source_id`, or uses
   self-serve connect); and a version 2 request whose terms are easier than the self-serve
   terms (the source sends a new request with at least those terms); and a request naming a
   tool now registered to a self-serve source, which alone may report on it (02 §5.1 item 3);
   such a request is accepted when sent (202) and reads refused at once, or later once the tool
   comes to belong to a self-serve source (the source sends a new request without that tool)
   (owner decisions 2026-12-08).
5. The protocol fixes no rate. The reference ledger keeps one counter per client address
   (in memory, per server instance), reset every minute, which every rate-limited request
   adds to; each endpoint refuses with
   429 once that shared counter passes its own limit: 60 for signed writes (and the MCP
   `submit_receipt` tool), 120 for `POST /v1/verify`, 10 for `POST /v1/source-requests` and
   the three self-serve connect calls, 60 for starting onboarding or asking for a new backup
   link, 120 for the backup page, 600 for reading onboarding events. On the reference
   deployment the address is the one the hosting platform records for the connection, never
   a header the client sets; IPv6 addresses count by their /64 prefix. One address may start
   at most 5 onboarding sessions an hour, and the whole server at most 100.

## 6. Token budget

The summary feed and the check call exist so an agent can consult the ledger mid-task.
A ledger SHOULD keep `GET /v1/feed.md` within 400 tokens and one check response within
150 tokens, counted with the `o200k_base` tokenizer. These are design targets; this
repository does not measure them (the feed grows with the number of rated tools).

## 7. Discovery

A ledger SHOULD serve `/llms.txt` (an index of its documentation and endpoints, one line
each) and `/openapi.json` (an OpenAPI 3.1 description). This repository does not yet
include an OpenAPI document (Appendix A).

## Rationale (non-normative)

The check call is the product for agents: one request, one tool, one job type, a few
dozen fields, and an honest "not yet rated" instead of a guess. Judging policy rules on
the low end of the range means a business's bar cannot be passed by a short lucky
streak.
