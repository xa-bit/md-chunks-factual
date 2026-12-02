"use strict";

/**
 * 文档结构识别（Stage 1）：
 * - 文档标题：位于文首、无正文内容的顶层标题 → 元数据（不进入切分，不生成问题）；
 *   带编号 / Chapter N / Appendix X 的顶层标题一律视为章节，不当标题。
 * - 文档级资源（前置参考材料）：List of Symbols and Definitions / Nomenclature /
 *   Glossary / Abbreviations / Units and Constants / Contents / Preface / Foreword /
 *   Acknowledgements，以及文末 Index / Glossary。识别同时使用标题名与结构位置：
 *   只有位于正文开始之前（或文末）的同名标题才会被当作资源，"章节里的 Introduction /
 *   Definitions"不会被误删。
 * - 所有资源保留原文、标题、行号范围、来源、解析状态与置信度，写入 -resources.json。
 */

const { splitLines, scanHeadings, spanEnd } = require("./mdlines");

/** 章节标题：阿拉伯数字编号 / Chapter N / Appendix X（1.1 这种小节编号不算章节） */
const CHAPTER_PATTERNS = [
  /^chapter\s+(\d+|[ivxlcdm]+)\b/i,
  /^appendix\s+([a-z]|\d+)\b/i,
  /^(\d{1,2})\.?\s+\S/,
];

function isChapterTitle(title) {
  const t = String(title || "").trim();
  if (!t) return false;
  return CHAPTER_PATTERNS.some((re) => re.test(t));
}

/** 文档级资源标题规则（顺序即优先级） */
const RESOURCE_RULES = [
  { kind: "symbols", re: /^(list of\s+)?(symbols?|notation)(\s*(and|&|,)\s*(definitions?|notation|units))?$/i, label: "符号表" },
  { kind: "symbols", re: /^(list of\s+)?(symbols?|notation)\s+(and|&)\s+\S+$/i, label: "符号表" },
  { kind: "nomenclature", re: /^(example of\s+)?nomenclature$/i, label: "命名示例" },
  { kind: "nomenclature", re: /^notation$/i, label: "记号说明" },
  { kind: "glossary", re: /^glossary$/i, label: "术语表" },
  { kind: "abbreviations", re: /^list of\s+(abbreviations|acronyms|symbols)$/i, label: "缩写表" },
  { kind: "units", re: /^(units?(\s+and\s+constants)?|physical constants|fundamental constants|list of (physical )?constants)$/i, label: "单位与常数" },
  { kind: "toc", re: /^(table of\s+)?contents$/i, label: "目录" },
  { kind: "preface", re: /^(preface|foreword|prefatory note|about this book)$/i, label: "前言" },
  { kind: "acknowledgements", re: /^acknowledge?ments?$/i, label: "致谢" },
  { kind: "index", re: /^(name |subject )?index$/i, label: "索引" },
];

function resourceRule(title) {
  const t = String(title || "").trim().replace(/[.。:：]+$/, "");
  for (const rule of RESOURCE_RULES) if (rule.re.test(t)) return rule;
  return null;
}

/** 目录行：点线 + 页码 / 编号条目 + 页码 / 编号子条目 */
function isTocLine(line) {
  const t = String(line || "").trim();
  if (!t) return true;
  if (/\.{3,}\s*\S+\s*$/.test(t)) return true;
  if (/^#{1,6}\s+.*\s+(\d+|[ivxlcdm]+)\s*$/i.test(t)) return true;
  if (/^\d+(?:\.\d+)*\.?\s+\S.*\s+(\d+|[ivxlcdm]+)\s*$/i.test(t)) return true;
  if (/^[A-Z]\d+(?:\.\d+)*[.)]?\s+\S.*\s+(\d+|[ivxlcdm]+)\s*$/i.test(t)) return true; // 附录子条目 A1. … 481
  if (/^\d+(\.\d+)+[\.\s]+\S.*$/.test(t)) return true; // 子条目（无页码）
  if (/^[A-Z]\d+(\.\d+)*[.)]?\s+\S.*$/.test(t)) return true; // 附录子条目（无页码）
  return false;
}

