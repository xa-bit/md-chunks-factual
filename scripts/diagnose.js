"use strict";
/**
 * 结构诊断报告（指导文档 §2.2）：
 * node scripts/diagnose.js <md 文件> [minLen] [maxLen]
 * 输出：目录/资源位置、正文起点、章节列表、每块字符数/章节归属/前 300 字符/是否含目录条目/引用统计。
 */
const fs = require("fs");
const path = require("path");
const docstruct = require("../server/docstruct");
const segment = require("../server/segment");
const symbols = require("../server/symbols");
const refindex = require("../server/refindex");
const { parseReferences, stripReferences } = require("../server/refs");

const input = process.argv[2];
const minLen = Number(process.argv[3]) || 3211;
const maxLen = Number(process.argv[4]) || 32100;
const raw = fs.readFileSync(input, "utf8");
const refMap = parseReferences(raw);
const { body } = stripReferences(raw);
const doc = docstruct.analyzeDocument(body, { source: input });
const settings = { taskConfig: { textSplitMinLength: minLen, textSplitMaxLength: maxLen } };
const seg = segment.segmentChapters(doc, settings, { log: () => {} });
const registry = symbols.parseSymbolTables(doc.resources);

console.log("=".repeat(70));
console.log("1. 文档标题:", JSON.stringify(doc.documentTitle));
const tocRes = doc.resources.find((r) => r.kind === "toc");
console.log("2. 目录位置:", doc.toc ? `原文 ${doc.toc.start + 1}-${doc.toc.end + 1} 行` : "未检测到");
console.log("3. 目录章节条目数:", doc.tocChapters.length, doc.tocChapters.map((c) => c.key).join(","));
console.log("4. 文档级资源:");
for (const r of doc.resources) console.log(`   - [${r.kind}] ${r.heading}  原文 ${r.lineRange[0]}-${r.lineRange[1]} 行  status=${r.status}`);
console.log("5. 正文起始行(原文 1 基):", doc.bodyLines.length ? doc.bodyLines[0].orig : "无");
console.log("   正文首行:", JSON.stringify(doc.bodyLines.length ? doc.bodyLines[0].text.slice(0, 100) : ""));
console.log("6. 正文章节列表:");
for (const c of seg.chapters) console.log(`   - ${c.title || "(无标题前置区)"}  原文 ${c.lineRange[0]}-${c.lineRange[1]} 行  chunks=${c.chunks ? c.chunks.join(",") : "-"}`);
console.log("7. 切分模式:", seg.mode);
console.log("8. Chunk 总数:", seg.chunks.length);

// 目录条目特征：编号标题 + 行尾页码，用于检测块内是否混入目录
const tocEntryRe = /^#{0,6}\s*\d+(?:\.\d+)*\.?\s+\S.*\s+(\d+|[ivxlcdm]+)\s*$/im;
console.log("9-13. 逐块明细:");
const idx = refindex.buildRefIndex(doc.bodyLines);
let shortChunks = 0;
let tocLike = 0;
for (const c of seg.chunks) {
  const { premiseRefs, unresolvedRefs } = refindex.buildPremiseForChunk(c, seg.chunks, idx, { maxChars: 2000 });
  const hasToc = tocEntryRe.test(c.content);
  if (hasToc) tocLike++;
  if (c.charLen < minLen) shortChunks++;
  console.log(
    `   Chunk ${c.index}: ${c.charLen} 字符 | 章=${c.chapterPath.join(">") || "(无)"} | 原文 ${c.sourceRange.startLine}-${c.sourceRange.endLine} 行` +
      ` | refs=${premiseRefs.length}/unresolved=${unresolvedRefs.length} | 含目录条目=${hasToc ? "是" : "否"}`
  );
  console.log(`     前 300 字符: ${JSON.stringify(c.content.slice(0, 300))}`);
}
console.log("=".repeat(70));
console.log(`汇总: ${seg.chunks.length} 块；低于 min(${minLen}) 的块 ${shortChunks} 个；疑似含目录条目的块 ${tocLike} 个`);
console.log(`符号注册表: ${registry.symbols.length} 个符号；未解析符号行 ${registry.unresolved.length} 行`);
const lens = seg.chunks.map((c) => c.charLen);
console.log(`块长分布: min=${Math.min(...lens)} max=${Math.max(...lens)} 中位=${lens.sort((a, b) => a - b)[Math.floor(lens.length / 2)]}`);
