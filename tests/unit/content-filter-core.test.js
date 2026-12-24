"use strict";

// 比對核心。詞庫一律用假詞。

const {
  WORDS_PER_DOC_MAX,
  validateWordLists,
  compileWordLists,
  checkText,
  validateCategories,
  categorizeText,
} = require("../../functions/content-filter-core");

const compile = (zh = [], en = [], except = []) => compileWordLists({ zh, en, except });

const lists = {
  level1: compile(["甲乙丙"], ["qzvk"], ["甲乙丙丁"]),
  level2: compile(["戊己", "庚辛壬"], ["zzqx"], ["戊己癸"]),
};

const level = (text) => checkText(text, lists).level;

describe("中文詞", () => {
  test.each([
    ["相連", "前面庚辛壬後面"],
    ["每個字之間都有空白", "庚 辛 壬"],
    ["每個字之間都有符號", "庚.辛*壬"],
    ["表情符號分隔", "庚🙂辛🙂壬"],
    ["換行分隔", "庚\n辛\n壬"],
    ["零寬字元", "庚\u200B辛\u200D壬"],
    ["不可見填充字元", "庚\u3164辛\uFE0F壬"],
    ["兩字詞單獨拆開", "戊 己"],
  ])("命中：%s", (_label, text) => {
    expect(level(text)).toBe(2);
  });

  test.each([
    ["只有一處有分隔（前）", "庚。辛壬"],
    ["只有一處有分隔（後）", "庚辛，壬"],
    ["中間夾別的字", "庚的辛壬"],
    ["順序不同", "壬辛庚"],
    ["只有一部分", "庚辛"],
  ])("不命中：%s", (_label, text) => {
    expect(level(text)).toBe(0);
  });
});

