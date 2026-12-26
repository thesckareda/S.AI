#!/usr/bin/env node
// From a clone this runs the TypeScript directly. Node won't strip types inside
// node_modules, so an installed copy runs the built JavaScript.
import { sep } from "node:path";

// Node's SQLite works fine; its "experimental" notice on every run is just noise.
process.removeAllListeners("warning");
process.on("warning", (w) => {
  if (!(w.name === "ExperimentalWarning" && /SQLite/.test(w.message))) process.stderr.write(`${w.stack ?? w.message}\n`);
});

const installed = import.meta.dirname.includes(`${sep}node_modules${sep}`);
const { main } = await import(installed ? "../dist/cli.js" : "../src/cli.ts");

main(process.argv.slice(2)).then(
  (code) => (process.exitCode = code),
  (err) => {
    process.stderr.write(`sai: ${err.message}\n`);
    process.exitCode = 1;
  },
);
