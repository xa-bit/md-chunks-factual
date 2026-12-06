"use strict";

/**
 * md-chunks Web 服务（零依赖，仅用 Node 内置模块），架构同 pdf-md / md-clean / md-q 家族。
 *
 * - 提供 web/ 交互页面
 * - 扫描文献库（期刊/卷/文献）找 md-clean 产物，或文件模式指定多个 md
 * - 逐篇执行：剥离参考文献 → 文献类型分流 → 分层切分（split-markdown + 角色化）
 *   → 引用回溯前提包 → 落盘 <stem>-chunks/
 * - 逐块问题生成由下游 chunks-q 项目（端口 3217）读取 -chunks.jsonl 完成
 * - 设置持久化 server/state.json
 *
 * 启动: npm start，然后浏览器打开 http://localhost:3216
 */

const http = require("http");
const path = require("path");
const fs = require("fs");
const { execFile } = require("child_process");

const { processDocument } = require("./pipeline");
const { scanRoot, scanFiles, outputPaths, isChunksJsonl, isChunksMd, chunksStem } = require("./scanner");
const { computeChunks } = require("./chunker");
const { loadChunksFile } = require("./review");
const { loadState, saveState, MODEL_PROVIDERS, recommendedSplitLengths } = require("./state");
const { testModel, listModels, scanReasoningLevels } = require("./llm");
const {
  runKnowledgeForDocument,
  resolveKnowledgeSaveDir,
  knowledgePaths,
  loadKnowledgeFile,
} = require("./knowledge-pipeline");
const { knowledgeQuotaFor, buildKnowledgePrompt, effectiveKnowledgePrompt, promptHash, KNOWLEDGE_PROMPT_VERSION } = require("./knowledge");

const PORT = Number(process.env.PORT) || 3219;
const ROOT = path.resolve(__dirname, "..");
const WEB_DIR = path.join(ROOT, "web");

let state = loadState();
let current = null; // 当前处理任务 {stopped}
let busy = false;
let knowledgeJob = null; // 知识提取后台任务 {running, stem, saveDir, total, done, startedAt, error}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 16 * 1024 * 1024) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("请求体不是合法的 JSON"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

/** 任务日志器：每条带本地时间戳（处理 / 知识提取任务共用） */
function newTaskLogger() {
  const logs = [];
  const stamp = () => new Date().toTimeString().slice(0, 8);
  const log = (line) => {
    const text = `[${stamp()}] ${line}`;
    logs.push(text.slice(0, 560));
    console.log("  [md-chunks-factual] " + text);
  };
  return { logs, log };
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

function serveStatic(req, res, pathname) {
  const rel = pathname === "/" ? "index.html" : pathname.slice(1);
  const file = path.normalize(path.join(WEB_DIR, rel));
  // 必须按目录边界判断，否则 web/../web2/x 这类兄弟目录会通过前缀检查
  if (file !== WEB_DIR && !file.startsWith(WEB_DIR + path.sep)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  fs.readFile(file, (err, content) => {
    if (err) {
      res.writeHead(404);
      return res.end("Not Found");
    }
    // html/js/css 不缓存（前端改动即时生效）；字体等静态资源允许缓存
    const code = /\.(html|js|css)$/i.test(file);
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file)] || "application/octet-stream",
      "Cache-Control": code ? "no-cache" : "public, max-age=86400",
    });
    res.end(content);
  });
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

/** 项目结构扫描：代码文件清单（排除 node_modules/.git/日志/密钥文件） */
function scanProjectFiles() {
  const out = [];
  const walk = (dir, rel) => {
    let names;
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of names) {
      if (ent.name.startsWith(".") || ent.name === "node_modules" || ent.name === "state.json" || ent.name.endsWith(".log")) continue;
      const p = path.join(dir, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (ent.name === "output" || ent.name.toLowerCase() === "mineru output") continue;
        walk(p, r);
      } else {
        try {
          const st = fs.statSync(p);
          out.push({ path: r, size: st.size, mtime: st.mtime.toISOString().slice(0, 16).replace("T", " ") });
        } catch {
          /* 忽略 */
        }
      }
    }
  };
  walk(ROOT, "");
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

