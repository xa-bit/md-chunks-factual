"use strict";

/**
 * 可选的 LLM 语义增强（Stage 4）：只处理"规则无法判定"的歧义，不重写正文。
 *
 * 目前实现：块内符号多义消歧（status=ambiguous 的 symbolRef）。
 * 约束：
 * - 默认关闭（settings.taskConfig.semanticEnrichment.enabled=false），关闭时零模型调用；
 * - 只返回结构化决策（resolved / unresolved + 选中定义 + 证据 + 置信度），允许弃权；
 * - 请求超时、有限重试、并发上限、调用次数上限；
 * - 按 prompt 版本 + 模型 + 输入哈希缓存（server/.enrich-cache.json，gitignored）；
 * - 记录 usage / 错误日志（不含 API Key）；模型不可用时确定性回退（保持 ambiguous）。
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { chatCompletion } = require("./llm");
const { processInParallel } = require("./util");

const PROMPT_VERSION = "symbol-disambig-v1";
const CACHE_PATH = path.join(__dirname, ".enrich-cache.json");
const SYSTEM_PROMPT =
  "You are a scientific notation assistant. Decide which definition of a symbol is intended by local context. " +
  "Return ONLY minified JSON. Never invent or rewrite scientific content. Abstain when the context does not decide.";

function sha256(s) {
  return crypto.createHash("sha256").update(String(s)).digest("hex");
}

function loadCache(cachePath = CACHE_PATH) {
  try {
    return JSON.parse(fs.readFileSync(cachePath, "utf8"));
  } catch {
    return {};
  }
}

function saveCache(cache, cachePath = CACHE_PATH) {
  try {
    fs.writeFileSync(cachePath, JSON.stringify(cache), "utf8");
  } catch {
    /* 缓存写不进去不影响主流程 */
  }
}

function buildPrompt({ symbol, candidates, context }) {
  return [
    `Symbol: ${symbol}`,
    "Candidate definitions (indexed):",
    ...candidates.map((c, i) => `[${i}] ${c.meaning}${c.source ? ` (source: ${c.source})` : ""}`),
    "",
    "Local context (verbatim, do not modify):",
    "<<<",
    String(context || "").slice(0, 1200),
    ">>>",
    "",
    'Return JSON: {"decision":"resolved","selected_index":<n>,"evidence":"<short quote from context>","confidence":0..1} ',
    'or {"decision":"unresolved","reason":"<why the context cannot decide>"}.',
  ].join("\n");
}

function parseDecision(text) {
  const t = String(text || "");
  const m = /\{[\s\S]*\}/.exec(t);
  if (!m) return null;
  try {
    const d = JSON.parse(m[0]);
    if (d.decision === "resolved" && Number.isInteger(d.selected_index)) return d;
    if (d.decision === "unresolved") return d;
    return null;
  } catch {
    return null;
  }
}

/**
 * 对多义符号做 LLM 消歧。
 * @param {Array} chunks 块（含 symbolRefs）
 * @param {Object} p {settings, log, callModel?}
 * @returns {{enabled:boolean, calls:number, cacheHits:number, errors:number, logs:Array, usage:Object}}
 */
