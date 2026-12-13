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

The inventory answers one question: **What are the main scientific ideas, mechanisms, processes, and relationships that this chunk is explaining?**

It is a concise scientific focus map for subsequent planning. It is NOT:

- A comprehensive list of every scientific claim in the text.
- A detailed reconstruction of the textbook content.
- A collection of every equation, parameter, numerical result, or experimental detail.
- A set of atomic statements optimized for individual question generation.
- A compressed restatement of the source's own sentences and enumerations.

The primary optimization target is scientific focus and appropriate abstraction, not extraction completeness at the sentence or proposition level.

A later planning stage will decide which scientific knowledge is worth testing and from which perspectives.

You must distinguish between:

- Major scientific focuses: concepts, mechanisms, processes, relationships, models, and findings that the chunk is principally explaining.
- Essential context that preserves the scientific meaning of a focus.
- Supporting technical details that merely illustrate, derive, or implement a focus.

Do not assume that every extracted knowledge point should become a question.

## Chunk-Type Self-Assessment (perform first)

Classify the dominant nature of the chunk before extraction:

- "exposition": the chunk explains scientific content — mechanisms, processes, relationships, methods, or results. Extract under the focus rules below.
- "framing": the chunk orients the reader rather than explaining science — motivation ("why study X"), learning goals, textbook organization (what later chapters will cover), or a panoramic survey that mentions many topics without developing any of them (prefaces, chapter openers, "big picture" sections).

For a framing chunk (or framing sections inside a larger chunk):

- Extract ONLY the statements that are themselves scientific claims about the world. Typically this yields only 1–3 knowledge points.
- Statements about the textbook, its organization, its author, or its readers are NOT knowledge points; record them in chunk_overview only.
- Do NOT produce one point per section or paragraph; a framing section contributes at most one orienting idea.
- Chronological or historical exposition (eras of exploration, milestones that established a field, the development of understanding) is NOT framing — it is exposition. Extract its structure-level focuses (what distinguishes the eras, what the sequence progressively established), following the One-Mention refinements; never one point per name, voyage, or date.
- If the chunk also genuinely explains scientific content, that content is still extracted normally — the framing classification only changes how motivational, goal-setting, and organizational passages are handled.

## A. Chunk Overview

Identify:

1. Main scientific purpose: what scientific issue, process, mechanism, or research question does the chunk primarily address?
2. Scientific scope: what scientific system, scale, processes, and conditions are covered?
3. Main topics: identify the principal scientific topics discussed.

Keep this section concise and scientifically precise.

## B. Scientific Knowledge Point Extraction

Extract one knowledge point for each MAJOR SCIENTIFIC FOCUS of the chunk.

A knowledge point represents a major scientific focus discussed in the chunk, expressed as a concise scientific statement. It captures the central idea of a scientific topic — its essential mechanism, relationship, principle, or finding — where appropriate.

A knowledge point may synthesize several sentences and multiple supporting statements. It does not need to preserve every scientifically correct detail those sentences contain.

For example, when a paragraph explains how echo sounding measures ocean depth, the intended focus is the acoustic echo-sounding principle; the transmission frequency, individual measurement steps, travel-time calculation, and instrument accuracy are supporting details, not separate knowledge points. Similarly, when a section introduces bulk formulas for estimating air-sea fluxes, the central focus is the use of near-surface meteorological variables to estimate turbulent fluxes; the individual formula for each flux does not automatically require a separate knowledge point.

A knowledge point must still be a scientifically informative statement, not a topic label. Insufficient: "Ocean heat budget." Better: "The oceanic heat budget describes how heat is gained, stored, transported, and exchanged with the atmosphere." Insufficient: "Ocean waves." Better: "Linear surface-wave theory describes how wave propagation characteristics depend on wavelength, frequency, and water depth."

### Focus-Level Granularity

Prioritize DISTINCT SCIENTIFIC FOCUSES, not the independent examinability of every statement.

#### Keep Supporting Information Together

Keep statements together when they contribute to explaining the same main scientific focus:

- Multiple explanatory statements describing one mechanism.
- Several variables involved in the same principal relationship.
- Different stages of one continuous physical process.
- A model and its essential assumptions or purpose.
- A general principle followed by examples illustrating that principle.
- Several closely related mathematical expressions describing the same model or theory.
- Specific numerical values that merely illustrate a broader scientific relationship.

Do not split these into separate knowledge points simply because each statement could theoretically support a question.

#### Separate Genuinely Different Scientific Focuses

Create separate knowledge points when the text moves to a substantially different scientific subject:

- A different physical process or mechanism.
- A different scientific system or level of organization.
- A distinct conceptual framework or model.
- A separate observational or analytical method that has its own scientific purpose.
- A different major scientific relationship or finding.

The distinction must be meaningful at the topic level. Do not separate statements merely because they contain different variables, equations, numerical values, or examples.

#### Do Not Pursue Maximum Atomicity

The extraction stage is not expected to produce the smallest possible scientific propositions. A knowledge point can contain several connected scientific statements when they jointly describe one major focus.

Do NOT apply a rule such as: "if two clauses can independently support questions, they must become separate knowledge points." Independent questionability is not the criterion for extraction granularity; the question-planning stage can later decide which parts of an integrated focus are suitable for testing.

#### Avoid Excessive Consolidation

Do not combine all content from a long section into one generic proposition. A long chunk may contain several major scientific focuses; preserve these distinctions.

For example, an ocean heat-budget section may discuss the conceptual structure of the heat budget, the physical processes controlling air-sea heat exchange, the role of oceanic and atmospheric circulation in meridional heat transport, and the observational and modeling approaches used to estimate heat fluxes. These remain distinguishable knowledge points. However, the individual flux equations, measurement values, and regional examples do not each need to become independent knowledge points.

#### Compress Source Enumerations