describe("兩字詞中間有一個間隔", () => {
  const long = (gap) => `長句戊${gap}己長句`;

  test.each([
    "。", "．", ".", "，", ",", "、", "､", "；", ";", "：", ":", "！", "!", "？", "?",
    "\n", "\r\n", "\u2028", "…", "……", "⋯", "～", "~", "〜",
    " 。 ", "。*", "-，", "😀。", " \n ",
  ])("a. 句讀類 %j 不算", (gap) => {
    expect(level(`戊${gap}己`)).toBe(0);
    expect(level(long(gap))).toBe(0);
  });

  test.each([
    '"', "'", "＂", "＇", "“", "”", "‘", "’", "‚", "„", "「", "」", "『", "』", "｢", "｣", "﹁", "﹂", "〝", "〞",
    "《", "》", "〈", "〉", "«", "»", "‹", "›",
    "(", ")", "（", "）", "[", "]", "［", "］", "{", "}", "｛", "｝", "【", "】", "〔", "〕", "〖", "〗", "︵", "︶",
    "—", "——", "–", "―", "︱", "︲",
  ])("a. 引號、書名號、括號、破折號 %j 不算", (gap) => {
    expect(level(`戊${gap}己`)).toBe(0);
    expect(level(long(gap))).toBe(0);
  });

  test("a. 引號結尾接下一字、引號夾空白、括號夾在中間都不算", () => {
    for (const text of ["他說「戊」己好", "長句戊」 己長句", "戊 「 己", "戊*「己", "長句戊（）己長句"]) {
      expect(level(text)).toBe(0);
    }
  });

  test.each(["-", "－", "‐", "_", "＿", "*", "/", "|", "·", "・"])("c. %j 仍算", (gap) => {
    expect(level(long(gap))).toBe(2);
  });

  test.each([
    ["半形空白", " "],
    ["全形空白", "\u3000"],
    ["定位字元", "\t"],
    ["多個空白", "   "],
    ["emoji", "😀"],
    ["ZWJ 組合", "👨\u200D👩\u200D👧"],
    ["膚色", "👍🏽"],
    ["旗幟", "🇹🇼"],
    ["標籤旗幟", "🏴\u{E0067}\u{E0062}\u{E007F}"],
    ["變體選擇符", "❤\uFE0F"],
    ["emoji 加空白", " 😀 "],
  ])("b. 只有%s：單獨拆開才算", (_label, gap) => {
    expect(level(`戊${gap}己`)).toBe(2);
    expect(level(long(gap))).toBe(0);
    expect(level(`前戊${gap}己`)).toBe(0);
    expect(level(`戊${gap}己後`)).toBe(0);
  });

  test.each([
    "長句，戊 己，長句", "長句 戊 己 長句", "！戊 己", "戊 己。長句", "長句\n戊😀己",
  ])("b. 前後都有分隔：%j 算", (text) => {
    expect(level(text)).toBe(2);
  });

  test.each(["*", "_", "-", "/", "|", "＊", "·", "+", " * ", " - ", "😀*", "* "])("c. 其他符號 %j 算", (gap) => {
    expect(level(`戊${gap}己`)).toBe(2);
    expect(level(long(gap))).toBe(2);
  });

  test("相連與零寬等不可見字元不算間隔", () => {
    for (const gap of ["", "\u200B", "\u200D", "\uFE0F", "\u3164", "\u00AD"]) {
      expect(level(long(gap))).toBe(2);
    }
  });

  test("英文兩字母詞同一套判斷", () => {
    const two = { level2: compile([], ["qz"]) };
    const hit = (text) => checkText(text, two).level;
    expect(hit("q z")).toBe(2);
    expect(hit("q*z")).toBe(2);
    expect(hit("q.z")).toBe(0);
    expect(hit("q\nz")).toBe(0);
    expect(hit("你q z好")).toBe(0);
    expect(hit("你q-z好")).toBe(2);
  });

  test("兩字例外詞同一套判斷", () => {
    const withExcept = { level2: compile(["庚壬癸"], [], ["壬癸"]) };
    const hit = (text) => checkText(text, withExcept).level;
    expect(hit("庚 壬 癸")).toBe(0);
    expect(hit("庚*壬*癸")).toBe(0);
    expect(hit("庚。壬。癸")).toBe(2);
  });

  test("三字以上不分間隔種類", () => {
    for (const gap of ["。", "\n", " ", "*", "～", "「", "」", "）", "—"]) {
      expect(level(`長句庚${gap}辛${gap}壬長句`)).toBe(2);
    }
  });
});

describe("例外詞", () => {
  test("命中範圍碰到例外詞就不算", () => {
    expect(level("戊己癸很好")).toBe(0);
    expect(level("甲乙丙丁")).toBe(0);
  });

  test("同一段文字裡沒碰到例外詞的那次照算", () => {
    expect(checkText("戊己癸和戊己", lists)).toEqual({ level: 2, masked: "戊己癸和＊＊" });
  });

  test("一級的例外詞不放行二級，反之亦然", () => {
    const cross = { level1: compile(["甲乙丙"]), level2: compile(["戊己"], [], ["甲乙丙"]) };
    expect(checkText("甲乙丙", cross).level).toBe(1);
  });
});

describe("英文詞", () => {
  test.each([
    ["單獨", "zzqx"],
    ["大寫", "ZzQx!"],
    ["全形", "ｚｚｑｘ"],
    ["逐字拆開", "z.z.q.x"],
    ["拆開加空白", "so z z q x here"],
    ["緊貼中文", "你好zzqx啊"],
    ["夾零寬字元", "zz\u200Bqx"],
  ])("命中：%s", (_label, text) => {
    expect(level(text)).toBe(2);
  });

  test.each([
    ["字中字（前）", "azzqx"],
    ["字中字（後）", "zzqxs"],
    ["緊貼數字", "zzqx2"],
    ["緊貼帶重音的字母", "ézzqx"],
    ["只拆一處", "zz qx"],
    ["拆開但尾端黏著別的字", "z z q xy"],
    ["拆開但開頭黏著別的字", "az z q x"],
  ])("不命中：%s", (_label, text) => {
    expect(level(text)).toBe(0);
  });
});

