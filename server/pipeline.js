"use strict";

/**
 * md-chunks-factual 流水线（教材/陈述性文件专版，全流程零 LLM）：
 *
 * 入口一（切分）：md 文件 → 剥离参考文献 → simple 模式切分（小节完整优先）→ 引用回溯前提包
 *   → 落盘 <md 所在目录>/<stem>-chunks/；
 * 入口二（重划分）：既有的 <stem>-chunks.jsonl（成对 -chunks.md + -chunks.jsonl，如 research 版
 *   或旧配置产出的过粗/过大分块）→ 拼接正文 → simple 模式重新划分 → 前提包重建 →
 *   产物落回【该 jsonl 所在文件夹】（-chunks.md/-chunks.jsonl 原地更新，-refs.json 保留原文件）。
 *
 * 逐块的问题生成、检查与统计由下游 chunks-q-factual 完成。
 *
 * 产物（与 chunks-q-factual 的输入契约一致，内容纯英文）：
 *   <stem>-chunks.jsonl       每行 {index, summary, charLen, content, role, skipGen, premise, premiseRefs}
 *   <stem>-chunks.md          分块结果人读版
 *   <stem>-refs.json          参考文献快照（仅 md 切分入口写；重划分保留原文件）
 *   <stem>-chunks-meta.json   运行元数据（tool: "md-chunks-factual"；重划分标注 rechunkOf）
 */

const fs = require("fs");
const path = require("path");

const { parseReferences, stripReferences } = require("./refs");
const { buildPremise } = require("./derivation");
const { readDocProfile, splitStructured, buildLogicTree } = require("./structure");
const { outputPaths, isChunksJsonl } = require("./scanner");
const { writeChunkFiles, loadChunksFile } = require("./review");
const { nowIso, clip } = require("./util");

/**
 * 处理单个任务（切分或重划分，按输入类型自动路由）。
 * @param {Object} p
 * @param {string} p.inputPath md 文件（切分）或 <stem>-chunks.jsonl（重划分）
 * @param {string} p.outDir   输出目录（md → <dir>/<stem>-chunks/；jsonl → 默认其所在文件夹）
 * @param {Object} p.settings 完整 settings
 * @param {string} [p.stem]   覆盖产物 stem
 * @param {Function} p.log    (line)=>void 进度日志
 * @param {Object} [p.stop]   {stopped:boolean} 停止信号
 */
async function processDocument({ inputPath, outDir, settings, stem: stemOverride, log = () => {}, stop = { stopped: false } }) {
  if (isChunksJsonl(inputPath)) return rechunkDocument({ inputPath, outDir, settings, stem: stemOverride, log, stop });
  return chunkDocument({ inputPath, outDir, settings, stem: stemOverride, log, stop });
}

/** 公共：simple 切分 + 前提包重建（md 与重划分两个入口共用） */
function splitAndBuildPremise(body, settings, log) {
  const r = splitStructured(body, settings);
  const chunkRows = settings.chunkLimit > 0 ? r.chunkRows.slice(0, settings.chunkLimit) : r.chunkRows;
  if (chunkRows.length === 0) throw new Error("切分后没有任何文本块（检查正文长度与切分参数）");
  const maxLen = Math.max(...chunkRows.map((c) => c.charLen));
  log(`切分为 ${chunkRows.length} 个文本块（simple 模式：小节完整优先；最大块 ${maxLen} 字符）：${chunkRows.map((c) => `${clip(c.summary || "?", 30)}`).join(", ")}`);

  const deriv = settings.taskConfig.derivationContext || {};
  let premiseChunks = 0;
  if (deriv.enabled !== false) {
    for (let i = 0; i < chunkRows.length; i++) {
      const p = buildPremise(chunkRows, i, { maxChars: Math.max(200, Number(deriv.maxPremiseChars) || 2000) });
      if (p) {
        chunkRows[i].premise = p.premise;
        chunkRows[i].premiseRefs = p.refs;
        premiseChunks++;
      }
    }
    if (premiseChunks) log(`引用回溯：${premiseChunks}/${chunkRows.length} 块带前文/附录前提包`);
  }
  return { chunkRows, premiseChunks };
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
        version: 1,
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
        counts: { chunks: stats.chunks, skipped: stats.skipped, premiseChunks: stats.premiseChunks },
        files: {
          chunks: path.basename(paths.chunks),
          chunksMd: path.basename(paths.chunksMd),
          refs: path.basename(paths.refs),
        },
      },
      null,
      2
    ),
    "utf8"
  );
  log(
    `已写出：${path.basename(paths.chunks)}（${chunkRows.length} 块）、${path.basename(paths.chunksMd)}${writeRefs ? `、${path.basename(paths.refs)}（${writeRefs.size} 条）` : ""}、${path.basename(paths.meta)} → ${outDir}`
  );
  return logicTree;
}

