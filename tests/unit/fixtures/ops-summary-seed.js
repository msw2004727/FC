"use strict";

// 營運摘要的固定種子：既有期間與趨勢以此對照（快照在 ops-summary-baseline.json）
const { addDaysKey } = require("../../../functions/ops-ltv-report");

const AS_OF = "2026-12-24";

function buildDailySeed() {
  const dailyByDate = {};
  for (let i = 0; i < 740; i += 1) {
    const date = addDaysKey(AS_OF, -i);
    if (i % 29 === 11) continue;
    const held = i % 4;
    const eventsBrief = Array.from({ length: held }, (_, n) => ({
      docId: `evt_example_${i}_${n}`,
      id: `evt_example_${i}_${n}`,
      title: "範例活動",
      creatorUid: `host_example_${(i + n) % 13}`,
      creator: "範例主辦",
      sportTag: "football",
      type: "play",
      max: n === 2 ? 0 : 10 + (i % 5),
      occupied: (i + n * 3) % 12,
      confirmed: (i + n) % 9,
      counted: (i + n) % 7,
      completed: (i + n) % 5,
      noShow: (i + n) % 3 === 0 ? 1 : 0,
    }));
    dailyByDate[date] = {
      users: {
        newUsers: i % 6,
        activeSnapshot: i % 10 === 4 ? null : { d7: 300 + (i % 9), d30: 800 + (i % 7), d90: 1200, d365: 1800 },
        totalUsers: 2000 - i,
        qaUsers: 4,
      },
      events: { held },
      regs: { confirmed: eventsBrief.reduce((s, b) => s + b.confirmed, 0) },
      attend: {
        completed: eventsBrief.reduce((s, b) => s + b.completed, 0),
        counted: eventsBrief.reduce((s, b) => s + b.counted, 0),
        countedEvents: held,
        noShow: eventsBrief.reduce((s, b) => s + b.noShow, 0),
      },
      eventsBrief,
    };
  }
  return dailyByDate;
}

module.exports = { AS_OF, buildDailySeed };
