"use strict";

/**
 * 最小 OpenAI 兼容聊天客户端（直连，不经过任何中间服务）。
 * 移植自 md-qa/server/llm.js（ESM → CommonJS）。
 */

const { requestJson, clip } = require("./util");

/**
 * 端点归一化：客户端侧 0.0.0.0 是"任意地址"绑定标记，不是可连接目标
 * （Linux 上常被解析到 localhost，Windows/WSL 跨机时常直接失败）——统一改写为 127.0.0.1。
 */
function normalizeEndpoint(endpoint) {
  return String(endpoint || "").replace(/:\/\/0\.0\.0\.0(:\d+)?/, "://127.0.0.1$1");
}

function chatUrls(endpoint) {
  const base = normalizeEndpoint(endpoint).replace(/\/+$/, "");
  const urls = [`${base}/chat/completions`];
  // 根路径写法（http://host:8080）自动尝试补 /v1
  if (!/\/v\d$/.test(base)) urls.push(`${base}/v1/chat/completions`);
  return urls;
}

function extractContent(json) {
  const msg = json && json.choices && json.choices[0] && json.choices[0].message;
  if (!msg) return "";
  return String(msg.content || msg.reasoning_content || "").trim();
}

/**
 * 单轮对话补全。
 * @param {Object} cfg {endpoint, apiKey, modelId|modelName, temperature, maxTokens}
 * @param {string} prompt 用户提示词
 */
