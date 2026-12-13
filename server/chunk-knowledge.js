"use strict";

/**
 * Chunk 整体知识点提取（每块一个「整的知识点」，与块内知识点清单互补）：
 * 对单个已定稿 chunk 产出一个块级整体知识点——该块作为整体教了什么（章级要点，
 * 讲义提纲式抽象陈述）+ 3–6 个关键概念（供后续跨块配对/相似判断使用）。
 *
 * 与块内知识清单（knowledge.js，逐聚焦多点）的区别：本模块一块一整体陈述，
 * 服务下游「不同 chunks 配对」的预判；块内清单服务单块出题。
 * 与切分链路严格分离：只消费最终 chunk 行正文，不重读原始 Markdown。
 */

const { chatCompletion } = require("./llm");
const { extractJsonDetailed } = require("./llm-util");
const { sleep, fillTemplate, clip } = require("./util");

// ---------------------------------------------------------------------------
// 提示词（单一事实源：运行时执行 / 提示词预览共用）
// 占位符：{{text}} = 块正文
// ---------------------------------------------------------------------------

const CHUNK_KNOWLEDGE_PROMPT_EN = `# Role: Chunk-Level Holistic Knowledge Mapping Expert

## Task

For the supplied textbook chunk, state ONE holistic knowledge point: a concise, abstracted statement of what this chunk, taken as a whole, teaches — the chapter-level takeaway a course outline would record for this reading unit.

It is NOT:

- A restatement or compression of the chunk's sentences.
- A list of every concept, equation, or numerical detail in the chunk.
- A summary of the chunk's headings.

It answers one question: **if a student remembers exactly one scientific idea from this chunk, what should that idea be?**

## Rules

- One holistic knowledge point for the whole chunk: one or two complete sentences.
- Abstracted, not copied: state the core scientific claim, mechanism, principle, or framework at the level the chunk itself treats as the takeaway. Do not reproduce the source's phrasing, enumerations, or item lists.
- If the chunk is framing text (motivation, learning goals, textbook organization, panoramic survey), state its orienting scientific idea, not statements about the textbook itself.
- Faithful to the source: no mechanisms or claims beyond what the chunk establishes; preserve essential conditions and the direction of relationships.
- Scientifically informative, not a topic label. Insufficient: "Ocean waves." Better: "Linear wave theory relates wave propagation speed to wavelength and water depth, setting the distinction between deep- and shallow-water behavior."

## Additional Fields

- "key_concepts": the 3 to 6 principal scientific concepts or terms that identify this chunk (used later for cross-chunk pairing and similarity decisions). Concepts only, not full statements.
- "chunk_kind": "exposition" if the chunk explains scientific content; "framing" if it primarily orients the reader (motivation, goals, organization, survey).

## Output Format

Return valid JSON only, without Markdown fences. Use exactly this structure:

{
  "holistic_knowledge_point": "A complete one-to-two-sentence statement of what this chunk teaches.",
  "key_concepts": ["concept one", "concept two", "concept three"],
  "chunk_kind": "exposition"
}

## Chunk to Analyze:
{{text}}
`;

/** 提示词架构版本：字段语义变化时递增 */
const CHUNK_KNOWLEDGE_PROMPT_VERSION = "chunk-knowledge-v1";

const CHUNK_KINDS = new Set(["exposition", "framing"]);

/**
 * 校验并规范化输出：陈述非空（≤900 字符截断）、关键概念去重限 1–8 个、
 * chunk_kind 白名单（非法回退 exposition）。
 * @returns {{holisticKnowledgePoint, keyConcepts, chunkKind}}
 */
function normalizeChunkKnowledge(parsed, { log = () => {} } = {}) {
  if (!parsed || typeof parsed !== "object") throw new Error("输出不是 JSON 对象");
  const statement = String(parsed.holistic_knowledge_point || parsed.holisticKnowledgePoint || "").trim();
  if (!statement) throw new Error("整体知识点陈述为空");
  const seen = new Set();
  const concepts = [];
  for (const c of Array.isArray(parsed.key_concepts || parsed.keyConcepts) ? parsed.key_concepts || parsed.keyConcepts : []) {
    const s = String(c || "").trim().replace(/\s+/g, " ");
    if (!s || seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase());
    concepts.push(s.slice(0, 120));
    if (concepts.length >= 8) break;
  }
  const kindRaw = String(parsed.chunk_kind || parsed.chunkKind || "").trim().toLowerCase();
  const chunkKind = CHUNK_KINDS.has(kindRaw) ? kindRaw : "exposition";
  if (!CHUNK_KINDS.has(kindRaw)) log(`  chunk_kind 非法（${kindRaw || "空"}）→ 回退 exposition`);
  return { holisticKnowledgePoint: statement.slice(0, 900), keyConcepts: concepts, chunkKind };
}

/**
 * 对单个 chunk 提取整体知识点（2 次尝试；jsonMode；小输出配额）。
 * @returns {Promise<{result: {holisticKnowledgePoint, keyConcepts, chunkKind}, prompt: string}>}
 */
async function extractChunkKnowledgeForChunk({ chunk, settings, model, callModel = chatCompletion, tokens, log = () => {}, stop = { stopped: false }, signal, promptOverride }) {
  const cfg = (settings?.taskConfig?.knowledgeExtraction) || {};
  const body = String(chunk.content || "").trim();
  if (!body) throw new Error("块正文为空，无法提取整体知识点");
  const tpl = String(promptOverride || "") || CHUNK_KNOWLEDGE_PROMPT_EN;
  const prompt = fillTemplate(tpl, { text: body });
  const timeoutMs = Math.max(5000, Number(cfg.timeoutMs) || 600000);
  const retries = Math.max(0, Math.min(3, Number(cfg.retries) ?? 1));
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const out = await callModel(
        { ...model, maxTokens: Math.max(Number(model?.maxTokens) || 2048, 1600), jsonMode: cfg.jsonMode === true },
        prompt,
        { timeoutMs, retries, signal, tokens, stage: `块整体知识点(块${chunk.index})` }
      );
      const raw = String(out || "");
      const { value: parsed } = extractJsonDetailed(raw);
      if (parsed === undefined || parsed === null || typeof parsed !== "object") {
        throw new Error(`整体知识点输出无法解析为 JSON 对象：${clip(raw, 220)}`);
      }
      return { result: normalizeChunkKnowledge(parsed, { log }), prompt };
    } catch (e) {
      if (stop.stopped) throw e;
      lastErr = e;
      if (attempt < 2) log(`  块 ${chunk.index} 整体知识点提取失败，阶段内重试：${e.message}`);
      else log(`  块 ${chunk.index} 整体知识点提取重试后仍失败：${e.message}`);
      await sleep(3000);
    }
  }
  throw lastErr;
}

module.exports = {
  CHUNK_KNOWLEDGE_PROMPT_EN,
  CHUNK_KNOWLEDGE_PROMPT_VERSION,
  CHUNK_KINDS,
  normalizeChunkKnowledge,
  extractChunkKnowledgeForChunk,
};
