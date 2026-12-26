#!/usr/bin/env node
import { main } from "../src/cli.ts";

main(process.argv.slice(2)).then(
  (code) => (process.exitCode = code),
  (err) => {
    process.stderr.write(`sai: ${err.message}\n`);
    process.exitCode = 1;
  },
);
