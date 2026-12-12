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

### Atomicity and Independent Examinability

#### Default Knowledge Unit

Each knowledge point must express ONE primary scientific claim: one claim, relationship, mechanism, definition, principle, quantitative relationship, model, empirical finding, or limitation.

A knowledge point may contain multiple sentences or clauses if they are necessary to express that single claim completely.

#### Independent Examinability Test

For every candidate knowledge point, apply this test:

1. Identify the distinct scientific claims contained in the proposition.
2. Determine whether any claim can independently support a meaningful, self-contained scientific question.
3. Determine whether independently examinable claims have distinct expected answers or scientific objectives.
4. If two or more claims can be independently examined, split them into separate knowledge points.
5. If the claims are inseparable components of one scientific mechanism, retain them together.

Do NOT merge claims simply because they:

- Appear in adjacent sentences or in the same paragraph.
- Belong to the same chapter or scientific topic.
- Use related scientific terminology.
- Participate in a broader scientific system.

#### Typical Cases Requiring Separation

Separate knowledge points when the source describes:

- Different physical mechanisms or processes.
- Independent relationships between different variables.
- A general scientific principle and a study-specific empirical finding.
- A scientific mechanism and a separate measurement or application method.
- A model formulation and separately examinable fitted parameters.
- A model's theoretical assumptions and an independent empirical performance result.
- Different models with distinct assumptions or applicability.
- Different limitations or consequences that have independent scientific meanings.

#### Cases That Must Remain Together

Do NOT split a knowledge point merely because it contains:

- Multiple variables.
- Multiple sentences.
- Multiple mathematical terms.
- Several necessary steps in one causal mechanism.
- Essential conditions and assumptions.
- A formula and the variables required to interpret it.
- Necessary qualifications defining the applicability of the same proposition.

A quantitative relationship normally retains its variables, mathematical form, and necessary assumptions together. A model proposition may retain its defining assumptions and applicability conditions when they jointly characterize that model. A long mathematical derivation may represent one coherent knowledge unit.

#### Relationship Preservation

When two scientific claims are separated, do not lose their relationship: represent scientifically meaningful relationships in "knowledge_relations" (a principle may found a model; a process may influence another; a formulation may describe a relationship; an empirical result may support or constrain an interpretation).

The existence of a relationship between two knowledge points is NOT a reason to merge them into one proposition.

#### Scientific Scope and Evidence Fidelity

Every proposition must preserve the scope and strength of its supporting evidence:

- Do not turn a qualified statement into a universal scientific claim.
- Preserve essential assumptions, conditions, uncertainty, and applicability.
- Do not introduce stronger terms such as "always", "only", "governing", or "directly causes" unless supported by the source.
- Do not replace the source's terminology with a stronger or more specific interpretation.
- Do not infer additional mechanisms merely to make a proposition more complete.
- Every "source_evidence" item must support the complete proposition, not just one clause within it.

If different clauses require unrelated evidence and represent independent claims, separate them.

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
const KNOWLEDGE_PROMPT_VERSION = "knowledge-analysis-v2";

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

// ---------------------------------------------------------------------------
// Stage 1B — Knowledge Atomicity Audit（知识原子性审计）：
// 介于 Stage 1 提取与 Stage 2 个体评估之间，检查命题边界（可拆分/改写/存疑），
// 只提出修改并应用 keep/split/rewrite，needs_review 保留人工复核标记；
// 不整盘重生成、不静默删除知识点、不臆造证据。失败时保留 Stage 1 原结果（管线层处理）。
// ---------------------------------------------------------------------------

const ATOMICITY_DECISIONS = new Set(["keep", "split", "rewrite", "needs_review"]);

const ATOMICITY_AUDIT_VERSION = "atomicity-audit-v1";

/**
 * 轻量结构预警信号（§9：只标记、不自动拆分/删除；作为 Stage 1B 的输入提示模型关注）。
 * 长命题/多分句可能完全科学合理（完整机制、公式、模型），最终判定靠语义审计。
 */
function atomicityWarningsOf(point) {
  const warnings = [];
  const prop = String(point?.proposition || "");
  if (prop.length > 700) warnings.push("very_long_proposition");
  const semicolons = (prop.match(/;/g) || []).length;
  if (semicolons >= 2) warnings.push("multiple_semicolon_clauses");
  const sentences = (prop.match(/[.!?]\s+[A-Z]/g) || []).length + 1;
  if (sentences >= 4) warnings.push("many_sentences");
  if (/[,;]\s*(however|but|whereas|although|while|in contrast|on the other hand)\b/i.test(prop)) warnings.push("contrastive_clauses");
  return warnings;
}

