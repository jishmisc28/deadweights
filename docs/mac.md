# Run it on your Mac

1. Install Node 20 or newer (`node -v` to check).
2. Unzip `deadweights-0.1.0-repo.zip` and open Terminal in that folder:

   ```
   cd ~/Downloads/deadweights
   ```

3. Check it on your Mac first. Allow up to half an hour. It uses a temporary disk image of up to 6 GB, which it removes:

   ```
   bash scripts/validate-mac.sh
   ```

   It ends with "All checks passed" or a list of what failed, and saves a report file.

4. Scan your own machine. This changes nothing:

   ```
   node bin/deadweights.js
   ```

5. If step 3 passed, try one small duplicate and undo it before doing more:

   ```
   node bin/deadweights.js reclaim
   node bin/deadweights.js undo
   ```

To use the `deadweights` command from anywhere, run `npm install -g .` in the folder. The Git history is included, so you can push it to a new repository when you are ready.

macOS may ask to let Terminal read a folder. Refusing is fine; the scan lists what it could not read.
