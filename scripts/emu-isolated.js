"use strict";
// Cross-platform launcher that runs Firebase emulators with private ports
// and credential isolation. Usage:
//
//   node scripts/emu-isolated.js --only <emulators> --project <demo-id> --cmd "<command>"
//                                [--tag <name>] [--port-base <n>] [--secret]
//                                [--race-log <file>] [--start-log <file>]
//
// Every option can also be provided through an environment variable
// (CLI arguments take precedence): EMU_ONLY, EMU_PROJECT, EMU_CMD,
// EMU_TAG (default "run"), EMU_PORT_BASE (default 18390), EMU_SECRET
// ("1" or "true" enables --secret), EMU_RACE_LOG, EMU_START_LOG.

const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawnSync } = require("child_process");

const repoRoot = path.resolve(__dirname, "..");

function usage() {
  process.stderr.write(
    "Usage: node scripts/emu-isolated.js --only <emulators> --project <demo-id> --cmd \"<command>\"\n" +
    "       [--tag <name>] [--port-base <n>] [--secret] [--race-log <file>] [--start-log <file>]\n"
  );
}

function pad2(n) {
  return n < 10 ? "0" + n : String(n);
}

function localTime(d) {
  return (
    d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) +
    " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds())
  );
}

// Parse CLI arguments.
const argv = process.argv.slice(2);
const opts = {};
const VALUE_FLAGS = {
  "--only": "only",
  "--project": "project",
  "--cmd": "cmd",
  "--tag": "tag",
  "--port-base": "port_base",
  "--race-log": "race_log",
  "--start-log": "start_log"
};

for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === "--secret") {
    opts.secret = true;
    continue;
  }
  if (Object.prototype.hasOwnProperty.call(VALUE_FLAGS, a)) {
    if (i + 1 >= argv.length) {
      usage();
      process.exit(2);
    }
    opts[VALUE_FLAGS[a]] = argv[i + 1];
    i += 1;
    continue;
  }
  usage();
  process.exit(2);
}

const only = opts.only !== undefined ? opts.only : process.env.EMU_ONLY;
const project = opts.project !== undefined ? opts.project : process.env.EMU_PROJECT;
const cmd = opts.cmd !== undefined ? opts.cmd : process.env.EMU_CMD;
const tag = opts.tag !== undefined ? opts.tag : (process.env.EMU_TAG || "run");
const portBaseRaw = opts.port_base !== undefined
  ? opts.port_base
  : (process.env.EMU_PORT_BASE || "18390");
const secretFlag = opts.secret === true
  || process.env.EMU_SECRET === "1"
  || process.env.EMU_SECRET === "true";
const raceLog = opts.race_log !== undefined ? opts.race_log : process.env.EMU_RACE_LOG;
const startLog = opts.start_log !== undefined ? opts.start_log : process.env.EMU_START_LOG;

if (!only || !project || !cmd) {
  usage();
  process.exit(2);
}
if (!project.startsWith("demo-")) {
  process.stderr.write("project id must start with \"demo-\"\n");
  process.exit(2);
}
if (!/^[A-Za-z0-9-]+$/.test(tag)) {
  process.stderr.write("tag must match /^[A-Za-z0-9-]+$/\n");
  process.exit(2);
}
const portBase = Number(portBaseRaw);
if (!Number.isInteger(portBase) || portBase < 1024 || portBase > 65000) {
  process.stderr.write("port base must be an integer between 1024 and 65000\n");
  process.exit(2);
}

const pFirestore = portBase + 1;
const pAuth = portBase + 2;
const pFunctions = portBase + 3;
const pHub = portBase + 4;
const pLogging = portBase + 5;
const pEventarc = portBase + 6;
const pTasks = portBase + 7;
const pWs = portBase + 8;

let isoDir = null;
let cfgPath = null;
let secretPath = null;
let createdSecret = false;
let createdCfg = false;
let code = 1;