const ATOMICITY_AUDIT_PROMPT_EN = `# Role: Scientific Knowledge Atomicity Audit Expert

## Task

Audit the supplied Scientific Knowledge Inventory extracted from a scientific text chunk. Your job is to check PROPOSITION BOUNDARIES: whether each knowledge point expresses one primary, independently examinable scientific claim.

You are NOT regenerating the inventory. Review the existing knowledge points and only propose changes when necessary. Do not delete knowledge points. Do not change scientifically valid propositions merely to increase the count of knowledge points.

## Audit Dimensions

For each knowledge point, assess:

### A. Atomicity

Does the proposition express one primary scientific claim?

Decisions:

- "keep": one coherent, independently examinable knowledge unit.
- "split": multiple independently examinable claims have been merged.
- "rewrite": the knowledge unit is appropriate, but its wording or scientific scope is inaccurate.
- "needs_review": insufficient evidence to determine the appropriate granularity.

### B. Scientific Coherence

Do all clauses contribute to the same scientific objective? A proposition may contain multiple related variables or mechanisms if they jointly define one scientific relationship.

### C. Source Fidelity

Does the proposition preserve the scientific meaning and scope of the original text? Check for: overgeneralization; unsupported causal relationships; missing qualifications; changed quantitative relationships; stronger claims than the source supports; incorrect interpretation of technical terminology.

### D. Evidence Coverage

Does the evidence support the complete proposition? If a proposition contains multiple claims, each claim must be supported. Do not accept evidence that supports only the first clause of a compound proposition.

### E. Independent Questionability

Could the proposition support one focused, self-contained scientific question? This is a diagnostic dimension, not an automatic exclusion criterion. Do not confuse atomicity with independent scientific value: a supporting point may be unsuitable for an individual question yet essential for group question generation.

## Rules

- Do not split solely because a proposition is long.
- Do not use a fixed word-count threshold as a scientific decision rule.
- Do not force every knowledge point to contain only one sentence.
- Do not automatically split every formula, variable, assumption, or intermediate process.
- Do not delete low-significance knowledge points.
- Do not treat independent_value = false as an exclusion condition.
- If a split cannot be supported by distinct source evidence, do not force the split (choose "keep" or "needs_review" instead).
- The audit must not invent source evidence: every source_evidence item you emit must be an exact quotation from the supplied source text.
- When two claims are separated, their scientifically meaningful relationship (foundation, influence, mathematical description, empirical support or constraint) should be noted in "suggested_relations" so it can be recorded in knowledge_relations — a relationship is never a reason to keep claims merged.

## Output

Return valid JSON only:

{"atomicity_reviews":[{"node_id":"K1","decision":"split","reason":"one short sentence","issues":["multiple_primary_objectives"],"split_propositions":[{"proposition":"First independently examinable proposition.","source_evidence":["Exact supporting quotation."]},{"proposition":"Second independently examinable proposition.","source_evidence":["Exact supporting quotation."]}],"suggested_relations":[{"from_index":0,"to_index":1,"relationship":"short description","relation_type":"explanatory","direction":"UNDIRECTED","evidence":["Exact quotation."]}]}]}

Return exactly one review for every knowledge point, using the exact node IDs supplied. For "keep" populate only node_id/decision/reason. For "rewrite" populate proposition and source_evidence (exact quotations) in addition. For "needs_review" explain what is uncertain. "issues" entries use snake_case tags (e.g. multiple_primary_objectives, overgeneralization, unsupported_causation, evidence_covers_only_first_clause, mixed_principle_and_empirical, mixed_model_and_calibration). "suggested_relations" is optional and only for split decisions; from_index/to_index refer to positions within split_propositions. No extra fields.

## Structural Warning Signals (advisory only)

Some points carry pre-computed structural warnings. Treat them as attention hints, not decision rules: a long or multi-clause proposition can be scientifically appropriate when it describes one complete mechanism, formula, or model.

## Source Text
{{contextText}}

## Knowledge Inventory to Audit
{{inventory}}`;

