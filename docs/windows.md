# Windows

Not supported in 0.1. The program exits with a message on Windows and does nothing else.

WSL 2 works as Linux for files inside the Linux filesystem. Its ext4 disk cannot clone, so duplicates there need `--hardlink`. Folders under `/mnt/c` are reported but not changed.

What native support needs, in order:

1. **Read-only scan.** Paths under `%USERPROFILE%`, `%APPDATA%` and `%LOCALAPPDATA%`; file ids and allocated sizes; process list and ports.
2. **Quarantine and undo.** Checking for open files through the Restart Manager; flushing renames, since folders cannot be fsynced.
3. **Replacing duplicates.** Block cloning on ReFS and Dev Drive; hard links between content-addressed blobs on NTFS.

[modelstore](https://github.com/Piyush-pushkar02/modelstore) already describes an approach to step 3 and is worth using on Windows today.
