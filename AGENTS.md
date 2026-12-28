# Contributor agent guide

`deadweights` is a zero-dependency Node.js CLI (macOS and Linux, Node 20+) that scans AI coding tools, local model stores, and running AI processes, and recovers space with journaled undo.

## Commands

```bash
npm test                              # full test suite in temporary folders
node test/fuzz.js 25                  # random apply/undo round trips
node test/shrink-fuzz.js 25           # random APFS shrink/undo rounds (macOS)
bash scripts/validate-mac.sh          # full APFS sparse-image check (macOS)
node scripts/fixture.js /tmp/fake     # create a fake home folder
HOME=/tmp/fake DEADWEIGHTS_HOME=/tmp/fake/.dw node bin/deadweights.js
```

## Layout

- `bin/deadweights.js`, `src/cli.js`: CLI entry point and command dispatch
- `src/scan.js`, `src/stores.js`, `src/agents.js`, `src/procs.js`: read-only scanners
- `src/double.js`: read-only Cursor / Grok Build double-storage detector
- `src/apply.js`, `src/journal.js`, `src/compact.js`, `src/shrink.js`: journaled reclaim, compact, shrink, undo, purge
- `src/report.js`: first-screen findings and `--all` formatter
- `helper/fsprobe.pl`: clone-aware physical block sizing and APFS/btrfs clone helper

## Rules

1. Never test destructive commands against real user files. Always use `scripts/fixture.js` or a temporary `HOME` and `DEADWEIGHTS_HOME`.
2. Never weaken, skip, or delete a test to make it pass.
3. Never claim a duplicate without a full SHA-256 hash, or a saving the filesystem did not confirm.
4. Keep the scan read-only on user data: it may open Cursor `state.vscdb`, Grok Build `session.sqlite`, and IDE `extensions.json`/`storage.json`/`argv.json` read-only for IDs, key names, counts, and sizes only (`compact` also reads 100-byte SQLite headers). Never read chat titles, message text, or credentials, and never print or store command lines.
5. No runtime dependencies and no build step.
6. Any change to `src/apply.js` or `src/journal.js` requires a crash-point test for every new step.
