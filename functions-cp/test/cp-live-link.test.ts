/**
 * 場次直播連結（站長 12-09）與精華純函式：網址白名單、輸入驗證、摘要 lv／hn、expected 比對、觸發器監看。
 * 網址向量與 FC-B `live-link/platforms.test.ts` 同一組，兩邊結果必須一致。
 */
import { describe, expect, it } from 'vitest';
import {
  highlightsInput, liveLinksInput, needsExpected, parseLiveUrl, sameAsExpected, storedHighlights, storedLiveLinks
} from '../src/cp/live-platforms.js';
import { summaryEntryOf } from '../src/cp/summary.js';
import { linksOnlyChange, watchedChanged } from '../src/cp/match-trigger.js';
import { CpError } from '../src/cp/errors.js';

const ACCEPT: Array<[string, { p: string; id: string }]> = [
  ['https://www.youtube.com/watch?v=4t4AQ15yj1M', { p: 'youtube', id: '4t4AQ15yj1M' }],
  ['https://youtube.com/watch?v=4t4AQ15yj1M&t=30s', { p: 'youtube', id: '4t4AQ15yj1M' }],
  ['https://m.youtube.com/watch?v=aqz-KE-bpKQ', { p: 'youtube', id: 'aqz-KE-bpKQ' }],
  ['https://youtu.be/aqz-KE-bpKQ?si=abc', { p: 'youtube', id: 'aqz-KE-bpKQ' }],
  ['https://www.youtube.com/live/4t4AQ15yj1M?feature=share', { p: 'youtube', id: '4t4AQ15yj1M' }],
  ['https://youtube.com/shorts/aqz-KE-bpKQ', { p: 'youtube', id: 'aqz-KE-bpKQ' }],
  ['https://www.youtube.com/embed/aqz-KE-bpKQ', { p: 'youtube', id: 'aqz-KE-bpKQ' }],
  ['  HTTPS://WWW.YOUTUBE.COM/watch?v=4t4AQ15yj1M  ', { p: 'youtube', id: '4t4AQ15yj1M' }],
  ['https://discord.gg/demo-cup', { p: 'discord', id: 'demo-cup' }],
  ['https://discord.com/invite/AbC123', { p: 'discord', id: 'AbC123' }],
  ['https://www.discord.com/invite/AbC123', { p: 'discord', id: 'AbC123' }],
  ['https://s.xbotgo.com/j/t16k6j', { p: 'xbotgo', id: 't16k6j' }],
  ['https://s.xbotgo.com/j/t16k6j/', { p: 'xbotgo', id: 't16k6j' }],
  ['https://S.XBOTGO.COM/j/AbC9?from=share#x', { p: 'xbotgo', id: 'AbC9' }]
];

