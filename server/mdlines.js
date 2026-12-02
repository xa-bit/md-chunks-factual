"use strict";

/**
 * Markdown 行级解析（围栏代码块 / $$ 数学块感知），供结构识别、引用索引与切分共用。
 * 输出中的 line 均为 0 基行号（相对传入文本），sourceRange 由上层换算成 1 基。
 */

function splitLines(text) {
  return String(text || "").replace(/\r\n?/g, "\n").split("\n");
}

function joinLines(lines) {
  return lines.join("\n");
}

/** 标题扫描：跳过 ``` / ~~~ 围栏与 $$ 数学块内部；返回 [{level, title, line}] */
function scanHeadings(lines) {
  const heads = [];
  let fence = null;
  let inMath = false;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (fence) {
      if (t.startsWith(fence)) fence = null;
      continue;
    }
    if (inMath) {
      if (t.includes("$$")) inMath = false;
      continue;
    }
    const fm = /^(```+|~~~+)/.exec(t);
    if (fm) {
      fence = fm[1].slice(0, 3);
      continue;
    }
    if (t.startsWith("$$")) {
      if (!t.slice(2).includes("$$")) inMath = true;
      continue;
    }
    const m = /^(#{1,6})\s+(.+?)\s*$/.exec(t);
    if (m) heads.push({ level: m[1].length, title: m[2].trim(), line: i });
  }
  return heads;
}

/** 第 i 个标题所属段落的结束行（含）：下一个层级 <= 当前层级的标题的前一行 */
function spanEnd(heads, i, totalLines) {
  const h = heads[i];
  for (let j = i + 1; j < heads.length; j++) {
    if (heads[j].level <= h.level) return heads[j].line - 1;
  }
  return totalLines - 1;
}

/** 行区间原文（0 基、含首尾） */
function sliceText(lines, start, end) {
  if (end < start) return "";
  return lines.slice(start, end + 1).join("\n");
}

module.exports = { splitLines, joinLines, scanHeadings, spanEnd, sliceText };
