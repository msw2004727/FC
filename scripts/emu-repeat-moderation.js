"use strict";
// Runs inside emulators:exec: moderation flows once, races N times.
// Environment variables:
//   RACE_REPEAT         - number of race runs (default 10, must be a positive integer)
//   RUN_ONLY            - all | flows | races (default all)
//   EMU_REPEAT_SUMMARY  - optional summary log file path

const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const repeatRaw = process.env.RACE_REPEAT || "10";
const repeatNum = Number(repeatRaw);
if (!Number.isInteger(repeatNum) || repeatNum <= 0) {
  process.stderr.write("[repeat] RACE_REPEAT must be a positive integer\n");
  process.exit(2);
}

const only = process.env.RUN_ONLY || "all";
if (only !== "all" && only !== "flows" && only !== "races") {
  process.stderr.write("[repeat] RUN_ONLY must be all, flows, or races\n");
  process.exit(2);
}

const summaryPath = process.env.EMU_REPEAT_SUMMARY || null;

const jestBin = path.join(path.dirname(require.resolve("jest/package.json", { paths: [process.cwd()] })), "bin", "jest.js");

function appendSummary(content) {
  if (summaryPath) fs.appendFileSync(summaryPath, content + "\n", "utf8");
}

function runJest(file, label) {
  const t0 = Date.now();
  const r = spawnSync(
    process.execPath,
    [jestBin, "--runInBand", "--ci", file],
    { stdio: "inherit", env: process.env }
  );
  const ms = Date.now() - t0;
  const status = typeof r.status === "number" ? r.status : 1;
  const content = new Date().toISOString() + " " + label + " exit=" + status + " ms=" + ms;
  console.log("[repeat] " + content);
  appendSummary(content);
  return status === 0;
}

let allOk = true;
let racesPassed = 0;
let racesFailed = 0;
const doFlows = only === "all" || only === "flows";
const doRaces = only === "all" || only === "races";

if (doFlows) {
  if (!runJest("tests/emulator-functions/moderation-flows.test.js", "flows")) {
    allOk = false;
  }
}

if (doRaces) {
  for (let i = 1; i <= repeatNum; i += 1) {
    if (runJest("tests/emulator-functions/moderation-races.test.js", "races#" + i)) {
      racesPassed += 1;
    } else {
      racesFailed += 1;
      allOk = false;
    }
  }
}

if (doRaces) {
  const summaryLine = "races passed=" + racesPassed + "/" + repeatNum + " failed=" + racesFailed;
  console.log("[repeat] " + summaryLine);
  appendSummary(summaryLine);
}

process.exit(allOk ? 0 : 1);
