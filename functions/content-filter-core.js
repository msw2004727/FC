"use strict";

/**
 * 文字過濾的比對核心（純函式，不碰 I/O）。詞庫內容由呼叫端提供，本檔不含任何詞。
 */

const LEVEL_DOC_IDS = Object.freeze({ 1: "level1", 2: "level2" });
const LIST_KEYS = Object.freeze(["zh", "en", "except"]);
const WORD_MIN_LENGTH = Object.freeze({ 1: 3, 2: 2 });
const EXCEPT_MIN_LENGTH = 2;
const WORD_MAX_LENGTH = 20;
const WORDS_PER_DOC_MAX = 300;
// 正規化前的原始長度上限，避免超長字串被逐字展開。
const WORD_RAW_MAX_LENGTH = 80;
const MASK_CHAR = "＊";
// 詞的分類只供後台顯示與紀錄，不影響比對結果。
const CATEGORY_KEYS = Object.freeze([
  "child_safety", "solicitation", "drugs", "threat", "hate", "profanity", "insult", "sexual",
]);
const UNCATEGORIZED = "uncategorized";

const CLUSTER_RE = /\P{M}\p{M}*|\p{M}+/gu;
const INVISIBLE_RE = /\p{Default_Ignorable_Code_Point}/gu;
const MARK_RE = /\p{M}/u;
// 比對時略過的控制字元；定位、換行、垂直定位、換頁、U+0085 不在內，仍算間隔。
const SKIPPED_CONTROL_RE = /[\u0000-\u0008\u000E-\u001F\u007F-\u0084\u0086-\u009F]/;
const CONTENT_RE = /[\p{L}\p{N}]/u;
const WORD_RE = /^[\p{L}\p{N}]+$/u;
const ASCII_WORD_RE = /^[a-z0-9]+$/;
const ASCII_ONLY_RE = /^[\x00-\x7f]*$/;
// 英文片語（只收在 en）：兩到四個單字。比對時單字之間可以連寫，或隔 1～3 個空白、定位字元、連字號、底線。
const PHRASE_MAX_WORDS = 4;
const PHRASE_GAP_MAX = 3;
const PHRASE_GAP_RE = /[\p{Zs}\t_\-\u2010]/u;
// 兩字詞的間隔分類用：句讀、換行、刪節號、～、引號、書名號、括號、破折號。
// 半形、全形由 NFKC 歸成同一字；連字號、底線不在內。
const SENTENCE_GAP_RE = /[.,;:!?~\n\r\u000B\u000C\u0085\u2028\u2029。、…⋯〜〰"'\p{Ps}\p{Pe}\p{Pi}\p{Pf}—–―]/u;
const SPACE_RE = /[\s\p{Cc}]/u;
const EMOJI_RE = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}]/u;
// 數字越大越優先：同一個間隔混到多種字元時取最大的。
const GAP_RANK = Object.freeze({ space: 1, other: 2, sentence: 3 });
// 英文完整單字的邊界：只有緊貼拉丁字母或數字才算同一個字，緊貼中文不算。
const LATIN_JOIN_RE = /[\p{Script=Latin}\p{N}]/u;

function normalizeText(text) {
  return String(text).replace(INVISIBLE_RE, "").normalize("NFKC").toLowerCase();
}

// 詞庫項目的正規化（en 與分類鍵共用）：片語中間的連續空白收成一個。
function normalizeEntry(entry) {
  return normalizeText(entry).replace(/\s+/g, " ").trim();
}

function gapKind(ch) {
  if (SENTENCE_GAP_RE.test(ch)) return "sentence";
  if (SPACE_RE.test(ch) || (EMOJI_RE.test(ch) && ch !== "©" && ch !== "®")) return "space";
  return "other";
}

/**
 * 拆成內容字元；空白、標點、符號不保留，只在下一個字元記間隔種類 gap：
 * null（相連或文字開頭）、"space"（只有空白或 emoji）、
 * "sentence"（含句讀、換行、刪節號、～、引號、書名號、括號或破折號）、"other"（其他符號）。
 * joint 是間隔裡片語可接受的分隔字元數；混到其他字元時是 Infinity。
 * start／end 是原字串位置，遮字用。
 */
