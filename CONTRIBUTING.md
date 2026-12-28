# Contributing

There is no build step and nothing to install.

```bash
npm test                              # full test suite in temporary folders
DW_TEST_DIR=/mnt/btrfs npm test       # clones need btrfs, XFS or APFS
node test/fuzz.js 200                 # random round trips
sudo test/hostile.sh                  # full disk, racing writer (Linux)
node scripts/fixture.js /tmp/fake     # a fake home folder to try things on
```

**Add an agent or editor:** add entries to `agentEntries()` in `src/agents.js`. Use `cache`, `log` or `temp` only for data the tool rebuilds by itself. If in doubt, use `history`, which is never offered.

**Add a model store:** add an entry to `STORES` in `src/stores.js`. Most need only a folder and `readPlain`.

**Change `src/apply.js` or `src/journal.js`:** add a failpoint and a crash test for every new step, and describe the state after a crash at that point in the pull request.

Rules that do not bend:

1. Never develop or test against real files. Use the fixture.
2. Never claim a duplicate without a full hash, or a saving the filesystem did not confirm.
3. Keep the scan read-only on user data: only Cursor `state.vscdb`, Grok Build `session.sqlite`, and IDE extension profile lists (`extensions.json`, `storage.json`, `argv.json`) may be opened read-only for IDs, key names, counts, and sizes (`compact` also reads 100-byte SQLite headers). Never read chat titles, message text, or credentials, and never print or store command lines.
4. No runtime dependencies.
