/**
 * 小組報名隊名（俱樂部小組第二段，顧問 §3.1197）。規則與 FC-B 第三段前端 `subgroupEntryName`
 * （src/features/competitions/data/entry-units.ts）一字不差；兩邊用同一組 10 個對照向量
 * （functions-cp/test/fixtures/subgroup-team-name-vectors.json，前端 entry-units.test.ts）。改一邊要同步另一邊。
 * 本檔不 import 任何東西，方便兩邊照抄比對。
 *
 * 規則（上限 SUBGROUP_TEAM_NAME_MAX＝30，以 Unicode 碼點計數＝Array.from；與後端既有 requireLine／optionalLine 的長度算法相同。
 * 不用 UTF-16 長度：emoji 等補充平面字元佔 2 個單位，截斷可能切到半個代理對）：
 * 1. 俱樂部名 trim 後若為空用「隊伍」；俱樂部名裡原有的「…」（U+2026）一律換成「⋯」（U+22EF），
 *    讓隊名裡的「…」只可能是第 5 條補上的省略號（PM 2026-12-03 裁定，前後端同一行）。
 * 2. 「俱樂部名＋半形空白＋小組名」≤ 30 → 原樣（整串 trim）。
 * 3. 小組名本身 ≥ 30 → 只放小組名前 30 碼點（整串 trim）。
 * 4. 否則可留給俱樂部名的碼點＝30 − 小組名 − 1（空白）− 1（省略號）；不足 1 → 只放小組名。
 * 5. 否則俱樂部名取前那麼多碼點、去尾端空白，接「…」（U+2026）＋半形空白＋完整小組名（整串 trim）。
 * 小組名由主站 Rules 保證已 trim 且 ≤ 20 字，所以正式環境只會走到第 2、5 條。
 *
 * 唯一性：同一俱樂部、小組名不同且都 ≤ 27 碼點 → 隊名一定不同。理由：這時一定走第 2 或第 5 條，隊名＝俱樂部段＋空白＋完整小組名；
 * 俱樂部段（第 1 條換過）不含「…」，所以隊名裡第一個「…」若落在俱樂部段，就是補上的省略號，「到第一個『…』為止」＝俱樂部段；
 * 沒有省略號時俱樂部段＝整個俱樂部名。兩種情況都能從隊名唯一還原出小組名。
 * 小組名 = 28 碼點時第 4 條「只放小組名」可能與別的小組「俱樂部名 小組名」相同，≥ 29 時本來就可能被截斷，所以保證範圍是 ≤ 27；
 * 主站 Rules 限制小組名 ≤ 20，正式環境一律成立。
 */
export const SUBGROUP_TEAM_NAME_MAX = 30;
export const SUBGROUP_TEAM_NAME_ELLIPSIS = '…';

export function composeSubgroupTeamName(clubName: string | null | undefined, subgroupName: string): string {
  const club = Array.from((typeof clubName === 'string' ? clubName : '').trim() || '隊伍')
    .map(ch => (ch === SUBGROUP_TEAM_NAME_ELLIPSIS ? '⋯' : ch));
  const sg = Array.from(subgroupName);
  if (club.length + 1 + sg.length <= SUBGROUP_TEAM_NAME_MAX) return `${club.join('')} ${sg.join('')}`.trim();
  if (sg.length >= SUBGROUP_TEAM_NAME_MAX) return sg.slice(0, SUBGROUP_TEAM_NAME_MAX).join('').trim();
  const room = SUBGROUP_TEAM_NAME_MAX - sg.length - 2;
  if (room < 1) return sg.join('').trim();
  return `${club.slice(0, room).join('').trimEnd()}${SUBGROUP_TEAM_NAME_ELLIPSIS} ${sg.join('')}`.trim();
}
