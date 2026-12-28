# Usage and options

Run `deadweights` without arguments for a read-only scan showing the top 3 findings.

## Commands

| Command | What it does |
|---|---|
| `deadweights` | Read-only scan; shows the top 3 findings and totals |
| `deadweights --all` | Full breakdown tables, running AI processes, vendor steps, and growth |
| `deadweights --share` | Short summary card with totals and top finding (no paths, names, or chat details) |
| `deadweights reclaim` | Interactively choose duplicates, old extensions, caches, logs, or recordings to recover |
| `deadweights compact` | Compact closed SQLite databases via `VACUUM INTO`; keeps originals in quarantine |
| `deadweights shrink` | Compress idle old Claude Code / Codex `.jsonl` sessions on macOS APFS |
| `deadweights undo [id]` | Reverse the latest (or given) reclaim, compact, or shrink |
| `deadweights purge <id>` | Permanently delete quarantined originals so disk space returns |
| `deadweights history` | List past transactions and what can still be undone |
| `deadweights ps` | List running AI processes, memory, and listening ports |
| `deadweights stop <pid>` | Ask one AI process to exit after you type its PID (cannot be undone) |

## Scan options

| Option | What it does |
|---|---|
| `--json` | Machine-readable JSON output |
| `--all` | Show every section and every row, not just the top 3 findings |
| `--verify` | Hash every possible duplicate with no time limit |
| `--budget <sec>` | Time allowed for hashing duplicates (default: `40`) |
| `--path <folder>` | Add an extra folder to scan (repeatable) |
| `--min-size <n>` | Ignore duplicates smaller than this (default: `1MB`) |
| `--idle <days>` | Days a cache or log must be unchanged before it is offered (default: `14`) |
| `--no-cache` | Do not read or write remembered file hashes |
| `--hardlink` | Allow hard links where the disk cannot clone (for example, ext4) |
| `--share` | Print a short shareable summary card |

## Reclaim, compact, and shrink options

| Option | What it does |
|---|---|
| `--dry-run` | Show eligible items and what is skipped without changing anything |
| `--select <ids>` | Comma-separated item IDs from `--dry-run` or `--json` |
| `--yes` | Skip the confirmation prompt (requires `--select`) |
| `--hardlink` | (`reclaim` only) Replace duplicates with hard links where clones are unsupported |

## Exit codes

- `0`: success
- `1`: error
- `2`: invalid arguments or non-interactive command missing `--select`
- `3`: partial completion (some items skipped or left alone)

## State folder and troubleshooting

State lives in `~/.local/state/deadweights` (override with `DEADWEIGHTS_HOME`). It stores journals, quarantined originals, hash cache, and `scans.json` (folder-size totals only, no private paths). Do not delete this folder while items are in quarantine.

| Message | Why |
|---|---|
| `not verified yet` | Hashing hit the 40-second time limit; run with `--verify` |
| `open in another program` | Quit the app using the file, then retry |
| `owned by another user` | Common when Ollama runs as a system service; reported, not changed |
| `run this as yourself, not with sudo` | Running with `sudo` would leave root-owned state files |
| `on another volume` | Quarantine must be on the same disk; set `DEADWEIGHTS_HOME` there |
| Free space did not rise on macOS | Time Machine snapshots can hold freed blocks until they expire |
| `An earlier change was interrupted` | Your files are intact; the next `reclaim`, `shrink`, or `undo` recovers cleanly |
