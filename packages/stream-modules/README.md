# Stream modules

Small modules that read records from a stream, do one job, and emit new records. They never call each other: `hypothesize` reads `signal` records and emits `hypothesis` records; `rank` reads those and emits `ranking` records.

```bash
pnpm --filter @_89/stream-modules build
node packages/stream-modules/dist/main.js \
  --signals .data/stream-modules/x-likes.json \
  --profile .data/stream-modules/profile.md \
  --out .data/stream-modules/run1
```

`--signals` is an export of the Notion X Likes database (`{ "results": [...] }`), `--profile` is a short description of who the ideas are for, and `--out` receives `ledger.jsonl` and a review sheet to grade. Nothing is written to Notion or Super Brain. Model calls go through the signed-in `claude` CLI with every tool disabled, because the input is text written by strangers.

## What the runner guarantees

- **Replay.** A module's revision is its version, prompt text, model and profile together. Records are consumed once per revision, so changing any of these replays the stream and changing nothing costs nothing.
- **Fair comparison.** A revision never sees another revision's output, so two prompts can be compared on the same input.
- **Provenance.** Every record names its sources and run; every run names its prompt, model and inputs.
- **No silent loss.** A run and its records are one ledger line. A failed run consumes nothing and counts against `runsPerDay` (UTC days). Output the module refused is kept in `rejected`.

Run one process per ledger at a time; there is no lock.

## Changing a prompt

Prompts are `prompts/<id>@<version>.md`. Add a new version and point the module at it; leave versions that produced graded output alone.

## Adding a module

Implement `StreamModule`: what it consumes and emits, a prompt, a Zod output schema, a window and a daily budget. `buildInput` shapes what the model sees, and `toDrafts` checks what comes back. Keep decisions that are policy, such as `priorityOf` in `rank`, in code and not in the prompt.