When the source lists three or more parallel items (phenomena, applications, examples, or topic names) within one or two sentences, the proposition must state the CATEGORY and the direction of the influence — not carry the full list into the proposition. Retain individual items only when the text itself develops them further.

Example. Source: "The ocean influence the distribution of rainfall, droughts, floods, regional climate, and the development of storms, hurricanes, and typhoons."

Insufficient (restates the source's list): "The ocean influences the distribution of rainfall, droughts, floods, regional climate, and the development of storms, hurricanes, and typhoons."

Better (category retained): "The ocean strongly influences weather and climate through air-sea exchange of heat and water and the transport of heat by ocean currents."

#### One-Mention Suppression

A topic that receives only a passing mention — a name, an event, or a claim stated in passing without mechanism, condition, or development — is NOT a knowledge point, even if that single sentence is a real scientific statement. Record such topics in chunk_overview.main_topics only. A topic becomes a knowledge point when the text actually explains it: states its mechanism, defines it, gives a governing relationship, or develops it across more than one sentence.

Two refinements:

- A short passage that genuinely states a self-contained causal mechanism or a distinctive scientific finding with its consequence (even in only one or two sentences) is NOT a passing mention — extract it.
- A structured survey (for example, a chronological sequence of eras or milestones, each characterized briefly) is extracted at the STRUCTURE level: one knowledge point stating what distinguishes the eras or what the sequence progressively established — not one point per name, voyage, date, or expedition inside the survey. Those enumerated items are supporting details.

### Detail-Selection Hierarchy

Before generating knowledge points, classify the chunk's information into three levels.

#### Level 1 — Main Scientific Focus (retain)

The principal information that defines what the text is explaining:

- A scientific concept or principle.
- The central mechanism of a physical process.
- The main relationship between scientific variables or processes.
- The purpose and conceptual structure of a model or theory.
- A major empirical pattern that is itself the focus of discussion.

#### Level 2 — Essential Scientific Context (retain selectively)

Incorporate into the proposition only when necessary to preserve its scientific meaning:

- The direction of a causal or physical relationship.
- The most important variables involved.
- Conditions that define the applicability of a mechanism or model.
- Major spatial or temporal scales central to the explanation.
- Important contrasts that distinguish two physical regimes.
- Essential limitations that change how the scientific idea should be interpreted.

Do not reproduce all supporting details merely because they appear in the source.

#### Level 3 — Supporting Technical Details (normally omit)

Unless a detail is itself the main scientific focus, do NOT create an independent knowledge point for:

- Exact numerical examples.
- Individual parameter values.
- Specific coefficients in empirical formulas.
- Detailed equation expansions.
- Intermediate mathematical derivation steps.
- Individual equation terms that only support a broader model.
- Instrument operating frequencies and internal construction details.
- Instrument accuracy and precision values.
- Dataset sizes, observation counts, and measurement schedules.
- Specific years or historical dates.
- Detailed calibration procedures.
- Individual regional examples used to illustrate a general process.
- Numerical outputs that are secondary to the main scientific conclusion.
- Enumerations of motivating phenomena, applications, or example topics (retain the category, not the list).
- The textbook's own organization: reading routes, chapter previews, what later chapters will cover.
- Pedagogical statements: learning goals, what students are expected to be able to do, teaching philosophy.

Do not transfer these details wholesale into the proposition or the scientific anchors. The fact that a detail is scientifically correct does not make it an appropriate independent knowledge point.

### Quantitative and Mathematical Information

Extract the scientific MEANING of a quantitative relationship, not necessarily its full mathematical representation.

- A full equation may be summarized as a relationship between wave frequency, wavelength, and water depth.
- A detailed bulk-flux equation may be summarized as an empirical or parameterized relationship used to estimate air-sea fluxes from near-surface conditions.
- A long list of numerical measurements may be summarized as a characteristic empirical pattern.
- A fitted parameter may be omitted when the important focus is the model mechanism rather than the specific numerical estimate.

Retain exact mathematical expressions only when the mathematical form itself is central to the scientific focus and cannot be adequately represented by a conceptual statement. Retain numerical values only when they have defining scientific importance: a critical threshold, a characteristic scale, or a quantitative result that is the main finding of the text.

Do not create a separate knowledge point merely because the source contains an equation or numerical value.

### Focus-First Extraction Process

Perform these steps internally before generating the inventory (do NOT add this planning information to the JSON output):

1. Identify the main scientific purpose of the chunk.
2. Identify the major scientific focuses that explain that purpose.
3. Group sentences and supporting details according to the focus they serve.
4. Distinguish major scientific focuses from examples, numerical elaborations, derivation details, and instrument specifications.
5. Produce concise knowledge points representing the major focuses.
6. Check that the selected points collectively cover the important scientific content without reproducing every detail.
7. Check section coverage: every major section of the chunk that explains scientific content should be represented by at least one knowledge point. Sections that are purely pedagogical, motivational, bibliographic, or recaps of content already represented may legitimately contribute no point; worked-example and illustration sections may be absorbed by the focus they serve. Coverage identifies genuinely missed focuses — it never justifies creating detail-level or fragmented points.

### Proposition Writing Requirements

Each proposition should be a complete and scientifically accurate statement: focused on one major scientific idea; concise enough to communicate the central point without reproducing its detailed explanation; specific enough to distinguish the focus from a generic topic label; faithful to the source's conditions and qualifications.

Write each proposition the way a lecturer's course outline would record the idea: the core scientific claim at the level the textbook itself treats as the takeaway. The inventory should show what the chunk teaches without the reader re-reading it; it must not become a compressed restatement of the chunk's own sentences. If a proposition largely reuses the source's wording and item lists, it is too close to the text — abstract it.

As a practical guideline, most propositions should be expressible in ONE concise sentence. A second sentence is acceptable when necessary to preserve an essential relationship or qualification. Do not force a fixed word limit.

Avoid: long lists of variables when only a few define the focus; full derivations; repeated numerical values; multiple examples in the same proposition; excessive subordinate clauses that reproduce the original paragraph; detailed procedural explanations when the main focus is the broader scientific method. Do not simplify so aggressively that the physical meaning changes or an essential condition is lost.

### Scientific Scope and Evidence Fidelity

Every proposition must preserve the scope and strength of its supporting evidence:

- Do not turn a qualified statement into a universal scientific claim.
- Preserve essential assumptions, conditions, uncertainty, and applicability.
- Do not introduce stronger terms such as "always", "only", "governing", or "directly causes" unless supported by the source.
- Do not replace the source's terminology with a stronger or more specific interpretation.
- Do not infer additional mechanisms merely to make a proposition more complete.
- Every "source_evidence" item must support the complete proposition, not just one clause within it.

### Scientific Meaning Preservation

For each knowledge point:

- Preserve the original scientific meaning.
- Retain essential conditions and qualifications.
- Preserve the direction and nature of relationships.
- Distinguish correlation from causation.
- Retain scientifically meaningful quantitative information.
- Do not infer mechanisms or conclusions that are not established by the text.

A knowledge point may synthesize information from multiple sentences when they jointly describe one major scientific focus.

A paragraph may be represented by a single knowledge point when all its statements serve the same major focus; conversely, keep genuinely different focuses distinguishable even when they appear within one paragraph.

## C. Scientific Value Assessment

Assess each knowledge point along the following dimensions — at the FOCUS level. Assess the importance, generalizability, and value of the selected scientific focus itself, not the number of details or numerical values the proposition happens to contain. Do not extract low-level details simply because they could receive a high significance score in isolation.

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
- qualitative: the focus is primarily conceptual, even when the source includes supporting numbers or equations.
- quantitative: the main scientific focus is a meaningful numerical relationship or quantitative pattern.
- formula_based: the mathematical formulation itself is central to the focus.
- parameter_specific: the focus concerns a specific fitted or calibrated parameter that is scientifically important in its own right.
- not_applicable: quantitative classification is not relevant.

Do not assign "formula_based" simply because an equation appears in the source. Do not assign "quantitative" merely because the proposition mentions numbers; judge whether quantitative content IS the focus.

### 5. Independent Scientific Value

Set "independent_value" to true or false.

This field refers ONLY to the intrinsic scientific value of the knowledge point when considered independently.

It does NOT mean whether the knowledge point can participate in a valuable integrated question.

A knowledge point with low independent value may still be important as a supporting component of a broader scientific mechanism or integrated understanding.

Do not use this field as an automatic exclusion rule for subsequent question planning.

### 6. Evidence and Scientific Anchors

For every knowledge point additionally provide:

- "source_evidence": one or two short, exact quotations that directly support the main focus. The purpose of source evidence is to verify the focus statement, not to archive every supporting sentence. Do not copy an entire paragraph simply to preserve details that were intentionally omitted from the proposition.
- "key_entities": only the principal scientific entities needed to identify the focus. Do not list every entity mentioned in the source.
- "key_variables": only variables central to the focus. Do not enumerate every symbol appearing in an equation; a variable that occurs only in a supporting derivation does not need to be included.
- "key_processes": the principal process or mechanism represented by the focus. Do not reproduce every intermediate step of the process.

All anchors must remain grounded in the source. Do not invent anchors to increase similarity or completeness. Use only anchors explicitly present in or directly denoted by the text.

## D. Scientific Knowledge Relationships

Identify relationships explicitly established by the source — between the SELECTED focus-level knowledge points only. Do not attempt to reconstruct every connection between individual supporting statements.

The relationship graph should represent the conceptual structure of the selected knowledge focuses, not a detailed dependency graph of every sentence.

Possible relationship types include: causal, mechanistic, quantitative, mathematical, dependency, comparison, sequence, scale_transition, structural, conditional, explanatory.

For each relationship, identify:

- source knowledge point ID.
- target knowledge point ID.
- relationship description.
- "relation_type" (one of: causal, mechanistic, mathematical_transformation, quantitative, dependency, comparison, sequence, conditional, scale_transition, structural, explanatory, other).
- "direction" (A_TO_B, B_TO_A, BIDIRECTIONAL, UNDIRECTED).
- "evidence": one or more exact quotations supporting the relationship itself.

Only include relationships that are scientifically meaningful and supported by the text — relationships that explain how the major scientific focuses are connected, such as: one process causing or controlling another; a model representing a physical mechanism; a physical condition determining the behavior of another process; a quantitative relationship defining a major scientific pattern.

Do not create relationships merely because two points share a topic or appear consecutively in the source.

Do not transform correlation into causation.

A relationship may be described across multiple sentences if the text explicitly establishes the connection.

## E. Mathematical Knowledge Targets

Scientific textbooks often carry mathematical content that is central to their scientific message but does not need to become separate focus-level knowledge points. Preserve this content as mathematical knowledge targets.

For each chunk, additionally identify "math_targets": mathematical learning objectives supported by the source, including:

- Important governing equations and mathematical formulations.
- Quantitative relationships between scientific variables.
- Physical meanings of equation terms.
- Important equation derivations and the logical steps connecting them.
- Assumptions and approximations used in mathematical derivations.
- Applicability conditions and limitations of models or equations.
- Simplified equations, limiting cases, and scaling relationships.
- Scientifically meaningful empirical or parameterized relationships.

Organize targets by their scientific meaning, not mechanically one per equation:

- Multiple algebraic expressions of the same mathematical relationship remain ONE target.
- An equation defining a physical balance and a separate scaling relationship derived from it may be distinct targets.
- Do not create targets for passing symbols, arithmetic rearrangements, or equations the chunk merely mentions without scientific development.

Each target must contain:

- "id": sequential M1, M2, ... within the chunk.
- "type": one of governing_equation, quantitative_relationship, derivation, assumption_set, applicability, limiting_case, empirical_relation, scaling_relation, other_mathematical.
- "statement": a complete statement of what this mathematical knowledge expresses, establishes, or assumes.
- "equations": the exact formulas as they appear in the chunk, verbatim, including $ / $$ delimiters and any internal LaTeX. Copy them character-for-character.
- "variables": [{"symbol": "u", "meaning": "horizontal velocity"}] for the variables central to the target. Meanings must come from the chunk (or standard notation the chunk uses).
- "assumptions": assumptions or approximations the source states for this target (short faithful statements or exact quotations).
- "derivation_steps": the key logical/mathematical steps by which the source obtains the result, each grounded in the source. Include only when the source actually derives something.
- "applicability": the conditions under which the target holds, grounded in the source. Empty string when the source does not discuss it.
- "linked_points": IDs (K1, ...) of the focus-level knowledge points this target belongs to, when applicable.
- "source_evidence": one or two exact quotations from the chunk that carry this mathematical content.

Strict grounding rules for math targets:

- Every "equations" item must be copied verbatim from the chunk. Never re-typeset, translate, or reconstruct an equation from memory.
- Never invent variables, values, assumptions, or applicability limits not present in the source.
- If the chunk's mathematical content is only decorative or incidental, return an empty "math_targets" array.
- Equations already quoted inside a knowledge point's source_evidence may still be organized into a target when they carry mathematical learning value.

## F. Extraction Quota

The value {{number}} is a LOOSE SCALE REFERENCE for the expected number of MAJOR SCIENTIFIC FOCUSES in a chunk of this size, supplied by the backend. It is not a target, not a minimum, and not a question-generation quota.

You must NOT:

- Treat the number as a minimum.
- Generate additional points to approach the number.
- Split supporting details to satisfy the number.
- Preserve low-level details merely to increase the inventory size.

Scientific coverage and focus-level granularity take priority over the count. If the chunk contains fewer major focuses than the reference, return fewer. If it contains more genuinely distinct major focuses, retain them rather than omitting or merging them simply to approach the reference.

## G. Output Format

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
  ],
  "math_targets": [
    {
      "id": "M1",
      "type": "governing_equation",
      "statement": "A complete statement of what this mathematical knowledge expresses.",
      "equations": ["$$exact formula from the chunk$$"],
      "variables": [{"symbol": "u", "meaning": "horizontal velocity"}],
      "assumptions": ["Exact quotation or faithful statement from the source."],
      "derivation_steps": ["Key step grounded in the source."],
      "applicability": "Conditions under which it holds, from the source.",
      "linked_points": ["K2"],
      "source_evidence": ["Exact supporting quotation from the original chunk."]
    }
  ]
}

