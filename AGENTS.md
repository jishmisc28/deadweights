# Handover: you own this project now

You are taking over `deadweights`, a finished but unreleased CLI. It shows what local AI models, coding agents and leftover processes cost a machine, and recovers the space with undo. Everything you need is in this repository. You have no access to the conversation that produced it.

**Goal:** proven on this Mac, reviewed, recorded and ready to publish, with only the owner's approvals left.

## Where it stands

| Area | State |
|---|---|
| Scan, reclaim, undo, purge, history, ps, stop | Working |
| Linux (ext4, btrfs) | Tested: 2,500 random rounds, 16 crash points, full disk, racing writer |
| **macOS** | **Never run.** Clone, unshared-size, `lsof`, `ps` and `touch` paths were written from documentation |
| Review | Two passes by an AI reviewer. The fixes after the second pass were never re-reviewed |
| Real model collections | Never tested; the largest test was 2.6 GB |
| Published | Nothing: no GitHub repository, no npm package |

Read in this order: `README.md`, `docs/design.md`, `docs/testing.md`, `docs/safety-review.md`, then `src/apply.js`. `docs/research.md` covers competitors.

## Work queue

Keep progress in `STATUS.md` (create it): what is done, the evidence, what is next, and questions for the owner. Update it and commit after every item, so that a new session can continue from it.

1. **Prove it on this Mac.** Run `bash scripts/validate-mac.sh`. It works inside a temporary disk image. Fix every failure at its cause, add a test, and run it again until it passes.
2. **Review the last fixes.** Read `settle()`, `swapIn()`, `recover()`, undo and purge in `src/apply.js` as an attacker. Reproduce any data-loss case on a fixture before fixing it.
3. **Scan the real machine, read-only.** `node bin/deadweights.js --json`. Compare model stores with what is really installed (`ollama list`, LM Studio, Hugging Face), and sizes with `du`. Time the first and repeat scans; a repeat scan should take under 60 seconds. Fix wrong or missing results.
4. **Record the evidence.** Update `docs/testing.md` and the README status notice with what was measured, and nothing more. Record a video of a scan, reclaim and undo on a fixture on this Mac. `scripts/record-demo.py` does this; it needs Pillow and ffmpeg, and its font names are Linux ones, so adjust them.
5. **Check demand and difference.** Refresh `docs/research.md`: competitors move weekly. Say plainly if one of them now makes this project redundant. Otherwise propose the one improvement most likely to make people switch, and build it if it fits the rules below.
6. **Prepare the release.** CI green on the private repository, `npm pack` installed into an empty folder and used, name checked with `npm view deadweights`, launch kit updated with this Mac's real numbers.
7. **Stop and ask** for the approvals below, in one message, with the evidence.

## How to work

Loop on each item: do it, test it, try to break it, fix it, record the evidence, commit, and take the next one. Do not wait for the owner between items. If something needs an approval, write it in `STATUS.md` and carry on with what does not. If the same problem survives three different attempts, record what you tried and move on.

Use the most capable model you have only for `src/apply.js`, `src/journal.js`, `helper/fsprobe.pl` and safety review. Give mechanical work (docs, formatting, running tests, lookups) to a less capable model, never the most capable one. Stay within your own model family. Use high effort at most, never extra-high.

Keep it lean: no runtime dependencies, no build step, no new documents beyond `STATUS.md` unless the owner asks.

## Rules that do not bend

1. **Ask the owner before each of these:** running `reclaim`, `undo` or `purge` on real files; stopping a real process; making the repository public; publishing to npm; posting or contacting anyone; spending money.
2. Test destructive code only on folders made by `scripts/fixture.js` or in the validation disk image, with `HOME` and `DEADWEIGHTS_HOME` both pointing there.
3. Never weaken, skip or delete a test to make it pass.
4. Never claim a duplicate without a full hash, or a saving the filesystem did not confirm.
5. The scan opens Cursor `state.vscdb` and Grok Build `session.sqlite` read-only for chat IDs, key names, row counts, and lengths, reads 100-byte SQLite headers for free pages, and reads IDE `extensions.json`/`storage.json`/`argv.json` for profile checks. It never opens chat transcript files or reads titles or message text. `shrink` may read the bytes of files the person chose, only to compress and hash them; never parse, print or store their contents. Credentials and command lines are never opened, printed or stored.
6. Never write "tested" for something that was not run. Say what is unproven.
7. Hacker News does not allow AI-written text. Prepare facts for the owner; do not write that post.

## Commands

```
npm test                                   # safe: uses temporary folders
node test/fuzz.js 25                       # random apply and undo rounds (slow on macOS)
bash scripts/validate-mac.sh               # the Mac check
node bin/deadweights.js                    # read-only scan of this machine
node scripts/fixture.js /tmp/fake          # a fake home folder to experiment on
HOME=/tmp/fake DEADWEIGHTS_HOME=/tmp/fake/.dw node bin/deadweights.js reclaim
```
