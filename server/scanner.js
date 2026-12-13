"use strict";

// 目录扫描（md-chunks-factual 专用）：
//
// 文件夹扫盘（次级递归扫描）：凡某个文件夹下【同时】存在 <stem>-chunks.md 与
//   <stem>-chunks.jsonl（一份已成对的分块产物，如 Middleburg2019_book_marineCarbonBGC-chunks.*），
//   即把该 -chunks.jsonl 加入任务队列——任务 = 用当前切分长度重新划分该分块（对过粗/过大的
//   旧分块重切）；该文件夹同时默认作为输出保存文件夹（产物原地更新，不另建目录）。
// 文件模式：显式给路径，两类输入皆可——
//   *.md            → 常规切分（输出 <默认根>/md-chunks-factual/，默认根见 defaultChunksOutDir；或显式 outputDir 下的 md-chunks-factual/）；
//   *-chunks.jsonl  → 重划分（输出默认其所在文件夹）。

const fs = require("fs");
const path = require("path");

const CHUNKS_SUFFIX = "-chunks.jsonl"; // 分块结果（重划分入口 / 切分产物）
const CHUNKS_MD_SUFFIX = "-chunks.md"; // 分块结果人读版（成对存在才认定有效）
const REFS_SUFFIX = "-refs.json"; // 参考文献快照
const CHUNKS_META_SUFFIX = "-chunks-meta.json"; // 运行元数据
const RESOURCES_SUFFIX = "-resources.json"; // 文档级资源（标题 / 符号表 / 术语表…）

function listPdfNames(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => !f.startsWith(".") && f.toLowerCase().endsWith(".pdf"));
  } catch {
    return [];
  }
}

/** 是否为分块结果 jsonl（重划分入口） */
function isChunksJsonl(inputPath) {
  return /-chunks\.jsonl$/i.test(String(inputPath || ""));
}

/** 是否为本工具/上游的分块产物人读版（不能再作为 md 输入切分） */
function isChunksMd(inputPath) {
  return /-chunks\.md$/i.test(String(inputPath || ""));
}

/** 从 -chunks.jsonl 路径取 stem（<stem>-chunks.jsonl → <stem>） */
function chunksStem(inputPath) {
  return path.basename(inputPath).replace(/-chunks\.jsonl$/i, "").replace(/\.jsonl$/i, "");
}

/**
 * 输出目录留空时的默认产物根目录：
 * md-clean 产物约定为 md-clean/<stem>-processed.md（旧版 <stem>-cleaned/ 内）——此时产物
 * 与 md-clean 目录同级（教材文件夹下）；否则与输入同级。
 * 产物统一写入固定项目文件夹 md-chunks-factual/（统一目录约定：<教材文件夹>/md-chunks-factual/）。
 */
function defaultChunksOutDir(inputPath) {
  const dir = path.dirname(String(inputPath));
  const base = path.basename(dir);
  if (base === "md-clean" || /-cleaned$/i.test(base)) return path.dirname(dir);
  return dir;
}

/** 统一产物文件夹名：<教材文件夹>/md-chunks-factual/ */
const CHUNKS_OUT_DIR_NAME = "md-chunks-factual";

/**
 * 次级扫描：递归遍历 root（含 root 自身），收集「同目录同时存在 <stem>-chunks.md 与
 * <stem>-chunks.jsonl」的文件夹。每对产物生成一条重划分任务：输入 = -chunks.jsonl，
 * 输出目录 = 该文件夹。
 * status: done（meta 显示本工具已重划分过）| ready（待重划分）。
 */
