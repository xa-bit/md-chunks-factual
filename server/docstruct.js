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
 * @param {string} text 已剥离参考文献表的正文
 * @param {{source?:string}} opts
 * @returns {{title:object|null, resources:Array, bodyLines:Array<{text:string,orig:number}>, bodyText:string, lines:string[]}}
 */
function analyzeDocument(text, { source = "" } = {}) {
  const lines = splitLines(text);
  const heads = scanHeadings(lines);
  const title = detectTitle(lines, heads);

  // 资源候选（按标题名），随后用结构位置过滤
  const candidates = [];
  for (let i = 0; i < heads.length; i++) {
    const h = heads[i];
    if (title && h.line === title.line) continue;
    const rule = resourceRule(h.title);
    if (!rule) continue;
    candidates.push({ i, h, rule });
  }
  // 正文起点：第一个既不是标题、也不是资源候选的标题
  const candidateLines = new Set(candidates.map((c) => c.h.line));
  const bodyStartHead = heads.find((h) => !(title && h.line === title.line) && !candidateLines.has(h.line));
  const bodyStartLine = bodyStartHead ? bodyStartHead.line : Infinity;
  const lastChapter = [...heads].reverse().find((h) => isChapterTitle(h.title));

  const resources = [];
  for (const c of candidates) {
    const { h, rule, i } = c;
    const inFront = h.line < bodyStartLine;
    const isBack = (rule.kind === "index" || rule.kind === "glossary") && lastChapter && h.line > lastChapter.line;
    if (!inFront && !isBack) continue; // 章节内部的同名标题：保留为正文
    const lineEnd = spanEnd(heads, i, lines.length);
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

  // 从正文移除：文档标题行 + 最外层资源区间
  const removed = [];
  if (title) removed.push([title.line, title.line]);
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
    lines,
  };
}

module.exports = { analyzeDocument, isChapterTitle, resourceRule, detectTitle };
