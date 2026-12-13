"use strict";

// 配置管理：server/state.json 持久化，白名单深合并 + 类型收敛（移植自 md-q）。
// md-chunks 只保留切分侧设置；GA 定义/分配与问题侧设置在 chunks-q 项目中
//（chunks-q 读取本项目的 -chunks.jsonl 后按 role + content 即时分配 GA）。

const fs = require("fs");
const path = require("path");

const STATE_PATH = path.join(__dirname, "state.json");

/**
 * 模型供应商注册表（与家族项目一致）。md-chunks-factual 全流程零 LLM，此表仅为界面兼容保留。
 */
const MODEL_PROVIDERS = [
  { id: "custom", label: "自定义 / 本地（OpenAI 兼容）", endpoint: "" },
  { id: "local", label: "本地 llama-server", endpoint: "http://127.0.0.1:8080" },
  { id: "deepseek", label: "DeepSeek", endpoint: "https://api.deepseek.com/v1" },
  { id: "openai", label: "OpenAI", endpoint: "https://api.openai.com/v1" },
  { id: "siliconflow", label: "SiliconFlow 硅基流动", endpoint: "https://api.siliconflow.cn/v1" },
  { id: "zhipu", label: "智谱 GLM", endpoint: "https://open.bigmodel.cn/api/paas/v4" },
  { id: "moonshot", label: "Moonshot Kimi", endpoint: "https://api.moonshot.cn/v1" },
  { id: "openrouter", label: "OpenRouter", endpoint: "https://openrouter.ai/api/v1" },
  { id: "modelscope", label: "ModelScope", endpoint: "https://api-inference.modelscope.cn/v1" },
];

const DEFAULT_SETTINGS = {
  root: "", // 文件夹模式：文献库根目录（期刊/卷/文献）
  outputDir: "", // 文件模式：输出目录
  filesInput: "", // 文件模式：md 路径（每行一个）
  intervalSec: 3, // 逐文件间隔
  force: false, // 覆盖已存在的 -chunks.jsonl
  chunkLimit: 0, // 仅切分前 N 块（0=全部；测试用）
  taskConfig: {
    textSplitMinLength: 1500,
    textSplitMaxLength: 2500,
    // 上下文预算（用于"按上下文自动计算切分长度"；见 recommendedSplitLengths）
    contextTokens: 65536, // llama-server 启动 -c 值
    promptReserveTokens: 1200, // 提示词模板 + 对话格式开销（chunks-q 生成模板实测 ~800 tok）
    outputReserveTokens: 4096, // 预留生成（问题 JSON）输出 = 模型"思考总结"空间
    charsPerToken: 3.5, // 英文文献约 3.5-4 字符/token；中文约 1.6
    // 中英字符比例（CJK:Latin）：中文信息密度高，同样 token 预算下中文教材块的字符数应按此比例缩小。
    // 2 = 中文块最大字符数取英文值的 1/2（中文 ≈1.75 字/token vs 英文 3.5 字符/token 的经验换算）。
    cjkToLatinCharRatio: 2,
    questionGenLength: 2000, // 每 N 字符生成 1 个问题（与 chunks-q 的 questionGenerationLength 对齐）
    // 推导上下文（引用回溯前提包；appendToChunk 归 chunks-q 的问题侧设置）
    derivationContext: {
      enabled: true, // 引用回溯：Eq/Section/Fig/Table/Appendix 引用 → 拉回被依赖的前文片段
      maxPremiseChars: 2000, // 每块前提包字符上限
    },
    // 每块最多附带的符号定义条数（只附块内真正用到的符号，不塞整张符号表）
    symbolRefsMaxPerChunk: 12,
    // 可选 LLM 语义增强（默认关闭：关闭时零模型调用；仅对多义符号消歧，不重写正文）
    semanticEnrichment: {
      enabled: false,
      modelKey: "primary",
      timeoutMs: 60000,
      retries: 1,
      concurrency: 2,
      maxCalls: 30,
      cache: true,
    },
    // 可选科学知识提取（自 chunks-q-factual 迁移的 Stage 1；默认关闭，关闭时零模型调用）。
    // 与切分设置完全隔离：启用与否不影响任何切分参数；模型连接复用 models[modelKey]。
    knowledgeExtraction: {
      enabled: false,
      modelKey: "primary",
      knowledgePointLength: 2000, // 每 N 字符提取约 1 个知识点（软引导配额，{{number}} 注入提示词）
      timeoutMs: 600000, // 单次调用超时（大块知识提取较慢，沿用源项目 10 分钟）
      retries: 1, // 配置级重试（阶段内另有固定 2 次尝试，与源项目 callStage 一致）
      concurrency: 1, // 并发块数
      cache: true, // 按 内容+提示词+模型+配额 缓存逐块结果（<stem>-knowledge/ 过程量目录）
      jsonMode: false, // true = 请求端点启用 JSON 输出模式（response_format: json_object；大块格式崩坏时打开，端点需支持）
      keepAssessment: true, // Stage 2 个体可问性评估（eligible/conditional/exclude + 理由；每块额外 1 次调用，忠实迁移自 chunks-q-factual Step 2）
      atomicityAudit: true, // Stage 1B 知识聚焦审计（keep/split/rewrite/merge/needs_review；每块在提取后、评估前额外 1 次调用）
      prompt: "", // 提示词覆盖；空 = 内置 KNOWLEDGE_ANALYSIS_PROMPT_EN（恢复默认即清空此项）
    },
  },
  models: {
    primary: {
      name: "Qwen3.8-27B（本地，章节分类兜底）",
      provider: "local",
      endpoint: "http://127.0.0.1:8080/v1",
      apiKey: "",
      modelId: "/mnt/d/model/qwen 3.8 27b/Qwen3.8-27B-Q4_K_M.gguf",
      modelName: "Qwen3.8-27B-local",
      temperature: 0.3,
      maxTokens: 2048,
      reasoningId: "", // 思考等级 id（REASONING_PROBES 扫描后选择；空=不附加参数）
    },
  },
  pipeline: {}, // factual 切分全流程零 LLM（无角色分类兜底）
};

