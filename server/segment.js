"use strict";

/**
 * 章节优先切分（Stage 3）：chapter-complete-first, section-complete-second。
 *
 * 规则：
 * 1. 章边界是硬边界：任何块都不跨章；短章宁可短，也不与邻章合并；
 *    因此"下一章标题落在上一章块尾"与"一块混两章"都不可能出现。
 * 2. 章内以"一级小节"为原子单位（小节连同其子小节、公式、表格整段保留），
 *    小段累积到 >= min 才成块；单个小节 > max 时才内部再切并标注 Part i/N。
 * 3. 标题亲和：只有标题没有正文的"空小节"并入下一个正文单元，绝不单独成块；
 *    章标题永远跟随其第一段正文（章内无正文时挂到第一个小节上）。
 * 4. 附录（Appendix A/B）作为独立顶层结构单元，与章同级处理。
 * 5. 每块保留 documentTitle（上层补充）、chapterPath、sectionPath、headings 与原文行号范围。
 */

const { scanHeadings, sliceText } = require("./mdlines");
const { isChapterTitle } = require("./docstruct");
const { splitLongSectionSimple } = require("./split-markdown/core/splitter");

const APPENDIX_RE = /^appendix\s+([a-z]|\d+)\b/i;

/** 章内父级链：取该标题之前、层级更浅的最近标题链 */
function sectionPathOf(heads, idx, chapterLevel, chapterStart) {
  const h = heads[idx];
  const chain = [];
  let want = h.level - 1;
  for (let j = idx - 1; j >= 0 && want > chapterLevel; j--) {
    const p = heads[j];
    if (p.line < chapterStart) break;
    if (p.level === want) {
      chain.unshift(p.title);
      want--;
    }
  }
  chain.push(h.title);
  return chain;
}

/** 把 [start,end] 行区间按 unitLevel 标题切成单元 */
function buildUnits(lines, heads, startLine, endLine, unitLevel, chapterLevel) {
  const unitHeads = [];
  for (let i = 0; i < heads.length; i++) {
    const h = heads[i];
    if (h.line < startLine || h.line > endLine) continue;
    if (unitLevel === null || h.level === unitLevel) unitHeads.push(i);
  }
  const units = [];
  if (!unitHeads.length) {
    const text = sliceText(lines, startLine, endLine).trim();
    if (!text) return [];
    return [{ start: startLine, end: endLine, text, heading: null, level: 0, path: [], dangling: false }];
  }
  for (let k = 0; k < unitHeads.length; k++) {
    const idx = unitHeads[k];
    const h = heads[idx];
    const next = k + 1 < unitHeads.length ? heads[unitHeads[k + 1]].line : endLine + 1;
    const start = h.line;
    const end = next - 1;
    const text = sliceText(lines, start, end).trim();
    if (!text) continue;
    const bodyOnly = sliceText(lines, h.line + 1, end).trim();
    units.push({
      start,
      end,
      text,
      heading: h.title,
      level: h.level,
      path: sectionPathOf(heads, idx, chapterLevel, startLine),
      dangling: bodyOnly.length === 0,
    });
  }
  return units;
}

function chunkSummary(chapterTitle, units, part) {
  const titles = [];
  const first = units[0];
  if (first && first.path && first.path.length) titles.push(...first.path);
  else if (first && first.heading) titles.push(first.heading);
  for (const u of units.slice(1)) {
    if (u.heading && !titles.includes(u.heading)) titles.push(u.heading);
  }
  let base;
  if (chapterTitle && titles.length) base = `${chapterTitle} > ${titles.join("; ")}`;
  else if (chapterTitle) base = chapterTitle;
  else base = titles.join(" > ");
  return part ? `${base} - Part ${part.i}/${part.n}` : base;
}

/** 块尾的标题行移到下一块开头：标题必须与自己的正文同块 */
function moveTrailingHeadings(parts) {
  for (let i = 0; i < parts.length - 1; i++) {
    const lines = parts[i].split("\n");
    const moved = [];
    while (lines.length) {
      const t = lines[lines.length - 1].trim();
      if (!t) {
        moved.unshift(lines.pop());
        continue;
      }
      if (/^#{1,6}\s+/.test(t)) {
        moved.unshift(lines.pop());
        continue;
      }
      break;
    }
    if (!moved.length) continue;
    const rest = lines.join("\n").trim();
    if (!rest) continue;
    parts[i] = rest;
    parts[i + 1] = moved.join("\n").trim() + "\n\n" + parts[i + 1];
  }
  return parts.filter((p) => p.trim());
}

