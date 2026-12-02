"use strict";

/**
 * 切分分析编排（Stage 1-5 串起来）：
 *   docstruct（标题 + 文档级资源）→ symbols（全局符号注册表）
 *   → segment（章优先确定性切分）→ refindex（类型化引用索引 + 前提回溯）
 *   → symbols.attach（逐块符号引用）→ enrich（可选 LLM 消歧）。
 *
 * 默认零模型调用；LLM 只处理多义符号，且只返回结构化决策，绝不改写正文。
 */

const docstruct = require("./docstruct");
const segment = require("./segment");
const symbols = require("./symbols");
const refindex = require("./refindex");
const { enrichSymbolRefs } = require("./enrich");

/**
 * @param {{body:string, settings:Object, source?:string, log?:Function, enrich?:boolean}} p
 */
async function analyzeDocument({ body, settings, source = "", log = () => {}, enrich = true }) {
  const doc = docstruct.analyzeDocument(body, { source });
  const registry = symbols.parseSymbolTables(doc.resources);
  const seg = segment.segmentChapters(doc, settings, { log });

  let chunks = seg.chunks;
  const limit = Number(settings.chunkLimit) || 0;
  if (limit > 0) chunks = chunks.slice(0, limit);
  chunks.forEach((c, i) => {
    c.index = i + 1;
    c.documentTitle = doc.documentTitle || "";
  });

  const deriv = (settings.taskConfig && settings.taskConfig.derivationContext) || {};
  if (deriv.enabled !== false) {
    const maxChars = Math.max(200, Number(deriv.maxPremiseChars) || 2000);
    const refIndex = refindex.buildRefIndex(doc.bodyLines);
    for (const c of chunks) {
      const p = refindex.buildPremiseForChunk(c, chunks, refIndex, { maxChars });
      c.premise = p.premise;
      c.premiseRefs = p.premiseRefs;
      c.unresolvedRefs = p.unresolvedRefs;
    }
  } else {
    for (const c of chunks) c.unresolvedRefs = [];
  }

  const maxPerChunk = Math.max(1, Number(settings.taskConfig.symbolRefsMaxPerChunk) || 12);
  const attached = symbols.attachSymbolRefs(chunks, registry.symbols, { maxPerChunk });
  chunks.forEach((c, i) => {
    c.symbolRefs = attached[i].symbolRefs;
    c.symbolRefsTruncated = attached[i].symbolRefsTruncated;
    c.symbolRefCount = attached[i].symbolRefCount;
  });

  const enrichment = enrich ? await enrichSymbolRefs(chunks, { settings, log }) : { enabled: false, calls: 0, cacheHits: 0, errors: 0, logs: [] };

  return {
    documentTitle: doc.documentTitle,
    title: doc.title,
    resources: doc.resources,
    registry,
    registrySummary: symbols.registrySummary(registry.symbols, registry.unresolved),
    chapters: seg.chapters,
    chunks,
    bodyText: doc.bodyText,
    bodyLines: doc.bodyLines,
    enrichment,
  };
}

module.exports = { analyzeDocument };
