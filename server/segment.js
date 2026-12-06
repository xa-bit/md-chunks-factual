"use strict";

/**
 * 章节优先切分（Stage 3）：chapter-complete-first + 章内规划式划分（plan-then-split）。
 *
 * 规则：
 * 1. 大章边界是硬边界：任何块都不跨大章；短章宁可短，也不与邻章合并；
 *    因此"下一章标题落在上一章块尾"与"一块混两章"都不可能出现。
 * 2. 章内先规划后划分：按章内总长度 L 定最少块数 K = ceil(L / max)（每块尽量长），
 *    以均衡划分（最小化最大块）把一级小节归组——章内允许跨小节边界，
 *    小节保持原子（不拆开），极端短尾块由此避免；
 * 3. 单个小节 > max 时才内部均衡再切并标注 Part i/N；其前一块 < min 时并入切分输入
 *    （章首短引导不落单）；
 * 4. 标题亲和：只有标题没有正文的"空小节"并入下一个正文单元，绝不单独成块；
 *    章标题永远跟随其第一段正文（章内无正文时挂到第一个小节上）。
 * 5. 附录（Appendix A/B）作为独立顶层结构单元，与章同级处理。
 * 6. 每块保留 documentTitle（上层补充）、chapterPath、sectionPath、headings 与原文行号范围。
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

/**
 * 把有序长度序列划分为 K 个连续组：每组 ≤ max，最小化最大组长度（线性划分 DP）。
 * 用于章内规划：块数 K 取最少（每块尽量长），均衡分配（避免极端短尾块）。
 * 返回 item 索引数组的数组；DP 不可行时退回贪心分组（贪心保证每组 ≤ max）。
 */
function balancedPartition(lens, K, max) {
  const n = lens.length;
  if (K >= n) return lens.map((_, i) => [i]);
  // pre[t] = 前 t 项长度和（含项间 2 字符连接符）
  const pre = [0];
  for (let i = 0; i < n; i++) pre.push(pre[i] + lens[i] + (i > 0 ? 2 : 0));
  const INF = Number.MAX_SAFE_INTEGER;
  const dp = Array.from({ length: K + 1 }, () => new Array(n + 1).fill(INF));
  const cut = Array.from({ length: K + 1 }, () => new Array(n + 1).fill(-1));
  dp[0][0] = 0;
  for (let k = 1; k <= K; k++) {
    for (let i = k; i <= n; i++) {
      for (let j = k - 1; j < i; j++) {
        if (dp[k - 1][j] === INF) continue;
        const g = pre[i] - pre[j];
        if (g > max) continue;
        const v = Math.max(dp[k - 1][j], g);
        if (v < dp[k][i]) {
          dp[k][i] = v;
          cut[k][i] = j;
        }
      }
    }
  }
  if (dp[K][n] === INF || cut[K][n] < 0) {
    // 兜底：贪心装箱（保证每组 ≤ max）
    const groups = [];
    let cur = [];
    let acc = 0;
    for (let i = 0; i < n; i++) {
      const add = acc > 0 ? 2 + lens[i] : lens[i];
      if (acc > 0 && acc + add > max) {
        groups.push(cur);
        cur = [i];
        acc = lens[i];
      } else {
        cur.push(i);
        acc += add;
      }
    }
    if (cur.length) groups.push(cur);
    return groups;
  }
  const groups = [];
  let i = n;
  for (let k = K; k >= 1; k--) {
    const j = cut[k][i];
    const g = [];
    for (let t = j; t < i; t++) g.push(t);
    groups.unshift(g);
    i = j;
  }
  return groups;
}