/**
 * 按上下文预算推荐切分长度（双约束取小）：
 * ① 输入约束：maxChars ≤ (contextTokens − promptReserve − outputReserve) × charsPerToken − 前提预留。
 *    前提预留 = maxPremiseChars + 注入框架文字 ≈ 300 字符——前提包（前文引用回忆）会随内容
 *    一起进入生成对话，必须一并计入；
 * ② 输出约束：该块将生成 ceil(maxChars / questionGenLength) 个问题，每问 ~140 tok + JSON 开销 500，
 *    总输出不得超过 outputReserveTokens（亦不超过 chunks-q 单次调用 8192 tok 的硬顶），
 *    否则模型"思考总结/生成问题"的空间不足，问题 JSON 会被截断。
 * 推荐值 = min(①, ②)；questionGenLength 与 chunks-q 的 questionGenerationLength 对齐（默认 2000）。
 * minChars 是"跨章合并"的门槛（合并后仍 < min 的碎块才允许跨章），保持小值：
 * clamp(maxChars/16, 800, 4000)——切分的实际上限由章节边界决定，min 过大会让连续章节级联合并、退化成整篇一块。
 */
function recommendedSplitLengths(taskConfig) {
  const t = taskConfig || {};
  const context = Math.max(2048, Number(t.contextTokens) || 65536);
  const promptReserve = Math.max(0, Number(t.promptReserveTokens) || 0);
  const outputReserve = Math.max(0, Number(t.outputReserveTokens) || 0);
  const cpt = Math.min(6, Math.max(0.5, Number(t.charsPerToken) || 3.5));
  const cjkRatio = Math.min(10, Math.max(1, Number(t.cjkToLatinCharRatio) || 1)); // 1 = 不缩小（纯英文行为）
  const genLength = Math.max(200, Number(t.questionGenLength) || 2000);
  const premiseChars = Math.max(0, Number(t.derivationContext?.maxPremiseChars) || 0) + 300;
  const maxCharsByInput = Math.max(512, Math.round((context - promptReserve - outputReserve) * cpt - premiseChars));
  const outputBudget = Math.min(outputReserve, 8192); // chunks-q 单次调用输出硬顶（callMaxTokens）
  const maxCharsByOutput = outputBudget > 500 ? Math.round(((outputBudget - 500) * genLength) / 140) : maxCharsByInput;
  const maxChars = Math.min(maxCharsByInput, maxCharsByOutput);
  const maxCharsCjk = Math.max(512, Math.round(maxChars / cjkRatio)); // 中文教材上限：英文值 ÷ 比例
  const minChars = Math.min(4000, Math.max(800, Math.round(maxChars / 16)));
  const minCharsCjk = Math.min(4000, Math.max(800, Math.round(maxCharsCjk / 16)));
  return {
    maxChars,
    minChars,
    maxCharsCjk,
    minCharsCjk,
    cjkToLatinCharRatio: cjkRatio,
    usableTokens: context - promptReserve - outputReserve,
    maxQuestions: Math.max(1, Math.ceil(maxChars / genLength)),
    limitedBy: maxCharsByOutput < maxCharsByInput ? "output-reserve（生成问题输出预留）" : "input-context（输入上下文）",
  };
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function mergeInto(base, incoming) {
  if (!isPlainObject(incoming)) return base;
  for (const [k, v] of Object.entries(incoming)) {
    if (!(k in base)) continue; // 白名单：忽略未知键
    if (isPlainObject(base[k]) && isPlainObject(v)) mergeInto(base[k], v);
    else if (typeof base[k] === typeof v) base[k] = v;
    else if (typeof base[k] === "number" && typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) {
      base[k] = Number(v); // state.json 手写成字符串时收敛为数字
    }
  }
  return base;
}

/** gaPairs 已随 GA 分配职责移至 chunks-q，本项目不再接受该键（白名单外自动忽略）。 */

function sanitizeSettings(incoming) {
  return mergeInto(structuredClone(DEFAULT_SETTINGS), incoming);
}

function loadState() {
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  } catch {
    /* 首次运行无 state.json */
  }
  return { settings: sanitizeSettings(saved.settings || saved) };
}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf8");
}

module.exports = {
  STATE_PATH,
  DEFAULT_SETTINGS,
  MODEL_PROVIDERS,
  recommendedSplitLengths,
  sanitizeSettings,
  loadState,
  saveState,
};