const REJECT: string[] = [
  'https://www.youtube.com@evil.com/watch?v=4t4AQ15yj1M', // @ 混淆
  'https://evil.com\\@www.youtube.com/watch?v=4t4AQ15yj1M', // 反斜線混淆
  'https://youtube.com./watch?v=4t4AQ15yj1M', // 尾點
  'https://www.youtube.com:0/watch?v=4t4AQ15yj1M', // 埠號 0
  'https://xn--yutube-wqf.com/watch?v=4t4AQ15yj1M', // punycode 仿冒
  'https://www.youtube.com/watch?v=4t4AQ15yj1M%2F', // ID 夾 %2F
  '//www.youtube.com/watch?v=4t4AQ15yj1M', // 無協定
  'https://discord.gg/abc%2F..%2Fx', // 邀請碼夾 %2F
  'http://www.youtube.com/watch?v=4t4AQ15yj1M',          // 非 https
  'javascript:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'https://evil.youtube.com/watch?v=4t4AQ15yj1M',        // 子網域
  'https://youtube.com.evil.com/watch?v=4t4AQ15yj1M',
  'https://www.youtube-nocookie.com/embed/aqz-KE-bpKQ',  // 只收觀看網址，嵌入網址由前端組
  'https://user:pw@www.youtube.com/watch?v=4t4AQ15yj1M',
  'https://www.youtube.com:8443/watch?v=4t4AQ15yj1M',
  'https://www.youtube.com/watch?v=short',                // ID 長度不對
  'https://www.youtube.com/watch?v=4t4AQ15yj1M"onload=x', // ID 夾雜字元
  'https://www.youtube.com/@LofiGirl/live',               // 帳號直播頁要 API 才能換 ID
  'https://www.youtube.com/channel/UCSJ4gkVC6NrvII8umztf0Ow/live', // 頻道直播嵌入實測不播放
  'https://youtu.be/aqz-KE-bpKQ/extra',
  'https://discord.com/channels/1/2',
  'https://discord.gg/a',                                 // 邀請碼太短
  'https://discord.gg/abc/def',
  'https://discord.gg/abc%20def',
  'https://example.com/live/abc',
  'https://www.twitch.tv/somechannel',                    // 尚未登記的平台
  'https://cloud.xbotgo.net/live?userId=abc&matchName=x', // 長網址帶 userId，不收
  'https://xbotgo.com/j/t16k6j',
  'https://www.xbotgo.com/j/t16k6j',
  'https://evil.s.xbotgo.com/j/t16k6j',
  'http://s.xbotgo.com/j/t16k6j',
  'https://s.xbotgo.com/t16k6j',
  'https://s.xbotgo.com/j/t16k6j/extra',
  'https://s.xbotgo.com/j/abc',                           // 太短
  `https://s.xbotgo.com/j/${'a'.repeat(17)}`,             // 太長
  'https://s.xbotgo.com/j/t16-k6j',
  'https://s.xbotgo.com/j/t16k6j%2F..',
  'https://s.xbotgo.com/j/t16k6j"onload=x',
  'not a url',
  `https://www.youtube.com/watch?v=4t4AQ15yj1M&x=${'a'.repeat(300)}`
];

function reasonOf(fn: () => unknown): string {
  try { fn(); } catch (e) { return e instanceof CpError ? e.reason : String(e); }
  return 'NO_THROW';
}

function errorOf(fn: () => unknown): unknown {
  try { fn(); } catch (e) { return e instanceof CpError ? [e.reason, e.params?.field] : String(e); }
  return 'NO_THROW';
}

/** 合法的假 YouTube ID（11 碼）。 */
const ytId = (i: number) => `vid_${String(i).padStart(7, '0')}`;
const yt = (i: number) => `https://youtu.be/${ytId(i)}`;

describe('直播網址白名單', () => {
  it.each(ACCEPT)('收：%s', (url, want) => {
    expect(parseLiveUrl(url)).toEqual(want);
  });
  it.each(REJECT)('不收：%s', (url) => {
    expect(parseLiveUrl(url)).toBeNull();
  });
  it('非字串不收', () => {
    for (const v of [null, undefined, 1, {}, ['https://youtu.be/aqz-KE-bpKQ']]) expect(parseLiveUrl(v)).toBeNull();
  });
});