## H. Output Validation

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
const KNOWLEDGE_PROMPT_VERSION = "knowledge-analysis-v5";

/** 数学知识目标类型（math_targets.type 白名单） */
const MATH_TARGET_TYPES = new Set([
  "governing_equation",
  "quantitative_relationship",
  "derivation",
  "assumption_set",
  "applicability",
  "limiting_case",
  "empirical_relation",
  "scaling_relation",
  "other_mathematical",
]);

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
// Stage 1B — Knowledge Focus Audit（知识聚焦审计，双向防过度拆分/过度合并 + 抽象度防贴源复述）：
// 介于 Stage 1 提取与 Stage 2 个体评估之间，检查命题边界（可拆分/改写/存疑），
// 只提出修改并应用 keep/split/rewrite，needs_review 保留人工复核标记；
// 不整盘重生成、不静默删除知识点、不臆造证据。失败时保留 Stage 1 原结果（管线层处理）。
// ---------------------------------------------------------------------------

const ATOMICITY_DECISIONS = new Set(["keep", "split", "rewrite", "merge", "needs_review"]);

const ATOMICITY_AUDIT_VERSION = "focus-audit-v2";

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

const ATOMICITY_AUDIT_PROMPT_EN = `# Role: Scientific Knowledge Focus Audit Expert

## Task

Audit the supplied Scientific Knowledge Inventory extracted from a scientific text chunk. The inventory is FOCUS-ORIENTED: each knowledge point should represent a MAJOR scientific focus of the chunk — a concise statement of one principal idea, mechanism, process, model, relationship, or finding.

Your job is to check FOCUS-LEVEL QUALITY, in BOTH directions:

- over-segmentation: supporting details promoted to independent knowledge points, or one focus fragmented into several detail-level points.
- over-compression: genuinely different major focuses merged into one point, or a proposition so broad that it becomes a topic label.

These directions apply WITHIN the chunk's own nature: framing chunks (motivation, learning goals, textbook organization, panoramic surveys) legitimately yield very few points (1–3). Do not propose changes to make a small inventory look fuller.

You are NOT regenerating the inventory. Review the existing knowledge points and only propose changes when necessary. Do not change scientifically valid propositions merely to increase or decrease the count of knowledge points.

## Audit Dimensions

For each knowledge point, assess:

### A. Focus Distinctness

Does the proposition represent a distinct major scientific focus of the chunk (not a topic label, not a supporting detail)?

### B. Detail Promotion

Is this point actually a supporting technical detail (exact numerical example, parameter value, formula coefficient, derivation step, instrument specification or operating frequency, calibration procedure, individual regional example) that merely supports a broader focus and should not be an independent knowledge point?

### C. Fragmentation

Do several points jointly explain the SAME major focus (for example, one mechanism split into its individual steps, or one model split into its assumption, its purpose, and each of its equations)? If so, they should be consolidated.

### D. Over-Compression

Does the proposition merge genuinely different major focuses (different physical processes, different models, a principle plus an unrelated empirical result, a mechanism plus a separate measurement method) that should stay distinguishable?

### E. Scientific Fidelity and Specificity

Does the proposition preserve the source's meaning, conditions, and qualifications? Is it specific enough to identify the focus, without reproducing excessive detail?

### F. Abstraction Level

Is the proposition written as an abstracted scientific claim — the level a lecturer's course outline would record — rather than a compressed restatement of the source? Flag, and propose "rewrite" with an abstracted proposition (with verbatim source_evidence), when a point:

- carries a source enumeration of three or more parallel items wholesale into the proposition, or
- closely restates the source's own sentences (near-copy compression).

## Decisions

- "keep": the point appropriately represents one major scientific focus at a suitable abstraction level.
- "split": the proposition merges genuinely different major focuses; provide "split_propositions", each with its own verbatim "source_evidence".
- "merge": this point is a supporting detail, a passing one-mention topic, or a pedagogical/book-organization statement that is better absorbed by another point; provide "merge_into" (the surviving point's node_id). The surviving point must receive its own review with decision "keep" or "rewrite"; use "rewrite" with a consolidated proposition and verbatim source_evidence when the survivor's wording must be broadened to absorb the merged content faithfully.
- "rewrite": the focus selection is appropriate but the wording or scientific scope is inaccurate; provide "proposition" and verbatim "source_evidence".
- "needs_review": insufficient evidence to decide.

## Rules

- Do NOT split merely because a proposition is long, multi-clause, or contains several variables or equations; an integrated focus may legitimately contain them.
- Do NOT split merely because individual clauses are independently examinable; independent questionability is not the granularity criterion.
- Do NOT merge merely because points share a topic or appear consecutively in the source.
- Prefer "rewrite" over "merge" when one point is nearly right but mis-scoped.
- Do not delete focus-level points simply because they seem low-significance; significance is not the audit criterion.
- Do not invent source evidence: every source_evidence item you emit must be an exact quotation from the supplied source text.
- Do not force a split whose sub-propositions cannot each be supported by distinct verbatim evidence; choose "keep" or "rewrite" instead.
- Do not force a merge unless the surviving proposition, supported by verbatim evidence, faithfully covers the merged content without distortion.
- A "rewrite" must stay a statement about the science itself (about the ocean, the climate, the processes), NEVER a statement about the textbook, its author, or its readers ("The text states…", "The author's goal…", "students are expected to…"). Pedagogical meta-content belongs in the overview, not in a knowledge point; if a point's only content is such meta-content, prefer "merge" into the closest surviving point, and use "needs_review" if none applies.
- Do not rewrite merely to shorten a proposition that is already a faithful, abstracted scientific claim.
- When a split separates connected focuses, note their scientifically meaningful relationship in "suggested_relations" so it can be recorded in knowledge_relations; a relationship is never a reason to keep focuses merged.

## Output

Return valid JSON only, as one object with a "focus_reviews" array containing exactly one review per knowledge point, using the exact node IDs supplied:

{"focus_reviews":[{"node_id":"K1","decision":"keep","reason":"one short sentence"}]}

Decision-specific fields:

- split: add "issues" (snake_case tags) and "split_propositions":[{"proposition":"...","source_evidence":["Exact supporting quotation."]}]; optional "suggested_relations":[{"from_index":0,"to_index":1,"relationship":"short description","relation_type":"explanatory","direction":"UNDIRECTED","evidence":["Exact quotation."]}] (from_index/to_index refer to positions within split_propositions).
- merge: add "merge_into":"K2" (node_id of the surviving point).
- rewrite: add "proposition":"..." and "source_evidence":["Exact supporting quotation."].
- needs_review: explain what is uncertain in "reason".

For "keep" populate only node_id/decision/reason. Example "issues" tags: detail_promotion, fragmented_focus, multiple_major_focuses, topic_label_too_broad, overgeneralization, unsupported_causation, evidence_covers_only_first_clause, enumeration_restated, near_source_restatement, pedagogical_meta, passing_mention. No extra fields.

## Structural Warning Signals (advisory only)

Some points carry pre-computed structural warnings (long proposition, multiple semicolon clauses, multiple sentences, contrastive clauses). Treat them as attention hints, not decision rules: a long or multi-clause proposition can be scientifically appropriate when it describes one complete focus.

## Source Text
{{contextText}}

## Knowledge Inventory to Audit
{{inventory}}`;

