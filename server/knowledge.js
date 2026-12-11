"use strict";

/**
 * 科学知识提取（Stage 1，自 chunks-q-factual 迁移）：
 * 对单个已定稿 chunk 的正文做「科学内容分析与知识提取」，产出 Scientific Knowledge Inventory。
 *
 * 与切分链路严格分离：本模块只消费最终 chunk 行（content 字段），绝不重读原始 Markdown；
 * 切分主体保持零 LLM，只有显式启用知识提取时才调用模型（server/knowledge-pipeline.js 编排）。
 *
 * 迁移原则：提示词、字段语义、校验规则、配额算法与重试策略逐字/等价保留自
 * chunks-q-factual（KNOWLEDGE_ANALYSIS_PROMPT_EN + knowledgeQuotaFor + normalizeInventory），
 * 不简化、不重设计；仅剔除 Stage 2（视角规划）/ Stage 3（问题生成）——它们属于下游问题生成项目。
 */

const { chatCompletion } = require("./llm");
const { extractJsonDetailed, extractJsonFromLLMOutput } = require("./llm-util");
const { sleep, fillTemplate, clip } = require("./util");
const crypto = require("crypto");

// ---------------------------------------------------------------------------
// 提示词（单一事实源：运行时执行 / 提示词预览 / 设置页编辑共用同一份定义）
// 占位符：{{number}} = 知识点数量引导配额（后端确定性计算，软引导）；{{text}} = 块正文
// ---------------------------------------------------------------------------

