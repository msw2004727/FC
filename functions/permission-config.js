"use strict";

/**
 * 權限設定的後端儲存：層級權限（含基本款）與個別授權（含期限），以及個別授權名單的讀取。
 *
 * - 只有總管能呼叫；層級以 users 文件為準，不信任前端。
 * - 前端送「看到的內容（before）＋要開／要關的碼」。交易內重讀後與 before 不同就擋下，不覆蓋別人的修改。
 * - 新開的高風險碼必須逐項出現在 confirmed，後端自己算差異，不只看前端有沒有勾。
 * - 權限文件、歷史與稽核在同一筆交易裡，一起成功或一起失敗。requestId 重送時不會重做。
 * - 操作者只記在歷史與稽核，不寫進權限文件。
 * - 未知碼、沒入口的碼與舊名稱一律原樣保留，除非明確要求關閉。
 *
 * 本檔不 require firebase；依賴全部由 index.js 注入。
 */

const { createHash } = require("crypto");
const catalog = require("./permission-catalog.json");

const PERMISSION_CONFIG_OPTIONS = Object.freeze({
  region: "asia-east1", timeoutSeconds: 30, memory: "256MiB", minInstances: 0,
});
const HISTORY_COLLECTION = "permissionConfigHistory";
const GRANTS_COLLECTION = "userPermissionGrants";
const GRANT_AUDIT_COLLECTION = "userPermissionGrantAudit";
const EXPIRY_COLLECTION = "userPermissionGrantExpiry";
// 舊站遷移程式看到缺 catalogVersion 會自動補碼；只有「補建缺少的文件」時才寫。與 js/config.js 同值，由測試鎖住。
const LEGACY_CATALOG_VERSIONS = Object.freeze({ role: "20260519a", user: "20260505a" });

const DAY_MS = 24 * 60 * 60 * 1000;
const EXPIRY_DAYS = Object.freeze([1, 7, 30]);
const MAX_CODES = 500;
const MAX_LIST = 200;
const REASON_MAX = 100;
const REVIEWER_UID_RE = /^U0{28}009[0-9]$/;
const UID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

const BY_CODE = new Map(catalog.codes.map((item) => [item.code, Object.freeze(item)]));
const EDITABLE_ROLES = Object.freeze([...catalog.roles]);
// 同一範圍內「預設開、只記關」的全部權限碼。
const disabledStorageCodes = (scope) => catalog.codes
  .filter((item) => item.scope === scope && item.storage === "disabledCodes")
  .map((item) => item.code);

const uniqueStrings = (value) => [...new Set((Array.isArray(value) ? value : [])
  .filter((item) => typeof item === "string"))];
const sameList = (a, b) => {
  if (a === null || b === null) return a === b;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.length === right.length && left.every((item, index) => item === right[index]);
};
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function roleTarget(role) {
  return role === "user"
    ? { scope: "user", collection: "roleActivityCapabilities", list: "capabilities", baseline: "defaultCapabilities" }
    : { scope: "role", collection: "rolePermissions", list: "permissions", baseline: "defaultPermissions" };
}

/** 權限文件轉成固定形狀。disabledCodes 壞值以 "invalid" 表示，等同全部關閉（與 host-permission.ts 相同）。 */
function viewRoleDoc(role, data) {
  const target = roleTarget(role);
  const source = isPlainObject(data) ? data : {};
  const disabledOf = (raw) => {
    if (raw === undefined) return [];
    return Array.isArray(raw) ? uniqueStrings(raw) : "invalid";
  };
  return {
    codes: Array.isArray(source[target.list]) ? uniqueStrings(source[target.list]) : null,
    disabledCodes: disabledOf(source.disabledCodes),
    baseline: Array.isArray(source[target.baseline]) ? uniqueStrings(source[target.baseline]) : null,
    baselineDisabledCodes: Array.isArray(source.defaultDisabledCodes) ? uniqueStrings(source.defaultDisabledCodes) : [],
  };
}