function tokenize(text) {
  const tokens = [];
  let pendingGap = null;
  let pendingJoint = 0;
  for (const match of String(text).matchAll(CLUSTER_RE)) {
    const start = match.index;
    const end = start + match[0].length;
    for (const ch of normalizeText(match[0])) {
      if (MARK_RE.test(ch) || SKIPPED_CONTROL_RE.test(ch)) continue;
      if (!CONTENT_RE.test(ch)) {
        const kind = gapKind(ch);
        if (!pendingGap || GAP_RANK[kind] > GAP_RANK[pendingGap]) pendingGap = kind;
        pendingJoint += PHRASE_GAP_RE.test(ch) ? 1 : Infinity;
        continue;
      }
      tokens.push({ ch, gap: tokens.length > 0 ? pendingGap : null, joint: pendingJoint, start, end });
      pendingGap = null;
      pendingJoint = 0;
    }
  }
  return tokens;
}

/**
 * 兩字詞中間有一個間隔時是否仍算同一個詞：句讀類（含引號、括號、破折號）不算；其他符號算；
 * 只有空白或 emoji 時，前後也要是分隔或文字開頭結尾（單獨拆開才算，夾在長句裡不算）。
 */
function isSplitPair(tokens, i) {
  const gap = tokens[i + 1].gap;
  if (gap === "sentence") return false;
  if (gap === "other") return true;
  const next = tokens[i + 2];
  return (i === 0 || tokens[i].gap !== null) && (!next || next.gap !== null);
}

// 緊貼在前後的拉丁字母或數字代表命中落在更長的字中間。
function isWholeLatinWord(tokens, i, length) {
  const prev = tokens[i - 1];
  const next = tokens[i + length];
  if (prev && tokens[i].gap === null && LATIN_JOIN_RE.test(prev.ch)) return false;
  return !(next && next.gap === null && LATIN_JOIN_RE.test(next.ch));
}

/**
 * 回傳 chars 在 tokens 裡每個命中的起點（詞與例外詞共用）。
 * 字與字之間必須全部沒有分隔，或全部都有分隔；混合視為兩句話的邊界。
 * 兩字詞有分隔時另依間隔種類判斷。
 */
function findOccurrences(tokens, chars, wholeLatinWord) {
  const starts = [];
  const length = chars.length;
  for (let i = 0; i + length <= tokens.length; i += 1) {
    if (tokens[i].ch !== chars[0]) continue;
    let matched = true;
    let separated = 0;
    for (let k = 1; k < length; k += 1) {
      if (tokens[i + k].ch !== chars[k]) {
        matched = false;
        break;
      }
      if (tokens[i + k].gap !== null) separated += 1;
    }
    if (!matched || (separated !== 0 && separated !== length - 1)) continue;
    if (length === 2 && separated === 1 && !isSplitPair(tokens, i)) continue;
    if (wholeLatinWord && !isWholeLatinWord(tokens, i, length)) continue;
    starts.push(i);
  }
  return starts;
}

/**
 * 回傳片語命中的起點。兩種寫法擇一成立：
 * 1. 每個單字內部沒有間隔，單字之間連寫或隔 1～3 個可接受的分隔字元；
 * 2. 每個字元之間都有間隔（全拆），照單字詞的現有規則。
 * 兩種都要求前後是完整的單字邊界。
 */
function findPhraseOccurrences(tokens, { chars, breaks }) {
  const starts = [];
  const length = chars.length;
  for (let i = 0; i + length <= tokens.length; i += 1) {
    let matched = true;
    let joined = true;
    let separated = 0;
    for (let k = 0; k < length; k += 1) {
      const token = tokens[i + k];
      if (token.ch !== chars[k]) {
        matched = false;
        break;
      }
      if (k === 0 || token.gap === null) continue;
      separated += 1;
      if (!breaks.has(k) || token.joint > PHRASE_GAP_MAX) joined = false;
    }
    if (!matched) continue;
    const spelledOut = separated === length - 1 && (length !== 2 || isSplitPair(tokens, i));
    if ((joined || spelledOut) && isWholeLatinWord(tokens, i, length)) starts.push(i);
  }
  return starts;
}

