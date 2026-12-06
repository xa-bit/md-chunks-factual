/**
 * Markdown文档分割模块
 *
 * [vendored] 超长小节的再切分改为"原子化装箱"（见 server/derivation.js）：
 * - display 公式块（$$..$$、equation/align 环境）与表格行块是不可分割单元，
 *   单个块超长时宁可整块保留也不从中间切断（推导类文献的正确性优先）；
 * - 公式吸收其前的引导句与其后 where/式中 解释句，保证公式与解释同块；
 * - 句子切分前保护行内公式与小数（3.14 不被当作句号断开）。
 */

const { tokenizeContent } = require('../../derivation');

/**
 * 分割超长段落（原子化装箱）
 * @param {Object} section - 段落对象
 * @param {number} maxSplitLength - 最大分割字数
 * @returns {Array} - 分割后的段落数组
 */
function splitLongSection(section, maxSplitLength) {
  const atoms = tokenizeContent(section.content);
  if (!atoms.length) return [];

  const result = [];
  let cur = '';
  let curPara = null;
  const flush = () => {
    if (cur.trim()) result.push(cur.trim());
    cur = '';
  };
  for (const a of atoms) {
    if (a.text.length > maxSplitLength) {
      // 超长原子（巨型公式/表格）：整块保留，绝不内部切断
      flush();
      result.push(a.text.trim());
      continue;
    }
    const sep = cur === '' ? '' : a.para !== curPara ? '\n\n' : a.block ? '\n' : ' ';
    if (cur.length + sep.length + a.text.length <= maxSplitLength) {
      cur += sep + a.text;
      curPara = a.para;
    } else {
      flush();
      cur = a.text;
      curPara = a.para;
    }
  }
  flush();
  return result;
}

/**
 * 处理段落：分层切分（章节优先），保证块内内容连贯。
 *
 * [vendored] 面向本项目重写，规则：
 * 1. 先按"大章节"分组（章级别 = 文档中 >=2 级标题里最浅、且出现 >=2 次的层级；
 *    无则视为单章）。切块边界不跨章——一章的内容不会和另一章混进同一块；
 * 2. 章内按小节（heading 段）为原子单位贪心装箱，小节整体进块，绝不在小节中间断开；
 * 3. 仅当单个小节自身超过 maxSplitLength 时才在小节内部再切（原子化，见 derivation.js），
 *    产生带 Part i/N 标注的多个块；
 * 4. 例外：仅当"合并后仍小于最小长度"才允许跨章合并（如标题/摘要这类碎块）。
 *
 * options.groupKeys：外部注入的分组（structure.buildSectionGroups 输出，与 sections
 * 对齐）——用于科研流程的角色聚合（overview/results 聚合组、backmatter 跳过组等），
 * 提供时跳过内部分组，直接按组装箱；组顺序取组首次出现顺序。
 * @param {Array} sections - 段落数组（splitByHeadings 输出，每个元素即一个最小小节）
 * @param {Array} outline - 目录大纲
 * @param {number} minSplitLength - 最小分割字数
 * @param {number} maxSplitLength - 最大分割字数
 * @returns {Array} - 处理后的段落数组 [{summary, content}]
 */
