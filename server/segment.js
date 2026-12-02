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
  // 起始行不是标题（前置正文，如无标题的 Introduction 段落）：先形成一个引导单元，避免丢字
  const firstHeadLine = heads[unitHeads[0]].line;
  if (firstHeadLine > startLine) {
    const preText = sliceText(lines, startLine, firstHeadLine - 1).trim();
    if (preText) {
      units.push({ start: startLine, end: firstHeadLine - 1, text: preText, heading: null, level: 0, path: [], dangling: false });
    }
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
function chapterKeyOf(title) {
  let m = /^(\d{1,2})(?:\.\d+)*[.)]?\s+\S/.exec(title);
  if (m) return { key: String(Number(m[1])), appendix: false };
  m = /^Appendix\s+([A-Z]|\d+)/i.exec(title);
  if (m) return { key: m[1].toUpperCase(), appendix: true };
  m = /^([A-Z])\d+(?:\.\d+)*[.)]?\s+\S/.exec(title);
  if (m) return { key: m[1].toUpperCase(), appendix: true };
  return null;
}

/** 章标题映射：正文缺章标题时（md-clean 变体常见）用目录里的编号→标题补全元数据 */
function tocTitleMap(doc) {
  const map = new Map();
  for (const c of doc.tocChapters || []) if (c && c.key && c.title) map.set(String(c.key), c.title);
  return map;
}

/**
 * 主入口：把正文（已剔除资源）切成章感知的块。
 * 三种章识别模式：
 * 1) headings：顶层标题本身是章（"## 1. Introduction" / "## Appendix A"）；
 * 2) numbering：正文缺章标题、只有编号小节（"### 1.1 …"）时，按小节编号的顶层数字归章，
 *    章标题取自目录（TOC）映射；块正文不插入任何合成标题；
 * 3) fallback：以上都不成立时，最浅一级标题各自成章。
 * @returns {{chunks:Array, chapters:Array, carry:string}}
 */
