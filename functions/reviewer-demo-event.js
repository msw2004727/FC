"use strict";

/**
 * 示範活動常數（3b 乙 D1 起；§3.2001／§3.2002 後只剩常數）
 *
 * §3.2002 起審查帳號比照一般會員報名真實活動，原「審查帳號只能報示範活動」的目標判定、交易內第二道檢查、
 * payload 限制與遞補 fail-closed 全部移除（取代原 3b-demo-signup 設計書 2.2、2.3 的實作）。
 * 留下的常數給 registerForEvent（示範活動文件路徑一律拒絕報名）與 scripts/reviewer-login 建立／清理示範活動用。
 * 判斷以**文件路徑**為準（活動讀取有「where id ==」退路，別的文件 `id` 欄位寫成同字串也過不了路徑比對）。
 */

const { REVIEWER_DEMO_HOST_UID } = require("./qa-test-mode-core");

const REVIEWER_DEMO_EVENT_ID = "rv-demo-event-0001";
const REVIEWER_DEMO_EVENT_PATH = `events/${REVIEWER_DEMO_EVENT_ID}`;

module.exports = {
  REVIEWER_DEMO_EVENT_ID,
  REVIEWER_DEMO_EVENT_PATH,
  REVIEWER_DEMO_HOST_UID,
};
