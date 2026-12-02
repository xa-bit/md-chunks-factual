"use strict";

/**
 * 参考文献处理（问题生成侧，移植自 md-qa/server/refs.js 的子集）：
 * - parseReferences: 解析 md-clean 输出尾部的 `[ref-N] display — full entry` 统一参考文献表
 * - stripReferences: 剥离文末 References 段 —— 问题生成阶段永远看不到参考文献表
 * 完整的注入/回溯逻辑在 q-a 项目中。
 */

const REF_LINE_RE = /^\[ref-(\d+)\]\s+(.+)$/;
const REF_HEADING_RE = /^(?:#{1,4}\s*references\b|\[references\])/im;
const DASH_SPLIT_RE = /\s+[—–]\s+|\s+--\s+/;

/**
 * 解析全文中的参考文献条目行。
 * @returns {Map<string, {id:string, num:number, display:string, entry:string, year:string}>}
 */
function parseReferences(md) {
  const map = new Map();
  for (const rawLine of String(md || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    const m = REF_LINE_RE.exec(line);
    if (!m) continue;
    const num = parseInt(m[1], 10);
    const id = "ref-" + num;
    const rest = m[2].trim();
    let display = rest;
    let entry = rest;
    const dashM = DASH_SPLIT_RE.exec(rest);
    if (dashM && dashM.index > 0) {
      display = rest.slice(0, dashM.index).trim();
      entry = rest.slice(dashM.index + dashM[0].length).trim();
    }
    const yearM = /\(((?:19|20)\d{2}[a-z]?)\)\s*$/.exec(display);
    const year = yearM ? yearM[1] : "";
    map.set(id, { id, num, display, entry, year });
  }
  return map;
}

/**
 * 剥离文末 References 段（含标题行到文末），返回 { body, refsMarkdown }。
 * md-clean 的统一参考文献表始终位于文末，因此“从标题行截断到结尾”是安全的。
 *
 * 但前置目录（TOC）里也会出现 `## References 497` 这类行——它们是目录条目而不是
 * 正文参考文献段。取「最后一次出现」的标题，并且要求它落在全文后半段才认定为真
 * 参考文献段，避免目录行把 1 MB 正文整段截掉（Peixoto & Oort 书即此症状）。
 */
function stripReferences(md) {
  const text = String(md || "");
  const re = new RegExp(REF_HEADING_RE.source, "gim");
  let last = null;
  for (let m = re.exec(text); m; m = re.exec(text)) last = m;
  if (!last) return { body: text.trimEnd(), refsMarkdown: "" };
  if (last.index < text.length * 0.5) return { body: text.trimEnd(), refsMarkdown: "" };
  const cut = text.lastIndexOf("\n", last.index) + 1;
  return { body: text.slice(0, cut).trimEnd(), refsMarkdown: text.slice(cut).trim() };
}

module.exports = { parseReferences, stripReferences, REF_LINE_RE };