const KNOWLEDGE_ANALYSIS_PROMPT_EN = `# Role: Scientific Content Analysis and Knowledge Mapping Expert

## Task

Analyze the supplied scientific text chunk and construct a Scientific Knowledge Inventory.

Your task is to identify the scientifically meaningful knowledge contained in the text, not to summarize every sentence or generate questions.

The inventory will be used by a subsequent planning stage to decide which scientific knowledge is worth testing and from which perspectives.

Therefore, prioritize meaningful scientific knowledge units, their scientific significance, and their explicitly established relationships.

You must distinguish between:

- Scientifically meaningful principles and concepts.
- Scientific mechanisms and processes.
- Relationships between scientific variables or processes.
- Quantitative relationships and mathematical formulations.
- General scientific knowledge.
- Typical empirical findings.
- Study-specific findings and fitted parameters.
- Incidental numerical or textual details.

Do not assume that every extracted knowledge point should become a question.

## A. Chunk Overview

Identify:

1. Main scientific purpose: what scientific issue, process, mechanism, or research question does the chunk primarily address?
2. Scientific scope: what scientific system, scale, processes, and conditions are covered?
3. Main topics: identify the principal scientific topics discussed.

Keep this section concise and scientifically precise.

## B. Scientific Knowledge Point Extraction

Extract scientifically meaningful knowledge points.

A knowledge point must represent a coherent scientific proposition or knowledge unit.

It should express a meaningful scientific claim, concept, mechanism, relationship, principle, finding, or quantitative relationship.

A knowledge point should be understandable as a scientific statement rather than a vague topic label.

### Knowledge Point Granularity

A knowledge point should represent one coherent scientific claim or knowledge unit, not necessarily one sentence.

Separate knowledge points when they describe:

- Different scientific system levels.
- Distinct mechanisms or processes.
- Different relationships that can be independently examined.
- Different models with different assumptions or applicability.
- A general principle versus a study-specific empirical finding, when these have different scientific meanings.
- Distinct scientific conditions, limitations, or consequences that constitute independently meaningful knowledge.

Keep information together when multiple statements jointly define one inseparable scientific relationship or mechanism.

Do not merge different scientific phenomena merely because they belong to the same broad topic.

Do not split a single coherent mechanism into trivial sentence-level fragments.

### Scientific Meaning Preservation

For each knowledge point:

- Preserve the original scientific meaning.
- Retain essential conditions and qualifications.
- Preserve the direction and nature of relationships.
- Distinguish correlation from causation.
- Retain scientifically meaningful quantitative information.
- Do not infer mechanisms or conclusions that are not established by the text.

A knowledge point may synthesize information from multiple sentences when they jointly establish one scientific proposition.

A single sentence may contain multiple knowledge points if it establishes multiple scientifically distinct claims.

## C. Scientific Value Assessment

Assess each knowledge point along the following dimensions.

### 1. Knowledge Type

Choose one: "fact", "definition", "mechanism", "relationship", "quantitative_relationship", "empirical_finding", "model", "principle", "limitation", "application".

### 2. Scientific Significance

Choose one: "high", "medium", "low".

Interpretation:
- high: central scientific knowledge, important mechanisms, principles, relationships, or findings.
- medium: meaningful supporting knowledge that contributes to understanding a scientific topic.
- low: peripheral or limited-value information.

### 3. Generalizability

Choose one: "general", "typical_empirical", "study_specific", "incidental".

Interpretation:
- general: broadly applicable scientific principles, definitions, or mechanisms.
- typical_empirical: representative empirical relationships, ranges, or patterns.
- study_specific: findings, parameters, or conclusions specific to a particular study or system.
- incidental: incidental details that do not represent meaningful scientific knowledge.

### 4. Quantitative Status

Choose one: "qualitative", "quantitative", "formula_based", "parameter_specific", "not_applicable".

Interpretation:
- qualitative: primarily conceptual or descriptive.
- quantitative: includes scientifically meaningful numerical relationships, ranges, or values.
- formula_based: expresses a mathematical or model-based relationship.
- parameter_specific: concerns fitted or calibrated parameters specific to a study or model.
- not_applicable: quantitative classification is not relevant.

### 5. Independent Scientific Value

Set "independent_value" to true or false.

This field refers ONLY to the intrinsic scientific value of the knowledge point when considered independently.

It does NOT mean whether the knowledge point can participate in a valuable integrated question.

A knowledge point with low independent value may still be important as a supporting component of a broader scientific mechanism or integrated understanding.

Do not use this field as an automatic exclusion rule for subsequent question planning.

### 6. Evidence and Scientific Anchors

For every knowledge point additionally provide:

- "source_evidence": one or more exact quotations from the supplied text supporting the proposition.
- "key_entities": a small number of important scientific entities.
- "key_variables": scientifically meaningful variables or symbols.
- "key_processes": important processes or mechanisms.

Do not invent keywords to increase similarity. Use only anchors explicitly present in or directly denoted by the text.

## D. Scientific Knowledge Relationships

Identify relationships explicitly established by the source.

Possible relationship types include: causal, mechanistic, quantitative, mathematical, dependency, comparison, sequence, scale_transition, structural, conditional, explanatory.

For each relationship, identify:

- source knowledge point ID.
- target knowledge point ID.
- relationship description.
- "relation_type" (one of: causal, mechanistic, mathematical_transformation, quantitative, dependency, comparison, sequence, conditional, scale_transition, structural, explanatory, other).
- "direction" (A_TO_B, B_TO_A, BIDIRECTIONAL, UNDIRECTED).
- "evidence": one or more exact quotations supporting the relationship itself.

Only include relationships that are scientifically meaningful and supported by the text.

Do not infer relationships merely because two knowledge points belong to the same topic.

Do not transform correlation into causation.

A relationship may be described across multiple sentences if the text explicitly establishes the connection.

## E. Extraction Quota

The target number of knowledge points for this chunk is approximately {{number}}.

It is a soft extraction guideline supplied by the backend, not a mandatory output count and not a question-generation quota.

Do not artificially split or merge knowledge points to satisfy the target.

Scientific completeness and appropriate knowledge granularity take priority over the numerical target.

If the chunk contains fewer meaningful knowledge units than the target, return fewer.

If the chunk contains more important knowledge units than the target, retain the scientifically meaningful units rather than omitting them simply to satisfy the target.

## F. Output Format

Return valid JSON only, without Markdown fences. Use exactly this structure:

{
  "chunk_overview": {
    "main_purpose": "...",
    "scope": "...",
    "main_topics": ["...", "..."]
  },
  "knowledge_inventory": [
    {
      "id": "K1",
      "proposition": "A complete scientific proposition.",
      "knowledge_type": "mechanism",
      "scientific_significance": "high",
      "generalizability": "general",
      "quantitative_status": "qualitative",
      "independent_value": true,
      "source_evidence": ["Exact supporting quotation from the original chunk."],
      "key_entities": ["atmosphere"],
      "key_variables": ["rho"],
      "key_processes": ["mass conservation"]
    }
  ],
  "knowledge_relations": [
    {
      "source": "K1",
      "target": "K2",
      "relation_type": "mathematical_transformation",
      "direction": "A_TO_B",
      "relationship": "The source explicitly establishes this scientific relationship.",
      "evidence": ["Exact supporting quotation from the original chunk."]
    }
  ]
}

## G. Output Validation

- Knowledge-point IDs must be unique.
- Use sequential IDs: K1, K2, K3, ...
- Every relationship must reference existing knowledge-point IDs.
- Every knowledge point should include source_evidence and scientific anchors when the text supports them.
- Every relation should include relation_type, direction, and source evidence.
- Use only the allowed enum values.
- Do not add questions.
- Do not add answers.
- Do not add perspectives.
- Do not add fields outside the specified JSON structure.

## Text to Analyze:
{{text}}
`;