describe('setMatchLive 的 links 驗證', () => {
  it('空陣列＝清除；兩個平台各一筆照順序存 { p, id }', () => {
    expect(liveLinksInput([], [])).toEqual([]);
    expect(liveLinksInput(['https://discord.gg/demo-cup', 'https://youtu.be/aqz-KE-bpKQ'])).toEqual([
      { p: 'discord', id: 'demo-cup' }, { p: 'youtube', id: 'aqz-KE-bpKQ' }
    ]);
    expect(liveLinksInput(['https://s.xbotgo.com/j/t16k6j', 'https://youtu.be/aqz-KE-bpKQ', 'https://discord.gg/demo-cup'], [])).toEqual([
      { p: 'xbotgo', id: 't16k6j' }, { p: 'youtube', id: 'aqz-KE-bpKQ' }, { p: 'discord', id: 'demo-cup' }
    ]);
  });
  it('不是陣列、超過 10 筆回 FIELD_RANGE；剛好 10 筆可收', () => {
    expect(liveLinksInput(Array.from({ length: 10 }, (_, i) => yt(i)), [])).toHaveLength(10);
    expect(reasonOf(() => liveLinksInput(null, []))).toBe('FIELD_RANGE');
    expect(reasonOf(() => liveLinksInput('https://youtu.be/aqz-KE-bpKQ', []))).toBe('FIELD_RANGE');
    expect(reasonOf(() => liveLinksInput(Array.from({ length: 11 }, (_, i) => yt(i)), []))).toBe('FIELD_RANGE');
  });
  it('平台可重複；同平台同 ID 回 LIVE_LINK_DUP；不合格網址回 LIVE_LINK_NOT_ALLOWED', () => {
    expect(liveLinksInput([yt(1), yt(2), yt(3)], []).map(x => x.p)).toEqual(['youtube', 'youtube', 'youtube']);
    expect(reasonOf(() => liveLinksInput(['https://youtu.be/aqz-KE-bpKQ', { url: 'https://www.youtube.com/live/aqz-KE-bpKQ', name: '二' }], []))).toBe('LIVE_LINK_DUP');
    expect(reasonOf(() => liveLinksInput(['https://s.xbotgo.com/j/t16k6j', 'https://s.xbotgo.com/j/t16k6j'], []))).toBe('LIVE_LINK_DUP');
    expect(reasonOf(() => liveLinksInput(['https://example.com/x'], []))).toBe('LIVE_LINK_NOT_ALLOWED');
    expect(reasonOf(() => liveLinksInput([42], []))).toBe('LIVE_LINK_NOT_ALLOWED');
    expect(reasonOf(() => liveLinksInput([{ name: '沒有網址' }], []))).toBe('LIVE_LINK_NOT_ALLOWED');
    expect(reasonOf(() => liveLinksInput(['https://cloud.xbotgo.net/live?userId=abc'], []))).toBe('LIVE_LINK_NOT_ALLOWED');
  });
  it('字串與 { url, name } 可混用；名稱清理後存 n，空字串不存', () => {
    expect(liveLinksInput([
      yt(1),
      { url: yt(2), name: '  主\u200b場\n  鏡頭 ' },
      { url: yt(3), name: '   ' },
      { url: yt(4), name: '' },
      { url: yt(5) },
      { url: yt(6), name: null }
    ], [])).toEqual([
      { p: 'youtube', id: ytId(1) }, { p: 'youtube', id: ytId(2), n: '主場 鏡頭' }, { p: 'youtube', id: ytId(3) },
      { p: 'youtube', id: ytId(4) }, { p: 'youtube', id: ytId(5) }, { p: 'youtube', id: ytId(6) }
    ]);
  });
  it('名稱最多 20 字（以 code point 計）、型別、多餘的鍵、禁用詞', () => {
    expect(liveLinksInput([{ url: yt(1), name: '𠮷'.repeat(20) }], [])[0]!.n).toBe('𠮷'.repeat(20));
    expect(errorOf(() => liveLinksInput([{ url: yt(1), name: '字'.repeat(21) }], [])))
      .toEqual(['FIELD_LENGTH', 'links.0.name']);
    expect(errorOf(() => liveLinksInput([{ url: yt(1), name: 7 }], []))).toEqual(['FIELD_TYPE', 'links.0.name']);
    expect(errorOf(() => liveLinksInput([{ url: yt(1), title: 'x' }], []))).toEqual(['UNKNOWN_FIELD', 'title']);
    expect(errorOf(() => liveLinksInput([yt(1), { url: yt(2), name: '官 方直播' }], ['官方'])))
      .toEqual(['BANNED_WORD', 'links.1.name']);
  });
});

describe('setMatchHighlights 的 items 驗證', () => {
  it('最多 12 筆；空陣列＝清除；名稱規則同直播', () => {
    expect(highlightsInput([], [])).toEqual([]);
    expect(highlightsInput(Array.from({ length: 12 }, (_, i) => ({ url: yt(i) })), [])).toHaveLength(12);
    expect(errorOf(() => highlightsInput(Array.from({ length: 13 }, (_, i) => ({ url: yt(i) })), []))).toEqual(['FIELD_RANGE', 'items']);
    expect(highlightsInput([{ url: yt(1), name: ' 上半場\u0007 ' }, { url: yt(2), name: '' }], []))
      .toEqual([{ id: ytId(1), n: '上半場' }, { id: ytId(2) }]);
    expect(errorOf(() => highlightsInput([{ url: yt(1), name: '字'.repeat(21) }], []))).toEqual(['FIELD_LENGTH', 'items.0.name']);
    expect(errorOf(() => highlightsInput([{ url: yt(1), name: '官方' }], ['官方']))).toEqual(['BANNED_WORD', 'items.0.name']);
  });
  it('只收 YouTube、每筆要是物件、重複回 LIVE_LINK_DUP', () => {
    expect(errorOf(() => highlightsInput([{ url: 'https://discord.gg/demo-cup' }], []))).toEqual(['LIVE_LINK_NOT_ALLOWED', 'items.0']);
    expect(errorOf(() => highlightsInput([yt(1)], []))).toEqual(['FIELD_TYPE', 'items.0']);
    expect(errorOf(() => highlightsInput([{ url: yt(1) }, { url: yt(1) }], []))).toEqual(['LIVE_LINK_DUP', 'items.1']);
    expect(errorOf(() => highlightsInput([{ url: yt(1), p: 'youtube' }], []))).toEqual(['UNKNOWN_FIELD', 'p']);
    expect(errorOf(() => highlightsInput(null, []))).toEqual(['FIELD_RANGE', 'items']);
  });
});

