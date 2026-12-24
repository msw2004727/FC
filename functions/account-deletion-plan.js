"use strict";

/**
 * 刪除帳號的執行計畫與試算摘要（Android 上架刪除帳號，先行卡 ③B；設計書 3a 第 5.9、13.1、13.2、十四、十六、二十節；
 * 資料位置依先行卡 ② 結果 card-2-result.md 總表）
 *
 * - 純函式：無 I/O、不 require 任何套件、不讀時間、不讀環境變數、不用亂數。雜湊函式由呼叫端注入。
 * - 本檔目前**沒有接線**：functions/index.js 沒有引用，不匯出成 Cloud Function，不讀寫任何資料庫。
 * - 入口 buildDeletionPlan({ locationTable, snapshot, seedCommitment })：
 *     成功 → { ok: true,  plan }
 *     拒絕 → { ok: false, reason, detail }   detail 為出問題的位置 id 或欄位名（字串），無則 null
 *   同輸入必得同輸出；stableSerialize(plan) 為鍵排序的穩定序列化，computePlanDigest(plan, hashFn) 以注入的雜湊函式
 *   算摘要雜湊（狀態機 OWNER_CONFIRM 比對用）。
 *
 * 資料位置表的取得方式：**由參數傳入**（不寫成本檔常數），理由：
 *   ① card-2 總表約 270 列、還有 D1～D11 與「未查到」項會隨站長決定與 Rules 變動，抄進程式會與唯一出處漂移；
 *   ② 本檔只負責「依表與快照排出有序步驟、判斷能不能執行」，處理方式的合法值與排序由本檔常數鎖死，
 *      表內任何未列舉的值一律拒絕；
 *   ③ 表的版本字串進入計畫與雜湊，表一改，舊摘要雜湊必然不符而作廢重產。
 *   正式表在接線卡另建單一出處檔（例如 JSON），並另加測試與 card-2 對帳；本卡測試用的是代表性子集。
 *
 * 待定類別的處理：**計畫照樣產出，但標成不可執行**。
 *   表內處理依據為 pending_owner（card-2 第六節 D1～D8、D10、D11）或 unverified（card-2 標「未查到」）的位置，
 *   action 必須是 pending_decision（不得同時寫處理方式）。快照中該位置筆數 > 0（unverified 不論筆數）
 *   → 產生 type = pending_decision 的步驟，plan.executable = false，blockingReasons 含 pending_decision。
 *   選這種而不是「缺決定就拒絕」，是為了讓站長在試算摘要看得到「這個人卡在哪幾個待決定類別、各幾筆」。
 *   站長 2026-12-14 已決定全部十題，OPEN_DECISIONS 目前為空（C8）；機制保留給日後新增的待決定題目。
 *
 * 站長 2026-12-14 十題決定摘要（出處：card-2-result.md 第十節；接線卡建正式表時照此填 action）：
 *   D1：operationLogs／errorLogs／expLogs 設 180 天到期（TTL 設定屬另案）；本人自己的紀錄（錯誤、經驗值等）刪除；
 *       管理操作稽核（auditEntries、權限授予稽核、私訊稽核、賽事稽核等）保留到自動到期（auto_expire）。
 *   D2：本人當操作者留下的戳記換匿名值（anonymize_author）。
 *   D3：舊友誼賽——進行中的主辦會卡住（blocking_duty），已結束的匿名保留（見 C10）。
 *   D4：刊登中的商品刪除（delete_owned_docs）；已成立交易匿名保留（anonymize_author）。
 *   D5：客服與管理訊息刪除（delete_owned_docs）。
 *   D6：庫存系統 inv_* 不自動處理、屆時人工（manual_out_of_scope，C9）。
 *   D7：營運快照逐日掃描換匿名值（deidentify_placeholder）。
 *   D8：私訊群組擁有者移交給最早加入的成員（transfer_group_owner，在移除成員與刪除之前）。
 *   D10：賽事庫檢舉人換匿名值、內容保留到到期（anonymize_author）。
 *   D11：名單分享移除名字（remove_reference）。
 *
 * 待確認假設（設計書未寫清楚，由本檔先定，送顧問裁定）：
 *   C1 card-2 標【設計】（設計書第五節建議、站長選「照第五節」但未逐項表態）的位置視為可執行（basis = design_section5），
 *      和【既有 removal】（站長決定賽事庫走 adminRemoveUserData）一樣列在 EXECUTABLE_BASES；若顧問認為【設計】
 *      也要逐項問，只要把 design_section5 從 EXECUTABLE_BASES 拿掉，相關計畫就會變不可執行。
 *   C2 pending_owner 位置筆數為 0 時不產生步驟、不擋執行（這個人沒有該類資料，不需要那一題的決定）；
 *      unverified 位置因為「未查到」代表筆數本身不可信，**不論筆數一律擋**。
 *   C3 「主席未移交」以 action = blocking_duty 表示：筆數 > 0 即不可執行（card-2 teams 列「不移交不能完成」）。
 *   C4 步驟順序依 5.9 與 13.1：寫封鎖標記（含撤銷登入憑證）→ 待處理職務檢查 → 未來報名取消／主辦活動轉委託人或取消
 *      → 私訊群組擁有者移交（D8，須在移除成員之前）→ 賽事庫移除 → 主庫去識別 → 主庫刪除（別人文件裡的本人 → 以 uid 為 ID 的集合 → users 子集合 → users 本體）
 *      → Storage → 重算衍生值 → Auth 帳號（最後）→ 殘留掃描 → 移除封鎖標記。同一階段內依位置 id 字典序，
 *      與表的列順序無關。待定與職務步驟只為讓摘要看得到，計畫不可執行時不會被執行。
 *   C5 筆數為 0 的可執行位置不產生步驟，但**所有**非 none 位置（含 0 筆、含 auto_expire、含待定）都進殘留掃描清單；
 *      賽事庫位置標 allowDeferred（5.9 第 9 步「賽事庫延後項除外」）。auto_expire（TTL 自然到期）不產生寫入步驟，
 *      也不進殘留掃描（到期前必然還在），只列入摘要的 autoExpire。
 *   C6（顧問裁定，取代第一版「整批匿名值放進計畫」）匿名值**不進計畫**：
 *      - 計畫頂層只放 seedCommitment（種子的承諾雜湊，64 位小寫十六進位）；去識別／作者匿名步驟只放 count。
 *        seedCommitment 進入計畫雜湊，種子換了摘要就作廢。
 *      - 每筆匿名值在執行時以 deriveAnonymousId({ seed, locationId, index, hashFn }) 逐筆導出
 *        （5.5「每筆不同匿名值」、第十四節作者換隨機匿名值）：輸入字串為
 *        「fc-anon-v1|<種子長度>:<種子>|<位置 id 長度>:<位置 id>|<序號>」，以長度前綴避免 ("a","bc") 與 ("ab","c") 相撞；
 *        輸出固定為 "anon_" + 雜湊前 32 位十六進位。不同位置或序號必為不同輸入字串。
 *      - 承諾值 = hashFn("fc-anon-seed-v1|" + 種子)，以 verifySeedCommitment() 核對（前綴與導出輸入不同，互不混用）。
 *      - **種子本身不進計畫、不進雜湊；種子只存在伺服器端申請紀錄、完成後刪除（留給接線卡）。**
 *      - **種子必須由伺服器以密碼學亂數產生（至少 32 位元組）**；長度下限 16 字只是格式檢查，不代表夠亂（留給接線卡）。
 *      - deriveAnonymousId／verifySeedCommitment 參數型別錯一律丟 TypeError（同 computePlanDigest）；
 *        verifySeedCommitment 只有「參數合法但不相符」時回 false。
 *      計畫本身不含 uid 原文，以申請案號 caseId 綁定這一筆申請（13.2）。
 *      - （顧問 §3.1736 T2）位置表 anonScope=event 的位置改用 deriveEventScopedAnonymousId({ seed, eventId, hashFn })
 *        以 evt:<public eventId> 為範圍導出，同一人同一場共用一值（主辦統計 hostKey 與出席 join 才能對上）；
 *        anonScope=record（作者類）維持 deriveAnonymousId 每筆不同。
 *   C7 摘要列出 activePenaltyCount（16.1：站長確認時要看得到該帳號是否有進行中處分），由快照提供，不影響可執行與否。
 *      待辦：「進行中處分」的定義留給接線卡，現在只顯示呼叫端給的筆數。
 *   C8 待定題號清單改為可注入：buildDeletionPlan 的選用參數 openDecisions（省略時用模組常數 OPEN_DECISIONS，目前為空）。
 *      正式路徑不傳此參數，所以表內若還有 pending_owner 列，題號必不在清單內 → location_invalid（整份拒絕）。
 *      測試以假題號（例如 D98、D99）傳入，驗證「待定會擋執行」的機制不退步。openDecisions 本身不進計畫與雜湊
 *      （它只影響驗證與待定步驟，而待定步驟本身已在計畫內）。
 *   C9 manual_out_of_scope（站長決定不自動處理、屆時人工，D6 庫存 inv_*）：basis 只能是 owner_decision、不能放 Storage；
 *      不產生寫入步驟、不擋執行、不進殘留掃描，但不論筆數都列進 summary.manualOutOfScope（含 0 筆），
 *      讓站長確認時看得到；筆數進入雜湊。
 *      （顧問 §3.1736 T6）庫存不加索引、不計數：試算該位置筆數固定 0，摘要另標「人工處理、未計數」。
 *   C10 D3 舊友誼賽「比照活動」——站長 2026-12-14 選項原文的說明是「還在進行的要先結束或取消才能刪帳號；已結束的
 *      保留內容，主辦與裁判換匿名值；代價：他手上有進行中的友誼賽時，刪帳號會被擋住」（card-2-result.md 第十節題 5）。
 *      所以**進行中的舊友誼賽主辦用 blocking_duty**（會卡住、不可執行；舊友誼賽沒有移交功能，不自動取消），
 *      已結束賽事的主辦、名單與裁判紀錄用 deidentify_placeholder／anonymize_author。不得用 transfer_host_or_cancel。
 */

