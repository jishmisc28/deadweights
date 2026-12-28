# deadweights

See what AI coding tools left on your disk, what is safe to clear, and what isn't.

```
npx deadweights
```

![Real read-only scan on a Mac](docs/media/first-screen.png)

**The scan changes nothing in your tools or files. No account, no telemetry.** It has no runtime dependencies, makes no network calls, and never reads chat titles or message text. To report database free space, double storage, and active IDE profiles, the scan opens Cursor `state.vscdb`, Grok Build `session.sqlite`, SQLite headers (first 100 bytes), and IDE `extensions.json`/`storage.json`/`argv.json` read-only (IDs, key names, counts, and sizes only) and records folder-size totals to `~/.local/state/deadweights/scans.json` to track growth. Only `reclaim`, `compact`, `shrink`, `undo` and `purge` touch your files, and only after you choose them.

## Before you delete that huge Cursor file, check it

After Cursor's 30 November rename and new Agents Window migration (confirmed by staff on 18 December), older chats were copied into Grok Build's `sessions/` folder while the originals stayed in `state.vscdb`. People online are told to delete `state.vscdb` to get space back.

On a real Mac, `deadweights` opened `state.vscdb` and Grok Build's `session.sqlite` files read-only (IDs, key names, counts, and byte lengths only, never titles or message text) and measured:

- **594 chats with messages** (including 268 subagents) plus 1 unclear entry exist in both stores, occupying **5.56 GB** of Grok Build session files and **4.24 GB** of `agentKv:blob:*` rows with the same key and size in both stores (5,001 of 5,001 checked in-process matched SHA-256 identically in both stores and matched the hash in the key name).
- **57 chats with messages** plus **75 unclear** entries (no `bubbleId` rows, but `composerData` > 4,096 bytes or a matching `agent-transcripts` filename) exist **only in `state.vscdb`**. Another 474 old-store IDs are empty drafts/headers and are not counted as chats.
- Grok Build `session.sqlite` files do not use `bubbleId:` keys, so per-chat message counts could not be compared across stores.

Deleting `state.vscdb` would permanently lose those unmigrated chats and settings. There is no safe vendor fix for the double copy yet.

## What it covers

| Area | What `deadweights` does | Safe recovery |
|---|---|---|
| **Cursor / Grok Build double storage** | Opens `state.vscdb` and `session.sqlite` read-only for chat IDs, key names, counts, and sizes (never chat text) and checks APFS block sharing | Warns what exists only in `state.vscdb`; never touches `state.vscdb` |
| **IDE superseded extensions** | Reads default + all `User/profiles/` `extensions.json` for VS Code, Cursor, Windsurf (fails closed if any profile list is unreadable) | Quarantines unused old versions with byte-exact undo (space returns after `purge`) |
| **Closed SQLite databases** | Reads 100-byte headers only for free pages; `deadweights compact` runs `VACUUM INTO` on a copy and proves integrity, schema, pragmas, row counts and table hashes | Swaps atomically, keeps original in quarantine for byte-exact undo (space returns after `purge`) |
| **Claude Code & Codex old sessions** | `deadweights shrink` compresses idle closed `.jsonl` files in place on macOS APFS (`ditto --hfsCompression`) | Verifies full SHA-256 and real blocks freed; byte-exact undo |
| **Caches, logs, recordings & downloads** | Finds 14-day idle caches/logs, unfinished model downloads, and Antigravity browser recordings (marked cannot be recreated) | Quarantines with byte-exact undo (space returns after `purge`) |
| **Local AI models** | Scans Ollama, LM Studio, Hugging Face, PyTorch Hub, ModelScope, ComfyUI, oMLX, MTPLX, mlx-serve | Replaces byte-identical duplicates with copy-on-write clones after full SHA-256, with undo |
| **App-managed bulk** | Surfaces Claude Desktop Cowork VM (`vm_bundles`) and Cursor `Developer: GC Agent KV Blobs` with exact menu steps and free-space checks | Listed separately as "The app can do this"; never added to `deadweights` reclaimable totals |
| **Growth & processes** | Saves folder sizes only (no paths) to `~/.local/state/deadweights/scans.json` to show what grew; lists running AI processes and abandoned MCP servers | `deadweights ps` / `stop <pid>` (requires typing the pid) |

