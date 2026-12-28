#!/usr/bin/env node
import { main } from '../src/cli.js';

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (err) => {
    process.stderr.write(`deadweights: ${err?.code === 'ENOSPC' ? 'the disk is full, so it stopped before changing anything else' : err?.message ?? err}\n`);
    if (process.env.DEADWEIGHTS_DEBUG) process.stderr.write(`${err?.stack}\n`);
    process.exitCode = 1;
  },
);