const DBS = Object.freeze({ MAIN: "main", CP: "cp", STORAGE: "storage" });

// 處理依據（card-2 的來源標記）
const BASES = Object.freeze({
  OWNER_DECISION: "owner_decision", // 【站長】第十四、十六、二十節
  OWN_DATA: "own_data", // 【本人資料】
  AUTO: "auto", // 【自動】
  DESIGN_SECTION5: "design_section5", // 【設計】（C1）
  EXISTING_CP_REMOVAL: "existing_cp_removal", // 【既有 removal】賽事庫 adminRemoveUserData
  PENDING_OWNER: "pending_owner", // 【待站長決定 Dn】
  UNVERIFIED: "unverified", // card-2「未查到」
});

const EXECUTABLE_BASES = Object.freeze([
  BASES.OWNER_DECISION,
  BASES.OWN_DATA,
  BASES.AUTO,
  BASES.DESIGN_SECTION5,
  BASES.EXISTING_CP_REMOVAL,
]);
const PENDING_BASES = Object.freeze([BASES.PENDING_OWNER, BASES.UNVERIFIED]);

// 尚未決定的題號。站長 2026-12-14 已決定 D1～D8、D10、D11（card-2-result.md 第十節），目前清單為空（C8）。
// 「pending_owner 會擋執行」的機制保留；buildDeletionPlan 可用選用參數 openDecisions 覆寫（測試用假題號）。
const OPEN_DECISIONS = Object.freeze([]);
const DECISION_REF_RE = /^D[0-9]{1,3}$/;