| Command | |
|---|---|
| `deadweights` | First screen: top 3 findings (what it is, what is safe, next command) |
| `deadweights --all` | Full breakdown tables, running processes, vendor steps and growth |
| `deadweights --share` | Short shareable card with totals and top finding (no paths, names or chat details) |
| `deadweights reclaim` | Choose what to recover (duplicates, caches, logs, superseded extensions, recordings) |
| `deadweights compact` | Compact closed SQLite databases via `VACUUM INTO`; original stays in quarantine |
| `deadweights shrink` | Compress idle old Claude Code / Codex sessions on APFS without losing a byte |
| `deadweights undo [id]` | Reverse the last reclaim, compact or shrink |
| `deadweights purge <id>` | Permanently delete quarantined originals so disk space returns |
| `deadweights history` | Past transactions and what can still be undone |

> **Status: 0.1.0.** Tested on Linux (ext4, btrfs) and macOS (Apple Silicon, APFS) with automated tests, 2,500+ random apply/undo rounds, 200 shrink/undo rounds, and 200 SQLite compact/undo rounds. Built with AI assistance; every safety claim is backed by tests in [docs/testing.md](docs/testing.md) and known limits are documented in [docs/design.md](docs/design.md). Windows is not supported yet (read-only Windows support is next).

## Compact closed SQLite databases without deleting chats

SQLite does not return freed pages to the disk when rows are deleted. `deadweights compact --dry-run` reads only the first 100 bytes of each database header (page size, page count, free pages) to report reclaimable space without reading chat content. WAL-mode databases are labeled as estimates.

- Only runs when the owning app is closed, no program has the database or its WAL/SHM files open, and no leftover WAL/SHM/journal file is present.
- Works on a copy using the OS `sqlite3` binary (`VACUUM INTO`), then proves `integrity_check`, schema, all six pragmas (`page_size`, `user_version`, `application_id`, `encoding`, `auto_vacuum`, `journal_mode`), row counts, and per-table content hashes match before swapping atomically.
- Refuses virtual/full-text tables and any table without an `INTEGER PRIMARY KEY` that another object references, because `VACUUM` can renumber hidden rowids.
- Keeps the original database in quarantine so `deadweights undo` restores it byte for byte. Space returns when you run `deadweights purge <id>`.

## Shrink old sessions without losing them

On a Mac with APFS, `deadweights shrink --dry-run` finds idle Claude Code and Codex `.jsonl` sessions, then `deadweights shrink` compresses the ones you select with macOS's own compression (`ditto --hfsCompression`).

- Every byte stays readable. A compressed copy is hashed in full against the original before it is swapped in through the same journal as reclaim.
- Only real disk blocks that only that file held are reported, measured before and after each file. If clones or snapshots still hold the old blocks, it skips the file instead of claiming a saving.
- Undo writes a plain copy back and checks it.
- macOS's compressor can decline a file that will not shrink enough. `shrink` verifies the compressed flag and block count, so the file is left as it was and the result says it was not compressed.
- Files that are open, changed in the last 7 days, smaller than 16 kB, over 4 GiB, already compressed, read-only, hard-linked, or on a non-APFS disk are left alone with the reason.
- SQLite databases, including Cursor's `state.vscdb`, are left alone by `shrink`. Their size is reported and the message points to the vendor's own repair or compaction fix.
- `shrink` reads the bytes of files you chose only to compress and hash them. It never parses, prints or stores their contents.

Supported for `shrink`: Claude Code sessions (`~/.claude/projects`) and Codex sessions (`~/.codex/sessions`, `~/.codex/archived_sessions`). Other agents are scanned and reported, but not shrunk until they have resume proof.

## The number is what your disk gives back

Adding up file sizes gets this wrong. Two files can share the same blocks, and deleting one of them frees nothing. deadweights asks the filesystem which bytes only that file holds, and counts nothing else as a saving.

- **Clones and hard links** that already share space are reported as saving nothing.
- **Duplicates** count only after a full SHA-256 of both files. A quick sample is used only to rule files out.
- **Shrinks** count only blocks the filesystem actually stopped allocating.
- **Anything it could not measure or verify** is left out of the total and labelled.

On test folders, predicted savings came within 0.2% of what the disk reported. See [the measurements](docs/testing.md).

## How space comes back

| | What happens | Space back | Undo |
|---|---|---|---|
| Old session (APFS) | Compressed copy verified byte for byte and swapped in. Every byte still reads the same | At once, real blocks saved | Writes a plain copy again and checks it. Needs the space |
| Duplicate model | Replaced with a copy-on-write clone (APFS, btrfs, XFS). Every app keeps its own path and an independent file | At once | Writes a separate copy again and checks it. Needs the space |
| Unfinished download, superseded extension, or a cache/log unchanged for 14 days | Moved to quarantine | When you `purge` | Moved back |
| Unreferenced blob | Moved to quarantine. `purge` refuses if it may be your last copy | When you `purge` | Moved back |
| Process | Asked to exit, one at a time, after you type its pid | At once | **None** |

