"use strict";
/**
 * Intro Oceanography 知识提取全量重跑（聚焦导向 v3）：
 * 提示词版本 knowledge-analysis-v3 → Stage 1 缓存自动全部失效；
 * 清空旧 -knowledge 过程量（含 v1 原子性审计缓存）后整篇重提取，
 * 覆盖 -knowledge.jsonl / -knowledge.md / -knowledge/。
 * 沿用实证稳定配置：temperature 0 / maxTokens 32768 / jsonMode true。
 */
const fs = require("fs");
const path = require("path");
const { loadState, sanitizeSettings } = require("../server/state");
const { runKnowledgeForDocument } = require("../server/knowledge-pipeline");

const TRY = "/Users/xsc/d/try/Intro Oceanography";
const CHUNKS = path.join(TRY, "Intro Oceanography-processed-chunks", "Intro Oceanography-processed-chunks.jsonl");
const STEM = "Intro Oceanography-processed";

const log = (m) => console.log(new Date().toTimeString().slice(0, 8), " ", m);

async function main() {
  const state = loadState();
  const settings = sanitizeSettings(state.settings);
  settings.taskConfig.knowledgeExtraction.enabled = true;
  settings.taskConfig.knowledgeExtraction.jsonMode = true;
  settings.models.primary.temperature = 0;
  settings.models.primary.maxTokens = 32768;
  const envKey = process.env.KNOWLEDGE_API_KEY || process.env.DEEPSEEK_API_KEY;
  if (envKey) settings.models.primary.apiKey = envKey;

  for (const p of [
    path.join(TRY, `${STEM}-knowledge.jsonl`),
    path.join(TRY, `${STEM}-knowledge.md`),
    path.join(TRY, `${STEM}-knowledge`),
  ]) {
    if (fs.existsSync(p)) { log(`清理旧产物 ${path.basename(p)}`); fs.rmSync(p, { recursive: true, force: true }); }
  }

  log("知识提取（knowledge-analysis-v3 + focus-audit-v1）…");
  const k = await runKnowledgeForDocument({
    chunksPath: CHUNKS,
    saveDir: TRY,
    settings,
    stem: STEM,
    log: (line) => console.log("  " + line),
  });
  const s = k.stats;
  log(`✔ 完成：成功 ${s.success}/${s.totalChunks}（失败 ${s.failed}）· ${s.knowledgePoints} 知识点 · ` +
    `缓存命中 ${s.cacheHits} · 聚焦审计 ${JSON.stringify(s.atomicity || {})}`);
  log(`最终清单：${k.paths.final}`);
}

main().catch((e) => { console.error("[rerun] 失败：", e); process.exit(1); });