// 執行階段（順序即執行順序，C4）
const PHASES = Object.freeze({
  BLOCK_MARKER: "block_marker",
  DUTIES: "duties",
  CANCEL_FUTURE: "cancel_future",
  TRANSFER_OWNERSHIP: "transfer_ownership",
  CP_REMOVAL: "cp_removal",
  DEIDENTIFY: "deidentify",
  DELETE_IN_SHARED: "delete_in_shared",
  DELETE_UID_KEYED: "delete_uid_keyed",
  DELETE_USER_SUBCOLLECTIONS: "delete_user_subcollections",
  DELETE_USER_DOC: "delete_user_doc",
  STORAGE: "storage",
  RECOMPUTE: "recompute",
  PENDING: "pending",
  AUTH: "auth",
  RESIDUAL_SCAN: "residual_scan",
  UNBLOCK: "unblock",
});
const PHASE_ORDER = Object.freeze(Object.values(PHASES));

// 處理方式 → 階段（表只能寫這些值）
const ACTIONS = Object.freeze({
  BLOCKING_DUTY: "blocking_duty", // 主席未移交等：有就不可執行（C3）
  CANCEL_VIA_CORE: "cancel_via_core", // 未來報名走共用取消核心（5.6）
  TRANSFER_HOST_OR_CANCEL: "transfer_host_or_cancel", // 主辦中的未來活動：有委託人轉委託人，沒有才取消（第十四節）
  TRANSFER_GROUP_OWNER: "transfer_group_owner", // 私訊群組擁有者移交給最早加入的成員（D8）；在刪除與移除成員之前
  CP_REMOVAL: "cp_removal", // 賽事庫 adminRemoveUserData（reasonCode account_deleted）
  DEIDENTIFY_PLACEHOLDER: "deidentify_placeholder", // 已結束紀錄留匿名佔位（5.5；子女學員第十四節）
  ANONYMIZE_AUTHOR: "anonymize_author", // 內容保留、作者／寄件者換匿名值、名字頭像拿掉（第十四、十六節）
  REMOVE_REFERENCE: "remove_reference", // 別人文件裡的陣列元素／map 鍵移除（委託人、黑名單、封鎖名單等）
  DELETE_OWNED_DOCS: "delete_owned_docs", // 共用集合中屬於本人的文件（範本、按讚、瀏覽紀錄等）
  DELETE_UID_KEYED: "delete_uid_keyed", // 以 uid 為文件 ID 的集合
  DELETE_USER_SUBCOLLECTION: "delete_user_subcollection", // users/{uid} 底下子集合
  DELETE_USER_DOC: "delete_user_doc", // users/{uid} 本體
  DELETE_STORAGE: "delete_storage",
  RECOMPUTE_DERIVED: "recompute_derived", // 俱樂部人數等衍生值重算
  AUTO_EXPIRE: "auto_expire", // TTL 自然到期，不寫入（C5）
  MANUAL_OUT_OF_SCOPE: "manual_out_of_scope", // 站長決定不自動處理、屆時人工（D6 庫存 inv_*）；不寫入、不擋、列摘要（C9）
  NONE: "none", // 沒有 uid／個資
  PENDING_DECISION: "pending_decision", // 待定，不得寫處理方式
});