function processSections(sections, outline, minSplitLength, maxSplitLength, options = {}) {
  if (options.simple) return processSectionsSimple(sections, outline, minSplitLength, maxSplitLength);
  const summaryOf = (sectionLike, partIndex = null, totalParts = null) =>
    require('./summary').generateEnhancedSummary(sectionLike, outline, partIndex, totalParts);

  /** 层级分组：>=2 级标题中最浅且出现 >=2 次的层级；无合格层级返回 0（整篇单章） */
  function detectChapterLevel() {
    const counts = new Map();
    for (const h of outline) {
      if (h.level >= 2) counts.set(h.level, (counts.get(h.level) || 0) + 1);
    }
    const multi = [...counts.entries()].filter(([, n]) => n >= 2).map(([l]) => l);
    if (multi.length) return Math.min(...multi);
    const any = [...counts.keys()];
    return any.length ? Math.min(...any) : 0;
  }
  const chapterLevel = detectChapterLevel();

  /**
   * 编号分组（优先）：md-clean 产物常把 "2.1 xxx" 也放在二级标题（扁平结构），
   * 层级信息丢失但编号保留了——按标题顶层编号归章（"2.1"→第 2 章，"3 Results"→第 3 章），
   * 无编号标题（Abstract/Introduction/References…）各自成章。
   */
  function chapterKeyByNumber(heading) {
    if (!heading) return null;
    const m = /^(\d+)\s*[.:)\s-]/.exec(heading.trim()) || /^(\d+)$/.exec(heading.trim());
    return m ? `num:${Number(m[1])}` : `sec:${heading.trim()}`;
  }
  const numberedKeys = new Set();
  let numberedCount = 0;
  for (const h of outline) {
    if (h.level >= 2 && h.title) {
      const k = chapterKeyByNumber(h.title);
      if (k && k.startsWith("num:")) {
        numberedKeys.add(k);
        numberedCount++;
      }
    }
  }
  // 至少 2 个不同顶层编号才启用编号分组（否则编号可能是页码/年份之类的噪音）
  const useNumbering = numberedKeys.size >= 2;

  // 1) 原子小节单元（标题行跟随内容），并标注所属章
  const units = [];
  let ptr = 0; // outline 渒标（sections 与 outline 同序）
  let chapterNo = 0;
  let currentChapter = "front"; // 第一个标题前的内容（标题/摘要等）
  let secIdx = -1; // sections 游标（外部注入分组时对齐 groupKeys）
  const useExternalGroups = Array.isArray(options.groupKeys) && options.groupKeys.length === sections.length;
  for (const section of sections) {
    const content = String(section.content || '').trim();
    secIdx++;
    if (!content) continue;
    let chapterKey = currentChapter;
    if (section.heading) {
      let found = -1;
      for (let i = ptr; i < outline.length; i++) {
        if (outline[i].title === section.heading && outline[i].level === section.level) { found = i; break; }
      }
      if (found !== -1) {
        if (useExternalGroups) {
          // 外部注入分组（结构化流程）：overview/results 聚合组、backmatter 组等
          const key = options.groupKeys[secIdx];
          if (key && key !== currentChapter) {
            chapterNo++;
            currentChapter = key;
          }
          chapterKey = currentChapter;
        } else if (useNumbering) {
          // 编号分组：编号相同（或属于同一顶层编号）的小节归同一章
          const key = chapterKeyByNumber(outline[found].title) || "sec:";
          if (key !== currentChapter) {
            chapterNo++;
            currentChapter = key;
          }
          chapterKey = currentChapter;
        } else if (!chapterLevel || outline[found].level <= chapterLevel) {
          chapterNo++;
          currentChapter = "ch" + chapterNo; // 新的一章（含该章标题小节自身）
          chapterKey = currentChapter;
        }
        ptr = found + 1;
      }
    } else if (useExternalGroups) {
      const key = options.groupKeys[secIdx];
      if (key && key !== currentChapter) {
        chapterNo++;
        currentChapter = key;
      }
      chapterKey = currentChapter;
    }
    const headingLine = section.heading ? `${'#'.repeat(section.level)} ${section.heading}\n` : '';
    units.push({
      chapter: chapterKey,
      text: (headingLine + content).trim(),
      headings: section.heading
        ? [{ heading: section.heading, level: section.level, position: section.position }]
        : []
    });
  }

  // 2) 章内贪心装箱（小节原子；超长小节内部再切 → Part i/n）
  const packGroup = (groupUnits) => {
    const out = [];
    let cur = null;
    const flush = () => { if (cur) out.push(cur); cur = null; };
    for (const u of groupUnits) {
      if (u.text.length > maxSplitLength) {
        flush();
        const parts = splitLongSection({ content: u.text }, maxSplitLength);
        parts.forEach((p, i) => {
          out.push({
            parts: [p],
            headings: [...u.headings],
            heading: u.headings[0] && u.headings[0].heading,
            level: u.headings[0] ? u.headings[0].level : 0,
            part: { i: i + 1, n: parts.length },
            len: p.length
          });
        });
        continue;
      }
      if (cur && !cur.part && cur.len + 2 + u.text.length <= maxSplitLength) {
        cur.parts.push(u.text);
        cur.headings.push(...u.headings);
        cur.len += 2 + u.text.length;
      } else {
        flush();
        cur = { parts: [u.text], headings: [...u.headings], heading: u.headings[0] && u.headings[0].heading, level: u.headings[0] ? u.headings[0].level : 0, len: u.text.length, part: null };
      }
    }
    flush();
    return out;
  };

  // 按章分组（保持文档顺序）
  const groupOrder = [];
  const groups = new Map();
  for (const u of units) {
    if (!groups.has(u.chapter)) { groups.set(u.chapter, []); groupOrder.push(u.chapter); }
    groups.get(u.chapter).push(u);
  }
  let rawChunks = [];
  for (const key of groupOrder) rawChunks.push(...packGroup(groups.get(key)));

  // 3) 跨章例外合并：仅当"合并后仍小于最小长度"才允许跨章（如标题/摘要这类碎块），
  //    避免大 min 值引发连续章节级联合并、退化成整篇一块
  const merged = [];
  for (const ch of rawChunks) {
    const last = merged[merged.length - 1];
    const canMerge =
      last &&
      !last.part &&
      !ch.part &&
      last.len + 2 + ch.len < minSplitLength &&
      last.len + 2 + ch.len <= maxSplitLength;
    if (canMerge) {
      last.parts.push(...ch.parts);
      last.headings.push(...ch.headings);
      last.len += 2 + ch.len;
    } else {
      merged.push({ ...ch });
    }
  }

  // 4) 生成摘要并输出
  return merged.map((ch) => {
    const content = ch.parts.join('\n\n');
    const sectionLike = { heading: ch.heading, level: ch.level, content, headings: ch.headings };
    const summary = ch.part ? summaryOf(sectionLike, ch.part.i, ch.part.n) : summaryOf(sectionLike);
    return { summary, content };
  });
}