describe('expected 比對與舊前端保護', () => {
  const cur = [{ p: 'youtube' as const, id: ytId(1) }, { p: 'discord' as const, id: 'demo-cup', n: '聊天室' }];
  it('逐筆依序相同才算一致', () => {
    expect(sameAsExpected(cur.map(x => ({ ...x })), cur)).toBe(true);
    expect(sameAsExpected([{ ...cur[0], n: '' }, cur[1]], cur)).toBe(true);
    expect(sameAsExpected([], [])).toBe(true);
    expect(sameAsExpected([cur[1], cur[0]], cur)).toBe(false);
    expect(sameAsExpected([cur[0]], cur)).toBe(false);
    expect(sameAsExpected([cur[0], { p: 'discord', id: 'demo-cup' }], cur)).toBe(false);
    expect(sameAsExpected([cur[0], { ...cur[1], id: 'other' }], cur)).toBe(false);
    expect(sameAsExpected([cur[0], null], cur)).toBe(false);
    expect(reasonOf(() => sameAsExpected('x', cur))).toBe('FIELD_TYPE');
  });
  it('超過 3 筆、平台重複或有名稱才需要 expected', () => {
    const three = [{ p: 'youtube' as const, id: 'a' }, { p: 'discord' as const, id: 'b' }, { p: 'xbotgo' as const, id: 'c' }];
    expect(needsExpected([])).toBe(false);
    expect(needsExpected(three)).toBe(false);
    expect(needsExpected([...three, { p: 'youtube', id: 'd' }])).toBe(true);
    expect(needsExpected([{ p: 'youtube', id: 'a' }, { p: 'youtube', id: 'b' }])).toBe(true);
    expect(needsExpected([{ p: 'youtube', id: 'a', n: '主場' }])).toBe(true);
  });
});

