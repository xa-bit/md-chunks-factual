"use strict";

/**
 * md-chunks 产物：
 * - <stem>-chunks.jsonl  每行 {index, summary, charLen, content, role, skipGen, premise, premiseRefs}
 *                        （机器可读，chunks-q 的输入契约）
 * - <stem>-chunks.md     分块结果人读版（目录 + 逐块角色/前提引用/全文；正文原文内嵌、标题降级）
 * - loadChunksFile       读取 -chunks.jsonl；损坏或为空时返回 null
 */

const fs = require("fs");
const { chunkHeadingLine } = require("./util");

/** 读取 -chunks.jsonl；损坏或为空时返回 null */
function loadChunksFile(file) {
  try {
    const rows = fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    if (Array.isArray(rows) && rows.length && rows.every((r) => r && typeof r.content === "string")) return rows;
  } catch {
    /* 不存在或损坏 */
  }
  return null;
}

/**
 * 块内标题降级（默认 2 级）：让块内章节嵌套在 `## Chunk N` 之下，保持人读版目录层级。
 * 跳过围栏代码块与 $$ 数学块内部，避免把内容里的 `#` 误当标题。
 */
function demoteHeadings(content, by = 2) {
  const lines = String(content || "").split("\n");
  const out = [];
  let fence = null; // "```" / "~~~"
  let inMath = false;
  for (const line of lines) {
    const t = line.trim();
    if (fence) {
      if (t.startsWith(fence)) fence = null;
      out.push(line);
      continue;
    }
    if (inMath) {
      if (t.includes("$$")) inMath = false;
      out.push(line);
      continue;
    }
    const fm = /^(```+|~~~+)/.exec(t);
    if (fm) {
      fence = fm[1].slice(0, 3);
      out.push(line);
      continue;
    }
    if (t.startsWith("$$")) {
      if (!t.slice(2).includes("$$")) inMath = true;
      out.push(line);
      continue;
    }
    const m = /^(\s{0,3})(#{1,6})(\s+)(.*)$/.exec(line);
    if (!m) {
      out.push(line);
      continue;
    }
    out.push(m[1] + "#".repeat(Math.min(6, m[2].length + by)) + m[3] + m[4]);
  }
  return out.join("\n");
}

/** 符号引用 section（补充信息，独立于块正文） */
function symbolRefsSection(c, headingLevel = "###") {
  const refs = c.symbolRefs || [];
  if (!refs.length) return "";
  const lines = ["", `${headingLevel} Symbol references (${refs.length}${c.symbolRefsTruncated ? `, +${c.symbolRefsTruncated} truncated` : ""})`, ""];
  for (const r of refs) {
    const defs = r.definitions && r.definitions.length ? r.definitions.map((d) => d.meaning).filter(Boolean) : [r.definition || "(no definition)"];
    const status = r.status || "resolved";
    const occ = r.occurrences ? `, ×${r.occurrences}` : "";
    lines.push(`- \`${r.symbol}\` — ${defs.join(" / ")} (${status}${occ}${r.resolvedBy ? `, ${r.resolvedBy}` : ""})`);
    if (r.evidenceLlm) lines.push(`  - evidence: ${r.evidenceLlm}`);
  }
  return lines.join("\n");
}

/** 未解析引用 section：找不到真实对象时明确列出，不编造内容 */
function unresolvedSection(c, headingLevel = "###") {
  const refs = c.unresolvedRefs || [];
  if (!refs.length) return "";
  const lines = ["", `${headingLevel} Unresolved references (${refs.length})`, ""];
  for (const r of refs) lines.push(`- ${r.name || r.label} — ${r.reason || "target not found"}`);
  return lines.join("\n");
}

/** 前提包 section（分块文件用） */
function premiseSection(c, headingLevel = "###") {
  if (!c.premise) return "";
  return ["", `${headingLevel} Premises quoted from earlier chunks (${(c.premiseRefs || []).length})`, "", demoteHeadings(c.premise)].join("\n");
}

/** 分块结果 md：目录 + 逐块紧凑标题（util.chunkHeadingLine，纯英文）/前提引用/内容 */
function chunksMarkdown({ stem, inputPath, chunks, minSplitLength, maxSplitLength, profile }) {
  const lines = [];
  lines.push(`# md-chunks Chunking Result: ${stem}`);
  lines.push("");
  lines.push(`- Source: ${inputPath || "(unknown)"}`);
  if (profile) lines.push(`- Document type: ${profile.docType}${profile.docLabel ? ` (${profile.docLabel})` : ""} → factual flow (chapter-complete-first, section-complete-second) (${profile.source})`);
  if (minSplitLength) lines.push(`- Split params: min ${minSplitLength} / max ${maxSplitLength} chars`);
  lines.push("- " + chunks.length + " chunks in total (per-chunk question generation happens in chunks-q)");
  lines.push("- Chunk bodies are embedded as-is in Markdown (in-chunk headings demoted by 2 levels), so $..$/$$..$$ formulas, tables and superscripts render directly in preview");
  lines.push("- Premise / symbol / unresolved reference sections are supplementary: chunk content above them is the original text, charLen measures that body only");
  lines.push("");
  lines.push("## Table of Contents");
  chunks.forEach((c) => lines.push(`${c.index}. ${chunkHeadingLine(c)}`));
  lines.push("");
  for (const c of chunks) {
    lines.push("---");
    lines.push("");
    lines.push(`## ${chunkHeadingLine(c)}`);
    const prem = premiseSection(c);
    if (prem) lines.push(prem);
    const sym = symbolRefsSection(c);
    if (sym) lines.push(sym);
    const unres = unresolvedSection(c);
    if (unres) lines.push(unres);
    lines.push("");
    // 直接内嵌原文而不套代码围栏：代码围栏会让预览器把 $$..$$ 当普通文本，公式无法渲染
    lines.push(demoteHeadings(c.content));
    lines.push("");
  }
  return lines.join("\n");
}

/** 写分块产物（jsonl + md） */
function writeChunkFiles(paths, stem, chunks, { inputPath, minSplitLength, maxSplitLength, profile } = {}) {
  fs.writeFileSync(paths.chunks, chunks.map((c) => JSON.stringify(c)).join("\n") + "\n", "utf8");
  fs.writeFileSync(
    paths.chunksMd,
    chunksMarkdown({ stem, inputPath, chunks, minSplitLength, maxSplitLength, profile }),
    "utf8"
  );
}

module.exports = {
  loadChunksFile,
  chunksMarkdown,
  premiseSection,
  symbolRefsSection,
  unresolvedSection,
  demoteHeadings,
  chunkHeadingLine,
  writeChunkFiles,
};
