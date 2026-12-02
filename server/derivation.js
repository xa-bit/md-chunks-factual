"use strict";

/**
 * 派生上下文（推导类文献的问题生成增强）：
 *
 * 1. 公式/表格原子化：display 公式（$$..$$、\[..\]、equation/align 等环境）与表格行块
 *    是不可分割单元；句子级切分前先保护行内公式与小数（3.14 不被当作句号）。
 * 2. 引用回溯（显式逻辑依赖边）：扫描块内对前文的引用（Eq. (5)、\eqref、Section 2.1、
 *    Fig. 3、Table 2、式(5)…），在被引的更早块中定位目标（\tag/行尾编号的公式块、
 *    编号章节标题、图表题注），截取"前提片段"构成该块的前提包（premise）。
 * 纯本地正则实现，无 LLM 成本。
 */

const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---------------------------------------------------------------------------
// 原子化：句子切分（保护行内公式 / 小数）与块级单元识别
// ---------------------------------------------------------------------------

/** 保护性句子切分：句末终止符后须跟空白/结尾才断句（小数、缩写、公式不误切） */
function splitSentencesProtected(text) {
  const prot = [];
  const guarded = String(text).replace(
    /\$[^$\n]+\$|\\(?:eqref|ref|cite|tag)\{[^}]*\}|\d+\.\d+|\b(?:et al|e\.g|i\.e|cf|vs|Figs?|Eqs?|No|approx|etc)\./g,
    (m) => {
      prot.push(m);
      return `\u0000${prot.length - 1}\u0000`;
    }
  );
  const parts = [];
  let start = 0;
  const re = /[.!?。！？]+/g;
  let m;
  while ((m = re.exec(guarded))) {
    const after = m.index + m[0].length;
    const c = guarded[after];
    if (c === undefined || /\s/.test(c)) {
      parts.push(guarded.slice(start, after));
      start = after;
    }
  }
  if (start < guarded.length) parts.push(guarded.slice(start));
  return parts.map((p) => p.replace(/\u0000(\d+)\u0000/g, (_, i) => prot[Number(i)]));
}

/** 截取尾部片段：超长时从下一个空白开始，避免把单词或 $..$ 行内公式切成半截 */
function tailAligned(text, maxLen) {
  const t = String(text || "").trim();
  if (t.length <= maxLen) return t;
  let out = t.slice(t.length - maxLen);
  const ws = out.search(/\s/);
  if (ws > 0) out = out.slice(ws + 1);
  // 起点落在 $..$ 内：跳过该公式的闭合符，宁可少一句前置语，也不输出半截 TeX
  if ((out.match(/\$/g) || []).length % 2 === 1) {
    const close = out.indexOf("$");
    if (close >= 0) out = out.slice(close + 1).replace(/^[\s,;:.)\]}]+/, "");
  }
  return out.trim();
}

/** 是否为块级单元段落（整段是 display 公式或表格） */
function isBlockParagraph(p) {
  const t = p.trim();
  return (
    (/^\$\$[\s\S]*\$\$$/.test(t) && t.includes("\n")) ||
    /^\\\[/.test(t) ||
    /^\\begin\{(equation|align|gather|eqnarray|multline)\*?\}/.test(t) ||
    (/^[ \t]*\|/.test(t) && /^[ \t]*\|[^\n]*\|[ \t]*$/m.test(t))
  );
}

/** 公式块结尾的编号提取：$$...\tag{5}$$ 或 $$...(5)$$ / 行尾 (5) */
function eqLabelOf(block) {
  const tag = /\\tag\{([^}]+)\}/.exec(block);
  if (tag) return tag[1].trim();
  const tail = /\((\s*[A-Za-z]?\d+(?:\.\d+)*[A-Za-z]?\s*)\)\s*\$*$/.exec(block.replace(/\s+$/, ""));
  if (tail) return tail[1].trim();
  return null;
}

/**
 * 公式解释句粘连：块级单元吸收其前的引导句与其后以 where/式中 等开头的解释句，
 * 保证"公式 + 引导句 + where 定义"不被切到不同块。
 */
