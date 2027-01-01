# Windows

**Read-only scan is supported starting in 0.3.0.** `npx deadweights`, `deadweights --all`, `deadweights --json`, and `deadweights --share` scan Windows paths under `%USERPROFILE%`, `%APPDATA%`, and `%LOCALAPPDATA%` (including Cursor, VS Code, Windsurf, Claude Code, Codex, Grok Build, Ollama, LM Studio, and Hugging Face) and report sizes, duplicate models, Cursor `state.vscdb.backup`, and Cursor / Grok Build double storage without changing any file.

Destructive commands (`reclaim`, `compact`, `shrink`, `undo`, `purge`, `stop`) refuse cleanly on Windows for now and require macOS or Linux.

WSL 2 works as Linux for files inside the Linux filesystem. Its ext4 disk cannot clone, so duplicates there need `--hardlink`. Folders under `/mnt/c` are reported but not changed.

What full write support on Windows still needs:

1. **Quarantine and undo:** Checking open files via the Windows Restart Manager and verifying atomic rename semantics across NTFS volumes.
2. **Replacing duplicates:** Block cloning on ReFS / Dev Drive, or hard links between content-addressed blobs on NTFS.

[modelstore](https://github.com/Piyush-pushkar02/modelstore) already supports model deduplication on Windows if you need model dedupe there today.
