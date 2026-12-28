# How it works

```mermaid
flowchart LR
  S[stores.js<br/>model folders] --> SC[scan.js]
  A[agents.js<br/>sizes only] --> SC
  P[procs.js<br/>processes, ports] --> SC
  F[platform.js + fsprobe.pl<br/>unshared bytes] --> SC
  H[hash.js<br/>SHA-256, cache] --> SC
  SC --> R[report.js<br/>text or JSON]
  SC --> C[cli.js + ui.js<br/>choose, confirm]
  C --> AP[apply.js<br/>the only file that changes your disk]
  SH[shrink.js<br/>idle sessions, metadata only] --> C
  AP <--> J[journal.js<br/>one checksummed log per run]
```

| File | Job |
|---|---|
| `src/stores.js` | One entry per model tool: where its folders are and how to read them |
| `src/agents.js` | One entry per agent folder: what it is and whether it can be rebuilt |
| `src/procs.js` | Finds AI processes; drops their command lines straight away |
| `src/platform.js`, `helper/fsprobe.pl` | Clone, unshared size, extended attributes, open files |
| `src/shrink.js` | Finds idle session files from metadata only; checks skip rules and reports SQLite databases |
| `src/apply.js`, `src/journal.js` | Replace, shrink, quarantine, undo, purge, recover |

## Four different sizes

| Name | Meaning |
|---|---|
| Logical | The length of the file |
| Allocated | Blocks the file points to. Sparse files are smaller here |
| Unshared | Blocks only this file points to. **The only figure used for savings** |
| Reclaimable | Unshared bytes of files that passed every check |

Unshared size comes from `getattrlist` on APFS and `FIEMAP` on btrfs and XFS. On filesystems without clones it is the allocated size, or zero if the file has other hard links. It is a floor: two clones of each other both report zero, even though removing both would free space.

## Replacing one duplicate

```mermaid
sequenceDiagram
  participant T as copy
  participant K as file that stays
  participant J as journal
  Note over T: hash every byte
  T->>J: intent: paths, hash, metadata
  K->>T: clone to a temporary name
  Note over T: copy attributes, hash the clone, compare
  Note over T: is it open or changed?
  T->>J: ready: identity of the clone
  T->>T: hard-link the original to a backup name
  T->>T: rename clone over the copy (atomic)
  Note over T: did anyone write to or open the original?
  T->>T: drop the backup
  T->>J: done
```

| Killed after | On disk | Next run |
|---|---|---|
| Intent, clone, verify, backup | The original | Removes temporary names |
| Rename | The clone, plus the original as backup | Keeps the clone, drops the backup, marks it done |
| Backup dropped | The clone | Marks it done |

One rule decides every conflict: **bytes someone else wrote are never overwritten.** If the original was written to during the swap, it goes back. If both files were written to, both are kept and you are told where. A new file put there by another program stays.

## Shrinking one session

```mermaid
sequenceDiagram
  participant T as session file
  participant D as ditto
  participant J as journal
  Note over T: hash every byte
  T->>J: intent: path, hash, metadata
  T->>D: compressed copy to temp name
  Note over D: same size, compressed flag set, fewer blocks
  D->>T: copy xattrs and metadata
  Note over T: hash compressed copy in full, compare
  T->>J: ready: identity of the compressed copy
  T->>T: swap compressed copy over the original (atomic)
  Note over T: was anyone writing or opening the original?
  T->>T: drop the backup
  T->>J: done with real blocks saved
```

Only files unchanged for 7 days, between 16 kB and 4 GiB, closed, on APFS and not SQLite are offered. The `ditto --hfsCompression` method and crash rules follow can1357/oh-my-pi PR 15600 and CryogenicPlanet/agent-compress (see `NOTICE.md`).

**Undo** (for a duplicate or a shrink) copies the bytes into a separate file, restores mode, owner, attributes and nanosecond times, checks the hash, and swaps it in through the same steps. If the file was edited after the reclaim or shrink, undo leaves the edit.

## Decisions

| Decision | Why |
|---|---|
| Plain JavaScript, no build, no dependencies | What `npx` runs is what you can read |
| A small Perl helper | Node cannot make a strict clone on macOS or read unshared sizes. A native addon would need a signed binary per platform |
| Strict clone or stop | macOS `cp -c` silently falls back to a full copy, which would use space while claiming to save it |
| Hash the clone, not the file that stays | It checks the exact bytes about to go live, so changes to the other file cannot matter |
| Cached hashes only in reports | Every change to disk hashes again |
| Hard links only with `--hardlink` | One path's edit changes the other, and undo cannot separate them after that |
| Quarantine, not Trash | Undo has to be exact, and Trash behaves differently on each system |
| Agent history is never offered for deletion | It cannot be rebuilt, and its value cannot be judged from its size. Old closed sessions may be compressed in place after resume proof |
| Live SQLite databases are left alone | Copying a database with a WAL or open handles can corrupt it. Report the size and point to the vendor's fix |
| Shrink opens only chosen files | The scan stays metadata-only. `shrink` reads chosen bytes only to compress and hash, never to parse or print |
| Unreferenced blobs are not in the total | One may be the only copy of a model |
| `purge` checks for a last copy | An "unfinished" file can be whole. It is tested against its own name or header |
| Any doubt about Ollama's manifests means no blob is called unreferenced | Ollama is moving to a second layout, `manifests-v2`. Both are read |
| Journalled files are matched by inode, size and time, not device | Device numbers can change after a restart |
| No force-kill, no `--yes` for `stop` | Ending a process cannot be undone, so a person has to answer |
| A 40-second hashing limit | The first report stays quick; what was not hashed is labelled |

## Known limits

- **Shrink support is limited** to Claude Code and Codex sessions on APFS. Resuming a shrunk Codex session appends a turn and rewrites it plain, so undo will then refuse to overwrite the new write (same rule as an edited duplicate).
- **macOS compression can decline a file.** On this Mac `ditto --hfsCompression` silently skipped files whose compression ratio was not good enough, including old real sessions and 5 MB test files around a 0.60 zlib ratio. `shrink` checks the compressed flag and block count before swapping, so declined files are left untouched with "the copy was not compressed". Savings depend on how compressible each transcript is; files that are already mostly unique text may not shrink. A clone or snapshot holding the old file's blocks also cancels the saving, so `shrink` measures unshared blocks and skips when no blocks would be freed.
- **Sudden power loss** was not tested, only killed processes. Steps are flushed with `fsync`. On macOS, `fsync` alone does not force the drive to write its own cache.
- **A tiny race remains.** Between the last check and the rename, microseconds apart, another program could replace the file, and its new version would be lost. The same goes for a program that opens the original in that gap and writes after the final check. In 60 rounds against a program writing nonstop, no write was lost.
- **Two state folders** (`DEADWEIGHTS_HOME`) do not know about each other's locks. Use one per disk and one run at a time.
- **Other users' open files** cannot be seen without administrator rights.
- **Undo does not restore** inode numbers or creation dates. Changed and accessed times on folders can move.
- **Files with macOS flags or access lists** are skipped, because they could not be restored.
- **XFS made without reflink** is reported as able to clone. The clone then fails and the file is left as it was.
- **Compressed btrfs files** are skipped, because their real size is not reported.
- **"Looks abandoned" is a judgement.** It means an MCP server older than 10 minutes, with no agent above it and no service manager in charge.
- **Memory** is resident size, so pages shared by several processes count more than once.
