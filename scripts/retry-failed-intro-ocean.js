"use strict";
/**
 * 修复 keepKey 清单签名后，对 Intro Oceanography 重跑 Stage 2 个体评估：
 * 设置与第三轮提取（temperature 0 / maxTokens 32768 / jsonMode）保持一致 →
 * Stage 1 全部命中缓存（0 调用），keep 因新 keepKey 全部失效 → 18 块重新评估。
 */
const { runKnowledgeForDocument } = require("../server/knowledge-pipeline");
const { loadState, sanitizeSettings } = require("../server/state");

const CHUNKS = "/Users/xsc/d/try/Intro Oceanography/Intro Oceanography-processed-chunks/Intro Oceanography-processed-chunks.jsonl";

async function main() {
  const state = loadState();
  const settings = sanitizeSettings(state.settings);
  settings.taskConfig.knowledgeExtraction.enabled = true;
  settings.taskConfig.knowledgeExtraction.jsonMode = true;
  settings.models.primary.temperature = 0;
  settings.models.primary.maxTokens = 32768;
  const envKey = process.env.KNOWLEDGE_API_KEY || process.env.DEEPSEEK_API_KEY;
  if (envKey && settings.models.primary) settings.models.primary.apiKey = envKey;

  const r = await runKnowledgeForDocument({
    chunksPath: CHUNKS,
    saveDir: "/Users/xsc/d/try/Intro Oceanography",
    settings,
    log: (m) => console.log(new Date().toTimeString().slice(0, 8), " ", m),
  });
  const s = r.stats;
  console.log(`[reassess] 完成：成功 ${s.success}/${s.totalChunks}（失败 ${s.failed}）· ${s.knowledgePoints} 知识点 · 缓存命中 ${s.cacheHits} · keepAssessed ${s.keepAssessed}`);
  const unassessed = r.rows.flatMap((row) => (row.knowledge || []).filter((p) => !p.individualAssessment).map((p) => `chunk-${row.chunkIndex}:${p.id}`));
  console.log("未评估知识点:", unassessed.length ? unassessed.join(", ") : "无");
}

main().catch((e) => {
  console.error("[reassess] 失败：", e.message);
  process.exit(1);
});