/**
 * 无标题目录识别：文首出现"标题 ...... 页码"点线行时，向下扩展连续的目录行，
 * 直到出现正文/资源标题（不带页码）或表格行。目录条目里的 `## 1. Introduction 1`
 * 不是真章节，必须整段剔除，否则会被当成章、把正文结构搅乱。
 * @returns {{start:number,end:number,chapters:Array<{key:string,title:string,page:string}>}|null}
 */
function detectToc(lines, heads) {
  const limit = Math.min(lines.length, Math.max(200, Math.floor(lines.length * 0.6)));
  let first = -1;
  for (let i = 0; i < limit; i++) {
    if (/\.{3,}\s*[ivxlcdm\d]+\s*$/i.test(lines[i].trim())) {
      first = i;
      break;
    }
  }
  if (first < 0) return null;
  const nextIsToc = (i) => {
    let j = i + 1;
    while (j < limit && !lines[j].trim()) j++;
    return j < limit && isTocLine(lines[j]);
  };
  let end = first;
  for (let i = first + 1; i < limit; i++) {
    const t = lines[i].trim();
    const headingWithoutPage = /^#{1,6}\s+/.test(t) && nextIsToc(i); // 如 "## Appendix B: …"（目录条目，无页码）
    if (isTocLine(lines[i]) || headingWithoutPage) {
      if (t) end = i;
    } else {
      break; // 遇到正文行（长段落/表格/无页码且无目录后继）
    }
  }
  const chapters = [];
  for (let i = first; i <= end; i++) {
    const t = lines[i].trim();
    let m = /^#{0,6}\s*(\d{1,2})[.)]?\s+(.+?)\s+\.{0,}\s*(\d+|[ivxlcdm]+)\s*$/i.exec(t);
    if (m) {
      const title = m[2].replace(/\.{3,}.*$/, "").trim();
      if (title && !/\.{3}/.test(title)) chapters.push({ key: String(Number(m[1])), title, page: m[3], appendix: false });
      continue;
    }
    m = /^#{0,6}\s*Appendix\s+([A-Z]|\d+)[.:)]?\s+(.+?)\s+\.{0,}\s*(\d+|[ivxlcdm]+)\s*$/i.exec(t);
    if (m) {
      chapters.push({ key: m[1].toUpperCase(), title: `Appendix ${m[1].toUpperCase()}. ${m[2].trim()}`, page: m[3], appendix: true });
      continue;
    }
    // 目录里有的附录标题没有页码（如 "## Appendix B: …"）：照样记入映射
    m = /^#{0,6}\s*Appendix\s+([A-Z]|\d+)[.:)]?\s+(.+)$/i.exec(t);
    if (m && !/\.{3}/.test(m[2])) chapters.push({ key: m[1].toUpperCase(), title: `Appendix ${m[1].toUpperCase()}. ${m[2].trim()}`, page: "", appendix: true });
  }
  return { start: first, end, chapters };
}

/**
 * 文档标题判定：第一个标题、层级 <= 2、位于文首（前面只有空行）、
 * 不是章节标题/资源标题、且其下到下一个标题之间没有实质正文（<= 200 字符）。
 * 同级标题出现多个时视为章节（如 "# Part One" 系列），不当书名。
 */
function detectTitle(lines, heads) {
  if (!heads.length) return null;
  const h = heads[0];
  if (h.level > 2) return null;
  if (isChapterTitle(h.title)) return null;
  if (resourceRule(h.title)) return null;
  if (heads.filter((x) => x.level === h.level).length > 1) return null;
  if (lines.slice(0, h.line).join("\n").trim()) return null;
  const end = heads[1] ? heads[1].line - 1 : lines.length - 1;
  const bodyLen = lines.slice(h.line + 1, end + 1).join("\n").trim().length;
  if (bodyLen > 200) return null;
  return { heading: h.title, line: h.line, level: h.level };
}

function makeId(kind, heading, n) {
  const slug = String(heading).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
  return `${kind}-${slug || "resource"}-${n}`;
}

/**
 * 文末索引 / 封底识别：书末常见"单字母标题 + 条目"的索引页，以及重复书名/作者简介的封底。
 * 只认文件末 15% 内的单字母标题群（≥5 个）与末 5% 内的书名标题，避免误伤正文。
 */