/** 提示词架构版本：提示词字段语义/结构变化时递增（与内容哈希一起构成缓存与审计标识） */
const KNOWLEDGE_PROMPT_VERSION = "knowledge-analysis-v1";

// ---------------------------------------------------------------------------
// 个体可问性评估（Stage 2，忠实迁移自 chunks-q-factual INDIVIDUAL_ASSESSMENT_PROMPT_EN）：
// 对清单中每个知识点判定 eligible / conditional / exclude + 一句话理由；
// 只产出处置决策，不产生问题/关系/分组（与源项目"关注点分离"声明一致）。
// 占位符：{{contextText}} = 块正文；{{inventory}} = 知识点清单 JSON（JSON.stringify(v, 1)）
// ---------------------------------------------------------------------------

const INDIVIDUAL_ASSESSMENT_PROMPT_EN = `# Role: Scientific Questionability Assessment Expert

## Task

Decide, for each upstream knowledge point in the supplied inventory, whether it is suitable for INDIVIDUAL question generation. You are judging single-knowledge-point questionability only. Do NOT generate questions, relationships, pairs, or groups.

Important separation of concerns:

- This assessment controls ONLY Individual Question Generation.
- It must NOT decide or influence whether a knowledge point participates in upstream knowledge groups. A point marked "exclude" here may still be an essential member of a validated upstream knowledge group; that membership is unaffected by this assessment.
- Relationship participation, relationship roles, and relationship scoring are NOT part of this task.

## A. Disposition

For each knowledge point choose exactly one disposition:

- "eligible": the point supports one meaningful standalone scientific question right now. Prioritize principles, concepts, definitions, mechanisms, variable relationships, quantitative relationships, mathematical formulations, assumptions/limitations, and scientifically meaningful empirical findings.
- "conditional": the point could support a standalone question only with additional context or careful adjustment (for example, the proposition is meaningful but phrased as a fragment, a symbol needs the chunk context to be named precisely, or the question must be scoped narrowly to stay self-contained). Generate a plan for it, but the generation prompt must resolve the dependency using the supplied context only.
- "exclude": no meaningful standalone question is possible (incidental details, trivial isolated values, administrative or bibliographic information, fragments whose meaning depends entirely on a larger mechanism).

Do not assign "exclude" merely because a point is narrow, study-specific, or low-level, if a well-defined question can still test it.

## B. Judgment criteria

For each point evaluate:

1. Independent answerability: can a self-contained question be asked whose answer is grounded in the supplied context?
2. Knowledge completeness: does the proposition carry one coherent scientific claim (conditions, direction, quantities preserved)?
3. Scientific importance.
4. Information sufficiency: are the entities, variables, and conditions identified clearly enough?
5. Whether the question would test meaningful knowledge rather than incidental wording.

## C. Grounding

Use only the supplied context text and inventory. Do not invent value judgments based on outside knowledge.

## D. Output

Return valid JSON only:

{"assessments":[{"node_id":"<upstream nodeId>","disposition":"eligible","reason":"one short sentence"},{"node_id":"...","disposition":"conditional","reason":"..."},{"node_id":"...","disposition":"exclude","reason":"..."}]}

Return exactly one assessment for every knowledge point in the inventory, using the exact node IDs supplied. Allowed dispositions: eligible / conditional / exclude. No questions, answers, relationships, pairs, or groups. No extra fields.

## Source Context
{{contextText}}

## Knowledge Inventory (upstream knowledge points found in this context)
{{inventory}}`;

