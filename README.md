# deadweights

[![CI](https://github.com/jishmisc28/deadweights/actions/workflows/ci.yml/badge.svg)](https://github.com/jishmisc28/deadweights/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/deadweights.svg)](https://www.npmjs.com/package/deadweights)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/jishmisc28/deadweights/blob/main/LICENSE)
[![Node 20+](https://img.shields.io/badge/node-20+-brightgreen.svg)](https://nodejs.org/)

deadweights frees disk space left behind by AI coding tools and local models: stale Cursor `state.vscdb.backup` files (verified against live chats), old IDE extensions, duplicate models, idle caches, closed SQLite free pages, and old APFS sessions. The scan changes none of your files, and most changes can be undone until you purge or edit them.

```bash
npx deadweights
```

> Note: an unrelated old npm package is called `deadweight` (without the `s`).

![Real scan on a Mac showing top findings and total AI storage](https://raw.githubusercontent.com/jishmisc28/deadweights/main/docs/media/first-screen.png)

## How it works

![Diagram: your computer to scan to report to you choose, ending in undo or purge](https://raw.githubusercontent.com/jishmisc28/deadweights/main/docs/media/how-it-works.png)

## Get started

**1. Scan.** Changes none of your files.

```bash
npx deadweights
```

**2. Choose what to clear.** Nothing is preselected.

```bash
npx deadweights reclaim
```

**3. Undo or purge.** Clones, hard links, and `shrink` free space right away. Quarantined items free space only at `purge`. Undo works until `purge` (except `stop <pid>`, or edited hard links and shrunk files); `purge` cannot be undone.

```bash
npx deadweights undo
npx deadweights purge <id>
```

![Terminal recording on a test folder: scan, reclaim duplicates, and undo](https://raw.githubusercontent.com/jishmisc28/deadweights/main/docs/media/demo.gif)

## Read the report

Output from a generated test folder:

```text
deadweights 0.1.0 · read-only scan · 0.3s

Top findings  largest first; run `deadweights --all` for full tables
    122 MB  Duplicate local AI models (verified byte for byte)
            Safe to share one copy on disk; every app keeps its own path, and you can undo it.
            Next: deadweights reclaim

   37.0 MB  Idle caches, logs or unfinished downloads
            Moved to quarantine with undo. Space returns after `deadweights purge <id>`.
            Next: deadweights reclaim

    9.0 MB  Claude Code: session transcripts on disk
            Your chat history (never deleted). On macOS APFS, old closed sessions can be compressed
            in place with undo.
            Next: deadweights shrink --dry-run

In total
   48.5 MB  coding-agent storage
    322 MB  models on disk (15 files)
    159 MB  deadweights can reclaim (quarantined items free space after purge)
```

| Part | What it means |
|---|---|
| Size (`122 MB`) | Unshared disk blocks on your volume, not apparent file size |
| Finding | What uses space and whether it is safe to touch |
| `Next:` | Exact command or app menu step to run next |
| `can reclaim` | Space `deadweights` can recover (quarantined items free space after `purge`) |
| `unclear` / `may hold messages` | Entries without message rows that are large enough to hold inline chats |

## What it finds

![Duplicate models: three apps holding three 4 GB copies become three paths sharing one copy](https://raw.githubusercontent.com/jishmisc28/deadweights/main/docs/media/duplicates.png)

| What | What you can do | Can it be undone? |
|---|---|---|
| Cursor `state.vscdb.backup` | Quarantine after proving live `state.vscdb` is healthy and holds every chat (`reclaim`); [Can I delete `state.vscdb.backup`?](https://github.com/jishmisc28/deadweights/blob/main/docs/CURSOR_STATE_VSCDB_BACKUP.md) | Yes, until `purge` |
| Duplicate local AI models | Share one copy via clone (`reclaim`) or `--hardlink` on ext4 | Yes for clones; yes for hard links until either file is edited |
| Old IDE extensions | Quarantine versions unused by any profile (`reclaim`) | Yes, until `purge` |
| Caches, logs, partial downloads, recordings | Quarantine caches/logs idle 14 days, partials idle 24 hours, or recordings (`reclaim`) | Yes, until `purge` |
| Closed SQLite databases | Compact a verified copy (`compact`); original stays in quarantine | Yes, until `purge` |
| Old Claude Code / Codex sessions (APFS) | Compress in place (`shrink`); keeps every byte | Yes, unless edited later |
| Cursor / Grok Build double storage | Warned only; [Can I delete Cursor's `state.vscdb`?](https://github.com/jishmisc28/deadweights/blob/main/docs/CURSOR_STATE_VSCDB.md) | Not modified |
| App-managed bulk (Claude VM, Cursor GC) | Shows the app's own menu step | Controlled by the app |
| Running AI processes | List (`ps`) or ask one to exit (`stop <pid>`; unsaved work is lost) | No |

## Is it safe?

- **Read-only scan:** opens Cursor `state.vscdb`, `state.vscdb.backup`, Grok Build `session.sqlite`, and IDE extension lists read-only for IDs, key names, counts, and sizes (`compact` reads 100-byte SQLite headers), and writes totals and hashes to `~/.local/state/deadweights/`. Never opens chat transcripts or reads titles, messages, or credentials, and never prints or stores command lines ([details](https://github.com/jishmisc28/deadweights/blob/main/docs/design.md)).
- **Journaled atomic swaps:** writes a flushed journal first; crash tests kill it at every step.
- **Full SHA-256 checks:** hashes duplicates and shrunk sessions in full before replacing anything.
- **Skips busy files:** leaves open, recent, read-only, and other users' files alone with the reason.
- **No silent deletes:** clones, hard links, and `shrink` free space right away; quarantined items free space only at `purge <id>`, which cannot be undone.

## Commands

| Command | What it does |
|---|---|
| `deadweights` | Top 3 findings (read-only) |
| `deadweights --all` | Full tables, processes, growth, and app steps |
| `deadweights --share` | Short shareable summary (no paths or names) |
| `deadweights reclaim` | Choose duplicates, old extensions, caches, or logs |
| `deadweights compact` | Compact closed SQLite databases with quarantine |
| `deadweights shrink` | Compress idle old Claude Code / Codex sessions (APFS) |
| `deadweights undo [id]` | Reverse the latest (or named) change |
| `deadweights purge <id>` | Permanently delete quarantined originals |
| `deadweights history` | Past changes and undo status |
| `deadweights ps` / `stop <pid>` | List AI processes, or stop one by typing its PID |

All options and exit codes: [docs/USAGE.md](https://github.com/jishmisc28/deadweights/blob/main/docs/USAGE.md).

## What it works with

- **Systems:** macOS (APFS), Linux (btrfs, XFS, ext4), and Windows (read-only scan; [details](https://github.com/jishmisc28/deadweights/blob/main/docs/windows.md)), Node 20+, zero runtime dependencies.
- **Coding tools:** Claude Code, Claude Desktop, Codex, Gemini CLI, Antigravity, opencode, Cursor, Grok Build, Windsurf, VS Code, Trae, Kiro, `npx` MCP caches.
- **Model stores:** Ollama, LM Studio, Hugging Face (including MLX), ModelScope, PyTorch Hub, ComfyUI, llama.cpp, GPT4All, Jan, Whisper, oMLX, MTPLX, mlx-serve, Private LLM, Google AI Edge Gallery, `~/models`, `--path <folder>`.
- **Write support on Windows:** Windows runs read-only scans (`reclaim`, `compact`, `shrink`, `undo`, `purge`, `stop` require macOS or Linux).

## Limits

- Extension cleanup does not see `--extensions-dir` or `--user-data-dir` launch flags, Insiders, or portable installs.
- `compact` is tested on fixtures and one real VS Code workspace `state.vscdb`, not real Cursor or Grok Build databases.
- `reclaim` on real model files and newer Mac model stores (oMLX, MTPLX, mlx-serve, ModelScope) is fixture-tested only.
- On ext4, deduplicating requires `--hardlink`, which ties both paths into one file; undo works until either file is edited.
- Built with AI assistance; see [docs/testing.md](https://github.com/jishmisc28/deadweights/blob/main/docs/testing.md) and [docs/safety-review.md](https://github.com/jishmisc28/deadweights/blob/main/docs/safety-review.md).

## Get help or report a problem

| Problem | Where to report |
|---|---|
| Wrong size, false finding, or crash | [Wrong result or failure](https://github.com/jishmisc28/deadweights/issues/new?template=wrong-result.yml) |
| Missing AI tool or model folder | [Missing tool or folder](https://github.com/jishmisc28/deadweights/issues/new?template=missing-tool.yml) |
| Lost data or privacy problem | [Private security advisory](https://github.com/jishmisc28/deadweights/security/advisories/new) |

## More

[Docs](https://github.com/jishmisc28/deadweights/blob/main/docs/README.md) · [Other tools](https://github.com/jishmisc28/deadweights/blob/main/docs/research.md) · [Contributing](https://github.com/jishmisc28/deadweights/blob/main/CONTRIBUTING.md) · [MIT License](https://github.com/jishmisc28/deadweights/blob/main/LICENSE) · [Credits](https://github.com/jishmisc28/deadweights/blob/main/NOTICE.md)