/** 打包一个章（或前置区）的单元：规划式（先按章内总长度定 K，再均衡归组） */
function packUnits(units, min, max, chapterTitle, carryText) {
  const out = [];

  // 1) 展开单元序列：空小节（dangling）文本并入下一个正文单元；章间 carry 并入首单元
  const seq = [];
  let pendingTexts = carryText ? [carryText] : [];
  let pendingStart = null;
  for (const u of units) {
    let text = u.text;
    let start = u.start;
    if (pendingTexts.length) {
      text = pendingTexts.join("\n\n") + "\n\n" + text;
      start = pendingStart != null ? pendingStart : u.start;
      pendingTexts = [];
    }
    if (u.dangling) {
      pendingTexts.push(u.text);
      if (pendingStart == null) pendingStart = u.start;
      continue;
    }
    seq.push({ ...u, text, start });
  }
  const carry = pendingTexts.length ? pendingTexts.join("\n\n") : "";
  if (!seq.length) return { chunks: out, carry };

  /** 输出一个规划组（= 一个块；items 引用展开后的单元） */
  const emitGroup = (items) => {
    const content = items.map((it) => it.text).join("\n\n");
    out.push({
      start: items[0].start,
      end: items[items.length - 1].end,
      content: content.trim(),
      units: items.map((it) => it.unitRef),
      chapterTitle,
      sectionPath: (items[0].unitRef && items[0].unitRef.path) || [],
      headings: items.map((it) => it.unitRef.heading).filter(Boolean),
      part: null,
    });
  };

  /** 规划一段连续的非超长单元：K = 最少块数（贪心校准），均衡 DP 归组 */
  const planRun = (run) => {
    if (!run.length) return;
    const lens = run.map((u) => u.text.length);
    let K = 0;
    let acc = 0;
    for (const l of lens) {
      if (acc > 0 && acc + 2 + l > max) {
        K++;
        acc = l;
      } else {
        acc = acc > 0 ? acc + 2 + l : l;
      }
    }
    if (acc > 0) K++;
    const groups = balancedPartition(lens, Math.max(1, K), max);
    for (const g of groups) {
      emitGroup(g.map((i) => ({ text: run[i].text, start: run[i].start, end: run[i].end, unitRef: run[i] })));
    }
  };

  // 2) 遍历：超长单元独立均衡切分（Part i/N）；其余连续单元收集成 run 整段规划
  let run = [];
  for (const u of seq) {
    if (u.text.length > max) {
      planRun(run);
      run = [];
      // 章首短引导（前一块 < min）并入超长小节一起切分，避免留下信息量不足的短块
      let headChunk = null;
      let unitText = u.text;
      if (out.length) {
        const last = out[out.length - 1];
        if (!last.part && last.content.length < min) {
          headChunk = out.pop();
          unitText = headChunk.content + "\n\n" + unitText;
        }
      }
      const parts = moveTrailingHeadings(splitLongSectionSimple({ content: unitText }, max, min));
      parts.forEach((p, i) => {
        out.push({
          start: i === 0 && headChunk ? headChunk.start : u.start,
          end: u.end,
          content: p.trim(),
          units: (i === 0 && headChunk ? headChunk.units : []).concat([{ ...u, text: p }]),
          chapterTitle,
          sectionPath: u.path || [],
          headings: (i === 0 && headChunk ? headChunk.headings : []).concat(u.heading ? [u.heading] : []),
          part: { i: i + 1, n: parts.length },
        });
      });
      continue;
    }
    run.push(u);
  }
  planRun(run);

  // 3) 短块合并兜底（同章内，不跨章）：< min 的块优先并入前一块，其次并入后一块；均不超 max 才合并。
  //    Part 再切分产生的块不参与合并（避免破坏 Part 编号），其短尾由均衡切分兜底。
  let mi = 0;
  while (mi < out.length) {
    const c = out[mi];
    if (c.part || c.content.length >= min) {
      mi++;
      continue;
    }
    const prev = out[mi - 1];
    const next = out[mi + 1];
    if (prev && !prev.part && prev.content.length + 2 + c.content.length <= max) {
      prev.content = (prev.content + "\n\n" + c.content).trim();
      prev.end = c.end;
      prev.units = prev.units.concat(c.units);
      prev.headings = prev.headings.concat(c.headings);
      out.splice(mi, 1);
    } else if (next && !next.part && next.content.length + 2 + c.content.length <= max) {
      next.content = (c.content + "\n\n" + next.content).trim();
      next.start = c.start;
      next.units = c.units.concat(next.units);
      next.headings = c.headings.concat(next.headings);
      next.sectionPath = c.units[0] && c.units[0].path ? c.units[0].path : next.sectionPath;
      out.splice(mi, 1);
    } else {
      mi++;
    }
  }
  return { chunks: out, carry };
}