function isPlainObject(value) {
  return Object.prototype.toString.call(value) === "[object Object]";
}

/**
 * 檢查並正規化一份詞庫（zh／en／except）。寫入與讀取共用；失敗只回欄位與序號，不帶詞。
 */
function validateWordLists(raw, level) {
  if (level !== 1 && level !== 2) return { ok: false, reason: "level" };
  if (!isPlainObject(raw)) return { ok: false, reason: "shape" };

  const value = {};
  let total = 0;
  for (const field of LIST_KEYS) {
    const list = raw[field];
    if (!Array.isArray(list)) return { ok: false, reason: "shape", field };
    if (list.length > WORDS_PER_DOC_MAX) return { ok: false, reason: "too_many", field };

    const seen = new Set();
    for (let index = 0; index < list.length; index += 1) {
      const fail = (reason) => ({ ok: false, reason, field, index });
      const entry = list[index];
      if (typeof entry !== "string" || entry.length > WORD_RAW_MAX_LENGTH) return fail("type");
      const word = field === "en" ? normalizeEntry(entry) : normalizeText(entry.trim());
      // 只有 en 收片語；zh 與 except 帶空格會在字元檢查被擋。
      const parts = field === "en" ? word.split(" ") : [word];
      if (parts.length > PHRASE_MAX_WORDS || !parts.every((part) => WORD_RE.test(part))) return fail("characters");
      if (field === "en" && !parts.every((part) => ASCII_WORD_RE.test(part))) return fail("characters");
      if (field === "zh" && ASCII_ONLY_RE.test(word)) return fail("characters");
      const length = Array.from(parts.join("")).length;
      const min = field === "except" ? EXCEPT_MIN_LENGTH : WORD_MIN_LENGTH[level];
      if (length < min || length > WORD_MAX_LENGTH) return fail("length");
      seen.add(word);
    }
    value[field] = Array.from(seen);
    total += value[field].length;
  }
  if (total > WORDS_PER_DOC_MAX) return { ok: false, reason: "too_many" };
  return { ok: true, value };
}

/**
 * 寫入時的分類檢查：{ 分類鍵: [詞] }，可省略；詞必須在同一份的 zh 或 en。失敗只回欄位與原因。
 */
function validateCategories(raw, lists) {
  if (raw === undefined) return { ok: true, value: undefined };
  const fail = (reason) => ({ ok: false, reason, field: "categories" });
  if (!isPlainObject(raw)) return fail("shape");
  const listed = new Set([...lists.zh, ...lists.en]);
  const value = {};
  for (const [key, words] of Object.entries(raw)) {
    if (!CATEGORY_KEYS.includes(key)) return fail("unknown_category");
    if (!Array.isArray(words)) return fail("shape");
    if (words.length > WORDS_PER_DOC_MAX) return fail("too_many");
    const seen = new Set();
    for (const entry of words) {
      if (typeof entry !== "string" || entry.length > WORD_RAW_MAX_LENGTH) return fail("type");
      const word = normalizeEntry(entry);
      if (!listed.has(word)) return fail("not_listed");
      seen.add(word);
    }
    value[key] = Array.from(seen);
  }
  return { ok: true, value };
}

// 讀取時寬鬆：認不得的鍵與格式不對的部分略過，不影響詞庫本身。
function compileCategories(raw) {
  const byWord = new Map();
  if (!isPlainObject(raw)) return byWord;
  for (const key of CATEGORY_KEYS) {
    const words = Array.isArray(raw[key]) ? raw[key] : [];
    for (const entry of words) {
      if (typeof entry !== "string" || entry.length > WORD_RAW_MAX_LENGTH) continue;
      const word = normalizeEntry(entry);
      if (!byWord.has(word)) byWord.set(word, key);
    }
  }
  return byWord;
}