/**
 * 分割超长小节（simple 模式，easy-dataset 原方案）：段落 → 句子 → 定长硬切兜底。
 * 与科研流程的 splitLongSection（原子化装箱、超长公式/表格整块保留）不同：
 * factual 文档优先保证块长 ≤ max（超长无标点文本也会硬切）。
 *
 * minSplitLength > 0 时启用均衡装箱：若贪心装箱（按 max 填满）的末块 < min，
 * 按 n = ceil(total/max) 估算块数、以 total/n 为目标长度重新装箱，避免
 * "32000 + 1100" 这类短尾 Part（信息量不足，不利下游问题生成）。段间原始分隔
 * 通过 glue 保留（句子级续段不插入空行）。
 * @param {Object} section - 段落对象
 * @param {number} maxSplitLength - 最大分割字数
 * @param {number} [minSplitLength=0] - 最小分割字数（0 = 旧版纯贪心行为）
 * @returns {Array} - 分割后的段落数组
 */
function splitLongSectionSimple(section, maxSplitLength, minSplitLength = 0) {
  const paragraphs = String(section.content || '').split(/\n\n+/);
  // 1) 展开为装箱单元：普通段落 glue='\n\n'；超长段落逐句子成单元（glue=''，
  //    留待装箱阶段按 target 聚合——若先按 max 预装箱，均衡重装箱会失去粒度）。
  //    超长句子仍定长硬切。
  const pieces = [];
  for (const paragraph of paragraphs) {
    if (paragraph.length > maxSplitLength) {
      // easy-dataset 原版的静默丢字缺陷：句切正则只匹配"以终止符结尾"的句子，
      // 最后一个终止符之后的未收尾尾段（如无句号的公式/表格/列表）会被整段丢弃。
      // 修复：把未匹配的尾段作为最后一个"句子"参与装箱（超长仍走定长硬切）。
      const terminated = paragraph.match(/[^.!?。！？]+[.!?。！？]+/g) || [];
      const matchedLen = terminated.join("").length;
      const sentenceSplit = paragraph.slice(0, matchedLen) === "" ? [paragraph] : (terminated.concat(paragraph.slice(matchedLen) ? [paragraph.slice(matchedLen)] : []));
      let first = true;
      for (const sentence of sentenceSplit) {
        if (sentence.length > maxSplitLength) {
          for (let i = 0; i < sentence.length; i += maxSplitLength) {
            pieces.push({ text: sentence.substr(i, maxSplitLength), glue: first ? '\n\n' : '' });
            first = false;
          }
        } else {
          pieces.push({ text: sentence, glue: first ? '\n\n' : '' });
          first = false;
        }
      }
    } else {
      pieces.push({ text: paragraph, glue: '\n\n' });
    }
  }
  // 2) 装箱：cur 达到 target 或再加会超 max 时封块；target=Infinity 即旧版纯贪心
  const pack = (target) => {
    const out = [];
    let cur = '';
    for (const piece of pieces) {
      const sep = cur === '' ? '' : piece.glue;
      const next = cur + sep + piece.text;
      if (cur !== '' && (cur.length >= target || next.length > maxSplitLength)) {
        out.push(cur);
        cur = piece.text;
      } else {
        cur = next;
      }
    }
    if (cur.length > 0) out.push(cur);
    return out;
  };
  let result = pack(Infinity);
  // 3) 均衡重装箱：贪心末块 < min 时，按理论最少块数 n=ceil(total/max) 均摊
  //   （贪心可能因段落粒度多出碎块，n 不取 result.length；target 留 8% 余量防溢出 max）
  if (minSplitLength > 0 && result.length >= 2 && result[result.length - 1].length < minSplitLength) {
    const total = result.reduce((s, p) => s + p.length, 0);
    const n = Math.max(2, Math.ceil(total / maxSplitLength));
    const target = Math.min(Math.ceil(total / n), Math.floor(maxSplitLength * 0.92));
    const repacked = pack(target);
    const lastOf = (arr) => arr[arr.length - 1].length;
    if (lastOf(repacked) >= minSplitLength || lastOf(repacked) > lastOf(result)) result = repacked;
    // 仍短：并入前一块（≤ max 时）
    if (result.length >= 2 && result[result.length - 1].length < minSplitLength) {
      const prev = result[result.length - 2];
      const last = result[result.length - 1];
      if (prev.length + 2 + last.length <= maxSplitLength) result.splice(result.length - 2, 2, prev + '\n\n' + last);
    }
  }
  return result;
}

