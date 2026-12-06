"use strict";

/**
 * 文档级符号 / 记号资源（Stage 2）：
 * - 从 List of Symbols / Nomenclature 等资源里解析表格与定义列表，建立全局符号注册表；
 * - 一个符号允许有多个定义（不同章节给出不同含义），不做一对一假设；
 * - 畸形表格（定义缺符号、符号缺定义、一行多义）保守处理：不臆造关联，
 *   保留原始行并标记 incomplete / ambiguous；
 * - 按块匹配符号时做记号归一化（斜体 v / 粗体 \mathbf{v} / 带上划线 \bar{v} / 希腊字母 /
 *   上下标 / 多字符符号），只在数学环境或词边界命中，避免 "a" 命中任意单词的子串；
 * - 匹配到的定义按局部上下文打分消歧；无法区分时明确标为 ambiguous，交 LLM（可选）或人工。
 */

const { splitLines } = require("./mdlines");

const GREEK = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε", zeta: "ζ",
  eta: "η", theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ", lambda: "λ", mu: "μ",
  nu: "ν", xi: "ξ", omicron: "ο", pi: "π", rho: "ρ", sigma: "σ", tau: "τ", upsilon: "υ",
  phi: "φ", varphi: "φ", chi: "χ", psi: "ψ", omega: "ω",
};
const GREEK_UPPER = {
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π", Sigma: "Σ",
  Upsilon: "Υ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
};
const GREEK_ALL = { ...GREEK, ...GREEK_UPPER };
const STYLE_MAP = {
  mathbf: "bold", boldsymbol: "bold", bm: "bold", vec: "bar", bar: "bar", overline: "bar",
  hat: "hat", tilde: "tilde", underline: "underline", mathrm: "roman", text: "roman", mathsf: "sans",
};

function stripMathDelims(s) {
  return String(s || "").replace(/^\$+|\$+$/g, "").replace(/^\\\(|\\\)$/g, "").replace(/^\\\[|\\\]$/g, "").trim();
}

/**
 * 记号归一化：拆出样式（粗体/上划线…）与基础串；希腊字母转 unicode，去掉上下标花括号。
 * @returns {{key:string, base:string, style:string, display:string, greek:boolean}}
 */
function normalizeSymbol(raw) {
  let s = stripMathDelims(raw);
  const display = s;
  let style = "normal";
  const m = /^\\(mathbf|boldsymbol|bm|vec|bar|overline|hat|tilde|underline|mathrm|text|mathsf)\s*\{([\s\S]*)\}$/.exec(s);
  if (m) {
    style = STYLE_MAP[m[1]] || "normal";
    s = m[2].trim();
  }
  s = s.replace(/\\left|\\right/g, "").replace(/\\,/g, " ").trim();
  const base = normalizeMathText(s).replace(/[\uE000\uE001]/g, "").replace(/\s+/g, "");
  const greek = /[α-ωΑ-Ωϑ]/.test(base) || /\\(alpha|beta|gamma|delta|epsilon|zeta|eta|theta|iota|kappa|lambda|mu|nu|xi|pi|rho|sigma|tau|upsilon|phi|chi|psi|omega|Gamma|Delta|Theta|Lambda|Xi|Pi|Sigma|Upsilon|Phi|Psi|Omega)\b/.test(s);
  return { key: `${style}@${base}`, base, style, display, greek };
}

/** 文本归一化：去数学定界符、样式包装占位、希腊命令→unicode、去上下标花括号 */
function normalizeMathText(text) {
  let s = String(text || "");
  s = s.replace(/\$\$?/g, " ");
  s = s.replace(
    /\\(mathbf|boldsymbol|bm|vec|bar|overline|hat|tilde|underline|mathrm|text|mathsf)\s*\{([^{}]*)\}/g,
    (_, cmd, inner) => `\uE000${inner}\uE001`
  );
  s = s.replace(/\\([A-Za-z]+)\b/g, (m0, name) => (GREEK_ALL[name] ? GREEK_ALL[name] : m0));
  s = s.replace(/[_^]\{([^{}]*)\}/g, (m0, inner) => m0[0] + inner);
  s = s.replace(/[{}]/g, "");
  return s;
}

/** 把表格行拆成单元格 */
function parseTableRow(line) {
  const t = String(line || "").trim();
  if (!t.startsWith("|")) return null;
  let cells = t.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
  if (!cells.length) return null;
  if (cells.every((c) => /^:?-{2,}:?$/.test(c) || c === "")) return null; // 分隔行
  return cells;
}

