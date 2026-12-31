# Documentation

- [Usage and options](USAGE.md) — every command, flag, and exit code.
- [Can I delete Cursor's `state.vscdb.backup`?](CURSOR_STATE_VSCDB_BACKUP.md) — how `deadweights` verifies Cursor's multi-GB backup against live `state.vscdb` before quarantining it with undo.
- [Can I delete Cursor's `state.vscdb`?](CURSOR_STATE_VSCDB.md) — measured Cursor / Grok Build double-storage findings and why `state.vscdb` should not be deleted.
- [Design and known limits](design.md) — how scanning, cloning, compaction, shrinking, and journaling work, plus known races and limits.
- [Testing and measurements](testing.md) — automated test suites, fuzz runs, crash points, macOS validation, and what has not been tested.
- [Safety review](safety-review.md) — adversarial review findings, fix status, and regression tests.
- [Other tools](research.md) — fair comparison with similar disk-usage and model-deduplication tools.
- [Windows status](windows.md) — why Windows is not supported yet and what is planned.
