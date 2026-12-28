# Launch kit

Nothing here has been posted. Post only after the Mac check passes and the package is on npm.

## Rules checked on 27 December 2026

| Place | Status | Rule, link and consequence |
|---|---|---|
| Show HN | [Read 25 Dec](https://news.ycombinator.com/showhn.html) | Must be runnable and non-trivial, with you there to answer. No asking for votes. **Text written or edited by AI is [not allowed](https://news.ycombinator.com/newsguidelines.html)**, so the facts below are for you to write from |
| dev.to | [Read 25 Dec](https://dev.to/guidelines-for-ai-assisted-articles-on-dev) | Say if AI helped. AI-assisted posts should not promote your own program, so write it yourself |
| r/opensource | Press report only | Reported to ban AI-related projects since October 2026. **Skip** |
| r/ClaudeAI | [Read 27 Dec](https://www.reddit.com/r/ClaudeAI/about/) | Rule 7 allows project posts only if clearly built with Claude/Claude Code or specifically for Claude by you, with description, how Claude helped, free to try, minimal promo, relevant flair, and OP karma > 100. Rule 6 requires homework and evidence for competitor posts. Deadweights is multi-agent, so only post if the owner meets every criterion and adds their own evidence. Rule 9: use relevant post flair |
| r/LocalLLaMA | [Read 27 Dec](https://www.reddit.com/r/LocalLLaMA/about/) | Rule 4 limits self-promotion to about 10% of content and requires affiliation disclosure. Rule 3 bans primarily LLM-generated copy. Post only as disclosed self-promotion after participating, never pasted AI text |
| r/ollama | [Read 27 Dec](https://www.reddit.com/r/ollama/about/) | Rule 1 is a 9:1 contribution ratio for promotional posts; rule 2 is respect. Use "I built this!" flair only after enough non-promotional participation; deadweights is not Ollama-specific, so lead with what it found for the owner |
| r/commandline | [Read 27 Dec](https://www.reddit.com/r/commandline/about/) | Rule 4 bans AI-generated post text/titles and requires disclosure if code is partly AI-generated. Rule 5 bans new projects under 30 days old. Rule 6 bans projects that interact with generative AIs/LLMs unless the project itself is popular, like Ollama or GGML. **Skip r/commandline** under rule 6 |
| Lobsters | **Could not be read** | Check the invite and AI rules in a browser |
| Product Hunt | Partly read | Launches can be scheduled up to 30 days ahead. Voting rules not checked |

Order: Show HN, then r/LocalLLaMA and r/ollama if their rules allow it, on different days, with a different post for each. Skip r/commandline and r/opensource.

## Facts to write from

- **Problem:** Ollama, LM Studio and Hugging Face each keep their own copy of the same model.
- **Your own numbers:** kept in the owner's private launch kit, not in this public repository. Use the real scan and shrink dry-run figures there when writing the post. Do not present generated-fixture numbers as real-machine numbers.
- **What was run on this Mac:** validation script, full tests, 200 random apply/undo rounds, 200 random shrink/undo rounds, a racing-writer check, shrink resume proofs in disposable Claude Code and Codex sessions, and a read-only scan passed on macOS 26.5.1 Apple Silicon with APFS. The recording shows scan, shrink, reclaim and undo on a generated fixture. Real-file reclaim and shrink were run only on one approved idle cache and one approved old session, with exact results in `docs/testing.md`. The launch-kit reel shows the real Mac shrink and undo without private names; the disposable resume proof is `docs/media/shrink-resume.mp4`.
- **What is different:** savings are counted from blocks only that file holds, so clones and hard links are not counted as savings. Dedupe leaves independent files at the same paths. Undo is free.
- **Tested:** 2,500 random apply-and-undo rounds on ext4 and btrfs with no byte lost; killed at 16 points.
- **Say first, before someone else does:** `modelstore` dedupes models well and supports Windows. On ext4 it needs hard links, which are opt-in. Undo needs the space back. Cache cleanup frees nothing until you purge. AI helped write the code.
- **Not claimed:** first, only, fastest, or safe on every Mac.

Title, plain and factual: *Show HN: Deadweights – see what local models and coding agents use on your disk*

## Questions to expect

| Question | Answer |
|---|---|
| Why not symlinks? | Some apps replace or reject them, and deleting the target breaks every app. A clone is an ordinary file |
| Doesn't Ollama already share layers? | Between its own models, yes. Not with LM Studio or Hugging Face |
| Why hash? Ollama's file names are hashes | A name is a claim. Bytes can rot or be edited |
| Does it read my chats? | The scan only reads sizes and dates and opens no agent file. `shrink` reads chosen session bytes only to compress and hash them, never to parse or print them. Tests trace every file opened |
| Why should I trust it? | Start with the scan, which changes nothing. Then try one file and undo it |

## Reddit draft (read the rules first, then put it in your own words)

> **I had [N] GB of the same models stored twice, so I made a tool to show it**
>
> Ollama, LM Studio and the Hugging Face cache each keep their own copy. `npx deadweights` lists the duplicates, unfinished downloads and agent caches, and changes nothing.
>
> If you want the space back, it replaces a duplicate with a copy-on-write clone after comparing every byte. Each app keeps its own file, and there is an undo.
>
> It is new and MIT licensed. AI helped write it; the tests and known limits are in the repo. If it misses a folder on your setup, that is the most useful thing you can tell me.

## Assets

`docs/media/demo.gif` (30 s), `docs/media/scan.png`, `docs/media/demo.cast`. All were recorded on this Mac against a generated folder; say so when you use them.

## Before launch

- [x] `bash scripts/validate-mac.sh` passes; update the status notice in the README
- [x] `npm view deadweights` still says the name is free
- [ ] CI is green on GitHub on the final commit
- [ ] Two or three people have tried the scan on their own machines
- [ ] Owner approvals: make the repository public, publish to npm, post anywhere