/**
 * 简单分块（factual 流程，仿 easy-dataset 方案）：小节（heading 块）为原子单位，
 * 在切分最大长度允许范围内优先保证章节完整：
 * 1. 相邻小节（< min）预处理合并（仅当合并后 ≤ max）；
 * 2. 主循环把小节累积到 ≥ min 才成块（累积超 max 时再切 Part i/N）；
 * 3. min ≤ 小节 ≤ max 的小节整体单独成块，绝不从中拆开；
 * 4. 仅当单个小节 > max 时才在小节内部再切（本项目原子化装箱，保护公式/表格）；
 * 5. 文末剩余小节尽量并入最后一块（≤ max 时），否则单独成块。
 * 与科研流程的分层章节优先装箱（默认路径）不同：simple 模式无"章"概念，
 * 只保证小节完整性与 min 下限（easy-dataset 行为）；超长小节的内部再切
 * 同样沿用 easy-dataset 原方案 splitLongSectionSimple（段落→句子→定长兜底硬切），
 * 保证块不超 max（factual 文档以块长合规优先；科研流程仍用原子化 splitLongSection）。
 * 注：easy-dataset 原版两处小缺陷已修正——累积块/尾段合并漏补首个标题行；
 * 尾段并入时摘要只含尾部小节标题（此处合并两侧全部标题）。
 */
