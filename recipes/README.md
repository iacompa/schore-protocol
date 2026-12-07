# Known connection recipes

A **known connection recipe** is one small data file that says how Schore can accept
evidence of completed jobs from one tool: which job types the tool can evidence, how to
connect, which events or endpoints prove a job finished, and how the tool signs what it
sends. Every fact in it cites the tool's own official documentation and the date it was
checked.

**A recipe is not a partnership and not support.** It means only that Schore has written
down, from public documentation, the minimum needed to accept that tool's evidence. The
vendor has not endorsed it, and Schore does not support the tool.

**A recipe never raises a tool's trust.** Receipts that arrive through any connection,
with or without a recipe, still pass source qualification and the probation period
unchanged. A tool with no recipe can still connect through the generic signed webhook
(below) or through an agent report that the tool later confirms. The catalog lowers
friction; it is never a gate.

## What is here

| Path | Content |
|---|---|
| `tools/<catalog id>.json` | One recipe per tool, format `schore-recipe/v1` |
| `schema/recipe.schema.json` | JSON Schema of a recipe |
| `generic-signed-webhook.json` | Schore's own signed-webhook scheme, with a SAMPLE vector |
| `catalog-ids.json` | Copy of the Schore tool catalog ids; a recipe must use one of them |

Tools, from the repository root (Node 22, no dependencies):

```
node tools/recipes/validate.mjs          # every recipe: schema + the rules below; exit 1 on any invalid
node tools/recipes/lookup.mjs calendly   # one tool's recipe, compact (a few hundred tokens)
node tools/recipes/report.mjs            # researched, verified, unverified, stale, no recipe
```

## Connection methods, in preference order

1. **`oauth`**: the user approves on the tool's own site; Schore keeps only a narrow,
   revocable, read- or event-scoped token.
2. **`webhook`**: Schore issues the URL and signing secret and the user pastes them into the
   tool (or the tool signs with its own documented scheme). Schore never holds a credential
   that can act on the tool.
3. **`api_key`**: a user key with polling, a last resort only when neither OAuth nor
   webhooks exist (not shown otherwise). Read-only keys only, never a full-power key; stored
   encrypted, never logged, rotatable and deletable by the owner at any time. The added risk
   is labelled in the interface (spec 12 §10.1 item 3; not built yet).
4. **`stream`** (WebSocket or similar): only when the official docs show no webhook and no
   pollable endpoint.

`preferred_method` names the method Schore should use and `preference_note` says why in one
or two sentences. Where the docs offer OAuth or a webhook, a recipe prefers them over a
stored key.

## Fields and statuses

Every researched field is `{ "value": …, "status": "verified" | "unverified" }`.

- **verified**: the official docs cited in the recipe state this value.
- **unverified**: the docs read did not settle it. The value is then `null` unless a partial
  value is useful and is clearly not a guess. **Never guess** an endpoint, event name, auth
  flow or signature scheme.

Method fields:

- `auth`: how the connection is authorised, as the docs describe it.
- `completion_events`: exact event names that prove a job finished. `[]` only for a pull
  method whose evidence is given in `endpoints`.
- `endpoints`: `"<METHOD> <path>"`, where the path is `/…`, a full `https://…` URL, or starts
  with a `{placeholder}` (e.g. `POST {webhook URL}` for the tool's delivery to Schore); no
  spaces outside the braces; an optional short note may follow in parentheses. When the
  events are registered in the tool's own screens (or an app's settings) with no API call,
  use `[]`; a method needs events or endpoints, not neither.
- `signature`: the verification scheme exactly as the docs state it. A pull method (Schore
  calls the tool over HTTPS) may say `"n/a (…)"`; a webhook may not.
- `docs`: the official pages that settle this method.

A recipe's `status` is **verified only if every field of every method, and `job_types`, is
verified**; otherwise it is `unverified`. **Stale** is computed: a recipe is stale when
today is later than `checked_at + recheck_days` (default 180). A stale recipe is shown as
stale, not silently trusted, until someone re-checks it against the docs and updates
`checked_at`.

## Official sources only

Every URL in `sources` and in each method's `docs` must be https and on the vendor's own
domain: the registrable domain of the tool's catalog homepage or catalog docs URL, plus any
hosts the recipe lists in the optional `official_domains` (for vendors whose docs live
elsewhere; a shared host such as a code host counts only with the vendor's own path, e.g.
`github.com/<vendor>`). Blogs, aggregators, third-party SDK pages and memory are not sources.
`report.mjs` lists every added domain for review.

## Propose a recipe or a correction

Open an issue or a pull request that adds or edits `recipes/tools/<catalog id>.json`.

1. Read the tool's official API documentation and cite every page you used.
2. Mark anything the docs do not settle as unverified.
3. Set `checked_at` to the day you read the docs.
4. Run `node tools/recipes/validate.mjs` and `npm test`; both must pass.

A correction cites the doc page that shows the recipe is wrong. A tool that is not in the
catalog needs a catalog entry first.

## The generic signed webhook

`generic-signed-webhook.json` defines Schore's own scheme for tools with no recipe and for
custom or internal tools: HMAC-SHA256 over `timestamp + "." + raw body` with the secret
Schore issues, a 300-second replay window, the event id inside the signed body as the
idempotency key, test events that never become receipts, and secret rotation with a 24-hour
overlap. The body may carry the agent's private work ID (kit format, spec 11 §6.1); it ties
the evidence to one job in the sender's private workspace, never reaches the ledger and is
never required. `tools/recipes/generic-webhook.mjs` is a reference signer and verifier; the
test suite checks it against the SAMPLE vector.
