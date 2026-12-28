# Adversarial safety review

> Two passes by an independent AI reviewer that did not write the code, kept as delivered below. **No person has reviewed the code yet.** The status table summarizes all 30 findings (1 to 24 from pass 1, N1 to N6 from pass 2), what was fixed vs. accepted, and which ones have automated regression tests.

## Status summary (all 30 findings)

| # | Finding | Status | Regression test |
|---|---|---|---|
| 1 | Recovery overwrites edits made after a crash | Fixed | `test/reclaim.test.js` (`an edit made after a crash and before recovery is kept`) |
| 2 | Undo discards a write landing just before rename | Fixed | `test/reclaim.test.js` (`files edited after the reclaim keep the edit when undone`) |
| 3 | Dedupe overwrites a file replaced right before rename | Partly fixed (check-to-rename microsecond race accepted; earlier replacement fixed in N3) | `test/reclaim.test.js` (`a file put in place while the new copy is verified is kept with nothing left behind`) |
| 4 | Purge deletes an item it never listed | Fixed | No dedicated test (verified in pass 2 reproduction) |
| 5 | Purge deletes a complete model filed as unfinished | Fixed | `test/reclaim.test.js` (`an unfinished download that is really a whole model is not purged`) |
| 6 | macOS open-file check (`lsof`) path-only / truncation flaws | Fixed (verified on macOS APFS in `scripts/validate-mac.sh`) | `test/reclaim.test.js` (`a file held open by another program is left alone`) |
| 7 | Interrupted purge reported as undone | Fixed | `test/reclaim.test.js` (`a purge killed midway is never reported as undone`) |
| 8 | File swapped during quarantine cannot be undone | Fixed | No dedicated test (verified in pass 2 reproduction) |
| 9 | `undo` ignores interrupted run and undoes older one | Fixed (completed in N5) | `test/reclaim.test.js` (`undo after an interrupted run does not reverse an older one`) |
| 10 | Hard-link undo loses extended attributes | Fixed | `test/reclaim.test.js` (`apply then undo restores contents, modes, owners, times and links`) |
| 11 | Hard-linked item promises undo after write / auto-hardlink | Fixed | `test/double.test.js` (`first screen handles non-clone volumes, --hardlink wording...`) |
| 12 | Recovery while volume absent abandons backup | Fixed | No dedicated test (verified in pass 2 reproduction) |
| 13 | Quarantine undo fails where hard links are unsupported | Fixed | No dedicated test (verified in pass 2 reproduction via EPERM injection) |
| 14 | Damaged journal line hides quarantined data | Fixed | `test/reclaim.test.js` (`a damaged journal line is ignored, never acted on`; `quarantined data whose journal is lost is still reported`) |
| 15 | Ollama `manifests-v2` blobs reported as unreferenced | Fixed (completed in N6) | `test/reclaim.test.js` (`Ollama models named only in manifests-v2, through links and lists, count as installed`) |
| 16 | "Unused for 14 days" mtime check and running `npx` MCP servers | Fixed | `test/reclaim.test.js` (`the npx cache of a running server is not offered`) |
| 17 | Agent caches offered when process list unavailable; interpreter flags | Fixed | `test/unit.test.js` (`interpreter options do not hide an agent`) |
| 18 | `.aria2` alone, shared quarantine size message, XFS without reflink | `.aria2` & size message fixed; XFS without reflink accepted | `test/reclaim.test.js` (`an aria2 download in progress is one unfinished item, model file included`); no dedicated test for size message/XFS |
| 19 | Two writers can hold the lock (stale-lock rename race) | Fixed | `test/reclaim.test.js` (`a second writer is refused while one is running, and a dead lock is taken over`) |
| 20 | Empty lock file blocks tool ("pid 0") | Fixed | No dedicated test (verified in pass 2 reproduction) |
| 21 | Normal user cannot see files held open by root or another user | Accepted (documented limitation; warns user) | No dedicated test |
| 22 | Running once as root with user's `HOME` breaks later runs | Fixed | No dedicated test (verified in pass 2 reproduction) |
| 23 | Two `DEADWEIGHTS_HOME` folders do not exclude each other | Accepted (tmp unlinked after rename) | No dedicated test |
| 24 | LM Studio `settings.json` non-string `downloadsFolder` crashes scan | Fixed | No dedicated test (verified in pass 2 reproduction) |
| N1 | Interrupted hard-link undo replaces restored file with edited keeper | Fixed | `test/reclaim.test.js` (`a hard-link undo killed midway keeps the restored copy when the kept file is edited`; `...on any filesystem`) |
| N2 | Reboot/remount changing device number breaks quarantine undo/purge | Fixed | `test/reclaim.test.js` (`undo works when the disk has a new device number after a restart`) |
| N3 | Target replaced during verification leaves hidden `.new`/`.orig` files | Fixed | `test/reclaim.test.js` (`a file put in place while the new copy is verified is kept with nothing left behind`; `...while undo copies...`) |
| N4 | "Both versions are kept" printed then backup deleted in narrow race | Fixed | No dedicated test (fixed by carrying first settle result on error) |
| N5 | `undo` with no ID reverses older run after tidying interrupted run | Fixed | `test/reclaim.test.js` (`undo after an interrupted run does not reverse an older one`) |
| N6 | Ollama manifest list children without `mediaType` not followed | Fixed | `test/reclaim.test.js` (`Ollama models named only in manifests-v2, through links and lists, count as installed`) |