const INDIVIDUAL_ASSESSMENT_PROMPT_VERSION = "individual-assessment-v1";

const KEEP_DISPOSITIONS = new Set(["eligible", "conditional", "exclude"]);

/**
 * 校验并规范化 Stage 2 评估输出（与源项目一致）：
 * 只保留清单中存在的 node_id（去重）；非法 disposition 回退 conditional；
 * 模型漏评的知识点按 conditional 兜底（reason 注明）。
 * @returns {{assessments: Array<{node_id, disposition, reason}>, tallies: {eligible, conditional, exclude}}}
 */
function normalizeAssessments(parsed, pointIds, { log = () => {} } = {}) {
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.assessments)) {
    throw new Error("评估输出缺少 assessments 数组");
  }
  const ids = new Set(pointIds);
  const seen = new Set();
  const out = [];
  for (const a of parsed.assessments) {
    const nodeId = String((a && a.node_id) || (a && a.nodeId) || "").trim();
    if (!ids.has(nodeId) || seen.has(nodeId)) continue;
    seen.add(nodeId);
    const disposition = KEEP_DISPOSITIONS.has(String(a.disposition)) ? String(a.disposition) : "conditional";
    out.push({ node_id: nodeId, disposition, reason: String(a.reason || "").slice(0, 200) });
  }
  for (const id of pointIds) {
    if (!seen.has(id)) out.push({ node_id: id, disposition: "conditional", reason: "模型未返回该知识点的评估，按 conditional 兜底" });
  }
  const tallies = { eligible: 0, conditional: 0, exclude: 0 };
  for (const a of out) tallies[a.disposition]++;
  log(`  个体评估：eligible ${tallies.eligible} / conditional ${tallies.conditional} / exclude ${tallies.exclude}`);
  return { assessments: out, tallies };
}

/**
 * 对单个 chunk 的知识清单执行 Stage 2 个体可问性评估（独立第二次调用，重读全文）。
 * @returns {Promise<{assessments: Array, tallies: Object, prompt: string}>}
 */
async function assessKnowledgeForChunk({ chunk, inventory, settings, model, callModel = chatCompletion, tokens, log = () => {}, stop = { stopped: false }, signal, jsonMode = false }) {
  const cfg = (settings?.taskConfig?.knowledgeExtraction) || {};
  const body = String(chunk.content || "").trim();
  if (!body) throw new Error("块正文为空，无法评估");
  const points = (inventory && inventory.points) || [];
  if (!points.length) throw new Error("知识清单为空，无需评估");
  const invJson = points.map((p, i) => ({
    node_id: p.id,
    proposition: p.proposition,
    knowledge_type: p.knowledgeType,
    scientific_significance: p.scientificSignificance,
    generalizability: p.generalizability,
    quantitative_status: p.quantitativeStatus,
    independent_value: p.independentValue,
    seq: i + 1,
  }));
  const prompt = fillTemplate(INDIVIDUAL_ASSESSMENT_PROMPT_EN, {
    contextText: body,
    inventory: JSON.stringify(invJson, null, 1),
  });
  const timeoutMs = Math.max(5000, Number(cfg.timeoutMs) || 600000);
  const retries = Math.max(0, Math.min(3, Number(cfg.retries) ?? 1));
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const out = await callModel(
        { ...model, maxTokens: stageMaxTokens(model, points.length * 60), jsonMode: jsonMode === true },
        prompt,
        { timeoutMs, retries, signal, tokens, stage: `个体评估(块${chunk.index})` }
      );
      const raw = String(out || "");
      const parsed = extractJsonFromLLMOutput(raw);
      if (parsed === undefined || parsed === null || typeof parsed !== "object") {
        throw new Error(`评估输出无法解析为 JSON 对象：${clip(raw, 220)}`);
      }
      return { ...normalizeAssessments(parsed, points.map((p) => p.id), { log }), prompt };
    } catch (e) {
      if (stop.stopped) throw e;
      lastErr = e;
      if (attempt < 2) log(`  块 ${chunk.index} 个体评估失败，阶段内重试：${e.message}`);
      else log(`  块 ${chunk.index} 个体评估重试后仍失败：${e.message}`);
      await sleep(3000);
    }
  }
  throw lastErr;
}