/** 运行流程描述（按当前设置生成，反映切分侧参数） */
function flowDescription(settings) {
  const t = settings.taskConfig || {};
  const d = t.derivationContext || {};
  return [
    `① 输入：教材/陈述性文献 md，或既有 <stem>-chunks.jsonl（成对 -chunks.md + -chunks.jsonl 的重划分）`,
    `② 剥离 References → 快照 -refs.json（分块与后续问题生成都不见文献表）`,
    `③ 结构识别：文档标题 → 元数据；符号表/术语表/前言等文档级资源单独抽出入 -resources.json（不参与正文切分）`,
    `④ 切分：大章硬边界 + 章内规划式划分（chapter-complete-first, plan-then-split；块绝不跨大章；章内 K = ceil(L/max) 均衡归组、允许跨节、小节原子；超长节均衡再切 Part i/N；min ${t.textSplitMinLength} / max ${t.textSplitMaxLength}；确定性、零 LLM）`,
    `⑤ 引用与符号：类型化索引回溯 Eq/Sec/Fig/Table/Appendix（${d.enabled !== false ? "开" : "关"}，上限 ${d.maxPremiseChars ?? 2000} 字符/块，找不到对象记 unresolved）；逐块匹配符号定义（symbolRefs）`,
    `⑥ 可选语义增强：${t.semanticEnrichment && t.semanticEnrichment.enabled ? "开（仅多义符号消歧，带缓存/上限/失败回退）" : "关（零模型调用）"}`,
    `⑦ 知识提取（独立入口，自 chunks-q-factual 迁移）：浏览区「生成知识清单（LLM）」按钮或 CLI 对已有 chunk 逐块提取（每 ${t.knowledgeExtraction?.knowledgePointLength || 2000} 字符约 1 个知识点；保存目录根写 <stem>-knowledge.jsonl，过程量落 <stem>-knowledge/；清单已最新时跳过，0 次模型调用）；处理流程本身零模型调用`,
    `⑧ 产物：-chunks.jsonl（chunks-q 输入契约，含 role/skipGen/premise + 章节/符号/未解析元数据） / -chunks.md / -resources.json / -refs.json / -chunks-meta.json（知识提取开启时另写 <stem>-knowledge.jsonl）`,
    `⑨ 下游：chunks-q（端口 3218）读 -chunks.jsonl 生成问题；或知识清单下游任务读 <stem>-knowledge.jsonl`,
  ];
}