/** 打包一个章（或前置区）的单元 */
function packUnits(units, min, max, chapterTitle, carryText) {
  const out = [];
  let acc = null;
  let pending = carryText ? [carryText] : [];

  const flush = () => {
    if (!acc) return;
    const content = acc.parts.length === 1 ? acc.parts[0] : acc.parts.join("\n\n");
    out.push({
      start: acc.start,
      end: acc.end,
      content: content.trim(),
      units: acc.units,
      chapterTitle,
      sectionPath: acc.units[0] && acc.units[0].path ? acc.units[0].path : [],
      headings: acc.units.map((u) => u.heading).filter(Boolean),
      part: null,
    });
    acc = null;
  };

  for (const u of units) {
    const unitText = pending.length ? pending.join("\n\n") + "\n\n" + u.text : u.text;
    pending = [];
    if (u.dangling) {
      // 空小节：标题并入下一个正文单元
      pending.push(u.text);
      continue;
    }
    if (unitText.length > max) {
      flush();
      const parts = moveTrailingHeadings(splitLongSectionSimple({ content: unitText }, max));
      parts.forEach((p, i) => {
        out.push({
          start: u.start,
          end: u.end,
          content: p.trim(),
          units: [{ ...u, text: p }],
          chapterTitle,
          sectionPath: u.path || [],
          headings: u.heading ? [u.heading] : [],
          part: { i: i + 1, n: parts.length },
        });
      });
      continue;
    }
    if (acc && acc.len < min && acc.len + 2 + unitText.length <= max) {
      acc.parts.push(unitText);
      acc.units.push(u);
      acc.len += 2 + unitText.length;
      acc.end = u.end;
    } else {
      flush();
      acc = { start: u.start, end: u.end, parts: [unitText], units: [u], len: unitText.length };
    }
  }
  flush();
  // 章末仍有悬空标题：交给下一章（carry 返回）
  const carry = pending.length ? pending.join("\n\n") : "";
  return { chunks: out, carry };
}

/**
 * 主入口：把正文（已剔除资源）切成章感知的块。
 * @returns {{chunks:Array, chapters:Array, carry:string}}
 */
