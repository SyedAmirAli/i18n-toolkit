#!/usr/bin/env node
// Thin wrapper so the package can be linked globally (`npm link`) and the
// command `translation-extractor` invoked from any directory. The wrapper
// shells out to `tsx` against the in-package src/index.ts.

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const entry = resolve(here, "..", "src", "index.ts");
const tsx = resolve(here, "..", "node_modules", ".bin", "tsx");

const child = spawn(tsx, [entry, ...process.argv.slice(2)], {
    stdio: "inherit",
    env: process.env,
});

child.on("exit", (code = 0, signal = null) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code);
});
