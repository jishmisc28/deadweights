# What was tested

Linux results are from a Linux sandbox (2 CPUs, kernel 6.18, Node 22) on 25 December 2026, using generated files. Mac results are from a Mac (macOS 26.5.1, Apple Silicon, APFS) on 25 December 2026, using generated folders inside a disposable disk image or temporary folders, never the owner's real files.

## Results

| Check | ext4 (hard links) | btrfs (clones) |
|---|---|---|
| Test suite | 44 passed, 2 need clones | 45 passed, 1 needs hard links |
| Random apply and undo rounds | 1,500 | 1,000, as a normal user |
| Duplicate claims checked byte for byte | 3,337, none false | 2,327, none false |
| Files changed or lost after undo | 0 of 9,040 | 0 of 5,796 |
| Predicted saving | 976,007,168 bytes | 976,003,072 bytes |
| Saving measured on the disk | 976,003,072 bytes | 977,833,984 bytes |
| First scan of 2.6 GB, with hashing | 1.9 s | 1.6 s |
| Repeat scan (median of 5) | 0.08 s | 0.09 s |

The random rounds ran on the final engine. Afterwards only messages in `src/cli.js` changed, and the suites were run again.

**Hostile conditions** (`test/hostile.sh`, on btrfs): with the disk full, reclaim and undo stopped and every file was intact; undo worked once there was space. Against a program writing to the same file nonstop, in 60 rounds, 24 files were replaced, 36 were left alone and no write was lost.

**Install:** the npm package was installed from its tarball, offline, by a normal user in an empty folder, and scanned, reclaimed and undid. On this Mac the tarball `deadweights-0.1.0.tgz` (40.6 kB, 19 files) was also installed offline into an empty folder with npm, then scanned, reclaimed 122 MB on a generated fixture and undid all 6 changes.

An earlier ext4 benchmark on the sandbox's shared system disk read 1.55 GB freed instead of 0.98 GB, because other work was using that disk. The figures above are from dedicated volumes.

## On this Mac (macOS 26.5.1, Apple Silicon, APFS)

Measured on 25 December 2026 with Node 22.19.0 and perl 5.34.1.

| Check | Result |
|---|---|
| `scripts/validate-mac.sh` | Passed: helper clonefile/private sizes/extended attributes, full test suite, 25 random apply/undo rounds, predicted saving within 3% of disk |
| Test suite after the review fixes and store additions | 50 passed, 2 skipped (Linux-only strace privacy test; existing hard-link CLI test because APFS can clone) |
| Test suite after shrink review fixes (27 Dec) | 79 passed, 2 skipped (81 tests); `test/shrink.test.js` 25 passed |
| Random apply and undo rounds | 25 scenarios, 136 files, 49 duplicate claims, 26 clones, 0 failures |
| Predicted saving (benchmark fixture) | 732,004,352 bytes predicted, 731,992,064 bytes measured on disk (difference 12,288 bytes, 0.0017%); undo returned 732,008,448 bytes |
| Benchmark fixture | 1,932,000,167 model bytes; first scan 2.26 s, repeat scan median 0.16 s, reclaim 6.96 s |
| Racing writer | 10 rounds while a writer opened and wrote to the file: 0 replaced, 10 left alone, 0 writes lost |
| Read-only scan of the real machine | First scan 12.03 s; repeats 11.94 s and 11.51 s; 0 warnings |
| Real machine vs `du` | Top agent paths matched exactly; model stores matched within metadata and repo scripts. Exact owner totals are kept out of the public repository |
| Read-only scan after Grok Build support (27 Dec) | 13.99 s, 0 warnings, 68 agent entries; Grok Build folders scanned beside Cursor's |
| Demo recording | `docs/media/demo.cast`, `demo.gif` and `scan.png` recorded on this Mac against a generated fixture |
| Packed tarball install | `deadweights-0.1.0.tgz` installed offline into an empty folder; scan, reclaim (122 MB) and undo (6 changes) ran on a generated fixture |

The real scan found Hugging Face's newer shared-blob layout (`hub/blobs/<xx>/<hash>`); support and a regression test were added during this check. No duplicate copies were found in this Mac's model stores. On the real Mac, one approved idle cache was reclaimed, undone, reclaimed and purged, and one approved old Claude Code session was shrunk, checked in a disposable resume, and undone byte for byte; no real process was stopped. Exact owner storage figures are kept in the private launch kit, not in public repository files.

