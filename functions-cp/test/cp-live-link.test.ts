/**
 * 場次直播連結（站長 12-09）純函式：網址白名單、輸入驗證、摘要 lv、觸發器監看。
 * 網址向量與 FC-B `live-link/platforms.test.ts` 同一組，兩邊結果必須一致。
 */
import { describe, expect, it } from 'vitest';
import { liveLinksInput, parseLiveUrl, storedLiveLinks } from '../src/cp/live-platforms.js';
import { summaryEntryOf } from '../src/cp/summary.js';
import { watchedChanged } from '../src/cp/match-trigger.js';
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
    expect(liveLinksInput([])).toEqual([]);
    expect(liveLinksInput(['https://discord.gg/demo-cup', 'https://youtu.be/aqz-KE-bpKQ'])).toEqual([
      { p: 'discord', id: 'demo-cup' }, { p: 'youtube', id: 'aqz-KE-bpKQ' }
    ]);
    expect(liveLinksInput(['https://s.xbotgo.com/j/t16k6j', 'https://youtu.be/aqz-KE-bpKQ', 'https://discord.gg/demo-cup'])).toEqual([
      { p: 'xbotgo', id: 't16k6j' }, { p: 'youtube', id: 'aqz-KE-bpKQ' }, { p: 'discord', id: 'demo-cup' }
    ]);
  });
  it('不是陣列、超過上限回 FIELD_RANGE', () => {
    expect(reasonOf(() => liveLinksInput(null))).toBe('FIELD_RANGE');
    expect(reasonOf(() => liveLinksInput('https://youtu.be/aqz-KE-bpKQ'))).toBe('FIELD_RANGE');
    expect(reasonOf(() => liveLinksInput([
      'https://youtu.be/aqz-KE-bpKQ', 'https://discord.gg/demo-cup', 'https://s.xbotgo.com/j/t16k6j', 'https://discord.gg/other'
    ]))).toBe('FIELD_RANGE');
  });
  it('不合格網址回 LIVE_LINK_NOT_ALLOWED；同平台兩筆回 LIVE_LINK_DUP', () => {
    expect(reasonOf(() => liveLinksInput(['https://example.com/x']))).toBe('LIVE_LINK_NOT_ALLOWED');
    expect(reasonOf(() => liveLinksInput([42]))).toBe('LIVE_LINK_NOT_ALLOWED');
    expect(reasonOf(() => liveLinksInput(['https://youtu.be/aqz-KE-bpKQ', 'https://www.youtube.com/live/4t4AQ15yj1M']))).toBe('LIVE_LINK_DUP');
    expect(reasonOf(() => liveLinksInput(['https://s.xbotgo.com/j/t16k6j', 'https://s.xbotgo.com/j/AbC9']))).toBe('LIVE_LINK_DUP');
    expect(reasonOf(() => liveLinksInput(['https://cloud.xbotgo.net/live?userId=abc']))).toBe('LIVE_LINK_NOT_ALLOWED');
  });
});

describe('讀取端與摘要', () => {
  it('storedLiveLinks 丟掉壞資料與重複平台', () => {
    expect(storedLiveLinks(undefined)).toEqual([]);
    expect(storedLiveLinks([
      { p: 'youtube', id: 'aqz-KE-bpKQ' },
      { p: 'youtube', id: '4t4AQ15yj1M' },
      { p: 'twitch', id: 'x' },
      { p: 'discord', id: 'javascript:alert(1)' },
      'https://youtu.be/aqz-KE-bpKQ',
      { p: 'discord', id: 'demo-cup' }
    ])).toEqual([{ p: 'youtube', id: 'aqz-KE-bpKQ' }]);
    expect(storedLiveLinks([{ p: 'discord', id: 'demo-cup' }, { p: 'youtube', id: 'aqz-KE-bpKQ' }])).toEqual([
      { p: 'discord', id: 'demo-cup' }, { p: 'youtube', id: 'aqz-KE-bpKQ' }
    ]);
  });
  it('summaryEntryOf：已取消的場次不帶 lv', () => {
    const m = { status: 'cancelled', live: [{ p: 'youtube', id: 'aqz-KE-bpKQ' }] } as Record<string, unknown>;
    expect('lv' in summaryEntryOf(m, null)).toBe(false);
  });
  it('summaryEntryOf：有直播才寫 lv，沒有就不帶這個鍵', () => {
    const base = { divisionId: 'dv_a', status: 'scheduled', home: { teamId: 'a', name: '甲' }, away: { teamId: 'b', name: '乙' } };
    expect('lv' in summaryEntryOf(base, null)).toBe(false);
    expect('lv' in summaryEntryOf({ ...base, live: [] }, null)).toBe(false);
    expect(summaryEntryOf({ ...base, live: [{ p: 'youtube', id: 'aqz-KE-bpKQ' }] }, null).lv).toEqual([{ p: 'youtube', id: 'aqz-KE-bpKQ' }]);
  });
  it('觸發器監看 live：只改直播也會更新摘要', () => {
    const before = { status: 'live', rev: 3 };
    expect(watchedChanged(before, { ...before, live: [{ p: 'youtube', id: 'aqz-KE-bpKQ' }] })).toBe(true);
    expect(watchedChanged({ ...before, live: [{ p: 'youtube', id: 'aqz-KE-bpKQ' }] }, before)).toBe(true);
    expect(watchedChanged(before, { ...before })).toBe(false);
  });
});
