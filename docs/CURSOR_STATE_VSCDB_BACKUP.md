# Can I delete Cursor's `state.vscdb.backup`?

**Usually yes, once Cursor is closed and you verify that no chat exists only in the backup.** On `forum.cursor.com`, users frequently report `state.vscdb.backup` reaching 10 to 23 GB after older Cursor versions stopped refreshing it. However, if Cursor crashed, reset `state.vscdb`, or truncated a chat, `state.vscdb.backup` may hold the only copy of older conversations.

## How `deadweights` checks it before offering cleanup

Run `npx deadweights` (read-only). For Cursor's `globalStorage/state.vscdb.backup` only, `deadweights` opens both `state.vscdb` and `state.vscdb.backup` read-only and checks **only** SQLite `integrity_check`, table names, row counts, chat IDs, key names, and integer byte lengths (never chat titles or message text):

1. **Cursor and Grok Build must be closed**, no process may hold either database open, and no leftover `-wal`, `-shm`, or `-journal` sidecar may exist beside either file.
2. **Live `state.vscdb` must be healthy:** non-empty, regular file (not a symlink or hard link), and `PRAGMA integrity_check` returns `ok`.
3. **Backup must not be newer than live `state.vscdb`.**
4. **Nothing may exist only in the backup:** every non-empty table, every `bubbleId:*` message key (with equal or larger length in live), every `composerData:*` entry (with equal or larger length for inline chats), every `composerHeaders` ID, every `remoteAgentHeaders` ID, and every legacy chat/prompt/composer/notepad key in `ItemTable` must exist in live `state.vscdb`.
5. **`.corrupted` files are never offered:** files such as `state.vscdb.corrupted` may be your only recovery copy and are always left alone.

If every check passes, `deadweights reclaim` lets you move `state.vscdb.backup` to quarantine with journaled undo (re-verifying all checks right before moving it). Disk space returns when you run `deadweights purge <id>`. If any check fails, `deadweights` refuses and tells you why.

## What about `state.vscdb` itself?

Never delete the live `state.vscdb` blindly. See [Can I delete Cursor's `state.vscdb`?](CURSOR_STATE_VSCDB.md).
