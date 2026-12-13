"use strict";

/**
 * md-chunks-factual 流水线（教材/陈述性文件专版）：
 *
 * 入口一（切分）：md 文件 → 剥离参考文献 → 文档结构识别（标题 / 符号表等文档级资源）
 *   → 章优先切分 → 类型化引用索引（前提回溯）→ 逐块符号引用 →（可选）LLM 消歧
 *   → 落盘 <md 所在目录>/<stem>-chunks/；
 * 入口二（重划分）：既有的 <stem>-chunks.jsonl → 拼接正文 → 同样的章节优先重划分
 *   → 产物落回【该 jsonl 所在文件夹】（-chunks.md/-chunks.jsonl 原地更新，-refs.json 保留原文件）。
 *
 * 主体确定性、零 LLM；只有多义符号消歧可选调用模型（见 enrich.js）。
 * 逐块的问题生成、检查与统计由下游 chunks-q-factual 完成。
 *
 * 产物（与 chunks-q-factual 的输入契约一致，内容纯英文）：
 *   <stem>-chunks.jsonl       每行 {index, summary, charLen, content, role, skipGen, premise, premiseRefs,
 *                                  documentTitle, chapterPath, sectionPath, symbolRefs, unresolvedRefs, sourceRange}
 *   <stem>-chunks.md          分块结果人读版（正文 / 前提 / 符号引用 / 未解析引用分区）
 *   <stem>-refs.json          参考文献快照（仅 md 切分入口写；重划分保留原文件）
 *   <stem>-chunks-meta.json   运行元数据（tool: "md-chunks-factual"；重划分标注 rechunkOf）
 *   <stem>-resources.json     文档级资源（标题、符号表、术语表等原文与解析状态；全局符号注册表）
 */

const fs = require("fs");
const path = require("path");

const { parseReferences, stripReferences } = require("./refs");
const { readDocProfile, buildLogicTree } = require("./structure");
const { outputPaths, isChunksJsonl } = require("./scanner");
const { writeChunkFiles, loadChunksFile } = require("./review");
const { nowIso, clip } = require("./util");
const { analyzeDocument } = require("./docpipe");

async function processDocument({ inputPath, outDir, settings, stem: stemOverride, log = () => {}, stop = { stopped: false } }) {
  if (isChunksJsonl(inputPath)) return rechunkDocument({ inputPath, outDir, settings, stem: stemOverride, log, stop });
  return chunkDocument({ inputPath, outDir, settings, stem: stemOverride, log, stop });
}

/** -resources.json 内容：资源原文 + 全局符号注册表 + 结构（与块内容严格分离） */
function buildResourcesPayload({ documentTitle, source, analysis, note }) {
  return {
    tool: "md-chunks-factual",
    version: 1,
    documentTitle: documentTitle || "",
    source,
    ...(note ? { note } : {}),
    resources: analysis.resources.map((r) => ({
      id: r.id,
      kind: r.kind,
      kindLabel: r.kindLabel,
      heading: r.heading,
      level: r.level,
      lineRange: r.lineRange,
      status: r.status,
      confidence: r.confidence,
      parent: r.parent,
      source: r.source,
      content: r.content,
    })),
    symbols: analysis.registry.symbols.map((s) => ({
      symbol: s.display,
      key: s.key,
      base: s.base,
      style: s.style,
      definitions: s.definitions.map((d) => ({ meaning: d.meaning, source: d.source, status: d.status })),
      source: s.source,
      lineRange: s.lineRange,
    })),
    unresolvedSymbolRows: analysis.registry.unresolved,
    tables: analysis.registry.tables,
    structure: { chapters: analysis.chapters },
    counts: {
      resources: analysis.resources.length,
      ...analysis.registrySummary,
    },
  };
}

/** 公共：落盘（分块产物 + 元数据） */
function writeArtifacts({ paths, stem, chunkRows, profile, settings, started, stats, inputPath, outDir, extras = {}, writeRefs = null, log }) {
  writeChunkFiles(paths, stem, chunkRows, {
    inputPath,
    minSplitLength: settings.taskConfig.textSplitMinLength,
    maxSplitLength: settings.taskConfig.textSplitMaxLength,
    profile,
  });
  if (writeRefs) {
    fs.writeFileSync(paths.refs, JSON.stringify([...writeRefs.values()].sort((a, b) => a.num - b.num), null, 2), "utf8");
  }
  const logicTree = buildLogicTree({ profile, chunkRows });
  fs.writeFileSync(
    paths.meta,
    JSON.stringify(
      {
        tool: "md-chunks-factual",
        version: 2,
        stem,
        input: inputPath,
        outDir,
        createdAt: nowIso(),
        durationSec: Math.round((Date.now() - started) / 1000),
        partial: stats.partial,
        docProfile: {
          docType: profile.docType,
          docLabel: profile.docLabel || "",
          source: profile.source,
          flow: "factual",
        },
        logicTree,
        taskConfig: settings.taskConfig,
        ...extras,
        counts: {
          chunks: stats.chunks,
          skipped: stats.skipped,
          premiseChunks: stats.premiseChunks,
          symbolRefs: stats.symbolRefs || 0,
          unresolvedRefs: stats.unresolvedRefs || 0,
          resources: stats.resources || 0,
          symbols: stats.symbols || 0,
        },
        files: {
          chunks: path.basename(paths.chunks),
          chunksMd: path.basename(paths.chunksMd),
          refs: path.basename(paths.refs),
          resources: path.basename(paths.resources),
        },
      },
      null,
      2
    ),
    "utf8"
  );
  log(
    `已写出：${path.basename(paths.chunks)}（${chunkRows.length} 块）、${path.basename(paths.chunksMd)}、${path.basename(paths.resources)}` +
      `${writeRefs ? `、${path.basename(paths.refs)}（${writeRefs.size} 条）` : ""}、${path.basename(paths.meta)} → ${outDir}`
  );
  return logicTree;
}