/** 生效提示词：设置覆盖（settings.taskConfig.knowledgeExtraction.prompt 非空）优先，否则内置默认 */
function effectiveKnowledgePrompt(settings) {
  const override = String(settings?.taskConfig?.knowledgeExtraction?.prompt || "").trim();
  return override || KNOWLEDGE_ANALYSIS_PROMPT_EN;
}

/** 提示词内容哈希（8 位）：提示词被编辑 → 哈希变化 → 缓存自然失配 */
function promptHash(prompt) {
  return crypto.createHash("md5").update(String(prompt || "")).digest("hex").slice(0, 8);
}

// ---------------------------------------------------------------------------
// Stage 1 枚举（与提示词 Output Format 同步维护）
// ---------------------------------------------------------------------------

const KNOWLEDGE_TYPES = new Set([
  "fact", "definition", "mechanism", "relationship", "quantitative_relationship",
  "empirical_finding", "model", "principle", "limitation", "application",
]);
const SIGNIFICANCE_VALUES = new Set(["high", "medium", "low"]);
const GENERALIZABILITY_VALUES = new Set(["general", "typical_empirical", "study_specific", "incidental"]);
const QUANTITATIVE_STATUS_VALUES = new Set(["qualitative", "quantitative", "formula_based", "parameter_specific", "not_applicable"]);

/** 知识点数量配额常量（后端确定性计算；引导值，非硬性输出上限） */
const MIN_KNOWLEDGE_POINTS = 1;
const MAX_KNOWLEDGE_POINTS = 20;

/**
 * 知识点数量配额：round(字符数 / 每 N 字符 1 知识点)，钳制在 [1, 20]。
 * N 来自 settings.taskConfig.knowledgeExtraction.knowledgePointLength（默认 2000，
 * 与源项目实际配置一致）；配额经 {{number}} 注入提示词，仅作软引导。
 */
function knowledgeQuotaFor(charLen, settings) {
  const n = Math.max(100, Number(settings?.taskConfig?.knowledgeExtraction?.knowledgePointLength) || 2000);
  const target = Math.round(Number(charLen) / n);
  return Math.max(MIN_KNOWLEDGE_POINTS, Math.min(MAX_KNOWLEDGE_POINTS, target));
}

/** 调用 max_tokens 自动提升：估算输出不足时抬到需求值（推理型模型思考计入 max_tokens） */
function stageMaxTokens(model, estimateOut) {
  return Math.max(Number(model?.maxTokens) || 2048, Math.ceil(estimateOut + 700));
}

/** 提示词实例化（运行时与预览共用同一构造，杜绝双实现漂移） */
function buildKnowledgePrompt({ text, quota, prompt }) {
  const tpl = String(prompt || "") || KNOWLEDGE_ANALYSIS_PROMPT_EN;
  return fillTemplate(tpl, { number: quota, text: String(text || "") });
}

/**
 * 低产阈值：点数 < max(2, ceil(quota/4)) 视为 under-delivered（交付不足）。
 * 经验值：数学推导密集型章节模型倾向给 1 个总括点（如第 7 章配额 13 只给 1 点），
 * 阈值 1/4 足以捕获这类失败，又不会因配额本身是软引导而误伤正常波动。
 */
function underDeliveryThreshold(quota) {
  return Math.max(2, Math.ceil(Number(quota) / 4));
}