const ACTION_PHASE = Object.freeze({
  [ACTIONS.BLOCKING_DUTY]: PHASES.DUTIES,
  [ACTIONS.CANCEL_VIA_CORE]: PHASES.CANCEL_FUTURE,
  [ACTIONS.TRANSFER_HOST_OR_CANCEL]: PHASES.CANCEL_FUTURE,
  [ACTIONS.TRANSFER_GROUP_OWNER]: PHASES.TRANSFER_OWNERSHIP,
  [ACTIONS.CP_REMOVAL]: PHASES.CP_REMOVAL,
  [ACTIONS.DEIDENTIFY_PLACEHOLDER]: PHASES.DEIDENTIFY,
  [ACTIONS.ANONYMIZE_AUTHOR]: PHASES.DEIDENTIFY,
  [ACTIONS.REMOVE_REFERENCE]: PHASES.DELETE_IN_SHARED,
  [ACTIONS.DELETE_OWNED_DOCS]: PHASES.DELETE_IN_SHARED,
  [ACTIONS.DELETE_UID_KEYED]: PHASES.DELETE_UID_KEYED,
  [ACTIONS.DELETE_USER_SUBCOLLECTION]: PHASES.DELETE_USER_SUBCOLLECTIONS,
  [ACTIONS.DELETE_USER_DOC]: PHASES.DELETE_USER_DOC,
  [ACTIONS.DELETE_STORAGE]: PHASES.STORAGE,
  [ACTIONS.RECOMPUTE_DERIVED]: PHASES.RECOMPUTE,
  [ACTIONS.PENDING_DECISION]: PHASES.PENDING,
});

const ANONYMIZING_ACTIONS = Object.freeze([ACTIONS.DEIDENTIFY_PLACEHOLDER, ACTIONS.ANONYMIZE_AUTHOR]);

const STEP_TYPES = Object.freeze({
  WRITE_BLOCK_MARKER: "write_block_marker", // 寫封鎖標記並撤銷現有登入憑證（13.1 ①）
  BLOCKING_DUTY: "blocking_duty",
  LOCATION_ACTION: "location_action",
  PENDING_DECISION: "pending_decision",
  DELETE_AUTH_USER: "delete_auth_user",
  RESIDUAL_SCAN: "residual_scan",
  REMOVE_BLOCK_MARKER: "remove_block_marker",
});

const BLOCKING_REASONS = Object.freeze({
  PENDING_DECISION: "pending_decision",
  DUTY_UNRESOLVED: "duty_unresolved",
});

const REASONS = Object.freeze({
  INPUT_INVALID: "input_invalid",
  TABLE_INVALID: "table_invalid",
  TABLE_VERSION_INVALID: "table_version_invalid",
  LOCATION_INVALID: "location_invalid",
  LOCATION_DUPLICATE: "location_duplicate",
  TABLE_MISSING_USER_DOC: "table_missing_user_doc",
  SNAPSHOT_INVALID: "snapshot_invalid",
  SNAPSHOT_INCOMPLETE: "snapshot_incomplete",
  SNAPSHOT_UNKNOWN_LOCATION: "snapshot_unknown_location",
  COUNT_INVALID: "count_invalid",
  SEED_COMMITMENT_INVALID: "seed_commitment_invalid",
  OPEN_DECISIONS_INVALID: "open_decisions_invalid",
});

// 步驟固定欄位（不適用者為 null）
const STEP_KEYS = Object.freeze([
  "seq", "type", "phase", "locationId", "db", "path", "action", "basis", "decisionRef", "count", "targets",
]);

const MAX_LOCATIONS = 1000;
const LOCATION_ID_RE = /^[a-z0-9][a-z0-9_.-]{0,99}$/;
const TABLE_VERSION_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const CASE_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const HASH_RE = /^[0-9a-f]{64}$/;