async function chatCompletion(cfg, prompt, { timeoutMs = 600000, retries = 1, system, signal, tokens, stage } = {}) {
  if (!cfg || !cfg.endpoint) throw new Error("模型未配置接口地址 (endpoint)");
  const urls = chatUrls(cfg.endpoint);
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    for (const url of urls) {
      try {
        const headers = { "content-type": "application/json" };
        if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
        const body = {
          model: cfg.modelId || cfg.modelName,
          messages: system
            ? [{ role: "system", content: system }, { role: "user", content: prompt }]
            : [{ role: "user", content: prompt }],
          temperature: cfg.temperature ?? 0.7,
          max_tokens: cfg.maxTokens ?? 2048,
          stream: false,
        };
        const reasoning = reasoningBodyFor(cfg.reasoningId);
        if (reasoning) Object.assign(body, reasoning); // 思考等级参数（设置页扫描后选择）
        if (cfg.jsonMode) body.response_format = { type: "json_object" }; // JSON 输出模式（端点需支持；OpenAI 兼容网关普遍支持）
        const res = await requestJson(url, {
          method: "POST",
          headers,
          body,
          timeoutMs,
          signal,
        });
        if (res.status === 404 || res.status === 405) continue; // 换下一个 URL 形态
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${clip(res.text, 150)}`);
        const content = extractContent(res.json);
        if (!content) throw new Error(`空响应: ${clip(res.text, 150)}`);
        if (tokens) {
          const fr = res.json && res.json.choices && res.json.choices[0] && res.json.choices[0].finish_reason;
          recordUsage(tokens, stage || "未标注", res.json && res.json.usage, fr);
        }
        return content;
      } catch (e) {
        lastErr = e;
      }
    }
    if (attempt < retries && !(signal && signal.aborted)) await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
  }
  throw new Error(`LLM 调用失败 (${cfg.modelId || cfg.endpoint}): ${lastErr?.message || "unknown"}`);
}

/** 连通性测试：返回 {ok, detail} */
async function testModel(cfg) {
  try {
    const out = await chatCompletion({ ...cfg, maxTokens: 2048 }, "Reply with exactly: OK", { timeoutMs: 60000, retries: 0 });
    return { ok: /ok/i.test(out) || out.length > 0, detail: clip(out, 80) };
  } catch (e) {
    return { ok: false, detail: e.message };
  }
}

/** 健康检查 URL（llama-server 在根路径提供 /health；/v1 结尾的 endpoint 不重复补 /v1） */
function healthUrls(endpoint) {
  const base = normalizeEndpoint(endpoint).replace(/\/+$/, "");
  const urls = [`${base}/health`];
  if (!/\/v\d+$/.test(base)) urls.push(`${base}/v1/health`);
  return urls;
}

/**
 * 模型服务预检（自 chunks-q-factual 迁移）：先探 llama-server 的 /health（不消耗推理），
 * 非 llama 实现或无 /health 时降级为一次极小补全（max_tokens 128）。返回 {ok, detail}，不抛错。
 * 用途：跑知识提取前确认服务就绪——服务僵死/不可达时以明确报错拦住，而不是让正式请求逐块失败。
 */
async function preflightModel(cfg, { timeoutMs = 30000, signal } = {}) {
  if (!cfg || !cfg.endpoint) return { ok: false, detail: "模型未配置接口地址 (endpoint)" };
  const headers = {};
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
  let healthErr = null;
  for (const url of healthUrls(cfg.endpoint)) {
    try {
      const res = await requestJson(url, { method: "GET", headers, timeoutMs: Math.min(10000, timeoutMs), signal });
      if (res.ok && res.json && res.json.status === "ok") return { ok: true, detail: "health ok" };
      if (res.status === 503) return { ok: false, detail: "模型仍在加载（/health 返回 503），稍后重试" };
      /* 404/405：该实现无此路径，试下一形态后降级小补全 */
    } catch (e) {
      healthErr = e;
    }
  }
  try {
    const out = await chatCompletion({ ...cfg, maxTokens: 128 }, "Reply with exactly: OK", { timeoutMs, retries: 0, signal });
    return { ok: /ok/i.test(out) || out.length > 0, detail: `probe ok: ${clip(out, 40)}` };
  } catch (e) {
    return { ok: false, detail: `${e.message}${healthErr ? `（/health: ${healthErr.message}）` : ""}` };
  }
}

/** token 消耗统计器（每个文件一个，由 pipeline 创建并传入 chatCompletion） */
function newTokenStats() {
  return { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, missingUsage: 0, byStage: {} };
}

/** 累计一次调用的 usage（OpenAI 兼容 usage 字段；缺失时记 missingUsage；截断记 truncatedCalls） */
function recordUsage(stats, stage, usage, finishReason) {
  if (!stats) return;
  stats.calls++;
  const st = (stats.byStage[stage] = stats.byStage[stage] || { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, truncated: 0 });
  st.calls++;
  if (finishReason === "length") {
    stats.truncatedCalls = (stats.truncatedCalls || 0) + 1;
    st.truncated = (st.truncated || 0) + 1;
  }
  if (usage && Number.isFinite(usage.prompt_tokens)) {
    const p = Number(usage.prompt_tokens) || 0;
    const c = Number(usage.completion_tokens) || 0;
    const t = Number(usage.total_tokens) || p + c;
    stats.promptTokens += p;
    stats.completionTokens += c;
    stats.totalTokens += t;
    st.promptTokens += p;
    st.completionTokens += c;
    st.totalTokens += t;
  } else {
    stats.missingUsage++;
    st.missingUsage = (st.missingUsage || 0) + 1;
  }
}

/** 模型列表 URL 形态（与 chatUrls 同约定：endpoint 不以 /vN 结尾时补试 /v1；0.0.0.0 归一化） */
function modelsUrls(endpoint) {
  const base = normalizeEndpoint(endpoint).replace(/\/+$/, "");
  const urls = [`${base}/models`];
  if (!/\/v\d$/.test(base)) urls.push(`${base}/v1/models`);
  return urls;
}

/** 从各种响应形态（{data:[...]}/裸数组/{models:[...]}）提取去重后的模型 ID 列表；无法识别返回 null */
function parseModelList(payload) {
  const arr = Array.isArray(payload)
    ? payload
    : payload && Array.isArray(payload.data)
      ? payload.data
      : payload && Array.isArray(payload.models)
        ? payload.models
        : null;
  if (!arr) return null;
  const models = [];
  for (const m of arr) {
    const id = String(typeof m === "string" ? m : m && (m.id || m.model || m.name) || "").trim();
    if (id && !models.includes(id)) models.push(id);
  }
  return models;
}

/**
 * 扫描 endpoint 上的可用模型 ID（OpenAI 兼容 GET /models，本地 llama-server 亦支持）。
 * 返回 {ok, models:[id...], detail}；连接失败不抛错，ok=false 并给出原因。
 */
async function listModels(cfg) {
  const base = String((cfg && cfg.endpoint) || "").trim();
  if (!base) return { ok: false, models: [], detail: "未填写接口地址" };
  const headers = {};
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
  let lastErr = null;
  for (const url of modelsUrls(base)) {
    try {
      const res = await requestJson(url, { method: "GET", headers, timeoutMs: 15000 });
      if (res.status === 404 || res.status === 405) {
        lastErr = new Error(`HTTP ${res.status}`);
        continue;
      }
      if (!res.ok) {
        lastErr = new Error(`HTTP ${res.status}: ${clip(res.text, 120)}`);
        continue;
      }
      const models = parseModelList(res.json);
      if (!models) {
        lastErr = new Error(`无法识别的响应: ${clip(res.text, 120)}`);
        continue;
      }
      return { ok: true, models, detail: models.length ? `扫描到 ${models.length} 个模型` : "列表为空" };
    } catch (e) {
      lastErr = e;
    }
  }
  return { ok: false, models: [], detail: `连接接口失败：${lastErr ? lastErr.message : "未知错误"}` };
}

// ---------------------------------------------------------------------------
// 思考等级（reasoning）：探测端点接受的思考等级参数写法，并在调用时应用
// ---------------------------------------------------------------------------

/**
 * 候选思考等级参数（OpenAI 兼容生态的三类主流写法，id 持久化在设置中，不可变更）：
 * - reasoning_effort：OpenAI / 多数兼容网关（minimal/low/medium/high）
 * - thinking.type：智谱 GLM（enabled/disabled）
 * - chat_template_kwargs.enable_thinking：Qwen 混合推理模型（vLLM / llama.cpp）
 */
const REASONING_PROBES = [
  { id: "effort:minimal", label: "minimal（reasoning_effort）", body: { reasoning_effort: "minimal" } },
  { id: "effort:low", label: "low（reasoning_effort）", body: { reasoning_effort: "low" } },
  { id: "effort:medium", label: "medium（reasoning_effort）", body: { reasoning_effort: "medium" } },
  { id: "effort:high", label: "high（reasoning_effort）", body: { reasoning_effort: "high" } },
  { id: "thinking:enabled", label: "开启（thinking.type=enabled）", body: { thinking: { type: "enabled" } } },
  { id: "thinking:disabled", label: "关闭（thinking.type=disabled）", body: { thinking: { type: "disabled" } } },
  { id: "qwen:on", label: "开启（enable_thinking）", body: { chat_template_kwargs: { enable_thinking: true } } },
  { id: "qwen:off", label: "关闭（enable_thinking=false）", body: { chat_template_kwargs: { enable_thinking: false } } },
];

/** 思考等级 id → 请求体片段；未知/为空返回 null（不附加参数，跟随模型默认） */
function reasoningBodyFor(id) {
  const probe = REASONING_PROBES.find((p) => p.id === id);
  return probe ? probe.body : null;
}

/**
 * 扫描端点当前模型接受的思考等级：逐个候选发一次极小补全（max_tokens=1），HTTP 200 即视为接受。
 * 再对每个参数家族发一次"故意无效值"金丝雀请求：无效值也被接受 → 该家族疑似被端点静默忽略
 * （levels 中对应项带 note 提示"可能不生效"）。厂商严格校验时（如 DeepSeek 的 thinking.type）
 * 无效值会报 4xx，家族判定为真支持。
 * 返回 {ok, model, levels:[{id,label,supported,ignored,detail}], detail}；端点不可达时 ok=false。
 */
async function scanReasoningLevels(cfg) {
  const base = String((cfg && cfg.endpoint) || "").trim();
  const model = String((cfg && (cfg.modelId || cfg.modelName)) || "").trim();
  if (!base) return { ok: false, model, levels: [], detail: "未填写接口地址" };
  if (!model) return { ok: false, model, levels: [], detail: "未填写模型 ID（先扫描/选择模型）" };
  const headers = { "content-type": "application/json" };
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;

  /** 向端点发一次极小补全，返回 {responded, ok, detail}；responded=false 表示无 HTTP 响应（连接失败） */
  const probeOnce = async (extraBody) => {
    for (const url of chatUrls(base)) {
      try {
        const res = await requestJson(url, {
          method: "POST",
          headers,
          body: { model, messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false, ...extraBody },
          timeoutMs: 30000,
        });
        if (res.status === 404 || res.status === 405) continue; // 换下一个 URL 形态
        return { responded: true, ok: res.ok, detail: res.ok ? "接受" : clip(`HTTP ${res.status}: ${res.text}`, 90) };
      } catch (e) {
        return { responded: false, ok: false, detail: e.message }; // 连接失败（非 HTTP 错误）
      }
    }
    return { responded: false, ok: false, detail: "无可用接口地址形态" };
  };

  const levels = [];
  let networkErr = null;
  for (const probe of REASONING_PROBES) {
    const r = await probeOnce(probe.body);
    if (!r.responded && !networkErr) networkErr = r.detail;
    levels.push({ id: probe.id, label: probe.label, supported: r.ok, ignored: false, detail: r.detail });
  }
  // 全部候选均无 HTTP 响应 → 视为端点不可达
  if (levels.every((l) => !l.detail || l.detail === networkErr)) {
    return { ok: false, model, levels, detail: `连接接口失败：${networkErr || "未知错误"}` };
  }

  // 家族金丝雀：故意无效值也被接受 → 该家族疑似被静默忽略（选择后可能不生效）
  const families = [...new Set(REASONING_PROBES.map((p) => p.id.split(":")[0]))];
  const ignoredFamilies = new Set();
  for (const family of families) {
    const canary = {
      effort: { reasoning_effort: "__invalid_value__" },
      thinking: { thinking: { type: "__invalid_value__" } },
      qwen: { chat_template_kwargs: { enable_thinking: "__invalid_value__" } },
    }[family];
    if (!canary) continue;
    const r = await probeOnce(canary);
    if (r.responded && r.ok) ignoredFamilies.add(family);
  }
  if (ignoredFamilies.size) {
    for (const l of levels) {
      if (l.supported && ignoredFamilies.has(l.id.split(":")[0])) {
        l.ignored = true;
        l.note = "该写法疑似被端点忽略（无效值同样被接受），可能不生效";
      }
    }
  }
  const accepted = levels.filter((l) => l.supported).length;
  const trusted = levels.filter((l) => l.supported && !l.ignored).length;
  const suffix = ignoredFamilies.size ? `；${[...ignoredFamilies].join("/")} 家族疑似被忽略` : "";
  return { ok: true, model, levels, detail: `${accepted}/${levels.length} 个候选被端点接受（${trusted} 个经校验可信）${suffix}` };
}

module.exports = {
  chatCompletion,
  testModel,
  listModels,
  chatUrls,
  modelsUrls,
  parseModelList,
  normalizeEndpoint,
  newTokenStats,
  recordUsage,
  REASONING_PROBES,
  reasoningBodyFor,
  scanReasoningLevels,
  healthUrls,
  preflightModel,
};
