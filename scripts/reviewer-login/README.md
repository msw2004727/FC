# 審查專用登入（issueReviewerToken）管理腳本

所有腳本都**預設 dry-run、預設只連模擬器**；連正式要加 `--production --execute --confirm-project <id>`，且每次執行另外放行。參數與目標判斷沿用 `scripts/qa-test-mode/lib.js`。

| 腳本 | 做什麼 |
|---|---|
| `setup-config.js` | 建立或更新 `reviewerLogin/config`（`enabled` 預設 `false`；`accounts.reviewer` 指向 `U0…0091`、每日成功上限 30、單次登入最長 12 小時、每 IP 失敗 5 次／10 分鐘鎖 15 分鐘、全域 10 分鐘 100 次只告警）。`--enable` 只能在告警規則建好、顧問裁定且站長按鈕之後使用 |
| `provision.js` | 建立 `users/U0…0091`（`role: 'reviewer'`、`displayName: 'Demo Reviewer'`），並寫入 `gender`、`birthday`、`region` 示範值（缺欄才補）；並確認 `rolePermissions/reviewer`、`customRoles/reviewer`、`userPermissionGrants/U0…0091` 都不存在，任一存在就停 |
| `revoke.js` | 關 `enabled` 並對審查帳號 `revokeRefreshTokens`；**不停用 Auth 帳號** |
| `provision-demo-event.js` | 建立 `events/rv-demo-event-0001` 示範活動（dry-run 逐欄列出），並確認示範主辦沒有 users 文件或 Auth 使用者 |
| `roll-demo-event.js` | 把示範活動日期滾動到約一年後的台北 10:00～12:00，只改 `date`、`startTimestamp`、`endTimestamp`、`updatedAt` |
| `reset-demo-event.js` | 重置示範活動：刪取消／移除的報名、無效的報名鎖、取消／移除的活動紀錄與全部留言樹，並把 `viewCount` 歸零；保留未取消的報名，只能指定示範活動 |
| `teardown-demo-event.js` | 拆除示範活動：`--stage event` 先刪活動與子集合（有 `attendanceRecords` 就停），等觸發器跑完後再 `--stage stats` 刪兩筆統計 |
| `teardown-reviewer-account.js` | 刪 `reviewerLogin/config`、`users/U0…0091`、該帳號的每日限流文件與 Auth 使用者；審查通道未關、示範活動未拆、示範主辦有帳號時停；`changeWatchEntries`、統計只列不刪；稽核不刪 |

## 示範活動

- 示範主辦 uid 不建 users 文件也不建 Auth 使用者，`provision` 與拆除都會檢查。
- 重置只能動示範活動這一個路徑。
- 拆除順序：`revoke.js` → `teardown --stage event` → 等觸發器 → `--stage stats` → `teardown-reviewer-account.js`。

## 密碼

- 密碼只放在 Secret Manager 的 `REVIEWER_LOGIN_PASSWORD`，**只由站長本人產生與放入**；這三支腳本不讀、不寫、不印任何密碼。
- 格式：每行一筆 `reviewer:<密碼>`，可加 `|<到期時間 ISO 8601 含時區>`（最長 400 天）；密碼 16～128 個可見 ASCII 字元，不可含 `|` 或 `;`，建議 32 字元以上隨機。
- **建立步驟：密碼至少 16 字元。** 任何一筆不合格（少於 16 字元、格式錯、到期超過 400 天、帳號名或密碼重複），整個審查登入通道都視為關閉，審查員只會看到一般的「Unable to sign in」；log 只會出現 `reviewer_secret_config_invalid`，不記長度或內容。放好 Secret 後請用模擬器或乾淨手機實際登入一次確認。
- 換密碼：發新的 Secret 版本後重新部署 `issueReviewerToken` 單支。