function processSectionsSimple(sections, outline, minSplitLength, maxSplitLength) {
  const summaryOf = (sectionLike, partIndex = null, totalParts = null) =>
    require("./summary").generateEnhancedSummary(sectionLike, outline, partIndex, totalParts);
  const headingLine = (section) =>
    section.heading ? `${"#".repeat(section.level)} ${section.heading}\n` : "";
  const sectionHeadings = (section) =>
    section.heading ? [{ heading: section.heading, level: section.level, position: section.position }] : [];

  // 1) 预处理：相邻小节合并（合并后仍 ≤ max 才合并）
  const preprocessed = [];
  let current = null;
  for (const section of sections) {
    const len = String(section.content || "").trim().length;
    if (len < minSplitLength && current) {
      const merged = `${current.content}\n\n${headingLine(section)}${section.content}`;
      if (merged.length <= maxSplitLength) {
        current.content = merged;
        if (section.heading) current.headings.push({ heading: section.heading, level: section.level, position: section.position });
        continue;
      }
    }
    if (current) preprocessed.push(current);
    current = { ...section, headings: sectionHeadings(section) };
  }
  if (current) preprocessed.push(current);

  const result = []; // {summary, content, headings}
  let acc = null; // 小节累积器（含 headings）

  /** 发出累积器：> max 时再切 Part i/N；标题行随行 */
  const flushAcc = () => {
    if (!acc) return;
    const content = `${headingLine(acc)}${acc.content}`.replace(/\n+$/, "");
    if (content.trim().length > maxSplitLength) {
      const parts = splitLongSectionSimple({ content }, maxSplitLength);
      const base = summaryOf(acc);
      parts.forEach((p, i) => result.push({ summary: `${base} - Part ${i + 1}/${parts.length}`, content: p, headings: [...acc.headings] }));
    } else if (content.trim()) {
      result.push({ summary: summaryOf(acc), content, headings: [...acc.headings] });
    }
    acc = null;
  };

  for (const section of preprocessed) {
    const len = String(section.content || "").trim().length;
    if (len < minSplitLength) {
      if (!acc) {
        acc = { ...section, headings: [...section.headings] };
      } else {
        acc.content = `${acc.content}\n\n${headingLine(section)}${section.content}`;
        if (section.heading) acc.headings.push({ heading: section.heading, level: section.level, position: section.position });
        if (acc.content.trim().length >= minSplitLength) flushAcc();
      }
      continue;
    }
    // 出现 min 及以上的小节：先发出累积器（即使 < min 也独立成块，不并入后续大块）
    flushAcc();
    const content = `${headingLine(section)}${section.content}`;
    if (len > maxSplitLength) {
      const parts = splitLongSectionSimple({ content }, maxSplitLength);
      parts.forEach((p, i) => result.push({ summary: summaryOf(section, i + 1, parts.length), content: p, headings: [...section.headings] }));
    } else {
      result.push({ summary: summaryOf(section), content, headings: [...section.headings] });
    }
  }
  flushAcc();

  // 5) 文末剩余小节：能并入最后一块（≤ max）则并入，否则单独成块
  if (acc) {
    const accContent = `${headingLine(acc)}${acc.content}`.replace(/\n+$/, "");
    const last = result[result.length - 1];
    if (last && last.content.length + 2 + accContent.length <= maxSplitLength) {
      const mergedContent = `${last.content}\n\n${accContent}`;
      result[result.length - 1] = {
        summary: summaryOf({ heading: last.headings[0] ? last.headings[0].heading : null, level: last.headings[0] ? last.headings[0].level : 0, content: mergedContent, headings: [...last.headings, ...acc.headings] }),
        content: mergedContent,
        headings: [...last.headings, ...acc.headings],
      };
    } else if (accContent.trim()) {
      result.push({ summary: summaryOf(acc), content: accContent, headings: [...acc.headings] });
    }
  }

  return result.map(({ summary, content }) => ({ summary, content }));
}

module.exports = {
  splitLongSection,
  splitLongSectionSimple,
  processSections,
  processSectionsSimple
};