// 匿名值導出（C6）
const ANON_DERIVE_PREFIX = "fc-anon-v1";
const ANON_EVENT_DERIVE_PREFIX = "fc-anon-evt-v1";
const SEED_COMMIT_PREFIX = "fc-anon-seed-v1";
const ANON_ID_PREFIX = "anon_";
const ANON_ID_HEX_LENGTH = 32;
const SEED_MIN_LENGTH = 16;
const SEED_MAX_LENGTH = 256;
const EVENT_ID_MAX_LENGTH = 200;

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function fail(reason, detail) {
  return { ok: false, reason, detail: typeof detail === "string" ? detail : null };
}

function makeStep(fields) {
  const step = {};
  for (const key of STEP_KEYS) step[key] = hasOwn(fields, key) ? fields[key] : null;
  return step;
}

/** 驗證單一位置列；合法回 null，否則回拒絕原因 */
function validateLocation(loc, openDecisions) {
  if (!isPlainObject(loc)) return REASONS.LOCATION_INVALID;
  const keys = ["id", "db", "path", "action", "basis", "decisionRef"];
  for (const key of keys) if (!hasOwn(loc, key)) return REASONS.LOCATION_INVALID;
  if (Object.keys(loc).length !== keys.length) return REASONS.LOCATION_INVALID;
  if (typeof loc.id !== "string" || !LOCATION_ID_RE.test(loc.id)) return REASONS.LOCATION_INVALID;
  if (!Object.values(DBS).includes(loc.db)) return REASONS.LOCATION_INVALID;
  if (typeof loc.path !== "string" || loc.path.trim() === "" || loc.path.length > 300) return REASONS.LOCATION_INVALID;
  if (!Object.values(ACTIONS).includes(loc.action)) return REASONS.LOCATION_INVALID;
  if (!Object.values(BASES).includes(loc.basis)) return REASONS.LOCATION_INVALID;
  // 待定依據 ⇔ action 只能是 pending_decision（不得同時寫處理方式）
  const pendingBasis = PENDING_BASES.includes(loc.basis);
  if (pendingBasis !== (loc.action === ACTIONS.PENDING_DECISION)) return REASONS.LOCATION_INVALID;
  // 題號只有 pending_owner 有，且必須是尚未決定的題號
  if (loc.basis === BASES.PENDING_OWNER) {
    if (!openDecisions.includes(loc.decisionRef)) return REASONS.LOCATION_INVALID;
  } else if (loc.decisionRef !== null) {
    return REASONS.LOCATION_INVALID;
  }
  // 人工處理（C9）只能是站長決定，且不能放在 Storage
  if (loc.action === ACTIONS.MANUAL_OUT_OF_SCOPE && loc.basis !== BASES.OWNER_DECISION) return REASONS.LOCATION_INVALID;
  // 資料庫與處理方式的對應
  if (loc.action === ACTIONS.DELETE_STORAGE && loc.db !== DBS.STORAGE) return REASONS.LOCATION_INVALID;
  if (loc.db === DBS.STORAGE && ![ACTIONS.DELETE_STORAGE, ACTIONS.NONE, ACTIONS.PENDING_DECISION,
    ACTIONS.AUTO_EXPIRE].includes(loc.action)) {
    return REASONS.LOCATION_INVALID;
  }
  if (loc.action === ACTIONS.CP_REMOVAL && loc.db !== DBS.CP) return REASONS.LOCATION_INVALID;
  if ((loc.action === ACTIONS.DELETE_USER_DOC || loc.action === ACTIONS.DELETE_USER_SUBCOLLECTION)
    && loc.db !== DBS.MAIN) {
    return REASONS.LOCATION_INVALID;
  }
  return null;
}

