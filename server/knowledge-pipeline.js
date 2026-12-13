"use strict";

/**
 * 知识提取文档级编排（消费已定稿的 chunk 产物，不重读原始 Markdown）：
 *
 *   <stem>-chunks.jsonl（或切分完成后的内存 chunk 行）
 *       → 逐块：缓存命中检查 → Stage 1 知识提取 → 逐块结果即刻落盘（断点续跑）
 *       → 全部完成后：写最终知识清单 jsonl + 过程量（manifest / stats / audit / relations）
 *
 * 输出布局（保存目录 = 用户设置的保存目录）：
 *   <saveDir>/<stem>-knowledge.jsonl      最终产物：每行一个 chunk 的知识清单（下游唯一入口）
 *   <saveDir>/<stem>-knowledge/           过程量子目录：逐块缓存、manifest、stats、audit、relations
 *
 * 失败隔离：单块提取失败不中断整篇，最终 jsonl 中该块标记 extractionStatus:"failed"；
 * 失败块不写缓存，重跑时自动重试。已成功块在内容/提示词/模型/配额不变时直接复用缓存。
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const { loadChunksFile } = require("./review");
const { processInParallel, nowIso } = require("./util");
const { preflightModel, newTokenStats } = require("./llm");
const {
  CHUNK_KNOWLEDGE_PROMPT_VERSION,
  extractChunkKnowledgeForChunk,
} = require("./chunk-knowledge");
const {
  KNOWLEDGE_PROMPT_VERSION,
  INDIVIDUAL_ASSESSMENT_PROMPT_VERSION,
  ATOMICITY_AUDIT_VERSION,
  knowledgeQuotaFor,
  underDeliveryThreshold,
  coverageRescanNeeded,
  effectiveKnowledgePrompt,
  promptHash,
  extractKnowledgeForChunk,
  auditAtomicityForChunk,
  applyAtomicityDecisions,
  atomicityWarningsOf,
  assessKnowledgeForChunk,
} = require("./knowledge");

/** 过程量缓存版本：字段语义变化时递增（旧缓存文件名自然失配） */
const PARTS_CACHE_VERSION = "knowledge-v1";
const KNOWLEDGE_SCHEMA_VERSION = 1;

const md5 = (s) => crypto.createHash("md5").update(String(s)).digest("hex");
const overviewMd = require("./overview-md");

// ---------------------------------------------------------------------------
// 路径约定
// ---------------------------------------------------------------------------

/**
 * 知识产物保存目录：切分产物目录形如 <stem>-chunks/ 时，知识产物落在其所在目录
 * （保存目录根放最终 jsonl；<stem>-chunks/ 与 <stem>-knowledge/ 并排）；否则就地保存。
 */
function resolveKnowledgeSaveDir(outDir, stem) {
  const base = path.basename(String(outDir || ""));
  return base === `${stem}-chunks` ? path.dirname(String(outDir)) : String(outDir);
}

/**
 * 保存目录 → { final: 最终 jsonl 路径, partsDir: 过程量目录 }。
 * 过程量与 chunks 产物合并保存：给 chunksDir（即 -chunks.jsonl 所在目录）时过程量
 * 落在该目录；未给时回退独立子目录 <saveDir>/<stem>-knowledge（旧布局兼容）。
 */
function knowledgePaths(saveDir, stem, chunksDir) {
  return {
    final: path.join(saveDir, `${stem}-knowledge.jsonl`),
    partsDir: chunksDir || path.join(saveDir, `${stem}-knowledge`),
  };
}

// ---------------------------------------------------------------------------
// 逐块缓存（断点续跑）：<partsDir>/knowledge-<index>-<内容哈希8>-<版本>.json
// 有效性 = chunkIndex + 内容哈希 + 提示词哈希 + 模型 + 配额参数 全部一致
//（内容、提示词版本、模型或相关提取参数变化 → 缓存失配 → 重新提取）
// ---------------------------------------------------------------------------

function contentHashOf(body) {
  return md5(String(body || ""));
}

function knowledgeCacheFileName(chunkIndex, contentHash) {
  return `knowledge-${chunkIndex}-${String(contentHash).slice(0, 8)}-${PARTS_CACHE_VERSION}.json`;
}

/** 缓存键：内容 + 提示词 + 模型 + 相关提取参数（温度取模型配置） */
function cacheKeyFor({ contentHash, promptHash, modelId, knowledgePointLength, temperature }) {
  return md5([contentHash, promptHash, modelId || "", knowledgePointLength || "", temperature ?? ""].join("|"));
}


/** 读缓存：文件存在、chunkIndex/cacheKey 一致且清单结构合法 → 返回缓存载荷，否则 null */
function loadKnowledgeCache(file, chunkIndex, cacheKey) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  try {
    if (!data || data.chunkIndex !== chunkIndex || data.cacheKey !== cacheKey) return null;
    if (!data.inventory || !Array.isArray(data.inventory.points) || !Array.isArray(data.inventory.relations) || !data.inventory.overview) return null;
    return data;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 合并缓存（统一目录约定）：同类型逐块缓存合并为单一 JSONL（<partsDir>/<类型>-cache.jsonl），
// 每行 = 完整载荷（含 chunkIndex / 缓存键 / 版本，与旧单文件内容一致），按行内缓存键索引。
// 读取合并文件优先，未命中回退旧版单文件（只读兼容，旧产物无需迁移也能续跑）；
// 新写入一律进合并文件（tmp + rename 原子替换），不再新增单文件。
// ---------------------------------------------------------------------------

const MERGED_CACHE_NAMES = {
  knowledge: "knowledge-cache.jsonl",
  keep: "keep-cache.jsonl",
  atomicity: "atomicity-cache.jsonl",
  chunkKnowledge: "chunk-knowledge-cache.jsonl",
};

/** 容错读取 JSONL 全部行（坏行跳过；文件不存在返回空数组） */
function readJsonlRecords(file) {
  const rows = [];
  try {
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      try {
        rows.push(JSON.parse(s));
      } catch { /* 坏行跳过 */ }
    }
  } catch { /* 文件不存在 */ }
  return rows;
}

/**
 * 合并缓存句柄：get(键) / put(载荷)；put 后整文件原子重写。
 * keyOf(record) 计算行键——逐块缓存用 `${缓存键}:${chunkIndex}` 复合键：
 * 同内容不同块号（重复章节）各有独立缓存，避免互相覆盖后反复未命中。
 */
