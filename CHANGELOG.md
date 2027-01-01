# Changelog

## 0.3.0 (2027-01-01)

- **Windows read-only support:** `deadweights`, `--all`, `--json`, and `--share` now run on native Windows (`win32`), scanning `%USERPROFILE%`, `%APPDATA%`, and `%LOCALAPPDATA%` for coding agents and local AI models with NTFS cluster-size estimation and no Perl dependency. Destructive commands (`reclaim`, `compact`, `shrink`, `undo`, `purge`, `stop`) refuse cleanly on Windows until Restart Manager open-file checks are built. Tested in CI on `windows-latest`.

## 0.2.0 (2026-12-31)

- **Cursor `state.vscdb.backup` recovery (Cursor only):** detects stale `state.vscdb.backup` files, compares them read-only against live `state.vscdb` by table names, chat IDs, key names, counts, and byte lengths (never reading chat titles or message text), and offers quarantined removal with undo only when Cursor and Grok Build are closed, live `state.vscdb` passes `PRAGMA integrity_check`, no `-wal`/`-shm`/`-journal` sidecars exist, and no chat or message exists only in the backup. Re-verifies all checks right before quarantine. Never offers `*.corrupted*` files.
- **Docs:** added `docs/CURSOR_STATE_VSCDB_BACKUP.md` and updated README to lead with what `deadweights` frees.

## 0.1.2 (2026-12-29)

- **Accurate `state.vscdb` wording:** describe `state.vscdb` as holding chats and other app data rather than editor settings (user settings live in `settings.json`; `ItemTable` holds app-state, auth, extension-secret, and UI preference keys), with a regression test covering all three report paths.

## 0.1.1 (2026-12-28)

- **First-screen and ext4 fixes:** show held-back duplicate models on non-clone volumes (ext4) with the `--hardlink` choice and warning; fix `--hardlink` wording so undo is described accurately (works until either file is edited); align `--share` with the main scan and use OS-neutral wording on Linux; wrap terminal lines cleanly at spaces.
- **Documentation and onboarding:** shorter README using `npx deadweights`, two diagrams (`how-it-works`, `duplicates`), `docs/CURSOR_STATE_VSCDB.md`, `docs/USAGE.md`, `docs/README.md`, GitHub YAML issue forms, full 30-finding status table in `docs/safety-review.md`, and updated `first-screen.png` and `demo.gif`.

## 0.1.0 (2026-12-28)

Initial public release on GitHub (`jishmisc28/deadweights`) for macOS and Linux (Node 20+).

- **Scan & report:** findings-first default view (`deadweights`), full tables (`--all`), JSON (`--json`), and shareable summary card (`--share`). Tracks folder-size growth across scans in `~/.local/state/deadweights/scans.json`.
- **Cursor / Grok Build double-storage check:** opens `state.vscdb` and Grok Build `session.sqlite` read-only for chat IDs, key names, counts, and byte lengths only (never titles or message text), classifies chats with messages vs unclear vs empty IDs, and warns before deleting `state.vscdb`.
- **IDE extension cleanup:** checks default and `User/profiles/` `extensions.json` plus `argv.json` for VS Code, Cursor, and Windsurf (failing closed if any profile list is unreadable) to quarantine unused old versions with undo.
- **SQLite compaction (`compact`):** reads 100-byte headers for free pages, compacts closed databases via `VACUUM INTO` on a copy, verifies integrity, schema, pragmas, row counts, and table hashes, and keeps the original in quarantine for undo.
- **Session compression (`shrink`):** compresses idle old Claude Code and Codex `.jsonl` sessions in place on macOS APFS (`ditto --hfsCompression`), verified by full SHA-256 and real blocks freed, with undo.
- **Duplicate local AI models (`reclaim`):** full SHA-256 verification and copy-on-write clones (APFS, btrfs, XFS) or opt-in `--hardlink` on ext4.
- **Journaled undo, purge, and processes:** atomic swap with crash recovery, `undo`, `purge`, `history`, `ps`, and `stop <pid>`.

Known limits: no Windows support yet; extension cleanup does not see `--extensions-dir`/`--user-data-dir` launch flags, Insiders, or portable installs; `compact` has been run on generated fixtures and one real VS Code workspace `state.vscdb`, not on real Cursor or Grok Build databases; `reclaim` on real model files has only been tested on generated fixtures.