/** 公共：分析结果 → 统计 + 元数据摘要 */
function analysisExtras(analysis) {
  const chapterTitles = analysis.chapters.map((c) => c.title);
  return {
    documentTitle: analysis.documentTitle || "",
    flow: "chapter-aware factual (deterministic; optional LLM symbol disambiguation)",
    resources: {
      count: analysis.resources.length,
      items: analysis.resources.map((r) => ({ id: r.id, kind: r.kind, heading: r.heading, level: r.level, lineRange: r.lineRange, status: r.status, parent: r.parent })),
      symbols: analysis.registrySummary,
      unresolvedRows: analysis.registry.unresolved.length,
    },
    structure: { chapters: analysis.chapters, chapterCount: chapterTitles.length },
    enrichment: analysis.enrichment,
  };
}

function analysisStats(analysis, stats) {
  stats.chunks = analysis.chunks.length;
  stats.premiseChunks = analysis.chunks.filter((c) => c.premise).length;
  stats.symbolRefs = analysis.chunks.reduce((n, c) => n + (c.symbolRefs || []).length, 0);
  stats.unresolvedRefs = analysis.chunks.reduce((n, c) => n + (c.unresolvedRefs || []).length, 0);
  stats.resources = analysis.resources.length;
  stats.symbols = analysis.registry.symbols.length;
  return stats;
}

/** 入口一：md 文件 → 结构识别 + 章优先切分 → <dir>/<stem>-chunks/ */
async function chunkDocument({ inputPath, outDir, settings, stem: stemOverride, log = () => {}, stop = { stopped: false } }) {
  const started = Date.now();
  // 产物命名去掉 md-clean 的 -processed 后缀（2026-12-13 约定）：Coastal Dynamics-processed.md → Coastal Dynamics-chunks.jsonl/-knowledge.jsonl
  // 全家桶文件名（chunks/chunk-knowledge/knowledge/q/a）随此派生，保持同 stem 一致
  const stem = (stemOverride || path.basename(inputPath).replace(/\.md$/i, "")).replace(/-processed$/i, "");
  if (/-chunks\.md$/i.test(path.basename(inputPath))) {
    throw new Error("输入是分块产物（*-chunks.md，信息文件），不能再切分：如需重新划分请直接提供 <stem>-chunks.jsonl");
  }
  const paths = outputPaths(outDir, stem);
  const stats = { stem, chunks: 0, skipped: 0, premiseChunks: 0, partial: false };
  fs.mkdirSync(outDir, { recursive: true });

  const cleanPartial = () => {
    let n = 0;
    for (const f of [paths.chunks, paths.chunksMd, paths.refs, paths.meta, paths.resources]) {
      try {
        if (fs.existsSync(f)) {
          fs.rmSync(f);
          n++;
        }
      } catch {
        /* 单个文件删除失败不阻塞 */
      }
    }
    log(`已停止：清理本次未完成产物 ${n} 个文件（${outDir} 中其他文件未动）`);
    return n;
  };

  // 0. 读取并剥离参考文献段
  const rawMd = fs.readFileSync(inputPath, "utf8");
  const refMap = parseReferences(rawMd);
  const { body } = stripReferences(rawMd);
  const profile = readDocProfile(inputPath);
  log(`文献 ${clip(stem, 60)}：全文 ${rawMd.length} 字符，参考文献 ${refMap.size} 条，正文 ${body.length} 字符`);

  // 1. 结构识别 + 章优先切分 + 引用/符号（确定性；可选 LLM 消歧）
  const analysis = await analyzeDocument({ body, settings, source: inputPath, log });
  if (!analysis.chunks.length) throw new Error("切分后没有任何文本块（检查正文长度、切分参数与文档结构）");
  const maxLen = Math.max(...analysis.chunks.map((c) => c.charLen));
  log(`切分为 ${analysis.chunks.length} 个块（章节优先；最大块 ${maxLen} 字符；${analysis.chapters.length} 章/附录）`);
  log(
    `文档级资源：${analysis.resources.map((r) => `${r.heading}（${r.kind}，${r.lineRange[0]}-${r.lineRange[1]} 行）`).join("；") || "无"}` +
      `；符号注册表 ${analysis.registrySummary.symbols} 个（多义 ${analysis.registrySummary.ambiguousSymbols}）`
  );
  fs.writeFileSync(paths.resources, JSON.stringify(buildResourcesPayload({ documentTitle: analysis.documentTitle, source: inputPath, analysis }), null, 2), "utf8");
  analysisStats(analysis, stats);
  log(`引用回溯：${stats.premiseChunks}/${stats.chunks} 块带前提包；符号引用 ${stats.symbolRefs} 条；未解析引用 ${stats.unresolvedRefs} 条`);

  // 2. 落盘
  const logicTree = writeArtifacts({
    paths,
    stem,
    chunkRows: analysis.chunks,
    profile,
    settings,
    started,
    stats,
    inputPath,
    outDir,
    writeRefs: refMap,
    extras: analysisExtras(analysis),
    log,
  });
  if (stop.stopped) {
    stats.partial = true;
    cleanPartial();
    throw new Error("已停止：本次运行已取消，未完成产物已清理");
  }
  return { ok: true, stem, paths, stats, logicTree, documentTitle: analysis.documentTitle, resources: analysis.resources.length, symbols: analysis.registrySummary };
}

