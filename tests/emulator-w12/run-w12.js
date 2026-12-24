"use strict";

/**
 * 3a 刪除帳號 W12：模擬器全流程連跑驅動（顧問 §3.1818、§3.1822）。
 *
 * 執行方式（在 repo 根目錄）：
 *   node tests/emulator-w12/run-w12.js --runs 10 --out <輸出資料夾>
 *
 * - 每一次、每一組都重新啟動模擬器，所以每組都從空資料庫開始；主流程與情境案起 Firestore＋Storage＋Auth，
 *   賽事庫真觸發器另加 Functions（firebase.w12-cp.json，只載 functions-cp）。`--suites main,cases` 可只跑部分組。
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
// 每一輪依序跑四組，各自一份新模擬器（互不污染全庫快照）：主流程、單項情境案（§3.1856／§3.1860）、
// 賽事庫真觸發器（§3.1856 階段 3：Functions 模擬器只載 functions-cp 的 cp codebase，跑前先 tsc 建置 lib/）
const SUITES = [
  { name: "main", file: "tests/emulator-w12/account-deletion-w12.emulator.test.js",
    config: "firebase.w12.json", only: "firestore,storage,auth" },
  { name: "cases", file: "tests/emulator-w12/account-deletion-w12-cases.emulator.test.js",
    config: "firebase.w12.json", only: "firestore,storage,auth" },
  { name: "comment-clear", file: "tests/emulator-w12/account-deletion-w12-comment-clear.emulator.test.js",
    config: "firebase.w12.json", only: "firestore,storage,auth" },
  { name: "cp-trigger", file: "tests/emulator-w12/account-deletion-w12-cp-trigger.emulator.test.js",
    config: "firebase.w12-cp.json", only: "firestore,functions,storage,auth" },
];
const PROJECT_ID = "demo-acctdel-w12";
const FIREBASE_BIN = path.join(ROOT, "node_modules", "firebase-tools", "lib", "bin", "firebase.js");
const JEST_BIN = path.join(ROOT, "node_modules", "jest", "bin", "jest.js");
const CP_DIR = path.join(ROOT, "functions-cp");
const TSC_BIN = path.join(CP_DIR, "node_modules", "typescript", "bin", "tsc");

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const RUNS = Number(arg("--runs", "10"));
const ONLY = arg("--suites", SUITES.map((s) => s.name).join(",")).split(",");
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

function buildCp() {
  const built = spawnSync(process.execPath, [TSC_BIN, "-p", "tsconfig.json"], { cwd: CP_DIR, encoding: "utf8" });
  if (built.status !== 0) {
    process.stdout.write("functions-cp 建置失敗：\n" + (built.stdout || "") + (built.stderr || "") + "\n");
    return false;
  }
  return true;
}

function runSuite(suite, runDir, i) {
  const { env, dirs, missingCred } = isolationEnv(runDir);
  const isolation = {
    ...dirs,
    GOOGLE_APPLICATION_CREDENTIALS: missingCred,
    credentialFileExists: fs.existsSync(missingCred),
    cloudsdkEmpty: fs.readdirSync(dirs.CLOUDSDK_CONFIG).length === 0,
    projectId: PROJECT_ID,
  };
  const startedAt = new Date().toISOString();
  const inner = `node "${JEST_BIN}" --runInBand --config "${path.join(ROOT, "package.json")}" --rootDir "${ROOT}" --ci "${suite.file}"`;
  const result = spawnSync(process.execPath, [
    FIREBASE_BIN, "emulators:exec",
    "--config", path.join(__dirname, suite.config),
    "--only", suite.only,
    "--project", PROJECT_ID,
    inner,
  ], { cwd: runDir, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 30 * 60 * 1000 });
  const endedAt = new Date().toISOString();
  const log = `# run ${i} ${suite.name}\n# started ${startedAt}\n# ended ${endedAt}\n# exit ${result.status}\n\n`
    + "## stdout\n" + (result.stdout || "") + "\n## stderr\n" + (result.stderr || "");
  fs.writeFileSync(path.join(runDir, "emulator-exec.log"), log, "utf8");
  let outcome = null;
  try {
    outcome = JSON.parse(fs.readFileSync(path.join(runDir, "result.json"), "utf8"));
  } catch (_) {
    outcome = null;
  }
  const passed = result.status === 0 && outcome !== null && outcome.passed === true;
  return { suite: suite.name, startedAt, endedAt, exit: result.status, passed, isolation };
}

function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const suites = SUITES.filter((s) => ONLY.includes(s.name));
  if (suites.some((s) => s.name === "cp-trigger") && !buildCp()) {
    process.exitCode = 1;
    return;
  }
  const summary = [];
  for (let i = 1; i <= RUNS; i += 1) {
    const runRoot = freshDir(path.join(OUT, `run-${String(i).padStart(2, "0")}`));
    const rows = [];
    for (const suite of suites) {
      const runDir = freshDir(path.join(runRoot, suite.name));
      const row = runSuite(suite, runDir, i);
      rows.push(row);
      process.stdout.write(`run ${i} ${suite.name}: ${row.passed ? "PASS" : "FAIL"} (exit ${row.exit}) ${row.startedAt} → ${row.endedAt}\n`);
      if (!row.passed) break;
    }
    const passed = rows.length === suites.length && rows.every((r) => r.passed);
    summary.push({ run: i, passed, suites: rows });
    fs.writeFileSync(path.join(OUT, "runs.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
    if (!passed) {
      process.stdout.write(`停止：第 ${i} 次失敗，見 ${runRoot}\n`);
      process.exitCode = 1;
      return;
    }
  }
}

main();