## Shrink on APFS (27 December 2026)

Measured on the same Mac with Node 22.19.0 and perl 5.34.1, using generated fixtures and disposable agent sessions only.

| Check | Result |
|---|---|
| Shrink tests | 25 passed, including 7 forced crashes during shrink and 7 during undo, real block savings, full SHA-256 check, byte-exact undo, xattr preservation, privacy tracing, error path redaction, clone-aware saving, control-character cleaning, recovery with an open backup inode, and skipped open/recent/compressed/read-only/hard-linked/small/over-4-GiB/SQLite files |
| Random shrink and undo rounds | 200 rounds on APFS: 519 files, 295 candidates, 184 shrunk, 60 left, 4,907,008 real blocks bytes saved, 0 failures, no tree differences after undo |
| Shrink dry run on the real Mac (read-only, metadata only) | 7 s; 641 eligible files, 756,953,088 allocated bytes in Claude Code and 1,433,600 in Codex; skipped files and SQLite databases reported without project names |
| Claude Code disposable session | Shrunk old `.jsonl`; `claude --resume <id> --print --no-session-persistence` against a local mock returned the expected reply, request history contained the original prompt, the file stayed compressed during the read, and undo restored plain blocks and bytes |
| Codex disposable session | Shrunk old `.jsonl`; the working Codex CLI (`0.167.0-alpha.3.2`) resumed it against a local mock Responses API and request history contained both the original prompt and the new turn. Resuming appends a turn and rewrites the file plain, so undo then refuses to overwrite the new write, as designed |
| Shrink resume support | Claude Code and Codex only. Other agents are scanned and reported, not shrunk until each has resume proof |
| Grok Build folders | Scanned beside Cursor's from `~/.grok/agent-host-daemon/` (sessions, projects, versions, cursor_agent_stores, daemon logs) and `~/.grok/build-desktop`; fixture-tested, never modified |
| `ditto` compression limit | On this Mac `ditto --hfsCompression` silently skipped files that did not compress enough: old real sessions and 5 MB test prefixes near a 0.60 zlib ratio stayed uncompressed, while a more compressible old session shrank by about half. `shrink` refuses to swap an uncompressed copy and reports `the copy was not compressed` |

## Real-file tests (27 December 2026)

Only the two real-file tests approved by the owner were run, with `DEADWEIGHTS_HOME` pointed at a temporary state folder. No other real files were changed.

| Test | What was measured |
|---|---|
| Idle rebuildable cache | One idle VS Code extension cache (48 files): reclaim quarantined the cache, undo restored the same files and size, reclaim ran again, purge removed it. History showed one purged transaction and one undone transaction; the cache folder was gone and free disk space rose during the test. `purge --json` output was fixed and covered by a test after this run |
| Old Claude Code session | One old Claude Code session was backed up and shrunk; real blocks saved were measured and reported, full SHA-256 matched the backup, and mtime and mode were preserved. A disposable copy kept the compressed flag and bytes; `claude --bare --print --no-session-persistence --resume` against a local mock returned a reply with the full transcript loaded and left the compressed file unchanged. `undo` restored the original blocks, the same SHA-256, mtime and flags, with no leftovers. Exact figures are kept in the private launch kit and `STATUS.md` |
| First old session attempt | Another old session was backed up and shrink refused safely before swapping: `the copy was not compressed`. Its SHA-256, size, blocks, mtime and flags were unchanged and it was not selected again |
| Independent review fixes | Added regression tests for path redaction on shrink and recovery errors, keeping the old file when a writer holds the backup inode, clone-aware saving, control characters in displayed names, Grok Build process classification and plain-file process use, and Hugging Face shared blobs behind a symlinked `blobs` folder |

## Database compaction, recordings, growth and review (27 December 2026)