function compileWordLists(lists, categories) {
  const split = (words) => words.map((word) => Array.from(word));
  const phrase = (word) => {
    const parts = word.split(" ");
    const breaks = new Set();
    let at = 0;
    for (const part of parts.slice(0, -1)) {
      at += Array.from(part).length;
      breaks.add(at);
    }
    return { word, chars: Array.from(parts.join("")), breaks };
  };
  return Object.freeze({
    zh: split(lists.zh),
    en: split(lists.en.filter((word) => !word.includes(" "))),
    phrases: lists.en.filter((word) => word.includes(" ")).map(phrase),
    except: split(lists.except),
    categoryByWord: compileCategories(categories),
  });
}

/** 命中的 token 區間；碰到例外詞的不算。 */
function findHits(tokens, compiled) {
  if (!compiled) return [];
  const hits = [];
  const collect = (words, wholeLatinWord) => {
    for (const chars of words) {
      for (const start of findOccurrences(tokens, chars, wholeLatinWord)) {
        hits.push([start, start + chars.length, chars.join("")]);
      }
    }
  };
  collect(compiled.zh, false);
  collect(compiled.en, true);
  for (const entry of compiled.phrases) {
    for (const start of findPhraseOccurrences(tokens, entry)) {
      hits.push([start, start + entry.chars.length, entry.word, true]);
    }
  }
  if (hits.length === 0) return hits;

  const exceptions = [];
  for (const chars of compiled.except) {
    for (const start of findOccurrences(tokens, chars, false)) {
      exceptions.push([start, start + chars.length]);
    }
  }
  return hits.filter(([from, to]) => !exceptions.some(([exFrom, exTo]) => from < exTo && exFrom < to));
}

function maskText(text, tokens, hits) {
  const ranges = new Map();
  for (const [from, to, , isPhrase] of hits) {
    for (let i = from; i < to; i += 1) ranges.set(tokens[i].start, tokens[i].end);
    if (!isPhrase) continue;
    // 片語連中間的分隔一起遮。
    const first = tokens[from].start;
    for (const match of text.slice(first, tokens[to - 1].end).matchAll(CLUSTER_RE)) {
      ranges.set(first + match.index, first + match.index + match[0].length);
    }
  }
  let out = "";
  let cursor = 0;
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    out += text.slice(cursor, start) + MASK_CHAR;
    cursor = end;
  }
  return out + text.slice(cursor);
}

/**
 * 比對一段文字。一級優先；只有二級命中時才回遮過的版本。
 * @returns {{level: 0|1|2, masked: (string|null)}}
 */
function checkText(text, { level1 = null, level2 = null } = {}) {
  if (typeof text !== "string" || text.length === 0) return { level: 0, masked: null };
  const tokens = tokenize(text);
  if (findHits(tokens, level1).length > 0) return { level: 1, masked: null };
  const hits = findHits(tokens, level2);
  if (hits.length > 0) return { level: 2, masked: maskText(text, tokens, hits) };
  return { level: 0, masked: null };
}

/** 指定級別命中詞的分類：取位置最前面、有分類的那一個；都沒有回 uncategorized。 */
function categorizeText(text, level, { level1 = null, level2 = null } = {}) {
  if (typeof text !== "string") return UNCATEGORIZED;
  const compiled = level === 1 ? level1 : level2;
  const hits = findHits(tokenize(text), compiled).sort((a, b) => a[0] - b[0]);
  for (const [, , word] of hits) {
    const category = compiled.categoryByWord?.get(word);
    if (category) return category;
  }
  return UNCATEGORIZED;
}

module.exports = {
  CATEGORY_KEYS,
  UNCATEGORIZED,
  validateCategories,
  categorizeText,
  LEVEL_DOC_IDS,
  LIST_KEYS,
  WORD_MAX_LENGTH,
  WORDS_PER_DOC_MAX,
  MASK_CHAR,
  validateWordLists,
  compileWordLists,
  checkText,
};