# deadweights: adversarial safety review (2026-12-25)

Reviewed: /tmp/review/deadweights (all of src/, helper/fsprobe.pl, tests). Linux, Node 22, ext4 and btrfs.
"Reproduced" = run against fixtures. "Reasoned" = read from code only; no macOS was available.
Races were made visible with `strace -e inject=rename:delay_enter=...`; the windows are real but normally short (one journal fsync).

## Data loss

### 1. Recovery overwrites edits made after a crash. Reproduced (btrfs, clone)
- Where: src/apply.js:178-184.
- Scenario: killed at `dedupe:renamed`. The path now holds the clone. The user or an app modifies it in place. The next reclaim/undo calls recover(), sees `ino == newIno` plus a backup, and renames the backup over the file.
- Evidence: wrote USEREDIT at offset 1000 after the crash, then reclaimed an unrelated item. Output "Rolled back an interrupted change"; the edit was gone and no copy remained.
- Fix: put size and mtimeNs of the new file in the `ready` record. In recover(), if the target no longer matches, leave it and keep the backup (as the "replaced by another program" branch does).

### 2. Undo can discard a write that lands just before its rename. Reproduced (delayed rename)
- Where: src/apply.js:270-274.
- Scenario: undo checks stamp and open files, fsyncs a journal record, then renames the private copy over the target. A write in that gap goes to the inode being dropped. Unlike dedupeOne, undo keeps no backup and has no post-swap check.
- Evidence: edit made after the `undoIno` record; undo printed "done"; edit gone.
- Fix: use the dedupe protocol: link target to a backup, rename, re-check backup stamp and holders, roll back on mismatch, then unlink.

### 3. Dedupe can overwrite a file that has just replaced the target. Reproduced (delayed rename)
- Where: src/apply.js:102-107.
- Scenario: another program renames a new download onto the target after the `t1` check and before `renameSync` (a journal fsync sits between). The new file is overwritten. The backup is the OLD inode, so the post-swap check passes and it is deleted too.
- Evidence: moved "NEW DOWNLOAD" onto the path after `ready`; run said "done", path held the old model, new file gone.
- Fix: re-stat the target after the journal write, immediately before rename. To close it fully use renameat2(RENAME_EXCHANGE) / renamex_np(RENAME_SWAP) and check the inode swapped out.

### 4. Purge deletes an item it never listed. Reproduced
- Where: src/cli.js:163-169 with src/apply.js:326-330.
- Scenario: runPurge lists ops in state `done`, asks, then purge() runs recover(), which promotes an interrupted quarantine to `done`, and reloads the list.
- Evidence: crash at `quarantine:moved` on item 2. `purge <id>` listed 1 item, deleted 2.
- Fix: pass the confirmed op numbers to purge() and delete only those.