function sameRoleView(a, b) {
  const sameDisabled = a.disabledCodes === "invalid" || b.disabledCodes === "invalid"
    ? a.disabledCodes === b.disabledCodes
    : sameList(a.disabledCodes, b.disabledCodes);
  return sameDisabled && sameList(a.codes, b.codes) && sameList(a.baseline, b.baseline)
    && sameList(a.baselineDisabledCodes, b.baselineDisabledCodes);
}

function toMillis(value) {
  if (value && typeof value.toMillis === "function") {
    const ms = value.toMillis();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/** 到期紀錄 → { 碼: 毫秒 }。壞值當成已到期（0），寧可收回也不變成長期。 */
function viewExpiryItems(data) {
  const items = isPlainObject(data?.items) ? data.items : {};
  return Object.fromEntries(Object.keys(items).map((code) => [code, toMillis(items[code]) ?? 0]));
}

function sameExpiry(a, b) {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

function buildExpiryDoc({ uid, items, codesAfter, Timestamp, FieldValue }) {
  return {
    uid,
    items: Object.fromEntries(Object.entries(items).map(([code, ms]) => [code, Timestamp.fromMillis(ms)])),
    nextExpiryAt: Timestamp.fromMillis(Math.min(...Object.values(items))),
    codesAfter: [...codesAfter],
    updatedAt: FieldValue.serverTimestamp(),
  };
}

function createSavePermissionConfigHandler({
  db, FieldValue, Timestamp, HttpsError, findUserDoc,
  normalizeRole, normalizePermissionCode, buildAuditWrite, logger, now = () => Date.now(),
}) {
  const invalid = (reason) => new HttpsError("invalid-argument", reason);
  const failed = (reason, details) => new HttpsError("failed-precondition", reason, details);

  function parseCodes(value, reason) {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > MAX_CODES || value.some((item) => typeof item !== "string")) {
      throw invalid(reason);
    }
    return uniqueStrings(value);
  }

  function parseChange(raw, scope) {
    const enable = parseCodes(raw.enable, "ENABLE_INVALID");
    const disable = parseCodes(raw.disable, "DISABLE_INVALID");
    if (enable.some((code) => disable.includes(code))) throw invalid("CODE_IN_BOTH_LISTS");
    for (const code of enable) {
      const item = BY_CODE.get(code);
      if (!item || item.scope !== scope) throw invalid("CODE_UNKNOWN");
      if (item.status !== "live") throw invalid("CODE_NOT_ENABLEABLE");
    }
    for (const code of disable) {
      const item = BY_CODE.get(code);
      if (!item || item.scope !== scope) throw invalid("CODE_UNKNOWN");
    }
    return { enable, disable };
  }

  // 關閉時連舊名稱一起移除，否則後端仍會把舊名稱當成同一個權限。
  const removeCodes = (list, codes) => list.filter((raw) => (
    !codes.includes(raw) && !codes.includes(normalizePermissionCode(raw))
  ));

  // 「已經有」也要認舊名稱：同一個權限不重複加碼；個別授權也不會替原本的長期授權掛上期限。
  const hasCode = (list, code) => list.some((raw) => raw === code || normalizePermissionCode(raw) === code);

  function parseCommon(data) {
    if (typeof data.requestId !== "string" || !REQUEST_ID_RE.test(data.requestId)) throw invalid("REQUEST_ID_INVALID");
    if (data.reason !== undefined && typeof data.reason !== "string") throw invalid("REASON_INVALID");
    const reason = String(data.reason || "").trim();
    if (reason.length > REASON_MAX) throw invalid("REASON_TOO_LONG");
    const restoredFrom = data.restoredFrom === undefined || data.restoredFrom === null ? null : data.restoredFrom;
    if (restoredFrom !== null && (typeof restoredFrom !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(restoredFrom))) {
      throw invalid("RESTORED_FROM_INVALID");
    }
    // 同一個 requestId 只能重送同樣的內容；內容不同卻回「已儲存」會讓修改不見。
    const requestDigest = createHash("sha256").update(JSON.stringify(data)).digest("hex");
    return { requestId: data.requestId, requestDigest, reason, restoredFrom };
  }

  // ── 層級 ──
  function parseRoleRequest(data) {
    if (!Array.isArray(data.changes) || data.changes.length === 0 || data.changes.length > EDITABLE_ROLES.length) {
      throw invalid("CHANGES_INVALID");
    }
    const seen = new Set();
    const changes = data.changes.map((raw) => {
      if (!isPlainObject(raw) || !EDITABLE_ROLES.includes(raw.role)) throw invalid("ROLE_INVALID");
      if (seen.has(raw.role)) throw invalid("ROLE_DUPLICATED");
      seen.add(raw.role);
      const target = roleTarget(raw.role);
      if (!isPlainObject(raw.before)) throw invalid("BEFORE_REQUIRED");
      const before = {
        codes: raw.before.codes === null ? null : parseCodes(raw.before.codes ?? "", "BEFORE_INVALID"),
        disabledCodes: raw.before.disabledCodes === "invalid"
          ? "invalid" : parseCodes(raw.before.disabledCodes, "BEFORE_INVALID"),
        baseline: raw.before.baseline === null || raw.before.baseline === undefined
          ? null : parseCodes(raw.before.baseline, "BEFORE_INVALID"),
        baselineDisabledCodes: parseCodes(raw.before.baselineDisabledCodes, "BEFORE_INVALID"),
      };
      const saveBaseline = raw.saveBaseline === true;
      const restoreBaseline = raw.restoreBaseline === true;
      if (saveBaseline && restoreBaseline) throw invalid("BASELINE_CONFLICT");
      return {
        role: raw.role, target, before, saveBaseline, restoreBaseline,
        createMissing: raw.createMissing === true, ...parseChange(raw, target.scope),
      };
    });
    const confirmed = new Set((Array.isArray(data.confirmed) ? data.confirmed : [])
      .filter((item) => isPlainObject(item) && typeof item.role === "string" && typeof item.code === "string")
      .map((item) => `${item.role}/${item.code}`));
    const common = parseCommon(data);
    if (common.restoredFrom && changes.length !== 1) throw invalid("RESTORE_ONE_ROLE");
    if (!common.restoredFrom && changes.some((change) => change.restoreBaseline)) throw invalid("RESTORED_FROM_REQUIRED");
    return { ...common, changes, confirmed };
  }

  /** 純計算：回傳 { payload, after, enabled, disabled, baselineChanged }；沒有變更時 payload 為 null。 */
  function planRoleChange(change, view, restoreSource) {
    const { role, target } = change;
    const isListCode = (code) => BY_CODE.get(code).storage === "list";
    const listChange = [...change.enable, ...change.disable].some(isListCode);
    if (view.codes === null) {
      // 沒有權限資料時，三邊的預設值不同；一定要先明確補上整份，不能只改一項。
      if ((listChange || change.saveBaseline) && !change.createMissing) throw failed("ROLE_DOC_MISSING", { role });
      if (change.disable.some(isListCode)) throw invalid("CREATE_MISSING_NO_DISABLE");
    } else if (change.createMissing) {
      throw failed("ROLE_DOC_EXISTS", { role });
    }

    const current = view.codes || [];
    const hostOn = (code) => view.disabledCodes !== "invalid" && !view.disabledCodes.includes(code);
    const isOn = (code) => (isListCode(code) ? hasCode(current, code) : hostOn(code));
    const enabled = change.enable.filter((code) => !isOn(code));
    const disabled = change.disable.filter((code) => (
      isListCode(code) ? removeCodes(current, [code]).length !== current.length : isOn(code)
    ));

    const listOff = disabled.filter(isListCode);
    const nextCodes = view.codes === null && !change.createMissing
      ? null
      : [...removeCodes(current, listOff), ...enabled.filter(isListCode)];
    const hostOnNow = enabled.filter((code) => !isListCode(code));
    const hostOffNow = disabled.filter((code) => !isListCode(code));
    let nextDisabled = view.disabledCodes;
    if (hostOnNow.length || hostOffNow.length) {
      // 壞值等同全部關閉：從全部關閉起算，只有這次明確開啟的項目會變成開。
      const base = view.disabledCodes === "invalid" ? disabledStorageCodes(target.scope) : view.disabledCodes;
      nextDisabled = [...base.filter((code) => !hostOnNow.includes(code)), ...hostOffNow];
    }

    const payload = {};
    const codesChanged = !sameList(nextCodes, view.codes);
    if (codesChanged) payload[target.list] = nextCodes;
    if (nextDisabled !== view.disabledCodes) payload.disabledCodes = nextDisabled;

    let nextBaseline = view.baseline;
    let nextBaselineDisabled = view.baselineDisabledCodes;
    if (change.saveBaseline) {
      const live = (code) => BY_CODE.get(normalizePermissionCode(code))?.status === "live";
      nextBaseline = [
        ...uniqueStrings(nextCodes.filter(live).map(normalizePermissionCode)),
        ...(view.baseline || []).filter((code) => !live(code)),
      ];
      nextBaselineDisabled = disabledStorageCodes(target.scope)
        .filter((code) => nextDisabled === "invalid" || nextDisabled.includes(code));
    } else if (change.restoreBaseline) {
      nextBaseline = Array.isArray(restoreSource.before?.baseline) ? uniqueStrings(restoreSource.before.baseline) : null;
      nextBaselineDisabled = uniqueStrings(restoreSource.before?.baselineDisabledCodes);
    }
    const baselineListChanged = !sameList(nextBaseline, view.baseline);
    const baselineDisabledChanged = !sameList(nextBaselineDisabled, view.baselineDisabledCodes);
    if (baselineListChanged) payload[target.baseline] = nextBaseline === null ? FieldValue.delete() : nextBaseline;
    if (baselineDisabledChanged) payload.defaultDisabledCodes = nextBaselineDisabled;

    const changed = Object.keys(payload).length > 0;
    if (changed && change.createMissing) payload.catalogVersion = LEGACY_CATALOG_VERSIONS[target.scope];
    if (changed && role === "user") {
      payload.updatedAt = FieldValue.serverTimestamp();
      // 操作者只記在歷史。
      payload.updatedBy = "";
    }
    return {
      payload: changed ? payload : null,
      after: {
        codes: nextCodes, disabledCodes: nextDisabled,
        baseline: nextBaseline, baselineDisabledCodes: nextBaselineDisabled,
      },
      enabled,
      disabled,
      baselineChanged: baselineListChanged || baselineDisabledChanged,
    };
  }

  async function saveRoles(data, actor) {
    const input = parseRoleRequest(data);
    const historyRef = (role) => db.collection(HISTORY_COLLECTION).doc(`${input.requestId}_${role}`);
    return db.runTransaction(async (tx) => {
      const existing = await Promise.all(input.changes.map((change) => tx.get(historyRef(change.role))));
      if (existing.some((snap) => snap.exists)) {
        const same = existing.every((snap) => snap.exists && snap.data()?.actorUid === actor.uid
          && snap.data()?.requestDigest === input.requestDigest);
        if (!same) throw invalid("REQUEST_ID_REUSED");
        return { ok: true, duplicate: true };
      }
      const refs = input.changes.map((change) => db.collection(change.target.collection).doc(change.role));
      const snaps = await Promise.all(refs.map((ref) => tx.get(ref)));
      let restoreSource = null;
      if (input.restoredFrom) {
        const snap = await tx.get(db.collection(HISTORY_COLLECTION).doc(input.restoredFrom));
        restoreSource = snap.exists ? snap.data() : null;
        if (!restoreSource || restoreSource.role !== input.changes[0].role) throw invalid("RESTORE_SOURCE_INVALID");
      }

      const plans = input.changes.map((change, index) => {
        const view = viewRoleDoc(change.role, snaps[index].exists ? snaps[index].data() : null);
        if (!sameRoleView(view, change.before)) throw failed("STALE", { role: change.role });
        return { change, view, plan: planRoleChange(change, view, restoreSource) };
      });
      const missing = plans.flatMap(({ change, plan }) => plan.enabled
        .filter((code) => BY_CODE.get(code).risk && !input.confirmed.has(`${change.role}/${code}`))
        .map((code) => ({ role: change.role, code })));
      if (missing.length) throw failed("HIGH_RISK_UNCONFIRMED", { missing });
      if (plans.some(({ plan }) => !plan.payload)) throw failed("NO_CHANGES");

      const roles = plans.map(({ change }) => change.role);
      plans.forEach(({ change, view, plan }, index) => {
        tx.set(refs[index], plan.payload, { merge: true });
        tx.set(historyRef(change.role), {
          role: change.role,
          batchId: input.requestId,
          requestDigest: input.requestDigest,
          batchRoles: roles,
          actorUid: actor.uid,
          reason: input.reason,
          restoredFrom: input.restoredFrom,
          enabled: plan.enabled,
          disabled: plan.disabled,
          baselineChanged: plan.baselineChanged,
          before: view,
          after: plan.after,
          at: FieldValue.serverTimestamp(),
        });
      });
      const audit = buildAuditWrite({ action: "permission_config_save", actor, targetType: "system", targetId: "permission-config", targetLabel: roles.join(","), reason: input.reason });
      tx.set(audit.ref, audit.data);
      return { ok: true, duplicate: false, roles: plans.map(({ change, plan }) => ({ role: change.role, ...plan.after })) };
    });
  }

  // ── 個別授權 ──
  function parseGrantRequest(data) {
    if (typeof data.uid !== "string" || !UID_RE.test(data.uid)) throw invalid("UID_INVALID");
    if (REVIEWER_UID_RE.test(data.uid)) throw new HttpsError("permission-denied", "TARGET_RESERVED");
    const { enable, disable } = parseChange(data, "role");
    if (enable.some((code) => !BY_CODE.get(code).grantable)) throw invalid("CODE_NOT_GRANTABLE");
    const renew = parseCodes(data.renew, "RENEW_INVALID");
    if (renew.some((code) => enable.includes(code) || disable.includes(code))) throw invalid("CODE_IN_BOTH_LISTS");
    const days = data.days === undefined ? null : data.days;
    if (days !== null && !EXPIRY_DAYS.includes(days)) throw invalid("DAYS_INVALID");
    if (data.setEnabled !== undefined && typeof data.setEnabled !== "boolean") throw invalid("SET_ENABLED_INVALID");
    if (!isPlainObject(data.before) || typeof data.before.enabled !== "boolean") throw invalid("BEFORE_REQUIRED");
    const expiry = data.before.expiry === undefined ? {} : data.before.expiry;
    if (!isPlainObject(expiry) || Object.values(expiry).some((ms) => !Number.isFinite(ms))) throw invalid("BEFORE_INVALID");
    const common = parseCommon(data);
    if (common.restoredFrom && (days !== null || renew.length)) throw invalid("RESTORE_KEEPS_EXPIRY");
    return {
      ...common, uid: data.uid, enable, disable, renew, days, setEnabled: data.setEnabled,
      before: {
        codes: data.before.codes === null ? null : parseCodes(data.before.codes ?? "", "BEFORE_INVALID"),
        enabled: data.before.enabled,
        expiry,
      },
      confirmed: new Set(parseCodes(data.confirmed, "CONFIRMED_INVALID")),
    };
  }

  /** 還原時每一項要用的期限：毫秒＝原期限，null＝原本就是長期。已到期或查不到來源一律擋下。 */
  function resolveRestoreExpiry(entry, codes, nowMs) {
    if (entry && !codes.length) return {}; // 只移除、不重開：不需要期限來源（舊頁面的紀錄沒有這一欄）
    if (!entry || !isPlainObject(entry.previousExpiry) || !Array.isArray(entry.previousPermissions)) {
      throw failed("RESTORE_SOURCE_INVALID");
    }
    const expired = [];
    const result = {};
    for (const code of codes) {
      if (!hasCode(entry.previousPermissions, code)) throw failed("RESTORE_SOURCE_INVALID");
      if (!Object.prototype.hasOwnProperty.call(entry.previousExpiry, code)) result[code] = null;
      else if (entry.previousExpiry[code] > nowMs) result[code] = entry.previousExpiry[code];
      else expired.push(code);
    }
    if (expired.length) throw failed("RESTORE_EXPIRED", { codes: expired });
    return result;
  }

  async function saveGrant(data, actor) {
    const input = parseGrantRequest(data);
    const found = await findUserDoc(input.uid);
    if (!found || String(found.data?.uid || found.docId).trim() !== input.uid) throw new HttpsError("not-found", "TARGET_NOT_FOUND");
    const userRef = db.collection("users").doc(found.docId);
    const grantRef = db.collection(GRANTS_COLLECTION).doc(input.uid);
    const expiryRef = db.collection(EXPIRY_COLLECTION).doc(input.uid);
    const entries = db.collection(GRANT_AUDIT_COLLECTION).doc(input.uid).collection("entries");
    const entryRef = entries.doc(input.requestId);

    return db.runTransaction(async (tx) => {
      const [entrySnap, userSnap, grantSnap, expirySnap] = await Promise.all([
        tx.get(entryRef), tx.get(userRef), tx.get(grantRef), tx.get(expiryRef),
      ]);
      if (entrySnap.exists) {
        const saved = entrySnap.data() || {};
        if (saved.actorUid !== actor.uid || saved.requestDigest !== input.requestDigest) throw invalid("REQUEST_ID_REUSED");
        return { ok: true, duplicate: true };
      }
      const restoreSnap = input.restoredFrom ? await tx.get(entries.doc(input.restoredFrom)) : null;
      if (!userSnap.exists) throw new HttpsError("not-found", "TARGET_NOT_FOUND");
      const user = userSnap.data() || {};
      if (user.accountDeletionExecuting === true) throw failed("TARGET_DELETING");
      // 申請刪除帳號中只能收回。
      if (user.accountDeletionPending === true && (input.enable.length || input.renew.length || input.setEnabled === true)) {
        throw failed("TARGET_CLOSE_ONLY");
      }
      const role = normalizeRole(user.role);
      if (role === "super_admin" || role === "reviewer") throw new HttpsError("permission-denied", "TARGET_RESERVED");

      const grant = grantSnap.exists ? grantSnap.data() || {} : {};
      const view = {
        codes: Array.isArray(grant.permissions) ? uniqueStrings(grant.permissions) : null,
        enabled: grant.enabled !== false,
        expiry: viewExpiryItems(expirySnap.exists ? expirySnap.data() : null),
      };
      if (view.enabled !== input.before.enabled || !sameList(view.codes, input.before.codes)
        || !sameExpiry(view.expiry, input.before.expiry)) throw failed("STALE");

      const nowMs = now();
      const current = view.codes || [];
      const nextEnabled = input.setEnabled ?? view.enabled;
      // 恢復整份授權時，已到期（沒有同次續期）與目前不能開的項目不帶回；清單外的碼照舊保留。
      const reviving = !view.enabled && nextEnabled;
      const dropped = reviving ? current.filter((raw) => {
        const item = BY_CODE.get(normalizePermissionCode(raw) || raw);
        return (raw in view.expiry && view.expiry[raw] <= nowMs && !input.renew.includes(raw))
          || (item && item.status !== "live");
      }) : [];
      const base = current.filter((raw) => !dropped.includes(raw));
      // 期限只套用在這次新開的項目；原本就有的長期授權不會被改成限時。
      const enabled = input.enable.filter((code) => !hasCode(base, code));
      const disabled = input.disable.filter((code) => removeCodes(current, [code]).length !== current.length);
      if (input.renew.some((code) => !current.includes(code) || !(code in view.expiry))) throw failed("RENEW_NOT_LIMITED");
      const nextCodes = [...removeCodes(base, disabled), ...enabled];
      const renewed = input.renew.filter((code) => !dropped.includes(code));
      const restored = input.restoredFrom
        ? resolveRestoreExpiry(restoreSnap.exists ? restoreSnap.data() : null, enabled, nowMs) : null;

      const items = { ...view.expiry };
      [...disabled, ...dropped].forEach((code) => { delete items[code]; });
      for (const code of [...enabled, ...renewed]) {
        const until = restored ? restored[code] : (input.days === null ? null : nowMs + input.days * DAY_MS);
        if (until === null) delete items[code];
        else items[code] = until;
      }

      // 高風險：這次才真正生效的（新開，或把停用的授權重新啟用），以及延長限時的。
      const nowEffective = nextEnabled ? nextCodes.filter((code) => !view.enabled || !current.includes(code)) : enabled;
      const missing = [...new Set([...nowEffective, ...renewed])]
        .filter((code) => BY_CODE.get(normalizePermissionCode(code) || code)?.risk && !input.confirmed.has(code));
      if (missing.length) throw failed("HIGH_RISK_UNCONFIRMED", { missing });

      const grantChanged = enabled.length > 0 || disabled.length > 0 || nextEnabled !== view.enabled;
      const expiryChanged = !sameExpiry(items, view.expiry);
      if (!grantChanged && !expiryChanged) throw failed("NO_CHANGES");

      // 形狀與 firestore.rules isSafeUserPermissionGrantWrite 相同，新舊頁面都讀得懂。
      // 只延長期限時也更新時間：紀錄頁靠它找出最近改過的人。
      tx.set(grantRef, {
        uid: input.uid, permissions: nextCodes, enabled: nextEnabled, updatedAt: FieldValue.serverTimestamp(),
      });
      if (Object.keys(items).length) {
        tx.set(expiryRef, buildExpiryDoc({ uid: input.uid, items, codesAfter: nextCodes, Timestamp, FieldValue }));
      } else if (expirySnap.exists) {
        tx.delete(expiryRef);
      }
      tx.set(entryRef, {
        requestDigest: input.requestDigest,
        targetUid: input.uid,
        targetName: String(user.displayName || user.name || "").trim().slice(0, 80),
        actorUid: actor.uid,
        action: "save_config",
        changedPermission: "",
        enabled: nextEnabled,
        previousEnabled: view.enabled,
        permissions: nextCodes,
        previousPermissions: current,
        enabledCodes: enabled,
        disabledCodes: uniqueStrings([...disabled, ...dropped]).filter((code) => !enabled.includes(code)),
        expiry: items,
        previousExpiry: view.expiry,
        reason: input.reason,
        restoredFrom: input.restoredFrom,
        at: FieldValue.serverTimestamp(),
      });
      const audit = buildAuditWrite({ action: "permission_config_save", actor, targetType: "user", targetId: input.uid, targetLabel: "", reason: input.reason });
      tx.set(audit.ref, audit.data);
      return { ok: true, duplicate: false, uid: input.uid, codes: nextCodes, enabled: nextEnabled, expiry: items };
    });
  }

  /**
   * 個別授權名單（唯讀）：期限放在後端專用集合，前端讀不到，所以由這裡一起回傳。
   * uid 有給就只讀那一位（沒有授權過也回空的一筆）。超過上限回 more，不默默漏掉。
   */
  async function listGrants(data) {
    const only = data.uid === undefined ? null : data.uid;
    if (only !== null && (typeof only !== "string" || !UID_RE.test(only))) throw invalid("UID_INVALID");
    const grants = db.collection(GRANTS_COLLECTION);
    const expiries = db.collection(EXPIRY_COLLECTION);
    const [grantDocs, expiryDocs] = only === null
      ? (await Promise.all([grants.limit(MAX_LIST + 1).get(), expiries.limit(MAX_LIST + 1).get()])).map((snap) => snap.docs)
      : (await Promise.all([grants.doc(only).get(), expiries.doc(only).get()])).map((snap) => (snap.exists ? [snap] : []));
    const grantOf = new Map(grantDocs.map((doc) => [doc.id, doc.data() || {}]));
    const expiryOf = new Map(expiryDocs.map((doc) => [doc.id, viewExpiryItems(doc.data())]));
    const uids = only === null ? [...new Set([...grantOf.keys(), ...expiryOf.keys()])] : [only];
    const items = await Promise.all(uids.slice(0, MAX_LIST).map(async (uid) => {
      const found = await findUserDoc(uid);
      const user = found?.data || {};
      const grant = grantOf.get(uid);
      return {
        uid,
        name: String(user.displayName || user.name || "").trim().slice(0, 80),
        role: found ? normalizeRole(user.role) : null,
        deleting: user.accountDeletionPending === true || user.accountDeletionExecuting === true,
        canClose: user.accountDeletionPending === true && user.accountDeletionExecuting !== true,
        codes: Array.isArray(grant?.permissions) ? uniqueStrings(grant.permissions) : null,
        enabled: grant?.enabled !== false,
        expiry: expiryOf.get(uid) || {},
      };
    }));
    return {
      ok: true,
      items,
      more: uids.length > MAX_LIST || grantDocs.length > MAX_LIST || expiryDocs.length > MAX_LIST,
      now: now(),
      // 給檢查頁比對前後端的權限清單是不是同一版。
      catalog: catalog.codes.map((item) => `${item.code}|${item.status}|${item.risk ? 1 : 0}`),
    };
  }

  return async function savePermissionConfig(request) {
    const uid = request?.auth?.uid;
    if (!uid) throw new HttpsError("unauthenticated", "AUTH_REQUIRED");
    // 只認 users 文件，不退回登入憑證裡的層級（憑證可能是降級前發的）。
    const caller = await findUserDoc(uid);
    const callerRole = caller ? normalizeRole(caller.data?.role) : "";
    if (callerRole !== "super_admin") throw new HttpsError("permission-denied", "SUPER_ADMIN_REQUIRED");
    const data = isPlainObject(request.data) ? request.data : {};
    const actor = { uid, role: callerRole, name: String(caller.data.displayName || caller.data.name || "") };
    try {
      if (data.action === "saveRoles") return await saveRoles(data, actor);
      if (data.action === "saveGrant") return await saveGrant(data, actor);
      if (data.action === "listGrants") return await listGrants(data);
      throw invalid("ACTION_INVALID");
    } catch (error) {
      if (error instanceof HttpsError) throw error;
      logger.error("[savePermissionConfig] failed", { action: ["saveGrant", "listGrants"].includes(data.action) ? data.action : "saveRoles", code: String(error?.code || "internal") });
      throw new HttpsError("internal", "PERMISSION_CONFIG_SAVE_FAILED");
    }
  };
}

module.exports = {
  PERMISSION_CONFIG_OPTIONS,
  HISTORY_COLLECTION,
  GRANTS_COLLECTION,
  GRANT_AUDIT_COLLECTION,
  EXPIRY_COLLECTION,
  LEGACY_CATALOG_VERSIONS,
  buildExpiryDoc,
  createSavePermissionConfigHandler,
  uniqueStrings,
  viewExpiryItems,
  viewRoleDoc,
};
