# Can I delete Cursor's `state.vscdb`?

**No.** On a real Mac measured after Cursor's 30 November rename and Agents Window migration, `state.vscdb` still holds chats with messages that do not exist in Grok Build's `sessions/` folder, along with other app data (`ItemTable` holds 1,489 app-state, auth, extension-secret, and UI preference keys). Deleting `state.vscdb` permanently deletes those chats and app data.

## What was measured

Read-only measurement on one Apple Silicon Mac (28 December 2026), opening `state.vscdb` (10.35 GB allocated, 10.35 GB unshared) and `~/.grok/agent-host-daemon/sessions/*/session.sqlite` (665 files, 10.88 GB allocated, 10.86 GB unshared) read-only for chat IDs, key names, row counts, `isSubagent` flags, and `length(CAST(value AS BLOB))` only. Zero chat titles or message bodies were read. Zero APFS blocks were shared between the two stores.

| Group | In both stores | Only in `state.vscdb` | Total old-store IDs | Notes |
|---|---:|---:|---:|---|
| **With messages** (`bubbleId:<id>:*` >= 1) | 594 (268 subagents) | **57** (0 subagents) | 651 | Chats confirmed to have message rows |
| **Unclear** (no `bubbleId`, `composerData` > 4,096 B or `agent-transcripts` filename) | 1 (1 subagent) | **75** (0 subagents) | 76 | May hold inline messages; kept out of "empty" |
| **Empty** (header-only or draft shell <= 4,096 B) | 0 | 474 | 474 | Not counted as chats |
| **All IDs** | 595 | 606 | 1,201 | |

Why 4,096 bytes for `unclear`: in `state.vscdb`, no-bubble `composerData` rows cluster between 1 and 3,500 bytes (420 empty draft JSON shells), drop to 3 rows between 3,501 and 4,096 bytes, and rise again above 4,096 bytes (69 rows up to 211,646 bytes).

### Duplicate data and message comparison

- **Overlapping session files:** 5.56 GB of Grok Build `session.sqlite` files belong to the 595 shared IDs.
- **Matching `agentKv:blob:*` rows:** 290,052 shared keys had identical byte lengths in both stores (**4.24 GB** in each store, 0 length mismatches). Hashing 5,001 evenly spaced keys in-process (printing match counts only) confirmed 5,001 of 5,001 matched SHA-256 identically in both stores and matched the 64-hex digest in the key name.
- **Per-chat message count comparison:** Grok Build `session.sqlite` files contain 0 `bubbleId:` rows (they use `agentKv` and `agentHost` keys), so per-chat message counts could not be compared across stores for any of the 595 shared IDs.

## What you can safely do today

- **Check your own machine first:** run `deadweights` (or `deadweights --all`). It never modifies `state.vscdb` or Grok Build sessions.
- **Keep `state.vscdb`.** There is no safe vendor tool to remove the migrated double copy yet.
- **Inside Cursor (optional):** `Developer: GC Agent KV Blobs` removes unused KV blobs only (lossless, needs roughly 2x the database size in free disk space). `Delete Old Chats` permanently deletes selected chats.