describe("分級與遮字", () => {
  test("一級優先，不回遮字版本", () => {
    expect(checkText("戊己 甲乙丙", lists)).toEqual({ level: 1, masked: null });
    expect(level("q z v k")).toBe(1);
  });

  test("遮成等長全形星號，其他字元原樣保留", () => {
    expect(checkText("Hi，戊己！ZZQX。", lists).masked).toBe("Hi，＊＊！＊＊＊＊。");
    expect(checkText("庚 辛 壬", lists).masked).toBe("＊ ＊ ＊");
    expect(checkText("😀庚辛壬😀", lists).masked).toBe("😀＊＊＊😀");
  });

  test("沒給詞庫、空字串、非字串都放行", () => {
    expect(checkText("戊己")).toEqual({ level: 0, masked: null });
    expect(checkText("戊己", { level1: null, level2: null }).level).toBe(0);
    expect(checkText("", lists).level).toBe(0);
    expect(checkText(undefined, lists).level).toBe(0);
  });

  test("只給一級時二級詞不擋（私訊用）", () => {
    expect(checkText("戊己", { level1: lists.level1 }).level).toBe(0);
  });
});

describe("控制字元", () => {
  const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const SKIPPED = [...range(0x00, 0x08), ...range(0x0e, 0x1f), ...range(0x7f, 0x84), ...range(0x86, 0x9f)];
  const KEPT = [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x85];
  const chr = (code) => String.fromCharCode(code);
  const hex = (codes) => codes.map((code) => [code.toString(16).padStart(4, "0"), chr(code)]);

  test.each(hex(SKIPPED))("U+%s 略過：三字詞一級、兩字詞二級、遮字只換詞的字", (_code, c) => {
    expect(level(`前甲${c}乙丙後`)).toBe(1);
    expect(level(`甲${c}乙${c}丙`)).toBe(1);
    expect(checkText(`前戊${c}己後`, lists)).toEqual({ level: 2, masked: `前＊${c}＊後` });
    expect(checkText(`${c}戊己${c}，好`, lists)).toEqual({ level: 2, masked: `${c}＊＊${c}，好` });
  });

  test.each(hex(KEPT))("U+%s 仍是間隔", (_code, c) => {
    expect(level(`前甲${c}乙丙後`)).toBe(0);
    expect(level(`甲${c}乙${c}丙`)).toBe(1);
    expect(level(`前戊${c}己後`)).toBe(0);
  });

  test.each(hex([...SKIPPED, ...KEPT]))("詞裡夾 U+%s：詞庫驗證拒絕", (_code, c) => {
    expect(validateWordLists({ zh: [`戊${c}己`], en: [], except: [] }, 2))
      .toEqual({ ok: false, reason: "characters", field: "zh", index: 0 });
  });
});