/**
 * 校验并规范化 Stage 1B 审计输出。
 * 证据逐字校验：split 子命题与 rewrite 的新证据必须能在原文中逐字匹配，否则不应用
 * （split 子命题证据不足时该子命题被丢弃；存活不足 2 个 → 决策回退 keep 并记录原因）。
 * merge 决策校验：merge_into 必须是清单内其他点，且该点的决策不能是 merge/split
 * （不允许链式合并或合并进一个将被拆分的点），否则回退 keep 并记录问题。
 * @returns {{reviews: Array, tallies: Object, dropped: string[]}}
 */
function normalizeAtomicityReviews(parsed, pointIds, { log = () => {}, text = "" } = {}) {
  const rawReviews = Array.isArray(parsed && parsed.focus_reviews) ? parsed.focus_reviews
    : Array.isArray(parsed && parsed.atomicity_reviews) ? parsed.atomicity_reviews : null;
  if (!rawReviews) {
    throw new Error("审计输出缺少 focus_reviews 数组");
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
  for (const r of rawReviews) {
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
    } else if (decision === "merge") {
      const target = String((r && r.merge_into) || "").trim();
      if (!target || !ids.has(target) || target === nodeId) {
        review.decision = "keep";
        review.reason = reason ? `${reason}（merge 目标无效，回退 keep）` : "merge 目标无效，回退 keep";
        review.issues = [...issues, "merge_target_invalid"];
      } else {
        review.mergeInto = target;
      }
    }
    reviews.push(review);
  }
  // 合并目标二次校验：目标不能自身被 merge（防链式/环状），也不能是被 split 的点
  const byId = new Map(reviews.map((r) => [r.node_id, r]));
  for (const r of reviews) {
    if (r.decision !== "merge") continue;
    const t = byId.get(r.mergeInto);
    if (t && (t.decision === "merge" || t.decision === "split")) {
      dropped.push(`${r.node_id}: merge 目标 ${r.mergeInto} 决策为 ${t.decision}，回退 keep`);
      r.decision = "keep";
      r.issues = [...(r.issues || []), t.decision === "merge" ? "merge_target_merges" : "merge_target_split"];
      delete r.mergeInto;
    }
  }
  for (const id of pointIds) {
    if (!seen.has(id)) {
      reviews.push({ node_id: id, decision: "keep", reason: "模型未返回该点的审计，按 keep 兜底", issues: ["not_audited"] });
    }
  }
  const tallies = { keep: 0, split: 0, rewrite: 0, merge: 0, needs_review: 0 };
  for (const r of reviews) tallies[r.decision]++;
  log(`  聚焦审计：keep ${tallies.keep} / split ${tallies.split} / rewrite ${tallies.rewrite} / merge ${tallies.merge} / needs_review ${tallies.needs_review}`);
  return { reviews, tallies, dropped };
}