function compareIds(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * @param {object} input
 * @param {{version: string, entries: object[]}} input.locationTable 資料位置表（見檔頂說明）
 * @param {{caseId: string, uid: string, counts: Object<string, number>, activePenaltyCount: number}} input.snapshot
 *        使用者資料快照：counts 必須涵蓋表內每一個位置 id（含 0 筆），不得多也不得少
 * @param {string} input.seedCommitment 匿名種子的承諾雜湊（64 位小寫十六進位；種子本身不傳入，C6）
 * @param {string[]} [input.openDecisions] 尚未決定的題號；省略時用 OPEN_DECISIONS（目前為空，C8）。
 *        傳入時須為不重複、格式 D + 1～3 位數字的字串陣列，否則拒絕
 */
function buildDeletionPlan(input) {
  if (!isPlainObject(input)) return fail(REASONS.INPUT_INVALID, null);
  const { locationTable, snapshot, seedCommitment, commentMode } = input;
  // 清空留言（§3.2231）：有給就寫進摘要、進雜湊
  if (commentMode !== undefined && commentMode !== "clear" && commentMode !== "keep") {
    return fail(REASONS.INPUT_INVALID, "commentMode");
  }
  const openDecisions = input.openDecisions === undefined ? OPEN_DECISIONS : input.openDecisions;
  if (!Array.isArray(openDecisions) || openDecisions.length > 1000
    || !openDecisions.every((d) => typeof d === "string" && DECISION_REF_RE.test(d))
    || new Set(openDecisions).size !== openDecisions.length) {
    return fail(REASONS.OPEN_DECISIONS_INVALID, null);
  }

  // ── 表 ──
  if (!isPlainObject(locationTable) || !Array.isArray(locationTable.entries)
    || locationTable.entries.length === 0 || locationTable.entries.length > MAX_LOCATIONS) {
    return fail(REASONS.TABLE_INVALID, null);
  }
  if (typeof locationTable.version !== "string" || !TABLE_VERSION_RE.test(locationTable.version)) {
    return fail(REASONS.TABLE_VERSION_INVALID, null);
  }
  const byId = new Map();
  for (const loc of locationTable.entries) {
    const invalid = validateLocation(loc, openDecisions);
    if (invalid !== null) return fail(invalid, isPlainObject(loc) && typeof loc.id === "string" ? loc.id : null);
    if (byId.has(loc.id)) return fail(REASONS.LOCATION_DUPLICATE, loc.id);
    byId.set(loc.id, loc);
  }
  if (![...byId.values()].some((loc) => loc.action === ACTIONS.DELETE_USER_DOC)) {
    return fail(REASONS.TABLE_MISSING_USER_DOC, null);
  }

  // ── 快照 ──
  if (!isPlainObject(snapshot) || !isPlainObject(snapshot.counts)) return fail(REASONS.SNAPSHOT_INVALID, null);
  if (typeof snapshot.caseId !== "string" || !CASE_ID_RE.test(snapshot.caseId)) {
    return fail(REASONS.SNAPSHOT_INVALID, "caseId");
  }
  const uid = snapshot.uid;
  if (typeof uid !== "string" || uid === "" || uid.length > 128 || uid.includes("/") || uid.trim() !== uid) {
    return fail(REASONS.SNAPSHOT_INVALID, "uid");
  }
  if (!isCount(snapshot.activePenaltyCount)) return fail(REASONS.SNAPSHOT_INVALID, "activePenaltyCount");
  for (const key of Object.keys(snapshot.counts)) {
    if (!byId.has(key)) return fail(REASONS.SNAPSHOT_UNKNOWN_LOCATION, key);
  }
  const sortedIds = [...byId.keys()].sort(compareIds);
  for (const id of sortedIds) {
    if (!hasOwn(snapshot.counts, id)) return fail(REASONS.SNAPSHOT_INCOMPLETE, id);
    if (!isCount(snapshot.counts[id])) return fail(REASONS.COUNT_INVALID, id);
  }

  if (typeof seedCommitment !== "string" || !HASH_RE.test(seedCommitment)) {
    return fail(REASONS.SEED_COMMITMENT_INVALID, null);
  }

  // ── 排步驟 ──
  const buckets = new Map(PHASE_ORDER.map((phase) => [phase, []]));
  const pendingDecisions = [];
  const autoExpire = [];
  const manualOutOfScope = [];
  const blocking = new Set();
  const byAction = {};
  const byBasis = {};
  const byDb = {};
  let anonymousIdCount = 0;

  const add = (obj, key, n) => { obj[key] = (obj[key] || 0) + n; };

  for (const id of sortedIds) {
    const loc = byId.get(id);
    const count = snapshot.counts[id];
    if (loc.action === ACTIONS.NONE) continue;
    if (loc.action === ACTIONS.AUTO_EXPIRE) {
      autoExpire.push({ locationId: id, count });
      continue;
    }
    if (loc.action === ACTIONS.MANUAL_OUT_OF_SCOPE) {
      // 不寫入、不擋、不進殘留掃描；不論筆數都列在摘要（C9）
      manualOutOfScope.push({ locationId: id, count });
      continue;
    }
    // 待定：action 為 pending_decision，或依據不在 EXECUTABLE_BASES（C1 的開關）
    if (loc.action === ACTIONS.PENDING_DECISION || !EXECUTABLE_BASES.includes(loc.basis)) {
      if (loc.basis === BASES.UNVERIFIED || count > 0) {
        blocking.add(BLOCKING_REASONS.PENDING_DECISION);
        pendingDecisions.push({ locationId: id, basis: loc.basis, decisionRef: loc.decisionRef, count });
        buckets.get(PHASES.PENDING).push(makeStep({
          type: STEP_TYPES.PENDING_DECISION, phase: PHASES.PENDING, locationId: id, db: loc.db, path: loc.path,
          action: loc.action, basis: loc.basis, decisionRef: loc.decisionRef, count,
        }));
      }
      continue;
    }
    if (count === 0) continue;
    add(byAction, loc.action, count);
    add(byBasis, loc.basis, count);
    add(byDb, loc.db, count);
    if (loc.action === ACTIONS.BLOCKING_DUTY) {
      blocking.add(BLOCKING_REASONS.DUTY_UNRESOLVED);
      buckets.get(PHASES.DUTIES).push(makeStep({
        type: STEP_TYPES.BLOCKING_DUTY, phase: PHASES.DUTIES, locationId: id, db: loc.db, path: loc.path,
        action: loc.action, basis: loc.basis, count,
      }));
      continue;
    }
    // 去識別／作者匿名只記筆數；匿名值在執行時以 deriveAnonymousId 逐筆導出（C6）
    if (ANONYMIZING_ACTIONS.includes(loc.action)) anonymousIdCount += count;
    const phase = ACTION_PHASE[loc.action];
    buckets.get(phase).push(makeStep({
      type: STEP_TYPES.LOCATION_ACTION, phase, locationId: id, db: loc.db, path: loc.path,
      action: loc.action, basis: loc.basis, count,
    }));
  }

  // 殘留掃描：所有非 none、非 auto_expire、非 manual_out_of_scope 的位置（含 0 筆與待定，C5、C9）
  const targets = sortedIds
    .map((id) => byId.get(id))
    .filter((loc) => ![ACTIONS.NONE, ACTIONS.AUTO_EXPIRE, ACTIONS.MANUAL_OUT_OF_SCOPE].includes(loc.action))
    .map((loc) => ({ locationId: loc.id, db: loc.db, path: loc.path, allowDeferred: loc.db === DBS.CP }));

  buckets.get(PHASES.BLOCK_MARKER).push(makeStep({ type: STEP_TYPES.WRITE_BLOCK_MARKER, phase: PHASES.BLOCK_MARKER }));
  buckets.get(PHASES.AUTH).push(makeStep({ type: STEP_TYPES.DELETE_AUTH_USER, phase: PHASES.AUTH }));
  buckets.get(PHASES.RESIDUAL_SCAN).push(makeStep({
    type: STEP_TYPES.RESIDUAL_SCAN, phase: PHASES.RESIDUAL_SCAN, targets,
  }));
  buckets.get(PHASES.UNBLOCK).push(makeStep({ type: STEP_TYPES.REMOVE_BLOCK_MARKER, phase: PHASES.UNBLOCK }));

  const steps = [];
  for (const phase of PHASE_ORDER) {
    for (const step of buckets.get(phase)) {
      step.seq = steps.length + 1;
      steps.push(step);
    }
  }

  const blockingReasons = [...blocking].sort(compareIds);
  const executable = blockingReasons.length === 0;
  return {
    ok: true,
    plan: {
      caseId: snapshot.caseId,
      tableVersion: locationTable.version,
      seedCommitment,
      executable,
      blockingReasons,
      steps,
      summary: {
        locationCount: sortedIds.length,
        stepCount: steps.length,
        actionStepCount: steps.filter((s) => s.type === STEP_TYPES.LOCATION_ACTION).length,
        anonymousIdCount,
        totalsByAction: byAction,
        totalsByBasis: byBasis,
        totalsByDb: byDb,
        pendingDecisions,
        autoExpire,
        manualOutOfScope,
        activePenaltyCount: snapshot.activePenaltyCount,
        ...(commentMode === undefined ? {} : { commentMode }),
      },
    },
  };
}

/** 計畫能不能執行（含待定或未解決職務即不可） */
function isPlanExecutable(plan) {
  return isPlainObject(plan) && plan.executable === true
    && Array.isArray(plan.blockingReasons) && plan.blockingReasons.length === 0
    && Array.isArray(plan.steps)
    && plan.steps.every((s) => isPlainObject(s)
      && s.type !== STEP_TYPES.PENDING_DECISION && s.type !== STEP_TYPES.BLOCKING_DUTY);
}

/**
 * 穩定序列化：物件鍵依字典序、陣列保持順序；只接受 null、布林、有限數字、字串、陣列與一般物件，
 * 其他（undefined、函式、NaN、Infinity、Symbol、BigInt）丟 TypeError。
 */
function stableSerialize(value) {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "boolean") return value ? "true" : "false";
  if (type === "number") {
    if (!Number.isFinite(value)) throw new TypeError("stableSerialize: non-finite number");
    return JSON.stringify(value);
  }
  if (type === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(",")}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort(compareIds);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableSerialize(value[k])}`).join(",")}}`;
  }
  throw new TypeError(`stableSerialize: unsupported type ${type}`);
}

