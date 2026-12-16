// 3b 審查專用登入：把 Rules 每一條 allow 拆成「完整路徑＋動作＋分類」，給 reviewer-matrix 測試比對期望表。
// 分類只看條件開頭（產生方式固定）：
//   false      條件就是 false
//   public     條件就是 true
//   gated      reviewOk() && (...)：審查帳號一律拒
//   whitelist  (reviewOk() || reviewerLive()) && (...)：未過期的審查帳號可以
//   r1self     (reviewOk() && (...)) || (reviewerLive() && isOwner(x))：讀取只留本人
//   r1selfdoc  (reviewOk() && (...)) || (reviewerLive() && resource.data.userId 或 uid == request.auth.uid)：讀取只留本人欄位是自己的文件
//   open       其他（沒有審查條件）
const READ_OPS = ['read', 'get', 'list'];
const WRITE_OPS = ['write', 'create', 'update', 'delete'];

function findEnd(s, i) {
  let depth = 0;
  for (; i < s.length; i++) {
    const c = s[i];
    if (c === '/' && s[i + 1] === '/') { i = s.indexOf('\n', i); if (i < 0) throw Error('eof in comment'); continue; }
    if (c === "'" || c === '"') { const q = c; i++; while (s[i] !== q) { if (s[i] === '\\') i++; i++; } continue; }
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === ';' && depth === 0) return i;
  }
  throw Error('no end');
}

function fullPath(s, idx) {
  const lineStart = s.lastIndexOf('\n', idx) + 1;
  let indent = idx - lineStart;
  const lines = s.slice(0, lineStart).split('\n');
  const parts = [];
  for (let k = lines.length - 1; k >= 0; k--) {
    const m = /^(\s*)match\s+(\S+)\s*\{/.exec(lines[k]);
    if (m && m[1].length < indent) { parts.unshift(m[2]); indent = m[1].length; }
  }
  return parts.join('').replace('/databases/{database}/documents', '');
}

function classify(cond) {
  const bare = cond.replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ').trim();
  if (bare === 'false') return 'false';
  if (bare === 'true') return 'public';
  if (bare.startsWith('(reviewOk() || reviewerLive()) && (')) return 'whitelist';
  if (bare.startsWith('(reviewOk() && (') && /\) \|\| \(reviewerLive\(\) && isOwner\([A-Za-z]+\)\)$/.test(bare)) return 'r1self';
  if (bare.startsWith('(reviewOk() && (') && /\) \|\| \(reviewerLive\(\) && resource\.data\.(userId|uid) == request\.auth\.uid\)$/.test(bare)) return 'r1selfdoc';
  if (bare.startsWith('reviewOk() && (')) return 'gated';
  return 'open';
}

function parseAllows(source) {
  const src = source.replace(/\r\n/g, '\n');
  const re = /\ballow\s+([a-z]+(?:\s*,\s*[a-z]+)*)\s*:\s*if\b/g;
  const out = [];
  let m;
  while ((m = re.exec(src))) {
    const lineStart = src.lastIndexOf('\n', m.index) + 1;
    if (src.slice(lineStart, m.index).includes('//')) continue;
    const end = findEnd(src, m.index + m[0].length);
    const cond = src.slice(m.index + m[0].length, end).trim();
    const ops = m[1].split(',').map(x => x.trim());
    out.push({
      path: fullPath(src, m.index),
      ops,
      kind: ops.every(o => READ_OPS.includes(o)) ? 'read' : ops.every(o => WRITE_OPS.includes(o)) ? 'write' : 'mixed',
      category: classify(cond),
      cond,
    });
  }
  return out;
}

module.exports = { parseAllows, classify };