function createMergedCache(partsDir, name, keyOf) {
  const file = path.join(partsDir, name);
  let map = null;
  const load = () => {
    // 文件被外部删除 → 内存索引失效，按空重建
    if (map && !fs.existsSync(file)) map = null;
    if (map) return map;
    map = new Map();
    for (const rec of readJsonlRecords(file)) {
      if (rec) {
        const k = keyOf(rec);
        if (k != null) map.set(String(k), rec);
      }
    }
    return map;
  };
  return {
    file,
    get(key) {
      if (key == null) return null;
      return load().get(String(key)) || null;
    },
    put(record) {
      const m = load();
      m.set(String(keyOf(record)), record);
      try {
        fs.mkdirSync(partsDir, { recursive: true });
        const tmp = file + ".tmp";
        fs.writeFileSync(tmp, [...m.values()].map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
        fs.renameSync(tmp, file);
      } catch {
        /* 缓存写失败不影响主流程 */
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 最终 jsonl 行（下游契约）：textbook / chunkIndex / sections / knowledge 一行可读全貌
// ---------------------------------------------------------------------------

/** chunk 行 → sections 结构（涵盖章节：章 + 节路径 + 块内标题 + Part 标注） */
function sectionsOf(chunk) {
  return {
    chapter: (chunk.chapterPath || []).join(" > "),
    chapterPath: chunk.chapterPath || [],
    sectionPath: chunk.sectionPath || [],
    headings: chunk.headings || [],
    part: chunk.part || null,
  };
}

function buildKnowledgeRow({ chunk, stem, documentTitle, quota, result, status, error, cached, contentHash }) {
  const row = {
    schemaVersion: KNOWLEDGE_SCHEMA_VERSION,
    documentId: stem,
    textbook: documentTitle || stem,
    chunkIndex: chunk.index,
    chunkId: `chunk-${String(chunk.index).padStart(3, "0")}`,
    summary: chunk.summary || "",
    sections: sectionsOf(chunk),
    charLen: chunk.charLen ?? String(chunk.content || "").length,
    contentHash,
    quota: quota ?? null,
  };
  if (status === "success") {
    row.chunkOverview = result.inventory.overview;
    row.knowledge = result.inventory.points;
    row.mathTargets = Array.isArray(result.inventory.mathTargets) ? result.inventory.mathTargets : [];
    row.relations = result.inventory.relations.map((r) => ({ ...r, scope: "within_chunk" }));
    row.extractionStatus = "success";
    row.cached = !!cached;
  } else if (status === "failed") {
    row.chunkOverview = { mainPurpose: "", scope: "", mainTopics: [] };
    row.knowledge = [];
    row.relations = [];
    row.extractionStatus = "failed";
    row.extractionError = String(error || "extraction failed").slice(0, 500);
    row.cached = false;
  } else {
    row.chunkOverview = { mainPurpose: "", scope: "", mainTopics: [] };
    row.knowledge = [];
    row.relations = [];
    row.extractionStatus = status || "skipped";
    row.cached = false;
  }
  return row;
}

// ---------------------------------------------------------------------------
// 统计 / 审计 / manifest（过程量；均不含 API Key）
// ---------------------------------------------------------------------------

function tallyBy(points, field) {
  const out = {};
  for (const p of points) {
    const v = String(p[field] || "unknown");
    out[v] = (out[v] || 0) + 1;
  }
  return out;
}

function mergeTokenStats(statsList) {
  const total = { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, missingUsage: 0, truncatedCalls: 0 };
  for (const s of statsList || []) {
    if (!s) continue;
    for (const k of Object.keys(total)) total[k] += Number(s[k]) || 0;
  }
  return total;
}

/**
 * 数学覆盖审计（确定性，零 LLM）：检测块内 $$ 公式块与行内公式，
 * 检查每个公式是否被 math_targets.equations 或任一知识点的 sourceEvidence 覆盖。
 * 只识别遗漏，不自动生成补充——输出供人工/下游审查。
 */
function mathCoverageOfChunk(chunk, row) {
  const content = String((chunk && chunk.content) || "");
  const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const formulas = new Set();
  for (const m of content.matchAll(/\$\$[\s\S]+?\$\$/g)) formulas.add(norm(m[0]));
  for (const m of content.matchAll(/(^|[^$])\$([^$\n]{2,})\$(?![0-9$])/g)) formulas.add("$" + norm(m[2]) + "$");
  const coveredBy = [];
  for (const mt of Array.isArray(row && row.mathTargets) ? row.mathTargets : []) {
    for (const eq of mt.equations || []) coveredBy.push(norm(eq));
  }
  for (const k of (row && row.knowledge) || []) {
    for (const e of k.sourceEvidence || []) coveredBy.push(norm(e));
  }
  const uncovered = [];
  let covered = 0;
  for (const f of formulas) {
    const core = f.replace(/^\$+|\$+$/g, "").trim();
    const hit = core.length > 0 && coveredBy.some((c) => c.includes(core));
    if (hit) covered++;
    else uncovered.push(f.length > 60 ? f.slice(0, 57) + "…" : f);
  }
  return { formulasDetected: formulas.size, covered, uncovered };
}

function buildStats({ rows, auditEntries, quotaN, cacheHits, durationSec }) {
  const points = rows.flatMap((r) => r.knowledge || []);
  const assessed = points.filter((p) => p.individualAssessment);
  const byKeepDisposition = {};
  for (const p of assessed) {
    const d = String(p.individualAssessment.disposition || "unknown");
    byKeepDisposition[d] = (byKeepDisposition[d] || 0) + 1;
  }
  return {
    keepAssessed: assessed.length,
    byKeepDisposition,
    totalChunks: rows.length,
    success: rows.filter((r) => r.extractionStatus === "success").length,
    failed: rows.filter((r) => r.extractionStatus === "failed").length,
    skipped: rows.filter((r) => r.extractionStatus === "skipped").length,
    knowledgePoints: points.length,
    byKnowledgeType: tallyBy(points, "knowledgeType"),
    byScientificSignificance: tallyBy(points, "scientificSignificance"),
    byGeneralizability: tallyBy(points, "generalizability"),
    byQuantitativeStatus: tallyBy(points, "quantitativeStatus"),
    relations: rows.reduce((n, r) => n + (r.relations || []).length, 0),
    tokens: mergeTokenStats(auditEntries.map((a) => a.tokens)),
    cacheHits,
    // 低产块：点数低于 underDeliveryThreshold 且重试后仍不足（审计 delivery 列以 "under" 开头）
    underDelivered: auditEntries.filter((a) => typeof a.delivery === "string" && a.delivery.startsWith("under")).length,
    mathTargets: rows.reduce((n, r) => n + (Array.isArray(r.mathTargets) ? r.mathTargets.length : 0), 0),
    mathTargetsByType: rows.reduce((acc, r) => {
      for (const m of Array.isArray(r.mathTargets) ? r.mathTargets : []) acc[m.type] = (acc[m.type] || 0) + 1;
      return acc;
    }, {}),
    quota: { mode: "character-to-knowledge-point", knowledgePointLength: quotaN, note: "配额只引导知识提取（软引导，非输出上限）" },
    durationSec,
  };
}

/**
 * 人读版知识点清单（<保存目录>/<stem>-knowledge.md）：
 * 只列知识点，按块分组（块号 + 涵盖章节），每条 = id + 类型/显著性/评估结论 + 命题。
 * 不含关系/概览/审计等过程信息（那些看 -knowledge/ 过程量）。
 */
function buildKnowledgePointsMarkdown({ stem, documentTitle, rows }) {
  const lines = [];
  lines.push(`# Knowledge Points: ${documentTitle || stem}`);
  lines.push("");
  let total = 0;
  let chunksWithPoints = 0;
  for (const r of [...(rows || [])].sort((a, b) => a.chunkIndex - b.chunkIndex)) {
    const pts = r.knowledge || [];
    if (!pts.length) continue;
    total += pts.length;
    chunksWithPoints++;
    const chap = r.sections && r.sections.chapter ? String(r.sections.chapter).split("\n")[0] : "";
    lines.push(`## ${r.chunkId}${chap ? ` · ${chap}` : ""}（${pts.length} 点）`);
    lines.push("");
    for (const p of pts) {
      const disp = p.individualAssessment && p.individualAssessment.disposition ? ` / ${p.individualAssessment.disposition}` : "";
      const prop = String(p.proposition || "").replace(/\s+/g, " ").trim();
      lines.push(`- **${p.id}** [${p.knowledgeType} / ${p.scientificSignificance}${disp}] ${prop}`);
    }
    lines.push("");
    const mts = Array.isArray(r.mathTargets) ? r.mathTargets : [];
    if (mts.length) {
      lines.push(`**数学知识目标（${mts.length}）**`);
      lines.push("");
      for (const m of mts) {
        lines.push(`- **${m.id}** [${m.type}] ${String(m.statement || "").replace(/\s+/g, " ").trim()}`);
        for (const eq of m.equations || []) lines.push(`  - 公式：${eq}`);
        if ((m.assumptions || []).length) lines.push(`  - 假设：${m.assumptions.join("；")}`);
        if ((m.derivationSteps || []).length) lines.push(`  - 推导：${m.derivationSteps.join(" → ")}`);
        if (m.applicability) lines.push(`  - 适用：${m.applicability}`);
        if ((m.linkedPoints || []).length) lines.push(`  - 关联知识点：${m.linkedPoints.join("、")}`);
      }
      lines.push("");
    }
  }
  lines.push(`合计 ${total} 个知识点（${chunksWithPoints} 块）。`);
  lines.push("");
  return lines.join("\n");
}

function buildAuditMarkdown({ stem, modelId, promptVersion, promptHashStr, quotaN, settings, auditEntries, stats, startedAt }) {  const lines = [];
  lines.push(`# Knowledge Extraction Audit: ${stem}`);
  lines.push("");
  lines.push(`- Started: ${startedAt} · duration: ${stats.durationSec}s`);
  lines.push(`- Model: ${modelId} · prompt: ${promptVersion} (#${promptHashStr}) · quota: ~1 point / ${quotaN} chars`);
  lines.push(`- Concurrency: ${settings.concurrency} · retries: ${settings.retries} · timeout: ${settings.timeoutMs}ms · cache: ${settings.cache ? "on" : "off"}`);
  lines.push(`- Chunks: ${stats.totalChunks} · success ${stats.success} · failed ${stats.failed} · skipped ${stats.skipped} · cache hits ${stats.cacheHits}`);
  lines.push(`- Knowledge points: ${stats.knowledgePoints} · relations: ${stats.relations} · tokens: ${stats.tokens.totalTokens}（prompt ${stats.tokens.promptTokens} / completion ${stats.tokens.completionTokens}）`);
  lines.push("");
  lines.push(`| chunk | at | chars | quota | status | points | delivery | atom (k/s/r/m/n) | relations | dropped | keep (e/c/x) | tokens (p/c) | ms | cache | error |`);
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const a of auditEntries) {
    const cells = [
      a.chunkIndex,
      String(a.at || "").replace("T", " ").slice(0, 19),
      a.charLen,
      a.quota ?? "-",
      a.status,
      a.points ?? "-",
      a.delivery ?? "-",
      a.atom ?? "-",
      a.relations ?? "-",
      a.dropped ?? "-",
      a.keep ?? "-",
      a.tokens ? `${a.tokens.promptTokens}/${a.tokens.completionTokens}` : "-",
      a.ms ?? "-",
      a.cached ? "hit" : a.status === "success" ? "miss" : "-",
      (a.error || "").replace(/\|/g, "\\|").slice(0, 160) || "-",
    ];
    lines.push("| " + cells.join(" | ") + " |");
  }
  lines.push("");
// 数学覆盖审计（math_targets / 知识点证据 vs 块内公式）：识别遗漏，不自动补充
  if (stats && stats.mathCoverage && stats.mathCoverage.formulasDetected) {
    const mc = stats.mathCoverage;
    lines.push("");
    lines.push(`## 数学覆盖审计（公式检测 ${mc.formulasDetected} · 已覆盖 ${mc.covered} · 未覆盖 ${mc.uncovered} · 数学目标 ${stats.mathTargets || 0} 个）`);
    lines.push("");
    if (!mc.perChunk.length) {
      lines.push("全部检测到的公式均已被 math_targets 或知识点证据覆盖。");
    } else {
      lines.push("未覆盖 = 块内公式未出现在任何 math_targets.equations 或知识点 sourceEvidence 中（可能为装饰性/中间公式，也可能为真实遗漏，供人工判断）：");
      lines.push("");
      for (const p of mc.perChunk) {
        lines.push(`- chunk ${p.chunkIndex}：检测 ${p.formulasDetected} · 未覆盖 ${p.uncovered}`);
        for (const f of p.uncovered.slice(0, 6)) lines.push(`    - ${f}`);
        if (p.uncovered.length > 6) lines.push(`    - …等 ${p.uncovered.length - 6} 项`);
      }
    }
    lines.push("");
  }
    return lines.join("\n");
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

/** 解析提取配置与模型（模型缺接口地址时明确报错，不静默降级） */
function resolveExtractionContext(settings) {
  const cfg = { ...(settings?.taskConfig?.knowledgeExtraction || {}) };
  const modelKey = cfg.modelKey || "primary";
  const modelCfg = (settings?.models && settings.models[modelKey]) || null;
  if (!modelCfg || !String(modelCfg.endpoint || "").trim()) {
    throw new Error(`知识提取已启用，但模型 ${modelKey} 未配置接口地址（设置页模型区填写后重试）`);
  }
  const prompt = effectiveKnowledgePrompt(settings);
  const pH = promptHash(prompt);
  const modelId = modelCfg.modelId || modelCfg.modelName || modelKey;
  const quotaN = Math.max(100, Number(cfg.knowledgePointLength) || 2000);
  return {
    cfg: {
      enabled: !!cfg.enabled,
      modelKey,
      knowledgePointLength: quotaN,
      timeoutMs: Math.max(5000, Number(cfg.timeoutMs) || 600000),
      retries: Math.max(0, Math.min(3, Number(cfg.retries) ?? 1)),
      concurrency: Math.max(1, Math.min(8, Number(cfg.concurrency) || 1)),
      cache: cfg.cache !== false,
      keepAssessment: cfg.keepAssessment !== false, // Stage 2 个体可问性评估（eligible/conditional/exclude）
      atomicityAudit: cfg.atomicityAudit !== false, // Stage 1B 知识聚焦审计（keep/split/rewrite/merge/needs_review）
      jsonMode: cfg.jsonMode === true,
      promptOverride: cfg.prompt || "",
    },
    model: modelCfg,
    modelId,
    prompt,
    promptHashStr: pH,
    cacheKeyBase: { promptHash: pH, modelId, knowledgePointLength: quotaN, temperature: modelCfg.temperature },
  };
}

/**
 * 对一组最终 chunk 行执行知识提取并落盘。
 * @param {Object} p
 * @param {Array} p.chunks 最终 chunk 行（含 index/content/chapterPath/sectionPath/headings…）
 * @param {string} p.stem 文档 stem（documentId）
 * @param {string} p.saveDir 保存目录（最终 jsonl 直接落在该目录；过程量落 <stem>-knowledge/）
 * @param {Object} p.settings
 * @param {string} [p.documentTitle] 文献标题（textbook 字段；缺省回退 stem）
 * @param {Function} [p.log]
 * @param {Object} [p.stop] {stopped}
 * @param {AbortSignal} [p.signal]
 * @param {Function} [p.callModel] 可注入调用（测试 mock）
 * @param {boolean} [p.force] 忽略缓存重新提取
 * @returns {Promise<{rows, paths, stats, auditEntries, manifest}>}
 */
async function runKnowledgeForChunks({ chunks, stem, saveDir, settings, documentTitle, log = () => {}, stop = { stopped: false }, signal, callModel, preflight = preflightModel, force = false, onProgress = null, partsDir: partsDirOverride = null }) {
  const startedAt = nowIso();
  const started = Date.now();
  const ctx = resolveExtractionContext(settings);
  const paths = knowledgePaths(saveDir, stem, partsDirOverride);
  const pointsMdPath = path.join(saveDir, `${stem}-knowledge.md`); // 人读版知识点清单（只列知识点，按块分组）
  fs.mkdirSync(paths.partsDir, { recursive: true });
  // 合并缓存句柄（统一目录约定）：knowledge / keep / atomicity 三层各一
  const knowledgeCacheStore = createMergedCache(paths.partsDir, MERGED_CACHE_NAMES.knowledge, (r) => `${r.cacheKey}:${r.chunkIndex}`);
  const keepCacheStore = createMergedCache(paths.partsDir, MERGED_CACHE_NAMES.keep, (r) => `${r.keepKey}:${r.chunkIndex}`);
  const atomicityCacheStore = createMergedCache(paths.partsDir, MERGED_CACHE_NAMES.atomicity, (r) => `${r.atomKey}:${r.chunkIndex}`);

  // 模型服务预检（自源项目迁移）：服务未启动/不可达时明确拦住，而不是让正式请求逐块失败
  const probe = await preflight(ctx.model, { signal });
  if (!probe.ok) {
    throw new Error(`模型服务预检失败（${probe.detail}）。请检查模型配置（设置页模型区）与服务状态后重试`);
  }
  log(`模型服务预检通过（${probe.detail}）`);

  const todo = [];
  const preRows = new Map(); // index → status（skipped）
  for (const chunk of chunks || []) {
    const body = String(chunk.content || "").trim();
    if (!body || chunk.skipGen) {
      preRows.set(chunk.index, buildKnowledgeRow({
        chunk, stem, documentTitle, quota: null, status: "skipped",
        contentHash: contentHashOf(body),
      }));
      continue;
    }
    todo.push(chunk);
  }

  log(`知识提取：${todo.length} 块待提取（模型 ${ctx.modelId}；提示词 ${KNOWLEDGE_PROMPT_VERSION} #${ctx.promptHashStr}；每 ${ctx.cfg.knowledgePointLength} 字符约 1 个知识点）`);

  const cacheHits = { n: 0 };
  const auditEntries = [];

  /** 缓存命中检查：内容/提示词/模型/配额全部一致时复用既有结果（0 次模型调用） */
  const tryCache = (chunk) => {
    if (stop.stopped || force || !ctx.cfg.cache) return null;
    const body = String(chunk.content || "").trim();
    const cHash = contentHashOf(body);
    const cacheKey = cacheKeyFor({ contentHash: cHash, ...ctx.cacheKeyBase });
    // 合并缓存优先；未命中回退旧版单文件（只读兼容）
    let payload = knowledgeCacheStore.get(`${cacheKey}:${chunk.index}`);
    if (payload && payload.chunkIndex !== chunk.index) payload = null;
    if (!payload) {
      const cacheFile = path.join(paths.partsDir, knowledgeCacheFileName(chunk.index, cHash));
      payload = loadKnowledgeCache(cacheFile, chunk.index, cacheKey);
    }
    if (!payload) return null;
    // 覆盖缺口缓存：缓存清单存在未覆盖实义节且点数偏少（与提取时同一判定）→
    // 视为未命中重新提取（cacheKey 不含覆盖维度，故在此显式拦截，防坏清单长期驻留缓存）
    const covGap = coverageRescanNeeded({ text: body, points: payload.inventory.points, quota: payload.quota });
    if (covGap.needed) {
      log(`  块 ${chunk.index} 缓存清单存在未覆盖章节（${covGap.uncovered.map((s) => s.title).join("；")}），视为未命中重新提取`);
      return null;
    }
    cacheHits.n++;
    log(`  块 ${chunk.index} 命中知识缓存（${payload.inventory.points.length} 知识点），跳过提取`);
    return { chunk, contentHash: cHash, quota: payload.quota, inventory: payload.inventory, prompt: payload.prompt || "", cached: true, tokens: null, ms: null };
  };

  /**
   * Stage 2 个体可问性评估（keepAssessment 开启时）：对清单中每个知识点判定
   * eligible / conditional / exclude + 理由，附着到知识点（individualAssessment 字段）。
   * 独立 keep 缓存层；评估失败不放弃 Stage 1 结果。
   * keepKey 含清单签名（id+proposition 哈希）：同内容在不同温度/模型下重提取出的
   * 清单可能不同（LLM 非确定性），旧评估按 node_id 错配到新清单上是静默数据污染。
   */
  const attachKeep = async (chunk, inventory, cHash, chunkTokens) => {
    if (!ctx.cfg.keepAssessment || !inventory || !Array.isArray(inventory.points) || !inventory.points.length) return null;
    const inventorySig = md5(inventory.points.map((p) => `${p.id}:${String(p.proposition || "").slice(0, 120)}`).join("\n"));
    const keepKey = md5([cHash, INDIVIDUAL_ASSESSMENT_PROMPT_VERSION, ctx.cfg.jsonMode ? 1 : 0, inventorySig].join("|"));
    // 合并缓存优先；未命中回退旧版单文件（只读兼容）
    let assessments = null;
    const keptRec = keepCacheStore.get(`${keepKey}:${chunk.index}`);
    if (keptRec && keptRec.chunkIndex === chunk.index && Array.isArray(keptRec.assessments)) assessments = keptRec.assessments;
    if (!assessments) {
      try {
        const keepFile = path.join(paths.partsDir, `keep-${chunk.index}-${String(cHash).slice(0, 8)}-keep-v1.json`);
        const data = JSON.parse(fs.readFileSync(keepFile, "utf8"));
        if (data && data.chunkIndex === chunk.index && data.keepKey === keepKey && Array.isArray(data.assessments)) assessments = data.assessments;
      } catch {
        /* 无 keep 缓存 */
      }
    }
    let ms = null;
    if (!assessments) {
      const keepStarted = Date.now();
      const res = await assessKnowledgeForChunk({
        chunk,
        inventory,
        settings,
        model: ctx.model,
        callModel,
        tokens: chunkTokens,
        log,
        stop,
        signal,
        jsonMode: ctx.cfg.jsonMode === true,
      });
      assessments = res.assessments;
      ms = Date.now() - keepStarted;
      keepCacheStore.put({ chunkIndex: chunk.index, keepKey, contentHash: cHash, promptVersion: INDIVIDUAL_ASSESSMENT_PROMPT_VERSION, savedAt: nowIso(), assessments });
      log(`  块 ${chunk.index} 个体评估完成（${assessments.length} 知识点）`);
    }
    const byNode = new Map(assessments.map((a) => [a.node_id, a]));
    for (const p of inventory.points) {
      const a = byNode.get(p.id);
      if (a) p.individualAssessment = { disposition: a.disposition, reason: a.reason };
    }
    return { ms };
  };

  /**
   * Stage 1B 聚焦审计（atomicityAudit 开启时）：审查聚焦质量并应用 keep/split/rewrite/merge，
   * needs_review 保留复核标记；split 子点、rewrite 新证据、merge 目标均经校验后才应用。
   * 独立缓存层（内容 + 审计版本 + jsonMode + 清单签名，任一变化自动失效），
   * 缓存存 reviews + applied，命中时按缓存 reviews 重新应用（应用是确定性的）。
   * 失败抛错由调用方捕获：保留 Stage 1 原清单，仅记录 atomicityError（不静默丢弃）。
   * @returns {Promise<{inventory: Object, applied: Object, ms: number|null}>} 应用后的新清单
   */
  const attachAtomicity = async (chunk, inventory, cHash, chunkTokens) => {
    if (!ctx.cfg.atomicityAudit || !inventory || !Array.isArray(inventory.points) || !inventory.points.length) return null;
    const inventorySig = md5(inventory.points.map((p) => `${p.id}:${String(p.proposition || "").slice(0, 120)}`).join("\n"));
    const atomKey = md5([cHash, ATOMICITY_AUDIT_VERSION, ctx.cfg.jsonMode ? 1 : 0, inventorySig].join("|"));
    // 合并缓存优先；未命中回退旧版单文件（只读兼容）
    let cached = null;
    const atomRec = atomicityCacheStore.get(`${atomKey}:${chunk.index}`);
    if (atomRec && atomRec.chunkIndex === chunk.index && Array.isArray(atomRec.reviews) && atomRec.applied) cached = atomRec;
    if (!cached) {
      try {
        const atomFile = path.join(paths.partsDir, `atomicity-${chunk.index}-${String(cHash).slice(0, 8)}-${ATOMICITY_AUDIT_VERSION}.json`);
        const data = JSON.parse(fs.readFileSync(atomFile, "utf8"));
        if (data && data.chunkIndex === chunk.index && data.atomKey === atomKey && Array.isArray(data.reviews) && data.applied) cached = data;
      } catch {
        /* 无审计缓存 */
      }
    }
    let reviews = cached ? cached.reviews : null;
    let applied = cached ? cached.applied : null;
    let ms = null;
    if (!reviews) {
      const atomStarted = Date.now();
      const res = await auditAtomicityForChunk({
        chunk,
        inventory,
        settings,
        model: ctx.model,
        callModel,
        tokens: chunkTokens,
        log,
        stop,
        signal,
        jsonMode: ctx.cfg.jsonMode === true,
      });
      reviews = res.reviews;
      applied = res.tallies;
      ms = Date.now() - atomStarted;
      atomCalls.n++;
      atomicityCacheStore.put({ chunkIndex: chunk.index, atomKey, contentHash: cHash, promptVersion: ATOMICITY_AUDIT_VERSION, savedAt: nowIso(), reviews, applied: res.tallies });
      log(`  块 ${chunk.index} 聚焦审计完成（keep ${res.tallies.keep} / split ${res.tallies.split} / rewrite ${res.tallies.rewrite} / merge ${res.tallies.merge ?? 0} / needs_review ${res.tallies.needs_review}）`);
    }
    const appliedResult = applyAtomicityDecisions(inventory, reviews, { log });
    const newInventory = appliedResult.inventory;
    // 结构预警信号附着到每个点（只标记，不驱动拆分）
    for (const p of newInventory.points) {
      const w = atomicityWarningsOf(p);
      if (w.length) p.atomicityWarnings = w;
    }
    return { inventory: newInventory, applied: { tallies: applied, ...appliedResult.applied }, ms };
  };

  // 重复处理保护：先整遍查缓存——全部块都已生成过（清单已是最新）时跳过 Stage 1，0 次提取调用
  const results = [];
  const pendingChunks = [];
  for (const chunk of todo) {
    const hit = tryCache(chunk);
    if (hit) results.push(hit);
    else pendingChunks.push(chunk);
  }

  // Stage 1B 审计 / Stage 2 个体评估：对已命中的缓存结果同样补齐（各自独立缓存层；失败不影响提取结果）
  const keepCalls = { n: 0 };
  const atomCalls = { n: 0 }; // 实际发生审计调用的块数（缓存命中不增加）
  if ((ctx.cfg.keepAssessment || ctx.cfg.atomicityAudit) && results.length) {
    await processInParallel(
      results,
      async (r) => {
        if (stop.stopped) return r;
        const tokens = newTokenStats();
        try {
          const atomRes = await attachAtomicity(r.chunk, r.inventory, r.contentHash, tokens);
          if (atomRes) {
            r.inventory = atomRes.inventory;
            r.atomTallies = atomRes.applied.tallies;
            r.atomApplied = atomRes.applied;
          }
        } catch (e) {
          r.atomicityError = e.message; // 审计失败：保留 Stage 1 原清单
          log(`  块 ${r.chunk.index} 聚焦审计失败（保留原清单）：${e.message}`);
        }
        try {
          const keepRes = await attachKeep(r.chunk, r.inventory, r.contentHash, tokens);
          if (keepRes) keepCalls.n++;
          r.tokens = tokens.calls ? tokens : r.tokens;
        } catch (e) {
          r.keepError = e.message;
          log(`  块 ${r.chunk.index} 个体评估失败（不影响知识清单）：${e.message}`);
        }
        return r;
      },
      ctx.cfg.concurrency
    );
  }

  if (todo.length > 0 && pendingChunks.length === 0) {
    log(
      `知识清单已是最新（全部 ${todo.length} 块命中 Stage 1 缓存）` +
        (ctx.cfg.keepAssessment || ctx.cfg.atomicityAudit
          ? `：${ctx.cfg.atomicityAudit ? "聚焦审计 " + (atomCalls.n ? `补审 ${atomCalls.n} 块` : "全部命中缓存") + " · " : ""}个体评估 ${keepCalls.n ? `补评 ${keepCalls.n} 块` : "全部命中缓存，0 次调用"}`
          : "：跳过提取，0 次模型调用")
    );
  }

  const moreResults = await processInParallel(
    pendingChunks,
    async (chunk) => {
      if (stop.stopped) return { chunk, error: new Error("已停止"), stopped: true };
      const hit = tryCache(chunk);
      const chunkTokens = newTokenStats(); // 逐块用量统计（Stage 1 + 1B 审计 + Stage 2 评估共用；供审计汇总）
      const chunkStarted = Date.now();
      if (hit) {
        let keepError = null;
        let atomicityError = null;
        let atomTallies = null;
        let atomApplied = null;
        try {
          const atomRes = await attachAtomicity(chunk, hit.inventory, hit.contentHash, chunkTokens);
          if (atomRes) {
            hit.inventory = atomRes.inventory;
            atomTallies = atomRes.applied.tallies;
            atomApplied = atomRes.applied;
          }
        } catch (e) {
          atomicityError = e.message; // 审计失败：保留 Stage 1 原清单
          log(`  块 ${chunk.index} 聚焦审计失败（保留原清单）：${e.message}`);
        }
        try {
          await attachKeep(chunk, hit.inventory, hit.contentHash, chunkTokens);
        } catch (e) {
          keepError = e.message; // 评估失败不放弃已缓存的 Stage 1 结果
          log(`  块 ${chunk.index} 个体评估失败（不影响知识清单）：${e.message}`);
        }
        return { ...hit, tokens: chunkTokens.calls ? chunkTokens : null, ms: null, keepError, atomicityError, atomTallies, atomApplied };
      }
      const body = String(chunk.content || "").trim();
      const cHash = contentHashOf(body);
      const cacheKey = cacheKeyFor({ contentHash: cHash, ...ctx.cacheKeyBase });
      let extracted;
      try {
        extracted = await extractKnowledgeForChunk({
          chunk,
          settings,
          model: ctx.model,
          callModel,
          tokens: chunkTokens,
          log,
          stop,
          signal,
          promptOverride: ctx.cfg.promptOverride || undefined,
        });
      } catch (e) {
        // 单块失败不中断整篇：标记失败（不写缓存，重跑时重试该块）；其余块照常落盘
        if (stop.stopped) return { chunk, error: e, stopped: true };
        return { chunk, error: e };
      }
      // Stage 1B 聚焦审计（atomicityAudit 开启时）：审计失败保留 Stage 1 原清单，仅记录错误。
      // 注意：Stage 1 缓存必须存【审计前】的原清单——审计缓存键含清单签名，
      // 只有两侧都用审计前清单，签名才一致，审计缓存才能跨运行复用。
      const rawInventory = extracted.inventory;
      let finalInventory = rawInventory;
      let atomicityError = null;
      let atomTallies = null;
      let atomApplied = null;
      try {
        const atomRes = await attachAtomicity(chunk, rawInventory, cHash, chunkTokens);
        if (atomRes) {
          finalInventory = atomRes.inventory;
          atomTallies = atomRes.applied.tallies;
          atomApplied = atomRes.applied;
        }
      } catch (e) {
        atomicityError = e.message;
        log(`  块 ${chunk.index} 聚焦审计失败（保留原清单）：${e.message}`);
      }
      // Stage 2 个体评估（keepAssessment 开启时）：评估失败不影响已完成的提取结果
      let keepError = null;
      try {
        await attachKeep(chunk, finalInventory, cHash, chunkTokens);
      } catch (e) {
        keepError = e.message;
        log(`  块 ${chunk.index} 个体评估失败（不影响知识清单）：${e.message}`);
      }
      const ms = Date.now() - chunkStarted;
      // 该块成功即刻落盘缓存（断点续跑：中断后重跑直接命中；缓存含审计前原清单）
      if (ctx.cfg.cache) {
        knowledgeCacheStore.put({
          chunkIndex: chunk.index,
          cacheKey,
          contentHash: cHash,
          promptVersion: KNOWLEDGE_PROMPT_VERSION,
          promptHash: ctx.promptHashStr,
          modelId: ctx.modelId,
          quota: extracted.quota,
          savedAt: nowIso(),
          inventory: rawInventory,
          prompt: extracted.prompt,
        });
      }
      return {
        chunk,
        contentHash: cHash,
        quota: extracted.quota,
        inventory: finalInventory,
        prompt: extracted.prompt,
        cached: false,
        tokens: chunkTokens,
        ms,
        keepError,
        atomicityError,
        atomTallies,
        atomApplied,
        underDelivered: !!extracted.underDelivered,
        salvaged: !!extracted.salvaged,
        uncoveredAfter: extracted.uncoveredAfter || [],
      };
    },
    ctx.cfg.concurrency,
    // 进度回调：done = 缓存命中数 + 本轮已完成提取数；total = 全部待提取块
    typeof onProgress === "function" ? (done, total) => onProgress(cacheHits.n + done, todo.length || total) : undefined
  );
  results.push(...moreResults);

  // 组装最终行（skipped + success + failed），失败的块标记后继续
  const atomStats = { audited: 0, splits: 0, newChildren: 0, rewrites: 0, merges: 0, needsReview: 0, notAudited: 0, failed: 0 }; // Stage 1B 汇总
  const rows = [...preRows.values()];
  // skipped 块（空正文/skipGen）同样进审计表，保证逐块记账口径完整
  for (const [idx, row] of preRows) {
    auditEntries.push({ chunkIndex: idx, charLen: row.charLen ?? 0, quota: null, status: "skipped", error: "", tokens: null, ms: null, cached: false, dropped: null, points: null, relations: null, keep: null, atom: "-", delivery: "-", at: nowIso() });
  }
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    const chunk = r.chunk;
    if (r.stopped) {
      throw new Error("已停止：知识提取已取消（已完成块的缓存已保留，重跑可续）");
    }
    if (r instanceof Error || r.error) {
      const err = r.error || r;
      log(`  块 ${chunk.index} 提取失败：${err.message}`);
      auditEntries.push({ chunkIndex: chunk.index, charLen: String(chunk.content || "").length, quota: null, status: "failed", error: err.message, tokens: null, ms: null, cached: false, dropped: null, points: null, relations: null, keep: r.keepError ? "failed" : null, atom: "-", delivery: "-", at: nowIso() });
      rows.push(buildKnowledgeRow({ chunk, stem, documentTitle, quota: null, status: "failed", error: err.message, contentHash: contentHashOf(String(chunk.content || "").trim()) }));
      continue;
    }
    const status = "success";
    const delivery = r.underDelivered
      ? `under ${r.inventory.points.length}/${underDeliveryThreshold(r.quota)}${r.salvaged ? "（截断救回）" : ""}`
      : r.uncoveredAfter && r.uncoveredAfter.length
        ? `ok·缺节 ${r.uncoveredAfter.slice(0, 2).join("；")}${r.uncoveredAfter.length > 2 ? "等" : ""}`
        : r.salvaged ? `ok（截断救回）` : "ok";
    const atom = r.atomicityError ? "失败" : r.atomTallies ? `${r.atomTallies.keep ?? 0}/${r.atomTallies.split ?? 0}/${r.atomTallies.rewrite ?? 0}/${r.atomTallies.merge ?? 0}/${r.atomTallies.needs_review ?? 0}` : ctx.cfg.atomicityAudit ? "-" : "off";
    if (r.atomApplied) {
      atomStats.audited++;
      atomStats.splits += r.atomApplied.splitParents || 0;
      atomStats.newChildren += r.atomApplied.newChildren || 0;
      atomStats.rewrites += r.atomApplied.rewritten || 0;
      atomStats.merges += r.atomApplied.mergedMembers || 0;
      atomStats.needsReview += r.atomApplied.needsReview || 0;
      atomStats.notAudited += r.atomApplied.notAudited || 0;
    }
    if (r.atomicityError) atomStats.failed++;
    const keepTally = { eligible: 0, conditional: 0, exclude: 0 };
    let keepAssessed = 0;
    for (const p of r.inventory.points) {
      if (p.individualAssessment) {
        keepAssessed++;
        keepTally[p.individualAssessment.disposition] = (keepTally[p.individualAssessment.disposition] || 0) + 1;
      }
    }
    auditEntries.push({
      chunkIndex: chunk.index,
      charLen: String(chunk.content || "").length,
      quota: r.quota,
      status,
      points: r.inventory.points.length,
      relations: r.inventory.relations.length,
      dropped: r.inventory.dropped.length,
      keep: ctx.cfg.keepAssessment ? `${keepTally.eligible}/${keepTally.conditional}/${keepTally.exclude}${keepAssessed < r.inventory.points.length ? `（${r.keepError ? "评估失败" : "未评满"}）` : ""}` : "off",
      atom,
      tokens: r.tokens,
      ms: r.ms,
      cached: r.cached,
      delivery,
      error: [r.atomicityError ? `聚焦审计失败：${r.atomicityError}` : "", r.keepError ? `个体评估失败：${r.keepError}` : ""].filter(Boolean).join("；"),
      at: nowIso(),
    });
    rows.push(buildKnowledgeRow({ chunk, stem, documentTitle, quota: r.quota, result: { inventory: r.inventory }, status, cached: r.cached, contentHash: r.contentHash }));
  }
  auditEntries.sort((a, b) => a.chunkIndex - b.chunkIndex);
  rows.sort((a, b) => a.chunkIndex - b.chunkIndex);

  if (stop.stopped) {
    throw new Error("已停止：知识提取已取消（已完成块的缓存已保留，重跑可续）");
  }

  // 合并既有最终清单：部分块重跑时保留其余块的既有结果（本次结果按 chunkIndex 覆盖）
  let merged = rows;
  const existingRows = loadKnowledgeFile(paths.final);
  if (existingRows && existingRows.length) {
    const map = new Map(existingRows.map((x) => [x.chunkIndex, x]));
    for (const row of rows) map.set(row.chunkIndex, row);
    merged = [...map.values()].sort((a, b) => a.chunkIndex - b.chunkIndex);
  }

  // ---- 过程量：manifest / stats / audit / relations ----
  const durationSec = Math.round((Date.now() - started) / 1000);
  // cacheHits 按本轮最终行的 cached 标记统计，与 knowledge.jsonl / 审计表口径必然一致
  //（旧计数器只反映 tryCache 瞬间，遇 force/关缓存等路径会与落盘行脱节）
  const thisRunCacheHits = rows.filter((r) => r.cached === true).length;
  const stats = buildStats({ rows: merged, auditEntries, quotaN: ctx.cfg.knowledgePointLength, cacheHits: thisRunCacheHits, durationSec });
  stats.atomicity = ctx.cfg.atomicityAudit ? { ...atomStats } : { off: true }; // Stage 1B 汇总
  // 数学覆盖审计：块内公式 vs math_targets / 知识点证据（识别遗漏，不自动补充）
  {
    const byIndex = new Map((chunks || []).map((c) => [c.index, c]));
    const perChunk = [];
    let detected = 0, coveredN = 0;
    for (const row of merged) {
      const c = byIndex.get(row.chunkIndex);
      if (!c) continue;
      const mc = mathCoverageOfChunk(c, row);
      detected += mc.formulasDetected; coveredN += mc.covered;
      if (mc.formulasDetected) perChunk.push({ chunkIndex: row.chunkIndex, ...mc });
    }
    stats.mathCoverage = { formulasDetected: detected, covered: coveredN, uncovered: detected - coveredN, perChunk: perChunk.filter((x) => x.uncovered > 0) };
  }
  // Stage 1B 汇总口径：audited/splits/newChildren/rewrites/merges/needsReview/notAudited/failed
  const relationsRows = merged.flatMap((r) =>
    (r.relations || []).map((rel) => ({
      documentId: r.documentId,
      textbook: r.textbook,
      chunkIndex: r.chunkIndex,
      chunkId: r.chunkId,
      scope: "within_chunk",
      ...rel,
    }))
  );
  const manifest = {
    tool: "md-chunks-factual",
    kind: "knowledge-extraction",
    schemaVersion: KNOWLEDGE_SCHEMA_VERSION,
    partsCacheVersion: PARTS_CACHE_VERSION,
    documentId: stem,
    textbook: documentTitle || stem,
    createdAt: nowIso(),
    durationSec,
    chunkCount: merged.length,
    inputChunks: stem + "-chunks.jsonl",
    model: { key: ctx.cfg.modelKey, modelId: ctx.modelId },
    prompt: { version: KNOWLEDGE_PROMPT_VERSION, hash: ctx.promptHashStr, overridden: !!ctx.cfg.promptOverride },
    settingsVersion: PARTS_CACHE_VERSION,
    extraction: {
      success: stats.success,
      failed: stats.failed,
      skipped: stats.skipped,
      knowledgePoints: stats.knowledgePoints,
      relations: stats.relations,
      cacheHits: stats.cacheHits,
      underDelivered: stats.underDelivered,
      atomicity: stats.atomicity,
      keepAssessed: stats.keepAssessed,
      byKeepDisposition: stats.byKeepDisposition,
    },
    quota: stats.quota,
    outputs: {
      final: path.basename(paths.final),
      pointsMd: path.basename(pointsMdPath),
      partsDir: path.basename(paths.partsDir),
      relations: "relations.jsonl",
      stats: "knowledge-stats.json",
      audit: "knowledge-audit.md",
    },
  };

  fs.writeFileSync(paths.final, merged.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  fs.writeFileSync(pointsMdPath, buildKnowledgePointsMarkdown({ stem, documentTitle, rows: merged }), "utf8");
  fs.writeFileSync(path.join(paths.partsDir, "relations.jsonl"), relationsRows.map((r) => JSON.stringify(r)).join("\n") + (relationsRows.length ? "\n" : ""), "utf8");
  fs.writeFileSync(path.join(paths.partsDir, "knowledge-stats.json"), JSON.stringify(stats, null, 2), "utf8");
  fs.writeFileSync(path.join(paths.partsDir, "knowledge-manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  fs.writeFileSync(
    path.join(paths.partsDir, "knowledge-audit.md"),
    buildAuditMarkdown({
      stem,
      modelId: ctx.modelId,
      promptVersion: KNOWLEDGE_PROMPT_VERSION,
      promptHashStr: ctx.promptHashStr,
      quotaN: ctx.cfg.knowledgePointLength,
      settings: ctx.cfg,
      auditEntries,
      stats,
      startedAt,
    }),
    "utf8"
  );

  log(
    `知识提取完成：成功 ${stats.success}/${stats.totalChunks}（失败 ${stats.failed}，跳过 ${stats.skipped}），` +
      `共 ${stats.knowledgePoints} 个知识点、${stats.relations} 条关系（缓存命中 ${stats.cacheHits}）`
  );
  log(`已写出：${path.basename(paths.final)} → ${saveDir}（过程量 → ${path.basename(paths.partsDir)}/）`);
  return { rows, paths, stats, auditEntries, manifest };
}

/**
 * 从既有 <stem>-chunks.jsonl 读取最终 chunk 行并执行知识提取（不重跑切分）。
 * @returns {Promise<{rows, paths, stats, auditEntries, manifest, stem}>}
 */
async function runKnowledgeForDocument({ chunksPath, saveDir, settings, stem: stemOverride, documentTitle: titleOverride, log = () => {}, stop = { stopped: false }, signal, callModel, preflight, force = false, onProgress = null }) {
  if (!fs.existsSync(chunksPath)) throw new Error(`分块文件不存在: ${chunksPath}`);
  const rows = loadChunksFile(chunksPath);
  if (!rows || !rows.length) throw new Error(`无法读取分块文件：${chunksPath}`);
  const stem = stemOverride || path.basename(chunksPath).replace(/-chunks\.jsonl$/i, "").replace(/\.jsonl$/i, "");
  const documentTitle = titleOverride || rows[0]?.documentTitle || stem;
  const effSaveDir = saveDir || resolveKnowledgeSaveDir(path.dirname(chunksPath), stem);
  const out = await runKnowledgeForChunks({ chunks: rows, stem, saveDir: effSaveDir, settings, documentTitle, log, stop, signal, callModel, preflight, force, onProgress, partsDir: path.dirname(chunksPath) });
  // 总览 MD（统一目录约定新增产物）：单独知识点刚更新 → 重渲 <stem>-overview.md（整体知识点文件缺失时自动降级）
  try {
    overviewMd.writeOverviewMd({ chunksPath, stem, documentTitle, saveDir: effSaveDir, log });
  } catch (e) {
    log(`总览 MD 生成失败（不影响提取结果）：${e.message}`);
  }
  return { ...out, stem };
}

/** 读取最终知识清单（浏览用）：文件缺失/损坏返回 null */
function loadKnowledgeFile(file) {
  try {
    const rows = fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    if (Array.isArray(rows) && rows.length && rows.every((r) => r && Array.isArray(r.knowledge))) return rows;
  } catch {
    /* 不存在或损坏 */
  }
  return null;
}

// ---------------------------------------------------------------------------
// Chunk 整体知识点提取（每块一个整体陈述；服务下游跨块配对预判）
// 布局与知识清单一致：<saveDir>/<stem>-chunk-knowledge.jsonl（最终）+
// <saveDir>/<stem>-chunk-knowledge/（过程量：逐块缓存 / manifest / stats / audit）
// ---------------------------------------------------------------------------

/** 保存目录 → { final, partsDir }（与 knowledgePaths 同约定：过程量并入 chunksDir） */
function chunkKnowledgePaths(saveDir, stem, chunksDir) {
  return {
    final: path.join(saveDir, `${stem}-chunk-knowledge.jsonl`),
    partsDir: chunksDir || path.join(saveDir, `${stem}-chunk-knowledge`),
  };
}

/** 读取最终块整体知识点清单（浏览/合并用）：缺失或结构不符返回 null */
function loadChunkKnowledgeFile(file) {
  try {
    const rows = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    if (Array.isArray(rows) && rows.length && rows.every((r) => r && typeof r.holisticKnowledgePoint === "string")) return rows;
  } catch {
    /* 不存在或损坏 */
  }
  return null;
}

/** 块整体知识点行（下游契约）：一块一行，含教材/编号/章节/整体陈述/关键概念 */
function buildChunkKnowledgeRow({ chunk, stem, documentTitle, status, result, error, cached, contentHash }) {
  const sections = sectionsOf(chunk);
  const row = {
    schemaVersion: 1,
    documentId: stem,
    textbook: documentTitle || chunk.documentTitle || stem,
    chunkIndex: chunk.index,
    chunkId: `chunk-${String(chunk.index).padStart(3, "0")}`,
    sections,
    charLen: String(chunk.content || "").length,
    contentHash,
    extractionStatus: status,
    cached: !!cached,
  };
  if (status === "success") {
    row.holisticKnowledgePoint = result.holisticKnowledgePoint;
    row.keyConcepts = result.keyConcepts;
    row.chunkKind = result.chunkKind;
  } else {
    row.holisticKnowledgePoint = "";
    row.keyConcepts = [];
    row.chunkKind = null;
    if (status === "failed" && error) row.extractionError = String(error).slice(0, 400);
  }
  return row;
}

/**
 * 对一组最终 chunk 行执行块整体知识点提取并落盘（缓存断点续跑；失败行重跑覆盖）。
 * 模型/并发/缓存等配置复用 taskConfig.knowledgeExtraction（同一模型槽位）。
 */
async function runChunkKnowledgeForChunks({ chunks, stem, saveDir, settings, documentTitle, log = () => {}, stop = { stopped: false }, signal, callModel, preflight = preflightModel, force = false, onProgress = null, pruneStale = false, partsDir: partsDirOverride = null }) {
  const startedAt = nowIso();
  const started = Date.now();
  const ctx = resolveExtractionContext(settings); // 模型槽位/并发/缓存/jsonMode 复用知识提取配置
  const ckPromptHash = promptHash(require("./chunk-knowledge").CHUNK_KNOWLEDGE_PROMPT_EN);
  const paths = chunkKnowledgePaths(saveDir, stem, partsDirOverride);
  fs.mkdirSync(paths.partsDir, { recursive: true });
  const chunkKnowledgeCacheStore = createMergedCache(paths.partsDir, MERGED_CACHE_NAMES.chunkKnowledge, (r) => `${r.cacheKey}:${r.chunkIndex}`); // 合并缓存（统一目录约定）

  const probe = await preflight(ctx.model, { signal });
  if (!probe.ok) throw new Error(`模型服务预检失败（${probe.detail}）。请检查模型配置后重试`);
  log(`模型服务预检通过（${probe.detail}）`);
  log(`块整体知识点：${(chunks || []).filter((c) => String(c.content || "").trim() && !c.skipGen).length} 块待提取（模型 ${ctx.modelId}；提示词 ${CHUNK_KNOWLEDGE_PROMPT_VERSION} #${ckPromptHash}）`);

  const cacheHits = { n: 0 };
  const chunkCacheKey = (cHash) => md5([PARTS_CACHE_VERSION, "chunk-knowledge", cHash, ckPromptHash, ctx.modelId, ctx.model.temperature].join("|"));
  const tryCache = (chunk) => {
    if (stop.stopped || force || !ctx.cfg.cache) return null;
    const body = String(chunk.content || "").trim();
    const cHash = contentHashOf(body);
    const cacheKey = chunkCacheKey(cHash);
    // 合并缓存优先；未命中回退旧版单文件（只读兼容）
    let data = chunkKnowledgeCacheStore.get(`${cacheKey}:${chunk.index}`);
    if (data && data.chunkIndex !== chunk.index) data = null;
    if (!data) {
      const file = path.join(paths.partsDir, `chunk-knowledge-${chunk.index}-${String(cHash).slice(0, 8)}.json`);
      try {
        data = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {
        data = null;
      }
    }
    if (!data || data.chunkIndex !== chunk.index || data.cacheKey !== cacheKey || typeof data.holisticKnowledgePoint !== "string" || !data.holisticKnowledgePoint) return null;
    cacheHits.n++;
    log(`  块 ${chunk.index} 命中整体知识点缓存，跳过提取`);
    return { chunk, contentHash: cHash, result: { holisticKnowledgePoint: data.holisticKnowledgePoint, keyConcepts: data.keyConcepts || [], chunkKind: data.chunkKind || "exposition" }, cached: true, tokens: null, ms: null };
  };

  const todo = [];
  const preRows = new Map();
  for (const chunk of chunks || []) {
    const body = String(chunk.content || "").trim();
    if (!body || chunk.skipGen) {
      preRows.set(chunk.index, buildChunkKnowledgeRow({ chunk, stem, documentTitle, status: "skipped", contentHash: contentHashOf(body) }));
      continue;
    }
    todo.push(chunk);
  }

  const results = [];
  const pendingChunks = [];
  for (const chunk of todo) {
    const hit = tryCache(chunk);
    if (hit) results.push(hit);
    else pendingChunks.push(chunk);
  }
  if (todo.length > 0 && pendingChunks.length === 0) log(`全部 ${todo.length} 块命中缓存，0 次提取调用`);

  const moreResults = await processInParallel(
    pendingChunks,
    async (chunk) => {
      if (stop.stopped) return { chunk, stopped: true };
      const chunkTokens = newTokenStats();
      const chunkStarted = Date.now();
      const body = String(chunk.content || "").trim();
      const cHash = contentHashOf(body);
      const cacheKey = chunkCacheKey(cHash);
      try {
        const { result } = await extractChunkKnowledgeForChunk({ chunk, settings, model: ctx.model, callModel, tokens: chunkTokens, log, stop, signal });
        if (ctx.cfg.cache) {
          chunkKnowledgeCacheStore.put({ chunkIndex: chunk.index, cacheKey, contentHash: cHash, promptVersion: CHUNK_KNOWLEDGE_PROMPT_VERSION, savedAt: nowIso(), holisticKnowledgePoint: result.holisticKnowledgePoint, keyConcepts: result.keyConcepts, chunkKind: result.chunkKind });
        }
        return { chunk, contentHash: cHash, result, cached: false, tokens: chunkTokens, ms: Date.now() - chunkStarted };
      } catch (e) {
        if (stop.stopped) return { chunk, stopped: true };
        log(`  块 ${chunk.index} 整体知识点提取失败：${e.message}`);
        return { chunk, contentHash: cHash, error: e, tokens: chunkTokens, ms: Date.now() - chunkStarted };
      }
    },
    ctx.cfg.concurrency,
    typeof onProgress === "function" ? (done, total) => onProgress(cacheHits.n + done, todo.length || total) : undefined
  );
  results.push(...moreResults);

  const rows = [...preRows.values()];
  const auditEntries = [];
  const statsList = [];
  const counts = { success: 0, failed: 0, skipped: preRows.size };
  for (const r of results) {
    if (r.stopped) throw new Error("已停止：整体知识点提取已取消（已完成块的缓存已保留，重跑可续）");
    if (r.error) {
      counts.failed++;
      auditEntries.push({ chunkIndex: r.chunk.index, charLen: r.chunk.charLen ?? 0, status: "failed", error: r.error.message, cached: false, at: nowIso() });
      rows.push(buildChunkKnowledgeRow({ chunk: r.chunk, stem, documentTitle, status: "failed", error: r.error.message, contentHash: r.contentHash }));
      if (r.tokens && r.tokens.calls) statsList.push(r.tokens);
      continue;
    }
    counts.success++;
    auditEntries.push({ chunkIndex: r.chunk.index, charLen: r.chunk.charLen ?? 0, status: "success", kind: r.result.chunkKind, concepts: r.result.keyConcepts.length, cached: !!r.cached, statement: r.result.holisticKnowledgePoint, ms: r.ms, at: nowIso() });
    rows.push(buildChunkKnowledgeRow({ chunk: r.chunk, stem, documentTitle, status: "success", result: r.result, cached: r.cached, contentHash: r.contentHash }));
    if (r.tokens && r.tokens.calls) statsList.push(r.tokens);
  }
  auditEntries.sort((a, b) => a.chunkIndex - b.chunkIndex);
  rows.sort((a, b) => a.chunkIndex - b.chunkIndex);

  // 合并既有最终清单：部分块重跑时保留其余块的既有结果（本次结果按 chunkIndex 覆盖）
  let merged = rows;
  const existingRows = loadChunkKnowledgeFile(paths.final);
  if (existingRows && existingRows.length) {
    const map = new Map(existingRows.map((x) => [x.chunkIndex, x]));
    for (const row of rows) map.set(row.chunkIndex, row);
    merged = [...map.values()].sort((a, b) => a.chunkIndex - b.chunkIndex);
  }
  if (pruneStale) {
    // 整篇运行（重划分后块集变化）：清除当前块集之外的残留行（旧划分的越界行）
    const liveIdx = new Set((chunks || []).map((c) => c.index));
    const before = merged.length;
    merged = merged.filter((r) => liveIdx.has(r.chunkIndex));
    if (merged.length !== before) log(`已清除旧划分残留行 ${before - merged.length} 条（块集变化）`);
  }
  fs.writeFileSync(paths.final, merged.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

  // 过程量：manifest / stats / audit
  const durationSec = Math.round((Date.now() - started) / 1000);
  const tokens = mergeTokenStats(statsList);
  const stats = { success: counts.success, failed: counts.failed, skipped: counts.skipped, cacheHits: cacheHits.n, totalChunks: (chunks || []).length, tokens };
  fs.writeFileSync(path.join(paths.partsDir, "chunk-knowledge-stats.json"), JSON.stringify({ ...stats, byChunkKind: auditEntries.reduce((m, a) => { if (a.kind) m[a.kind] = (m[a.kind] || 0) + 1; return m; }, {}) }, null, 2), "utf8");
  fs.writeFileSync(path.join(paths.partsDir, "chunk-knowledge-manifest.json"), JSON.stringify({
    tool: "md-chunks-factual",
    kind: "chunk-knowledge-extraction",
    schemaVersion: 1,
    documentId: stem,
    textbook: documentTitle || stem,
    createdAt: startedAt,
    durationSec,
    chunkCount: (chunks || []).length,
    inputChunks: path.basename(paths.final).replace("-chunk-knowledge.jsonl", "") + "-chunks.jsonl",
    model: { key: ctx.cfg.modelKey, modelId: ctx.modelId },
    prompt: { version: CHUNK_KNOWLEDGE_PROMPT_VERSION, hash: ckPromptHash },
    extraction: counts,
    outputs: { final: path.basename(paths.final), partsDir: path.basename(paths.partsDir), stats: "chunk-knowledge-stats.json", audit: "chunk-knowledge-audit.md" },
  }, null, 2), "utf8");
  const auditLines = [
    `# Chunk 整体知识点提取（${stem}）`, "",
    `- 模型：${ctx.modelId} · 提示词 ${CHUNK_KNOWLEDGE_PROMPT_VERSION} #${ckPromptHash} · 并发 ${ctx.cfg.concurrency} · 缓存 ${ctx.cfg.cache ? "on" : "off"}`,
    `- 结果：成功 ${counts.success} / 失败 ${counts.failed} / 跳过 ${counts.skipped} · 缓存命中 ${cacheHits.n} · 耗时 ${durationSec}s`, "",
    "| chunk | chars | kind | 概念 | cached | 整体知识点 |", "|---|---|---|---|---|---|",
  ];
  for (const a of auditEntries) {
    const stmt = a.status === "success" ? String(a.statement).replace(/\|/g, "/") : `✗ ${a.error || ""}`;
    auditLines.push(`| ${a.chunkIndex} | ${a.charLen} | ${a.kind || "-"} | ${a.concepts ?? "-"} | ${a.cached ? "✔" : ""} | ${stmt} |`);
  }
  fs.writeFileSync(path.join(paths.partsDir, "chunk-knowledge-audit.md"), auditLines.join("\n") + "\n", "utf8");

  log(`整体知识点完成：成功 ${counts.success}/${(chunks || []).length}（失败 ${counts.failed}）· 缓存命中 ${cacheHits.n} · 耗时 ${durationSec}s`);
  log(`已写出：${path.basename(paths.final)} → ${saveDir}（过程量 → ${path.basename(paths.partsDir)}/）`);
  return { rows: merged, paths, stats, auditEntries, manifest: JSON.parse(fs.readFileSync(path.join(paths.partsDir, "chunk-knowledge-manifest.json"), "utf8")) };
}

/** 文档级入口：读分块产物 → 逐块整体知识点（保存目录默认与知识清单同约定） */
async function runChunkKnowledgeForDocument({ chunksPath, saveDir, settings, stem: stemOverride, documentTitle: titleOverride, log = () => {}, stop = { stopped: false }, signal, callModel, preflight, force = false, onProgress = null }) {
  if (!fs.existsSync(chunksPath)) throw new Error(`分块文件不存在: ${chunksPath}`);
  const rows = loadChunksFile(chunksPath);
  if (!rows || !rows.length) throw new Error(`无法读取分块文件：${chunksPath}`);
  const stem = stemOverride || path.basename(chunksPath).replace(/-chunks\.jsonl$/i, "").replace(/\.jsonl$/i, "");
  const documentTitle = titleOverride || rows[0]?.documentTitle || stem;
  const effSaveDir = saveDir || resolveKnowledgeSaveDir(path.dirname(chunksPath), stem);
  const out = await runChunkKnowledgeForChunks({ chunks: rows, stem, saveDir: effSaveDir, settings, documentTitle, log, stop, signal, callModel, preflight, force, onProgress, pruneStale: true, partsDir: path.dirname(chunksPath) });
  // 总览 MD：整体知识点刚更新 → 重渲 <stem>-overview.md（单独知识点文件缺失时自动降级为仅配色内容）
  try {
    overviewMd.writeOverviewMd({ chunksPath, stem, documentTitle, saveDir: effSaveDir, log });
  } catch (e) {
    log(`总览 MD 生成失败（不影响提取结果）：${e.message}`);
  }
  return { ...out, stem };
}

module.exports = {
  PARTS_CACHE_VERSION,
  KNOWLEDGE_SCHEMA_VERSION,
  resolveKnowledgeSaveDir,
  knowledgePaths,
  contentHashOf,
  knowledgeCacheFileName,
  cacheKeyFor,
  loadKnowledgeCache,
  MERGED_CACHE_NAMES,
  readJsonlRecords,
  createMergedCache,
  buildKnowledgeRow,
  sectionsOf,
  resolveExtractionContext,
  runKnowledgeForChunks,
  runKnowledgeForDocument,
  loadKnowledgeFile,
  chunkKnowledgePaths,
  loadChunkKnowledgeFile,
  runChunkKnowledgeForChunks,
  runChunkKnowledgeForDocument,
  buildStats,
  buildKnowledgePointsMarkdown,
  mathCoverageOfChunk,
};
