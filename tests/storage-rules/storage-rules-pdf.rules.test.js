/**
 * 契約測試：補充規則 PDF 暫存與正式檔。
 * 照 storage-upload-paths.rules.test.js 的初始化、清空與 helper 寫法。
 */
const fs = require("fs");
const path = require("path");
const {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} = require("@firebase/rules-unit-testing");
const { clearBuckets } = require("./clear-buckets");

const PROJECT_ID = "demo-storage-pdf-rules-test";
const RULES_PATH = path.resolve(__dirname, "..", "..", "storage.rules");
const [HOST, PORT] = (
  process.env.FIREBASE_STORAGE_EMULATOR_HOST || "127.0.0.1:9199"
).split(":");

const ALICE = "alice";
const BOB = "bob";
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
const TEN_MB = 10 * 1024 * 1024;

jest.setTimeout(30000);

let testEnv;

function storageAs(uid) {
  const context = uid == null
    ? testEnv.unauthenticatedContext()
    : testEnv.authenticatedContext(uid);
  return context.storage();
}

function upload(storage, objectPath, bytes, contentType) {
  return storage.ref(objectPath).put(bytes, { contentType });
}

async function seedFile(objectPath, bytes, contentType) {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await assertSucceeds(upload(ctx.storage(), objectPath, bytes, contentType));
  });
}

beforeAll(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    storage: {
      rules: fs.readFileSync(RULES_PATH, "utf8"),
      host: HOST,
      port: Number(PORT),
    },
  });
});

beforeEach(async () => {
  await clearBuckets(testEnv);
});

afterAll(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

describe("uploads/pdf/{uid}/{fileName}", () => {
  const TMP_ALICE = `uploads/pdf/${ALICE}/AAAAAAAAAAAAAAAAAAAA.pdf`;

  test("allow：本人新增 PDF", async () => {
    await assertSucceeds(upload(storageAs(ALICE), TMP_ALICE, PDF_BYTES, "application/pdf"));
  });

  test("deny：他人 uid", async () => {
    await assertFails(upload(storageAs(BOB), TMP_ALICE, PDF_BYTES, "application/pdf"));
  });

  test("deny：未登入", async () => {
    await assertFails(upload(storageAs(null), TMP_ALICE, PDF_BYTES, "application/pdf"));
  });

  test("deny：contentType 不是 PDF", async () => {
    await assertFails(upload(storageAs(ALICE), TMP_ALICE, PDF_BYTES, "image/png"));
  });

  test("deny：10MB 整", async () => {
    const big = new Uint8Array(TEN_MB);
    await assertFails(upload(storageAs(ALICE), TMP_ALICE, big, "application/pdf"));
  });

  test("deny：檔名 abc.pdf", async () => {
    await assertFails(upload(storageAs(ALICE), `uploads/pdf/${ALICE}/abc.pdf`, PDF_BYTES, "application/pdf"));
  });

  test("deny：20 碼但 .PDF", async () => {
    await assertFails(upload(storageAs(ALICE), `uploads/pdf/${ALICE}/AAAAAAAAAAAAAAAAAAAA.PDF`, PDF_BYTES, "application/pdf"));
  });

  test("deny：同名覆寫", async () => {
    await seedFile(TMP_ALICE, PDF_BYTES, "application/pdf");
    await assertFails(upload(storageAs(ALICE), TMP_ALICE, PDF_BYTES, "application/pdf"));
  });

  test("deny：本人 get", async () => {
    await seedFile(TMP_ALICE, PDF_BYTES, "application/pdf");
    await assertFails(storageAs(ALICE).ref(TMP_ALICE).getMetadata());
  });

  test("deny：本人 list", async () => {
    await assertFails(storageAs(ALICE).ref(`uploads/pdf/${ALICE}`).listAll());
  });

  test("deny：本人 delete", async () => {
    await seedFile(TMP_ALICE, PDF_BYTES, "application/pdf");
    await assertFails(storageAs(ALICE).ref(TMP_ALICE).delete());
  });
});

describe("files/competitions/{cid}/{fileName}", () => {
  const FILE_PATH = "files/competitions/cp_x/pf_AAAAAAAAAAAAAAAAAAAA.pdf";

  test("allow：未登入 get", async () => {
    await seedFile(FILE_PATH, PDF_BYTES, "application/pdf");
    await assertSucceeds(storageAs(null).ref(FILE_PATH).getMetadata());
  });

  test("deny：list", async () => {
    await assertFails(storageAs(ALICE).ref("files/competitions/cp_x").listAll());
  });

  test("deny：登入者 create", async () => {
    await assertFails(upload(storageAs(ALICE), FILE_PATH, PDF_BYTES, "application/pdf"));
  });

  test("deny：登入者 delete", async () => {
    await seedFile(FILE_PATH, PDF_BYTES, "application/pdf");
    await assertFails(storageAs(ALICE).ref(FILE_PATH).delete());
  });
});
