# test-sim：賽事全流程模擬劇本

第四套賽事後端測試（前三套：`test/` 純函式、`test-emu/` Callable 模擬器、`test-rules/` Rules 模擬器）。
只連 Firestore 模擬器（專案 `demo-cp-rules`），不碰正式環境。

```
npm run test:sim        # 開模擬器並跑全部劇本
npm run test:sim:unit   # 模擬器已開（FIRESTORE_EMULATOR_HOST 已設）時直接跑
```

| 檔案 | 用途 |
|---|---|
| `_world.ts` | 世界：時間軸（假時間 `deps.now`）、角色表、呼叫包裝、動作日誌、標準前置（建立→發布→報名→核准→名單→鎖定→排程） |
| `_scoring.ts` | 記分端：用真的用戶端 SDK＋asia-main Rules 寫 timeline（開賽、進球、牌、半場、點球、終場） |
| `_invariants.ts` | 20 條不變量（結構、時間、積分、計數器、rev、摘要片、私密欄位），關鍵步驟後呼叫 |
| `full-flow.test.ts` | 聯賽／盃賽／友誼賽各一條完整流程＋「三者賽程結構相同」的現況斷言 |
| `branches.test.ts` | 支線：取消整場、延期、改時間、換隊、整天順延、取消單場、棄權 |
| `roster-min-lock.test.ts` | 鎖定名單：已核准隊伍人數未達組別下限要擋下 |
| `club-host.test.ts` | 俱樂部主辦：誰能建、誰能管、代表換人後的效果；個人主辦改為俱樂部 |
| `staff-roles.test.ts` | 主辦、協辦、記分員、裁判、路人的權限矩陣（審核、排程、指派、改時間、記分接手、確認、公告） |
| `entry-review.test.ts` | 報隊審核、拒絕、退件、退出、取消核准／取消拒絕、重報次數上限、截止與鎖定前後、首場後 |
| `visibility.test.ts` | 內部期與開放、草稿／發布／退回籌備／管理員下架與恢復：誰看得到、誰能操作 |
| `cancel-delete.test.ts` | 取消賽事、刪除賽事（中斷後重跑收尾）、刪除中與刪除後各動作被擋、cpMine 下架旗標 |
| `report-state.test.ts` | 檢舉只受理顯示中的賽事 |
| `known-issues.test.ts` | 劇本跑出的疑似問題（`it.fails`）與功能缺口（`it.todo`） |
| `host-only-status.test.ts` | 取消與結束賽事只限主辦或管理員 |
| `age-fixed-at-join.test.ts` | 年齡判斷以登錄時為準，之後改生日會被標記 |

寫新劇本的規則：
- 伺服器動作一律指定時間點（`w.t.reg`、`w.t.preMatch`、`w.t.matchDay` 或 `taipeiAt(日, 時刻) - w.t.T0`）。
- 記分端用 Rules 的真實時鐘，不能快轉；它不比對開賽時間，所以任何時候都能寫。
- 單場異動用 `w.matchAct()`（會補跑觸發器）；多場異動後用 `w.triggerAll(at, before)`。
- `it.fails` 的測試要另外用「反轉版」確認失敗原因真的是那個問題（不是連線已關、前置失敗）。
  `afterEach` 會關掉全部用戶端，記分端每條測試要重開。
- 測試捷徑集中寫在 `_world.ts` 檔頭；新增捷徑要寫進去。