async function enrichSymbolRefs(chunks, { settings, log = () => {}, callModel = chatCompletion, cachePath = CACHE_PATH } = {}) {
  const cfg = (settings.taskConfig && settings.taskConfig.semanticEnrichment) || {};
  const stats = { enabled: !!cfg.enabled, calls: 0, cacheHits: 0, errors: 0, logs: [], usage: null };
  if (!cfg.enabled) return stats;

  const modelKey = cfg.modelKey || "primary";
  const modelCfg = (settings.models && settings.models[modelKey]) || null;
  if (!modelCfg || !modelCfg.endpoint) {
    stats.logs.push({ level: "error", msg: `语义增强已启用，但模型 ${modelKey} 未配置接口地址 → 回退到确定性结果` });
    return stats;
  }
  const cache = loadCache(cachePath);
  const timeoutMs = Math.max(5000, Number(cfg.timeoutMs) || 60000);
  const retries = Math.max(0, Math.min(3, Number(cfg.retries) ?? 1));
  const concurrency = Math.max(1, Math.min(8, Number(cfg.concurrency) || 2));
  const maxCalls = Math.max(1, Math.min(200, Number(cfg.maxCalls) || 30));

  // 收集需要消歧的条目
  const items = [];
  for (const chunk of chunks) {
    for (const ref of chunk.symbolRefs || []) {
      if (ref.status !== "ambiguous") continue;
      const candidates = ref.candidates || [];
      if (candidates.length < 2) continue;
      const key = sha256([PROMPT_VERSION, modelCfg.modelId || modelCfg.modelName || "", ref.key, JSON.stringify(candidates.map((c) => c.meaning))].join("|"));
      items.push({ chunk, ref, candidates, key });
    }
  }
  if (!items.length) return stats;

  const limit = Math.min(items.length, maxCalls);
  if (items.length > limit) stats.logs.push({ level: "warn", msg: `多义符号 ${items.length} 个，超过上限 ${maxCalls}，只增强前 ${limit} 个` });

  await processInParallel(
    items.slice(0, limit),
    async (item) => {
      const { ref, candidates, key } = item;
      if (cache[key]) {
        stats.cacheHits++;
        if (cache[key].decision === "resolved" && candidates[cache[key].selected_index]) {
          applyDecision(ref, candidates[cache[key].selected_index], cache[key], "cache");
        }
        return;
      }
      const started = Date.now();
      let decision = null;
      let error = null;
      try {
        const prompt = buildPrompt({ symbol: ref.symbol, candidates, context: `${ref.evidence || ""}\n${String(item.chunk.content || "").slice(0, 900)}` });
        const out = await callModel(modelCfg, prompt, { system: SYSTEM_PROMPT, timeoutMs, retries, stage: "symbol-disambiguation" });
        stats.calls++;
        decision = parseDecision(out);
        if (!decision) error = "unparsable decision JSON";
      } catch (e) {
        stats.calls++;
        error = e.message;
      }
      const level = error ? "error" : "info";
      if (error) stats.errors++;
      stats.logs.push({
        level,
        task: "symbol-disambiguation",
        symbol: ref.symbol,
        model: modelCfg.modelId || modelCfg.modelName || modelKey,
        promptVersion: PROMPT_VERSION,
        ms: Date.now() - started,
        decision: decision ? decision.decision : "fallback",
        error: error || undefined,
      });
      if (decision) {
        cache[key] = decision;
        if (decision.decision === "resolved") applyDecision(ref, candidates[decision.selected_index], decision, "llm");
        else ref.enrichment = { decision: "unresolved", reason: decision.reason || "", promptVersion: PROMPT_VERSION };
      } else {
        ref.enrichment = { decision: "fallback", reason: error || "model unavailable", promptVersion: PROMPT_VERSION };
      }
    },
    concurrency
  );
  saveCache(cache, cachePath);
  if (stats.calls) log(`语义增强：调用模型 ${stats.calls} 次（缓存 ${stats.cacheHits}，失败 ${stats.errors}）`);
  return stats;
}

function applyDecision(ref, chosen, decision, via) {
  if (!chosen) return;
  ref.status = "resolved";
  ref.definitions = [{ meaning: chosen.meaning, source: chosen.source, status: "llm-resolved" }];
  ref.definition = chosen.meaning;
  ref.candidates = undefined;
  ref.evidenceLlm = String(decision.evidence || "").slice(0, 300);
  ref.confidence = Number(decision.confidence);
  ref.resolvedBy = via;
  ref.promptVersion = PROMPT_VERSION;
}

module.exports = { enrichSymbolRefs, PROMPT_VERSION, buildPrompt, parseDecision };
