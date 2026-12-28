# Other tools

Comparison refreshed on 25 December 2026 from public GitHub repositories, release notes, and source code (none of these tools were benchmarked head-to-head). Several of these may fit your workflow better than `deadweights`.

| Project | Licence | Covers | Dedupe | Undo | Best fit |
|---|---|---|---|---|---|
| [modelstore](https://github.com/Piyush-pushkar02/modelstore) | MIT | Models | Clone or hard link per volume; full BLAKE3; journal | Yes | Strongest models-only tool; includes Windows support (installs with Rust `cargo`) |
| [unclog](https://github.com/NiharRan/unclog) | MIT | Models, agents, processes, Docker | None | Trash restore | Broad cleanup including Docker and package caches; no model dedupe |
| [modelfs](https://github.com/theGlenn/modelfs) | Apache-2.0 / MIT | Models | APFS clone | Yes | macOS menu-bar app and Homebrew cask for local models |
| [dedupd](https://github.com/descoped/dedupd) | MIT | Models (HF, ModelScope, Ollama, LM Studio) | APFS clone | Removal flows | macOS 26 Apple Silicon background daemon/app for models |
| [freedisk.space](https://github.com/freediskspace/freediskspace) | Open source | Whole disk + AI apps | General duplicate finder | Trash / Put Back | Native Mac SwiftUI and Windows GUI disk map; does not scan `~/.grok/agent-host-daemon/`, detect Cursor/Grok double storage, compact SQLite, or clone-dedupe models |
| [Mole](https://github.com/tw93/Mole) | GPL-3.0 | Whole Mac | None | Partly | General macOS cleaner; protects model folders |
| [unbloat](https://github.com/ljinkai/unbloat) | MIT | Models, AI clients, dev caches | None | Trash | Tauri desktop app with physical-block sizing |
| [void](https://github.com/eladbash/void) | MIT | Models, agents, 15 ecosystems | None | Trash | Rust CLI/app and MCP server; deletes or trashes |
| [sweeprs](https://github.com/salamaashoush/sweeprs) | Unspecified | Models, agents, dev caches | XXH3 opt-in | None | Rust TUI/CLI with allocated-block sizing |
| [model-cache-cleaner](https://github.com/madhusoodhans/model-cache-cleaner) | MIT | Models, AI tools | Reports duplicates | Trash | Claude skill and Python scripts |
| [weights-ledger](https://github.com/zhangyuanyang3217/weights-ledger) | MIT | Models | Reports | None | Read-only model inventory with CSV/HTML export |
| [leftovers](https://github.com/arpwal/leftovers) | MIT | Agents, apps, processes | None | Not checked | macOS menu-bar app and Claude Code plugin |

## Where `deadweights` differs

- Combines coding-agent storage, local AI models, Cursor / Grok Build double-storage checks, SQLite compaction, APFS session shrinking, and running AI processes in one CLI.
- Measures unshared physical blocks instead of apparent file sizes.
- Runs via `npx` with zero runtime dependencies and no background daemon.
- Uses a flushed journal for every reclaim, compact, and shrink so changes can be undone until you run `purge`.
