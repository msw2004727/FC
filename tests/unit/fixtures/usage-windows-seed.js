"use strict";

// 使用次數區間的固定種子：舊三份區間的既有欄位以此對照（快照在 usage-windows-baseline.json）
const { addDaysKey } = require("../../../functions/ops-ltv-report");

const AS_OF = "2025-03-14";
const START = "2024-11-01";

function buildSeed() {
  const docs = {};
  for (let i = 0; i < 134; i += 1) {
    const date = addDaysKey(START, i);
    if (i % 17 === 3) continue;
    if (i % 23 === 5) { docs[date] = { date, missing: true }; continue; }
    const n = (k) => (i * 7 + k) % 11;
    docs[date] = {
      date,
      s: {
        web: { guest: { dev_day: n(1), visit: n(2), pv_home: n(3) }, member: { dev_day: n(4), dev_new: n(5), fl_signup_1: n(6) } },
        line: { member: { visit: n(7), fl_signup_4: n(8), fl_login_1: n(9), fl_login_2: n(10) } },
        pwa: i % 40 === 0 ? { unknown: { visit: 1 } } : {},
      },
      t: { ac_click: n(1), ac_submit_err: i % 30 === 0 ? 1 : 0, rs_signup_dup: i % 45 === 0 ? 2 : 0, _batches: 20 + n(2), _bad: i % 50 === 0 ? 1 : 0 },
      staff: { ac_adjust_exp_ok: i % 9 === 0 ? 1 : 0 },
    };
  }
  return docs;
}

module.exports = { AS_OF, START, buildSeed };