async function handleApi(req, res, pathname, body) {
  if (pathname === "/api/info") {
    return sendJson(res, 200, {
      ok: true,
      name: "md-chunks-factual",
      port: PORT,
      providers: MODEL_PROVIDERS,
      recommendedSplit: recommendedSplitLengths(state.settings.taskConfig),
      defaults: {},
    });
  }

  if (pathname === "/api/about") {
    return sendJson(res, 200, {
      ok: true,
      name: "md-chunks-factual",
      port: PORT,
      files: scanProjectFiles(),
      flow: flowDescription(state.settings),
      strategy: "factual simple-mode chunking (section-complete-first)"
    });
  }

  if (pathname === "/api/settings") {
    if (req.method === "GET") return sendJson(res, 200, { ok: true, settings: state.settings });
    const s = body.settings && typeof body.settings === "object" ? body.settings : null;
    if (!s) return sendJson(res, 400, { error: "缺少设置内容" });
    const { sanitizeSettings } = require("./state");
    state.settings = sanitizeSettings(s);
    saveState(state);
    return sendJson(res, 200, { ok: true, settings: state.settings });
  }

  if (pathname === "/api/scan") {
    const mode = body.mode === "files" ? "files" : "folder";
    let entries;
    if (mode === "files") {
      const files = String(body.files || "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const outputDir = String(body.outputDir || "").trim();
      if (!files.length) return sendJson(res, 400, { error: "请提供至少一个 md / -chunks.jsonl 路径" });
      // 输出目录可省：md 默认 <所在目录>/<stem>-chunks/；-chunks.jsonl 默认所在文件夹（重划分原地更新）
      // 注意：空串不能拼成 ROOT，否则「输出目录留空」会被当成项目根目录
      const absOut = outputDir ? (path.isAbsolute(outputDir) ? outputDir : path.join(ROOT, outputDir)) : "";
      entries = scanFiles(files.map((f) => (path.isAbsolute(f) ? f : path.join(ROOT, f))), absOut);
    } else {
      const root = String(body.root || "").trim();
      if (!root) return sendJson(res, 400, { error: "目标文件夹不能为空" });
      const abs = path.isAbsolute(root) ? root : path.join(ROOT, root);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
        return sendJson(res, 400, { error: "文件夹不存在: " + abs });
      }
      entries = scanRoot(abs);
    }
    const summary = {
      ok: true,
      mode,
      total: entries.length,
      ready: entries.filter((e) => e.status === "ready").length,
      done: entries.filter((e) => e.status === "done").length,
      missing: entries.filter((e) => e.status === "missing").length,
      error: entries.filter((e) => e.status === "error").length,
      entries,
    };
    return sendJson(res, 200, summary);
  }

  if (pathname === "/api/process") {
    if (busy || current) return sendJson(res, 409, { error: "已有处理任务在执行中" });
    const inputPath = String(body.inputPath || "").trim();
    const outDir = String(body.outDir || "").trim();
    const force = body.force === true || state.settings.force;
    if (!inputPath) return sendJson(res, 400, { error: "缺少 inputPath（md 或 -chunks.jsonl）" });
    const rechunk = isChunksJsonl(inputPath);
    if (!rechunk && isChunksMd(inputPath))
      return sendJson(res, 400, { error: "输入是分块产物（*-chunks.md）；如需重新划分请提供对应的 -chunks.jsonl" });
    if (!fs.existsSync(inputPath)) return sendJson(res, 400, { error: "文件不存在: " + inputPath });
    // 产物 stem 与输出目录：md → <stem>-chunks/ 约定；-chunks.jsonl → 默认所在文件夹（成对产物处）
    let stem, effOut;
    if (rechunk) {
      stem = chunksStem(inputPath);
      effOut = outDir || path.dirname(inputPath);
    } else {
      const mdStem = path.basename(inputPath).replace(/\.md$/i, "");
      const dirStem = /^(.+)-chunks$/.exec(path.basename(outDir || ""));
      stem = dirStem ? dirStem[1] : mdStem;
      effOut = outDir || path.join(path.dirname(inputPath), mdStem + "-chunks");
    }
    const paths = outputPaths(effOut, stem);
    // done 判定：仅当现有产物确由本工具（factual）生成时才视为已完成；research 版/旧配置
    // 产出的过粗分块一律允许重切（这正是本工具的用途）
    let alreadyFactual = false;
    try {
      alreadyFactual = JSON.parse(fs.readFileSync(paths.meta, "utf8")).tool === "md-chunks-factual";
    } catch {
      /* 无 meta */
    }
    if (!force && alreadyFactual && fs.existsSync(paths.chunks)) {
      return sendJson(res, 200, { ok: true, skipped: true, reason: "已由 md-chunks-factual 生成 " + paths.chunks, chunksPath: paths.chunks });
    }
    busy = true;
    current = { stopped: false, abort: new AbortController() };
    const { logs, log } = newTaskLogger();
    try {
      // 切分流程本身零 LLM；知识提取是独立入口（浏览区「生成知识清单」/ CLI），不在处理流程内自动执行
      const result = await processDocument({
        inputPath,
        outDir: effOut,
        settings: state.settings,
        stem,
        log,
        stop: current,
      });
      result.logs = logs;
      return sendJson(res, 200, result);
    } catch (e) {
      return sendJson(res, 502, { ok: false, error: e.message, logs });
    } finally {
      busy = false;
      current = null;
    }
  }

  if (pathname === "/api/stop") {
    if (current) {
      current.stopped = true;
      try {
        current.abort.abort(); // 立即中止进行中的 LLM 请求
      } catch {
        /* 忽略 */
      }
    }
    return sendJson(res, 200, { ok: true, stopping: !!current });
  }

  // 暂停：立即中止当前文献的进行中 LLM 请求（章节分类失败软降级为规则结果，
  // 当前文献照常收尾落盘）；队列侧由前端在当前文献完成后停住，等待「继续」。
  if (pathname === "/api/pause") {
    if (current) {
      current.paused = true;
      try {
        current.abort.abort();
      } catch {
        /* 忽略 */
      }
    }
    return sendJson(res, 200, { ok: true, pausing: !!current });
  }

  if (pathname === "/api/status") {
    return sendJson(res, 200, {
      ok: true,
      busy,
      hasStop: !!current,
      knowledge: knowledgeJob
        ? { running: !!knowledgeJob.running, stem: knowledgeJob.stem, done: knowledgeJob.done, total: knowledgeJob.total, error: knowledgeJob.error, startedAt: knowledgeJob.startedAt, stats: knowledgeJob.stats || null }
        : { running: false },
    });
  }

  if (pathname === "/api/test-model") {
    const cfg = body.model;
    if (!cfg || !cfg.endpoint) return sendJson(res, 400, { error: "缺少模型配置" });
    const r = await testModel(cfg);
    return sendJson(res, 200, r);
  }

  if (pathname === "/api/list-models") {
    const cfg = body.model;
    if (!cfg || !cfg.endpoint) return sendJson(res, 400, { error: "缺少接口地址" });
    const r = await listModels(cfg);
    return sendJson(res, 200, r);
  }

  // 思考等级扫描（逐候选发极小补全探测端点接受的写法：reasoning_effort / thinking / enable_thinking）
  if (pathname === "/api/scan-reasoning") {
    const cfg = body.model;
    if (!cfg || !cfg.endpoint) return sendJson(res, 400, { error: "缺少模型配置" });
    const r = await scanReasoningLevels(cfg);
    return sendJson(res, 200, r);
  }

  // 同目录下其它兄弟项目（md-clean / md-chunks / chunks-q / q-a 家族）已保存的模型配置：
  // 供设置页「同步模型配置」按钮一键导入（只读；只读取各项目 server/state.json）
  if (pathname === "/api/model-sources") {
    const sources = [];
    let names = [];
    try {
      names = fs.readdirSync(path.join(ROOT, ".."), { withFileTypes: true });
    } catch {
      names = [];
    }
    for (const ent of names) {
      if (!ent.isDirectory() || ent.name === path.basename(ROOT)) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(ROOT, "..", ent.name, "server", "state.json"), "utf8"));
        const models = raw && raw.settings && raw.settings.models;
        if (!models || !Object.keys(models).length) continue;
        // 只认已填过接口地址或模型 ID 的配置，避免把空壳项目列出来
        const usable = Object.entries(models).filter(([, m]) => m && ((m.endpoint || "").trim() || (m.modelId || "").trim()));
        if (!usable.length) continue;
        sources.push({ project: ent.name, models });
      } catch {
        /* 非本家族项目或不可读：跳过 */
      }
    }
    sources.sort((a, b) => a.project.localeCompare(b.project));
    return sendJson(res, 200, { ok: true, sources });
  }

  // 切分长度建议（按上下文预算；前端"按上下文自动计算"按钮调用）
  if (pathname === "/api/split-recommend") {
    const tc = body.taskConfig && typeof body.taskConfig === "object" ? body.taskConfig : state.settings.taskConfig;
    return sendJson(res, 200, { ok: true, ...recommendedSplitLengths(tc) });
  }

  // 目录浏览（任务区/浏览页「选择…」弹窗共用）。
  // mode=file：列出可作为输入的文件——常规 md（排除 *-chunks.md 人读版产物）与 *-chunks.jsonl（重划分输入）；
  // mode=dir ：输出目录/文献库根目录选择用，只列子目录（含 *-chunks 产物目录，便于原地更新）。
  if (pathname === "/api/list-dir") {
    const mode = body.mode === "dir" ? "dir" : "file";
    const requested = String(body.dir || "").trim();
    let dir = requested;
    if (!dir || !path.isAbsolute(dir)) dir = path.parse(process.cwd()).root; // 从根开始
    let stat = null;
    try {
      stat = fs.statSync(dir);
    } catch {
      stat = null;
    }
    if (stat && stat.isFile()) {
      dir = path.dirname(dir); // 允许直接传入文件路径（取所在目录）
      stat = fs.statSync(dir);
    }
    // 设置里保存的路径可能来自另一台机器（如 /mnt/d/...、/home/...）或已被移动：向上回退到最近存在的目录，
    // 避免弹窗直接报错。注意 macOS 的 /home、/net 是 automount：stat 能过但 opendir 会一直阻塞（拖死整个进程），
    // 回退时直接停到文件系统根，不进入这些挂载点。
    const fsRoot = path.parse(process.cwd()).root;
    const automount = new Set(["home", "net"]);
    let fallback = false;
    while (!stat || !stat.isDirectory()) {
      if (dir === fsRoot) break;
      if (path.dirname(dir) === fsRoot && automount.has(path.basename(dir).toLowerCase())) {
        dir = fsRoot;
        fallback = true;
        break;
      }
      const parent = path.dirname(dir);
      if (parent === dir) {
        dir = fsRoot;
        break;
      }
      dir = parent;
      fallback = true;
      try {
        stat = fs.statSync(dir);
      } catch {
        stat = null;
      }
    }
    // 根下的 automount 挂载点直接当作不可浏览（否则 readdir 会阻塞整个服务）
    if (path.dirname(dir) === fsRoot && automount.has(path.basename(dir).toLowerCase())) {
      dir = fsRoot;
      fallback = true;
    }
    let names;
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: "目录无法读取: " + dir + "（" + e.code + "）" });
    }
    const dirs = [];
    const mdFiles = [];
    const chunksJsonls = [];
    for (const ent of names) {
      if (ent.name.startsWith(".") || ent.name.toLowerCase() === "mineru output") continue;
      if (ent.isDirectory()) {
        if (mode === "dir") {
          dirs.push(ent.name);
        } else if (!/-chunks$/.test(ent.name)) {
          dirs.push(ent.name); // 输入模式不展示本工具产物目录……
        } else {
          // ……除非产物目录里有 *-chunks.jsonl（重划分输入），否则选择器永远够不到它
          let hasJsonl = false;
          try {
            hasJsonl = fs.readdirSync(path.join(dir, ent.name)).some((f) => /-chunks\.jsonl$/i.test(f));
          } catch {
            hasJsonl = false;
          }
          if (hasJsonl) dirs.push(ent.name);
        }
      } else if (mode === "file") {
        if (/-chunks\.md$/i.test(ent.name)) continue; // 人读版产物 md，不能作为输入
        if (/\.(md|markdown)$/i.test(ent.name)) mdFiles.push(ent.name);
        else if (/-chunks\.jsonl$/i.test(ent.name)) chunksJsonls.push(ent.name); // 重划分输入
      }
    }
    dirs.sort((a, b) => a.localeCompare(b));
    mdFiles.sort((a, b) => a.localeCompare(b));
    chunksJsonls.sort((a, b) => a.localeCompare(b));
    return sendJson(res, 200, {
      ok: true,
      mode,
      dir,
      requested,
      fallback,
      parent: path.dirname(dir) === dir ? null : path.dirname(dir),
      dirs,
      mdFiles,
      chunksJsonls,
      files: [...mdFiles, ...chunksJsonls],
    });
  }

  // 浏览一篇文献的分块：优先读取已有 -chunks.jsonl；缺失时用当前设置即时重切（纯本地）。
  if (pathname === "/api/browse") {
    const inputPath = String(body.inputPath || "").trim();
    if (!inputPath) return sendJson(res, 400, { error: "缺少 inputPath" });
    if (isChunksMd(inputPath)) return sendJson(res, 400, { error: "输入是分块产物（*-chunks.md），请浏览文献原始 md" });
    // 产品 jsonl 直接作为浏览输入：原样读取展示（绝不把 jsonl 文本当 Markdown 重切）
    if (isChunksJsonl(inputPath)) {
      const rows = loadChunksFile(inputPath);
      if (!rows || !rows.length) return sendJson(res, 400, { error: `无法读取分块文件：${inputPath}` });
      const stem = chunksStem(inputPath);
      const outDir = path.dirname(inputPath);
      let profile = { docType: "factual", docLabel: "", source: "product jsonl" };
      let meta = null;
      try {
        meta = JSON.parse(fs.readFileSync(inputPath.replace(/-chunks\.jsonl$/i, "-chunks-meta.json"), "utf8"));
        profile = meta.docProfile || profile;
      } catch {
        /* 无 meta */
      }
      const { buildLogicTree } = require("./structure");
      const logicTree = buildLogicTree({ profile, chunkRows: rows });
      return sendJson(res, 200, {
        ok: true,
        stem,
        outDir,
        chunksFrom: "file",
        profile,
        logicTree,
        documentTitle: rows[0]?.documentTitle || (meta && meta.documentTitle) || "",
        resources: (meta && meta.resources && meta.resources.items) || [],
        registrySummary: (meta && meta.resources && meta.resources.symbols) || null,
        chapters: (meta && meta.structure && meta.structure.chapters) || [],
        enrichment: (meta && meta.enrichment) || null,
        chunksMdPath: inputPath.replace(/-chunks\.jsonl$/i, "-chunks.md"),
        totalChunks: rows.length,
        chunks: rows.map((c) => ({
          index: c.index,
          summary: c.summary || "",
          charLen: c.charLen ?? String(c.content || "").length,
          content: String(c.content || ""),
          role: c.role || "other",
          skipGen: !!c.skipGen,
          premise: c.premise || null,
          premiseRefs: c.premiseRefs || [],
          documentTitle: c.documentTitle || "",
          chapterPath: c.chapterPath || [],
          sectionPath: c.sectionPath || [],
          headings: c.headings || [],
          symbolRefs: c.symbolRefs || [],
          symbolRefsTruncated: c.symbolRefsTruncated || 0,
          unresolvedRefs: c.unresolvedRefs || [],
          sourceRange: c.sourceRange || null,
          part: c.part || null,
        })),
      });
    }
    let outDir = String(body.outDir || "").trim();
    const inputStem = path.basename(inputPath).replace(/\.md$/i, "");
    // 输出目录约定与任务/扫盘一致：给定的是"输出根目录"时写 <outDir>/<stem>-chunks/；
    // 若用户已经指定 .../<stem>-chunks/，则直接使用（产物 stem 取目录名）。
    let stem;
    if (!outDir) {
      outDir = path.join(path.dirname(inputPath), inputStem + "-chunks");
      stem = inputStem;
    } else {
      const dirStem = /^(.+)-chunks$/.exec(path.basename(outDir));
      if (dirStem) {
        stem = dirStem[1];
      } else {
        stem = inputStem;
        outDir = path.join(outDir, stem + "-chunks");
      }
    }
    const paths = outputPaths(outDir, stem);

    let chunks = loadChunksFile(paths.chunks);
    let chunksFrom = "file";
    let profile = null;
    let chunksInfo = null; // 即时重切时的结构/资源/符号信息
    let meta = null;
    if (!chunks) {
      if (!fs.existsSync(inputPath)) {
        return sendJson(res, 400, { error: `md 文件不存在：${inputPath}，且 ${paths.chunks} 不存在（无法重建分块）` });
      }
      const computed = await computeChunks(inputPath, state.settings);
      chunks = computed.chunks;
      profile = computed.profile;
      chunksInfo = computed;
      chunksFrom = "resplit";
    } else {
      // 已有分块文件：从 meta.json 恢复画像与结构信息（可能为空，用默认）
      try {
        meta = JSON.parse(fs.readFileSync(paths.meta, "utf8"));
        profile = meta.docProfile || { docType: "factual", docLabel: "", source: "meta.json" };
      } catch {
        profile = { docType: "factual", docLabel: "", source: "default" };
      }
    }

    fs.mkdirSync(outDir, { recursive: true });
    const { writeChunkFiles } = require("./review");
    writeChunkFiles(paths, stem, chunks, {
      inputPath,
      minSplitLength: state.settings.taskConfig.textSplitMinLength,
      maxSplitLength: state.settings.taskConfig.textSplitMaxLength,
      profile,
    });
    const { buildLogicTree } = require("./structure");
    const logicTree = buildLogicTree({ profile, chunkRows: chunks });

    return sendJson(res, 200, {
      ok: true,
      stem,
      outDir,
      chunksFrom,
      profile,
      logicTree,
      documentTitle: (chunksInfo && chunksInfo.documentTitle) || (meta && meta.documentTitle) || "",
      resources: (chunksInfo && chunksInfo.resources) || (meta && meta.resources && meta.resources.items) || [],
      registrySummary: (chunksInfo && chunksInfo.registrySummary) || (meta && meta.resources && meta.resources.symbols) || null,
      chapters: (chunksInfo && chunksInfo.chapters) || (meta && meta.structure && meta.structure.chapters) || [],
      enrichment: (chunksInfo && chunksInfo.enrichment) || (meta && meta.enrichment) || null,
      chunksMdPath: paths.chunksMd,
      totalChunks: chunks.length,
      chunks: chunks.map((c) => ({
        index: c.index,
        summary: c.summary || "",
        charLen: c.charLen ?? String(c.content || "").length,
        content: String(c.content || ""),
        role: c.role || "other",
        skipGen: !!c.skipGen,
        premise: c.premise || null,
        premiseRefs: c.premiseRefs || [],
        documentTitle: c.documentTitle || "",
        chapterPath: c.chapterPath || [],
        sectionPath: c.sectionPath || [],
        headings: c.headings || [],
        symbolRefs: c.symbolRefs || [],
        symbolRefsTruncated: c.symbolRefsTruncated || 0,
        unresolvedRefs: c.unresolvedRefs || [],
        sourceRange: c.sourceRange || null,
      })),
    });
  }

  // 知识提取（异步任务）：对已有 <stem>-chunks.jsonl 逐块提取科学知识清单（不重跑切分）。
  // 立即返回 {started:true}，前端经 /api/status 轮询进度——长任务不再挂住 HTTP 连接
  //（此前同步等待整场提取，任何网络抖动都会让界面误报 "Failed to fetch"，而任务实际仍在跑）。
  // 保存目录：显式 outDir 优先；否则按约定（<stem>-chunks/ 所在目录或 jsonl 所在目录）。
  if (pathname === "/api/knowledge-extract") {
    if (busy || current || (knowledgeJob && knowledgeJob.running)) return sendJson(res, 409, { error: "已有处理任务在执行中" });
    const chunksPath = String(body.chunksPath || "").trim();
    if (!chunksPath || !isChunksJsonl(chunksPath)) return sendJson(res, 400, { error: "缺少 <stem>-chunks.jsonl 路径" });
    if (!fs.existsSync(chunksPath)) return sendJson(res, 400, { error: "文件不存在: " + chunksPath });
    const rows = loadChunksFile(chunksPath);
    if (!rows || !rows.length) return sendJson(res, 400, { error: "无法读取分块文件：" + chunksPath });
    const stem = chunksStem(chunksPath);
    const outDir = String(body.outDir || "").trim();
    const saveDir = outDir ? resolveKnowledgeSaveDir(outDir, stem) : resolveKnowledgeSaveDir(path.dirname(chunksPath), stem);
    const controller = new AbortController();
    knowledgeJob = { running: true, stem, saveDir, total: rows.length, done: 0, startedAt: new Date().toISOString(), error: null };
    busy = true;
    current = { stopped: false, abort: controller };
    const { log } = newTaskLogger();
    sendJson(res, 200, { ok: true, started: true, stem, saveDir, total: rows.length });
    // 响应已返回；任务转入后台执行，进度/结果经 /api/status 暴露
    runKnowledgeForDocument({
      chunksPath,
      saveDir,
      settings: state.settings,
      stem,
      log,
      stop: current,
      signal: controller.signal,
      force: body.force === true,
      onProgress: (done, total) => {
        if (knowledgeJob) {
          knowledgeJob.done = done;
          knowledgeJob.total = total;
        }
      },
    })
      .then((kres) => {
        const s = kres.stats;
        if (knowledgeJob) {
          knowledgeJob.running = false;
          knowledgeJob.done = s.success + s.skipped;
          knowledgeJob.total = s.totalChunks;
          knowledgeJob.stats = { success: s.success, failed: s.failed, skipped: s.skipped, knowledgePoints: s.knowledgePoints, relations: s.relations, totalChunks: s.totalChunks, cacheHits: s.cacheHits };
        }
        log(`知识提取任务结束：成功 ${s.success}/${s.totalChunks}，知识点 ${s.knowledgePoints}，关系 ${s.relations}`);
      })
      .catch((e) => {
        if (knowledgeJob) {
          knowledgeJob.running = false;
          knowledgeJob.error = e.message;
        }
        log(`知识提取任务失败：${e.message}`);
      })
      .finally(() => {
        busy = false;
        current = null;
      });
    return;
  }

  // 提示词预览（零 LLM）：mode=sample 用代表性示例块展示当前设置下的最终提示词；
  // mode=document 对真实 <stem>-chunks.jsonl 逐块构造将发送的精确提示词。
  // 预览与执行共用同一 buildKnowledgePrompt / effectiveKnowledgePrompt，杜绝双实现漂移。
  if (pathname === "/api/knowledge-preview") {
    const t = state.settings.taskConfig.knowledgeExtraction || {};
    const prompt = effectiveKnowledgePrompt(state.settings);
    const base = {
      ok: true,
      promptVersion: KNOWLEDGE_PROMPT_VERSION,
      promptHash: promptHash(prompt),
      overridden: !!String(t.prompt || "").trim(),
      knowledgePointLength: Math.max(100, Number(t.knowledgePointLength) || 2000),
      model: (() => {
        const m = (state.settings.models || {})[t.modelKey || "primary"] || {};
        return { key: t.modelKey || "primary", modelId: m.modelId || m.modelName || "", endpointConfigured: !!String(m.endpoint || "").trim() };
      })(),
      prompts: [],
    };
    const quotaOf = (text) => knowledgeQuotaFor(String(text || "").trim().length, state.settings);
    const emit = (chunkIndex, text) => {
      const quota = quotaOf(text);
      base.prompts.push({ chunkIndex, quota, charLen: String(text || "").trim().length, prompt: buildKnowledgePrompt({ text: String(text || "").trim(), quota, prompt }) });
    };
    if (body.mode === "document") {
      const chunksPath = String(body.chunksPath || "").trim();
      if (!chunksPath || !fs.existsSync(chunksPath)) return sendJson(res, 400, { error: "分块文件不存在: " + chunksPath });
      const rows = loadChunksFile(chunksPath);
      if (!rows || !rows.length) return sendJson(res, 400, { error: "无法读取分块文件：" + chunksPath });
      const limit = Math.max(1, Math.min(50, Number(body.limit) || 3));
      const picked = rows.filter((r) => String(r.content || "").trim() && !r.skipGen).slice(0, limit);
      for (const r of picked) emit(r.index, r.content);
      base.totalChunks = rows.length;
    } else {
      emit(
        1,
        "## 3.2 Air-sea CO2 exchange\n\nThe flux of CO2 across the air-sea interface is proportional to the product of the gas transfer velocity and the partial pressure difference. Field studies report transfer velocities of 10-20 cm/h at wind speeds above 10 m/s, though fitted parameter values vary between experiments. This relationship is known as the piston velocity formulation."
      );
    }
    return sendJson(res, 200, base);
  }

  // 读取最终知识清单（浏览区展示）：给 chunksPath（推 stem）或 stem+outDir（推保存目录）
  if (pathname === "/api/knowledge-load") {
    const chunksPath = String(body.chunksPath || "").trim();
    const outDir = String(body.outDir || "").trim();
    let stem = String(body.stem || "").trim();
    let saveDir = outDir;
    if (!stem && chunksPath) stem = chunksStem(chunksPath);
    if ((!saveDir || !stem) && chunksPath) {
      const dir = fs.existsSync(chunksPath) ? path.dirname(chunksPath) : chunksPath;
      saveDir = resolveKnowledgeSaveDir(dir, stem);
    }
    if (!stem || !saveDir) return sendJson(res, 400, { error: "缺少 chunksPath 或 stem/outDir" });
    saveDir = resolveKnowledgeSaveDir(saveDir, stem); // <stem>-chunks/ → 其所在目录（保存目录根放最终 jsonl）
    const paths = knowledgePaths(saveDir, stem);
    const rows = loadKnowledgeFile(paths.final);
    return sendJson(res, 200, { ok: true, stem, saveDir, final: paths.final, exists: !!rows, rows: rows || [] });
  }

  if (pathname === "/api/open-dir") {
    const dir = String(body.dir || "").trim();
    if (!dir) return sendJson(res, 400, { error: "目录不能为空" });
    const opener =
      process.platform === "win32"
        ? { cmd: "cmd", args: ["/c", "start", "", dir] }
        : process.platform === "darwin"
          ? { cmd: "open", args: [dir] }
          : { cmd: "xdg-open", args: [dir] };
    try {
      execFile(opener.cmd, opener.args, { cwd: ROOT }, () => {});
    } catch {
      /* 打不开就只返回路径 */
    }
    return sendJson(res, 200, { ok: true, path: dir });
  }

  return sendJson(res, 404, { error: "接口不存在" });
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  try {
    if (req.method === "GET" && ["/api/info", "/api/settings", "/api/status", "/api/about", "/api/model-sources"].includes(url.pathname)) {
      return await handleApi(req, res, url.pathname, {});
    }
    if (req.method === "POST" && url.pathname.startsWith("/api/")) {
      const body = await readBody(req);
      return await handleApi(req, res, url.pathname, body);
    }
    if (req.method === "GET") return serveStatic(req, res, url.pathname);
    sendJson(res, 405, { error: "Method Not Allowed" });
  } catch (e) {
    sendJson(res, 500, { error: e.message || "服务器内部错误" });
  }
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`✗ 端口 ${PORT} 已被占用，可通过 PORT=xxxx npm start 更换端口。`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, () => {
  const url = `http://localhost:${PORT}`;
  console.log("");
  console.log("  md-chunks-factual —— 教材/陈述性文献切分器（章节优先切分 + 文献级符号资源 + 类型化引用回溯）");
  console.log("");
  console.log(`  ➜  本地访问:  ${url}`);
  console.log(`  ➜  策略:      章节优先切分（min ${state.settings.taskConfig.textSplitMinLength} / max ${state.settings.taskConfig.textSplitMaxLength} 字符；标题/符号表等文献级资源单独抽取）`);
  console.log("");
  console.log("  切分主体确定性、零 LLM；仅「语义增强」开启时才对多义符号调用模型（默认关闭）。文件夹扫盘为次级扫描：成对 -chunks.md + -chunks.jsonl → 重划分任务。");
  console.log("  下游 chunks-q-factual（默认端口 3218）扫描成对产物生成问题。按 Ctrl+C 停止服务");
  console.log("");
});