| Check | Result |
|---|---|
| `scripts/validate-mac.sh` | Passed completely on APFS after fixing `bench.js` to measure APFS volume used blocks via `df -k`, check free space before starting, and verify reclaim/undo exit codes and file counts (`validate-mac.sh` recreates a clean sparse image before the benchmark). Predicted 244,006,912 bytes, measured 243,994,624 bytes (difference 12,288 bytes), undo returned 244,011,008 bytes |
| `compact` test suite (`test/compact.test.js`) | 21 passed: 100-byte header scan, WAL estimate labeling, `VACUUM INTO` copy + integrity/pragma/schema/row-count/table-hash proof, virtual/FTS and referenced hidden-rowid refusal, `INTEGER PRIMARY KEY` and `WITHOUT ROWID` allowance, leftover WAL, subtle index corruption (`integrity_check` non-ok), open DB, running owning app, mid-way open, full disk, post-compact edit refusal on undo, 8 compact crash points, 6 undo crash points, quarantine and purge |
| Random `compact` rounds (`test/compact-fuzz.js`) | 200 rounds (seed 20261227): 416 databases, 377 candidates, 269 compacted, 108 traps refused, 81.66 MB saved, 0 failures, exact tree snapshot after undo |
| Real closed VS Code database (approved) | Backed up, compacted (`23.0 MB -> 328 kB`, 22.67 MB saved, 0 free pages, `integrity_check` ok, 107 rows, identical pragmas), verified on a disposable copy, and undone byte for byte (identical SHA-256 and nanosecond mtime) |
| Recordings type and growth tracking | `Antigravity` `browser_recordings` separated as `kind: 'media'` marked `cannot be recreated`, never double-counted, quarantined with undo; scan growth saved in `scans.json` (sizes only, no private paths) and reported on repeat scans |
| Independent adversarial review + mutation testing | Fresh reviewer found 8 issues (WAL sidecar post-swap/undo race, non-empty WAL after pragma restore, Linux/Grok daemon process matching, `skipNames` in `compactCandidates`, `purge --json` bytes for compact, URI-encoded path redaction, `scans.json` overwrite on dry-run/`--share`, `bench.js` temp cleanup). All 8 fixed. Breaking 12 safety checks one by one: 11 of 12 caught initially, missing `integrity_check` non-ok test added, 12 of 12 caught |
| Cursor / Grok Build double-storage & shared-block tests (`test/double.test.js`) | 6 passed: complete, partial, unfinished (empty DBs), and changed-format migrations (never guesses, zero chat titles/messages read); APFS/hard-link cloned files in agent folders counted once in `agentAllocated`; superseded IDE extensions (`extensions.json`) quarantined with byte-exact undo while active extensions stay untouched |
| Private CI (`c4fe87b`, run `52085296650`) | Green across all jobs (Ubuntu 20/22/24, macOS 20/22/24, btrfs clones, mac-validation) |

## Against the goals

| Goal | Status |
|---|---|
| No false duplicates in random fixtures | Met |
| Full hash before every replacement | Met |
| No data loss in apply and undo | Met in all tests. Known gaps are in [design.md](design.md#known-limits) |
| Crash recovery | Met for killed processes at 16 points. Power loss not tested |
| No transcript, prompt or secret exposed | Met. A test traces every file the scan opens |
| Logical and physical sizes kept apart | Met |
| Reproducible measurements | Met. `npm run bench`; raw results in [`bench/`](../bench) |
| Clean install | Met on Linux and macOS (tarball install test) |
| Independent review | [Two passes](safety-review.md) by an AI reviewer. A fresh independent review of all changes since `6cbb96b`, including shrink, is recorded there |
| Useful report within 60 s | Met on small folders and on this Mac's real scan (12.0 s first, 11.5-11.9 s repeat). **Not tested on hundreds of gigabytes** |
| Mac | Run on this Mac: validation script, tests, random rounds and racing writer passed on APFS; read-only scan matched `du`. Shrink tested on APFS fixtures with Claude Code and Codex resume proof. Real-file reclaim and shrink run only on one approved idle cache and one approved old session |
| Windows | Not supported. [Plan](windows.md) |

## Not tested

- Time Machine snapshots on macOS
- Shrink on other agents, SQLite databases, encrypted files, or over 4 GiB sessions
- Shrunk session resumption in real GUI apps; proofs used the CLIs with local mock servers
- XFS, ZFS, or network disks
- Real Ollama, LM Studio, ModelScope, oMLX, MTPLX, mlx-serve, Private LLM, Google AI Edge Gallery, ComfyUI or agent installations; those layouts are fixture-tested only. Real Hugging Face and PyTorch Hub stores and agent folders were scanned read-only on this Mac
- Sudden power loss
- Other tools side by side: their code was read, not run

## Run it yourself

```
npm test
DW_TEST_DIR=/path/on/btrfs npm test
node test/fuzz.js 1500 4000000        # the ext4 run above
sudo test/hostile.sh
node scripts/bench.js /path/on/its/own/disk --scale 8
```