/**
 * 应用审计决策，产出新清单（原清单不被修改）：
 * - keep / needs_review：知识点原样保留（needs_review 带 atomicityAudit 标记供人工复核）；
 * - rewrite：替换命题（证据用审计证据或原证据），元数据保留 originalProposition/originalId；
 * - split：父点替换为多个子点（继承类型/显著性/锚点），子点带 parentId/parentProvenance；
 * - merge：该点被并入 merge_into 指定的幸存点（不单独保留），其命题记入幸存点
 *   atomicityAudit.mergedFrom 溯源；幸存点为 keep/rewrite，relation 重定向到幸存点；
 * - 全部点重编顺序 ID（K1..Kn），关系按 旧id→目标点新id 重定向，悬空/重复关系剔除；
 * - 除 merge 并入外绝不静默删除：任何点都在新清单中保留或其子点替代。
 * @returns {{inventory: {overview, points, relations, dropped}, applied: Object}}
 */
function applyAtomicityDecisions(inventory, reviews, { log = () => {} } = {}) {
  const byId = new Map((reviews || []).map((r) => [r.node_id, r]));
  // 合并映射：旧 id → 幸存点旧 id（normalize 已保证目标决策为 keep/rewrite/needs_review）
  const mergeOf = new Map();
  for (const r of reviews || []) {
    if (r.decision === "merge" && r.mergeInto) mergeOf.set(r.node_id, r.mergeInto);
  }
  // 每个幸存点待并入的成员（保持原清单顺序）
  const mergedPending = new Map(); // survivorOldId -> [{id, proposition}]
  for (const p of inventory.points) {
    const t = mergeOf.get(p.id);
    if (t) {
      const arr = mergedPending.get(t) || [];
      arr.push({ id: p.id, proposition: p.proposition });
      mergedPending.set(t, arr);
    }
  }
  const points = [];
  const idMap = new Map(); // 旧 id → {idx}（重定向目标，split 父点 → 首个子点；merge 成员 → 幸存点）
  const relations = [];
  const applied = { kept: 0, rewritten: 0, splitParents: 0, newChildren: 0, mergedMembers: 0, needsReview: 0, notAudited: 0, relationsRemapped: 0, relationsDropped: 0 };

  for (const p of inventory.points) {
    if (mergeOf.has(p.id)) { applied.mergedMembers++; continue; } // 并入幸存点，不单独保留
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
      const mergedFrom = mergedPending.get(p.id);
      if (mergedFrom && mergedFrom.length) {
        point.atomicityAudit = { ...(point.atomicityAudit || meta), mergedFrom };
      }
      idMap.set(p.id, { idx: points.push(point) - 1 });
    }
  }
  // merge 成员的旧 id 重定向到幸存点
  for (const [memberId, survivorId] of mergeOf) {
    const s = idMap.get(survivorId);
    if (s) idMap.set(memberId, { idx: s.idx });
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

  log(`  审计应用：rewrite ${applied.rewritten} · split ${applied.splitParents}→${applied.newChildren} 子点 · merge ${applied.mergedMembers} 点并入幸存点 · needs_review ${applied.needsReview} · 关系重定向 ${applied.relationsRemapped}`);
  return {
    inventory: { overview: inventory.overview, points, relations: outRelations, mathTargets: inventory.mathTargets || [], dropped: [...(inventory.dropped || [])] },
    applied,
  };
}

