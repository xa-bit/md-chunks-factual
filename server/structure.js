"use strict";

/**
 * 文献结构与切分（md-chunks-factual 核心：教材/陈述性文件专版）：
 *
 * - readDocProfile（tags.json 文献类型读取，仅作展示）、buildLogicTree（思路树）；
 * - splitStructured 为旧 simple 模式入口（自测/兼容用）：正式流水线已改为
 *   docstruct（标题/文献级资源）+ segment（章优先切分），见 docpipe.js。
 * - 切分语义（仿 easy-dataset simple 模式）：以小节（heading 块）为原子单位，max 内不拆小节、
 *   小段累积至 min 才成块、仅单个小节自身 > max 时才在小节内部原子化再切（公式/表格不可分割，
 *   产生 Part i/N 标注）、文末剩余小节尽量并入最后一块。全流程零 LLM、零角色分类。
 * - 每块产出 {index, summary, charLen, content, role:"other", skipGen:false, premise, premiseRefs}；
 *   提问角度（GA pair）的分配由下游 chunks-q-factual 完成。
 * 本项目与 md-chunks（research 科研文献版：角色分类 + 章节聚合）互补，分别服务两类文献。
 */

const fs = require("fs");
const path = require("path");
const { compactSections } = require("./util");

// ---------------------------------------------------------------------------
// 文献类型（tags.json 读取，仅用于日志与产物展示）
// ---------------------------------------------------------------------------

/**
 * 读取文献画像。<stem>-tags.json（md-clean 产物）与 md 同目录；兼容平铺上一级。
 * @returns {{docType:string, docLabel:string, source:string}}
 */
function readDocProfile(inputPath) {
  const mdStem = path.basename(inputPath).replace(/\.md$/i, "").replace(/-processed$/i, "");
  const dir = path.dirname(inputPath);
  const candidates = [
    path.join(dir, `${mdStem}-tags.json`),
    path.join(dir, `${path.basename(inputPath).replace(/\.md$/i, "")}-tags.json`),
    path.join(dir, "..", `${mdStem}-tags.json`),
    path.join(dir, `${mdStem}-cleaned`, `${mdStem}-tags.json`),
  ];
  for (const p of candidates) {
    try {
      const tags = JSON.parse(fs.readFileSync(p, "utf8"));
      const cat = String(tags.category || "").toLowerCase();
      const label = String(tags.category_label || tags.docType || "").toLowerCase();
      const docType = cat || label;
      if (!docType) continue;
      return { docType: tags.category || docType, docLabel: tags.category_label || "", source: path.basename(p) };
    } catch {
      /* 尝试下一个候选 */
    }
  }
  return { docType: "factual", docLabel: "", source: "default (no tags.json)" };
}

// ---------------------------------------------------------------------------
// 切分（pipeline 与 browse 共用；simple 模式 = 教材/陈述性唯一策略）
// ---------------------------------------------------------------------------

/**
 * simple 模式切分：max 内小节完整优先，小段累积至 min，超长小节内部再切（Part i/N）。
 * @returns {{chunkRows:Array, groupInfo:null}}
 *   chunkRows = [{index, summary, charLen, content, role:"other", skipGen:false, premise:null, premiseRefs:[]}]
 */
function splitStructured(body, settings) {
  const { splitMarkdown } = require("./split-markdown");
  const min = settings.taskConfig.textSplitMinLength;
  const max = settings.taskConfig.textSplitMaxLength;
  const chunks = splitMarkdown(String(body || ""), min, max, { simple: true });
  const chunkRows = chunks.map((c) => ({
    index: c.index,
    summary: String(c.summary || ""),
    charLen: String(c.content || "").trim().length,
    content: String(c.content || "").trim(),
    role: "other",
    skipGen: false,
    premise: null,
    premiseRefs: [],
  }));
  return { chunkRows, groupInfo: null };
}

// ---------------------------------------------------------------------------
// 思路树
// ---------------------------------------------------------------------------

/**
 * 构建思路树（网页展示切分逻辑：simple 模式说明 + 块明细）。
 * @param {Object} p {profile, chunkRows}
 */
function buildLogicTree({ profile, chunkRows }) {
  const nodes = [];
  const flowText = "Factual/textbook document → section-complete-first chunking (simple mode: sections stay intact within max, short sections accumulate to min, oversized sections split internally)";
  nodes.push({ kind: "root", text: `Document type: ${profile.docType}${profile.docLabel ? ` (${profile.docLabel})` : ""} · Source: ${profile.source}`, children: [{ kind: "flow", text: flowText }] });
  nodes.push({ kind: "skip", text: "References (stripped, no question generation)", chunks: [] });
  nodes.push({
    kind: "section",
    text: `Body sections: ${chunkRows.length} chunk(s)`,
    chunks: chunkRows.map((c) => c.index),
    children: chunkRows.map((c) => ({ kind: "pair", text: `Chunk ${c.index}: ${compactSections(c)}`, note: `${c.charLen} chars` })),
  });
  return nodes;
}

module.exports = {
  readDocProfile,
  splitStructured,
  buildLogicTree,
};
