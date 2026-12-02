"use strict";

/**
 * CLI 批处理：node scripts/run-files.js <md文件...> --out <输出目录> [--force] [--limit N]
 * 直接调用切分流水线（不经过 Web 服务）。产物：<输出目录>/<stem>-chunks/。
 * 下游问题生成：chunks-q 项目（端口 3217）的 scripts/run-files.js，输入为本工具产物。
 */

const path = require("path");
const { processDocument } = require("../server/pipeline");
const { scanFiles } = require("../server/scanner");
const { loadState } = require("../server/state");

function parseArgs(argv) {
  const files = [];
  const opt = { out: "", force: false, limit: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") opt.out = argv[++i];
    else if (a === "--force") opt.force = true;
    else if (a === "--limit") opt.limit = Number(argv[++i]) || 0;
    else files.push(a);
  }
  return { files, opt };
}

async function main() {
  const { files, opt } = parseArgs(process.argv.slice(2));
  if (!files.length || !opt.out) {
    console.log("用法: node scripts/run-files.js <md 或 -chunks.jsonl...> --out <输出目录> [--force] [--limit N]");
    process.exit(1);
  }
  const state = loadState();
  if (opt.force) {
    state.settings.force = true;
  }
  if (opt.limit > 0) state.settings.chunkLimit = opt.limit;

  const entries = scanFiles(files, opt.out); // 统一 <输出目录>/<stem>-chunks/ 约定（与 Web 扫描一致）
  let ok = 0;
  let fail = 0;
  for (const entry of entries) {
    console.log(`\n===== ${entry.stem} =====`);
    try {
      const r = await processDocument({
        inputPath: entry.inputPath,
        outDir: entry.outDir,
        settings: state.settings,
        log: (line) => console.log("  " + line),
      });
      ok++;
      console.log(`  ✔ 完成：${r.stats.chunks} 块 → ${r.paths.chunks}`);
    } catch (e) {
      fail++;
      console.log(`  ✗ 失败: ${e.message}`);
    }
  }
  console.log(`\n结束: 成功 ${ok}，失败 ${fail}`);
  process.exit(fail ? 1 : 0);
}

main();