/** 单元格是否像"符号"（而不是被错放到符号列的定义） */
function isSymbolLike(cell) {
  const raw = String(cell || "").trim();
  if (!raw) return false;
  if (raw.length > 60) return false;
  const withoutMath = raw.replace(/\$[^$]*\$/g, " ").replace(/\\[A-Za-z]+/g, " ").replace(/[{}_^]/g, " ").trim();
  const words = withoutMath.split(/\s+/).filter(Boolean);
  if (words.length > 3) return false;
  if (/[.;]$/.test(raw) && !/^\$/.test(raw)) return false;
  return true;
}

/** "(1) a;(2) b;(3) c" → 多个定义 */
function splitDefinitions(def) {
  const text = String(def || "").trim();
  if (!text) return [];
  const parts = text.split(/(?=\(\d+\)\s)/).map((s) => s.trim()).filter(Boolean);
  if (parts.length <= 1) return [text];
  return parts.map((p) => p.replace(/^\(\d+\)\s*/, "").trim()).filter(Boolean);
}

/** 解析资源里的 markdown 表格；返回 {symbols, unresolved, tables} */
function parseSymbolTables(resources) {
  const symbols = [];
  const unresolved = [];
  const tables = [];

  const addSymbol = (rawSym, rawDef, meta) => {
    const norm = normalizeSymbol(rawSym);
    if (!norm.base) {
      unresolved.push({ ...meta, status: "unresolved", reason: "empty symbol after normalization", raw: rawSym });
      return;
    }
    const defs = splitDefinitions(rawDef);
    const definitions = defs.length
      ? defs.map((meaning) => ({ meaning, source: meta.heading, status: "parsed" }))
      : [{ meaning: "", source: meta.heading, status: "missing-definition" }];
    symbols.push({ ...norm, definitions, source: meta.heading, resourceId: meta.resourceId, lineRange: meta.lineRange, raw: rawSym });
  };

  for (const res of resources) {
    const lines = splitLines(res.content || "");
    // 表格块
    let i = 0;
    while (i < lines.length) {
      if (!/^\s*\|/.test(lines[i])) {
        i++;
        continue;
      }
      const start = i;
      while (i < lines.length && /^\s*\|/.test(lines[i])) i++;
      const block = lines.slice(start, i);
      const rows = [];
      for (let j = 0; j < block.length; j++) {
        const cells = parseTableRow(block[j]);
        if (!cells) continue;
        if (cells.length >= 2 && /^(symbols?|notation|definitions?|meaning|description|quantity|unit)$/i.test(cells[0].trim())) {
          continue; // 表头
        }
        rows.push({ cells, line: res.lineRange[0] + start + j });
      }
      if (rows.length) tables.push({ resourceId: res.id, heading: res.heading, lineRange: res.lineRange, rowCount: rows.length, raw: block.join("\n") });
      for (const row of rows) {
        const meta = { resourceId: res.id, heading: res.heading, lineRange: res.lineRange, tableRow: row.line, rawRow: row.cells.join(" | ") };
        const symCell = row.cells[0] || "";
        const defCell = row.cells.slice(1).filter((c) => c !== "").join(" | ");
        if (!symCell && !defCell) continue;
        if (!symCell) {
          // 定义没有符号：不臆造符号，单独记录供人工复核
          unresolved.push({ ...meta, kind: "missing-symbol", status: "incomplete", candidateDefinition: defCell, reason: "definition cell without a symbol cell" });
          continue;
        }
        if (!isSymbolLike(symCell)) {
          unresolved.push({ ...meta, kind: "definition-in-symbol-cell", status: "incomplete", candidateDefinition: [symCell, defCell].filter(Boolean).join(" | "), reason: "first cell looks like a definition, not a symbol" });
          continue;
        }
        addSymbol(symCell, defCell, meta);
      }
    }
    // HTML 表格（部分 md-clean 版本把符号表输出成 <table><tr><td>符号</td><td>定义</td>，
    // 且整表可能挤在同一行）：逐 <tr> 解析；rowspan 续行（整行只有一个定义单元格）
    // 并入上一个符号的定义列表，不臆造新符号。
    let lastHtmlSymbol = null;
    lines.forEach((line, idx) => {
      if (!/<t[dh][^>]*>/i.test(line)) return;
      const rowHtml = [];
      const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
      let rm;
      while ((rm = rowRe.exec(line))) rowHtml.push(rm[1]);
      if (!rowHtml.length) rowHtml.push(line); // 没有 <tr> 包裹的散单元格
      for (const html of rowHtml) {
        const cells = [...html.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) =>
          m[1].replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/\s+/g, " ").trim()
        );
        if (!cells.length || cells.every((c) => !c)) continue;
        const meta = { resourceId: res.id, heading: res.heading, lineRange: res.lineRange, tableRow: res.lineRange[0] + idx, rawRow: html.replace(/\s+/g, " ").trim().slice(0, 200) };
        if (cells.length === 1 || !cells.slice(1).some(Boolean)) {
          // rowspan 续行 / 只有定义的行：并入上一个符号；没有可依附符号时记 unresolved
          const def = cells.filter(Boolean).join(" | ");
          if (lastHtmlSymbol && def) {
            if (!lastHtmlSymbol.definitions.some((d) => d.meaning === def)) {
              lastHtmlSymbol.definitions.push({ meaning: def, source: res.heading, status: "parsed" });
            }
          } else if (def) {
            unresolved.push({ ...meta, kind: "missing-symbol", status: "incomplete", candidateDefinition: def, reason: "HTML table row without a symbol cell" });
          }
          continue;
        }
        if (!cells[0]) {
          unresolved.push({ ...meta, kind: "missing-symbol", status: "incomplete", candidateDefinition: cells.filter(Boolean).join(" | "), reason: "HTML table row with empty symbol cell" });
          continue;
        }
        if (!isSymbolLike(cells[0])) {
          unresolved.push({ ...meta, kind: "definition-in-symbol-cell", status: "incomplete", candidateDefinition: cells.filter(Boolean).join(" | "), reason: "HTML table first cell looks like a definition" });
          continue;
        }
        const before = symbols.length;
        addSymbol(cells[0], cells.slice(1).filter(Boolean).join(" | "), meta);
        if (symbols.length > before) lastHtmlSymbol = symbols[symbols.length - 1];
      }
    });

    // 纯文本定义行（部分版本无表格：`F (1) frictional force…` / `$D_{\mathrm{A}}$ dissipation rate…`）
    if (res.kind === "symbols") {
      const plainRe = /^\s*(\$[^$]+\$|[A-Z][A-Z0-9]{0,7}|[A-Z]|[a-z])\s{1,}(\(.*|[a-z].*)$/;
      lines.forEach((line, idx) => {
        const t = line.trim();
        if (!t || /^[|<$#]/.test(t)) return;
        const m = plainRe.exec(t);
        if (!m) return;
        const def = m[2].trim();
        if (def.length < 3 || !/[a-z(]/.test(def)) return;
        addSymbol(m[1], def, { resourceId: res.id, heading: res.heading, lineRange: res.lineRange, tableRow: res.lineRange[0] + idx, rawRow: t });
      });
    }

    // 定义列表（Example of Nomenclature 之类：`$符号$ 定义`）
    if (res.kind === "nomenclature") {
      lines.forEach((line, idx) => {
        const m = /^\s*(\$[^$]+\$)\s+(.+)$/.exec(line.trim());
        if (!m) return;
        addSymbol(m[1], m[2], { resourceId: res.id, heading: res.heading, lineRange: res.lineRange, tableRow: res.lineRange[0] + idx, rawRow: line.trim() });
      });
    }
  }

  // 同一 key 合并定义（同义不同行）
  const byKey = new Map();
  for (const s of symbols) {
    const cur = byKey.get(s.key);
    if (!cur) {
      byKey.set(s.key, { ...s, definitions: [...s.definitions], sources: [s.source], raws: [s.raw] });
      continue;
    }
    for (const d of s.definitions) {
      if (!cur.definitions.some((x) => x.meaning === d.meaning && x.source === d.source)) cur.definitions.push(d);
    }
    if (!cur.sources.includes(s.source)) cur.sources.push(s.source);
    if (!cur.raws.includes(s.raw)) cur.raws.push(s.raw);
  }
  return { symbols: [...byKey.values()], unresolved, tables };
}

// ---------------------------------------------------------------------------
// 块内符号匹配
// ---------------------------------------------------------------------------

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 为符号构造匹配正则（在归一化文本上匹配；样式符号在原始文本上匹配样式包装） */
function matcherFor(entry, rawText) {
  const base = entry.base;
  if (!base) return null;
  const esc = escapeRe(base).replace(/\\ /g, "\\s+");
  if (entry.style === "normal") {
    const before = /^[A-Za-z0-9]/.test(base) ? "(?<![A-Za-z0-9_\\uE000\\uE001])" : "(?<![A-Za-z0-9_])";
    const after = /[A-Za-z0-9]$/.test(base) ? "(?![A-Za-z0-9_\\uE000\\uE001])" : "(?![A-Za-z0-9_])";
    return new RegExp(before + esc + after, "g");
  }
  // 样式符号：原始文本里必须出现对应包装
  const wrappers = entry.style === "bold" ? "(?:mathbf|boldsymbol|bm)" : entry.style === "bar" ? "(?:vec|bar|overline)" : entry.style === "hat" ? "hat" : entry.style === "tilde" ? "tilde" : "\\w+";
  const p = new RegExp(`\\\\(${wrappers})\\s*\\{\\s*${esc}\\s*\\}`, "g");
  // 在归一化文本里样式包装被替换为占位符：改为匹配占位符形式
  return { styleOnly: true, re: p };
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "their", "such", "when", "which", "where",
  "rate", "rate;", "unit", "value", "number", "coefficient", "constant", "symbol", "defined", "definition",
]);

function scoreDefinition(def, text) {
  const meaning = String(def.meaning || "").toLowerCase();
  const words = (meaning.match(/[a-z][a-z\-]{3,}/g) || []).filter((w) => !STOPWORDS.has(w));
  let score = 0;
  const hay = String(text || "").toLowerCase();
  for (const w of new Set(words)) if (hay.includes(w)) score++;
  return score;
}

function evidenceFor(normText, index, span) {
  const start = Math.max(0, index - 220);
  const end = Math.min(normText.length, index + span + 220);
  let s = normText.slice(start, end).replace(/\s+/g, " ").trim();
  if (s.length > 220) s = s.slice(0, 220) + "…";
  return s;
}

/**
 * 为每个块附上 symbolRefs（只含该块真正用到的符号；不把整张符号表塞进每块）。
 * @param {Array} chunks 块（需 content）
 * @param {Array} symbols buildRegistry 输出
 * @param {{maxPerChunk?:number}} opts
 */
function attachSymbolRefs(chunks, symbols, { maxPerChunk = 12 } = {}) {
  const out = [];
  for (const chunk of chunks) {
    const raw = String(chunk.content || "");
    const norm = normalizeMathText(raw);
    const refs = [];
    for (const entry of symbols) {
      const m = matcherFor(entry);
      if (!m) continue;
      const styled = !(m instanceof RegExp);
      const re = styled ? m.re : m;
      const hay = styled ? raw : norm;
      let count = 0;
      let firstIdx = -1;
      let firstSpan = 0;
      re.lastIndex = 0;
      let mm;
      while ((mm = re.exec(hay)) && count < 50) {
        count++;
        if (firstIdx < 0) {
          firstIdx = mm.index;
          firstSpan = mm[0].length;
        }
      }
      if (!count) continue;
      // 消歧：按定义关键词与块文本的匹配度打分
      const defs = entry.definitions.filter((d) => d.meaning);
      let chosen = [];
      let status = "resolved";
      if (!defs.length) {
        status = "unresolved";
      } else if (defs.length === 1) {
        chosen = [defs[0]];
      } else {
        const scored = defs.map((d) => ({ d, score: scoreDefinition(d, raw) })).sort((a, b) => b.score - a.score);
        const top = scored[0];
        const second = scored[1];
        if (top.score > 0 && (!second || top.score > second.score)) {
          chosen = [top.d];
        } else {
          status = "ambiguous";
          chosen = defs;
        }
      }
      refs.push({
        symbol: entry.display,
        key: entry.key,
        base: entry.base,
        style: entry.style,
        occurrences: count,
        status,
        definitions: chosen.map((d) => ({ meaning: d.meaning, source: d.source, status: d.status })),
        definition: chosen.length === 1 ? chosen[0].meaning : undefined,
        candidates: status === "ambiguous" ? defs.map((d) => ({ meaning: d.meaning, source: d.source })) : undefined,
        evidence: evidenceFor(norm, Math.max(0, firstIdx), firstSpan),
      });
    }
    refs.sort((a, b) => b.occurrences - a.occurrences);
    out.push({
      symbolRefs: refs.slice(0, maxPerChunk),
      symbolRefsTruncated: Math.max(0, refs.length - maxPerChunk),
      symbolRefCount: refs.length,
    });
  }
  return out;
}

/** 注册表摘要（meta / UI 用） */
function registrySummary(symbols, unresolved) {
  return {
    symbols: symbols.length,
    definitions: symbols.reduce((n, s) => n + s.definitions.filter((d) => d.meaning).length, 0),
    ambiguousSymbols: symbols.filter((s) => s.definitions.filter((d) => d.meaning).length > 1).length,
    unresolvedRows: unresolved.length,
  };
}

module.exports = {
  normalizeSymbol,
  normalizeMathText,
  parseSymbolTables,
  attachSymbolRefs,
  registrySummary,
  scoreDefinition,
  isSymbolLike,
  splitDefinitions,
};