/**
 * 低产重试时在原提示词后追加的补充指令（仅重试attempt使用，不改变缓存键——
 * 缓存键只由生效模板哈希决定；补充指令是同一次提取内部的引导修正）。
 * 针对推导密集内容：明确每个公式/推导步骤/定义/假设都应是独立知识点。
 */
function buildUnderDeliverySupplement({ quota, got, charLen }) {
  return `

## Supplementary Granularity Directive (under-delivery retry)

The previous extraction of this ${Number(charLen) || "?"}-character chunk returned only ${Number(got) || 0} knowledge point(s), far below the target of approximately ${Number(quota) || "?"}.

Re-extract the FULL inventory, decomposing at a finer granularity:

- EACH distinct formula, equation, or derivation step must be its OWN knowledge point (knowledge_type "quantitative_relationship" or "model", quantitative_status "formula_based" or "quantitative"). Never merge several formulas or derivation steps into one broad "principle" point.
- EACH definition, assumption, boundary condition, approximation, or stated limitation must be its OWN point.
- EACH empirical value, observed range, or parameter estimate must be its OWN point.
- Keep every point self-contained: name the symbols and variables it uses.
- Still follow the original output format and validation rules exactly.`;
}

// ---------------------------------------------------------------------------
// Stage 1 输出校验：Scientific Knowledge Inventory（逐字迁移自源项目 normalizeInventory）
// ---------------------------------------------------------------------------

/**
 * 校验并规范化 Stage 1 输出。无效项剔除并记录原因；整个结构不可用时报错（调用方决定重试/失败）。
 * @returns {{overview, points: Array, relations: Array, dropped: string[]}}
 */