function segmentChapters(doc, settings, { log = () => {} } = {}) {
  const min = Math.max(1, Number(settings.taskConfig.textSplitMinLength) || 1500);
  const max = Math.max(min, Number(settings.taskConfig.textSplitMaxLength) || 2500);
  const lines = doc.bodyLines.map((l) => l.text);
  const origs = doc.bodyLines.map((l) => l.orig);
  // 水印/校样标记不是结构标题：忽略后其内容自然并入上一节
  const WATERMARK_RE = /^(draft|confidential|preview|uncorrected proof|proof|manuscript)$/i;
  const heads = scanHeadings(lines).filter((h) => !WATERMARK_RE.test(h.title.trim()));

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

  const topLevel = Math.min(...heads.map((h) => h.level));
  const topHeads = heads.filter((h) => h.level === topLevel);
  const titledChapters = topHeads.filter((h) => isChapterTitle(h.title));
  const numberedTop = topHeads.filter((h) => chapterKeyOf(h.title)).length;
  const tMap = tocTitleMap(doc);
  const specs = [];
  let mode = "fallback";

  // 模式判定：顶层标题本身是章 → headings；顶层只有编号小节 → numbering；否则每个顶层标题成章
  const majorityChapters = titledChapters.length >= 2 && titledChapters.length >= Math.ceil(topHeads.length * 0.6);
  const majorityNumbered = numberedTop >= 2 && numberedTop >= Math.ceil(topHeads.length * 0.6);
  if (majorityChapters) {
    mode = "headings";
    const startLine = titledChapters[0].line;
    if (startLine > 0) {
      const frontLevel = Math.min(...heads.filter((h) => h.line < startLine).map((h) => h.level), topLevel);
      specs.push({ title: "", level: topLevel, startLine: 0, endLine: startLine - 1, unitLevel: frontLevel, hasHeading: false });
    }
    for (let ci = 0; ci < titledChapters.length; ci++) {
      const ch = titledChapters[ci];
      const endLine = ci + 1 < titledChapters.length ? titledChapters[ci + 1].line - 1 : lines.length - 1;
      const childHeads = heads.filter((h) => h.line > ch.line && h.line <= endLine && h.level > topLevel);
      const unitLevel = childHeads.length ? Math.min(...childHeads.map((h) => h.level)) : null;
      specs.push({ title: ch.title, level: ch.level, startLine: ch.line, endLine, unitLevel, hasHeading: true, appendix: APPENDIX_RE.test(ch.title) });
    }
  } else {
    // 编号分组：按顶层编号（1.. / A1.. / Appendix A）归章
    const keys = topHeads.map((h) => chapterKeyOf(h.title)).filter(Boolean);
    const distinct = new Set(keys.map((k) => k.key));
    if (majorityNumbered && distinct.size >= 2) {
      mode = "numbering";
      const groups = [];
      let cur = null;
      for (const h of topHeads) {
        const ck = chapterKeyOf(h.title);
        if (ck) {
          if (!cur || cur.key !== ck.key) {
            cur = { key: ck.key, appendix: ck.appendix, heads: [h] };
            groups.push(cur);
          } else {
            cur.heads.push(h);
          }
        } else if (cur) {
          cur.heads.push(h); // 无编号小节归入当前章
        }
      }
      // 正文起点到第一章之间若还有正文（如 Introduction 段落），并入第一章开头
      const firstGroupLine = groups[0].heads[0].line;
      if (firstGroupLine > 0) {
        const frontText = sliceText(lines, 0, firstGroupLine - 1).trim();
        if (frontText) groups[0].front = { start: 0, end: firstGroupLine - 1, text: frontText };
      }
      for (let gi = 0; gi < groups.length; gi++) {
        const g = groups[gi];
        const startLine = g.heads[0].line;
        const endLine = gi + 1 < groups.length ? groups[gi + 1].heads[0].line - 1 : lines.length - 1;
        const title = tMap.get(g.key) || (g.appendix ? `Appendix ${g.key}` : `Chapter ${g.key}`);
        specs.push({ title, level: topLevel, startLine, endLine, unitLevel: topLevel, hasHeading: false, appendix: g.appendix, front: g.front });
      }
    } else {
      // fallback：最浅一级标题各自成章（章标题未编号时，靠标题行本身定位边界）
      mode = "fallback";
      const firstChLine = topHeads[0].line;
      if (firstChLine > 0) {
        const frontHeads = heads.filter((h) => h.line < firstChLine);
        const frontLevel = frontHeads.length ? Math.min(...frontHeads.map((h) => h.level)) : topLevel;
        let frontTitle = "";
        const fk = frontHeads.length ? chapterKeyOf(frontHeads[0].title) : null;
        if (fk && tMap.get(fk.key)) frontTitle = tMap.get(fk.key);
        specs.push({ title: frontTitle, level: frontLevel, startLine: 0, endLine: firstChLine - 1, unitLevel: frontLevel, hasHeading: false });
      }
      // 连续同编号的小节（如附录 A1/A2/A3/A4.1…）归入同一章，避免每个子条目都变成一章
      const normTitle = (t) => String(t || "").toLowerCase().replace(/^appendix\s+[a-z0-9][.:]?\s*/, "").replace(/[^a-z0-9]+/g, "");
      for (let ci = 0; ci < topHeads.length; ci++) {
        const ch = topHeads[ci];
        let ck = chapterKeyOf(ch.title);
        let titleOverride = "";
        // "## Analysis in Terms of Fourier Components" 后面紧跟 "## A1. …"：归入 Appendix A
        if (!ck && ci + 1 < topHeads.length) {
          const nk = chapterKeyOf(topHeads[ci + 1].title);
          const cand = nk && tMap.get(nk.key);
          if (cand && (normTitle(cand).includes(normTitle(ch.title)) || normTitle(ch.title).includes(normTitle(cand)))) {
            ck = nk;
            titleOverride = cand;
          }
        }
        let cj = ci + 1;
        if (ck) {
          while (cj < topHeads.length) {
            const nk = chapterKeyOf(topHeads[cj].title);
            if (!nk || nk.key !== ck.key) break;
            cj++;
          }
        }
        const group = topHeads.slice(ci, cj);
        const last = group[group.length - 1];
        const endLine = cj < topHeads.length ? topHeads[cj].line - 1 : lines.length - 1;
        const childHeads = heads.filter((h) => h.line > last.line && h.line <= endLine && h.level > topLevel);
        const unitLevel = group.length > 1 ? topLevel : childHeads.length ? Math.min(...childHeads.map((h) => h.level)) : null;
        const title = titleOverride || (ck && tMap.get(ck.key) ? tMap.get(ck.key) : ch.title);
        specs.push({ title, level: ch.level, startLine: ch.line, endLine, unitLevel, hasHeading: true, appendix: !!ck && ck.appendix });
        ci = cj - 1;
      }
    }
  }

  const chunks = [];
  const chapters = [];
  let carry = "";

  for (const spec of specs) {
    let units = buildUnits(lines, heads, spec.startLine, spec.endLine, spec.unitLevel, spec.hasHeading ? spec.level : Math.max(0, spec.level - 1));
    if (spec.hasHeading) {
      // 章标题跟随第一段正文：无章首正文时把标题行并入第一个单元
      const firstUnitLine = units.length ? units[0].start : spec.endLine + 1;
      const intro = sliceText(lines, spec.startLine + 1, firstUnitLine - 1).trim();
      if (intro) {
        units = [{ start: spec.startLine, end: firstUnitLine - 1, text: sliceText(lines, spec.startLine, firstUnitLine - 1).trim(), heading: null, level: 0, path: [], dangling: false }, ...units];
      } else if (units.length) {
        units[0] = { ...units[0], start: spec.startLine, text: sliceText(lines, spec.startLine, units[0].end).trim() };
      } else {
        carry = (carry ? carry + "\n\n" : "") + sliceText(lines, spec.startLine, spec.endLine).trim();
        chapters.push({ title: spec.title, level: spec.level, appendix: !!spec.appendix, lineRange: [origs[spec.startLine], origs[spec.endLine]], lines: [], chunks: [] });
        continue;
      }
    } else if (spec.front) {
      units = [{ start: spec.front.start, end: spec.front.end, text: spec.front.text, heading: null, level: 0, path: [], dangling: false }, ...units];
    }

    if (!units.length) {
      chapters.push({ title: spec.title, level: spec.level, appendix: !!spec.appendix, lineRange: [origs[spec.startLine], origs[spec.endLine]], lines: [], chunks: [] });
      continue;
    }

    const packed = packUnits(units, min, max, spec.title, carry);
    carry = packed.carry;
    const blockIndexes = [];
    for (const c of packed.chunks) {
      c.chapterTitle = spec.title;
      blockIndexes.push(chunks.length + 1);
      chunks.push(c);
    }
    chapters.push({
      title: spec.title,
      level: spec.level,
      appendix: !!spec.appendix,
      lineRange: [origs[spec.startLine], origs[Math.max(spec.startLine, spec.endLine)]],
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

  // 去掉纯标题块（极端兜底）：标题并到相邻正文块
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
    const ls = cleaned[i].content.split("\n");
    const moved = [];
    while (ls.length) {
      const t = ls[ls.length - 1].trim();
      if (!t) {
        moved.unshift(ls.pop());
        continue;
      }
      if (/^#{1,6}\s+/.test(t)) {
        moved.unshift(ls.pop());
        continue;
      }
      break;
    }
    if (!moved.length) continue;
    const rest = ls.join("\n").trim();
    if (!rest) continue;
    cleaned[i].content = rest;
    cleaned[i].charLen = rest.length;
    cleaned[i + 1].content = (moved.join("\n").trim() + "\n\n" + cleaned[i + 1].content).trim();
    cleaned[i + 1].charLen = cleaned[i + 1].content.length;
  }
  cleaned.forEach((r, i) => (r.index = i + 1));
  log(`章节优先切分：${cleaned.length} 块（${chapters.length} 章/附录；模式 ${mode}；min ${min} / max ${max}）`);
  return { chunks: cleaned, chapters, mode };
}

module.exports = { segmentChapters };