On disks that cannot clone, such as ext4, duplicates are only reported unless you add `--hardlink`. A hard link makes two paths one file: writing to either changes both, and undo then no longer works for that pair.

## Why you can trust it with 40 GB files

- At every step of a replacement or shrink, the file's path holds the complete, correct contents. The swap is one atomic rename.
- Each step is written to a journal and flushed first. The tests kill the program at every point, then check that nothing was lost and undo still works.
- Files that are open, just changed, locked, read-only or owned by someone else are left alone, with the reason.
- The scan opens Cursor `state.vscdb`, Grok Build `session.sqlite`, SQLite headers (100 bytes), and IDE `extensions.json`/`storage.json`/`argv.json` read-only for IDs, key names, counts, and sizes, and leaves no new `-wal` or `-shm` files behind. It never opens chat transcripts or reads titles or message text. A file-open trace test checks the exact list of files opened.
- If you edit a file after shrinking it, undo leaves your edit alone.
- Command lines can hold API keys, so they are never shown or stored.

## Known limits

- Extension cleanup checks default and `User/profiles/` extension lists and `argv.json`, but does not see `--extensions-dir` or `--user-data-dir` launch flags, Insiders editions, or portable installs.
- Windows is not supported yet.
- See [docs/design.md](docs/design.md), [docs/testing.md](docs/testing.md), and [docs/safety-review.md](docs/safety-review.md) for full details.

## Where it looks

**Agents and editors:** Claude Code, Claude Desktop, Codex, Gemini CLI, Antigravity, opencode, Cursor, Grok Build, Windsurf, VS Code, Trae, Kiro, and the npx cache that MCP servers fill. Grok Build's daemon session databases, project history, installed versions, desktop data and logs are scanned beside Cursor's folders.

**Models:** Ollama, Hugging Face (including MLX models), ModelScope, LM Studio, oMLX, MTPLX, mlx-serve, ComfyUI, llama.cpp, GPT4All, Jan, Whisper, PyTorch Hub, Private LLM, Google AI Edge Gallery, `~/models`. It follows `OLLAMA_MODELS`, `HF_HOME`, `HF_HUB_CACHE`, `MODELSCOPE_CACHE`, `MS_CACHE_HOME`, `LLAMA_CACHE`, `COMFYUI_PATH`, `TORCH_HOME` and LM Studio's own folder settings. Add other folders with `--path ~/Downloads`.

## Install

Needs Node 20 or newer, on macOS or Linux. Perl is used for clone-aware sizes; macOS and nearly every Linux distribution include it.

```
npx deadweights            # run without installing
npm install -g deadweights # or keep it
```

The first scan hashes possible duplicates for up to 40 seconds and remembers the results. Use `--verify` to finish hashing a very large collection.

## Troubleshooting

| You see | Why |
|---|---|
| "not verified yet" | The time limit ran out. Run `deadweights --verify` |
| "open in another program" | Quit Ollama, LM Studio or the editor, then try again |
| "owned by another user" | Common when Ollama runs as a Linux service. Those files are reported, not changed |
| "run this as yourself, not with sudo" | Using `sudo` once would leave files you could no longer manage |
| "on another volume" | Quarantine must be on the same disk. Set `DEADWEIGHTS_HOME` to a folder there |
| Free space did not go up on a Mac | Time Machine snapshots can hold the old blocks until they expire |
| "An earlier reclaim was interrupted" | Your files are intact. The next `reclaim`, `shrink` or `undo` tidies up |

State lives in `~/.local/state/deadweights` (including `scans.json`, which stores folder totals for growth tracking, and quarantine/journals). Do not delete it while anything is in quarantine.

## Other tools

This is a busy area, and one of these may suit you better.

- [modelstore](https://github.com/Piyush-pushkar02/modelstore): careful model dedupe with a shared store, plus Windows support. Models only; needs a Rust toolchain.
- [modelfs](https://github.com/theGlenn/modelfs) and [dedupd](https://github.com/descoped/dedupd): keep Mac models deduplicated in the background.
- [unclog](https://github.com/NiharRan/unclog): wider cleanup, including Docker and package caches.
- [Mole](https://github.com/tw93/Mole): general Mac cleaning.

[How they compare, from their source](docs/research.md)

## Contributing

Adding a model store or an agent is usually a few lines of data. See [CONTRIBUTING.md](CONTRIBUTING.md). MIT licensed; [credits](NOTICE.md).