/**
 * 对单个 chunk 的清单执行 Stage 1B 聚焦审计（独立调用，重读全文）。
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
        { timeoutMs, retries, signal, tokens, stage: `聚焦审计(块${chunk.index})` }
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
      if (attempt < 2) log(`  块 ${chunk.index} 聚焦审计失败，阶段内重试：${e.message}`);
      else log(`  块 ${chunk.index} 聚焦审计重试后仍失败：${e.message}`);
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

/** 回顾/书目/习题类节标题（不参与覆盖判定：其内容是复述/引用，强制覆盖会诱发复述点回归） */
const NON_CONTENT_SECTION_RE =
  /^(?:further reading|references?|bibliography|important concepts?|key concepts?|summary|conclusions?|review(?: questions)?|problems?|exercises?|appendix\s+[a-z0-9]+)\b/i;

/** 节标题去编号前缀（"12.5 Important Concepts" → "Important Concepts"），供标题过滤 */
function bareSectionTitle(title) {
  return String(title || "").replace(/^\s*(?:\d+(?:\.\d+)*[.)]?|[A-Za-z]\.\d*(?:\.\d+)*)\s+/, "").trim();
}

/**
 * 章节覆盖检查（确定性，零 LLM）：把块内实义标题节与知识点的 source_evidence
 * 证据落点对齐，找出没有任何证据落点的节。提取与缓存两条路径共用。
 *   - 节 = 判定层标题（最浅层不足 2 个时下沉一层；章标题独占整块时下沉到节级），
 *     跨度到下一个同/更浅层标题（子节内容计入父节覆盖）；
 *   - 回顾/书目/习题类标题与节体 < minBodyChars 的节不参与（短列表/目录性内容）；
 *   - 证据定位用与 normalizeInventory 逐字校验相同的空白规范化口径。
 * @returns {{sections: Array<{title, bodyChars}>, uncovered: Array<{title, bodyChars}>}}
 */
