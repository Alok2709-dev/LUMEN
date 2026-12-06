// LUMEN 4.2 — Hinglish lyrics: lets `node --test scripts/test/` run on every Node
// LUMEN by Alok Shukla
//
// Node 20 (CI) searches the folder and runs each *.test.js file itself. Node 21+
// treats the folder argument as a module path and loads this file instead, so here
// every *.test.js file next to it is loaded (node:test runs their tests).
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const startedAsFolder = path.resolve(process.argv[1] || "") === __dirname;
if (startedAsFolder) {
  for (const name of fs.readdirSync(__dirname).sort()) {
    if (name.endsWith(".test.js")) require(path.join(__dirname, name));
  }
}