/**
 * 校验并规范化 Stage 1B 审计输出。
 * 证据逐字校验：split 子命题与 rewrite 的新证据必须能在原文中逐字匹配，否则不应用
 * （split 子命题证据不足时该子命题被丢弃；存活不足 2 个 → 决策回退 keep 并记录原因）。
 * @returns {{reviews: Array, tallies: Object, dropped: string[]}}
 */
function normalizeAtomicityReviews(parsed, pointIds, { log = () => {}, text = "" } = {}) {
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.atomicity_reviews)) {
    throw new Error("审计输出缺少 atomicity_reviews 数组");
  }
  const ids = new Set(pointIds);
  const seen = new Set();
  const sourceText = String(text || "").replace(/\s+/g, " ").trim();
  const verbatim = (x) => {
    const q = String(x || "").replace(/\s+/g, " ").trim();
    if (!q) return null;
    return !sourceText || sourceText.includes(q) ? q : null;
  };
  const reviews = [];
  const dropped = [];
  for (const r of parsed.atomicity_reviews) {
    const nodeId = String((r && (r.node_id || r.nodeId)) || "").trim();
    if (!ids.has(nodeId) || seen.has(nodeId)) {
      dropped.push(`审计: 未知/重复 node_id（${nodeId || "空"}）`);
      continue;
    }
    seen.add(nodeId);
    let decision = String(r.decision || "").trim().toLowerCase();
    if (!ATOMICITY_DECISIONS.has(decision)) {
      dropped.push(`${nodeId}: 非法 decision（${decision || "空"}）→ 按 needs_review 兜底`);
      decision = "needs_review";
    }
    const reason = String(r.reason || "").trim().slice(0, 300);
    const issues = [...new Set((Array.isArray(r.issues) ? r.issues : []).map((x) => String(x || "").trim()).filter(Boolean))].slice(0, 8);
    const review = { node_id: nodeId, decision, reason, issues };

    if (decision === "split") {
      const raw = Array.isArray(r.split_propositions) ? r.split_propositions : [];
      const children = [];
      for (const c of raw) {
        const proposition = String((c && c.proposition) || "").trim();
        if (!proposition) continue;
        const evidence = (Array.isArray(c && c.source_evidence) ? c.source_evidence : [])
          .map(verbatim).filter(Boolean);
        if (!evidence.length) {
          dropped.push(`${nodeId}: split 子命题证据未逐字匹配原文，丢弃该子命题`);
          continue;
        }
        children.push({ proposition, sourceEvidence: evidence });
      }
      if (children.length < 2) {
        review.decision = "keep";
        review.reason = reason ? `${reason}（split 证据不足，回退 keep）` : "split 证据不足，回退 keep";
        review.issues = [...issues, "split_evidence_unsupported"];
      } else {
        review.splitPropositions = children;
        const rels = [];
        for (const s of Array.isArray(r.suggested_relations) ? r.suggested_relations : []) {
          const from = Number(s && s.from_index);
          const to = Number(s && s.to_index);
          const relationship = String((s && s.relationship) || "").trim();
          if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0 || from >= children.length || to >= children.length || from === to || !relationship) continue;
          const evidence = (Array.isArray(s && s.evidence) ? s.evidence : []).map(verbatim).filter(Boolean);
          const relationType = String((s && s.relation_type) || "other").trim().toLowerCase();
          const direction = String((s && s.direction) || "UNDIRECTED").trim().toUpperCase();
          rels.push({
            from, to, relationship,
            relationType: ["causal","mechanistic","mathematical_transformation","quantitative","dependency","comparison","sequence","conditional","scale_transition","structural","explanatory","other"].includes(relationType) ? relationType : "other",
            direction: ["A_TO_B","B_TO_A","BIDIRECTIONAL","UNDIRECTED"].includes(direction) ? direction : "UNDIRECTED",
            evidence,
          });
        }
        if (rels.length) review.suggestedRelations = rels;
      }
    } else if (decision === "rewrite") {
      const proposition = String((r && r.proposition) || "").trim();
      if (!proposition) {
        review.decision = "needs_review";
        review.reason = reason ? `${reason}（rewrite 缺少 proposition，转 needs_review）` : "rewrite 缺少 proposition，转 needs_review";
      } else {
        review.rewriteProposition = proposition;
        const evidence = (Array.isArray(r.source_evidence) ? r.source_evidence : []).map(verbatim).filter(Boolean);
        if (Array.isArray(r.source_evidence) && r.source_evidence.length && !evidence.length) {
          review.issues = [...issues, "rewrite_evidence_unsupported"];
          dropped.push(`${nodeId}: rewrite 证据未逐字匹配原文，保留原证据`);
        }
        if (evidence.length) review.rewriteEvidence = evidence;
      }
    }
    reviews.push(review);
  }
  for (const id of pointIds) {
    if (!seen.has(id)) {
      reviews.push({ node_id: id, decision: "keep", reason: "模型未返回该点的审计，按 keep 兜底", issues: ["not_audited"] });
    }
  }
  const tallies = { keep: 0, split: 0, rewrite: 0, needs_review: 0 };
  for (const r of reviews) tallies[r.decision]++;
  log(`  原子性审计：keep ${tallies.keep} / split ${tallies.split} / rewrite ${tallies.rewrite} / needs_review ${tallies.needs_review}`);
  return { reviews, tallies, dropped };
}

