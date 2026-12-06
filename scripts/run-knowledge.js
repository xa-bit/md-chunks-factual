"use strict";

/**
 * 知识提取 CLI（自 chunks-q-factual 的 run-knowledge.js 迁移改造，仅保留 Stage 1）：
 *   node scripts/run-knowledge.js <stem>-chunks.jsonl [--out <保存目录>] [--knowledge-point-length N] [--force]
 *
 * 输入为上游切分产物（不重跑切分）。输出布局：
 *   <保存目录>/<stem>-knowledge.jsonl   最终知识清单（每行一个 chunk）
 *   <保存目录>/<stem>-knowledge/        过程量（逐块缓存 / manifest / stats / audit / relations）
 *
 * 模型：server/state.json 的 models[knowledgeExtraction.modelKey]（默认 primary）；
 * 环境变量 KNOWLEDGE_API_KEY 存在时覆盖其 apiKey（key 不落盘）。
 */

const fs = require("fs");
const path = require("path");
const { runKnowledgeForDocument, resolveKnowledgeSaveDir } = require("../server/knowledge-pipeline");
const { loadState, sanitizeSettings } = require("../server/state");

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") out.out = argv[++i];
    else if (a === "--knowledge-point-length") out.kpl = Number(argv[++i]);
    else if (a === "--force") out.force = true;
    else out._.push(a);
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [chunksPath, outDirArg] = args._;
  if (!chunksPath || !/-chunks\.jsonl$/i.test(chunksPath)) {
    console.log("用法: node scripts/run-knowledge.js <stem>-chunks.jsonl [--out <保存目录>] [--knowledge-point-length N] [--force]");
    process.exit(1);
  }
  if (!fs.existsSync(chunksPath)) throw new Error(`分块文件不存在: ${chunksPath}`);

  const state = loadState();
  const stem = path.basename(chunksPath).replace(/-chunks\.jsonl$/i, "").replace(/\.jsonl$/i, "");
  const saveDir = args.out
    ? resolveKnowledgeSaveDir(path.resolve(args.out), stem)
    : resolveKnowledgeSaveDir(path.dirname(path.resolve(chunksPath)), stem);
  fs.mkdirSync(saveDir, { recursive: true });

  // 设置：本次运行的配额覆盖（不回写配置文件）；API Key 环境变量覆盖
  const settings = sanitizeSettings(state.settings);
  if (args.kpl > 0) settings.taskConfig.knowledgeExtraction.knowledgePointLength = Math.round(args.kpl);
  const envKey = process.env.KNOWLEDGE_API_KEY || process.env.DEEPSEEK_API_KEY;
  if (envKey) {
    const mk = settings.taskConfig.knowledgeExtraction.modelKey || "primary";
    if (settings.models[mk]) settings.models[mk].apiKey = envKey;
  }
  settings.taskConfig.knowledgeExtraction.enabled = true;

  const kpl = settings.taskConfig.knowledgeExtraction.knowledgePointLength;
  const started = Date.now();
  console.log(`[run-knowledge] ${stem} → ${saveDir}（每 ${kpl} 字符约 1 个知识点；仅 Stage 1 知识提取；断点续跑可用）`);
  const result = await runKnowledgeForDocument({
    chunksPath: path.resolve(chunksPath),
    saveDir,
    settings,
    stem,
    force: args.force === true,
    log: (l) => console.log(new Date().toTimeString().slice(0, 8), l),
  });
  const s = result.stats;
  console.log(`[run-knowledge] 完成：成功 ${s.success}/${s.totalChunks}（失败 ${s.failed}）· ${s.knowledgePoints} 知识点 · ${s.relations} 关系 · 缓存命中 ${s.cacheHits} · 耗时 ${Math.round((Date.now() - started) / 1000)} 秒`);
  console.log(`[run-knowledge] 最终清单：${result.paths.final}`);
  console.log(`[run-knowledge] 过程量（manifest/stats/audit/relations）：${result.paths.partsDir}`);
  if (s.failed > 0) process.exit(2);
}

main().catch((e) => {
  console.error("[run-knowledge] 失败:", e.message);
  process.exit(1);
});