/** 入口二：<stem>-chunks.jsonl → 拼接正文 → 章节优先重划分 → 产物落回所在文件夹 */
async function rechunkDocument({ inputPath, outDir, settings, stem: stemOverride, log = () => {}, stop = { stopped: false } }) {
  const started = Date.now();
  const stem = stemOverride || path.basename(inputPath).replace(/-chunks\.jsonl$/i, "").replace(/\.jsonl$/i, "");
  const dir = outDir || path.dirname(inputPath); // 默认输出 = jsonl 所在文件夹（成对产物处）
  const paths = outputPaths(dir, stem);
  const stats = { stem, chunks: 0, skipped: 0, premiseChunks: 0, partial: false };
  fs.mkdirSync(dir, { recursive: true });

  const cleanPartial = () => {
    const keep = path.resolve(inputPath); // 重划分的产物路径就是输入 jsonl：停止时保留，不能把输入删掉
    let n = 0;
    for (const f of [paths.chunks, paths.chunksMd, paths.meta, paths.resources]) {
      try {
        if (path.resolve(f) !== keep && fs.existsSync(f)) {
          fs.rmSync(f);
          n++;
        }
      } catch {
        /* 单个文件删除失败不阻塞 */
      }
    }
    log(`已停止：清理本次未完成产物 ${n} 个文件（${dir} 中其他文件未动；输入 jsonl 已保留）`);
    return n;
  };

  // 0. 读取既有分块：正文按序拼接（重划分的"原文"；premise 字段随后整体重建，不沿用）
  const rows = loadChunksFile(inputPath);
  if (!rows || !rows.length) throw new Error(`无法读取分块文件：${inputPath}`);
  const oldLens = rows.map((r) => r.charLen ?? String(r.content || "").length);
  log(`读取既有分块 ${path.basename(inputPath)}：${rows.length} 块（${oldLens.join(", ")} 字符）→ 拼接正文重新划分`);
  const body = rows.map((r) => String(r.content || "").trim()).filter(Boolean).join("\n\n");
  const profile = { docType: "factual", docLabel: "", source: `rechunk of ${path.basename(inputPath)}` };

  // 1. 结构识别 + 章优先重划分 + 引用/符号重建
  const analysis = await analyzeDocument({ body, settings, source: inputPath, log });
  if (!analysis.chunks.length) throw new Error("重划分后没有任何文本块（检查 jsonl 内容与切分参数）");
  log(`重新划分为 ${analysis.chunks.length} 个块（章节优先；${analysis.chapters.length} 章/附录）`);

  fs.writeFileSync(
    paths.resources,
    JSON.stringify(
      buildResourcesPayload({
        documentTitle: analysis.documentTitle,
        source: inputPath,
        analysis,
        note: "rechunk of an existing -chunks.jsonl: document-level resources may be incomplete (the original front matter is not part of the chunk stream)",
      }),
      null,
      2
    ),
    "utf8"
  );
  analysisStats(analysis, stats);
  const before = { chunks: rows.length, maxChunkChars: Math.max(...oldLens) };

  // 2. 落盘（-refs.json 不动：重划分无法从 jsonl 解析参考文献表，保留原快照）
  const logicTree = writeArtifacts({
    paths,
    stem,
    chunkRows: analysis.chunks,
    profile,
    settings,
    started,
    stats,
    inputPath,
    outDir: dir,
    extras: { ...analysisExtras(analysis), rechunkOf: path.basename(inputPath), before },
    writeRefs: null,
    log,
  });
  if (stop.stopped) {
    stats.partial = true;
    cleanPartial();
    throw new Error("已停止：本次运行已取消，未完成产物已清理");
  }
  return { ok: true, stem, paths, stats, logicTree, before, documentTitle: analysis.documentTitle };
}

module.exports = { processDocument, chunkDocument, rechunkDocument, buildResourcesPayload };
