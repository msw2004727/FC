"use strict";

/**
 * 3a 刪除帳號 W12：模擬器全流程連跑驅動（顧問 §3.1818、§3.1822）。
 *
 * 執行方式（在 repo 根目錄）：
 *   node tests/emulator-w12/run-w12.js --runs 10 --out <輸出資料夾>
 *
 * - 每一次都重新啟動模擬器（Firestore＋Storage＋Auth，不起 Functions），所以每次都從空資料庫開始。
 * - 埠號見 firebase.w12.json（避開 8080／4000／9099）；專案固定 demo-acctdel-w12。
 * - 憑證隔離：CLOUDSDK_CONFIG、APPDATA、LOCALAPPDATA、XDG_CONFIG_HOME 每次都指向新建的空資料夾，
 *   GOOGLE_APPLICATION_CREDENTIALS 指向不存在的檔案；不讀 .env。
 * - 本檔不在 `npm run test:unit`／`npm run test:functions` 範圍內（測試檔放在 tests/emulator-w12/，不在 tests/unit/）。
 * - 任何一次失敗就停下，不再跑後面的次數。
 */

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..", "..");
const CONFIG = path.join(__dirname, "firebase.w12.json");
const TEST_FILE = "tests/emulator-w12/account-deletion-w12.emulator.test.js";
const PROJECT_ID = "demo-acctdel-w12";
const FIREBASE_BIN = path.join(ROOT, "node_modules", "firebase-tools", "lib", "bin", "firebase.js");
const JEST_BIN = path.join(ROOT, "node_modules", "jest", "bin", "jest.js");

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const RUNS = Number(arg("--runs", "10"));
const OUT = path.resolve(arg("--out", path.join(ROOT, "tests", "emulator-w12", "out")));
const ISO_ROOT = path.resolve(arg("--iso", path.join(OUT, "iso")));

function freshDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function isolationEnv(runDir) {
  const iso = path.join(ISO_ROOT, path.basename(runDir));
  const dirs = {
    CLOUDSDK_CONFIG: freshDir(path.join(iso, "cloudsdk")),
    APPDATA: freshDir(path.join(iso, "appdata")),
    LOCALAPPDATA: freshDir(path.join(iso, "localappdata")),
    XDG_CONFIG_HOME: freshDir(path.join(iso, "xdg")),
  };
  const missingCred = path.join(iso, "no-such-credentials.json");
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(FIREBASE_|FIRESTORE_|STORAGE_EMULATOR|GCLOUD_|GOOGLE_|GCP_)/.test(key)) delete env[key];
  }
  Object.assign(env, dirs, {
    GOOGLE_APPLICATION_CREDENTIALS: missingCred,
    CI: "true",
    NO_UPDATE_NOTIFIER: "1",
    FIREBASE_SKIP_UPDATE_CHECK: "true",
    W12_OUT: runDir,
    W12_ISOLATION_DIRS: JSON.stringify({ ...dirs, GOOGLE_APPLICATION_CREDENTIALS: missingCred }),
  });
  return { env, dirs, missingCred };
}

function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const summary = [];
  for (let i = 1; i <= RUNS; i += 1) {
    const runDir = freshDir(path.join(OUT, `run-${String(i).padStart(2, "0")}`));
    const { env, dirs, missingCred } = isolationEnv(runDir);
    const isolation = {
      ...dirs,
      GOOGLE_APPLICATION_CREDENTIALS: missingCred,
      credentialFileExists: fs.existsSync(missingCred),
      cloudsdkEmpty: fs.readdirSync(dirs.CLOUDSDK_CONFIG).length === 0,
      projectId: PROJECT_ID,
    };
    const startedAt = new Date().toISOString();
    const inner = `node "${JEST_BIN}" --runInBand --config "${path.join(ROOT, "package.json")}" --rootDir "${ROOT}" --ci "${TEST_FILE}"`;
    const result = spawnSync(process.execPath, [
      FIREBASE_BIN, "emulators:exec",
      "--config", CONFIG,
      "--only", "firestore,storage,auth",
      "--project", PROJECT_ID,
      inner,
    ], { cwd: runDir, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 30 * 60 * 1000 });
    const endedAt = new Date().toISOString();
    const log = `# run ${i}\n# started ${startedAt}\n# ended ${endedAt}\n# exit ${result.status}\n\n`
      + "## stdout\n" + (result.stdout || "") + "\n## stderr\n" + (result.stderr || "");
    fs.writeFileSync(path.join(runDir, "emulator-exec.log"), log, "utf8");
    let outcome = null;
    try {
      outcome = JSON.parse(fs.readFileSync(path.join(runDir, "result.json"), "utf8"));
    } catch (_) {
      outcome = null;
    }
    const passed = result.status === 0 && outcome !== null && outcome.passed === true;
    const row = { run: i, startedAt, endedAt, exit: result.status, passed, isolation };
    summary.push(row);
    fs.writeFileSync(path.join(OUT, "runs.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
    process.stdout.write(`run ${i}: ${passed ? "PASS" : "FAIL"} (exit ${result.status}) ${startedAt} → ${endedAt}\n`);
    if (!passed) {
      process.stdout.write(`停止：第 ${i} 次失敗，見 ${path.join(runDir, "emulator-exec.log")}\n`);
      process.exitCode = 1;
      return;
    }
  }
}

main();