function segmentChapters(doc, settings, { log = () => {} } = {}) {
  const min = Math.max(1, Number(settings.taskConfig.textSplitMinLength) || 1500);
  const max = Math.max(min, Number(settings.taskConfig.textSplitMaxLength) || 2500);
  const lines = doc.bodyLines.map((l) => l.text);
  const origs = doc.bodyLines.map((l) => l.orig);
  const heads = scanHeadings(lines);

  if (!heads.length) {
    const text = lines.join("\n").trim();
    if (!text) return { chunks: [], chapters: [] };
    return {
      chunks: [
        {
          start: 0,
          end: lines.length - 1,
          content: text,
          units: [],
          chapterTitle: "",
          sectionPath: [],
          headings: [],
          part: null,
        },
      ],
      chapters: [],
    };
  }

  // 章层级：最浅一级；该级中带编号/Chapter/Appendix 的视为章标题
  const topLevel = Math.min(...heads.map((h) => h.level));
  let chapterHeads = heads.filter((h) => h.level === topLevel && isChapterTitle(h.title));
  if (!chapterHeads.length) chapterHeads = heads.filter((h) => h.level === topLevel);
  if (!chapterHeads.length) chapterHeads = [heads[0]];
  const chapterLevel = topLevel;

  const chunks = [];
  const chapters = [];
  let carry = "";

  // 章前置区（如未编号的 Abstract）：按顶层标题切，作为独立伪章
  const firstChapterLine = chapterHeads[0].line;
  if (firstChapterLine > 0) {
    const frontLevel = Math.min(...heads.filter((h) => h.line < firstChapterLine).map((h) => h.level), topLevel);
    const frontUnits = buildUnits(lines, heads, 0, firstChapterLine - 1, frontLevel, topLevel);
    const packed = packUnits(frontUnits, min, max, "", carry);
    carry = packed.carry;
    for (const c of packed.chunks) chunks.push(c);
  }

  for (let ci = 0; ci < chapterHeads.length; ci++) {
    const ch = chapterHeads[ci];
    const nextLine = ci + 1 < chapterHeads.length ? chapterHeads[ci + 1].line : lines.length;
    const chapterEnd = nextLine - 1;
    const childHeads = heads.filter((h) => h.line > ch.line && h.line <= chapterEnd && h.level > chapterLevel);
    const unitLevel = childHeads.length ? Math.min(...childHeads.map((h) => h.level)) : null;

    let units = buildUnits(lines, heads, ch.line, chapterEnd, unitLevel, chapterLevel);
    // 章标题跟随第一段正文：无章首正文时把标题行并入第一个单元
    const firstUnitLine = units.length ? units[0].start : chapterEnd + 1;
    const intro = sliceText(lines, ch.line + 1, firstUnitLine - 1).trim();
    if (intro) {
      units = [{ start: ch.line, end: firstUnitLine - 1, text: sliceText(lines, ch.line, firstUnitLine - 1).trim(), heading: null, level: 0, path: [], dangling: false }, ...units];
    } else if (units.length) {
      units[0] = { ...units[0], start: ch.line, text: sliceText(lines, ch.line, units[0].end).trim() };
    } else {
      // 空章：只有标题，挂到后续内容（carry），不单独成块
      carry = (carry ? carry + "\n\n" : "") + sliceText(lines, ch.line, chapterEnd).trim();
      chapters.push({ title: ch.title, level: ch.level, lineRange: [origs[ch.line], origs[chapterEnd]], chunks: [] });
      continue;
    }

    const packed = packUnits(units, min, max, ch.title, carry);
    carry = packed.carry;
    const blockIndexes = [];
    for (const c of packed.chunks) {
      c.chapterTitle = ch.title;
      blockIndexes.push(chunks.length + 1);
      chunks.push(c);
    }
    chapters.push({
      title: ch.title,
      level: ch.level,
      appendix: APPENDIX_RE.test(ch.title),
      lineRange: [origs[ch.line], origs[Math.max(ch.line, chapterEnd)]],
      sections: units.filter((u) => u.heading).map((u) => u.heading),
      chunks: blockIndexes,
    });
  }

  // 末尾悬空标题：并入最后一个块（只可能是标题行，不会单独成块）
  if (carry) {
    if (chunks.length) chunks[chunks.length - 1].content = (chunks[chunks.length - 1].content + "\n\n" + carry).trim();
    else chunks.push({ start: 0, end: lines.length - 1, content: carry, units: [], chapterTitle: "", sectionPath: [], headings: [], part: null });
  }

  // 生成最终块：行号、摘要、内容、元数据
  const rows = chunks.map((c, i) => {
    const content = String(c.content || "").trim();
    const startLine = origs[Math.min(c.start, origs.length - 1)] || 1;
    const endLine = origs[Math.min(c.end, origs.length - 1)] || startLine;
    return {
      index: i + 1,
      summary: chunkSummary(c.chapterTitle, c.units && c.units.length ? c.units : [], c.part),
      charLen: content.length,
      content,
      role: "other",
      skipGen: false,
      premise: null,
      premiseRefs: [],
      documentTitle: doc.documentTitle || "",
      chapterPath: c.chapterTitle ? [c.chapterTitle] : [],
      sectionPath: c.sectionPath || [],
      headings: c.headings || [],
      sourceRange: { startLine, endLine },
      symbolRefs: [],
      unresolvedRefs: [],
      part: c.part || null,
    };
  });

  // 去掉纯标题块（极端兜底）：没有正文的块并到相邻块
  const cleaned = [];
  let pendingHead = "";
  for (const r of rows) {
    const body = r.content.replace(/^#{1,6}\s+.*$/gm, "").trim();
    if (!body) {
      pendingHead = pendingHead ? pendingHead + "\n\n" + r.content : r.content;
      continue;
    }
    if (pendingHead) {
      r.content = (pendingHead + "\n\n" + r.content).trim();
      r.charLen = r.content.length;
      pendingHead = "";
    }
    cleaned.push(r);
  }
  if (pendingHead) {
    if (cleaned.length) {
      cleaned[cleaned.length - 1].content = (cleaned[cleaned.length - 1].content + "\n\n" + pendingHead).trim();
      cleaned[cleaned.length - 1].charLen = cleaned[cleaned.length - 1].content.length;
    } else {
      cleaned.push({ ...rows[0], content: pendingHead, charLen: pendingHead.length });
    }
  }
  // 块尾若是标题行（例如 Part 切分点正好落在小标题前），把标题移到下一块开头
  for (let i = 0; i < cleaned.length - 1; i++) {
    const lines = cleaned[i].content.split("\n");
    const moved = [];
    while (lines.length) {
      const t = lines[lines.length - 1].trim();
      if (!t) {
        moved.unshift(lines.pop());
        continue;
      }
      if (/^#{1,6}\s+/.test(t)) {
        moved.unshift(lines.pop());
        continue;
      }
      break;
    }
    if (!moved.length) continue;
    const rest = lines.join("\n").trim();
    if (!rest) continue;
    cleaned[i].content = rest;
    cleaned[i].charLen = rest.length;
    cleaned[i + 1].content = (moved.join("\n").trim() + "\n\n" + cleaned[i + 1].content).trim();
    cleaned[i + 1].charLen = cleaned[i + 1].content.length;
  }
  cleaned.forEach((r, i) => (r.index = i + 1));
  log(`章节优先切分：${cleaned.length} 块（${chapters.length} 章/附录；min ${min} / max ${max}）`);
  return { chunks: cleaned, chapters };
}

module.exports = { segmentChapters };