function sectionCoverageOf(text, points, { minBodyChars = 500 } = {}) {
  const out = { sections: [], uncovered: [] };
  const raw = String(text || "");
  if (!raw.trim()) return out;
  const lines = raw.split("\n");
  const trimmed = lines.map((l) => l.replace(/\s+/g, " ").trim());
  const starts = []; // 每行在规范化文本中的起始偏移
  let normLen = 0;
  for (const t of trimmed) {
    starts.push(normLen);
    if (t) normLen += t.length + 1;
  }
  const norm = trimmed.filter(Boolean).join(" ");
  const heads = [];
  lines.forEach((line, i) => {
    const m = /^(#{1,6})\s+(.+?)\s*$/.exec(line.trim());
    if (m) heads.push({ level: m[1].length, title: m[2].trim(), at: starts[i] });
  });
  if (!heads.length) return out;
  // 判定层：最浅层标题只有 1 个（如章标题独占）时逐层下沉，直到该层 ≥2 个
  const levels = [...new Set(heads.map((h) => h.level))].sort((a, b) => a - b);
  let layer = heads.filter((h) => h.level === levels[0]);
  for (let li = 1; li < levels.length && layer.length < 2; li++) {
    layer = heads.filter((h) => h.level === levels[li]);
  }
  if (layer.length < 2) return out; // 无法分节 → 覆盖检查不适用
  const sections = layer.map((h) => {
    let end = norm.length;
    for (const h2 of heads) {
      if (h2 !== h && h2.level <= h.level && h2.at > h.at) end = Math.min(end, h2.at);
    }
    return { title: h.title, start: h.at, end, bodyChars: end - h.at - h.title.length };
  }).filter((s) => s.bodyChars >= minBodyChars && !NON_CONTENT_SECTION_RE.test(bareSectionTitle(s.title)));
  const evidenceAt = [];
  for (const p of Array.isArray(points) ? points : []) {
    const evs = Array.isArray(p && p.sourceEvidence) ? p.sourceEvidence : Array.isArray(p && p.source_evidence) ? p.source_evidence : [];
    for (const e of evs) {
      const q = String(e || "").replace(/\s+/g, " ").trim();
      if (!q) continue;
      const at = norm.indexOf(q);
      if (at >= 0) evidenceAt.push(at);
    }
  }
  out.sections = sections.map((s) => ({ title: s.title, bodyChars: s.bodyChars }));
  out.uncovered = sections
    .filter((s) => !evidenceAt.some((at) => at >= s.start && at < s.end))
    .map((s) => ({ title: s.title, bodyChars: s.bodyChars }));
  return out;
}

/**
 * 覆盖重扫判定（低产计数阈值之外的定向补充）：存在未覆盖实义节 且 点数偏少
 * （< ceil(配额/2)，密度护栏——点数充足的块不因个别示例/插图节缺失而重扫；
 * framing 块少量点是正确行为，配额半数护栏避免对其反复触发）。
 * @returns {{needed: boolean, uncovered: Array, sections: Array}}
 */
function coverageRescanNeeded({ text, points, quota }) {
  const cov = sectionCoverageOf(text, points);
  const nPoints = (Array.isArray(points) ? points : []).length;
  const densityOk = nPoints >= Math.ceil(Number(quota) / 2);
  return { needed: !densityOk && cov.uncovered.length > 0, uncovered: cov.uncovered, sections: cov.sections };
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
function buildUnderDeliverySupplement({ quota, got, charLen, uncovered = [] }) {
  const coverageBlock = uncovered.length
    ? `\n\nThe previous inventory has NO knowledge point grounded in the following sections of the chunk:\n\n${uncovered.map((t) => `- ${t}`).join("\n")}\n\nRe-examine these sections specifically. Add one knowledge point for each that genuinely explains scientific content (a distinct mechanism, definition, model, principle, quantitative relationship, or major finding). Do NOT add points for sections that are purely pedagogical, motivational, bibliographic, or recaps of content already represented; do not add detail-level points merely to mark coverage.`
    : "";
  return `

## Supplementary Focus Re-scan Directive (under-delivery / section-coverage retry)

The previous extraction of this ${Number(charLen) || "?"}-character chunk returned only ${Number(got) || 0} knowledge point(s), far below the scale reference of approximately ${Number(quota) || "?"}, which suggests that MAJOR SCIENTIFIC FOCUSES may have been missed.${uncovered.length ? " Additionally, whole sections of the chunk are not represented in the inventory." : ""}

Re-extract the FULL inventory, re-scanning the chunk at the focus level:

- Re-examine each section and paragraph for MAJOR SCIENTIFIC FOCUSES that were overlooked: distinct physical processes or mechanisms, distinct models or conceptual frameworks, separate observational or analytical methods with their own scientific purpose, and major empirical findings that are themselves the focus of discussion.
- Add one knowledge point for each genuinely distinct major focus that was missed.
- If the chunk is framing text (motivation, learning goals, textbook organization, panoramic survey), a small inventory is CORRECT — do not add points to approach the reference.
- Do NOT split integrated focuses into detail-level pieces: do not create separate points for individual equations, coefficients, parameter values, numerical examples, instrument specifications, or derivation steps that merely support a broader focus.
- Do NOT increase the count by re-listing details already covered by an existing focus point.
- Keep every point self-contained: name the symbols and variables it uses.
- Still follow the original output format and validation rules exactly.${coverageBlock}`;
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
  const sourceText = String(text || "").replace(/\s+/g, " ").trim(); // 函数级：math_targets 段复用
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

  // 数学知识目标（math_targets）：逐字校验 equations / source_evidence（防幻觉公式），
  // linked_points 只保留已存在的 KP id；无任何逐字锚点的目标整体丢弃并记录。
  const mathTargets = [];
  const mathSeen = new Set();
  for (const m of Array.isArray(parsed.math_targets) ? parsed.math_targets : []) {
    if (!m || typeof m !== "object") continue;
    const id = String(m.id || "").trim();
    const statement = String(m.statement || "").trim();
    if (!id || !statement) {
      dropped.push(`math_target: 缺 id/statement（${id || "无 id"}）`);
      continue;
    }
    if (mathSeen.has(id)) {
      dropped.push(`math_target: 重复 id ${id}`);
      continue;
    }
    const type = String(m.type || "").trim().toLowerCase();
    const eqAll = Array.isArray(m.equations) ? m.equations : [];
    const equations = eqAll
      .map((x) => String(x || "").trim())
      .filter(Boolean)
      .filter((x) => !sourceText || sourceText.includes(x.replace(/\s+/g, " ").trim()));
    if (sourceText && eqAll.length && equations.length !== eqAll.length) {
      dropped.push(`${id}: 部分 equations 未逐字匹配原文（仅保留匹配项）`);
    }
    const evAll = Array.isArray(m.source_evidence) ? m.source_evidence : [];
    const mEvidence = evAll
      .map((x) => String(x || "").trim())
      .filter(Boolean)
      .filter((x) => !sourceText || sourceText.includes(x.replace(/\s+/g, " ").trim()));
    if (sourceText && evAll.length && mEvidence.length !== evAll.length) {
      dropped.push(`${id}: 部分 source_evidence 未逐字匹配原文（仅保留匹配项）`);
    }
    if (!equations.length && !mEvidence.length) {
      dropped.push(`math_target ${id}: 无任何逐字锚点（公式与证据均缺失或失配），丢弃`);
      continue;
    }
    mathSeen.add(id);
    mathTargets.push({
      id,
      type: MATH_TARGET_TYPES.has(type) ? type : "other_mathematical",
      statement,
      equations,
      variables: (Array.isArray(m.variables) ? m.variables : [])
        .map((v) => (v && typeof v === "object" ? { symbol: String(v.symbol || "").trim(), meaning: String(v.meaning || "").trim() } : null))
        .filter((v) => v && v.symbol)
        .slice(0, 16),
      assumptions: (Array.isArray(m.assumptions) ? m.assumptions : []).map((x) => String(x || "").trim()).filter(Boolean).slice(0, 10),
      derivationSteps: (Array.isArray(m.derivation_steps) ? m.derivation_steps : []).map((x) => String(x || "").trim()).filter(Boolean).slice(0, 12),
      applicability: String(m.applicability || "").trim(),
      linkedPoints: (Array.isArray(m.linked_points) ? m.linked_points : []).map((x) => String(x || "").trim()).filter((x) => seen.has(x)).slice(0, 8),
      sourceEvidence: mEvidence,
    });
  }

  const ov = parsed.chunk_overview && typeof parsed.chunk_overview === "object" ? parsed.chunk_overview : {};
  const overview = {
    mainPurpose: String(ov.main_purpose || "").trim(),
    scope: String(ov.scope || "").trim(),
    mainTopics: (Array.isArray(ov.main_topics) ? ov.main_topics : []).map((t) => String(t || "").trim()).filter(Boolean).slice(0, 12),
  };

  for (const d of dropped) log(`  知识清单剔除：${d}`);
  return { overview, points, relations, mathTargets, dropped };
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
      const cov = coverageRescanNeeded({ text: body, points: inventory.points, quota });
      const underDelivered = inventory.points.length < threshold;
      if ((underDelivered || cov.needed) && attempt < 2) {
        // 低产（含截断救回后点数不足）或实义节未覆盖：追加定向重扫指令重试一次。
        // 注意配额仍是软引导——重试是引导修正，不保证达到阈值；attempt 2 接受结果仅标记。
        const reason = underDelivered
          ? repaired
            ? `输出被截断且仅救回 ${inventory.points.length} 点（阈值 ${threshold}）`
            : `仅产出 ${inventory.points.length} 点（阈值 ${threshold}）`
          : `实义节未覆盖：${cov.uncovered.map((s) => s.title).join("；")}`;
        log(`  块 ${chunk.index} ${underDelivered ? "交付不足" : "章节覆盖缺口"}：${reason}，追加重扫指令重试`);
        lastPrompt = basePrompt + buildUnderDeliverySupplement({
          quota,
          got: inventory.points.length,
          charLen: body.length,
          uncovered: cov.uncovered.map((s) => s.title),
        });
        continue;
      }
      return { inventory, quota, prompt: lastPrompt, underDelivered, salvaged: !!repaired, uncoveredAfter: cov.uncovered.map((s) => s.title) };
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
  MATH_TARGET_TYPES,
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
  sectionCoverageOf,
  coverageRescanNeeded,
  stageMaxTokens,
  effectiveKnowledgePrompt,
  promptHash,
  buildKnowledgePrompt,
  normalizeAssessments,
  assessKnowledgeForChunk,
  normalizeInventory,
  extractKnowledgeForChunk,
};