### 5. Purge deletes a complete model filed as an "unfinished download". Reproduced
- Where: src/cli.js:77 (partials get no `weights`), src/apply.js:335.
- Scenario: a downloader dies after the last byte and before its final rename. The last-copy guard covers only unreferenced blobs.
- Evidence: a Hugging Face blob whose SHA-256 equals its own name, renamed to `.incomplete`, was quarantined and purged without the guard.
- Fix: at purge, hash partials whose name carries a 64-hex digest; if equal, treat as weights. For safetensors, compare header length + data offsets with file size. Otherwise say "could be complete" in the purge prompt.

### 6. macOS open-file check can pass when a file is open. Reasoned; two mechanisms checked on Linux
- Where: src/platform.js:106-115, src/apply.js:112.
- a. Matching is by path text only. With LC_ALL=C or no LANG, lsof escapes non-ASCII names (verified, lsof 4.95: `mod\xc3\xa8le.gguf`), so such a file never matches.
- b. On timeout or full buffer, spawnSync still returns partial stdout (verified: status null, ETIMEDOUT). The code accepts any output containing "\nn/", so a truncated list counts as complete.
- c. Path text also differs for a hard link's other name, a root typed in another letter case, or /System/Volumes/Data/... versus its firmlink.
- d. Post-swap check looks for the backup's name; a program that opened the original is likely still reported under the original name.
- e. That check is `openFiles()?.holder(...)`: null ("cannot tell") is treated as "not open" and the backup is deleted. This applies on Linux too.
- Fix: ask lsof for `-F pfnDi` and match device+inode; set a UTF-8 locale; return null if r.error is set or status is null; at line 112 treat null as in use.

## Fails to undo, or undo claims too much

### 7. Interrupted purge, then undo, reports a gutted folder as restored. Reproduced
- Where: src/apply.js:189-190 (also a purge that fails midway, line 337).
- Evidence: killed purge halfway through a 3001-file folder. recover() set `done`; undo printed "done", exit 0, history "1 undone"; 1503 files present.
- Fix: never return `purging` to `done`. Finish the deletion, or use a `partly purged` state that undo reports as such.

### 8. A file swapped during quarantine is moved but can never be undone. Reproduced (delayed rename)
- Where: src/apply.js:131-146, 287, 334.
- Scenario: identity is recorded at the start; tree measuring and the open-file listing follow; then rename moves whatever is at the path.
- Evidence: replaced the partial before the rename. Run said "done". Undo: "it is no longer in quarantine". Purge: "it is not in quarantine". The file sat at quarantine/<id>/1.
- Fix: after rename, compare lstat(to) with the recorded id; on mismatch move it back without overwriting and mark aborted.

### 9. `undo` ignores an interrupted run and may undo an older one. Reproduced
- Where: src/cli.js:147.
- Evidence: with only an interrupted transaction, `undo` says "Nothing to undo", recovers nothing, and the hidden `.orig` keeps its space, though scan says the next undo will tidy up. With an older completed transaction, `undo --yes` rolled back the interrupted one AND reversed the older one.
- Fix: run recover() under the lock first, then choose. If recovery did something and no id was given, report and stop. `reclaim` with nothing to reclaim should also recover.

### 10. Hard-link undo loses the target's extended attributes. Reproduced (ext4)
- Where: src/apply.js:267.
- Evidence: `user.note` on the target was gone after reclaim + undo. On Linux this includes POSIX ACLs.
- Fix: skip hard-linking when the target has xattrs the keeper lacks, or journal and restore them.

### 11. Hard-linked item cannot be undone once either name is written. Reproduced
- Where: src/cli.js:120-122. Inherent to hard links, but "Everything here can be undone" is printed regardless, and `--yes` prints no hard-link warning. Both original copies are then gone.
- Related: help says hard links need `--hardlink`; Ollama/Hugging Face pairs are hard-linked without it (src/scan.js:37, reproduced).
- Related: the target takes the keeper's mode (0644 became 0600), which can lock out a service running as another user.
- Fix: always require --hardlink, qualify the undo sentence, skip when modes differ.

