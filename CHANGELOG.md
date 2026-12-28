# Changelog

## 0.1.0 (unreleased)

First version: scan, reclaim, undo, purge, history, ps and stop, for macOS and Linux.

Known gaps: reclaim, undo and purge have not been run on real model files yet (on one Apple Silicon Mac, one approved idle cache and one approved old Claude Code session were tested; other destructive tests used generated fixtures); `shrink` supports only Claude Code and Codex sessions on APFS and macOS may decline incompressible files; no Windows support; compressed btrfs files are not measured, so their duplicates are never offered.
