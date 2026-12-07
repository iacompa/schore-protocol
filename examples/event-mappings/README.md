# Event mappings for tool makers: CI runs, merges and deployments

SAMPLE DATA. Every file here is an illustration for people who build receipt sources.
No value describes a real agent, tool, repository, person or job.

Each JSON file takes one platform webhook event and shows:

- `event_selectors`: the fields that only tell a source which event it received (GitHub
  `action`, GitLab `object_kind`); they choose the mapping and are not copied into a
  receipt;
- `fields_used`: the event fields a source reads, and the receipt field each becomes.
  This is a whitelist: **every event field not listed in `fields_used` is dropped**,
  including fields this file does not mention and fields a platform adds later;
- `fields_from_the_source`: receipt fields the event does not carry, which the source
  must take from its own records;
- `fields_dropped`: event fields that are dropped for a reason worth stating, and the
  class of spec 02 §7.1 that rules them out. The list names the dangerous fields; it
  does not limit the whitelist above. A path with `[]` means every element of an array
  (`builds[].user`); a path that names an object drops all of it
  (`object_attributes.variables`, whose CI variables can hold credentials);
- `samples`: a SAMPLE event and the receipt body a source would sign for it. A sample
  event shows only the fields this file names; every dropped value is the string
  `SAMPLE-DROPPED`.

`tests/event-mappings.test.mjs` holds the whitelist: every field of a sample event must
be a selector, used or dropped, and a receipt value that matches the value of any event
field outside `fields_used` fails the test.

| File | Platform event |
|---|---|
| `github-workflow-run.json` | GitHub `workflow_run`, action `completed`: `conclusion` success or failure |
| `github-pull-request-merged.json` | GitHub `pull_request`, action `closed`: `merged` true or false |
| `github-deployment-status.json` | GitHub `deployment_status`: `state` success or failure |
| `gitlab-pipeline.json` | GitLab pipeline event: `object_attributes.status` success or failed |
| `gitlab-merge-request-merged.json` | GitLab merge request event: `action` merge, `state` merged |
| `gitlab-deployment.json` | GitLab deployment event: `status` success or failed |

Field names were checked on 2026-12-07 against the platforms' published webhook and REST
documentation. Platforms change their payloads; check the current documentation before
building on them.

## Merges have a job type; CI runs and deployments do not

Merges of a pull request or merge request use the job type `code_change` and its draft
completion profile `code_change/v1` (spec 02 §3.4, owner decision 2026-12-07): merged
within 7 days is `completed`; closed without merging, or not merged within the wait, is
`blocked`. The two merge files use it.

No job type covers a CI run or a deployment. `other` is the closest type, and it has no
profile, so a ledger refuses every receipt for it (spec 02 §3.4 items 2 and 4). The
workflow-run, pipeline and deployment samples therefore use `job_type: "other"` and the
profile name `other/v1` only so that the schema check can run. **`other/v1` is not a
published profile; a ledger refuses these receipts.** `tests/event-mappings.test.mjs`
checks both: every sample body validates against `schemas/body/receipt.schema.json`,
the merge samples name `code_change/v1`, and the others name no published profile.

Receipts for CI runs and deployments need a spec proposal (spec 10 §2): a job type, or
a decision to use an existing one, and a completion profile. The outcome mappings in
those files (success to `completed`, failure to `blocked`) are candidates for such a
proposal, not rules. Values they leave undecided include GitHub's `cancelled`,
`timed_out`, `neutral`, `skipped`, `stale` and `action_required` conclusions, and
GitLab's `canceled`, `skipped`, `manual` and `blocked` statuses.

## Other gaps a proposal would have to close

- **Who the agent is.** No event names the agent's key id. The `actor`, `sender` and
  `user` fields name a platform account, often a person, and are dropped. A source
  takes the key id from the agent's signed presentation before the job (spec 07 §4).
- **Tool calls and duration.** The events carry no count of the agent's tool calls,
  and only pipelines (`duration`) and workflow runs (`run_started_at` to `updated_at`)
  carry a run time. For merges and deployments the samples take both numbers from the
  source's own session record; a time from opening to merging would include time spent
  waiting for people.
- **Ids.** `receipt_id` and `proof` are the source's own opaque references. Platform
  run ids, pull request numbers and URLs are dropped: with a repository name they
  locate a possibly private repository.