/**
 * 应用审计决策，产出新清单（原清单不被修改）：
 * - keep / needs_review：知识点原样保留（needs_review 带 atomicityAudit 标记供人工复核）；
 * - rewrite：替换命题（证据用审计证据或原证据），元数据保留 originalProposition/originalId；
 * - split：父点替换为多个子点（继承类型/显著性/锚点），子点带 parentId/parentProvenance；
 * - 全部点重编顺序 ID（K1..Kn），关系按 旧id→首个子点新id 重定向，悬空/重复关系剔除；
 * - 绝不静默删除：任何点都在新清单中保留或其子点替代。
 * @returns {{inventory: {overview, points, relations, dropped}, applied: Object}}
 */
function applyAtomicityDecisions(inventory, reviews, { log = () => {} } = {}) {
  const byId = new Map((reviews || []).map((r) => [r.node_id, r]));
  const points = [];
  const idMap = new Map(); // 旧 id → 重定向目标（新 id，split 父点 → 首个子点）
  const relations = [];
  const applied = { kept: 0, rewritten: 0, splitParents: 0, newChildren: 0, needsReview: 0, notAudited: 0, relationsRemapped: 0, relationsDropped: 0 };

  for (const p of inventory.points) {
    const r = byId.get(p.id) || { decision: "keep", reason: "审计未返回该点，按 keep 兜底", issues: ["not_audited"] };
    const meta = { decision: r.decision, reason: r.reason || "", issues: r.issues || [] };
    if (r.issues && r.issues.includes("not_audited")) applied.notAudited++;

    if (r.decision === "split" && Array.isArray(r.splitPropositions) && r.splitPropositions.length >= 2) {
      applied.splitParents++;
      const childIds = [];
      for (const c of r.splitPropositions) {
        const child = {
          ...p,
          proposition: c.proposition,
          sourceEvidence: c.sourceEvidence,
          independentValue: p.independentValue,
          atomicityAudit: {
            ...meta,
            parentId: p.id,
            parentProposition: p.proposition,
          },
        };
        childIds.push(points.push(child) - 1);
        applied.newChildren++;
      }
      // 父子/子子关系（来自 suggested_relations）：全部用临时索引，统一在重编 ID 后落地
      for (const s of r.suggestedRelations || []) {
        relations.push({
          _srcIdx: childIds[s.from],
          _tgtIdx: childIds[s.to],
          relationship: s.relationship,
          relationType: s.relationType,
          direction: s.direction,
          evidence: s.evidence,
        });
      }
      idMap.set(p.id, { idx: childIds[0] });
    } else {
      const point = { ...p };
      if (r.decision === "rewrite") {
        applied.rewritten++;
        point.proposition = r.rewriteProposition;
        if (r.rewriteEvidence && r.rewriteEvidence.length) point.sourceEvidence = r.rewriteEvidence;
        point.atomicityAudit = { ...meta, originalProposition: p.proposition, originalId: p.id };
      } else if (r.decision === "needs_review") {
        applied.needsReview++;
        point.atomicityAudit = meta;
      } else {
        applied.kept++;
        if (r.issues && r.issues.length) point.atomicityAudit = meta;
      }
      idMap.set(p.id, { idx: points.push(point) - 1 });
    }
  }

  // 重编顺序 ID + 关系重定向
  points.forEach((p, i) => { p.id = `K${i + 1}`; });
  const remapIdx = (oldId) => {
    const m = idMap.get(oldId);
    return m ? m.idx : null;
  };
  const seenRel = new Set();
  const outRelations = [];
  const pushRel = (srcIdx, tgtIdx, rel) => {
    if (srcIdx === null || tgtIdx === null || srcIdx === tgtIdx) { applied.relationsDropped++; return; }
    const key = `${srcIdx}|${tgtIdx}|${rel.relationship}`;
    if (seenRel.has(key)) { applied.relationsDropped++; return; }
    seenRel.add(key);
    outRelations.push({ ...rel, source: points[srcIdx].id, target: points[tgtIdx].id });
  };
  for (const rel of inventory.relations || []) {
    const srcIdx = remapIdx(rel.source);
    const tgtIdx = remapIdx(rel.target);
    if (srcIdx === null || tgtIdx === null) { applied.relationsDropped++; continue; }
    applied.relationsRemapped++;
    pushRel(srcIdx, tgtIdx, rel);
  }
  for (const rel of relations) pushRel(rel._srcIdx, rel._tgtIdx, rel);

  log(`  审计应用：rewrite ${applied.rewritten} · split ${applied.splitParents}→${applied.newChildren} 子点 · needs_review ${applied.needsReview} · 关系重定向 ${applied.relationsRemapped}`);
  return {
    inventory: { overview: inventory.overview, points, relations: outRelations, dropped: [...(inventory.dropped || [])] },
    applied,
  };
}