function normalizeInventory(parsed, { log = () => {}, text = "" } = {}) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Stage 1 输出不是 JSON 对象");
  }
  const rawPoints = parsed.knowledge_inventory;
  if (!Array.isArray(rawPoints) || !rawPoints.length) {
    throw new Error("Stage 1 输出缺少 knowledge_inventory 数组");
  }
  const dropped = [];
  const seen = new Set();
  const points = [];
  for (const p of rawPoints) {
    if (!p || typeof p !== "object") {
      dropped.push("inventory: 非对象条目");
      continue;
    }
    const id = String(p.id || "").trim();
    const proposition = String(p.proposition || "").trim();
    if (!id || !proposition) {
      dropped.push(`inventory: 缺 id/proposition（${id || "无 id"}）`);
      continue;
    }
    if (seen.has(id)) {
      dropped.push(`inventory: 重复 id ${id}`);
      continue;
    }
    const kt = String(p.knowledge_type || "").trim();
    const sig = String(p.scientific_significance || "").trim().toLowerCase();
    const gen = String(p.generalizability || "").trim().toLowerCase();
    const qs = String(p.quantitative_status || "").trim().toLowerCase();
    if (!KNOWLEDGE_TYPES.has(kt)) dropped.push(`${id}: knowledge_type 无效（${kt || "空"}）`);
    if (!SIGNIFICANCE_VALUES.has(sig)) dropped.push(`${id}: scientific_significance 无效（${sig || "空"}）`);
    if (!GENERALIZABILITY_VALUES.has(gen)) dropped.push(`${id}: generalizability 无效（${gen || "空"}）`);
    if (!QUANTITATIVE_STATUS_VALUES.has(qs)) dropped.push(`${id}: quantitative_status 无效（${qs || "空"}）`);
    const sourceText = String(text || "").replace(/\s+/g, " ").trim();
    const evidence = (Array.isArray(p.source_evidence) ? p.source_evidence : [])
      .map((x) => String(x || "").trim())
      .filter(Boolean)
      .filter((x) => {
        if (!sourceText) return true;
        return sourceText.includes(x.replace(/\s+/g, " ").trim());
      });
    if (sourceText && Array.isArray(p.source_evidence) && evidence.length !== p.source_evidence.length) {
      dropped.push(`${id}: 部分 source_evidence 未逐字匹配原文（仅保留匹配项，知识点保留）`);
    }
    const anchors = (arr) => [...new Set((Array.isArray(arr) ? arr : []).map((x) => String(x || "").trim()).filter(Boolean))].slice(0, 12);
    seen.add(id);
    points.push({
      id,
      proposition,
      knowledgeType: KNOWLEDGE_TYPES.has(kt) ? kt : "fact",
      scientificSignificance: SIGNIFICANCE_VALUES.has(sig) ? sig : "medium",
      generalizability: GENERALIZABILITY_VALUES.has(gen) ? gen : "typical_empirical",
      quantitativeStatus: QUANTITATIVE_STATUS_VALUES.has(qs) ? qs : "not_applicable",
      independentValue: p.independent_value !== false,
      sourceEvidence: evidence,
      keyEntities: anchors(p.key_entities),
      keyVariables: anchors(p.key_variables),
      keyProcesses: anchors(p.key_processes),
    });
  }
  if (!points.length) throw new Error("Stage 1 输出没有可用的知识条目");

  const relations = [];
  for (const r of Array.isArray(parsed.knowledge_relations) ? parsed.knowledge_relations : []) {
    if (!r || typeof r !== "object") continue;
    const source = String(r.source || "").trim();
    const target = String(r.target || "").trim();
    const relationship = String(r.relationship || "").trim();
    if (!source || !target || !relationship) {
      dropped.push(`relation: 缺 source/target/relationship（${source}→${target}）`);
      continue;
    }
    if (!seen.has(source) || !seen.has(target)) {
      dropped.push(`relation: 引用不存在的知识 ID（${source}→${target}）`);
      continue;
    }
    const relationType = String(r.relation_type || "other").trim().toLowerCase();
    const direction = String(r.direction || "UNDIRECTED").trim().toUpperCase();
    const relEvidence = (Array.isArray(r.evidence) ? r.evidence : r.evidence ? [r.evidence] : [])
      .map((x) => String(x || "").trim()).filter(Boolean);
    relations.push({
      source, target, relationship,
      relationType: ["causal","mechanistic","mathematical_transformation","quantitative","dependency","comparison","sequence","conditional","scale_transition","structural","explanatory","other"].includes(relationType) ? relationType : "other",
      direction: ["A_TO_B","B_TO_A","BIDIRECTIONAL","UNDIRECTED"].includes(direction) ? direction : "UNDIRECTED",
      evidence: relEvidence,
    });
  }

  const ov = parsed.chunk_overview && typeof parsed.chunk_overview === "object" ? parsed.chunk_overview : {};
  const overview = {
    mainPurpose: String(ov.main_purpose || "").trim(),
    scope: String(ov.scope || "").trim(),
    mainTopics: (Array.isArray(ov.main_topics) ? ov.main_topics : []).map((t) => String(t || "").trim()).filter(Boolean).slice(0, 12),
  };

  for (const d of dropped) log(`  知识清单剔除：${d}`);
  return { overview, points, relations, dropped };
}

// ---------------------------------------------------------------------------
// 单块提取（Stage 1 LLM 编排）：重试策略与源项目 callStage 一致——阶段内 2 次尝试，
// 解析/校验失败与传输失败同样在阶段内重试；配置级 retries 由 LLM 客户端处理。
// ---------------------------------------------------------------------------

/**
 * 对单个 chunk 执行知识提取。
 * @param {Object} p
 * @param {Object} p.chunk 最终 chunk 行（只读 content；premise 等上下文不进入提取输入，与源项目 Stage 1 约定一致）
 * @param {Object} p.settings
 * @param {Object} p.model 模型配置（settings.models[modelKey]）
 * @param {Function} [p.callModel] 可注入的调用实现（测试用 mock；默认 OpenAI 兼容客户端）
 * @param {Object} [p.tokens] token 统计器（newTokenStats()）
 * @param {Function} [p.log]
 * @param {Object} [p.stop] {stopped}
 * @param {AbortSignal} [p.signal]
 * @param {string} [p.promptOverride] 生效提示词（默认取内置模板；由 pipeline 从 settings 解析后传入）
 * @returns {Promise<{inventory, quota, prompt, underDelivered, salvaged}>}
 *   underDelivered：最终点数仍低于 underDeliveryThreshold(quota)（重试后接受，仅标记）
 *   salvaged：最终输出靠截断 JSON 修补救回（finish_reason=length 一类截断的典型特征）
 */
