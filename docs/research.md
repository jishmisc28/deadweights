# Should this exist?

Research done 25 December 2026, before and during the build, and refreshed the same day before release. **Method:** the original 15 projects were cloned and their source read. The refresh re-read GitHub metadata, recent commits, releases and READMEs, plus source where a layout mattered. None of the tools was run, so there are no head-to-head test results here. Stars and dates are from GitHub on 25 December 2026. `aiclean` was judged from its npm page alone.

## Verdict: yes, narrowly

The brief assumed an open field. It is crowded, and most of it is recent. Every single feature here already exists in some project. What was not found is one free tool that has all of these together:

1. Models, agent storage **and** processes in one report.
2. Savings measured from unshared disk blocks, not file sizes.
3. Clone-based dedupe with a full hash **and** an undo that is journaled and free.
4. `npx`, with no toolchain and no background service.

That is a gap in packaging and trust, not in technology. It can be closed by any of the projects below. `modelstore` now picks clones or hard links per volume and supports Windows, but it still has no agents or processes, no prebuilt release and installs with `cargo`. If it shipped prebuilt binaries and added agent storage, most of the reason for deadweights would be gone.

## The field

| Project | Licence | Covers | Dedupe | Undo | Why it does not replace this |
|---|---|---|---|---|---|
| [modelstore](https://github.com/Piyush-pushkar02/modelstore) (0 stars, pushed 7 Dec) | MIT | Models | Clone or hard link chosen per volume; full BLAKE3; journal | Yes | **Strongest on models.** Content detection across home, shared store, Windows. No agents or processes; no release, installs with Rust `cargo` |
| [unclog](https://github.com/NiharRan/unclog) (5 stars, pushed 29 Oct) | MIT | Models, agents, processes, Docker | None | Restore from Trash | **Closest in scope.** Added Trash restore and process kill; no dedupe, and its `size.go` uses apparent size and counts hard links twice |
| [modelfs](https://github.com/theGlenn/modelfs) (1 star, pushed 1 Nov) | Apache-2.0 or MIT | Models | APFS clone | Yes | Mac only; no agents or processes. Now has a notarized Mac app, Homebrew cask, folder discovery and model removal |
| [dedupd](https://github.com/descoped/dedupd) (0 stars, pushed 22 Dec; v0.11.0) | MIT | Models (HF, ModelScope, Ollama, LM Studio, Bionic) | APFS clone into a store | Removal flows | Needs macOS 26 on Apple silicon, a daemon or notarized app; no agents or processes |
| [aiclean](https://www.pkgstats.com/pkg:aiclean) (npm 3.0.0) | MIT | 50+ tools | Hard link, paid tier | Snapshots, paid tier | Dedupe and rollback are listed as Pro |
| [agent-sweep](https://github.com/hiyufan/agent-sweep) (0 stars, pushed 22 Oct; npm `agent-sweeper`) | MIT | Agents, MCP processes | None | None | No models |
| [agent-sweep](https://github.com/outerarc-ai/agent-sweep) (another project, 0 stars) | Apache-2.0 | Agents | None | From trash | No models or processes |
| [agentsweep](https://github.com/patkusch/agentsweep) (0 stars, pushed 19 Dec) | MIT | Agents, model folders | None | From trash | No dedupe |
| [tsumon/agent-sweep](https://github.com/tsumon/agent-sweep) (0 stars, pushed 15 Dec) | No standard licence | Agents | None | Finder recovery | Tauri desktop app and CLI; no models |
| [ai-model-scanner](https://github.com/MichaelWeed/ai-model-scanner) (2 stars, pushed 25 May) | MIT | Models | Finds and deletes duplicates | None | Deletes instead of sharing |
| [model-reclaim](https://github.com/scorpioboyznex/model-reclaim) (0 stars, pushed 14 Dec) | MIT | Models | Reports | None | Read-only; `--fast` samples files and labels the result estimated |
| [weights-ledger](https://github.com/zhangyuanyang3217/weights-ledger) (0 stars, pushed 19 Dec; 0.2.0) | MIT | Models | Reports | None | Read-only; compares three 64 KiB samples unless `--full-hash`; added CSV and HTML export |
| [leftovers](https://github.com/arpwal/leftovers) (12 stars, pushed 2 Dec) | MIT | Agents, apps, processes | None | Not checked | Mac menu-bar app and Claude Code plugin; no model dedupe |
| [lmm](https://github.com/holotherapper/lmm) (20 stars, pushed 21 May) | Apache-2.0 or MIT | Models | Symlinks to one store | Not checked | A model manager |
| [Mole](https://github.com/tw93/Mole) (79,013 stars, pushed 25 Dec) | **GPL-3.0** | Whole Mac | None found | Partly | General cleaner; reports model folders, protects them |
| [unbloat](https://github.com/ljinkai/unbloat) (2 stars, pushed 24 Dec) | MIT | Models, AI clients, dev caches | None | Trash | Tauri app. Measures physical blocks and hard links; moves to Trash, has report cards. No clone dedupe or journaled undo |
| [void](https://github.com/eladbash/void) (3 stars, pushed 24 Dec) | MIT | Models, agents, 15 ecosystems | None | Trash and clean record | Rust app, CLI and MCP server. Deletes or trashes; no clone dedupe or undo |
| [sweeprs](https://github.com/salamaashoush/sweeprs) (4 stars, pushed 23 Dec) | No licence file seen | Models, agents, dev caches | XXH3 opt-in | None | Rust TUI and CLI. Allocated-block aware, but deletes and has no undo |
| [model-cache-cleaner](https://github.com/madhusoodhans/model-cache-cleaner) (2 stars, pushed 25 Oct) | MIT | Models, AI tools | Finds byte-identical duplicates | Trash | Claude skill and Python scripts. Lists duplicate files but does not replace them; no undo beyond Trash |
| [freedisk.space](https://github.com/freediskspace/freediskspace) (v0.6.0, 20 Dec 2026) | Open source | Whole disk + AI apps (Claude, Codex, Cursor) | General duplicate finder | Trash / Put Back | **Strongest GUI disk report.** Native Mac SwiftUI + Windows .NET 10 app with per-session Claude/Codex map, `Hide titles`, and Trash/Put Back for Claude chats. Checked source (`Sources/DiskMapCore/ai-apps.json`): lists `formerNames: ["Grok Build"]` on Cursor, but **does not scan `~/.grok/agent-host-daemon/`**, **does not detect Cursor/Grok Build double storage**, does not compact SQLite databases, does not shrink sessions on APFS, does not split superseded extension versions via `extensions.json`, and does not clone-dedupe local AI models |

Also seen: Scour, lysosome, dehoard, diskforge, agent-gc, zclean, llm-doctor (its repository would not clone), and commercial cleaners such as Tidemark and Diskmate. `aiclean` was not re-tested in this refresh.

## What that means for adoption

Several of these are good, and the ones with a star count checked here had between 0 and 79,013. Being correct has not been enough to get noticed. Mole shows there is demand for cleaning a Mac, not for this niche. Two things could differ here: a one-line trial, and a number people want to compare. Neither is proven.

The refresh also showed a concrete way to lose before a user sees any of that: miss the folder where their models live. Model-cache-cleaner verified on a real Mac that newer local apps keep models in `~/.omlx/models`, `~/.mtplx/models`, `~/.mlx-serve`, a Private LLM container and the Google AI Edge Gallery folder; dedupd added ModelScope's cache in v0.11.0. deadweights found none of those.

## The one improvement built in this pass

**Cover the newer Mac model apps and ModelScope, so the first scan finds the user's models wherever they keep them.** Added roots for oMLX, MTPLX, mlx-serve, Private LLM and Google AI Edge Gallery, and a ModelScope reader for the current `models/<org>--<name>/snapshots/` layout, the older `models/<org>/<name___>/` and `hub/models/` layouts, and `MODELSCOPE_CACHE`/`MS_CACHE_HOME`. This is the improvement most likely to make people switch because deadweights' advantage is one command combining models, agents, processes, measured savings and undo. A user whose main store is missing sees none of that and tries a competitor instead. Fixtures and regression tests cover each layout; none of these apps is installed on this Mac, so real installations are unproven.

## Reuse

| Option | Decision |
|---|---|
| Wrap `modelstore` or `modelfs` | No. Both are Rust; `npx` would need a prebuilt binary for each platform, built and signed by us |
| Fork `unclog` | No. No dedupe, sizes would need replacing, and Go has the same `npx` problem |
| Reuse method and path knowledge from MIT and Apache-2.0 projects | **Yes**, credited file by file in [NOTICE.md](../NOTICE.md) |
| Use anything from Mole | No. GPL-3.0 does not fit an MIT package |

## Name

`deadweights`: model weights that do nothing. On 25 December 2026 the npm registry returned a client error for that name, the same answer it gave for a made-up name, so it looks free. `deadweight` (singular) is a task runner last published in 2016. npm can still refuse a name it finds too similar, so confirm with `npm view deadweights` before announcing it. No trademark search was done.

## Risks

| Risk | Likelihood | Effect | Answer |
|---|---|---|---|
| A bug loses a model | Low | Severe | Atomic swap, full hash of the replacement, journal, crash tests, no silent deletes |
| macOS behaves differently from its documentation | **Medium** | High | Unproven steps fail closed; validation script; status notice in the README |
| Apple removes Perl | Medium, later | Clones and sizes stop on Mac | Falls back to "could not be measured" and offers nothing; clone has a second route |
| An app moves its folders | High | Missed models | Folder list is data; `--path` |
| Lost in a crowded field | **High** | No adoption | Say plainly what is different; point to better fits |
| An app dislikes a replaced file | Low | A reload or re-download | Same path, bytes, mode and times; open files are skipped |
