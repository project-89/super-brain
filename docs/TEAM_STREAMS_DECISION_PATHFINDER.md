# Team streams and Decision Pathfinder

## Portfolio Launchpad slice

A reviewer can trace a proposed lesson to the check, edit, intervention or repository result that supports it. A person or agent can then report what happened to an exact memory revision returned by MCP. These operations use deterministic rules and the existing candidate and feedback commands.

| Evidence stream | What it supports | What the reviewer can inspect |
| --- | --- | --- |
| Retained, redacted transcript | A named check failed, an edit succeeded, and the same invocation later passed in the same project. A correction in a transcript turn with role `user` can also form a candidate. Its provenance records that role. | Import event, run, exact turns, error class or code, extractor version. The check summary describes the observed sequence. |
| Task and repository events | A canonical human correction, constraint or rejection, a failed pull request, or a completed revert. | Actor and authority, task, attempt, revision, canonical event IDs, external delivery identity when present. A failed pull request can have a machine reporter. |
| Repeated failures | A project saw a matching failure in distinct runs. | Cited events and run identities. Transcript witnesses require a verified SDK content family. Renamed imports and reinterpretations of that family supply one witness. The tracker holds up to 2,000 observations per running worker. Restart clears this window. |
| Memory recall and feedback | The caller received a revision and explicitly reported injection, use, a judgment, or a link to a canonical task outcome. | Recall ID, original read subject, memory ID, revision, rank, ranking/provider configuration, explicit signal and optional outcome event ID. |

The worker defaults to hybrid extraction. Use `--extraction-mode outcome-grounded` for the outcome rules alone, or `legacy` for the previous extraction rules. New proposals enter the review queue. Source events and proposal jobs retain their identities across delivery retries. The extractor version and mode participate in run-job identity so a completed legacy job can receive a new extraction pass.

An authorized run read for publication checks the import event, retained artifact and turn-chunk audience. The worker excludes creator-restricted and incompatible space sources before deriving content. Metadata-only artifacts are ineligible even if a matching file exists locally. Matching tool calls uses local argument digests. Derived check and blocker candidates carry compact signatures and evidence references. A reviewer opens source material through its own authorized read.

## Explicit feedback

Search, context and cited reasoning responses include a `recallId` and delivered `memoryIds`. For example, a reviewer who found the first result helpful submits the following arguments to `record_memory_feedback` using IDs from that response.

```json
{"recallId":"example-read","memoryIds":["example-memory"],"signal":"judged","judgment":"helpful"}
```

The server retains metadata for the last 64 nonempty reads on that MCP connection. It resolves the selected IDs to their original ranks and revisions, including revision zero. A client can supply a stable command stamp for exact retries. The feedback batch verifies the original organization, workspace and principal against current credentials and checks current access to the memory. A forgotten memory, an expired connection ledger or a selection outside the delivered packet requires a fresh authorized read. Existing tools also support submitting a saved exact-revision report with its original subject.

Task completion records a task result. A caller must separately select a memory and supply a canonical outcome event ID to record an outcome link. The summary counts the linked result separately from helpfulness and adoption. A requester’s latest explicit judgment on the current revision can break a relevance tie. The outcome link has no effect on score, confidence, currentness or supersession.

## Proposed team projection

Decision Pathfinder would group authorized attempts for the same project, task version and decision-tree version. Each stream entry would carry its organization, workspace, optional space, source event, attempt, revision and evidence authority. The projection should recheck membership before resolving a citation and omit restricted records before calculating counts. Sharing a stream would publish reviewed claims and scoped references. Raw transcripts, queries, tool output and credentials stay outside the stream payload.

A team would opt in a repository, CI pipeline or decision channel individually. An adapter would turn a review verdict, check result or explicitly shared decision into a typed event keyed by tenant, provider and delivery ID. Edits and reversals would reference the prior event. Revoking the source or forgetting a claim would invalidate affected stream rows and route counts on rebuild.

For each complete mapped route, reuse the trajectory analysis in `packages/fold-trace/src/analysis.ts` to show sample size, classified successes and failures, and unknowns. At the first divergent edge, show both observed choices with the supporting revision and outcome references. Ambiguous steps break the comparison. A route with no classified outcomes yields an indeterminate result. Display explicit memory judgments alongside these task statistics so the reader can inspect their separate evidence.

A synthetic acceptance case has two attempts in one project. The second attempt passes after an edit and receives a memory offer. Its route gains one success. The memory has zero helpful judgments until the caller explicitly reports one. A third attempt in a private space must contribute neither an edge count nor a citation to the broader team's view. Team aggregation and the Pathfinder view are design work beyond this implementation.