function detectBackMatter(lines, heads, documentTitle) {
  const n = lines.length;
  const letters = heads.filter((h) => /^[A-Z]$/.test(h.title.trim()) && h.line > n * 0.85);
  const coverTitle = heads.filter(
    (h) => h.line > n * 0.95 && (/^about this book$/i.test(h.title.trim()) || (documentTitle && h.title.trim().toLowerCase() === documentTitle.trim().toLowerCase()))
  );
  if (letters.length >= 5) {
    const start = Math.min(letters[0].line, coverTitle.length ? coverTitle[0].line : Infinity);
    return { start, end: n - 1, kind: "index", heading: "Index (auto-detected, letter headings)" };
  }
  if (coverTitle.length) return { start: coverTitle[0].line, end: n - 1, kind: "back-cover", heading: coverTitle[0].title };
  return null;
}

/**
 * @param {string} text 已剥离参考文献表的正文
 * @param {{source?:string}} opts
 * @returns {{title:object|null, resources:Array, bodyLines:Array<{text:string,orig:number}>, bodyText:string, lines:string[]}}
 */
function analyzeDocument(text, { source = "" } = {}) {
  const lines = splitLines(text);
  const heads = scanHeadings(lines);
  const title = detectTitle(lines, heads);
  const toc = detectToc(lines, heads);
  const inToc = (line) => !!toc && line >= toc.start && line <= toc.end;

  // 资源候选（按标题名），随后用结构位置过滤（目录条目里的伪标题不算资源）
  const candidates = [];
  for (let i = 0; i < heads.length; i++) {
    const h = heads[i];
    if (title && h.line === title.line) continue;
    if (inToc(h.line)) continue;
    const rule = resourceRule(h.title);
    if (!rule) continue;
    candidates.push({ i, h, rule });
  }
  // 正文起点：第一个既不是标题、也不是资源候选、也不在目录/标题页里的标题
  const candidateLines = new Set(candidates.map((c) => c.h.line));
  const inFrontMatter = (line) =>
    (!!toc && line >= toc.start && line <= toc.end) || (!!title && !!toc && line > title.line && line < toc.start);
  const bodyStartHead = heads.find((h) => !(title && h.line === title.line) && !candidateLines.has(h.line) && !inFrontMatter(h.line));
  const bodyStartLine = bodyStartHead ? bodyStartHead.line : Infinity;
  const lastChapter = [...heads].reverse().find((h) => isChapterTitle(h.title));

  const resources = [];
  for (const c of candidates) {
    const { h, rule, i } = c;
    const inFront = h.line < bodyStartLine;
    const isBack = (rule.kind === "index" || rule.kind === "glossary") && lastChapter && h.line > lastChapter.line;
    if (!inFront && !isBack) continue; // 章节内部的同名标题：保留为正文
    // 前置资源不能吞掉正文：遇到编号章节/小节标题（1.、「1.1」「A1.」）即截断
    const bodySectionRe = /^(?:\d+(?:\.\d+)*|appendix\s+[a-z0-9]|[a-z]\d+(?:\.\d+)*)[.)]?\s+\S/i;
    let lineEnd = spanEnd(heads, i, lines.length);
    for (const h2 of heads) {
      if (h2.line > h.line && h2.line <= lineEnd && bodySectionRe.test(h2.title)) {
        lineEnd = h2.line - 1;
        break;
      }
    }
    // 符号/记号这类"表格式"资源：遇到长散文段（正文）即截断（结尾没有标题分隔时靠这个兜底）
    if (["symbols", "nomenclature", "units", "glossary", "abbreviations"].includes(rule.kind)) {
      for (let k = h.line + 1; k <= lineEnd; k++) {
        const t = lines[k].trim();
        if (!t) continue;
        if (/^[\s]*[\$|<#`\-*]/.test(t)) continue; // 公式 / 表格 / HTML / 标题 / 列表
        if (t.length > 250 && /^[A-Z"“]/.test(t)) {
          lineEnd = k - 1; // 长散文段属于正文
          break;
        }
      }
    }
    while (lineEnd > h.line && !lines[lineEnd].trim()) lineEnd--;
    const content = lines.slice(h.line + 1, lineEnd + 1).join("\n").trim();
    const parent = resources.find((r) => h.line > r.headLine && h.line <= r.lineEnd && h.level > r.level);
    const status = content ? (rule.kind === "symbols" || rule.kind === "nomenclature" || rule.kind === "units" ? "parsed" : "preserved") : "empty";
    resources.push({
      id: makeId(rule.kind, h.title, resources.length + 1),
      kind: rule.kind,
      kindLabel: rule.label,
      heading: h.title,
      level: h.level,
      headLine: h.line,
      lineEnd,
      lineRange: [h.line + 1, lineEnd + 1], // 1 基，便于对照原文
      content,
      parent: parent ? parent.id : null,
      status,
      confidence: content ? 0.95 : 0.6,
      source: source || "document",
      reason: inFront ? "front-matter: before body start" : "back-matter: after last chapter",
    });
  }

  // 目录与标题页：作为文献级资源保留，整体从正文移除
  if (toc) {
    const frontContent = lines.slice(toc.start, toc.end + 1).join("\n").trim();
    resources.push({
      id: "toc-detected",
      kind: "toc",
      kindLabel: "目录",
      heading: "Table of Contents (auto-detected)",
      level: 1,
      headLine: toc.start,
      lineEnd: toc.end,
      lineRange: [toc.start + 1, toc.end + 1],
      content: frontContent,
      parent: null,
      status: "parsed",
      confidence: 0.85,
      source: source || "document",
      reason: "dot-leader / page-number entries before body",
    });
    const titlePageEnd = toc.start - 1;
    if (title && titlePageEnd > title.line) {
      resources.push({
        id: "title-page",
        kind: "title-page",
        kindLabel: "标题页",
        heading: title.heading,
        level: 1,
        headLine: title.line,
        lineEnd: titlePageEnd,
        lineRange: [title.line + 1, titlePageEnd + 1],
        content: lines.slice(title.line + 1, titlePageEnd + 1).join("\n").trim(),
        parent: null,
        status: "preserved",
        confidence: 0.9,
        source: source || "document",
        reason: "front matter between title and table of contents",
      });
    }
  }

  // 文末索引 / 封底：同样是文献级资源，保留原文但不进正文切分
  let back = detectBackMatter(lines, heads, title ? title.heading : "");
  if (back) {
    // 把紧邻的索引标题（如 "## Name Index"）一并纳入资源区间
    const near = heads.filter((h) => h.line <= back.start && h.line >= back.start - 3 && !/^[A-Z]$/.test(h.title.trim())).sort((a, b) => b.line - a.line)[0];
    if (near) back = { ...back, start: near.line };
  }
  if (back && back.start > bodyStartLine - 1) {
    // 自动识别的索引/封底区间若覆盖了前面按标题名识别的条目（如 "Name Index" 标题），去掉重复项
    for (let ri = resources.length - 1; ri >= 0; ri--) {
      const r = resources[ri];
      if ((r.kind === "index" || r.kind === "back-cover") && r.lineRange[0] >= back.start - 1 && r.lineRange[1] <= back.end + 1) resources.splice(ri, 1);
    }
    resources.push({
      id: `${back.kind}-detected`,
      kind: back.kind,
      kindLabel: back.kind === "index" ? "索引" : "封底",
      heading: back.heading,
      level: 1,
      headLine: back.start,
      lineEnd: back.end,
      lineRange: [back.start + 1, back.end + 1],
      content: lines.slice(back.start, back.end + 1).join("\n").trim(),
      parent: null,
      status: "preserved",
      confidence: 0.7,
      source: source || "document",
      reason: "trailing index/back-cover block",
    });
  }

  // 从正文移除：文档标题行 + 标题页/目录 + 最外层资源区间
  const removed = [];
  if (title) removed.push([title.line, title.line]);
  if (toc) {
    removed.push([toc.start, toc.end]);
    if (title && toc.start - 1 > title.line) removed.push([title.line + 1, toc.start - 1]);
  }
  for (const r of resources) if (!r.parent) removed.push([r.headLine, r.lineEnd]);

  const bodyLines = [];
  for (let i = 0; i < lines.length; i++) {
    if (removed.some(([a, b]) => i >= a && i <= b)) continue;
    bodyLines.push({ text: lines[i], orig: i + 1 });
  }
  while (bodyLines.length && !bodyLines[0].text.trim()) bodyLines.shift();

  return {
    title,
    documentTitle: title ? title.heading : "",
    resources,
    bodyLines,
    bodyText: bodyLines.map((l) => l.text).join("\n"),
    tocChapters: toc ? toc.chapters : [],
    toc,
    lines,
  };
}

module.exports = { analyzeDocument, isChapterTitle, resourceRule, detectTitle };