/**
 * 主入口：把正文（已剔除资源）切成章感知的块。
 * @returns {{chunks:Array, chapters:Array, carry:string}}
 */
/**
 * 多级编号小节的大章键：N.M(.K)…（编号后允许冒号，如 "1.2.1: …"、"13.4: C.4- …"、
 * "2.1 Title"）→ { key: 顶层数字 }。单数字编号（"1. xxx"）返回 null——它们多为
 * 被提升为标题的列表项，不是章节结构，不应作为归组依据。
 */
function sectionTopKeyOf(title) {
  const m = /^(\d{1,2})\.\d+(?:\.\d+)*[.)]?:?\s+\S/.exec(String(title || "").trim());
  return m ? { key: String(Number(m[1])) } : null;
}

/** 组内标题推断附录字母（如 ≥2 个 "B.1"/"B.2" 式编号 → "B"；无则返回空串） */
function appendixLetterOf(titles) {
  const counts = new Map();
  for (const t of titles || []) {
    const m = /(?:^|[:\s])([A-Z])\.\d+(?:\.\d+)*\b/.exec(String(t || ""));
    if (m) counts.set(m[1], (counts.get(m[1]) || 0) + 1);
  }
  const best = [...counts.entries()].filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1])[0];
  return best ? best[0] : "";
}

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
  // 标题归一化（目录章标题 ↔ 正文标题比对用）
  const normTitle = (t) => String(t || "").toLowerCase().replace(/^appendix\s+[a-z0-9][.:]?\s*/, "").replace(/[^a-z0-9]+/g, "");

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

  let topLevel = Math.min(...heads.map((h) => h.level));
  let topHeads = heads.filter((h) => h.level === topLevel);
  // 顶层缺章结构：最小层级既无多级编号结构（<2 个）也无章标题，而下一级有多级编号结构（≥2 个）
  // ——多为清洗产物把首个小节误提升为 H1（可能残留书名 H1）。结构层级下移，
  // 避免真实大章边界失效、章元数据被该标题污染。
  const keyedAt = (lv) => heads.filter((h) => h.level === lv && sectionTopKeyOf(h.title)).length;
  const deeperLevels = [...new Set(heads.filter((h) => h.level > topLevel).map((h) => h.level))].sort((a, b) => a - b);
  if (
    keyedAt(topLevel) < 2 &&
    !topHeads.some((h) => isChapterTitle(h.title)) &&
    deeperLevels.length &&
    keyedAt(deeperLevels[0]) >= 2
  ) {
    const demoted = topHeads.map((h) => h.title).join("; ");
    topLevel = deeperLevels[0];
    topHeads = heads.filter((h) => h.level === topLevel);
    log(`顶层无章结构（${String(demoted).slice(0, 60)}）：结构层级下移到 H${topLevel}（${topHeads.length} 个顶层标题）`);
  }
  const titledChapters = topHeads.filter((h) => isChapterTitle(h.title));
  // 大章归组依据：多级编号标题（N.M(.K)…，编号后允许冒号，如 "1.2.1: …"、"13.4: C.4- …"）
  // 的顶层数字；单数字编号（"1. xxx"）多为列表项被提升为标题，不作归组依据
  const numberedTop = topHeads.filter((h) => sectionTopKeyOf(h.title)).length;
  const tMap = tocTitleMap(doc);
  const specs = [];
  let mode = "fallback";

  // 模式判定：顶层标题本身是章 → headings；顶层过半是多级编号小节 → numbering；否则每个顶层标题成章
  const majorityChapters = titledChapters.length >= 2 && titledChapters.length >= Math.ceil(topHeads.length * 0.6);
  const majorityNumbered = numberedTop >= 2 && numberedTop >= Math.ceil(topHeads.length * 0.5);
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
    // 大章归组：多级编号标题的顶层数字定章（键变化即开新组，按首次出现顺序）；
    // 无编号标题并入当前章——但形似章标题（Chapter N / 第 N 章）且其后紧跟另一个
    // 大章键的标题除外：它们是新章的章标题（前瞻一格判定，避免把下一章开头并错章）；
    // 其余单数字编号（多为列表项被提升为标题）一律并入当前章。
    // 首个多级编号之前的正文并入第一章开头。
    const distinct = new Set(topHeads.map((h) => (sectionTopKeyOf(h.title) || {}).key).filter(Boolean));
    if (majorityNumbered && distinct.size >= 1) {
      mode = "numbering";
      const groups = [];
      let cur = null;
      for (let hi = 0; hi < topHeads.length; hi++) {
        const h = topHeads[hi];
        const sk = sectionTopKeyOf(h.title);
        if (sk) {
          if (!cur || cur.key !== sk.key) {
            cur = { key: sk.key, heads: [h], titleOverride: "" };
            groups.push(cur);
          } else {
            cur.heads.push(h);
          }
          continue;
        }
        if (cur && isChapterTitle(h.title)) {
          // 前瞻：下一个多级编号标题的键 ≠ 当前章键 → 该标题开启新章
          let nk = null;
          for (let j = hi + 1; j < topHeads.length; j++) {
            nk = sectionTopKeyOf(topHeads[j].title);
            if (nk) break;
          }
          if (nk && nk.key !== cur.key) {
            cur = { key: nk.key, heads: [h], titleOverride: h.title };
            groups.push(cur);
            continue;
          }
        }
        if (cur) {
          cur.heads.push(h); // 无编号/单数字标题归入当前章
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
        // 无目录时从组内标题推断附录字母（如 "12.3: B.3- …" ≥2 个同字母 → Appendix B）
        const letter = tMap.has(g.key) ? "" : appendixLetterOf(g.heads.map((h) => h.title));
        const title = g.titleOverride || tMap.get(g.key) || (letter ? `Appendix ${letter}` : `Chapter ${g.key}`);
        specs.push({ title, level: topLevel, startLine, endLine, unitLevel: topLevel, hasHeading: false, appendix: !!letter, front: g.front });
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

  // 隐形章修复（headings/fallback）：正文中某些章没有章标题（清洗时丢失，如 "5. The Data"），
  // 其编号小节会被并入上一章。按小节的顶层编号与目录章键比对：编号跳到更大的目录章时
  // 在该小节处切开，章标题取自目录。编号倒退（如正文提到前章编号）不视为新章。
  if (mode !== "numbering" && tMap.size) {
    const tRev = new Map(); // 归一化目录章标题 → 章键
    for (const [k, v] of tMap) tRev.set(normTitle(v), k);
    const numericKey = (title) => {
      const ck = chapterKeyOf(title);
      if (ck && !ck.appendix && /^\d+$/.test(ck.key)) return ck.key;
      const rev = tRev.get(normTitle(title));
      return rev && /^\d+$/.test(rev) ? rev : null;
    };
    const repaired = [];
    let repairedCount = 0;
    for (const spec of specs) {
      let cur = spec;
      for (;;) {
        const curKey = numericKey(cur.title);
        let cut = null;
        if (curKey) {
          for (const h of heads) {
            if (h.line <= cur.startLine || h.line > cur.endLine) continue;
            if (h.level <= topLevel) continue; // 顶层标题本身已是章边界
            const hk = chapterKeyOf(h.title);
            if (hk && !hk.appendix && /^\d+$/.test(hk.key) && Number(hk.key) > Number(curKey) && tMap.has(hk.key)) {
              cut = h;
              break;
            }
          }
        }
        if (!cut) {
          repaired.push(cur);
          break;
        }
        repaired.push({ ...cur, endLine: cut.line - 1 });
        const nk = chapterKeyOf(cut.title).key;
        cur = { title: tMap.get(nk), level: topLevel, startLine: cut.line, endLine: cur.endLine, unitLevel: cut.level, hasHeading: false, appendix: false };
        repairedCount++;
      }
    }
    if (repairedCount) log(`章标题缺失修复：按小节编号与目录补出 ${repairedCount} 个无标题章边界`);
    specs.length = 0;
    specs.push(...repaired);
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