try {
  // Step 1: create an isolated working folder.
  isoDir = fs.mkdtempSync(path.join(os.tmpdir(), "emu-iso-"));
  const gcloudDir = path.join(isoDir, "gcloud");
  const xdgDir = path.join(isoDir, "xdg");
  fs.mkdirSync(gcloudDir);
  fs.mkdirSync(xdgDir);
  if (fs.readdirSync(gcloudDir).length !== 0) {
    throw new Error("isolated gcloud folder is not empty");
  }
  const gacPath = path.join(isoDir, "does-not-exist.json");
  if (fs.existsSync(gacPath)) {
    throw new Error("isolated credentials placeholder should not exist");
  }

  try {
    // Step 2: write the temporary firebase config file next to the repo root.
    const cfgName = "firebase.emu-" + tag + ".json";
    cfgPath = path.join(repoRoot, cfgName);
    if (fs.existsSync(cfgPath)) {
      throw new Error("temporary config already exists: " + cfgName);
    }
    const baseRaw = fs.readFileSync(path.join(repoRoot, "firebase.json"), "utf8");
    const baseCfg = JSON.parse(baseRaw);
    const cfg = {};
    if (baseCfg.functions !== undefined) cfg.functions = baseCfg.functions;
    if (baseCfg.firestore !== undefined) cfg.firestore = baseCfg.firestore;
    cfg.emulators = {
      firestore: { host: "127.0.0.1", port: pFirestore, websocketPort: pWs },
      auth: { host: "127.0.0.1", port: pAuth },
      functions: { host: "127.0.0.1", port: pFunctions },
      hub: { host: "127.0.0.1", port: pHub },
      logging: { host: "127.0.0.1", port: pLogging },
      eventarc: { host: "127.0.0.1", port: pEventarc },
      tasks: { host: "127.0.0.1", port: pTasks },
      ui: { enabled: false },
      singleProjectMode: true
    };
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
    createdCfg = true;

    // Step 3: optionally write a placeholder secret file for emulator use.
    if (secretFlag) {
      const functionsDir = path.join(repoRoot, "functions");
      secretPath = path.join(functionsDir, ".secret.local");
      if (fs.existsSync(secretPath)) {
        throw new Error(".secret.local already exists");
      }
      const names = new Set();
      const pattern = /defineSecret\(\s*["']([A-Z0-9_]+)["']\s*\)/g;
      for (const entry of fs.readdirSync(functionsDir)) {
        if (!entry.endsWith(".js")) continue;
        const full = path.join(functionsDir, entry);
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        const src = fs.readFileSync(full, "utf8");
        let m;
        pattern.lastIndex = 0;
        while ((m = pattern.exec(src)) !== null) {
          names.add(m[1]);
        }
      }
      const sortedNames = Array.from(names).sort();
      const token = crypto.randomBytes(8).toString("hex");
      const lines = sortedNames.map((n) => n + "=emulator-placeholder-" + token);
      fs.writeFileSync(secretPath, lines.join("\n") + "\n", "utf8");
      createdSecret = true;
    }

    // Step 4: build the child process environment.
    const env = { ...process.env };
    env.CLOUDSDK_CONFIG = gcloudDir;
    env.GOOGLE_APPLICATION_CREDENTIALS = gacPath;
    env.XDG_CONFIG_HOME = xdgDir;
    env.CI = "true";
    env.NO_UPDATE_NOTIFIER = "1";
    env.FIREBASE_SKIP_UPDATE_CHECK = "true";
    env.MODERATION_EMU_FUNCTIONS_ORIGIN = "http://127.0.0.1:" + pFunctions;
    if (!env.FUNCTIONS_DISCOVERY_TIMEOUT) env.FUNCTIONS_DISCOVERY_TIMEOUT = "120";
    if (raceLog) env.MODERATION_EMU_RACE_LOG = path.resolve(raceLog);
    delete env.FIRESTORE_EMULATOR_HOST;
    delete env.FIREBASE_AUTH_EMULATOR_HOST;
    delete env.FIREBASE_STORAGE_EMULATOR_HOST;
    delete env.FIREBASE_TOKEN;
    delete env.GOOGLE_CLOUD_PROJECT;
    delete env.GCLOUD_PROJECT;

    // Step 5: start log line.
    const startLine =
      "[emu-isolated] " + localTime(new Date()) + " start" +
      " tag=" + tag +
      " only=" + only +
      " project=" + project +
      " secret=" + String(secretFlag) +
      " isolation=on CLOUDSDK_CONFIG=empty-temp" +
      " GOOGLE_APPLICATION_CREDENTIALS=nonexistent" +
      " XDG_CONFIG_HOME=empty-temp" +
      " ports=" + pFirestore + "-" + pWs;
    console.log(startLine);
    if (startLog) fs.appendFileSync(startLog, startLine + "\n", "utf8");

    // Step 6: invoke the Firebase CLI through emulators:exec.
    const firebaseBin = require.resolve("firebase-tools/lib/bin/firebase.js", { paths: [repoRoot] });
    const r = spawnSync(
      process.execPath,
      [firebaseBin, "emulators:exec", "--config", cfgName, "--only", only, "--project", project, cmd],
      { cwd: repoRoot, env, stdio: "inherit" }
    );
    code = typeof r.status === "number" ? r.status : 1;
  } finally {
    // Clean up temporary artifacts.
    if (createdCfg && fs.existsSync(cfgPath)) {
      try { fs.rmSync(cfgPath); } catch (_) { /* ignore */ }
    }
    if (createdSecret && secretPath && fs.existsSync(secretPath)) {
      try { fs.rmSync(secretPath); } catch (_) { /* ignore */ }
    }
    if (isoDir && fs.existsSync(isoDir)) {
      try { fs.rmSync(isoDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    }
  }

  // Step 7: end log line describing the final cleanup state.
  const cfgRemoved = !createdCfg || !fs.existsSync(cfgPath);
  let secretRemoved;
  if (!secretFlag) {
    secretRemoved = "n/a";
  } else {
    secretRemoved = (!secretPath || !fs.existsSync(secretPath)) ? "true" : "false";
  }
  const isoRemoved = !isoDir || !fs.existsSync(isoDir);
  const endLine =
    "[emu-isolated] " + localTime(new Date()) + " end" +
    " tag=" + tag +
    " exit=" + code +
    " cfgRemoved=" + String(cfgRemoved) +
    " secretRemoved=" + secretRemoved +
    " isolationRemoved=" + String(isoRemoved);
  console.log(endLine);
  if (startLog) fs.appendFileSync(startLog, endLine + "\n", "utf8");
} catch (err) {
  if (isoDir && fs.existsSync(isoDir)) {
    try { fs.rmSync(isoDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
  const msg = err && err.message ? err.message : String(err);
  process.stderr.write("[emu-isolated] error: " + msg + "\n");
  process.exit(1);
}

process.exit(code);