/** 以注入的雜湊函式（輸入字串、回 64 位小寫十六進位）算計畫摘要雜湊 */
function computePlanDigest(plan, hashFn) {
  return callHash(hashFn, stableSerialize(plan), "computePlanDigest");
}

/** 呼叫注入的雜湊函式並檢查輸出為 64 位小寫十六進位，否則丟 TypeError */
function callHash(hashFn, text, name) {
  if (typeof hashFn !== "function") throw new TypeError(`${name}: hashFn required`);
  const digest = hashFn(text);
  if (typeof digest !== "string" || !HASH_RE.test(digest)) {
    throw new TypeError(`${name}: hashFn must return 64 lowercase hex chars`);
  }
  return digest;
}

function assertSeed(seed, name) {
  if (typeof seed !== "string" || seed.length < SEED_MIN_LENGTH || seed.length > SEED_MAX_LENGTH) {
    throw new TypeError(`${name}: seed must be a string of ${SEED_MIN_LENGTH}-${SEED_MAX_LENGTH} chars`);
  }
}

/**
 * 由種子＋位置 id＋序號逐筆導出匿名值（C6）。同輸入同輸出；輸出固定為 "anon_" + 32 位小寫十六進位。
 * 輸入字串以長度前綴組合，不同（位置 id, 序號）必為不同輸入字串。參數型別錯丟 TypeError。
 */