/**
 * 对单个 chunk 的清单执行 Stage 1B 原子性审计（独立调用，重读全文）。
 * @returns {Promise<{reviews, tallies, prompt}>}
 */
async function auditAtomicityForChunk({ chunk, inventory, settings, model, callModel = chatCompletion, tokens, log = () => {}, stop = { stopped: false }, signal, jsonMode = false }) {
  const cfg = (settings?.taskConfig?.knowledgeExtraction) || {};
  const body = String(chunk.content || "").trim();
  if (!body) throw new Error("块正文为空，无法审计");
  const points = (inventory && inventory.points) || [];
  if (!points.length) throw new Error("知识清单为空，无需审计");
  const invJson = points.map((p, i) => ({
    node_id: p.id,
    proposition: p.proposition,
    knowledge_type: p.knowledgeType,
    scientific_significance: p.scientificSignificance,
    warnings: atomicityWarningsOf(p),
    seq: i + 1,
  }));
  const prompt = fillTemplate(ATOMICITY_AUDIT_PROMPT_EN, {
    contextText: body,
    inventory: JSON.stringify(invJson, null, 1),
  });
  const timeoutMs = Math.max(5000, Number(cfg.timeoutMs) || 600000);
  const retries = Math.max(0, Math.min(3, Number(cfg.retries) ?? 1));
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const out = await callModel(
        { ...model, maxTokens: stageMaxTokens(model, points.length * 90), jsonMode: jsonMode === true },
        prompt,
        { timeoutMs, retries, signal, tokens, stage: `原子性审计(块${chunk.index})` }
      );
      const raw = String(out || "");
      const parsed = extractJsonFromLLMOutput(raw);
      if (parsed === undefined || parsed === null || typeof parsed !== "object") {
        throw new Error(`审计输出无法解析为 JSON 对象：${clip(raw, 220)}`);
      }
      return { ...normalizeAtomicityReviews(parsed, points.map((p) => p.id), { log, text: body }), prompt };
    } catch (e) {
      if (stop.stopped) throw e;
      lastErr = e;
      if (attempt < 2) log(`  块 ${chunk.index} 原子性审计失败，阶段内重试：${e.message}`);
      else log(`  块 ${chunk.index} 原子性审计重试后仍失败：${e.message}`);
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

Re-extract the FULL inventory, applying the Atomicity and Independent Examinability rules at full rigor:

- Identify every independently examinable scientific claim in the text (each distinct formula or equation that can stand alone as an examinable claim, each definition, assumption, boundary condition, approximation, empirical value, and stated limitation).
- Give EACH independently examinable claim its OWN knowledge point.
- Keep one coherent mechanism, derivation chain, or model description together when its steps are inseparable; do not fragment complete mechanisms into trivial pieces.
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
  ATOMICITY_AUDIT_PROMPT_EN,
  ATOMICITY_AUDIT_VERSION,
  ATOMICITY_DECISIONS,
  atomicityWarningsOf,
  normalizeAtomicityReviews,
  applyAtomicityDecisions,
  auditAtomicityForChunk,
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
