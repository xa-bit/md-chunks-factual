"use strict";

/**
 * 即时重切（/api/browse 兜底）：读取一篇 md 并按文献画像切分，与 pipeline 相同流程；
 * 浏览预览用纯规则分类，LLM 兜底仅 pipeline 启用。
 */

const fs = require("fs");
const { parseReferences, stripReferences } = require("./refs");
const { buildPremise } = require("./derivation");
const { readDocProfile, splitStructured } = require("./structure");

async function computeChunks(inputPath, settings) {
  const rawMd = fs.readFileSync(inputPath, "utf8");
  const refMap = parseReferences(rawMd);
  const { body } = stripReferences(rawMd);
  const profile = readDocProfile(inputPath, settings);
  let rows = splitStructured(body, settings).chunkRows;
  if (settings.chunkLimit > 0) rows = rows.slice(0, settings.chunkLimit);
  const deriv = settings.taskConfig.derivationContext || {};
  if (deriv.enabled !== false) {
    for (let i = 0; i < rows.length; i++) {
      const p = buildPremise(rows, i, { maxChars: Math.max(200, Number(deriv.maxPremiseChars) || 2000) });
      if (p) {
        rows[i].premise = p.premise;
        rows[i].premiseRefs = p.refs;
      }
    }
  }
  return { refMap, bodyLength: body.length, profile, chunks: rows };
}

module.exports = { computeChunks };
