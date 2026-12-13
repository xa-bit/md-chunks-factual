"use strict";

/**
 * CLI 批处理：node scripts/run-files.js <md文件...> --out <输出目录> [--force] [--limit N] [--knowledge]
 * 直接调用切分流水线（不经过 Web 服务）。产物：<输出目录>/md-chunks-factual/。
 * --knowledge：切分完成后对每篇执行可选科学知识提取（settings.taskConfig.knowledgeExtraction；
 * 最终 <stem>-knowledge.jsonl 直接落在输出目录，过程量落 <stem>-knowledge/ 子目录）。
 * 仅知识提取（已有 -chunks.jsonl 输入）：scripts/run-knowledge.js。
 */

const path = require("path");
const { processDocument } = require("../server/pipeline");
const { scanFiles } = require("../server/scanner");
const { loadState, sanitizeSettings } = require("../server/state");
const { runKnowledgeForDocument, resolveKnowledgeSaveDir } = require("../server/knowledge-pipeline");

function parseArgs(argv) {
  const files = [];
  const opt = { out: "", force: false, limit: 0, knowledge: false, kpl: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") opt.out = argv[++i];
    else if (a === "--force") opt.force = true;
    else if (a === "--limit") opt.limit = Number(argv[++i]) || 0;
    else if (a === "--knowledge") opt.knowledge = true;
    else if (a === "--knowledge-point-length") opt.kpl = Number(argv[++i]) || 0;
    else files.push(a);
  }
  return { files, opt };
}

async function main() {
  const { files, opt } = parseArgs(process.argv.slice(2));
  if (!files.length || !opt.out) {
    console.log("用法: node scripts/run-files.js <md 或 -chunks.jsonl...> --out <输出目录> [--force] [--limit N] [--knowledge] [--knowledge-point-length N]");
    process.exit(1);
  }
  const state = loadState();
  if (opt.force) {
    state.settings.force = true;
  }
  if (opt.limit > 0) state.settings.chunkLimit = opt.limit;
  const settings = sanitizeSettings(state.settings);
  if (opt.knowledge) settings.taskConfig.knowledgeExtraction.enabled = true;
  if (opt.kpl > 0) settings.taskConfig.knowledgeExtraction.knowledgePointLength = Math.round(opt.kpl);
  const knowledgeEnabled = settings.taskConfig.knowledgeExtraction.enabled === true;

  const entries = scanFiles(files, opt.out); // 统一 <输出目录>/md-chunks-factual/ 约定（与 Web 扫描一致）
  let ok = 0;
  let fail = 0;
  for (const entry of entries) {
    console.log(`\n===== ${entry.stem} =====`);
    try {
      const r = await processDocument({
        inputPath: entry.inputPath,
        outDir: entry.outDir,
        settings,
        log: (line) => console.log("  " + line),
      });
      ok++;
      console.log(`  ✔ 完成：${r.stats.chunks} 块 → ${r.paths.chunks}`);
      if (knowledgeEnabled && r.paths && r.paths.chunks) {
        // 切分完成后知识提取；提取失败不影响分块产物
        try {
          const k = await runKnowledgeForDocument({
            chunksPath: r.paths.chunks,
            saveDir: resolveKnowledgeSaveDir(entry.outDir, entry.stem),
            settings,
            stem: entry.stem,
            documentTitle: r.documentTitle,
            log: (line) => console.log("  " + line),
          });
          console.log(`  ✔ 知识清单：${k.paths.final}（${k.stats.knowledgePoints} 知识点）`);
        } catch (e) {
          console.log(`  ✗ 知识提取失败（分块产物不受影响）：${e.message}`);
        }
      }
    } catch (e) {
      fail++;
      console.log(`  ✗ 失败: ${e.message}`);
    }
  }
  console.log(`\n结束: 成功 ${ok}，失败 ${fail}`);
  process.exit(fail ? 1 : 0);
}

main();
