"use strict";

/**
 * 类型化引用索引（Stage 5）：Equation / Section / Figure / Table / Appendix 各自建索引，
 * 前提回溯只从"真实引用对象"取文本：
 * - 图：只认题注行（"Figure 10.3 …" 且不像正文动词开头），找不到题注就标 unresolved，
 *   绝不再拿"正文里提到 Figure 10.3 的句子"冒充题注；
 * - 表：题注 + 实际表格块（表头与数据行），没有表格体则 unresolved；
 * - 公式：公式块 + 编号 + 引导句，编号支持 \tag{5.13} 与行尾 (5)；
 * - 章节：按解析出的编号标题精确定位，不用松散文本匹配；
 * - 附录：Appendix A/B 独立索引。
 * 每条命中都带来源（行号 / 块号）与状态。
 */

const { scanHeadings } = require("./mdlines");
const { extractReferences } = require("./derivation");

const SECTION_ID_RE = /^([A-Z]?\d+(?:\.\d+)*)[.)]?\s+\S/;
const APPENDIX_RE = /^appendix\s+([a-z]|\d+)\b/i;

/** 图/表题注：行首的 Figure/Table 编号 + 说明；排除正文动词开头的普通叙述 */
const CAPTION_VERB_RE = /^(shows?|illustrat\w*|gives?|gives?|is|are|was|were|presents?|displays?|indicates?|compares?|depicts?|summari[sz]es?|lists?|reports?|provides?)\b/i;

function sectionId(title) {
  const m = SECTION_ID_RE.exec(String(title || "").trim());
  return m ? m[1] : null;
}

function normalizeLabel(label) {
  return String(label || "").trim().replace(/^\((.*)\)$/, "$1").replace(/\.$/, "");
}



/** 行号（0 基）→ 所在块号（chunks 的 sourceRange 为 1 基原文行号） */
function makeChunkLocator(chunks) {
  const ranges = (chunks || []).map((c) => ({
    index: c.index,
    start: c.sourceRange ? c.sourceRange.startLine : Infinity,
    end: c.sourceRange ? c.sourceRange.endLine : -Infinity,
  }));
  return (origLine1) => {
    for (const r of ranges) if (origLine1 >= r.start && origLine1 <= r.end) return r.index;
    return null;
  };
}

/** 公式编号：\tag{5.13} 或行尾 (5) / (A31) */
function equationLabel(block) {
  const tag = /\\tag\s*\{([^}]+)\}/.exec(block);
  if (tag) return tag[1].trim();
  const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1] || "";
  const tail = /\(([A-Za-z]?\d+(?:\.\d+)*[A-Za-z]?)\)\s*\$*\s*$/.exec(last);
  if (tail) return tail[1].trim();
  const any = /\(([A-Za-z]?\d+(?:\.\d+)*[A-Za-z]?)\)\s*\$*\s*$/.exec(block.trim());
  return any ? any[1].trim() : null;
}