/** 入口一：md 文件 → simple 切分 → <dir>/<stem>-chunks/ */
async function chunkDocument({ inputPath, outDir, settings, stem: stemOverride, log = () => {}, stop = { stopped: false } }) {
  const started = Date.now();
  const stem = stemOverride || path.basename(inputPath).replace(/\.md$/i, "");
  if (/-chunks\.md$/i.test(path.basename(inputPath))) {
    throw new Error("输入是分块产物（*-chunks.md，信息文件），不能再切分：如需重新划分请直接提供 <stem>-chunks.jsonl");
  }
  const paths = outputPaths(outDir, stem);
  const stats = { stem, chunks: 0, skipped: 0, premiseChunks: 0, partial: false };
  fs.mkdirSync(outDir, { recursive: true });

  const cleanPartial = () => {
    let n = 0;
    for (const f of [paths.chunks, paths.chunksMd, paths.refs, paths.meta]) {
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
  log(`策略：factual 教材切分（simple 模式：max 内小节完整优先，小段累积至 min；全流程零 LLM）`);

  // 1. simple 切分 + 前提包
  const { chunkRows, premiseChunks } = splitAndBuildPremise(body, settings, log);
  stats.chunks = chunkRows.length;
  stats.premiseChunks = premiseChunks;

  // 2. 落盘
  const logicTree = writeArtifacts({
    paths,
    stem,
    chunkRows,
    profile,
    settings,
    started,
    stats,
    inputPath,
    outDir,
    writeRefs: refMap,
    log,
  });
  if (stop.stopped) {
    stats.partial = true;
    cleanPartial();
    throw new Error("已停止：本次运行已取消，未完成产物已清理");
  }
  return { ok: true, stem, paths, stats, logicTree };
}

/** 入口二：<stem>-chunks.jsonl → 拼接正文 → simple 重划分 → 产物落回所在文件夹 */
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
    for (const f of [paths.chunks, paths.chunksMd, paths.meta]) {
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

  // 1. simple 重划分 + 前提包重建
  const { chunkRows, premiseChunks } = splitAndBuildPremise(body, settings, log);
  stats.chunks = chunkRows.length;
  stats.premiseChunks = premiseChunks;
  const before = { chunks: rows.length, maxChunkChars: Math.max(...oldLens) };

  // 2. 落盘（-refs.json 不动：重划分无法从 jsonl 解析参考文献表，保留原快照）
  const logicTree = writeArtifacts({
    paths,
    stem,
    chunkRows,
    profile,
    settings,
    started,
    stats,
    inputPath,
    outDir: dir,
    extras: { rechunkOf: path.basename(inputPath), before },
    writeRefs: null,
    log,
  });
  if (stop.stopped) {
    stats.partial = true;
    cleanPartial();
    throw new Error("已停止：本次运行已取消，未完成产物已清理");
  }
  return { ok: true, stem, paths, stats, logicTree };
}

module.exports = { processDocument, chunkDocument, rechunkDocument };