const TRAIL_EXPLAIN_RE = /^(where|whereas|in which|with |here |here,|thus |i\.e\.|substitut|insert|其中|式中|这里|即|代入|将)/i;
function glueAtoms(atoms) {
  const out = [];
  for (const a of atoms) {
    const prev = out[out.length - 1];
    if (a.block && prev && !prev.block && prev.text.length <= 400) {
      // 引导句并入公式块（同段或跨段皆可，保持就近粘连）
      prev.block = true;
      prev.text = prev.text + "\n" + a.text;
      continue;
    }
    out.push({ ...a });
  }
  // 尾部解释句并入前一块级单元
  for (let i = out.length - 1; i >= 0; i--) {
    if (!out[i].block || i === out.length - 1) continue;
    const next = out[i + 1];
    if (next.block || next.merged) continue;
    if (TRAIL_EXPLAIN_RE.test(next.text) && next.text.length <= 600) {
      out[i].text = out[i].text + "\n" + next.text;
      next.merged = true;
    }
  }
  return out.filter((a) => !a.merged);
}

/** 把一段文本切成原子单元序列 [{text, block, para}]（para = 段落序号） */
function tokenizeContent(content) {
  const atoms = [];
  String(content || "")
    .split(/\n\n+/)
    .forEach((p, pi) => {
      const t = p.trim();
      if (!t) return;
      if (isBlockParagraph(p) || /^\$\$/.test(t)) {
        atoms.push({ text: t, block: true, para: pi });
      } else {
        for (const s of splitSentencesProtected(p)) {
          const st = s.trim();
          if (st) atoms.push({ text: st, block: false, para: pi });
        }
      }
    });
  return glueAtoms(atoms);
}

// ---------------------------------------------------------------------------
// 引用提取（对前文的显式依赖）
// ---------------------------------------------------------------------------

const REF_PATTERNS = [
  // 编号支持多级（Eq. 5.13 / Table 5.1 / Fig. 3.6）：此前只取首段数字，
  // 会把 "Eq. 5.13" 截成 "5"，导致公式前提永远定位失败、图表前提张冠李戴。
  // name = 产物中的英文引用名（产物文件统一纯英文，供下游 LLM 流水线使用）。
  { type: "eq", re: /(?:Eqs?|Equations?|式|方程)\s*[.:]?\s*\(?\s*(\d{1,3}(?:\.\d{1,3})*[A-Za-z]?)\s*\)?/g, name: (l) => `Eq (${l})` },
  { type: "eq", re: /\\eqref\{([^}]+)\}/g, name: (l) => `Eq (${l})` },
  { type: "sec", re: /(?:Sections?|Secs?|Sect\.?|节)\s*[.:]?\s*(\d{1,2}(?:\.\d{1,2}){0,3})/g, name: (l) => `Section ${l}` },
  { type: "app", re: /(?:Appendix|Appendices|附录)\s*([A-Z](?:\d+)?|\d+)/g, name: (l) => `Appendix ${l}` },
  { type: "fig", re: /(?:Figs?|Figures?|图)\s*[.:]?\s*(\d{1,3}(?:\.\d{1,3})*[A-Za-z]?)/g, name: (l) => `Figure ${l}` },
  { type: "tab", re: /(?:Tables?|表)\s*[.:]?\s*(\d{1,3}(?:\.\d{1,3})*[A-Za-z]?)/g, name: (l) => `Table ${l}` },
];

/** 提取文本中对前文的引用（按 pattern 分组去重；首个出现的 pattern 优先） */
function extractReferences(text) {
  const seen = new Set();
  const refs = [];
  for (const { type, re, name } of REF_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(String(text || "")))) {
      const label = String(m[1]).trim();
      const key = type + ":" + label;
      if (!label || seen.has(key)) continue;
      seen.add(key);
      refs.push({ type, label, name: name(label) });
    }
  }
  return refs;
}

// ---------------------------------------------------------------------------
// 前提定位：在被引的更早块中找目标片段
// ---------------------------------------------------------------------------

/** 找带编号的公式块（含其前引导句） */
function findEqSnippet(body, label) {
  const re = /\$\$[\s\S]*?\$\$|\\begin\{(equation|align|gather|eqnarray|multline)\*?\}[\s\S]*?\\end\{\1\*?\}/g;
  let m;
  while ((m = re.exec(body))) {
    const block = m[0];
    const l = eqLabelOf(block);
    if (l !== null && l === String(label)) {
      // 引导语只取公式前的最后一段（避免跨段拼接），再取该段末句；超长按词/公式边界截尾
      const before = body.slice(Math.max(0, m.index - 1200), m.index);
      const paras = before.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
      const para = paras.length ? paras[paras.length - 1] : "";
      const sentences = splitSentencesProtected(para).map((s) => s.trim()).filter(Boolean);
      const lead = tailAligned(sentences.length ? sentences[sentences.length - 1] : para, 400);
      return (lead ? lead + "\n" : "") + block.trim();
    }
  }
  return null;
}

