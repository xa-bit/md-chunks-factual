"use strict";

/**
 * 即时重切（/api/browse 兜底）：读取一篇 md，走与流水线相同的
 * 结构识别 → 章优先切分 → 引用索引 → 符号引用 流程（可含可选 LLM 消歧）。
 */

const fs = require("fs");
const { parseReferences, stripReferences } = require("./refs");
const { readDocProfile } = require("./structure");
const { analyzeDocument } = require("./docpipe");

async function computeChunks(inputPath, settings) {
  const rawMd = fs.readFileSync(inputPath, "utf8");
  const refMap = parseReferences(rawMd);
  const { body } = stripReferences(rawMd);
  const profile = readDocProfile(inputPath, settings);
  const analysis = await analyzeDocument({ body, settings, source: inputPath, log: () => {} });
  return {
    refMap,
    bodyLength: body.length,
    profile,
    chunks: analysis.chunks,
    documentTitle: analysis.documentTitle,
    resources: analysis.resources,
    registrySummary: analysis.registrySummary,
    chapters: analysis.chapters,
    enrichment: analysis.enrichment,
  };
}

module.exports = { computeChunks };