describe('讀取端與摘要', () => {
  it('storedLiveLinks 丟掉壞資料與重複的同平台同 ID，保留合格名稱', () => {
    expect(storedLiveLinks(undefined)).toEqual([]);
    expect(storedLiveLinks([
      { p: 'youtube', id: 'aqz-KE-bpKQ', n: '主場' },
      { p: 'youtube', id: 'aqz-KE-bpKQ' },
      { p: 'youtube', id: '4t4AQ15yj1M', n: '字'.repeat(21) },
      { p: 'twitch', id: 'x' },
      { p: 'discord', id: 'javascript:alert(1)' },
      'https://youtu.be/aqz-KE-bpKQ',
      { p: 'discord', id: 'demo-cup', n: '' }
    ])).toEqual([{ p: 'youtube', id: 'aqz-KE-bpKQ', n: '主場' }, { p: 'youtube', id: '4t4AQ15yj1M' }, { p: 'discord', id: 'demo-cup' }]);
    expect(storedHighlights([{ id: ytId(1) }, { id: ytId(1) }, { id: 'short' }, null, { id: ytId(2), n: '下半場' }]))
      .toEqual([{ id: ytId(1) }, { id: ytId(2), n: '下半場' }]);
  });
  const base = { divisionId: 'dv_a', status: 'scheduled', home: { teamId: 'a', name: '甲' }, away: { teamId: 'b', name: '乙' } };
  it('summaryEntryOf：已取消的場次不帶 lv、hn', () => {
    const e = summaryEntryOf({ status: 'cancelled', live: [{ p: 'youtube', id: 'aqz-KE-bpKQ' }], hl: [{ id: ytId(1) }] }, null);
    expect('lv' in e).toBe(false);
    expect('hn' in e).toBe(false);
  });
  it('summaryEntryOf：有直播才寫 lv；單一連結的輸出與原格式逐字相同', () => {
    expect('lv' in summaryEntryOf(base, null)).toBe(false);
    expect('lv' in summaryEntryOf({ ...base, live: [] }, null)).toBe(false);
    const one = summaryEntryOf({ ...base, live: [{ p: 'youtube', id: 'aqz-KE-bpKQ', n: '主場鏡頭' }] }, null);
    expect(JSON.stringify(one)).toBe('{"dv":"dv_a","r":0,"no":null,"k":null,"v":null,"vi":null,'
      + '"h":{"id":"a","n":"甲","l":null},"a":{"id":"b","n":"乙","l":null},"s":[0,0],"st":"scheduled","wo":null,'
      + '"lv":[{"p":"youtube","id":"aqz-KE-bpKQ"}]}');
  });
  it('summaryEntryOf：同平台只放第一個加數量 c，不放名稱；精華只放 hn', () => {
    const e = summaryEntryOf({
      ...base,
      live: [
        { p: 'youtube', id: ytId(1), n: '甲鏡頭' }, { p: 'discord', id: 'demo-cup' },
        { p: 'youtube', id: ytId(2), n: '乙鏡頭' }, { p: 'youtube', id: ytId(3) }
      ],
      hl: [{ id: ytId(4), n: '精采進球' }, { id: ytId(5) }]
    }, null);
    expect(e.lv).toEqual([{ p: 'youtube', id: ytId(1), c: 3 }, { p: 'discord', id: 'demo-cup' }]);
    expect(e.hn).toBe(2);
    expect(JSON.stringify(e)).not.toContain('鏡頭');
    expect(JSON.stringify(e)).not.toContain('精采');
    expect(JSON.stringify(e)).not.toContain(ytId(4));
    expect('hn' in summaryEntryOf({ ...base, hl: [] }, null)).toBe(false);
  });
  it('觸發器監看 live、hl：只改這兩欄也會更新摘要', () => {
    const before = { status: 'live', rev: 3 };
    for (const patch of [{ live: [{ p: 'youtube', id: 'aqz-KE-bpKQ' }] }, { hl: [{ id: 'aqz-KE-bpKQ' }] }]) {
      expect(watchedChanged(before, { ...before, ...patch })).toBe(true);
      expect(watchedChanged({ ...before, ...patch }, before)).toBe(true);
    }
    expect(watchedChanged(before, { ...before })).toBe(false);
  });
});

describe('只改連結的判斷', () => {
  const m = { status: 'confirmed', score: { home: 2, away: 1 }, divisionId: 'dv', stageId: 'group', groupId: 'A', rev: 3, updatedAt: 1 };
  const hl = [{ id: 'aqz-KE-bpKQ' }];
  const live = [{ p: 'youtube', id: 'aqz-KE-bpKQ' }];
  it('只有 live／hl（與 updatedAt）不同才算', () => {
    expect(linksOnlyChange(m, { ...m, hl, updatedAt: 2 })).toBe(true);
    expect(linksOnlyChange({ ...m, live }, { ...m, updatedAt: 2 })).toBe(true);
  });
  it.each([
    ['比分', { score: { home: 3, away: 1 } }], ['狀態', { status: 'finished' }], ['組別', { divisionId: 'dv2' }],
    ['階段', { stageId: 'ko' }], ['小組', { groupId: 'B' }], ['重置線', { resetRev: 3 }],
    ['改分時間', { scoreCorrectedAt: 5 }], ['隊伍清單', { teamIds: ['a'] }], ['其他新欄位', { extra: true }]
  ])('同時變動%s就不算', (_label, patch) => {
    expect(linksOnlyChange(m, { ...m, hl, ...patch })).toBe(false);
  });
  it('建立或刪除不算', () => {
    expect(linksOnlyChange(null, { ...m, hl })).toBe(false);
    expect(linksOnlyChange(m, null)).toBe(false);
  });
});