async function extractKnowledgeForChunk({ chunk, settings, model, callModel = chatCompletion, tokens, log = () => {}, stop = { stopped: false }, signal, promptOverride }) {
  const cfg = (settings?.taskConfig?.knowledgeExtraction) || {};
  const body = String(chunk.content || "").trim();
  if (!body) throw new Error("块正文为空，无法提取知识");
  const quota = knowledgeQuotaFor(body.length, settings);
  const threshold = underDeliveryThreshold(quota);
  const basePrompt = buildKnowledgePrompt({ text: body, quota, prompt: promptOverride });
  const timeoutMs = Math.max(5000, Number(cfg.timeoutMs) || 600000);
  const retries = Math.max(0, Math.min(3, Number(cfg.retries) ?? 1));
  let lastErr = null;
  let lastPrompt = basePrompt;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const out = await callModel(
        { ...model, maxTokens: stageMaxTokens(model, quota * 160), jsonMode: cfg.jsonMode === true },
        lastPrompt,
        { timeoutMs, retries, signal, tokens, stage: `知识提取(块${chunk.index})` }
      );
      const raw = String(out || "");
      const { value: parsed, repaired } = extractJsonDetailed(raw);
      if (parsed === undefined || parsed === null || typeof parsed !== "object") {
        // 带上原始输出片段，便于诊断格式崩坏的原因（截断/围栏/思维链泄漏等）
        throw new Error(`Stage 1 输出无法解析为 JSON 对象：${clip(raw, 220)}`);
      }
      const inventory = normalizeInventory(parsed, { log, text: body });
      const underDelivered = inventory.points.length < threshold;
      if (underDelivered && attempt < 2) {
        // 低产（含截断救回后点数不足）：追加细化粒度指令重试一次。
        // 注意配额仍是软引导——重试是引导修正，不保证达到阈值；attempt 2 接受结果仅标记。
        const reason = repaired
          ? `输出被截断且仅救回 ${inventory.points.length} 点（阈值 ${threshold}）`
          : `仅产出 ${inventory.points.length} 点（阈值 ${threshold}）`;
        log(`  块 ${chunk.index} 交付不足：${reason}，追加细化指令重试`);
        lastPrompt = basePrompt + buildUnderDeliverySupplement({ quota, got: inventory.points.length, charLen: body.length });
        continue;
      }
      return { inventory, quota, prompt: lastPrompt, underDelivered, salvaged: !!repaired };
    } catch (e) {
      if (stop.stopped) throw e;
      lastErr = e;
      if (attempt < 2) log(`  块 ${chunk.index} 知识提取失败，阶段内重试：${e.message}`);
      else log(`  块 ${chunk.index} 知识提取重试后仍失败：${e.message}`);
      await sleep(3000);
    }
  }
  throw lastErr;
}

module.exports = {
  KNOWLEDGE_ANALYSIS_PROMPT_EN,
  KNOWLEDGE_PROMPT_VERSION,
  INDIVIDUAL_ASSESSMENT_PROMPT_EN,
  INDIVIDUAL_ASSESSMENT_PROMPT_VERSION,
  KNOWLEDGE_TYPES,
  SIGNIFICANCE_VALUES,
  GENERALIZABILITY_VALUES,
  QUANTITATIVE_STATUS_VALUES,
  KEEP_DISPOSITIONS,
  MIN_KNOWLEDGE_POINTS,
  MAX_KNOWLEDGE_POINTS,
  knowledgeQuotaFor,
  underDeliveryThreshold,
  buildUnderDeliverySupplement,
  stageMaxTokens,
  effectiveKnowledgePrompt,
  promptHash,
  buildKnowledgePrompt,
  normalizeAssessments,
  assessKnowledgeForChunk,
  normalizeInventory,
  extractKnowledgeForChunk,
};