function scanRoot(root) {
  const entries = [];
  const stack = [root];
  const seenDirs = new Set();
  while (stack.length) {
    const dir = stack.pop();
    const key = path.resolve(dir);
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    let names;
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const jsonls = names.filter((e) => e.isFile() && /-chunks\.jsonl$/i.test(e.name));
    for (const j of jsonls) {
      const stem = chunksStem(j.name);
      const mdName = stem + CHUNKS_MD_SUFFIX;
      if (!names.some((e) => e.isFile() && e.name === mdName)) continue; // 必须成对存在
      const inputPath = path.join(dir, j.name);
      const metaPath = path.join(dir, stem + CHUNKS_META_SUFFIX);
      let done = false;
      try {
        done = JSON.parse(fs.readFileSync(metaPath, "utf8")).tool === "md-chunks-factual";
      } catch {
        /* 无 meta 或非本工具产物 → ready */
      }
      entries.push({
        dir,
        relDir: path.relative(root, dir) || ".",
        journal: "",
        volume: "",
        stem,
        pdfPath: "",
        inputPath,
        outDir: dir, // 产物默认保存在 chunks 文件所在文件夹
        chunksPath: inputPath,
        status: done ? "done" : "ready",
      });
    }
    // 继续下钻（跳过隐藏目录与 MinerU output）
    for (const ent of names) {
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith(".") || ent.name.toLowerCase() === "mineru output") continue;
      stack.push(path.join(dir, ent.name));
    }
  }
  entries.sort((a, b) => a.relDir.localeCompare(b.relDir) || a.stem.localeCompare(b.stem));
  entries.forEach((e, i) => (e.index = i + 1));
  return entries;
}

/**
 * 文件模式：显式给若干路径（*.md 切分 / *-chunks.jsonl 重划分），两类可混用。
 * 输出目录：md → <outputDir||md所在目录>/<stem>-chunks/；jsonl → <outputDir||jsonl所在目录>。
 */
function scanFiles(files, outputDir) {
  const entries = [];
  for (const inputPath of files) {
    const base = path.basename(inputPath);
    const dir = path.dirname(inputPath);
    let stem, outDir, status, skipReason;
    if (isChunksJsonl(inputPath)) {
      stem = chunksStem(inputPath);
      outDir = outputDir || dir; // 默认输出 = jsonl 所在文件夹
      status = fs.existsSync(inputPath) ? "ready" : "missing";
    } else if (/\.md$/i.test(base)) {
      stem = base.replace(/\.md$/i, "");
      outDir = path.join(outputDir || defaultChunksOutDir(inputPath), CHUNKS_OUT_DIR_NAME);
      if (isChunksMd(inputPath)) {
        status = "error";
        skipReason = "输入是分块产物（*-chunks.md）；如需重新划分请提供对应的 -chunks.jsonl";
      } else {
        status = fs.existsSync(inputPath) ? "ready" : "missing";
      }
    } else {
      stem = base.replace(/\.[^.]+$/, "");
      outDir = outputDir || dir;
      status = "error";
      skipReason = "仅支持 *.md（切分）与 *-chunks.jsonl（重划分）";
    }
    const chunksPath = isChunksJsonl(inputPath) ? inputPath : path.join(outDir, stem + CHUNKS_SUFFIX);
    // 已切分判定：输出目录里已有【本工具生成】的产物（meta.tool = md-chunks-factual）+ jsonl ⇒ done。
    // 与 /api/process 的跳过条件一致；research 版/旧配置的旧产物没有该 meta，仍按待处理（允许重切）。
    if (status === "ready") {
      const paths = outputPaths(outDir, stem);
      try {
        const meta = JSON.parse(fs.readFileSync(paths.meta, "utf8"));
        if (meta && meta.tool === "md-chunks-factual" && fs.existsSync(paths.chunks)) status = "done";
      } catch {
        /* 无 meta 或非本工具产物：保持 ready */
      }
    }
    entries.push({
      dir,
      relDir: dir,
      journal: "",
      volume: "",
      stem,
      pdfPath: "",
      inputPath,
      outDir,
      chunksPath,
      status,
      skipReason,
    });
  }
  entries.forEach((e, i) => (e.index = i + 1));
  return entries;
}

/** 输出目录中某文献的全部产物路径 */
function outputPaths(outDir, stem) {
  return {
    chunks: path.join(outDir, stem + CHUNKS_SUFFIX),
    chunksMd: path.join(outDir, stem + CHUNKS_MD_SUFFIX),
    refs: path.join(outDir, stem + REFS_SUFFIX),
    meta: path.join(outDir, stem + CHUNKS_META_SUFFIX),
    resources: path.join(outDir, stem + RESOURCES_SUFFIX),
  };
}

module.exports = {
  CHUNKS_SUFFIX,
  CHUNKS_MD_SUFFIX,
  REFS_SUFFIX,
  CHUNKS_META_SUFFIX,
  RESOURCES_SUFFIX,
  listPdfNames,
  isChunksJsonl,
  isChunksMd,
  chunksStem,
  defaultChunksOutDir,
  CHUNKS_OUT_DIR_NAME,
  scanRoot,
  scanFiles,
  outputPaths,
};