### 12. Recovery while the volume is absent abandons the backup. Reproduced (folder moved away)
- Where: src/apply.js:187, src/util.js lstat (all errors become null).
- Evidence: crash at `dedupe:renamed`, folder unavailable, another run: state became `aborted`. When the folder returned, the full-size `.orig` stayed and history did not mention it.
- Fix: if the parent folder is missing or lstat fails with anything but ENOENT, leave the op pending.

### 13. Undo of a quarantined file fails where hard links are not supported. Reproduced by injecting EPERM into link()
- Where: src/apply.js:296. Quarantine uses rename and does not require a supported filesystem, so exFAT works one way only. Data stays in quarantine.
- Fix: on EPERM/ENOTSUP/EOPNOTSUPP use rename with no-replace, or refuse to quarantine there.

### 14. Damaged journal line hides quarantined data. Reproduced
- Where: src/journal.js:60, src/cli.js history/undo.
- Evidence: one changed character in an intent line: undo "Nothing to undo", history "No reclaims yet", scan silent, 832 kB still in quarantine. `damagedLines` appears only with `--json --all`.
- Fix: warn on damage in scan/history/undo and list quarantine entries no op accounts for.

## Wrong claims

### 15. Current Ollama models are reported as "Blobs no installed model refers to". Reproduced on a constructed layout
- Where: src/stores.js:47-61.
- Upstream: the Go docs for ollama/manifest v0.40.25 (Dec 2026) describe a `manifests-v2` tree whose names are symlinks to manifest blobs, with the legacy entry removed after a successful write (https://pkg.go.dev/github.com/ollama/ollama/manifest). The page also notes this package is not in the module's latest version, so check the current source. I did not run a real Ollama of that version.
- The tool reads only `manifests/`. If that folder still exists, every blob of a v2 model is offered as unreferenced; quarantining breaks the model until undo. The purge guard holds the weights if they are the last copy.
- Same root cause: a symlink inside `manifests/` (folder moved to another disk) is skipped without clearing `intact`. Reproduced: all six blobs listed. The depth-12 limit in walk() is silent too.
- Fix: read both trees, follow manifest symlinks, handle manifest lists (`manifests[]` children), count manifest blobs as referenced, and set `intact = false` for any entry skipped or not understood.

### 16. "Unused for 14 days" is measured by modification time, and npx servers are never checked. Reproduced
- Where: src/agents.js:62, 98-99; help text for --idle.
- An npx package used daily keeps its install-time mtime. `proc` is null for this entry, and Node closes source files after loading, so the open-file check does not help.
- Evidence: MCP server running from _npx (and listed by `deadweights ps`); its cache was quarantined with "done"; its next lazy require failed MODULE_NOT_FOUND.
- Fix: block _npx while any command line or cwd contains that path (compare, then drop). Say "not modified for N days".

### 17. If processes cannot be listed, agent caches are offered as if nothing were running. Reproduced via scan({processes:false})
- Where: src/scan.js:81, 117; src/procs.js:92.
- Related: `node --no-warnings .../claude-code/cli.js` is not recognised as Claude, because headOf() cuts at the first option (reproduced with classify()).
- Fix: block all agent items when `available` is false. For interpreters, match the first non-option argument.

### 18. Smaller claims
- `.aria2` control files are listed alone as "Unfinished download" (src/stores.js:8, reproduced). Purging one leaves a preallocated, incomplete model looking complete and not resumable. Fix: group with the base file, or do not offer.
- "X is in quarantine and still uses disk space" uses allocated size even when blocks are shared (src/apply.js:149). Reproduced: the plan said 0 B, the result said 2.9 MB would be freed by purge. Fix: report `item.frees`.
- XFS without reflink is assumed to clone (src/platform.js:15), so scan promises savings the run cannot deliver. Reasoned.

## Robustness

19. Two writers can hold the lock. Reproduced (delayed rename). src/journal.js:86: A reads a dead pid; B takes over; A renames away B's live lock. Fix: after rename, re-read the moved file; if it is not the dead pid, link it back and retry.
20. An empty lock file blocks the tool for good ("pid 0"). Reproduced with an empty file. src/journal.js:81: Number('') is 0 and kill(0,0) succeeds. The lock is not fsynced, so power loss can plausibly leave it empty. Fix: treat a non-positive pid as stale; fsync before link.
21. A normal user cannot see files held open by root or another user; those errors are swallowed (src/platform.js:121-134). Reproduced: root held a user-owned partial open for append; the user's run quarantined it. Fix: count unreadable pids and tell the user the check is incomplete.
22. After one run as root with the same HOME, every later normal-user command fails with EACCES, even a scan. Reproduced. Fix: chown state to the home owner, or refuse when HOME is not owned by the current uid; let scan tolerate it.
23. Two DEADWEIGHTS_HOME folders do not exclude each other. 50 simultaneous runs on one pair, both directions: no content lost, one hidden `.new` hard link left (rename between two names of one inode does nothing). Fix: after rename, unlink tmp if it still exists.
24. LM Studio settings.json with a non-string downloadsFolder crashes the scan (src/stores.js:11). Reproduced. Fix: keep strings only.

## What held up

- Shipped tests: 33/33 on btrfs, 32 pass + 1 skip on ext4. Fuzz: 150 scenarios on each, 699 duplicate claims, no false duplicate, no content lost, exact undo.
- Every named dedupe/quarantine/undo crash point keeps contents when nothing else touches the file before recovery.
- A 1-bit difference is never called a duplicate. Contents are re-hashed at apply time; the cache only affects reports.
- By reading, not a dedicated test: a clone does not depend on its keeper being kept or unchanged; an unreferenced blob may be a dedupe keeper and quarantined in one run; purge does not count another name of the same inode as a second copy.
- Quarantine then reinstall: undo never overwrites, and the original stays in quarantine. (A cache folder the tool has recreated therefore needs to be moved aside by hand before undo works.)
- Transaction ids with path traversal, a journal line edited to another path, symlinked partials, and control characters in file names were all rejected or neutralised.
- Privacy: no transcript or secret content leak found. Agent trees are only listed and sized; the journal stores top-level paths; process command lines are dropped.
- fsprobe.pl by reading, against known macOS ABI: syscall numbers (clonefileat 462, getattrlist 220, xattr 234/236/238/240), AT_FDCWD -2, the attrlist layout, the 24-byte offset of the private size, and flags look right. So do `touch -d` with fraction and Z, the `ls -ldO` / `-lde` parsing, and `mount` parsing through "/" for firmlinks. None of it was run on a Mac.

## Not tested

Real macOS, real power loss, XFS, ZFS, a real Ollama v2 store, exFAT itself, and symlink-swap attacks against a run as root.

# Second pass (v2, /tmp/review/v2/deadweights, 2026-12-25)

Shipped suites: 43/43 on btrfs, 41 pass + 2 skip on ext4. settle() was also run through 4,400 combinations: target original / original edited / new / new edited / other / missing; backup none / original / foreign; temp present or not; old or keeper edited; clone or hard link; dedupe or undo; crash after 0-3 file operations, then a second run.

## Status of findings 1-24

- Fixed, reproduction re-run: 1, 2, 4, 5, 7, 8, 10, 11, 12, 13, 14, 16, 17, 18 (aria2), 19, 20, 22, 24.
- 3: the gap left is the last lstat to rename (accepted). A replacement earlier, during hashing, is safe for the data but leaves files behind: see N3.
- 6: fixed by reading only. It now matches device+inode, rejects a partial lsof list, and fails closed after the swap. No Mac available.
- 9: partly fixed, see N5.
- 15: fixed for both trees, symlinked entries and symlinked folders. One gap: see N6.
- 18: shared-size message changed as advised, read but not re-run. XFS part accepted.
- 21, 23: accepted.

## New or remaining problems

### N1. Recovery of an interrupted hard-link undo replaces the restored file with the edited keeper. Data loss. Reproduced (ext4)
- Where: src/apply.js, settle(), the `(oldEdited || preferOld) && newUntouched` branch.
- Scenario: hard-link reclaim; undo is killed at `undo:renamed`; the target now has its own correct copy. The user edits the keeper. The backup is another link to the keeper's inode, so recovery sees "old was edited" and renames it over the target.
- Evidence: target bytes correct after the crash and after the keeper edit; wrong after recovery, link count 2 again. Those were the last original bytes. The note says "Its contents were not affected", and undo then refuses ("it was modified").
- This was the only wrong end state in the settle() sweep apart from the leftover temp files in N3; no combination dropped another program's write.
- Fix: when undoing a hard link (undoFrom had nlink > 1), an edit to the backup is not at risk, because the keeper still holds it. If the target matches `fresh`, drop the backup and return 'new', also when preferOld is set.

### N2. After a reboot or remount that changes the device number, quarantined files cannot be undone or purged. Fails to undo. Reproduced (ext4 image remounted on another loop device). Also present in v1; I missed it
- Where: src/util.js sameFile(), used in undoQuarantine, purge and settle.
- Evidence: st_dev went from 1793 to 1794. Undo: "it is no longer in quarantine". Purge: "it is not in quarantine". The file was there.
- Same cause in crash recovery: settle() returns 'both', says "changed by another program", keeps the full-size `.orig` and marks the op aborted, so nothing cleans it up.
- Device numbers are assigned at mount time on btrfs and for macOS disks, so this is likely after an ordinary reboot there (reasoned).
- Fix: for journalled identities compare inode, size and mtime, not dev. The paths are already our own names. Keep dev for checks inside one run.

### N3. A target replaced while the new copy is being verified leaves two hidden files for good. Robustness. Reproduced, no slowed syscalls
- Where: src/apply.js, swapIn() link step and settle() "backup is not the original" branch.
- Scenario: a download is renamed onto the target during hashing (minutes for large models). swapIn links the NEW file as backup, notices, and settle() returns 'both' before dropping the temp file.
- Evidence, dedupe: `.new` and `.orig` stay, state aborted. Evidence, undo: a full private `.undo` copy and `.shared` stay, and every later undo says "leftover files from an earlier run are in the way". The new download itself is safe. The message does not mention the files.
- Fix: compare lstat(target) with `before` just before linking. In settle(), if the backup is the same inode as the target, unlink backup and temp and return 'old'. Drop the temp file in every branch.

### N4. "Both versions are kept" is printed and then the backup is deleted. Data loss, narrow race. Reproduced (slowed rename and fsync)
- Where: src/apply.js, swapIn() settle(preferOld) followed by the second settle() in the catch of dedupeOne / undoDedupe.
- Scenario: a program opens the original just before the rename, and the target is replaced just after it. The first settle() returns 'both' and keeps the backup. The catch calls settle() again without preferOld; the backup is not edited yet, so it is unlinked while the program still has it open.
- Evidence: message named the `.orig` path; the file did not exist; the open descriptor showed "(deleted)".
- Fix: carry the first result on the error and do not settle twice.

### N5. `undo` with no id can still reverse an older run. Wrong action. Reproduced
- Where: src/cli.js, runUndo().
- Evidence: an older completed run, then a run killed at `dedupe:cloned`. `undo --yes` tidied the interrupted one (now aborted) and went on to reverse the older one.
- Fix: if tidying changed anything and no id was given, print what happened and stop.

### N6. Manifest list children without a mediaType are not followed. Wrong claim. Reproduced on a constructed layout
- Where: src/stores.js, readOllama() visit().
- Children are visited only when mediaType contains "manifest". Upstream docs describe list entries built from digest, runner and format; I could not confirm whether a mediaType is written.
- Evidence: with entries of only digest/runner/format, the installed model's weights and config were listed as unreferenced.
- Fix: also visit every digest found under a `manifests` array.

## Held up

settle() for clones in every combination, including a second crash at each file operation; edits to target or original after a crash; interrupted purge then undo then purge; quarantine race handed back; stale-lock race; empty lock; EPERM on link.