function deriveAnonymousId(params) {
  const name = "deriveAnonymousId";
  if (!isPlainObject(params)) throw new TypeError(`${name}: params required`);
  const { seed, locationId, index, hashFn } = params;
  assertSeed(seed, name);
  if (typeof locationId !== "string" || !LOCATION_ID_RE.test(locationId)) {
    throw new TypeError(`${name}: invalid locationId`);
  }
  if (!isCount(index)) throw new TypeError(`${name}: index must be a non-negative safe integer`);
  const text = `${ANON_DERIVE_PREFIX}|${seed.length}:${seed}|${locationId.length}:${locationId}|${index}`;
  return ANON_ID_PREFIX + callHash(hashFn, text, name).slice(0, ANON_ID_HEX_LENGTH);
}

/**
 * 每人每場一個匿名值（T2）：同一人在同一場活動的報名、簽到簽退、活動紀錄、名單快照與 creatorUid 共用同一值，
 * 跨活動不同；eventId 一律用 public eventId（R-ID-009）；前綴與 deriveAnonymousId 不同，兩者輸入字串不會相同。
 * 參數型別錯丟 TypeError。
 */
function deriveEventScopedAnonymousId(params) {
  const name = "deriveEventScopedAnonymousId";
  if (!isPlainObject(params)) throw new TypeError(`${name}: params required`);
  const { seed, eventId, hashFn } = params;
  assertSeed(seed, name);
  if (typeof eventId !== "string" || eventId.length < 1 || eventId.length > EVENT_ID_MAX_LENGTH
    || eventId.trim() !== eventId
    || /[\s\/\u0000-\u001f\u007f\u200b-\u200d\u2028\u2029\ufeff]/.test(eventId)) {
    throw new TypeError(`${name}: invalid eventId`);
  }
  const text = `${ANON_EVENT_DERIVE_PREFIX}|${seed.length}:${seed}|evt:${eventId.length}:${eventId}`;
  return ANON_ID_PREFIX + callHash(hashFn, text, name).slice(0, ANON_ID_HEX_LENGTH);
}

/** 種子的承諾值（C6）：hashFn("fc-anon-seed-v1|" + 種子)。參數型別錯丟 TypeError。 */
function computeSeedCommitment(params) {
  const name = "computeSeedCommitment";
  if (!isPlainObject(params)) throw new TypeError(`${name}: params required`);
  assertSeed(params.seed, name);
  return callHash(params.hashFn, `${SEED_COMMIT_PREFIX}|${params.seed}`, name);
}

/** 核對種子與承諾值：參數合法但不相符回 false；參數型別錯丟 TypeError。 */
function verifySeedCommitment(params) {
  const name = "verifySeedCommitment";
  if (!isPlainObject(params)) throw new TypeError(`${name}: params required`);
  const { seed, seedCommitment, hashFn } = params;
  if (typeof seedCommitment !== "string" || !HASH_RE.test(seedCommitment)) {
    throw new TypeError(`${name}: seedCommitment must be 64 lowercase hex chars`);
  }
  return computeSeedCommitment({ seed, hashFn }) === seedCommitment;
}

module.exports = {
  DBS,
  BASES,
  EXECUTABLE_BASES,
  PENDING_BASES,
  OPEN_DECISIONS,
  PHASES,
  PHASE_ORDER,
  ACTIONS,
  ACTION_PHASE,
  STEP_TYPES,
  STEP_KEYS,
  BLOCKING_REASONS,
  REASONS,
  buildDeletionPlan,
  isPlanExecutable,
  stableSerialize,
  computePlanDigest,
  deriveAnonymousId,
  deriveEventScopedAnonymousId,
  computeSeedCommitment,
  verifySeedCommitment,
};