/** 构建类型化索引 */
function buildRefIndex(bodyLines) {
  const lines = bodyLines.map((l) => l.text);
  // 行号换算：bodyLines 是剔除资源后的正文，行号需还原为原文 1 基行号（chunks.sourceRange 用同一坐标）
  const origAt = (i) => (bodyLines[i] && bodyLines[i].orig) || i + 1;
  const lineRangeOf = (start, end) => ({ startLine: origAt(start), endLine: origAt(end) });
  const index = { eq: new Map(), fig: new Map(), tab: new Map(), sec: new Map(), app: new Map(), headings: [] };
  const heads = scanHeadings(lines);
  index.headings = heads;

  // 章节 / 附录
  for (let i = 0; i < heads.length; i++) {
    const h = heads[i];
    const id = sectionId(h.title);
    if (id) {
      const end = i + 1 < heads.length ? heads[i + 1].line - 1 : lines.length - 1;
      const body = lines.slice(h.line + 1, end + 1).filter((l) => l.trim()).slice(0, 3).join(" ");
      index.sec.set(id, { id, title: h.title, line: h.line, lineRange: lineRangeOf(h.line, Math.min(end, h.line + 14)), text: `${h.title}\n${body}`.trim() });
    }
    const app = APPENDIX_RE.exec(h.title);
    if (app) {
      const key = app[1].toUpperCase();
      if (!index.app.has(key)) {
        const end = i + 1 < heads.length ? heads[i + 1].line - 1 : lines.length - 1;
        const body = lines.slice(h.line + 1, end + 1).filter((l) => l.trim()).slice(0, 3).join(" ");
        index.app.set(key, { id: key, title: h.title, line: h.line, lineRange: lineRangeOf(h.line, Math.min(end, h.line + 14)), text: `${h.title}\n${body}`.trim() });
      }
    }
  }

  // 公式：$$...$$ / \begin{equation}...\end{equation}
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    let start = -1;
    let end = -1;
    if (t === "$$" || t.startsWith("$$")) {
      start = i;
      if (t === "$$") {
        let j = i + 1;
        while (j < lines.length && !lines[j].includes("$$")) j++;
        end = Math.min(j, lines.length - 1);
      } else if (t.length > 4 && t.endsWith("$$")) {
        end = i;
      } else {
        let j = i + 1;
        while (j < lines.length && !lines[j].includes("$$")) j++;
        end = Math.min(j, lines.length - 1);
      }
      i = end;
    } else if (/^\\begin\{(equation|align|gather|eqnarray|multline)\*?\}/.test(t)) {
      start = i;
      let j = i;
      while (j < lines.length && !/\\end\{(equation|align|gather|eqnarray|multline)\*?\}/.test(lines[j])) j++;
      end = Math.min(j, lines.length - 1);
      i = end;
    }
    if (start < 0) continue;
    const block = lines.slice(start, end + 1).join("\n").trim();
    const label = equationLabel(block);
    if (!label || index.eq.has(label)) continue;
    // 引导句：公式前最近一段的最后一句（<= 300 字符）
    // 引导句：公式前最近一段里"足够长"的一行（跳过 "or" / "and" 这类续行碎片）
    let lead = "";
    for (let k = start - 1; k >= Math.max(0, start - 8); k--) {
      const line = lines[k].trim();
      if (!line) break; // 只取公式正上方的同一段引导句
      if (/^#{1,6}\s/.test(line)) break;
      if (/^\$\$/.test(line) || /\\tag\s*\{/.test(line) || /^\\/.test(line) || /^\|/.test(line)) break; // 上一行仍是公式/表格
      if (line.length < 25) continue;
      lead = line;
      break;
    }
    index.eq.set(label, {
      id: label,
      text: (lead ? lead + "\n" : "") + block,
      line: start,
      lineRange: lineRangeOf(start, end),
    });
  }

  // 图 / 表题注
  const pushCaption = (map, label, text, line, endLine) => {
    if (map.has(label)) return;
    map.set(label, { id: label, text: text.trim(), line, lineRange: lineRangeOf(line, endLine) });
  };
  const captionEnd = (start) => {
    let end = start;
    for (let k = start + 1; k < lines.length && k <= start + 6; k++) {
      const l = lines[k].trim();
      if (!l) break;
      if (/^#{1,6}\s/.test(l) || /^\|/.test(l) || /^\$\$/.test(l)) break;
      if (/^(Figure|Fig\.?|Table)\s+[0-9]/i.test(l)) break;
      end = k;
    }
    return end;
  };
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    let m = /^(?:\*\*|__)?\s*(Figure|Fig\.?)\s*([0-9]+(?:\.[0-9]+)*[A-Za-z]?)\b\s*(?:\([a-z]\))?\s*[.:]?\s*(.*)$/i.exec(t);
    if (m && !CAPTION_VERB_RE.test(m[3].trim())) {
      const label = normalizeLabel(m[2]);
      pushCaption(index.fig, label, lines.slice(i, captionEnd(i) + 1).join("\n"), i, captionEnd(i));
      continue;
    }
    m = /^(?:\*\*|__)?\s*Table\s+([0-9]+(?:\.[0-9]+)*[A-Za-z]?)\b\s*[.:]?\s*(.*)$/i.exec(t);
    if (m && !CAPTION_VERB_RE.test(m[2].trim())) {
      const label = normalizeLabel(m[1]);
      // 表格体：紧跟的 | 行（允许中间隔 1 个空行）
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      const tableStart = j;
      while (j < lines.length && /^\s*\|/.test(lines[j])) j++;
      const tableEnd = j - 1;
      if (tableEnd >= tableStart) {
        const text = lines.slice(i, tableEnd + 1).join("\n");
        pushCaption(index.tab, label, text, i, tableEnd);
      }
    }
  }
  return index;
}

function clipSnippet(text, budget) {
  const t = String(text || "").trim();
  if (t.length <= budget) return t;
  return t.slice(0, Math.max(0, budget - 1)).trimEnd() + "…";
}

/**
 * 取一条引用对应的真实对象。
 * @returns {{status:"resolved"|"unresolved", text?:string, source?:object, reason?:string}}
 */
function retrieveReference(index, ref) {
  const label = normalizeLabel(ref.label);
  if (ref.type === "eq") {
    const e = index.eq.get(label);
    return e ? { status: "resolved", text: e.text, source: { kind: "equation", lineRange: e.lineRange } } : { status: "unresolved", reason: `equation (${label}) not found` };
  }
  if (ref.type === "fig") {
    const f = index.fig.get(label);
    return f ? { status: "resolved", text: f.text, source: { kind: "figure-caption", lineRange: f.lineRange } } : { status: "unresolved", reason: `figure ${label} caption not found (a textual mention is not a caption)` };
  }
  if (ref.type === "tab") {
    const t = index.tab.get(label);
    return t ? { status: "resolved", text: t.text, source: { kind: "table", lineRange: t.lineRange } } : { status: "unresolved", reason: `table ${label} block not found (a textual mention is not a table)` };
  }
  if (ref.type === "sec") {
    let s = index.sec.get(label);
    if (!s) {
      // 编号前缀匹配（如引用 "3.2" 而标题是 "3.2.1"）— 仅限标题编号，不做正文文本匹配
      const hit = [...index.sec.values()].find((x) => x.id === label || x.id.startsWith(label + "."));
      s = hit || null;
    }
    return s ? { status: "resolved", text: s.text, source: { kind: "section", lineRange: s.lineRange } } : { status: "unresolved", reason: `section ${label} not found` };
  }
  if (ref.type === "app") {
    const a = index.app.get(String(label).toUpperCase());
    return a ? { status: "resolved", text: a.text, source: { kind: "appendix", lineRange: a.lineRange } } : { status: "unresolved", reason: `appendix ${label} not found` };
  }
  return { status: "unresolved", reason: "unknown reference type" };
}

/**
 * 为一个块构建前提包：解析显式引用 → 取真实对象 → 拼前提；找不到的对象记 unresolvedRefs。
 * @param {Object} chunk 块（需 content、sourceRange）
 * @param {Array} chunks 全部块（用于标注来源块号）
 * @param {Object} index buildRefIndex 结果
 */
function buildPremiseForChunk(chunk, chunks, index, { maxChars = 2000 } = {}) {
  const refs = extractReferences(chunk.content);
  if (!refs.length) return { premise: null, premiseRefs: [], unresolvedRefs: [] };
  const locate = makeChunkLocator(chunks);
  const out = [];
  const unresolved = [];
  let total = 0;
  for (const r of refs) {
    if (total >= maxChars) break;
    const hit = retrieveReference(index, r);
    if (hit.status !== "resolved") {
      unresolved.push({ type: r.type, label: r.label, name: r.name, status: "unresolved", reason: hit.reason });
      continue;
    }
    const startLine = hit.source && hit.source.lineRange ? hit.source.lineRange.startLine : null;
    const chunkIndex = startLine ? locate(startLine) : null;
    if (chunkIndex !== null && chunkIndex === chunk.index) continue; // 目标就在本块，无需再作前提
    const text = clipSnippet(hit.text, Math.max(200, maxChars - total));
    total += text.length;
    out.push({
      name: r.name,
      type: r.type,
      label: r.label,
      chunkIndex,
      status: "resolved",
      source: { kind: hit.source.kind, lineRange: hit.source.lineRange },
      text,
    });
  }
  if (!out.length) return { premise: null, premiseRefs: [], unresolvedRefs: unresolved };
  const premise = out
    .map((o) => `[${o.name} · quoted from ${o.chunkIndex ? `Chunk ${o.chunkIndex}` : `lines ${o.source.lineRange.startLine}-${o.source.lineRange.endLine}`}]\n${o.text}`)
    .join("\n\n");
  return {
    premise,
    // 兼容字段：name/chunkIndex；新增 type/label/status/source
    premiseRefs: out.map((o) => ({ name: o.name, chunkIndex: o.chunkIndex, type: o.type, label: o.label, status: o.status, source: o.source })),
    unresolvedRefs: unresolved,
  };
}

module.exports = { buildRefIndex, retrieveReference, buildPremiseForChunk, sectionId, normalizeLabel };
