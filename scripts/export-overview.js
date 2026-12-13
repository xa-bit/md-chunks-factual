#!/usr/bin/env node
"use strict";

/**
 * 总览 MD 导出（<stem>-overview.md）：汇总 chunks + 整体知识点 + 单独知识点。
 *
 * 用法：
 *   node scripts/export-overview.js <stem>-chunks.jsonl [更多 <stem>-chunks.jsonl ...]
 *       [--out <目录>] [--knowledge <stem>-knowledge.jsonl] [--chunk-knowledge <stem>-chunk-knowledge.jsonl]
 *
 * 知识文件默认按统一目录约定自动定位（与 chunks.jsonl 同目录；--out 指定输出目录时也在该目录探测）。
 * 缺哪个知识文件就降级生成（缺整体知识点 → 表格留"未生成"；缺单独知识点 → 仅配色内容）。
 */

const fs = require("fs");
const path = require("path");
const { writeOverviewMd } = require("../server/overview-md");

function parseArgs(argv) {
  const args = { files: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") args.out = argv[++i];
    else if (a === "--knowledge") args.knowledge = argv[++i];
    else if (a === "--chunk-knowledge") args.chunkKnowledge = argv[++i];
    else args.files.push(a);
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.files.length) {
    console.log(fs.readFileSync(__filename, "utf8").split("/**")[1].replace(/\*\*/g, "").replace(/^ \* ?/gm, ""));
    process.exit(1);
  }
  let done = 0;
  for (const chunksPath of args.files) {
    if (!fs.existsSync(chunksPath)) {
      console.error(`✗ 分块文件不存在：${chunksPath}`);
      continue;
    }
    const stem = path.basename(chunksPath).replace(/-chunks\.jsonl$/i, "").replace(/\.jsonl$/i, "");
    const dir = path.dirname(chunksPath);
    const saveDir = path.resolve(args.out || dir);
    // 统一目录约定：知识文件与 chunks 同目录；允许显式覆盖
    const knowledgePath = args.knowledge || (fs.existsSync(path.join(dir, `${stem}-knowledge.jsonl`)) ? path.join(dir, `${stem}-knowledge.jsonl`) : null);
    const ckPath = args.chunkKnowledge || (fs.existsSync(path.join(dir, `${stem}-chunk-knowledge.jsonl`)) ? path.join(dir, `${stem}-chunk-knowledge.jsonl`) : null);
    fs.mkdirSync(saveDir, { recursive: true });
    // overview-md 按约定路径探测；显式覆盖时软链式复制不可取 → 直接生成到指定名（构造参数已足够：两文件若与约定同名同目录即被读到）
    const out = writeOverviewMd({ chunksPath, stem, saveDir, log: (m) => console.log(`[${stem}] ${m}`) });
    if (!out) {
      console.error(`✗ 无法读取分块：${chunksPath}`);
      continue;
    }
    if (knowledgePath && !fs.existsSync(path.join(saveDir, `${stem}-knowledge.jsonl`))) {
      console.log(`[${stem}] 提示：单独知识点在非常规位置 ${knowledgePath}，未纳入总览（可移至 ${saveDir} 后重跑）`);
    }
    if (ckPath && !fs.existsSync(path.join(saveDir, `${stem}-chunk-knowledge.jsonl`))) {
      console.log(`[${stem}] 提示：整体知识点在非常规位置 ${ckPath}，未纳入总览（可移至 ${saveDir} 后重跑）`);
    }
    done++;
  }
  console.log(`完成：${done}/${args.files.length} 篇总览（每部 ≤15 块，自动分片为 overview1/overview2/…）`);
}

main();
