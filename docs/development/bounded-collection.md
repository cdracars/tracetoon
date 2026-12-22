# Bounded local collection

The Codex compressed-session reader previously allowed a 512 MiB decoded buffer
per archive. Discovery decoded archives before matching the repository. Its cache
key included the branch's commit hashes, which invalidated discovery metadata as
the branch changed.

Plain Codex JSONL is read in 64 KiB chunks. Files through 32 MiB are read to
their observed size; larger files contribute a 16 MiB beginning and a 16 MiB end.
The intervening gap is reported as `COLLECTION_WINDOWED`; calls and results
cannot be paired across that gap. Mutable working directory, branch and model
context is invalidated there. Relative edits remain unlocated until a later
observed context restores the directory. Appends do not extend the current snapshot.
A JSONL record above 1 MiB is individually omitted with `COLLECTION_RECORD_LIMIT`,
and subsequent records remain eligible. Every omitted record also invalidates
mutable context and unmatched calls, because the missing record might have
changed them. UTF-8 is decoded after assembling each
bounded record. Changed or shortened files retain a separate snapshot warning.

Normalized evidence retains at most 8 MiB and 4,096 records per Codex session,
keeping recent records and the first small record. Eviction is reported as
`COLLECTION_RECORD_RETENTION`. Deduplication state is bounded; after eviction it
may admit repeated evidence. Unmatched and running tool-call state is separately
bounded, with identified omissions when those limits are reached.

Compressed sessions still have an 8 MiB physical and decoded buffer limit.
`COLLECTION_INPUT_LIMIT` and `COLLECTION_DECODE_LIMIT` identify that unresolved
compressed-session boundary. Corrupt frames retain `COLLECTION_DECODE_FAILED`.
Large plain-session support must not be presented as qualification of arbitrary
compressed archives.

Ordinary discovery searches a 4 MiB beginning and a 4 MiB end for plain files
above 8 MiB, reports `COLLECTION_DISCOVERY_WINDOWED`, and caches that scope with
the match metadata. A cache hit repeats the scope warning. Registered current
sessions bypass content discovery, so the shared discovery byte budget cannot
reject them before parsing. Unregistered files whose only repository evidence
lies in an unread middle window may still be missed, with incomplete discovery
reported.

Discovery shares a 32 MiB byte budget, a 1,000 entry/inspection budget and a
15-second cooperative deadline. Directory entries and file inspections both
consume that entry budget. Codex discovery inspects each yielded candidate before
continuing enumeration, so a directory limit preserves already inspected sessions.
Unexpected directory and session I/O failures retain their native code and stage
and mark evidence incomplete. Parsing retains at most 32 sessions and 32 MiB of
input reservations. A large plain session reserves 8 MiB for retained evidence;
its streaming read budget is separately recorded as `perSessionReadBytes`. These are engineering defaults, not a claim that all agent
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
all store enumeration, discovery-content scanning, metadata caches and unrelated
title indexes. Only a bounded metadata prefix is read before parsing. It preserves the real host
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
bun test tests/collector-stream.test.ts tests/collector-bounds.test.ts tests/codex-zstd.test.ts tests/collector-prepare.test.ts
```

The malformed-frame test uses a fixed seed and 32 small inputs. Focused tests
cover large plain-session evidence through offline digest creation, bounded
head/tail windows, record retention, chunk boundaries, decompression expansion,
corrupt frames, cache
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
