"use strict";

/**
 * md-chunks 提示词（切分侧）。
 * 切分本身纯本地无 LLM；唯一用到提示词的是「非常规章节名」的 LLM 兜底分类
 * （pipeline.llmClassify，失败软降级为规则结果）。
 * 问题生成 / Q 检查 / 重合度 / 抽样对比等提示词在 chunks-q 项目中。
 */

/**
 * 章节角色 LLM 兜底分类：标题关键词无法归类时，由本地模型判定章节类别。
 * 占位符：{{headings}} 为 JSON 数组 [{title, prev}]
 */
const STRUCTURE_CLASSIFY_PROMPT = `You are classifying section headings of an academic paper for a question-generation pipeline.
Assign EACH heading to exactly one role:
- overview: summary-type sections (abstract, plain language summary, key points, discussion, conclusions, outlook)
- intro: introduction, background, motivation, related work, preliminaries
- methods: data, methods, methodology, model, theory, experimental setup, study area, case study design
- results: results, findings, analysis of results
- backmatter: appendix, supplementary material, acknowledgements, data availability, declarations
- other: none of the above (main-body section that does not fit a clear category)

Headings (JSON; "prev" = the preceding section's title, provided as context — a section following results-like sections is often a results subsection even with a thematic title):
{{headings}}

Return ONLY a JSON array of role strings, one per heading, same order:
["methods", "overview", ...]
No extra text.`;

/** 简易模板替换：{{key}}（转发 util，保持与 md-q 同名接口） */
function fillTemplate(template, params) {
  return require("./util").fillTemplate(template, params);
}

module.exports = { STRUCTURE_CLASSIFY_PROMPT, fillTemplate };
