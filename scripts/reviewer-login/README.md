# 審查專用登入（issueReviewerToken）管理腳本

三支腳本都**預設 dry-run、預設只連模擬器**；連正式要加 `--production --execute --confirm-project <id>`，且每次執行另外放行。參數與目標判斷沿用 `scripts/qa-test-mode/lib.js`。

| 腳本 | 做什麼 |
|---|---|
| `setup-config.js` | 建立或更新 `reviewerLogin/config`（`enabled` 預設 `false`；`accounts.reviewer` 指向 `U0…0091`、每日成功上限 30、單次登入最長 12 小時、每 IP 失敗 5 次／10 分鐘鎖 15 分鐘、全域 10 分鐘 100 次只告警）。`--enable` 只能在告警規則建好、顧問裁定且站長按鈕之後使用 |
| `provision.js` | 建立 `users/U0…0091`（`role: 'reviewer'`、`displayName: 'Demo Reviewer'`）；並確認 `rolePermissions/reviewer`、`customRoles/reviewer`、`userPermissionGrants/U0…0091` 都不存在，任一存在就停 |
| `revoke.js` | 關 `enabled` 並對審查帳號 `revokeRefreshTokens`；**不停用 Auth 帳號** |

## 密碼

- 密碼只放在 Secret Manager 的 `REVIEWER_LOGIN_PASSWORD`，**只由站長本人產生與放入**；這三支腳本不讀、不寫、不印任何密碼。
- 格式：每行一筆 `reviewer:<密碼>`，可加 `|<到期時間 ISO 8601 含時區>`（最長 400 天）；密碼 16～128 個可見 ASCII 字元，不可含 `|` 或 `;`，建議 32 字元以上隨機。
- 換密碼：發新的 Secret 版本後重新部署 `issueReviewerToken` 單支。
