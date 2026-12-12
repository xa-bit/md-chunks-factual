"use strict";
/**
 * Intro Oceanography 重切分 + 知识提取实验（atomicity 优化后）：
 * 1) textSplitMaxLength 压缩到 21371 重新切分（覆盖 <stem>-chunks/，原 Peixoto 实验用的 51371 过大）；
 * 2) 沿用实证稳定配置（temperature 0 / maxTokens 32768 / jsonMode true）对新 chunks 跑知识提取，
 *    覆盖 -knowledge.jsonl / -knowledge.md / -knowledge/（旧过程量先清空，保证统计与审计表与本次一致）。
 */
const fs = require("fs");
const path = require("path");
const { processDocument } = require("../server/pipeline");
const { loadState, sanitizeSettings } = require("../server/state");
const { runKnowledgeForDocument, resolveKnowledgeSaveDir } = require("../server/knowledge-pipeline");

const INPUT = "/Users/xsc/d/try/Intro Oceanography/Intro Oceanography-cleaned/Intro Oceanography-processed.md";
const OUT_DIR = "/Users/xsc/d/try/Intro Oceanography";
const CHUNKS_DIR = path.join(OUT_DIR, "Intro Oceanography-processed-chunks");
const STEM = "Intro Oceanography-processed";

const log = (m) => console.log(new Date().toTimeString().slice(0, 8), " ", m);

async function main() {
  const state = loadState();
  state.settings.force = true;
  const settings = sanitizeSettings(state.settings);
  settings.taskConfig.textSplitMaxLength = 21371;
  settings.taskConfig.knowledgeExtraction.enabled = true;
  settings.taskConfig.knowledgeExtraction.jsonMode = true;
  settings.models.primary.temperature = 0;
  settings.models.primary.maxTokens = 32768;
  const envKey = process.env.KNOWLEDGE_API_KEY || process.env.DEEPSEEK_API_KEY;
  if (envKey) settings.models.primary.apiKey = envKey;

  log(`① 重切分（max = ${settings.taskConfig.textSplitMaxLength}）…`);
  const r = await processDocument({
    inputPath: INPUT,
    outDir: CHUNKS_DIR,
    settings,
    log: (line) => console.log("  " + line),
  });
  log(`✔ 切分完成：${r.stats.chunks} 块`);

  const saveDir = resolveKnowledgeSaveDir(CHUNKS_DIR, STEM);
  for (const p of [
    path.join(saveDir, `${STEM}-knowledge.jsonl`),
    path.join(saveDir, `${STEM}-knowledge.md`),
    path.join(saveDir, `${STEM}-knowledge`),
  ]) {
    if (fs.existsSync(p)) { log(`  清理旧产物 ${path.basename(p)}`); fs.rmSync(p, { recursive: true, force: true }); }
  }

  log("② 知识提取（v2 提示词 + Stage 1B 原子性审计）…");
  const k = await runKnowledgeForDocument({
    chunksPath: r.paths.chunks,
    saveDir,
    settings,
    stem: STEM,
    documentTitle: r.documentTitle,
    log: (line) => console.log("  " + line),
  });
  const s = k.stats;
  log(`✔ 完成：成功 ${s.success}/${s.totalChunks}（失败 ${s.failed}）· ${s.knowledgePoints} 知识点 · ` +
    `缓存命中 ${s.cacheHits} · 原子性审计 ${JSON.stringify(s.atomicity || {})}`);
  log(`最终清单：${k.paths.final}`);
}

main().catch((e) => { console.error("[rechunk] 失败：", e); process.exit(1); });
