# Bounded local collection

The Codex compressed-session reader previously allowed a 512 MiB decoded buffer
per archive. Discovery decoded archives before matching the repository. Its cache
key included the branch's commit hashes, which invalidated discovery metadata as
the branch changed.

This branch bounds Codex reads at 8 MiB of physical or decoded input per session.
Larger sessions are omitted with `COLLECTION_INPUT_LIMIT` or
`COLLECTION_DECODE_LIMIT`. It does not read a prefix and call that a complete
session. Corrupt frames retain `COLLECTION_DECODE_FAILED`.

Discovery shares a 32 MiB byte budget, a 1,000 entry/inspection budget and a
15-second cooperative deadline. Directory entries and file inspections both
consume that entry budget. Codex discovery inspects each yielded candidate before
continuing enumeration, so a directory limit preserves already inspected sessions.
Unexpected directory and session I/O failures retain their native code and stage
and mark evidence incomplete. Parsing retains at most 32 sessions and 32 MiB of
input reservations. These are engineering defaults, not a claim that all agent
formats have the same memory cost.

`prepare`, `digest` and `scan` run in a supervised CLI child. The parent stops the
process group at 55 seconds, then sends a hard kill after 250 milliseconds if
needed. Cancellation, timeout, output overflow and spawn failure have separate
`COLLECTION_*` codes at `collection.supervise`. The JSON error retains the native
exit and signal. Normal child errors retain their original output and exit.
On Linux, the parent samples the child process tree every 50 milliseconds and
cancels at 384 MiB of summed resident memory. Sampling can overshoot, and shared
pages can be counted more than once. This is not an operating-system hard cap.
Tests run under an additional aggregate cgroup cap. Other platforms retain the
byte and time limits but do not have this Linux memory sampler.

These CLI limits include preparation after collection. In-process library calls
and MCP calls retain cooperative discovery limits, but do not get the CLI parent
supervisor. Cross-platform cancellation and every host adapter remain separate
qualification boundaries.

## Route a known session

```sh
tracetoon prepare --session-file /path/to/rollout-session.jsonl.zst --json
```

`--session-file` accepts one or more Codex JSONL or Zstandard paths. It bypasses
all store enumeration and unrelated title indexes. It preserves the real host
roots and does not change `HOME` or `CODEX_HOME`. Registered paths resolve their
current plain or compressed representation. An existing registered live rollout
is inspected before historical directory traversal during ordinary discovery.

A refreshed run retains its explicit file selection unless the caller supplies
new paths. Its private `collection.json` records scope, selected paths, limits,
usage and omissions. Scoped collection reports `complete: false` and
`COLLECTION_SCOPED`, so it cannot be mistaken for a complete store scan. Digest
notes also retain omissions. Missing evidence remains unknown.

The discovery cache stores hashed seven-character commit identifiers alongside
file identities and root-match booleans. A changed commit list can therefore use
the same metadata without decoding an unchanged archive again. Other arbitrary
search strings retain separate cache keys. Raw transcript tails stay in memory
and are never written to the metadata cache.

## Validation boundary

Use synthetic archives and repositories for the focused tests:

```sh
bun test tests/collector-bounds.test.ts tests/codex-zstd.test.ts tests/collector-prepare.test.ts
```

The malformed-frame test uses a fixed seed and 32 small inputs. Focused tests
cover decompression expansion, oversized plain files, corrupt frames, cache
reuse with changed commit hashes, entry/byte limits, exact routing, timeout,
cancellation, output overflow, descendant cleanup and offline preparation.
There is no interactive UI, so browser exploration does not apply. These tests
do not qualify a multi-gigabyte historical corpus or claim that collection of
such a corpus completed.

A collector failure must preserve existing runs and ordinary PR validation.
Use the final diff and existing check receipts for an authorized fallback draft.
Label collection incomplete. Image consent, privacy and review requirements
still apply. Do not recursively require a full archive collection to review this
collector repair.