/** 找编号章节标题 + 其后首句 */
function findSectionSnippet(body, label) {
  const re = new RegExp(`^#{1,6}\\s*${escRe(label)}[\\s:.].*$`, "m");
  const m = re.exec(body);
  if (!m) return null;
  const after = body.slice(m.index + m[0].length, m.index + m[0].length + 600).trim();
  const first = splitSentencesProtected(after).filter((s) => s.trim()).slice(0, 2).join(" ");
  return m[0] + (first ? "\n" + first : "");
}

/** 找图表题注行 */
function findCaptionSnippet(body, type, label) {
  const words = type === "fig" ? "(?:Figure|Fig\\.?|图)" : "(?:Table|表)";
  const re = new RegExp(`^.*${words}\\s*[.:]?\\s*${escRe(label)}\\b.*$`, "m");
  const m = re.exec(body);
  if (!m) return null;
  return m[0].trim();
}

/** 找 Appendix 标题章节（含其首句）——附录通常位于文末，需向后搜索 */
function findAppendixSnippet(body, label) {
  const re = new RegExp(`^#{1,6}\\s*Appendix\\s*${escRe(label)}\\b[^\\n]*$`, "im");
  const m = re.exec(body);
  if (!m) return null;
  const after = body.slice(m.index + m[0].length, m.index + m[0].length + 600).trim();
  const first = splitSentencesProtected(after).filter((s) => s.trim()).slice(0, 2).join(" ");
  return m[0] + (first ? "\n" + first : "");
}

/**
 * 构建第 idx 块的前提包：提取其对前文的引用，在被引块中定位并截取片段。
 * 搜索顺序：先更早块（"前提"通常在前文）；eq/sec/appendix 未命中时再搜更晚块
 * （图表题注、附录常位于文末，被正文引用时同样需纳入思考范围）。
 * @param {Array} chunks [{index, content}] 按序（content 为正文，不含前提附录）
 * @param {number} idx 当前块下标
 * @returns {{premise:string, refs:Array<{name, chunkIndex}>}|null}
 */
function buildPremise(chunks, idx, { maxChars = 2000, searchLater = true } = {}) {
  const body = String(chunks[idx].content || "");
  const refs = extractReferences(body);
  if (!refs.length) return null;
  const earlier = chunks.slice(0, idx);
  const later = searchLater ? chunks.slice(idx + 1) : [];

  const locate = (content, ref) => {
    if (ref.type === "eq") return findEqSnippet(content, ref.label);
    if (ref.type === "app") return findAppendixSnippet(content, ref.label);
    if (ref.type === "sec") return findSectionSnippet(content, ref.label);
    if (ref.type === "fig") return findCaptionSnippet(content, "fig", ref.label);
    if (ref.type === "tab") return findCaptionSnippet(content, "tab", ref.label);
    return null;
  };
  const searchList = (list, ref, cIdxOffset) => {
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      const snippet = locate(String(c.content || ""), ref);
      if (snippet) return { name: ref.name, chunkIndex: c.index, snippet: snippet.trim() };
    }
    return null;
  };

  const out = [];
  const used = new Set();
  let total = 0;
  for (const ref of refs) {
    if (total >= maxChars) break;
    let hit = searchList(earlier, ref);
    if (!hit) hit = searchList(later, ref);
    if (!hit || used.has(hit.snippet)) continue;
    used.add(hit.snippet);
    out.push(hit);
    total += hit.snippet.length;
  }
  if (!out.length) return null;
  const premise = out
    .map((o) => `[${o.name} · quoted from Chunk ${o.chunkIndex}]\n${o.snippet}`)
    .join("\n\n");
  return { premise, refs: out.map((o) => ({ name: o.name, chunkIndex: o.chunkIndex })) };
}

/** chunkContent 的前提附录（落盘进 q.jsonl，q-a 生成答案时上下文自含前提） */
function premiseAppendix(premise) {
  return `\n\n---\n[Premises quoted from earlier sections of the same paper]\n${premise}\n`;
}

module.exports = {
  splitSentencesProtected,
  isBlockParagraph,
  eqLabelOf,
  tokenizeContent,
  extractReferences,
  findEqSnippet,
  findSectionSnippet,
  findAppendixSnippet,
  findCaptionSnippet,
  buildPremise,
  premiseAppendix,
};