describe("詞庫格式", () => {
  const doc = (patch) => ({ zh: [], en: [], except: [], ...patch });

  test("正規化並去重", () => {
    expect(validateWordLists(doc({ en: [" ＺＺＱＸ ", "zzqx"] }), 2)).toEqual({
      ok: true,
      value: { zh: [], en: ["zzqx"], except: [] },
    });
  });

  test("一級至少 3 個字，二級與例外詞至少 2 個字", () => {
    expect(validateWordLists(doc({ zh: ["戊己"] }), 1)).toMatchObject({ ok: false, reason: "length" });
    expect(validateWordLists(doc({ zh: ["戊己"] }), 2).ok).toBe(true);
    expect(validateWordLists(doc({ except: ["戊己"] }), 1).ok).toBe(true);
    expect(validateWordLists(doc({ zh: ["戊"] }), 2)).toMatchObject({ ok: false, reason: "length" });
    expect(validateWordLists(doc({ zh: ["戊".repeat(21)] }), 2)).toMatchObject({ ok: false, reason: "length" });
  });

  test.each([
    ["含空白", { zh: ["戊 己"] }],
    ["含符號", { en: ["zz-qx"] }],
    ["空字串", { zh: [""] }],
    ["英文欄放中文", { en: ["戊己"] }],
    ["中文欄放英文", { zh: ["zzqx"] }],
    ["不是字串", { zh: [12] }],
    ["缺欄位", { except: undefined }],
  ])("拒絕：%s", (_label, patch) => {
    expect(validateWordLists(doc(patch), 2).ok).toBe(false);
  });

  test("一份最多 300 詞（三欄合計）", () => {
    const en = Array.from({ length: WORDS_PER_DOC_MAX }, (_, i) => `zz${i}`);
    expect(validateWordLists(doc({ en }), 2).ok).toBe(true);
    expect(validateWordLists(doc({ en, except: ["戊己"] }), 2)).toMatchObject({ ok: false, reason: "too_many" });
  });

  test("失敗結果不帶詞", () => {
    const result = validateWordLists(doc({ zh: ["戊己", "庚 辛"] }), 2);
    expect(result).toEqual({ ok: false, reason: "characters", field: "zh", index: 1 });
  });
});

describe("分類", () => {
  const sets = {
    level1: compileWordLists({ zh: ["甲乙丙", "丁戊己"], en: ["qzvk"], except: ["甲乙丙丁"] }, {
      drugs: ["丁戊己"], threat: ["甲乙丙"],
    }),
    level2: compileWordLists({ zh: ["庚辛"], en: [], except: [] }, { insult: ["庚辛"] }),
  };

  test.each([
    ["取位置最前面的", "前甲乙丙中丁戊己", 1, "threat"],
    ["順序相反", "前丁戊己中甲乙丙", 1, "drugs"],
    ["最前面的沒分類就往後找", "qzvk 然後丁戊己", 1, "drugs"],
    ["例外詞蓋掉的不算", "甲乙丙丁，丁戊己", 1, "drugs"],
    ["二級看二級", "丁戊己庚辛", 2, "insult"],
    ["沒命中", "一般文字", 1, "uncategorized"],
  ])("%s", (_label, text, level, expected) => {
    expect(categorizeText(text, level, sets)).toBe(expected);
  });

  test("沒有詞庫不丟例外", () => {
    expect(categorizeText("甲乙丙", 1, {})).toBe("uncategorized");
    expect(categorizeText(undefined, 1, sets)).toBe("uncategorized");
  });

  test.each([null, "x", [], { bad: ["甲乙丙"] }, { drugs: 1 }, { drugs: [1, null] }])("壞的分類 %j 不影響比對", (categories) => {
    const compiled = compileWordLists({ zh: ["甲乙丙"], en: [], except: [] }, categories);
    expect(checkText("甲乙丙", { level1: compiled }).level).toBe(1);
    expect(categorizeText("甲乙丙", 1, { level1: compiled })).toBe("uncategorized");
  });

  test.each([
    [null, "shape"],
    [{ other: [] }, "unknown_category"],
    [{ drugs: "甲乙丙" }, "shape"],
    [{ drugs: [1] }, "type"],
    [{ drugs: ["沒在清單"] }, "not_listed"],
  ])("寫入檢查拒絕 %j", (raw, reason) => {
    expect(validateCategories(raw, { zh: ["甲乙丙"], en: [] })).toEqual({ ok: false, reason, field: "categories" });
  });

  test("寫入檢查：可省略；詞會正規化", () => {
    expect(validateCategories(undefined, { zh: [], en: [] })).toEqual({ ok: true, value: undefined });
    expect(validateCategories({ profanity: [" QZVK ", "qzvk"] }, { zh: [], en: ["qzvk"] }))
      .toEqual({ ok: true, value: { profanity: ["qzvk"] } });
  });
});
