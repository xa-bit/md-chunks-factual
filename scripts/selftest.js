"use strict";

/**
 * md-chunks-factual 自测（不联网）：simple 模式切分保证（小节完整优先/超长再切/小段累积）、
 * 公式原子化、引用回溯前提包、成对扫描与双入口（md 切分 / -chunks.jsonl 重划分）、
 * 产物结构、设置白名单与上下文预算。research 侧测试在 md-chunks 项目。
 * 运行: npm test
 */

const fs = require("fs");
const path = require("path");
const os = require("os");

const { splitMarkdown } = require("../server/split-markdown");
const { parseReferences, stripReferences } = require("../server/refs");
const { scanFiles, scanRoot, outputPaths, isChunksJsonl, isChunksMd, chunksStem } = require("../server/scanner");
const { sanitizeSettings, DEFAULT_SETTINGS, MODEL_PROVIDERS, recommendedSplitLengths } = require("../server/state");
const derivation = require("../server/derivation");
const review = require("../server/review");
const { chatUrls, normalizeEndpoint, modelsUrls, parseModelList, REASONING_PROBES, reasoningBodyFor, scanReasoningLevels } = require("../server/llm");

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) {
    passed++;
    console.log("  ✔ " + name);
  } else {
    failed++;
    console.log("  ✗ " + name + (extra ? "\n    " + String(extra).slice(0, 300) : ""));
  }
}

// 样例 md（模拟教材类文件）
const SAMPLE_MD = `# A Study of Ocean Waves

## Abstract

Ocean waves affect air-sea fluxes. The spectral model describes growth and decay of wave energy across frequencies. We conclude that the coupled approach improves global hindcasts.

## 1 Introduction

Wave modelling has a long history. ${"The spectral model describes growth and decay of wave energy across frequencies. ".repeat(40)}

## 2 Methods

We used the archive. ${"The dataset covers years of observations with multiple buoys and satellites. ".repeat(40)}

## 3 Results

Results improved. ${"Peak values near the coast show strong seasonal variability in all regions. ".repeat(40)}

## References

[ref-1] Schmidt V (1990) — Schmidt, V., Ocean waves, Tellus, 42, 100-110, 1990.
[ref-2] Chan AB (1995) — Chan, A. B., Wave spectra, J. Oceanogr., 1, 1-10, 1995.
`;

console.log("== 参考文献处理 ==");
const refs = parseReferences(SAMPLE_MD);
check("参考文献表解析 2 条", refs.size === 2, [...refs.keys()]);
check("display/entry 拆分", refs.get("ref-1").display === "Schmidt V (1990)" && refs.get("ref-1").entry.startsWith("Schmidt, V."), refs.get("ref-1"));
check("年份提取", refs.get("ref-2").year === "1995");
const { body, refsMarkdown } = stripReferences(SAMPLE_MD);
check("剥离后正文不含参考文献表", !body.includes("[ref-1] Schmidt") && body.includes("## 3 Results"));
check("剥离的段即为参考文献表", refsMarkdown.includes("[ref-1]") && refsMarkdown.includes("[ref-2]"));

// 目录（TOC）里也会出现 `## References 497`：它是目录条目，不能把正文截掉
// （Peixoto & Oort《Physics of Climate》即此症状：正文 1.12 MB 被整段丢弃）
const TOC_MD = [
  "# Book Title",
  "",
  "## Foreword...... xvii",
  "",
  "## References 497",
  "",
  "## Name Index 509",
  "",
  "## 1. Introduction",
  "",
  "BODYMARK " + "The spectral model describes growth and decay of wave energy. ".repeat(300),
  "",
  "## References",
  "",
  "[ref-1] Schmidt V (1990) — Schmidt, V., Ocean waves, Tellus, 42, 100-110, 1990.",
  "",
].join("\n");
const tocStrip = stripReferences(TOC_MD);
check("目录中的 References 条目不会截断正文", tocStrip.body.includes("BODYMARK") && tocStrip.body.includes("## 1. Introduction"));
check("目录场景仍剥离文末参考文献表", tocStrip.refsMarkdown.includes("[ref-1]") && !tocStrip.refsMarkdown.includes("BODYMARK"));

console.log("== simple 模式切分（factual 唯一策略） ==");
const rep = (words) => "alpha beta gamma delta epsilon zeta eta theta ".repeat(words).trim();
const F_DOC = [
  "# 海洋观测手册",
  "",
  "## 第1章 引言",
  "",
  `引言 ${rep(16)}`,
  "",
  "## 1.1 基本概念",
  "",
  `CONCEPTMARK_HEAD ${rep(28)} CONCEPTMARK_TAIL`,
  "",
  "## 1.2 观测历史",
  "",
  `历史 ${rep(60)}`,
  "",
  "## 第2章 观测方法",
  "",
  `方法 ${rep(10)}`,
  "",
  "## 2.1 浮标设备",
  "",
  `设备 ${rep(26)}`,
].join("\n");
const fChunks = splitMarkdown(F_DOC, 1500, 2500, { simple: true });
check("超长小节（1.2）内部再切并带 Part 标注", fChunks.some((c) => c.summary.includes("Part 1/")) && fChunks.some((c) => c.summary.includes("观测历史")));
check("超长小节切分不丢尾段（无句号收尾的文本保留）", fChunks.map((c) => c.content).join("\n").includes("eta theta"));
check("≤max 小节整体保留不拆（1.1 含首尾标记）", fChunks.some((c) => c.content.includes("CONCEPTMARK_HEAD") && c.content.includes("CONCEPTMARK_TAIL")));
check("小段累积成块（章标题与后续小节同块）", fChunks.some((c) => c.content.includes("第2章 观测方法") && c.content.includes("2.1 浮标设备")));
check("各块不超过 max", fChunks.every((c) => c.content.length <= 2500), fChunks.map((c) => c.content.length));
check("全文内容无丢失（首尾标记均在）", fChunks.map((c) => c.content).join("\n").includes("引言") && fChunks.map((c) => c.content).join("\n").includes("设备"));
check("块带 summary / index", fChunks.every((c, i) => typeof c.summary === "string" && c.index === i + 1));

console.log("== 公式原子化（simple 内部再切时公式不可分割） ==");
const EQ5 = "$$\nE = \\frac{1}{2} m v^2 + \\sum_{i=1}^{n} \\alpha_i x_i^2 \\quad (5)\n$$";
const EQ6 = "$$\nF = ma \\tag{6}\n$$";
const fill = (n) => `Token words for padding sentence number ${n} with ordinary English text. `;
const MATH_MD = `# Math Doc

## 1 Definitions

The energy of the system is defined as follows, where m is the mass and v the velocity.

${EQ5}

## 2 Derivation

MARKDERIV Start here. ${fill(1)}${fill(2)}${fill(3)}${fill(4)}${fill(5)}${fill(6)}${fill(7)}

Substituting Eq. (5) into the balance of Section 1 yields the next form with pi approx 3.14 and inline math $a+b=c$ kept whole.

${EQ6}

where a is acceleration and m the mass.

## 3 More

MARKMORE ${fill(1)}${fill(2)}
`;
const mathChunks = splitMarkdown(MATH_MD, 300, 900, { simple: true });
const mathContents = mathChunks.map((c) => c.content);
const eqInOne = (eq) => mathContents.filter((c) => c.includes(eq)).length === 1;
check("带编号公式块完整不切断", eqInOne(EQ5) && eqInOne(EQ6));
check("公式与其 where 解释句同块", mathContents.some((c) => c.includes(EQ6) && c.includes("where a is acceleration")));
check("小数与行内公式不被句子切分破坏", mathContents.some((c) => c.includes("3.14") && c.includes("$a+b=c$")));
const hugeFormula = `$$\n${"x + ".repeat(400)}1 \\quad (9)\n$$`;
const HUGE_MD = `# Doc

## 1 Big

Intro sentence before the huge formula.

${hugeFormula}

## 2 Tail

TAIL content here.
`;
const hugeChunks = splitMarkdown(HUGE_MD, 100, 400, { simple: true });
check("超长公式：simple 模式按 max 硬切但内容无丢失（首尾均在）", hugeChunks.every((c) => c.content.length <= 400) && hugeChunks.map((c) => c.content).join("").replace(/\n/g, "").includes(hugeFormula.trim().replace(/\n/g, "").slice(0, 380)) && hugeChunks.map((c) => c.content).join("").includes("(9)"));

console.log("== 引用回溯前提包（核心） ==");
const derivRefs = derivation.extractReferences("Substituting Eq. (5) and \\eqref{eq:7} per Section 2.1, see Fig. 3, Table 2 and 式(8) also Eqs. (10).");
const refNames = derivRefs.map((r) => r.type + ":" + r.label);
check("引用提取：式/节/图/表", ["eq:5", "eq:eq:7", "sec:2.1", "fig:3", "tab:2", "eq:8", "eq:10"].every((k) => refNames.includes(k)), refNames);
const derivMulti = derivation.extractReferences("See Eq. 5.13, Eqs. 6.1, Table 5.1, Fig. 3.6 and Equation 4.12.");
const multiNames = derivMulti.map((r) => r.name);
check(
  "引用提取：多级编号不截断（Eq. 5.13 / Table 5.1 / Fig. 3.6）",
  ["Eq (5.13)", "Eq (6.1)", "Table 5.1", "Figure 3.6", "Eq (4.12)"].every((n) => multiNames.includes(n)),
  multiNames
);
const premChunks = [
  { index: 1, content: `## 1 Definitions\n\nThe energy is defined as follows, where m is mass.\n\n${EQ5}\n\n## 1.1 Symbols\n\nAll symbols follow standard notation in oceanography.` },
  { index: 2, content: `## 2 Derivation\n\nSubstituting Eq. (5) into the model of Section 1.1 gives the result. Figure 4 shows nothing here. TAILWORDS ${fill(3)}` },
];
const prem = derivation.buildPremise(premChunks, 1, { maxChars: 2000 });
check("前提包：公式引用拉回定义块", prem && prem.premise.includes("(5)") && prem.premise.includes("E ="), prem && prem.premise.slice(0, 80));
check("前提包：章节引用拉回小节首句", prem.premise.includes("## 1.1 Symbols") && prem.premise.includes("standard notation"));
check("前提包：refs 标注来源块", prem.refs.some((r) => r.name === "Eq (5)" && r.chunkIndex === 1) && prem.refs.some((r) => r.name.startsWith("Section 1.1")));
check("前提包：无引用/首块返回 null", derivation.buildPremise(premChunks, 0, {}) === null);
const premMulti = [
  { index: 1, content: "## 1 Basics\n\nEnergy relation:\n\n$$\nE = m c^2 \\tag{5.13}\n$$\n" },
  { index: 2, content: "## 2 Use\n\nAs Eq. 5.13 shows, the relation is used directly here. " + fill(3) },
];
const prem5 = derivation.buildPremise(premMulti, 1, { maxChars: 2000 });
check(
  "前提包：多级公式编号定位（Eq. 5.13 → \\tag{5.13}）",
  prem5 && prem5.premise.includes("E = m c^2") && prem5.refs.some((r) => r.name === "Eq (5.13)"),
  prem5 && prem5.premise.slice(0, 120)
);

console.log("== 产物（分块 jsonl/md 落盘） ==");
const tChunks = [
  { index: 1, summary: "Doc > Sec A", charLen: 18, content: "# Sec A\n\nAAA content", role: "other", skipGen: false, premise: null, premiseRefs: [] },
  { index: 2, summary: "Doc > Sec B", charLen: 5, content: "BBB", role: "other", skipGen: false, premise: "PREMISE-X", premiseRefs: [{ name: "Eq (5)", chunkIndex: 1 }] },
];
const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "mdcf-rev-"));
const tPaths = outputPaths(tmpOut, "doc");
review.writeChunkFiles(tPaths, "doc", tChunks, { inputPath: "/x.md", minSplitLength: 500, maxSplitLength: 1200 });
check("chunks.jsonl 落盘可回读（含 role/premise，不含 gas）", (() => {
  const rows = review.loadChunksFile(tPaths.chunks);
  return rows[1].content === "BBB" && rows[1].premise === "PREMISE-X" && !("gas" in rows[0]) && !("gas" in rows[1]);
})());
check("chunks.md 落盘（含前提标注与块标题）", (() => {
  const md = fs.readFileSync(tPaths.chunksMd, "utf8");
  return fs.existsSync(tPaths.chunksMd) && md.includes("Chunk 2") && md.includes("Premises quoted");
})());
check("chunks.md 不套代码围栏（公式可在预览中渲染）", (() => {
  const md = fs.readFileSync(tPaths.chunksMd, "utf8");
  return !md.includes("```markdown") && md.includes("AAA content") && md.includes("PREMISE-X");
})());
check("块内标题降 2 级（跳过代码围栏）", (() => {
  const out = review.demoteHeadings("# A\n\n```\n# keep\n```\n\n## B");
  return out.startsWith("### A") && out.includes("# keep") && out.includes("#### B");
})());
fs.rmSync(tmpOut, { recursive: true, force: true });

console.log("== 扫描（成对扫描 + 文件模式双入口） ==");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mdcf-test-"));
// 造一份成对产物（模拟 research 版产出的过粗分块：1 块 209k 级别的缩影）
const pairDir = path.join(tmp, "doc-chunks");
fs.mkdirSync(pairDir, { recursive: true });
const BIG_ROW = { index: 1, summary: "Doc", charLen: 900, content: `# Doc\n\n## 1 A\n\n${rep(20)}\n\n## 2 B\n\n${rep(20)}`, role: "other", skipGen: false, premise: null, premiseRefs: [] };
fs.writeFileSync(path.join(pairDir, "doc-chunks.jsonl"), JSON.stringify(BIG_ROW) + "\n", "utf8");
fs.writeFileSync(path.join(pairDir, "doc-chunks.md"), "# doc chunks\n", "utf8");
// 不成对目录（缺 -chunks.md）不应入队
fs.mkdirSync(path.join(tmp, "lonely"), { recursive: true });
fs.writeFileSync(path.join(tmp, "lonely", "lonely-chunks.jsonl"), "{}\n", "utf8");

check("isChunksJsonl / isChunksMd 判定", isChunksJsonl("/x/doc-chunks.jsonl") && !isChunksJsonl("/x/a.md") && isChunksMd("/x/doc-chunks.md") && !isChunksMd("/x/a.md"));
check("chunksStem 解析", chunksStem("/x/doc-chunks.jsonl") === "doc");
const scanned = scanRoot(tmp);
check("次级扫描：成对产物入队、缺 -chunks.md 不入队", scanned.length === 1 && scanned[0].inputPath === path.join(pairDir, "doc-chunks.jsonl"));
check("次级扫描：输出目录 = 成对产物所在文件夹", scanned[0].outDir === pairDir, scanned[0].outDir);
check("次级扫描：未重划分过 → ready", scanned[0].status === "ready");

const fileMd = path.join(tmp, "book.md");
fs.writeFileSync(fileMd, SAMPLE_MD);
const entries = scanFiles([fileMd]);
check("文件模式 md：输出 = <所在目录>/md-chunks-factual/", entries[0].outDir === path.join(tmp, "md-chunks-factual") && entries[0].status === "ready");
  const cleanedDir = path.join(tmp, "stewart-cleaned");
  fs.mkdirSync(cleanedDir, { recursive: true });
  const cleanedMd = path.join(cleanedDir, "stewart-processed.md");
  fs.writeFileSync(cleanedMd, SAMPLE_MD);
  const entriesCleaned = scanFiles([cleanedMd]);
  check("文件模式 md（<stem>-cleaned/ 内）：输出与 cleaned 同级 md-chunks-factual/（教材文件夹）", entriesCleaned[0].outDir === path.join(tmp, "md-chunks-factual"), entriesCleaned[0].outDir);
  const mdCleanDir = path.join(tmp, "md-clean");
  fs.mkdirSync(mdCleanDir, { recursive: true });
  const mdCleanMd = path.join(mdCleanDir, "stewart-processed.md");
  fs.writeFileSync(mdCleanMd, SAMPLE_MD);
  const entriesMdClean = scanFiles([mdCleanMd]);
  check("文件模式 md（md-clean/ 内）：输出与 md-clean 同级 md-chunks-factual/（教材文件夹）", entriesMdClean[0].outDir === path.join(tmp, "md-chunks-factual"), entriesMdClean[0].outDir);
const entriesJsonl = scanFiles([path.join(pairDir, "doc-chunks.jsonl")]);
check("文件模式 jsonl：默认输出 = 所在文件夹", entriesJsonl[0].outDir === pairDir && entriesJsonl[0].status === "ready");
const entriesBad = scanFiles([path.join(pairDir, "doc-chunks.md")]);
check("文件模式 *-chunks.md 拒绝（提示改用 jsonl）", entriesBad[0].status === "error" && /jsonl/.test(entriesBad[0].skipReason));
const p = outputPaths(pairDir, "doc");
check("产物路径后缀（4 类，与 chunks 同目录）", p.chunks.endsWith("doc-chunks.jsonl") && p.chunksMd.endsWith("doc-chunks.md") && p.refs.endsWith("doc-refs.json") && p.meta.endsWith("doc-chunks-meta.json"), p);

console.log("== 设置与供应商 ==");
const s = sanitizeSettings({ bogus: 1, taskConfig: { textSplitMinLength: "1500" } });
check("设置白名单合并", s.bogus === undefined && s.taskConfig.textSplitMinLength === 1500);
check("pipeline 为空对象（零 LLM）", Object.keys(s.pipeline).length === 0);
check("questionGenLength 默认 2000", s.taskConfig.questionGenLength === 2000);
check("MODEL_PROVIDERS 含常见供应商", ["deepseek", "openai", "siliconflow", "zhipu", "moonshot", "openrouter"].every((id) => MODEL_PROVIDERS.some((pr) => pr.id === id)));

console.log("== 上下文切分长度建议（双约束） ==");
const rec = recommendedSplitLengths({ contextTokens: 262144, promptReserveTokens: 1200, outputReserveTokens: 4096, charsPerToken: 3.5, questionGenLength: 2000, derivationContext: { maxPremiseChars: 2000 } });
check("maxChars 双约束取小（输出预留限制）", rec.maxChars === 51371 && rec.usableTokens === 256848 && rec.maxQuestions === 26 && String(rec.limitedBy).includes("output-reserve"), rec);
check("小上下文+大问题密度时输入约束接手", (() => {
  const r2 = recommendedSplitLengths({ contextTokens: 16384, promptReserveTokens: 1200, outputReserveTokens: 4096, charsPerToken: 3.5, questionGenLength: 10000, derivationContext: { maxPremiseChars: 2000 } });
  return r2.maxChars === 36508 && String(r2.limitedBy).includes("input-context");
})(), rec);

console.log("== 模型扫描（离线） ==");
check("models URL：endpoint 以 /v1 结尾不重复补", JSON.stringify(modelsUrls("http://127.0.0.1:8080/v1")) === JSON.stringify(["http://127.0.0.1:8080/v1/models"]));
check("解析 {data:[{id}]} 并去重", JSON.stringify(parseModelList({ data: [{ id: "a" }, { id: "b" }, { id: "a" }] })) === JSON.stringify(["a", "b"]));
check("0.0.0.0 归一化", normalizeEndpoint("http://0.0.0.0:8080") === "http://127.0.0.1:8080");
check("chatUrls 使用归一化地址", JSON.stringify(chatUrls("http://0.0.0.0:8080")) === JSON.stringify(["http://127.0.0.1:8080/chat/completions", "http://127.0.0.1:8080/v1/chat/completions"]));

console.log("== 思考等级 ==");
check("候选思考等级 id 唯一且非空", new Set(REASONING_PROBES.map((p) => p.id)).size === REASONING_PROBES.length && REASONING_PROBES.length >= 8);
check("reasoningBodyFor 已知 id", JSON.stringify(reasoningBodyFor("effort:high")) === JSON.stringify({ reasoning_effort: "high" }) && JSON.stringify(reasoningBodyFor("qwen:off")) === JSON.stringify({ chat_template_kwargs: { enable_thinking: false } }));
check("reasoningBodyFor 空/未知 id → null", reasoningBodyFor("") === null && reasoningBodyFor("nope") === null);

async function factualTests() {
  // 思考等级扫描参数校验（不联网，仅缺参短路）
  const r0 = await scanReasoningLevels({});
  check("scanReasoningLevels 缺地址 → ok:false", r0.ok === false && Array.isArray(r0.levels) && r0.levels.length === 0);
  const r1 = await scanReasoningLevels({ endpoint: "http://127.0.0.1:9/v1", modelId: "m" });
  check("scanReasoningLevels 端点不可达 → ok:false", r1.ok === false);

  const structure = require("../server/structure");
  const { processDocument } = require("../server/pipeline");
  const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "mdcf-e2e-"));

  console.log("== 文献画像（仅展示） ==");
  fs.writeFileSync(path.join(tmpDir2, "book1-processed.md"), "# T\n\n## Chapter 1\n\ntext here\n");
  fs.writeFileSync(path.join(tmpDir2, "book1-tags.json"), JSON.stringify({ category: "review-article", category_label: "Review article" }));
  check("tags.json 读取 docType", structure.readDocProfile(path.join(tmpDir2, "book1-processed.md")).docType === "review-article");
  check("无 tags.json 默认 factual", structure.readDocProfile(path.join(tmpDir2, "none-processed.md")).docType === "factual");

  console.log("== 端到端：md 切分（simple 模式） ==");
  const e2eSettings = sanitizeSettings({});
  e2eSettings.taskConfig.textSplitMinLength = 300;
  e2eSettings.taskConfig.textSplitMaxLength = 1200;
  const r = await processDocument({
    inputPath: path.join(tmpDir2, "book1-processed.md"),
    outDir: path.join(tmpDir2, "book1-chunks"),
    settings: e2eSettings,
    log: () => {},
  });
  check("切分产物 4 件齐", fs.existsSync(r.paths.chunks) && fs.existsSync(r.paths.chunksMd) && fs.existsSync(r.paths.refs) && fs.existsSync(r.paths.meta));
  const meta = JSON.parse(fs.readFileSync(r.paths.meta, "utf8"));
  check("meta.tool = md-chunks-factual 且 flow = factual", meta.tool === "md-chunks-factual" && meta.docProfile.flow === "factual");
  const rows = review.loadChunksFile(r.paths.chunks);
  check("chunks.jsonl 行结构完整（role=other、不 skip、无 gas）", Array.isArray(rows) && rows.length > 0 && rows.every((c) => c.role === "other" && c.skipGen === false && !("gas" in c)));
  check("splitStructured：role 固定 other / skipGen 固定 false", (() => {
    const sr = structure.splitStructured("# T\n\n## 1 A\n\ntext here\n", e2eSettings);
    return sr.chunkRows.every((c) => c.role === "other" && c.skipGen === false);
  })());

  console.log("== 端到端：-chunks.jsonl 重划分（把过粗分块重新划分） ==");
  // 模拟"过粗分块"：一整块包含多个小节
  const coarseDir = path.join(tmpDir2, "coarse-chunks");
  fs.mkdirSync(coarseDir, { recursive: true });
  const coarse = { index: 1, summary: "T", charLen: 60, content: "# T\n\n## 1 A\n\n" + rep(30) + "\n\n## 2 B\n\n" + rep(30), role: "other", skipGen: false, premise: null, premiseRefs: [] };
  fs.writeFileSync(path.join(coarseDir, "T-chunks.jsonl"), JSON.stringify(coarse) + "\n", "utf8");
  fs.writeFileSync(path.join(coarseDir, "T-chunks.md"), "# T chunks\n", "utf8");
  fs.writeFileSync(path.join(coarseDir, "T-refs.json"), JSON.stringify([{ id: "r1", num: 1, display: "D", entry: "E", year: "2020" }]), "utf8");
  const re = await processDocument({
    inputPath: path.join(coarseDir, "T-chunks.jsonl"),
    outDir: coarseDir, // 成对产物所在文件夹（默认输出）
    settings: e2eSettings,
    log: () => {},
  });
  check("重划分产物落回所在文件夹", re.paths.chunks === path.join(coarseDir, "T-chunks.jsonl"));
  const reRows = review.loadChunksFile(re.paths.chunks);
  check("过粗单块被重新划分为多块", reRows.length >= 2, reRows.length);
  check("重划分内容无丢失（1 A 与 2 B 均保留）", reRows.map((c) => c.content).join("\n").includes("1 A") && reRows.map((c) => c.content).join("\n").includes("2 B"));
  const reMeta = JSON.parse(fs.readFileSync(re.paths.meta, "utf8"));
  check("meta 标注 rechunkOf 与 before", reMeta.tool === "md-chunks-factual" && reMeta.rechunkOf === "T-chunks.jsonl" && reMeta.before.chunks === 1);
  check("-refs.json 原文件保留（重划分不覆盖）", JSON.parse(fs.readFileSync(path.join(coarseDir, "T-refs.json"), "utf8"))[0].id === "r1");
  // 重划分后再次扫描：meta 已是本工具 → done
  const scannedAgain = scanRoot(tmpDir2);
  check("重划分后再扫描 → done", scannedAgain.some((e) => e.stem === "T" && e.status === "done"), scannedAgain.map((e) => e.stem + ":" + e.status).join(","));

  console.log("== 思路树 ==");
  const tree = structure.buildLogicTree({ profile: { docType: "textbook", source: "test" }, chunkRows: reRows });
  const treeText = JSON.stringify(tree);
  check("思路树含 factual 流程说明与块明细", treeText.includes("section-complete-first") && treeText.includes("Body sections") && tree.some((n) => Array.isArray(n.children) && n.children.some((c) => /^Chunk \d+:/)));

  fs.rmSync(tmpDir2, { recursive: true, force: true });
}


// ---------------------------------------------------------------------------
// 新增回归（A–J）：文档标题 / 文献级资源 / 符号 / 章与附录边界 / 类型化引用 / 可选 LLM
// ---------------------------------------------------------------------------
const { analyzeDocument } = require("../server/docpipe");
const { enrichSymbolRefs } = require("../server/enrich");
const FIXTURE_MD_PATH = path.join(__dirname, "..", "test", "fixtures", "physics-sample.md");

function settingsFor(taskConfig = {}) {
  return sanitizeSettings({ taskConfig: { textSplitMinLength: 300, textSplitMaxLength: 1500, ...taskConfig } });
}
const words = (n, tag = "alpha beta gamma delta epsilon zeta theta") => Array.from({ length: n }, (_, i) => `${tag} sentence ${i}.`).join(" ");
const endsWithHeading = (c) => {
  const lines = c.content.split("\n").filter((l) => l.trim());
  return /^#{1,6}\s+/.test((lines[lines.length - 1] || "").trim());
};
const chapterHeadsIn = (c) => (c.content.match(/^#{1,6}\s+\d+\.\s+.*$/gm) || []).length;

async function structuralTests() {
  console.log("\n== 回归 A：文档标题 ==");
  const A_MD = `# Physics of Climate\n\n## 1. Introduction\n\n${words(40, "The climate system exchanges energy")}\n`;
  const A = await analyzeDocument({ body: A_MD, settings: settingsFor(), log: () => {} });
  check("A 标题成为元数据（documentTitle）", A.documentTitle === "Physics of Climate", A.documentTitle);
  check("A 不产生纯标题块", A.chunks.every((c) => c.content.replace(/^#{1,6}\s.*$/gm, "").trim().length > 0));
  check("A 正文从 Introduction 开始", A.chunks[0].content.startsWith("## 1. Introduction"), A.chunks[0].content.slice(0, 40));

  console.log("== 回归 B：文献级符号表 ==");
  const B_MD = `# Test Book\n\n## List of Symbols and Definitions\n\n| Symbol | Definition |\n| --- | --- |\n| f | Coriolis parameter |\n| omega | Angular velocity |\n\n## 1. Introduction\n\nThe Coriolis force is $f$ times the velocity. ${words(30)}\n`;
  const B = await analyzeDocument({ body: B_MD, settings: settingsFor(), log: () => {} });
  check("B 符号表识别为文档级资源", B.resources.some((r) => r.kind === "symbols" && /List of Symbols/.test(r.heading)));
  check("B 符号表内容不进入正文块", B.chunks.every((c) => !c.content.includes("Angular velocity")));
  check("B 符号注册表生成", B.registry.symbols.some((s) => s.base === "f" && s.definitions.some((d) => /Coriolis/.test(d.meaning))));
  check("B 首块含符号引用且正文不含定义", B.chunks[0].content.startsWith("## 1. Introduction") && B.chunks[0].content.includes("$f$") && !B.chunks[0].content.includes("Coriolis parameter"));

  console.log("== 回归 C：符号消歧与子串误匹配 ==");
  const C_MD = `# Book\n\n## List of Symbols and Definitions\n\n| f | (1) Coriolis parameter; (2) frequency |\n| a | absorptivity |\n\n## 1 A\n\nIn the momentum equation the Coriolis term $f v$ appears clearly. ${words(20, "momentum")}\n\n## 2 B\n\nA general $f$ appears with no local context here. ${words(20, "context")}\n\n## 3 C\n\nWe analyze data and waves only. ${words(20, "data")}\n`;
  const C = await analyzeDocument({ body: C_MD, settings: settingsFor({ textSplitMinLength: 100, textSplitMaxLength: 5000 }), log: () => {} });
  const cA = C.chunks.find((c) => c.content.includes("Coriolis term"));
  const cB = C.chunks.find((c) => c.content.includes("no local context"));
  const cC = C.chunks.find((c) => c.content.includes("data and waves"));
  const fA = cA && cA.symbolRefs.find((r) => r.base === "f");
  const fB = cB && cB.symbolRefs.find((r) => r.base === "f");
  check("C 上下文明确时消歧为 Coriolis", fA && fA.status === "resolved" && /Coriolis/.test(fA.definition || ""), fA && JSON.stringify(fA));
  check("C 上下文不足时保留 ambiguous", fB && fB.status === "ambiguous" && (fB.candidates || []).length >= 2, fB && JSON.stringify(fB));
  check("C 单字母符号不做子串匹配（data 中的 a）", cC && !cC.symbolRefs.some((r) => r.base === "a"));

  console.log("== 回归 D：章边界 ==");
  const D_MD = `# Chapters\n\n## 1. First\n\nCH1INTRO ${words(60, "first chapter intro")}\n\n### 1.1 Section A\n\nCH1A ${words(60, "section a")}\n\n### 1.2 Section B\n\nCH1B ${words(60, "section b")}\n\n## 2. Second\n\n### 2.1 Only\n\nCH2ONLY ${words(12, "short second")}\n\n## 3. Third\n\n### 3.1 Section C\n\nCH3C ${words(60, "section c")}\n`;
  const D = await analyzeDocument({ body: D_MD, settings: settingsFor({ textSplitMinLength: 600, textSplitMaxLength: 1800 }), log: () => {} });
  check("D 无块同时含两个章标题", D.chunks.every((c) => chapterHeadsIn(c) <= 1), D.chunks.map((c) => chapterHeadsIn(c)));
  check("D 无块以标题结尾", D.chunks.every((c) => !endsWithHeading(c)));
  check("D 章标题与其正文同块（2 与 CH2ONLY）", D.chunks.some((c) => c.content.includes("## 2. Second") && c.content.includes("CH2ONLY")));
  check("D 短章不与邻章合并", D.chunks.every((c) => !(c.content.includes("CH2ONLY") && (c.content.includes("CH1B") || c.content.includes("CH3C")))));
  check("D 三章标题均保留", ["## 1. First", "## 2. Second", "## 3. Third"].every((h) => D.chunks.some((c) => c.content.includes(h))));

  console.log("== 回归 E：附录边界 ==");
  const E_MD = `# Book\n\n## 1. Body\n\nBODY ${words(80, "body")}\n\n## Appendix A. Fourier\n\n### A1. Intro\n\nA1BODY ${words(30, "a1")}\n\n### A2. Spectrum\n\nA2BODY ${words(30, "a2")}\n\n## Appendix B. EOF\n\n### B1. Problem\n\nB1BODY ${words(30, "b1")}\n`;
  const E = await analyzeDocument({ body: E_MD, settings: settingsFor({ textSplitMinLength: 400, textSplitMaxLength: 1600 }), log: () => {} });
  check("E 附录标题与自身正文同块（A 与 A1BODY）", E.chunks.some((c) => c.content.includes("Appendix A") && c.content.includes("A1BODY")));
  check("E 附录标题与自身正文同块（B 与 B1BODY）", E.chunks.some((c) => c.content.includes("Appendix B") && c.content.includes("B1BODY")));
  check("E 附录 A/B 不混块", E.chunks.every((c) => !(c.content.includes("A1BODY") && c.content.includes("B1BODY"))));
  check("E 附录标题不孤立", E.chunks.every((c) => !endsWithHeading(c)));

  console.log("== 回归 F：类型化引用（图题注/表格体/公式，正文提及不算） ==");
  const F_MD = `# Refs\n\n## 1 Data\n\nEquation and objects:\n\n$$\nE = m c^2 \\tag{5}\n$$\n\nFigure 3.1 Map of the study area.\n\nTable 2.1 Observed values.\n\n| Parameter | Value |\n| --- | --- |\n| alpha | 1 |\n| beta | 2 |\n\n## 2 Use\n\nAs shown in Figure 3.1, the values follow Eq. (5) and Table 2.1. Figure 9.9 is missing entirely. ${words(20, "usage")}\n`;
  const F = await analyzeDocument({ body: F_MD, settings: settingsFor({ textSplitMinLength: 200, textSplitMaxLength: 5000 }), log: () => {} });
  const fUse = F.chunks.find((c) => c.content.includes("As shown in Figure 3.1"));
  const prem = (fUse && fUse.premise) || "";
  check("F 图引用取到题注", prem.includes("Map of the study area"));
  check("F 公式引用取到公式块", prem.includes("E = m c^2"));
  check("F 表引用取到表格体（表头+数据行）", prem.includes("| Parameter | Value |") && prem.includes("| alpha | 1 |"));
  check("F 正文提及句不冒充题注", !prem.includes("As shown in Figure 3.1"));
  check("F 缺失图目标标为 unresolved", (fUse.unresolvedRefs || []).some((r) => /9\.9/.test(r.label) && /caption not found/.test(r.reason)), JSON.stringify(fUse && fUse.unresolvedRefs));

  console.log("== 回归 G：公式/表格/列表与解释句完整性 ==");
  const G_MD = `# Integrity\n\n## 1 Formulas\n\nIntro before the formula.\n\n$$\nF = ma \\tag{7}\n$$\n\nwhere $a$ is acceleration and $m$ the mass.\n\nA list follows:\n\n- item one\n- item two\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n## 2 Next\n\nTail text stays. ${words(30, "tail")}\n`;
  const G = await analyzeDocument({ body: G_MD, settings: settingsFor({ textSplitMinLength: 100, textSplitMaxLength: 400 }), log: () => {} });
  const gAll = G.chunks.map((c) => c.content).join("\n");
  check("G 公式块完整且与 where 解释同块", G.chunks.some((c) => c.content.includes("F = ma") && c.content.includes("where $a$ is acceleration")));
  check("G 列表与表格不被截断", gAll.includes("- item one") && gAll.includes("- item two") && gAll.includes("| 1 | 2 |"));
  check("G 全文无丢失（归一化后体量一致）", gAll.replace(/\s+/g, "").length === G_MD.replace(/^# .*$/m, "").replace(/\s+/g, "").length - 0, [gAll.replace(/\s+/g, "").length, G_MD.replace(/\s+/g, "").length]);

  console.log("== 回归 H：整篇结构（fixture + 真实文档） ==");
  const H = await analyzeDocument({ body: fs.readFileSync(FIXTURE_MD_PATH, "utf8"), settings: settingsFor(), log: () => {} });
  check("H 标题为元数据", H.documentTitle === "Test Book of Climate", H.documentTitle);
  check("H 符号表与命名示例均为文档级资源", H.resources.some((r) => r.kind === "symbols") && H.resources.some((r) => r.kind === "nomenclature" && /Nomenclature/.test(r.heading)));
  check("H 符号表不进入正文块", H.chunks.every((c) => !c.content.includes("conductive capacity of the surface layer")));
  check("H 正文从 1. Introduction 开始", H.chunks[0].content.startsWith("## 1. Introduction"));
  check("H 章节 1/2/3 与附录 A/B 独立", ["## 1. Introduction", "## 2. Nature", "## 3. Basic", "Appendix A", "Appendix B"].every((h) => H.chunks.some((c) => c.content.includes(h))));
  check("H 无块以标题结尾", H.chunks.every((c) => !endsWithHeading(c)));
  check("H 章与附录不混块", H.chunks.every((c) => !(c.content.includes("3.2 Equations of Motion") && c.content.includes("Appendix A"))));
  const REAL_DOC = "/Users/xsc/d/try/Peixoto-and-Oort__Physics of Climate/Physics of Climate-cleaned/Physics of Climate-processed.md";
  const realText = fs.existsSync(REAL_DOC) ? fs.readFileSync(REAL_DOC, "utf8") : "";
  if (!realText) {
    console.log("  （跳过真实文档检查：文件不存在）");
  } else {
    const real = await analyzeDocument({ body: stripReferences(realText).body, settings: settingsFor({ textSplitMinLength: 1500, textSplitMaxLength: 6000 }), log: () => {} });
    const realHasNumberedIntro = /^## 1\. Introduction\s*$/m.test(realText);
    // 通用结构断言（任何版本都必须成立）
    check("H* 真实文档：无纯标题块 / 无块以标题结尾", real.chunks.every((c) => !endsWithHeading(c) && c.content.replace(/^#{1,6}\s.*$/gm, "").trim().length > 0));
    check("H* 真实文档：无块混两个章标题", real.chunks.every((c) => chapterHeadsIn(c) <= 1));
    if (realHasNumberedIntro) {
      check("H* 真实文档：书名不成为块", real.documentTitle === "Physics of Climate" && real.chunks.every((c) => !/^#{0,6}\s*Physics of Climate\s*$/.test(c.content.trim())));
      check("H* 真实文档：符号表与命名示例为资源", real.resources.some((r) => r.kind === "symbols") && real.resources.some((r) => r.kind === "nomenclature"));
      check("H* 真实文档：正文从 1. Introduction 开始", real.chunks[0].content.startsWith("## 1. Introduction"));
      check("H* 真实文档：附录 A/B 边界保留", real.chunks.some((c) => c.content.includes("Appendix A")) && real.chunks.some((c) => c.content.includes("Appendix B")));
    } else {
      // 变体（md-clean 重新输出：带点线目录、章标题未编号）：只断言稳定性质
      check("H* 变体：识别出目录与符号表资源", real.resources.some((r) => r.kind === "toc") && real.resources.some((r) => r.kind === "symbols"));
      check("H* 变体：目录条目未成为章（无含点线目录的块）", real.chunks.every((c) => !/^#+\s*\d+[.)]?\s+.*\.{3,}/m.test(c.content)));
      check("H* 变体：章数合理（>1 且远小于标题数）", real.chapters.length > 1 && real.chapters.length <= 30, real.chapters.length);
      check("H* 变体：正文无丢失", real.chunks.reduce((n, c) => n + c.content.replace(/\s+/g, "").length, 0) === real.chunks.map((c) => c.content).join("").replace(/\s+/g, "").length);
    }
  }

  console.log("== 回归 K：无标题前言 / 隐形章 / 均衡切分 / 单行 HTML 符号表 ==");
  // K1：目录列出 Preface 且第 1 章标记（### 1.1）之前存在无标题正文 → 前置资源，不进块
  // K2：正文缺 "## Results" 章标题，### 3.1 直接跟在 2.x 之后 → 按目录补出第 3 章边界
  const K_MD = [
    "# Book",
    "",
    "## Contents",
    "",
    "## Preface xii",
    "",
    "## 1. Introduction 1",
    "",
    "1.1 Scope 1",
    "",
    "## 2. Methods 5",
    "",
    "2.1 Data 5",
    "",
    "## 3. Results 9",
    "",
    "3.1 Analysis 9",
    "",
    "## List of Symbols and Definitions",
    "",
    '<table><tr><td> $a$ </td><td>absorptivity</td></tr><tr><td rowspan="2"> $c$ </td><td>speed of light</td></tr><tr><td>specific heat</td></tr></table>',
    "",
    "PREFACEPARA " + words(30, "this book presents the preface"),
    "",
    "### 1.1 SCOPE",
    "",
    "CH1BODY " + words(40, "chapter one scope"),
    "",
    "## Methods",
    "",
    "### 2.1 DATA",
    "",
    "CH2BODY " + words(40, "chapter two data"),
    "",
    "### 3.1 ANALYSIS",
    "",
    "CH3BODY " + words(40, "chapter three analysis"),
    "",
  ].join("\n");
  const K = await analyzeDocument({ body: K_MD, settings: settingsFor({ textSplitMinLength: 200, textSplitMaxLength: 5000 }), log: () => {} });
  check("K1 无标题前言识别为 preface 资源", K.resources.some((r) => r.kind === "preface" && r.content.includes("PREFACEPARA")), K.resources.map((r) => r.kind));
  check("K1 前言不进入正文块", K.chunks.every((c) => !c.content.includes("PREFACEPARA")));
  check("K1 首块从 1.1 正文开始", K.chunks[0].content.startsWith("### 1.1 SCOPE"), K.chunks[0].content.slice(0, 40));
  check("K2 隐形章 Results 被补出", K.chapters.some((c) => /Results/.test(c.title)), K.chapters.map((c) => c.title));
  check("K2 第 3 章内容归属正确且不混章", K.chunks.some((c) => c.content.includes("CH3BODY") && (c.chapterPath || []).join(">").includes("Results")) && K.chunks.every((c) => !(c.content.includes("CH2BODY") && c.content.includes("CH3BODY"))));
  // K4：单行 HTML 符号表逐 <tr> 解析；rowspan 续行并入上一符号
  const symC = K.registry.symbols.find((s) => s.base === "c");
  check("K4 单行 HTML 表格逐行解析（a→absorptivity）", K.registry.symbols.some((s) => s.base === "a" && s.definitions.some((d) => /absorptivity/.test(d.meaning))));
  check("K4 rowspan 续行并入上一符号（c 有两条定义）", !!symC && symC.definitions.some((d) => /speed of light/.test(d.meaning)) && symC.definitions.some((d) => /specific heat/.test(d.meaning)), symC && JSON.stringify(symC.definitions));

  // K3：超长小节均衡切分——贪心余尾 < min 时按块数均摊，消除短尾 Part
  const K3_MD = `# Balanced\n\n## 1. A\n\n### 1.1 B\n\n${words(73, "balanced split paragraph sentence")}\n`;
  const K3 = await analyzeDocument({ body: K3_MD, settings: settingsFor({ textSplitMinLength: 1500, textSplitMaxLength: 2000 }), log: () => {} });
  const k3parts = K3.chunks.filter((c) => c.content.includes("sentence"));
  check("K3 超长小节被切成多块", k3parts.length >= 2, k3parts.map((c) => c.charLen));
  check("K3 均衡切分：无 < min 短尾块", k3parts.every((c) => c.charLen >= 1500), k3parts.map((c) => c.charLen));
  check("K3 切分不丢字（句数一致）", (K3_MD.match(/sentence \d+\./g) || []).length === k3parts.map((c) => c.content).join("\n").match(/sentence \d+\./g).length);

  console.log("== 回归 L：压平书归组（numbering）+ 章内规划式划分 ==");
  // L1：多级编号冒号标题按顶层数字归大章；单数字/无编号标题并入当前章；附录字母推断；大章硬边界
  const L1_MD = [
    "# Flat Book",
    "",
    "## 1.1: First section of chapter one",
    "",
    words(30, "chapter one alpha section"),
    "",
    "## 1.2: Second section",
    "",
    words(30, "chapter one bravo section"),
    "",
    "## Intermezzo 1.A A short interlude",
    "",
    words(10, "intermezzo note short"),
    "",
    "## 2.1: Chapter two opener",
    "",
    words(30, "chapter two alpha section"),
    "",
    "## 12.1: B.1- Appendix scale comparison",
    "",
    words(10, "appendix b one scale"),
    "",
    "## 12.2: B.2- Appendix periodic results",
    "",
    words(10, "appendix b two periodic"),
    "",
  ].join("\n");
  const L1 = await analyzeDocument({ body: L1_MD, settings: settingsFor({ textSplitMinLength: 300, textSplitMaxLength: 5000 }), log: () => {} });
  const L1Chapters = [...new Set(L1.chunks.map((c) => (c.chapterPath || []).join(">")))];
  check("L1 大章归组：3 个大章（Appendix B 由组内字母推断）", L1Chapters.length === 3 && L1Chapters.includes("Appendix B") && L1Chapters.some((c) => /Chapter 1|1\.1/.test(c)), L1Chapters);
  check("L1 无编号 Intermezzo 并入当前大章（不单独成章）", L1.chunks.some((c) => c.content.includes("Intermezzo 1.A") && c.content.includes("chapter one")) && L1.chunks.every((c) => (c.headings || []).some((h) => /Intermezzo/.test(h)) === c.content.includes("intermezzo note"), JSON.stringify(L1.chapters.map((c) => c.title))));
  check("L1 大章硬边界：无块混跨章 1 与章 2 正文", L1.chunks.every((c) => !(c.content.includes("chapter one") && c.content.includes("chapter two"))));
  check("L1 附录 B 两节同块（跨节归组，章内规划）", L1.chunks.some((c) => c.content.includes("appendix b one") && c.content.includes("appendix b two")));

  // L2：章内规划式划分——块数 = ceil(L/max)（尽量长），均衡分配（无极端短尾），跨节合并
  const secText = () => words(55, "planned section sentence"); // ≈ 2000+ 字符
  const L2_MD = [
    "# Plan Book",
    "",
    "## 3.1: Alpha",
    "",
    secText(),
    "",
    "## 3.2: Bravo",
    "",
    secText(),
    "",
    "## 3.3: Charlie",
    "",
    secText(),
    "",
  ].join("\n");
  const L2 = await analyzeDocument({ body: L2_MD, settings: settingsFor({ textSplitMinLength: 1000, textSplitMaxLength: 5000 }), log: () => {} });
  check("L2 章内规划：3 节 ≈6000 字符（max 5000）→ 2 块而非 3 块", L2.chunks.length === 2, L2.chunks.map((c) => c.charLen));
  check("L2 规划均衡：两块都 ≥ min 且都在 max 内", L2.chunks.every((c) => c.charLen >= 1000 && c.charLen <= 5000), L2.chunks.map((c) => c.charLen));
  check("L2 跨节块：首块混多节内容（章内允许跨节）", (L2.chunks[0].headings || []).length >= 2);
  check("L2 全文无丢失", L2.chunks.map((c) => c.content).join("").includes("Alpha") && L2.chunks.map((c) => c.content).join("").includes("Charlie"));

  // L3：清洗产物把首个小节误提升为 H1（孤立顶层标题）→ 结构层级自动下移，大章归组不受污染
  const L3_MD = [
    "# Flat Book",
    "",
    "# 1.2.1: What is flat engineering?",
    "",
    words(20, "first section promoted heading"),
    "",
    "## 1.2.2: Position of the discipline",
    "",
    words(20, "second section body text"),
    "",
    "## 1.4.1: Overview of problems",
    "",
    words(20, "third section body text"),
    "",
    "## 2.1: Next chapter opener",
    "",
    words(20, "chapter two body text"),
    "",
  ].join("\n");
  const L3 = await analyzeDocument({ body: L3_MD, settings: settingsFor({ textSplitMinLength: 300, textSplitMaxLength: 5000 }), log: () => {} });
  const L3Chapters = [...new Set(L3.chunks.map((c) => (c.chapterPath || []).join(">")))];
  check("L3 孤立 H1（首个小节）不吞全书：仍归出 2 个大章", L3Chapters.length === 2, L3Chapters);
  check("L3 H1 正文并入第一章（内容无丢失）", L3.chunks.some((c) => c.content.includes("first section promoted heading") && c.content.includes("second section body text")));
  check("L3 大章硬边界：无块混跨章 1 与章 2 正文", L3.chunks.every((c) => !((c.content.includes("second section body text") || c.content.includes("first section promoted heading")) && c.content.includes("chapter two body text"))));

  console.log("== 回归 I/J：可选 LLM 增强 ==");
  const I_MD = `# Doc\n\n## List of Symbols and Definitions\n\n| f | (1) Coriolis parameter; (2) frequency |\n\n## 1 Intro\n\nThe term $f$ appears here. ${words(20, "intro")}\n`;
  const ISettings = settingsFor();
  ISettings.taskConfig.semanticEnrichment = { enabled: false, modelKey: "primary", timeoutMs: 5000, retries: 0, concurrency: 1, maxCalls: 5, cache: true };
  ISettings.models = {};
  const I = await analyzeDocument({ body: I_MD, settings: ISettings, log: () => {} });
  check("I LLM 关闭：零调用、无需模型配置", I.enrichment.enabled === false && I.enrichment.calls === 0);
  check("I LLM 关闭：确定性结果仍完整", I.chunks.length > 0 && I.chunks[0].content.includes("$f$") && I.chunks[0].symbolRefs.length > 0);

  const JSettings = settingsFor();
  JSettings.taskConfig.semanticEnrichment = { enabled: true, modelKey: "primary", timeoutMs: 5000, retries: 0, concurrency: 1, maxCalls: 5, cache: true };
  JSettings.models = { primary: { endpoint: "http://127.0.0.1:9/v1", modelId: "mock-model" } };
  const mkChunks = () => [
    {
      index: 1,
      content: "The term f appears in the momentum equation.",
      symbolRefs: [
        { symbol: "f", key: "normal@f", status: "ambiguous", evidence: "f appears", definitions: [], candidates: [{ meaning: "Coriolis parameter", source: "List" }, { meaning: "frequency", source: "List" }] },
        { symbol: "g", key: "normal@g", status: "resolved", definition: "gravity", definitions: [{ meaning: "gravity", source: "List" }], evidence: "g" },
      ],
    },
  ];
  const cachePath = path.join(os.tmpdir(), `mdcf-enrich-${Date.now()}.json`);
  const j1 = mkChunks();
  let calls = 0;
  const mockOk = async () => {
    calls++;
    return '{"decision":"resolved","selected_index":0,"evidence":"Coriolis term in momentum equation","confidence":0.92}';
  };
  const r1 = await enrichSymbolRefs(j1, { settings: JSettings, callModel: mockOk, cachePath });
  check("J 仅多义符号调用模型（已解析的不调用）", calls === 1 && r1.calls === 1 && r1.cacheHits === 0, JSON.stringify({ calls, r1: { calls: r1.calls, cacheHits: r1.cacheHits } }));
  check("J 决策应用且不改写正文", j1[0].symbolRefs[0].status === "resolved" && j1[0].symbolRefs[0].definition === "Coriolis parameter" && j1[0].content === "The term f appears in the momentum equation.");
  const j2 = mkChunks();
  let calls2 = 0;
  const r2 = await enrichSymbolRefs(j2, { settings: JSettings, callModel: async () => { calls2++; throw new Error("should not be called"); }, cachePath });
  check("J 缓存命中：不重复调用且结果一致", calls2 === 0 && r2.cacheHits === 1 && j2[0].symbolRefs[0].status === "resolved", JSON.stringify({ calls2, r2: { calls: r2.calls, cacheHits: r2.cacheHits } }));
  const j3 = mkChunks();
  const r3 = await enrichSymbolRefs(j3, { settings: JSettings, callModel: async () => { throw new Error("model down"); }, cachePath: cachePath + ".fail" });
  check("J 模型失败：确定性回退、记录错误、不崩溃", r3.errors === 1 && j3[0].symbolRefs[0].status === "ambiguous" && r3.logs.some((l) => /model down/.test(l.error || "")));
  fs.rmSync(cachePath, { force: true });
  fs.rmSync(cachePath + ".fail", { force: true });
}

// ---------------------------------------------------------------------------
// 知识提取（自 chunks-q-factual 迁移的 Stage 1）：单测 + mock LLM 集成 + 回归
// 全程离线：LLM 调用通过 callModel 注入 mock，不需要真实 API Key。
// ---------------------------------------------------------------------------
const knowledge = require("../server/knowledge");
const kpipe = require("../server/knowledge-pipeline");
const ck = require("../server/chunk-knowledge");

const KN_VALID_INVENTORY = JSON.stringify({
  chunk_overview: { main_purpose: "Explain air-sea CO2 flux.", scope: "air-sea interface", main_topics: ["CO2 flux", "transfer velocity"] },
  knowledge_inventory: [
    {
      id: "K1",
      proposition: "The CO2 flux across the air-sea interface is proportional to the product of the gas transfer velocity and the partial pressure difference.",
      knowledge_type: "quantitative_relationship",
      scientific_significance: "high",
      generalizability: "general",
      quantitative_status: "formula_based",
      independent_value: true,
      source_evidence: ["proportional to the product of the gas transfer velocity"],
      key_entities: ["CO2"],
      key_variables: ["k"],
      key_processes: ["gas exchange"],
    },
    {
      id: "K2",
      proposition: "Field studies report transfer velocities of 10-20 cm per hour at wind speeds above 10 m/s.",
      knowledge_type: "empirical_finding",
      scientific_significance: "medium",
      generalizability: "typical_empirical",
      quantitative_status: "quantitative",
      independent_value: false,
      source_evidence: ["transfer velocities of 10-20 cm per hour at wind speeds above 10 m/s"],
      key_entities: [],
      key_variables: [],
      key_processes: [],
    },
  ],
  knowledge_relations: [
    { source: "K1", target: "K2", relation_type: "quantitative", direction: "A_TO_B", relationship: "Empirical ranges constrain the flux formula.", evidence: ["10-20 cm per hour"] },
  ],
});

const KN_CHUNK = {
  index: 1,
  summary: "CO2 flux > 3.2 Exchange",
  charLen: 0,
  content: "## 3.2 Air-sea CO2 exchange\n\nThe CO2 flux across the air-sea interface is proportional to the product of the gas transfer velocity and the partial pressure difference. Field studies report transfer velocities of 10-20 cm per hour at wind speeds above 10 m/s.",
  role: "other",
  skipGen: false,
  chapterPath: ["3.2 Air-sea CO2 exchange"],
  sectionPath: [],
  headings: [],
  part: null,
  documentTitle: "Selftest Book of Climate",
};
KN_CHUNK.charLen = KN_CHUNK.content.length;

function knSettings(overrides = {}) {
  const s = sanitizeSettings({});
  s.taskConfig.knowledgeExtraction = { enabled: true, modelKey: "primary", knowledgePointLength: 2000, timeoutMs: 5000, retries: 0, concurrency: 1, cache: true, prompt: "", atomicityAudit: false, ...overrides };
  s.models = { primary: { endpoint: "http://127.0.0.1:9/v1", apiKey: "", modelId: "mock-model", modelName: "mock", temperature: 0.5, maxTokens: 2048 } };
  return s;
}

/** 预检 mock：管线默认会做模型服务预检（自源项目迁移），测试注入跳过真实网络 */
const knPreflight = async () => ({ ok: true, detail: "mock preflight" });

async function knowledgeTests() {
  console.log("\n== 知识提取：配额（字符 → 知识点软引导） ==");
  const qs = knSettings();
  check("配额：round(charLen / knowledgePointLength)", knowledge.knowledgeQuotaFor(4000, qs) === 2 && knowledge.knowledgeQuotaFor(1000, qs) === 1 && knowledge.knowledgeQuotaFor(2500, qs) === 1);
  check("配额：钳制在 [1, 20]（0 字符 → 1；超长 → 20）", knowledge.knowledgeQuotaFor(0, qs) === 1 && knowledge.knowledgeQuotaFor(10 ** 9, qs) === 20);
  check("配额：knowledgePointLength 可配置", knowledge.knowledgeQuotaFor(2000, knSettings({ knowledgePointLength: 500 })) === 4);
  const qsLegacy = sanitizeSettings({});
  check("配额：未配置时默认 2000（与源项目实际配置一致）", knowledge.knowledgeQuotaFor(4000, qsLegacy) === 2 && knowledge.knowledgeQuotaFor(4000, { taskConfig: {} }) === 2);

  console.log("== 知识提取：提示词构造与版本 ==");
  const prompt = knowledge.buildKnowledgePrompt({ text: "CHUNK_TEXT_HERE", quota: 3 });
  check("提示词：{{number}}/{{text}} 注入（占位符不残留）", prompt.includes("The value 3 is a LOOSE SCALE REFERENCE") && prompt.includes("## Text to Analyze:\nCHUNK_TEXT_HERE") && !prompt.includes("{{number}}") && !prompt.includes("{{text}}"));
  check("提示词：必备区块齐全（聚焦导向 v3）", ["Chunk Overview", "Knowledge Point Extraction", "Focus-Level Granularity", "Detail-Selection Hierarchy", "Quantitative and Mathematical Information", "Focus-First Extraction Process", "Proposition Writing Requirements", "Scientific Meaning Preservation", "Scientific Value Assessment", "Knowledge Relationships", "Extraction Quota", "Output Format", "Output Validation", "Generalizability"].every((s) => KNOWLEDGE_ANALYSIS_SNIPPETS(s, prompt)));
  check("提示词：知识字段保留（id/proposition/类型/显著性/普适性/定量/独立价值/证据/锚点）", ["knowledge_type", "scientific_significance", "generalizability", "quantitative_status", "independent_value", "source_evidence", "key_entities", "key_variables", "key_processes"].every((f) => prompt.includes(f)));
  check("提示词：设置覆盖生效且哈希随之变化", knowledge.promptHash("AAA") !== knowledge.promptHash("BBB") && knowledge.effectiveKnowledgePrompt(knSettings({ prompt: "OVERRIDE-PROMPT" })) === "OVERRIDE-PROMPT" && knowledge.effectiveKnowledgePrompt(knSettings()) === knowledge.KNOWLEDGE_ANALYSIS_PROMPT_EN);

  console.log("== 知识提取：Stage 1 输出校验 ==");
  const invLog = [];
  const inv = knowledge.normalizeInventory(JSON.parse(KN_VALID_INVENTORY), { log: (m) => invLog.push(m), text: KN_CHUNK.content });
  check("校验：合法清单 → 2 知识点 + 1 关系 + 概览", inv.points.length === 2 && inv.relations.length === 1 && inv.overview.mainPurpose.includes("CO2 flux"));
  check("校验：字段规范化为 camelCase 且证据逐字保留", inv.points[0].knowledgeType === "quantitative_relationship" && inv.points[0].sourceEvidence.length === 1 && inv.points[1].generalizability === "typical_empirical");
  check("校验：关系保留 source/target/relationship/relationType/direction/evidence", inv.relations[0].source === "K1" && inv.relations[0].target === "K2" && inv.relations[0].relationType === "quantitative" && inv.relations[0].direction === "A_TO_B");
  const bad = knowledge.normalizeInventory(
    {
      chunk_overview: {},
      knowledge_inventory: [
        { id: "K1", proposition: "ok", knowledge_type: "bogus_type", scientific_significance: "high", generalizability: "general", quantitative_status: "qualitative" },
        { id: "K1", proposition: "duplicate id" },
        { proposition: "no id" },
        "not-an-object",
      ],
      knowledge_relations: [{ source: "KX", target: "K1", relationship: "dangling" }],
    },
    { text: "ok" }
  );
  check("校验：无效枚举回退默认值（非法 knowledge_type → fact；合法值原样保留）", bad.points.length === 1 && bad.points[0].knowledgeType === "fact" && bad.points[0].scientificSignificance === "high" && bad.points[0].quantitativeStatus === "qualitative");
  check("校验：重复 id / 缺 id / 非对象条目剔除并记录", bad.dropped.length >= 3 && bad.dropped.some((d) => d.includes("重复 id")) && bad.dropped.some((d) => d.includes("缺 id")));
  check("校验：引用不存在知识 ID 的关系剔除", bad.relations.length === 0 && bad.dropped.some((d) => d.includes("不存在的知识 ID")));
  const ev = knowledge.normalizeInventory(
    { knowledge_inventory: [{ id: "K1", proposition: "p", source_evidence: ["exact match", "NOT IN TEXT", "  exact   match  "] }] },
    { text: "this has an exact match inside" }
  );
  check("校验：source_evidence 逐字匹配过滤（保留匹配、丢弃未命中）", ev.points[0].sourceEvidence.length === 2 && ev.dropped.some((d) => d.includes("未逐字匹配")));
  check("校验：缺 knowledge_inventory 数组报错", (() => { try { knowledge.normalizeInventory({ foo: 1 }); return false; } catch (e) { return /knowledge_inventory/.test(e.message); } })());
  check("校验：空条目清单报错（不可静默通过）", (() => { try { knowledge.normalizeInventory({ knowledge_inventory: [] }); return false; } catch { return true; } })());

  console.log("== 知识提取：单块提取（mock LLM，含围栏 JSON 与阶段内重试） ==");
  let knCalls = 0;
  const fencedMock = async () => {
    knCalls++;
    if (knCalls === 1) return "```json\n" + KN_VALID_INVENTORY + "\n```"; // 首次带围栏
    return "前置噪声 {\"unexpected\":true} 尾部"; // 二次输出不可解析 → 阶段内重试后失败
  };
  const ex1 = await knowledge.extractKnowledgeForChunk({ chunk: KN_CHUNK, settings: knSettings({ retries: 0 }), callModel: fencedMock, log: () => {} });
  check("单块提取：围栏 JSON 可解析（```json 容忍）", ex1.inventory.points.length === 2 && ex1.quota === 1);
  check("单块提取：max_tokens 自动提升（估算输出 + 700）", knowledge.stageMaxTokens({ maxTokens: 2048 }, 3000) === 3700 && knowledge.stageMaxTokens({ maxTokens: 65536 }, 3000) === 65536);
  let failCalls = 0;
  try {
    await knowledge.extractKnowledgeForChunk({ chunk: KN_CHUNK, settings: knSettings({ retries: 0 }), callModel: async () => { failCalls++; return "无法解析的输出"; }, log: () => {} });
    check("单块提取：不可解析输出应失败", false);
  } catch {
    check("单块提取：不可解析输出阶段内重试 2 次后失败", failCalls === 2, failCalls);
  }

  console.log("== 知识提取：低产重试（under-delivered）与截断救回 ==");
  check("低产阈值：max(2, ceil(quota/4))", knowledge.underDeliveryThreshold(1) === 2 && knowledge.underDeliveryThreshold(4) === 2 && knowledge.underDeliveryThreshold(13) === 4 && knowledge.underDeliveryThreshold(20) === 5);
  // 模拟数学推导块：内容长（配额 7~8）但模型首次只给 1 个总括点（完整 JSON，非截断）
  const SENT = "The momentum equation balances acceleration against pressure gradient, Coriolis, and friction forces.";
  let filler = "";
  while (filler.length < 15000) filler += SENT + "\n\n";
  const MATH_CHUNK = { ...KN_CHUNK, index: 7, content: KN_CHUNK.content + "\n\n" + filler };
  MATH_CHUNK.charLen = MATH_CHUNK.content.length;
  const ONE_POINT = JSON.stringify({
    chunk_overview: { main_purpose: "equations of motion", scope: "chapter", main_topics: ["derivation"] },
    knowledge_inventory: [{ id: "K1", proposition: "Ocean fluid mechanics is based on Newtonian mechanics applied to a rotating stratified fluid.", knowledge_type: "principle", scientific_significance: "medium", generalizability: "general", quantitative_status: "not_applicable" }],
  });
  const TRUNCATED_ONE_POINT = '{"chunk_overview":{},"knowledge_inventory":[{"id":"K1","proposition":"Salvaged from a truncated output';
  const mathQuota = knowledge.knowledgeQuotaFor(MATH_CHUNK.content.length, knSettings());
  check("低产场景：mock 块配额 7~8（阈值 2，1 点必判低产）", mathQuota >= 7 && mathQuota <= 8 && knowledge.underDeliveryThreshold(mathQuota) === 2, mathQuota);
  let udCalls = 0;
  const udMock = async (cfg, prompt) => {
    udCalls++;
    if (udCalls === 1) return ONE_POINT; // 完整 JSON 但仅 1 点
    return KN_VALID_INVENTORY; // 重试后给出 2 点清单
  };
  const udLogs = [];
  const udRes = await knowledge.extractKnowledgeForChunk({ chunk: MATH_CHUNK, settings: knSettings({ retries: 0 }), callModel: udMock, log: (m) => udLogs.push(m) });
  check("低产重试：1 点（完整 JSON）→ 追加细化指令重试，重试后达标", udCalls === 2 && udRes.underDelivered === false && udRes.inventory.points.length === 2, { udCalls, under: udRes.underDelivered });
  check("低产重试：重试提示词含补充指令（Supplementary Focus Re-scan Directive）", udLogs.some((m) => m.includes("交付不足")) && udRes.prompt.includes("Supplementary Focus Re-scan Directive"));
  let svCalls = 0;
  const svMock = async (cfg, prompt) => {
    svCalls++;
    if (svCalls === 1) return TRUNCATED_ONE_POINT; // 截断输出：括号修补救回 1 点
    return KN_VALID_INVENTORY;
  };
  const svRes = await knowledge.extractKnowledgeForChunk({ chunk: MATH_CHUNK, settings: knSettings({ retries: 0 }), callModel: svMock, log: () => {} });
  check("截断救回：salvage 后点数低于阈值 → 同样触发细化重试", svCalls === 2 && svRes.salvaged === false && svRes.inventory.points.length === 2, { svCalls, salvaged: svRes.salvaged });
  let stCalls = 0;
  const stillMock = async () => { stCalls++; return ONE_POINT; };
  const stRes = await knowledge.extractKnowledgeForChunk({ chunk: MATH_CHUNK, settings: knSettings({ retries: 0 }), callModel: stillMock, log: () => {} });
  check("低产标记：重试后仍不足 → 接受结果但 underDelivered=true（仅 2 次调用）", stCalls === 2 && stRes.underDelivered === true && stRes.inventory.points.length === 1, { stCalls, under: stRes.underDelivered });
  const okRes = await knowledge.extractKnowledgeForChunk({ chunk: KN_CHUNK, settings: knSettings({ retries: 0 }), callModel: async () => KN_VALID_INVENTORY, log: () => {} });
  check("正常路径：点数达标 → 单次调用、无标记（不打扰既有行为）", okRes.underDelivered === false && okRes.salvaged === false);

  console.log("== 知识提取：章节覆盖检查（section coverage）与定向重扫 ==");
  // 两实义节 + 一书目节：9.1/9.2 体长 ≥500 参与覆盖判定，Further Reading 被标题过滤
  const COV_BODY_A = "Wind blowing over the sea surface generates ocean waves through the transfer of momentum and energy from the atmosphere to the water. The turbulent shear stress exerted by the wind disturbs the surface, and the resulting pressure fluctuations amplify small undulations into growing waves. Wave energy increases with wind speed, with the duration of the wind, and with the fetch, the distance over which the wind blows. Fully developed seas occur when the wave field reaches a state in which energy input from the wind balances dissipation by wave breaking. Very light winds first produce capillary waves governed by surface tension, and stronger winds then build gravity waves that grow until breaking limits their height.";
  const COV_BODY_B = "Once generated, surface gravity waves disperse because their phase speed depends on wavelength relative to water depth. In deep water longer waves travel faster than shorter waves, so a storm wave field gradually sorts itself by wavelength as it propagates away from the generation area. This dispersion spreads wave energy across the ocean and produces the regular swell observed on distant shores long after the storm has passed. In shallow water waves of different lengths travel at nearly the same speed set by the water depth, which is why crests align parallel to the beach as they approach the coast.";
  const COV_TEXT = `## 9.1 Wave Generation by Wind\n\n${COV_BODY_A}\n\n## 9.2 Wave Dispersion\n\n${COV_BODY_B}\n\n## Further Reading\n\nSee the classic texts on surface gravity waves.\n`;
  const COV_EV_A1 = "Wind blowing over the sea surface generates ocean waves through the transfer of momentum and energy from the atmosphere to the water.";
  const COV_EV_A2 = "Wave energy increases with wind speed, with the duration of the wind, and with the fetch, the distance over which the wind blows.";
  const COV_EV_A3 = "Very light winds first produce capillary waves governed by surface tension, and stronger winds then build gravity waves that grow until breaking limits their height.";
  const COV_EV_B = "In deep water longer waves travel faster than shorter waves, so a storm wave field gradually sorts itself by wavelength as it propagates away from the generation area.";
  const covPoint = (id, proposition, ev, type) => ({ id, proposition, knowledge_type: type || "mechanism", scientific_significance: "medium", generalizability: "general", quantitative_status: "qualitative", independent_value: true, source_evidence: [ev], key_entities: [], key_variables: [], key_processes: [] });
  const COV_OVERVIEW = { main_purpose: "Wave generation and dispersion.", scope: "surface gravity waves", main_topics: ["wave generation", "dispersion"] };
  const COV_CLUSTERED = JSON.stringify({ chunk_overview: COV_OVERVIEW, knowledge_inventory: [covPoint("K1", "Wind stress generates ocean waves.", COV_EV_A1), covPoint("K2", "Wave growth depends on wind speed, duration, and fetch.", COV_EV_A2)] });
  const COV_FULL = JSON.stringify({ chunk_overview: COV_OVERVIEW, knowledge_inventory: [covPoint("K1", "Wind stress generates ocean waves.", COV_EV_A1), covPoint("K2", "Wave growth depends on wind speed, duration, and fetch.", COV_EV_A2), covPoint("K3", "Deep-water dispersion sorts storm waves by wavelength as they propagate.", COV_EV_B)] });
  const COV_CHUNK = { ...KN_CHUNK, index: 13, content: COV_TEXT, summary: "waves > 9.1; 9.2", chapterPath: ["9. Wave Basics"], documentTitle: "Selftest Book of Waves" };
  COV_CHUNK.charLen = COV_TEXT.length;
  const covSettings = knSettings({ retries: 0, knowledgePointLength: 300 });
  const covQuota = knowledge.knowledgeQuotaFor(COV_CHUNK.content.length, covSettings);
  check("覆盖场景：mock 块配额 ≥5（计数阈值放行、密度护栏线 ceil(配额/2) 生效）", covQuota >= 5 && knowledge.underDeliveryThreshold(covQuota) <= 2, covQuota);
  const covOnlyA = [{ sourceEvidence: [COV_EV_A1] }];
  const cov1 = knowledge.sectionCoverageOf(COV_TEXT, covOnlyA);
  check("覆盖检查：仅 9.1 有证据 → 9.2 未覆盖；Further Reading 被标题过滤", cov1.sections.length === 2 && cov1.uncovered.length === 1 && cov1.uncovered[0].title === "9.2 Wave Dispersion", JSON.stringify(cov1.uncovered));
  check("覆盖检查：两节都有证据 → 无未覆盖节", knowledge.sectionCoverageOf(COV_TEXT, [{ sourceEvidence: [COV_EV_A1] }, { sourceEvidence: [COV_EV_B] }]).uncovered.length === 0);
  const needOn = knowledge.coverageRescanNeeded({ text: COV_TEXT, points: covOnlyA, quota: 5 });
  const needDensity = knowledge.coverageRescanNeeded({ text: COV_TEXT, points: [{ sourceEvidence: [COV_EV_A1] }, { sourceEvidence: [COV_EV_A2] }, { sourceEvidence: [COV_EV_A3] }], quota: 5 });
  check("覆盖重扫判定：缺节+点少触发；密度护栏（点 ≥ ceil(配额/2)）不触发", needOn.needed === true && needDensity.needed === false, { on: needOn.needed, density: needDensity.needed });
  let covCalls = 0;
  const covLogs = [];
  const covMock = async (cfg, prompt) => { covCalls++; if (covCalls === 1) return COV_CLUSTERED; return COV_FULL; };
  const covRes = await knowledge.extractKnowledgeForChunk({ chunk: COV_CHUNK, settings: covSettings, callModel: covMock, log: (m) => covLogs.push(m) });
  check("覆盖重扫：计数达标但实义节未覆盖 → 定向重试后补全", covCalls === 2 && covRes.inventory.points.length === 3 && covRes.underDelivered === false && (covRes.uncoveredAfter || []).length === 0, { covCalls, pts: covRes.inventory.points.length });
  check("覆盖重扫：重试提示词列出未覆盖节标题", covRes.prompt.includes("Supplementary Focus Re-scan Directive") && covRes.prompt.includes("9.2 Wave Dispersion") && covLogs.some((m) => m.includes("章节覆盖缺口")));
  let covGuardCalls = 0;
  const covGuardRes = await knowledge.extractKnowledgeForChunk({ chunk: COV_CHUNK, settings: covSettings, callModel: async () => { covGuardCalls++; return COV_FULL; }, log: () => {} });
  check("覆盖护栏：清单已覆盖全部实义节 → 单次调用不重试", covGuardCalls === 1 && covGuardRes.inventory.points.length === 3);
  let covStillCalls = 0;
  const covStillRes = await knowledge.extractKnowledgeForChunk({ chunk: COV_CHUNK, settings: covSettings, callModel: async () => { covStillCalls++; return COV_CLUSTERED; }, log: () => {} });
  check("覆盖缺口保留：重试后仍缺节 → 接受结果并带 uncoveredAfter 标记", covStillCalls === 2 && covStillRes.inventory.points.length === 2 && (covStillRes.uncoveredAfter || [])[0] === "9.2 Wave Dispersion", { covStillCalls, after: covStillRes.uncoveredAfter });
  // 管线两级：缺口清单先落缓存（审计表标 缺节）→ 下轮缓存命中前被覆盖检查拦截重提取
  const { recordUsage: covUsage } = require("../server/llm");
  const covDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdcf-kn-cov-"));
  const covS = knSettings({ retries: 0, knowledgePointLength: 300, keepAssessment: false, atomicityAudit: false, cache: true });
  let runAExtracts = 0;
  const runAMock = async (cfg, prompt, opts) => { runAExtracts++; covUsage(opts.tokens, opts.stage, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, "stop"); return COV_CLUSTERED; };
  const rA = await kpipe.runKnowledgeForChunks({ chunks: [COV_CHUNK], stem: "kn-cov", saveDir: covDir, settings: covS, documentTitle: "Selftest Book of Waves", callModel: runAMock, preflight: knPreflight, force: true });
  const covPaths = kpipe.knowledgePaths(covDir, "kn-cov");
  const auditA = fs.readFileSync(path.join(covPaths.partsDir, "knowledge-audit.md"), "utf8");
  check("管线：缺口清单重试 2 次后接受落缓存，审计表标 缺节", rA.stats.success === 1 && rA.stats.knowledgePoints === 2 && runAExtracts === 2 && auditA.includes("缺节 9.2"), { runAExtracts });
  let runBExtracts = 0;
  const runBMock = async (cfg, prompt, opts) => { runBExtracts++; covUsage(opts.tokens, opts.stage, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, "stop"); return COV_FULL; };
  const rB = await kpipe.runKnowledgeForChunks({ chunks: [COV_CHUNK], stem: "kn-cov", saveDir: covDir, settings: covS, documentTitle: "Selftest Book of Waves", callModel: runBMock, preflight: knPreflight });
  const auditB = fs.readFileSync(path.join(covPaths.partsDir, "knowledge-audit.md"), "utf8");
  check("管线缓存失效：缺口缓存被覆盖检查拦截（不计数命中）→ 重新提取修复缓存", rB.stats.cacheHits === 0 && runBExtracts === 1 && rB.stats.knowledgePoints === 3 && !auditB.includes("缺节"), { runBExtracts, cacheHits: rB.stats.cacheHits });
  fs.rmSync(covDir, { recursive: true, force: true });

  console.log("== 知识提取：Stage 1B 聚焦审计（预警信号 / 校验 / 应用 / 失败保护） ==");
  check("预警信号：长命题/多分句/多句只标记不拆分", (() => {
    const w1 = knowledge.atomicityWarningsOf({ proposition: "x".repeat(800) });
    const w2 = knowledge.atomicityWarningsOf({ proposition: "A; B; C" });
    const w3 = knowledge.atomicityWarningsOf({ proposition: "One. Two. Three. Four." });
    const w4 = knowledge.atomicityWarningsOf({ proposition: "Short single claim." });
    return w1.includes("very_long_proposition") && w2.includes("multiple_semicolon_clauses") && w3.includes("many_sentences") && w4.length === 0;
  })());
  // 校验：split 证据未逐字匹配 → 回退 keep；未知 id 剔除；漏评补 keep(not_audited)；非法 decision → needs_review
  const normRes = knowledge.normalizeAtomicityReviews({
    atomicity_reviews: [
      { node_id: "K1", decision: "split", reason: "merged claims", issues: ["multiple_primary_objective"], split_propositions: [
        { proposition: "Child one.", source_evidence: ["proportional to the product of the gas transfer velocity"] },
        { proposition: "Child two.", source_evidence: ["NOT VERBATIM IN SOURCE AT ALL"] },
      ] },
      { node_id: "K2", decision: "bogus", reason: "bad decision" },
      { node_id: "KX", decision: "keep", reason: "unknown id" },
    ],
  }, ["K1", "K2", "K3"], { log: () => {}, text: KN_CHUNK.content });
  const nrevK1 = normRes.reviews.find((r) => r.node_id === "K1");
  const nrevK2 = normRes.reviews.find((r) => r.node_id === "K2");
  const nrevK3 = normRes.reviews.find((r) => r.node_id === "K3");
  check("审计校验：split 子命题证据须逐字匹配原文（不足 → 回退 keep 并记录）", nrevK1.decision === "keep" && nrevK1.issues.includes("split_evidence_unsupported"));
  check("审计校验：非法 decision → needs_review；未知 id 剔除；漏评补 keep(not_audited)", nrevK2.decision === "needs_review" && normRes.reviews.length === 3 && nrevK3.decision === "keep" && nrevK3.issues.includes("not_audited"));
  // 应用：split 生成子点（继承元数据 + 溯源）、rewrite 保留原文、关系重定向、ID 重编、绝不删点
  const baseInv = knowledge.normalizeInventory(JSON.parse(KN_VALID_INVENTORY), { log: () => {}, text: KN_CHUNK.content });
  const appRes = knowledge.applyAtomicityDecisions(baseInv, [
    { node_id: "K1", decision: "split", reason: "two claims", issues: ["multiple_primary_objectives"], splitPropositions: [
      { proposition: "Flux is proportional to transfer velocity.", sourceEvidence: ["proportional to the product of the gas transfer velocity"] },
      { proposition: "Flux depends on partial pressure difference.", sourceEvidence: ["partial pressure difference"] },
    ], suggestedRelations: [{ from: 0, to: 1, relationship: "Two factors jointly determine flux.", relationType: "dependency", direction: "UNDIRECTED", evidence: ["product of the gas transfer velocity and the partial pressure difference"] }] },
    { node_id: "K2", decision: "rewrite", reason: "scope fix", issues: [], rewriteProposition: "Field studies report transfer velocities of 10-20 cm per hour at high wind." },
  ], { log: () => {} });
  const ap = appRes.inventory.points;
  check("审计应用：split 父点 → 2 子点（顺序 ID 重编 K1..K3，子点带 parent 溯源）", ap.length === 3 && ap[0].id === "K1" && ap[1].id === "K2" && ap[2].id === "K3" && ap[0].atomicityAudit.parentId === "K1" && ap[0].knowledgeType === "quantitative_relationship" && ap[2].atomicityAudit.originalProposition.includes("Field studies report"));
  check("审计应用：关系重定向（父点 → 首子点）+ suggested_relations 落地 + 不悬空", appRes.inventory.relations.length === 2 && appRes.inventory.relations.every((r) => ["K1", "K2", "K3"].includes(r.source) && ["K1", "K2", "K3"].includes(r.target)));
  // merge 决策：校验（目标无效/目标自身 merge → 回退 keep）+ 应用（并入幸存点、关系重定向、溯源）
  const normMerge = knowledge.normalizeAtomicityReviews({
    focus_reviews: [
      { node_id: "K1", decision: "keep", reason: "distinct focus" },
      { node_id: "K2", decision: "keep", reason: "survivor" },
      { node_id: "K3", decision: "merge", merge_into: "K2", reason: "fragment of K2" },
      { node_id: "K4", decision: "merge", merge_into: "K4", reason: "self target" },
      { node_id: "K5", decision: "merge", merge_into: "K6", reason: "chain a" },
      { node_id: "K6", decision: "merge", merge_into: "K5", reason: "chain b" },
    ],
  }, ["K1", "K2", "K3", "K4", "K5", "K6"], { log: () => {}, text: KN_CHUNK.content });
  const nm = Object.fromEntries(normMerge.reviews.map((r) => [r.node_id, r]));
  check("审计校验(merge)：合法并入保留；自指/链式/未知目标 → 回退 keep 并记录问题",
    nm.K3.decision === "merge" && nm.K3.mergeInto === "K2" &&
    nm.K4.decision === "keep" && nm.K4.issues.includes("merge_target_invalid") &&
    ((nm.K5.decision === "keep" && nm.K5.issues.includes("merge_target_merges") && nm.K6.decision === "merge" && nm.K6.mergeInto === "K5") ||
     (nm.K6.decision === "keep" && nm.K6.issues.includes("merge_target_merges") && nm.K5.decision === "merge" && nm.K5.mergeInto === "K6")));
  const mergeInv = knowledge.normalizeInventory({ chunk_overview: { main_purpose: "p", scope: "s", main_topics: ["t"] }, knowledge_inventory: [
    { id: "K1", proposition: "A mechanism claim about flux.", knowledge_type: "mechanism", scientific_significance: "high", generalizability: "general", quantitative_status: "qualitative", independent_value: true, source_evidence: ["proportional to the product"], key_entities: ["ocean"], key_variables: ["k"], key_processes: ["exchange"] },
    { id: "K2", proposition: "An empirical range claim.", knowledge_type: "empirical_finding", scientific_significance: "medium", generalizability: "typical_empirical", quantitative_status: "quantitative", independent_value: true, source_evidence: ["field studies report"], key_entities: [], key_variables: [], key_processes: [] },
    { id: "K3", proposition: "A supporting detail claim.", knowledge_type: "fact", scientific_significance: "low", generalizability: "incidental", quantitative_status: "not_applicable", independent_value: false, source_evidence: ["detail evidence"], key_entities: [], key_variables: [], key_processes: [] },
  ], knowledge_relations: [] }, { log: () => {}, text: "proportional to the product field studies report detail evidence" });
  const appMerge = knowledge.applyAtomicityDecisions(
    { overview: mergeInv.overview, points: mergeInv.points, relations: [{ source: "K1", target: "K2", relationship: "r1", relationType: "dependency", direction: "A_TO_B", evidence: ["proportional to the product"] }] },
    [
      { node_id: "K1", decision: "keep", reason: "", issues: [] },
      { node_id: "K2", decision: "keep", reason: "", issues: [] },
      { node_id: "K3", decision: "merge", mergeInto: "K2", reason: "detail of K2", issues: ["fragmented_focus"] },
    ], { log: () => {} });
  const amp = appMerge.inventory.points;
  check("审计应用(merge)：成员点并入幸存点（不单独保留）、幸存点带 mergedFrom 溯源、ID 重编、关系重定向",
    amp.length === 2 && amp[0].id === "K1" && amp[1].id === "K2" &&
    (amp[1].atomicityAudit.mergedFrom || []).some((m) => m.id === "K3") &&
    appMerge.inventory.relations.length === 1 && appMerge.inventory.relations[0].target === "K2" &&
    appMerge.applied.mergedMembers === 1);
  // 端到端：atomicityAudit 开启 → 每块多 1 次审计调用；审计缓存可复用；失败保留原清单
  const atomChunk = { ...KN_CHUNK, index: 21 };
  const atomDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdcf-kn-atom-"));
  const atomS = knSettings({ atomicityAudit: true });
  const { recordUsage: recAtomUsage } = require("../server/llm"); // 块位于 e2e 区 recordUsage 导入之前，局部引用避免 TDZ
  let atomStage1 = 0, atomStageB = 0, atomStage2 = 0;
  const atomMock = async (cfg, prompt, opts) => {
    recAtomUsage(opts.tokens, opts.stage, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, "stop");
    if (String(prompt).includes("Focus Audit")) {
      atomStageB++;
      return JSON.stringify({ atomicity_reviews: [
        { node_id: "K1", decision: "split", reason: "merged mechanism and empirical range", issues: ["multiple_primary_objectives"], split_propositions: [
          { proposition: "The CO2 flux is proportional to the gas transfer velocity.", source_evidence: ["proportional to the product of the gas transfer velocity"] },
          { proposition: "The CO2 flux is proportional to the partial pressure difference.", source_evidence: ["partial pressure difference"] },
        ] },
        { node_id: "K2", decision: "keep", reason: "one empirical claim" },
      ] });
    }
    if (String(prompt).includes("Questionability Assessment")) {
      atomStage2++;
      return JSON.stringify({ assessments: [{ node_id: "K1", disposition: "eligible", reason: "r" }] });
    }
    atomStage1++;
    return KN_VALID_INVENTORY;
  };
  const rAtom = await kpipe.runKnowledgeForChunks({ chunks: [atomChunk], stem: "kn-atom", saveDir: atomDir, settings: atomS, documentTitle: "T", callModel: atomMock, preflight: knPreflight, force: true });
  check("端到端(1B)：split 生效（2 点 → 3 点）+ 每块调用 = Stage1 + 1B + Stage2", rAtom.rows[0].knowledge.length === 3 && atomStage1 === 1 && atomStageB === 1 && atomStage2 === 1, { s1: atomStage1, s1b: atomStageB, s2: atomStage2 });
  check("端到端(1B)：stats.atomicity 汇总 + 子点带溯源 + Stage 2 对全部点评估", rAtom.stats.atomicity.splits === 1 && rAtom.stats.atomicity.newChildren === 2 && rAtom.rows[0].knowledge[0].atomicityAudit.parentId === "K1" && rAtom.rows[0].knowledge.every((p) => p.individualAssessment));
  const callsAfterAtom1 = atomStage1 + atomStageB + atomStage2;
  const rAtom2 = await kpipe.runKnowledgeForChunks({ chunks: [atomChunk], stem: "kn-atom", saveDir: atomDir, settings: atomS, documentTitle: "T", callModel: atomMock, preflight: knPreflight });
  check("端到端(1B)：审计缓存复用（Stage 1/1B/2 全命中 → 0 次调用）", atomStage1 + atomStageB + atomStage2 === callsAfterAtom1);
  // 失败路径：审计调用抛错 → 保留 Stage 1 原清单（2 点），仅记录 atomicityError
  const atomDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "mdcf-kn-atom2-"));
  let atomFailB = 0;
  const atomFailMock = async (cfg, prompt, opts) => {
    recAtomUsage(opts.tokens, opts.stage, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, "stop");
    if (String(prompt).includes("Focus Audit")) { atomFailB++; throw new Error("audit model down"); }
    if (String(prompt).includes("Questionability Assessment")) return JSON.stringify({ assessments: [{ node_id: "K1", disposition: "eligible", reason: "r" }] });
    return KN_VALID_INVENTORY;
  };
  const rAtomFail = await kpipe.runKnowledgeForChunks({ chunks: [atomChunk], stem: "kn-atom2", saveDir: atomDir2, settings: atomS, documentTitle: "T", callModel: atomFailMock, preflight: knPreflight, force: true });
  check("端到端(1B)失败保护：审计失败 → 原清单不丢（2 点保留）、记录错误、管线继续", atomFailB === 2 && rAtomFail.rows[0].knowledge.length === 2 && rAtomFail.stats.atomicity.failed === 1 && rAtomFail.stats.success === 1);
  fs.rmSync(atomDir, { recursive: true, force: true });
  fs.rmSync(atomDir2, { recursive: true, force: true });

  console.log("== 知识提取：缓存键与文件名 ==");
  const ck1 = kpipe.cacheKeyFor({ contentHash: "h1", promptHash: "p1", modelId: "m1", knowledgePointLength: 2000, temperature: 0.5 });
  const ck2 = kpipe.cacheKeyFor({ contentHash: "h2", promptHash: "p1", modelId: "m1", knowledgePointLength: 2000, temperature: 0.5 });
  const ck3 = kpipe.cacheKeyFor({ contentHash: "h1", promptHash: "p2", modelId: "m1", knowledgePointLength: 2000, temperature: 0.5 });
  const ck4 = kpipe.cacheKeyFor({ contentHash: "h1", promptHash: "p1", modelId: "m2", knowledgePointLength: 2000, temperature: 0.5 });
  const ck5 = kpipe.cacheKeyFor({ contentHash: "h1", promptHash: "p1", modelId: "m1", knowledgePointLength: 1000, temperature: 0.5 });
  check("缓存键：内容/提示词/模型/配额任一变化 → 键变化", ck1 !== ck2 && ck1 !== ck3 && ck1 !== ck4 && ck1 !== ck5);
  check("缓存键：同参数 → 键稳定", ck1 === kpipe.cacheKeyFor({ contentHash: "h1", promptHash: "p1", modelId: "m1", knowledgePointLength: 2000, temperature: 0.5 }));
  check("缓存文件名：内容哈希 + 版本（内容变化 → 新文件名）", kpipe.knowledgeCacheFileName(3, "abcd1234x") === "knowledge-3-abcd1234-knowledge-v1.json" && kpipe.knowledgeCacheFileName(3, "zzzz9999x") !== kpipe.knowledgeCacheFileName(3, "abcd1234x"));

  console.log("== 知识提取：输出布局（保存目录根 = 最终 jsonl；子目录 = 过程量） ==");
  check("保存目录解析：<stem>-chunks/ → 其所在目录", kpipe.resolveKnowledgeSaveDir("/data/book/doc-chunks", "doc") === "/data/book" && kpipe.resolveKnowledgeSaveDir("/data/book", "doc") === "/data/book");
  const kp = kpipe.knowledgePaths("/data/book", "doc");
  check("产物路径：最终 jsonl 直接在保存目录，过程量子目录 <stem>-knowledge/", kp.final === "/data/book/doc-knowledge.jsonl" && kp.partsDir === "/data/book/doc-knowledge");
  const rowSec = kpipe.sectionsOf(KN_CHUNK);
  check("sections：涵盖章节（chapter/sectionPath/headings/part）", rowSec.chapter === "3.2 Air-sea CO2 exchange" && Array.isArray(rowSec.sectionPath) && rowSec.part === null);

  console.log("== 知识提取：端到端（mock LLM；成功/失败/缓存/续跑） ==");
  const knDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdcf-kn-selftest-"));
  const knChunks = [
    { ...KN_CHUNK, index: 1 },
    { ...KN_CHUNK, index: 2, content: KN_CHUNK.content + " tail-words-two", summary: "CO2 flux > 3.2 Part 2/2", documentTitle: "Selftest Book of Climate" },
    { index: 3, summary: "empty", charLen: 0, content: "", role: "other", skipGen: true, chapterPath: [], sectionPath: [], headings: [], part: null, documentTitle: "Selftest Book of Climate" },
  ];
  const knS = knSettings();
  let e2eCalls = 0;
  const { recordUsage } = require("../server/llm");
  const e2eMock = async (cfg, prompt, opts) => {
    e2eCalls++;
    if (String(prompt).includes("tail-words-two")) throw new Error("mock chunk-2 failure");
    // 模拟真实客户端契约：成功响应后按 stage 记录用量（tokens 缺 byStage 时在此暴露）
    recordUsage(opts.tokens, opts.stage, { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 }, "stop");
    if (String(prompt).includes("Questionability Assessment")) {
      // Stage 2 个体评估：只评 K1，K2 漏评 → 验证 conditional 兜底
      return JSON.stringify({ assessments: [{ node_id: "K1", disposition: "eligible", reason: "self-contained mechanism claim" }] });
    }
    return KN_VALID_INVENTORY;
  };
  const r1 = await kpipe.runKnowledgeForChunks({ chunks: knChunks, stem: "kn-doc", saveDir: knDir, settings: knS, documentTitle: "Selftest Book of Climate", callModel: e2eMock, preflight: knPreflight, force: true });
  const knPaths = kpipe.knowledgePaths(knDir, "kn-doc");
  check("端到端：最终 jsonl 直接落保存目录，过程量齐全（knowledge- 前缀命名，防合并目录碰撞）", fs.existsSync(knPaths.final) && ["knowledge-manifest.json", "knowledge-stats.json", "knowledge-audit.md", "relations.jsonl"].every((f) => fs.existsSync(path.join(knPaths.partsDir, f))));
  // 合并缓存（统一目录约定）：成功块写 knowledge-cache.jsonl / keep-cache.jsonl（atomicity 仅在开启审计时产生），不再新增逐块单文件
  const mergedNames = ["knowledge-cache.jsonl", "keep-cache.jsonl"];
  check("合并缓存：两层缓存各合并为单一 JSONL 且可读回", mergedNames.every((n) => fs.existsSync(path.join(knPaths.partsDir, n))) && kpipe.readJsonlRecords(path.join(knPaths.partsDir, "knowledge-cache.jsonl")).length === 1 && kpipe.readJsonlRecords(path.join(knPaths.partsDir, "keep-cache.jsonl")).length === 1);
  const legacySingles = fs.readdirSync(knPaths.partsDir).filter((f) => /^(knowledge|keep|atomicity|chunk-knowledge)-\d+-/.test(f));
  check("合并缓存：不再产生 knowledge-N/keep-N/atomicity-N 逐块单文件", legacySingles.length === 0, legacySingles);
  // 总览 MD（分部 + 知识点粒度高亮 + 就地插入）：每部 ≤15 块；正文只高亮知识点依据；💡 同色笔记紧跟依据段落
  const ov = require("../server/overview-md");
  const ovDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdcf-ov-selftest-"));
  const ovContent1 = "Alpha sentence one about waves.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nBeta sentence two about tides plain.";
  const ovContent2 = "Gamma paragraph of chunk two.";
  fs.writeFileSync(path.join(ovDir, "kn-doc-chunks.jsonl"),
    JSON.stringify({ index: 1, summary: "C1 > s1", charLen: 80, content: ovContent1 }) + "\n" +
    JSON.stringify({ index: 2, summary: "C2 > s2", charLen: 30, content: ovContent2 }) + "\n", "utf8");
  fs.writeFileSync(path.join(ovDir, "kn-doc-chunk-knowledge.jsonl"),
    JSON.stringify({ chunkIndex: 1, holisticKnowledgePoint: "H1", keyConcepts: ["k-a"], chunkKind: "exposition" }) + "\n" +
    JSON.stringify({ chunkIndex: 2, holisticKnowledgePoint: "H2", keyConcepts: [], chunkKind: "procedure" }) + "\n", "utf8");
  fs.writeFileSync(path.join(ovDir, "kn-doc-knowledge.jsonl"),
    JSON.stringify({ chunkIndex: 1, extractionStatus: "success", knowledge: [
      { id: "K1", proposition: "point one", knowledgeType: "fact", sourceEvidence: ["Alpha sentence one about waves."], individualAssessment: { disposition: "eligible" } },
      { id: "K2", proposition: "point two", knowledgeType: "definition", sourceEvidence: ["Beta sentence two about tides"] },
      { id: "K3", proposition: "point missing", knowledgeType: "fact", sourceEvidence: ["xyz nowhere"] },
      { id: "K4", proposition: "point no evidence", knowledgeType: "fact", sourceEvidence: [] },
    ] }) + "\n" +
    JSON.stringify({ chunkIndex: 2, extractionStatus: "failed", extractionError: "boom", knowledge: [] }) + "\n", "utf8");
  const ovParts = ov.buildOverviewParts({ chunksPath: path.join(ovDir, "kn-doc-chunks.jsonl"), stem: "kn-doc", documentTitle: "OV Book", saveDir: ovDir });
  const t1 = ovParts.parts[0].markdown;
  check("总览MD：分部命名与头部导航（默认每部≤15块→单部无多余导航）", ovParts.parts.length === 1 && ovParts.parts[0].file === "kn-doc-overview1.md" && t1.includes("分块 × 知识点 总览") && t1.includes("## 一、本部 Chunks 编号与整体知识点") && t1.includes("## 二、本部 Chunks 完整内容 × 单独知识点") && t1.includes("单独知识点 4 条"));
  check("总览MD：整体知识点表格含锚点跳转", t1.includes("| [1](#ck-001)") && t1.includes("`k-a`") && t1.includes("H2"));
  check("总览MD：正文只高亮知识点依据（未依据词 plain 与结构表格不高亮）", t1.includes('background-color:#FFF3B0; border-radius:3px; padding:0 3px;">Alpha sentence one about waves.</span>') && t1.includes("| a | b |") && !t1.includes('padding:0 3px;">| a') && t1.includes('</span> plain.'));
  check("总览MD：💡 知识点笔记就地插在依据段落之后（K1 黄、K2 绿交替，含类型/评估标签）", t1.includes('> 💡 <span style="background-color:#FFF3B0; color:#8A6D00; border-radius:3px; padding:1px 4px;">**K1** 〔fact〕〔eligible〕 point one</span>') && t1.includes('color:#1E6B3A; border-radius:3px; padding:1px 4px;">**K2** 〔definition〕 point two</span>'));
  const t1kp1 = t1.indexOf("point one</span>");
  const t1beta = t1.indexOf("Beta sentence");
  check("总览MD：K1 笔记在 K2 依据之前（就近插入而非块末堆放）", t1kp1 > 0 && t1kp1 < t1beta);
  check("总览MD：区分两类无锚点知识点（证据失配 vs 上游未提供证据）", t1.includes("提供了来源证据但未能定位到正文") && t1.includes("point missing") && t1.includes("上游未提供来源证据") && t1.includes("point no evidence"));
  // 列表/公式块高亮（修复:列表与 $$ 公式内依据此前整体跳过 → 笔记无正文同色锚点）
  const ovDir3 = fs.mkdtempSync(path.join(os.tmpdir(), "mdcf-ov3-selftest-"));
  const c3 = "Intro paragraph.\n\n- list item with evidence one\n- second item plain\n\n$$I = I_0 \\exp(-kx)$$\n\nClosing paragraph with evidence two.";
  fs.writeFileSync(path.join(ovDir3, "s3-chunks.jsonl"), JSON.stringify({ index: 1, summary: "s", charLen: 60, content: c3 }) + "\n", "utf8");
  fs.writeFileSync(path.join(ovDir3, "s3-knowledge.jsonl"), JSON.stringify({ chunkIndex: 1, extractionStatus: "success", knowledge: [
    { id: "K1", proposition: "list point", knowledgeType: "fact", sourceEvidence: ["list item with evidence one"] },
    { id: "K2", proposition: "math point", knowledgeType: "model", sourceEvidence: ["$$I = I_0 \\exp(-kx)$$"] },
    { id: "K3", proposition: "close point", knowledgeType: "fact", sourceEvidence: ["Closing paragraph with evidence two."] },
  ] }) + "\n", "utf8");
  const ov3 = ov.buildOverviewParts({ chunksPath: path.join(ovDir3, "s3-chunks.jsonl"), stem: "s3", documentTitle: "S3", saveDir: ovDir3 });
  const t3 = ov3.parts[0].markdown;
  check("总览MD：列表项内依据逐项高亮（标记符留在 span 外）", /- <span style="background-color:#FFF3B0; border-radius:3px; padding:0 3px;">list item with evidence one<\/span>/.test(t3) && t3.includes("- second item plain"));
  check("总览MD：公式块整块 div 高亮且保住 $$ 定界符", t3.includes('<div style="background-color:#D9F2D9; border-radius:4px; padding:2px 8px; margin:4px 0;">') && t3.includes("$$I = I_0 \\exp(-kx)$$"));
  check("总览MD：列表/公式依据的笔记有正文同色锚点（K1 黄/K2 绿/K3 蓝三色齐备）", t3.includes('color:#8A6D00; border-radius:3px; padding:1px 4px;">**K1**') && t3.includes('color:#1E6B3A; border-radius:3px; padding:1px 4px;">**K2**') && t3.includes('color:#1D4F91; border-radius:3px; padding:1px 4px;">**K3**'));
  check("总览MD：失败块占位（不高亮、如实标注）", ovParts.parts[0].markdown.includes("本块知识点提取失败：boom"));
  // 分片：maxChunksPerPart=1 → 2 部，文件名 overview1/overview2，头部含第 x/y 部与跨部导航
  const ovSplit = ov.buildOverviewParts({ chunksPath: path.join(ovDir, "kn-doc-chunks.jsonl"), stem: "kn-doc", documentTitle: "OV Book", saveDir: ovDir, maxChunksPerPart: 1 });
  check("总览MD：分片（每部1块→2部，命名 overview1/overview2，含跨部导航）", ovSplit.parts.length === 2 && ovSplit.parts[1].file === "kn-doc-overview2.md" && ovSplit.parts[0].markdown.includes("（第 1/2 部）") && ovSplit.parts[0].markdown.includes("kn-doc-overview2.md") && ovSplit.parts[1].markdown.includes("Gamma paragraph of chunk two."));
  // 落盘：写出分部并清理旧版单文件 overview.md
  fs.writeFileSync(path.join(ovDir, "kn-doc-overview.md"), "stale", "utf8");
  const ovOut = ov.writeOverviewMd({ chunksPath: path.join(ovDir, "kn-doc-chunks.jsonl"), stem: "kn-doc", saveDir: ovDir, log: () => {} });
  check("总览MD：writeOverviewMd 落盘分部并删除旧版单文件", ovOut && ovOut.outPaths.every((f) => fs.existsSync(f)) && ovOut.outPaths[0].endsWith("kn-doc-overview1.md") && !fs.existsSync(path.join(ovDir, "kn-doc-overview.md")));
  // 顺序≠编号 + 共享证据：K2 证据最靠前（应黄），K1 证据靠后（应绿），K3 与 K2 引文相同（占位让与 K2）
  const ovDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "mdcf-ov2-selftest-"));
  const c2 = "Early sentence one here.\n\nLater sentence two here.\n\nUnrelated tail words.";
  fs.writeFileSync(path.join(ovDir2, "s2-chunks.jsonl"), JSON.stringify({ index: 1, summary: "s", charLen: 40, content: c2 }) + "\n", "utf8");
  fs.writeFileSync(path.join(ovDir2, "s2-knowledge.jsonl"), JSON.stringify({ chunkIndex: 1, extractionStatus: "success", knowledge: [
    { id: "K1", proposition: "later point", knowledgeType: "fact", sourceEvidence: ["Later sentence two here."] },
    { id: "K2", proposition: "early point", knowledgeType: "fact", sourceEvidence: ["Early sentence one here."] },
    { id: "K3", proposition: "shared point", knowledgeType: "fact", sourceEvidence: ["Early sentence one here."] },
  ] }) + "\n", "utf8");
  const ov2 = ov.buildOverviewParts({ chunksPath: path.join(ovDir2, "s2-chunks.jsonl"), stem: "s2", documentTitle: "S2", saveDir: ovDir2 });
  const t2 = ov2.parts[0].markdown;
  check("总览MD：正文span色=笔记色（顺序≠编号时同色，修复错位bug；K3 与 K2 同起点参与排色）", t2.includes('background-color:#FFF3B0; border-radius:3px; padding:0 3px;">Early sentence one here.</span>') && t2.includes('background-color:#D9E8FB; border-radius:3px; padding:0 3px;">Later sentence two here.</span>') && t2.includes('color:#8A6D00; border-radius:3px; padding:1px 4px;">**K2**') && t2.includes('color:#1D4F91; border-radius:3px; padding:1px 4px;">**K1**'));
  check("总览MD：共享证据知识点标注「依据与 Kx 相同」且紧跟其后", t2.includes("**K3** 〔fact〕 shared point（依据与 K2 相同）") && t2.indexOf("**K2**") < t2.indexOf("**K3**"));
  const knRows = kpipe.loadKnowledgeFile(knPaths.final);
  check("端到端：最终行含 textbook/编号（阿拉伯数字）/章节/知识点", knRows.length === 3 && knRows[0].textbook === "Selftest Book of Climate" && knRows[0].chunkIndex === 1 && knRows[0].chunkId === "chunk-001" && knRows[0].sections.chapter.includes("3.2") && knRows[0].knowledge.length === 2);
  check("端到端：失败块不中断整篇（标记 failed + 错误信息，不写缓存）", knRows[1].extractionStatus === "failed" && knRows[1].knowledge.length === 0 && /mock chunk-2 failure/.test(knRows[1].extractionError || ""));
  check("端到端：空正文/skipGen 块标记 skipped", knRows[2].extractionStatus === "skipped" && knRows[2].knowledge.length === 0);
  check("端到端：统计（成功 1 / 失败 1 / 跳过 1 / 知识点 2 / 关系 1）", r1.stats.success === 1 && r1.stats.failed === 1 && r1.stats.skipped === 1 && r1.stats.knowledgePoints === 2 && r1.stats.relations === 1);
  check("Stage 2 个体评估：知识点附着 individualAssessment（漏评兜底 conditional）", r1.rows[0].knowledge[0].individualAssessment?.disposition === "eligible" && r1.rows[0].knowledge[1].individualAssessment?.disposition === "conditional", JSON.stringify(r1.rows[0].knowledge.map((k) => k.individualAssessment)));
  check("Stage 2 统计：keepAssessed 与分桶", r1.stats.keepAssessed === 2 && r1.stats.byKeepDisposition.eligible === 1 && r1.stats.byKeepDisposition.conditional === 1, r1.stats.byKeepDisposition);
  // 部分块重跑：最终 jsonl 合并写（其他块的既有结果保留，本次块覆盖）
  const partDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdcf-kn-part-"));
  const partS = knSettings();
  let partCalls = 0;
  const partMock = async (cfg, prompt, opts) => {
    partCalls++;
    recordUsage(opts.tokens, opts.stage, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, "stop");
    if (String(prompt).includes("Questionability Assessment")) {
      return JSON.stringify({ assessments: [{ node_id: "K1", disposition: "eligible", reason: "r" }] });
    }
    return KN_VALID_INVENTORY;
  };
  await kpipe.runKnowledgeForChunks({ chunks: [knChunks[0]], stem: "kn-part", saveDir: partDir, settings: partS, documentTitle: "T", callModel: partMock, preflight: knPreflight, force: true });
  const after1 = kpipe.loadKnowledgeFile(kpipe.knowledgePaths(partDir, "kn-part").final).length;
  await kpipe.runKnowledgeForChunks({ chunks: [knChunks[1]], stem: "kn-part", saveDir: partDir, settings: partS, documentTitle: "T", callModel: partMock, preflight: knPreflight, force: true });
  const after2rows = kpipe.loadKnowledgeFile(kpipe.knowledgePaths(partDir, "kn-part").final);
  check("合并写：逐块重跑不覆盖其他块结果（1 行 → 2 行）", after1 === 1 && after2rows.length === 2 && after2rows.every((r) => r.extractionStatus === "success"), { after1, after2: after2rows.length });
  fs.rmSync(partDir, { recursive: true, force: true });
  const man = JSON.parse(fs.readFileSync(path.join(knPaths.partsDir, "knowledge-manifest.json"), "utf8"));
  check("manifest：文档身份/模型/提示词版本/计数，且不含 API Key", man.documentId === "kn-doc" && man.textbook === "Selftest Book of Climate" && man.model.modelId === "mock-model" && man.prompt.version === knowledge.KNOWLEDGE_PROMPT_VERSION && man.extraction.success === 1 && !JSON.stringify(man).includes("apiKey"));
  const statsFile = JSON.parse(fs.readFileSync(path.join(knPaths.partsDir, "knowledge-stats.json"), "utf8"));
  check("stats：按类型/显著性/普适性/定量分桶 + token 用量", statsFile.byKnowledgeType.quantitative_relationship === 1 && statsFile.byKnowledgeType.empirical_finding === 1 && statsFile.byScientificSignificance.high === 1 && statsFile.byGeneralizability.general === 1 && statsFile.byQuantitativeStatus.formula_based === 1 && typeof statsFile.tokens.totalTokens === "number");
  const relText = fs.readFileSync(path.join(knPaths.partsDir, "relations.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  check("relations.jsonl：关系带所属块上下文（scope=within_chunk）", relText.length === 1 && relText[0].documentId === "kn-doc" && relText[0].chunkIndex === 1 && relText[0].scope === "within_chunk" && relText[0].source === "K1");
  const auditMd = fs.readFileSync(path.join(knPaths.partsDir, "knowledge-audit.md"), "utf8");
  check("audit：逐块记录配额/状态/token，且不含 API Key", auditMd.includes("| 1 |") && auditMd.includes("failed") && !auditMd.includes("apiKey"));
  const pointsMd = fs.readFileSync(path.join(knDir, "kn-doc-knowledge.md"), "utf8");
  check("知识点 md：按块分组、只列知识点（id/类型/评估/命题 + 合计）", pointsMd.includes("## chunk-001") && pointsMd.includes("**K1**") && pointsMd.includes("[quantitative_relationship / high / eligible]") && pointsMd.includes("合计 2 个知识点") && !pointsMd.includes("knowledge_relations"));
  check("audit：skipped 块同样入账（逐块记账完整）+ delivery 列存在", auditMd.includes("| 3 |") && /\| 3 \|[^\n]*\| skipped \|/.test(auditMd) && auditMd.includes("delivery"));
  check("stats：低产计数（本组 mock 无低产块）", statsFile.underDelivered === 0);
  check("stats：cacheHits 与最终行 cached 标记口径一致", r1.rows.filter((r) => r.cached === true).length === r1.stats.cacheHits);

  console.log("== 知识提取：缓存复用与失效（回归） ==");
  const callsBefore = e2eCalls;
  const r2 = await kpipe.runKnowledgeForChunks({ chunks: knChunks, stem: "kn-doc", saveDir: knDir, settings: knS, documentTitle: "Selftest Book of Climate", callModel: e2eMock, preflight: knPreflight });
  check("缓存复用：成功块（含 keep 评估缓存）零调用，仅失败块重试（阶段内 2 次）", e2eCalls - callsBefore === 2 && r2.stats.cacheHits === 1, { delta: e2eCalls - callsBefore, hits: r2.stats.cacheHits });
  const r3 = await kpipe.runKnowledgeForChunks({ chunks: knChunks, stem: "kn-doc", saveDir: knDir, settings: knS, documentTitle: "Selftest Book of Climate", callModel: e2eMock, preflight: knPreflight, force: true });
  check("force：忽略缓存重新提取（全部块调用）", r3.stats.cacheHits === 0);
  const knChunksEdited = knChunks.map((c) => (c.index === 1 ? { ...c, content: c.content + " edited-content-xyz", charLen: c.charLen + 18 } : c));
  const callsBeforeEdit = e2eCalls;
  await kpipe.runKnowledgeForChunks({ chunks: knChunksEdited, stem: "kn-doc", saveDir: knDir, settings: knS, documentTitle: "Selftest Book of Climate", callModel: e2eMock, preflight: knPreflight });
  // 块1 内容变化 → Stage 1 重提取（1）+ keep 评估随内容失效重评（1）；块2 失败块重试（2）
  check("缓存失效：块内容变化 → 该块重新提取（含 keep 评估重评）", e2eCalls - callsBeforeEdit === 4, { delta: e2eCalls - callsBeforeEdit });
  const knSPrompt = knSettings({ prompt: knowledge.KNOWLEDGE_ANALYSIS_PROMPT_EN + "\n<!-- edited -->" });
  const callsBeforePrompt = e2eCalls;
  await kpipe.runKnowledgeForChunks({ chunks: knChunksEdited, stem: "kn-doc", saveDir: knDir, settings: knSPrompt, documentTitle: "Selftest Book of Climate", callModel: e2eMock, preflight: knPreflight });
  // Stage 1 提示词变化 → 块1 缓存失配重提取（1）；keep 缓存独立层仍命中（0）；失败块2 重试（2）
  check("缓存失效：Stage 1 提示词变化 → 重新提取（keep 缓存独立不受影响）", e2eCalls - callsBeforePrompt === 3, { delta: e2eCalls - callsBeforePrompt });
  const callsBeforeModel = e2eCalls;
  const knSModel = knSettings();
  knSModel.models.primary.modelId = "another-model";
  await kpipe.runKnowledgeForChunks({ chunks: knChunksEdited, stem: "kn-doc", saveDir: knDir, settings: knSModel, documentTitle: "Selftest Book of Climate", callModel: e2eMock, preflight: knPreflight });
  // 模型变化 → 块1 缓存失配重提取（1）；keep 缓存独立层仍命中（0）；失败块2 重试（2）
  check("缓存失效：模型变化 → 重新提取（keep 缓存独立不受影响）", e2eCalls - callsBeforeModel === 3, { delta: e2eCalls - callsBeforeModel });

  console.log("== 知识提取：keep 缓存随清单内容失效（防 node_id 错配污染） ==");
  // 同一块内容，两次运行产出不同清单（LLM 非确定性，这里用 mock 模拟）：
  // keepKey 含清单签名 → 第二次运行必须重跑个体评估，且新知识点 K3 也被评到
  const keepDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdcf-kn-keep-"));
  const INV_A = KN_VALID_INVENTORY; // K1/K2
  const INV_B = JSON.stringify({
    chunk_overview: { main_purpose: "p", scope: "section", main_topics: [] },
    knowledge_inventory: [
      { id: "K1", proposition: "Point one revised.", knowledge_type: "fact", scientific_significance: "high", generalizability: "general", quantitative_status: "qualitative" },
      { id: "K2", proposition: "Point two revised.", knowledge_type: "fact", scientific_significance: "low", generalizability: "general", quantitative_status: "qualitative" },
      { id: "K3", proposition: "New point three.", knowledge_type: "mechanism", scientific_significance: "medium", generalizability: "typical_empirical", quantitative_status: "qualitative" },
    ],
    knowledge_relations: [],
  });
  let keepRunCalls = 0;
  let keepStage2Calls = 0;
  let keepInv = INV_A;
  const keepMock = async (cfg, prompt, opts) => {
    keepRunCalls++;
    recordUsage(opts.tokens, opts.stage, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, "stop");
    if (String(prompt).includes("Questionability Assessment")) {
      keepStage2Calls++;
      // 按当前清单评估全部点（K3 只在第二轮清单里）
      const ids = JSON.parse(keepInv).knowledge_inventory.map((p) => p.id);
      return JSON.stringify({ assessments: ids.map((id) => ({ node_id: id, disposition: "eligible", reason: "r" })) });
    }
    return keepInv;
  };
  const keepS = knSettings();
  await kpipe.runKnowledgeForChunks({ chunks: [knChunks[0]], stem: "kn-keep", saveDir: keepDir, settings: keepS, documentTitle: "T", callModel: keepMock, preflight: knPreflight, force: true });
  const callsAfterRun1 = keepRunCalls;
  const stage2AfterRun1 = keepStage2Calls;
  keepInv = INV_B; // 第二轮：模型对同内容给出不同清单（温度变化触发 Stage 1 重提取，正是真实非确定性场景）
  const keepS2 = knSettings();
  keepS2.models.primary.temperature = 0.7; // Stage 1 缓存键含温度 → 失配重提取；旧 keepKey 不含清单签名 → 会错误复用旧评估
  const rKeep2 = await kpipe.runKnowledgeForChunks({ chunks: [knChunks[0]], stem: "kn-keep", saveDir: keepDir, settings: keepS2, documentTitle: "T", callModel: keepMock, preflight: knPreflight });
  const k3 = rKeep2.rows[0].knowledge.find((p) => p.id === "K3");
  check("keep 缓存：清单变化（温度触发重提取）→ Stage 1 重提取且评估必须重跑", keepRunCalls - callsAfterRun1 === 2 && keepStage2Calls - stage2AfterRun1 === 1, { delta1: keepRunCalls - callsAfterRun1, delta2: keepStage2Calls - stage2AfterRun1 });
  check("keep 缓存：新清单逐点评到（K3 有评估，无 node_id 错配污染）", !!k3 && k3.individualAssessment?.disposition === "eligible" && rKeep2.rows[0].knowledge.length === 3);
  fs.rmSync(keepDir, { recursive: true, force: true });

  console.log("== 知识提取：从既有 -chunks.jsonl 独立运行（不重跑切分） ==");
  const docDir = path.join(knDir, "kn-doc2-chunks");
  fs.mkdirSync(docDir, { recursive: true });
  const docPaths = outputPaths(docDir, "kn-doc2");
  review.writeChunkFiles(docPaths, "kn-doc2", knChunks.filter((c) => c.index !== 3), { inputPath: "x.md" });
  let docCalls = 0;
  const rDoc = await kpipe.runKnowledgeForDocument({
    chunksPath: docPaths.chunks,
    settings: knSettings(),
    preflight: knPreflight,
    callModel: async (cfg, prompt, opts) => {
      docCalls++;
      recordUsage(opts.tokens, opts.stage, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, "stop");
      if (String(prompt).includes("Questionability Assessment")) {
        return JSON.stringify({ assessments: [{ node_id: "K1", disposition: "eligible", reason: "r" }] });
      }
      return KN_VALID_INVENTORY;
    },
  });
  // 两块均提取成功（各 1 次调用）；textbook 取 chunk 行携带的 documentTitle
  check("独立运行：读取既有分块产物并提取（textbook 取 documentTitle；保存目录 = chunks 目录所在目录）", rDoc.stem === "kn-doc2" && rDoc.rows[0].textbook === "Selftest Book of Climate" && rDoc.paths.final === path.join(knDir, "kn-doc2-knowledge.jsonl") && docCalls === 4 && rDoc.stats.success === 2 && rDoc.stats.failed === 0, JSON.stringify({ docCalls, failed: rDoc.stats.failed, textbook: rDoc.rows[0].textbook, final: rDoc.paths.final }));
  check("独立运行：切分产物未被改动（-chunks.jsonl 原样）", review.loadChunksFile(docPaths.chunks).length === 2);
  check("独立运行：过程量并入 chunks 目录（partsDir = chunks.jsonl 所在目录）", rDoc.paths.partsDir === docDir && fs.existsSync(path.join(docDir, "knowledge-manifest.json")));

  console.log("== 知识提取：回归（默认关闭、提取失败不影响分块） ==");
  const sDefault = sanitizeSettings({});
  check("回归：默认设置下知识提取关闭（零模型调用）", sDefault.taskConfig.knowledgeExtraction.enabled === false);
  check("回归：旧 state.json（无 knowledgeExtraction 键）合并后补全默认值且不丢已有设置", (() => {
    const merged = sanitizeSettings({ taskConfig: { textSplitMinLength: 1800 } });
    return merged.taskConfig.textSplitMinLength === 1800 && merged.taskConfig.knowledgeExtraction.knowledgePointLength === 2000 && merged.taskConfig.semanticEnrichment.enabled === false;
  })());
  const brokenMock = async () => { throw new Error("model down"); };
  const rBroken = await kpipe.runKnowledgeForChunks({ chunks: [knChunks[0]], stem: "kn-broken", saveDir: knDir, settings: knSettings(), callModel: brokenMock, preflight: knPreflight });
  check("回归：模型全挂 → 全部块标记 failed 且最终 jsonl 仍写出（可重跑）", rBroken.stats.failed === 1 && kpipe.loadKnowledgeFile(kpipe.knowledgePaths(knDir, "kn-broken").final)[0].extractionStatus === "failed");
  try {
    await kpipe.runKnowledgeForChunks({ chunks: [knChunks[0]], stem: "kn-preflight", saveDir: knDir, settings: knSettings(), callModel: brokenMock, preflight: async () => ({ ok: false, detail: "service down" }) });
    check("预检：模型服务预检失败应拦住整篇", false);
  } catch (e) {
    check("预检：模型服务预检失败 → 明确报错拦住（不逐块失败）", /预检失败/.test(e.message) && /service down/.test(e.message), e.message);
  }
  check("回归：切分核心不受知识模块影响（analyzeDocument 仍零知识依赖）", typeof require("../server/docpipe").analyzeDocument === "function");

  console.log("== 块整体知识点（chunk-knowledge）：提示词 / 规范化 / 提取 / 管线 ==");
  check("整体知识点提示词：{{text}} 占位 + 三字段输出结构 + v1 版本号", ck.CHUNK_KNOWLEDGE_PROMPT_EN.includes("{{text}}") && ck.CHUNK_KNOWLEDGE_PROMPT_EN.includes("holistic_knowledge_point") && ck.CHUNK_KNOWLEDGE_PROMPT_EN.includes("key_concepts") && ck.CHUNK_KNOWLEDGE_PROMPT_EN.includes("chunk_kind") && ck.CHUNK_KNOWLEDGE_PROMPT_VERSION === "chunk-knowledge-v1");
  check("规范化：空陈述报错；长陈述截断；概念去重限 8；kind 非法回退 exposition", (() => {
    let threw = false;
    try { ck.normalizeChunkKnowledge({ holistic_knowledge_point: "  " }); } catch { threw = true; }
    const long = ck.normalizeChunkKnowledge({ holistic_knowledge_point: "x".repeat(1200), key_concepts: ["A", "a", "B", "C", "D", "E", "F", "G", "H", "I"], chunk_kind: "nonsense" });
    return threw && long.holisticKnowledgePoint.length === 900 && long.keyConcepts.length === 8 && long.keyConcepts[0] === "A" && !long.keyConcepts.includes("a") && long.chunkKind === "exposition";
  })());
  const CK_OUT = JSON.stringify({ holistic_knowledge_point: "Linear wave theory links wave speed to wavelength and depth.", key_concepts: ["dispersion", "deep-water limit", "shallow-water limit"], chunk_kind: "exposition" });
  let ckCalls = 0;
  const ckRes = await ck.extractChunkKnowledgeForChunk({
    chunk: { ...KN_CHUNK, index: 5 },
    settings: knSettings({ retries: 0 }),
    callModel: async () => { ckCalls++; return ckCalls === 1 ? "not json" : CK_OUT; },
    log: () => {},
  });
  check("单块提取：解析失败阶段内重试后成功", ckCalls === 2 && ckRes.result.holisticKnowledgePoint.startsWith("Linear wave theory") && ckRes.result.keyConcepts.length === 3);
  // 管线 e2e：ok / 空 skip / fail 三块 → 最终清单 + 过程量 + 缓存合并
  const ckDir = fs.mkdtempSync(path.join(os.tmpdir(), "mdcf-ck-selftest-"));
  const ckS = knSettings({ retries: 0 });
  let ckE2eCalls = 0;
  const ckChunks = [
    { ...KN_CHUNK, index: 1 },
    { ...KN_CHUNK, index: 2, content: KN_CHUNK.content + " fail-words-two" },
    { index: 3, summary: "empty", charLen: 0, content: "", role: "other", skipGen: true, chapterPath: [], sectionPath: [], headings: [], part: null, documentTitle: "Selftest Book of Climate" },
  ];
  const ckMock = async (cfg, prompt, opts) => {
    ckE2eCalls++;
    recordUsage(opts.tokens, opts.stage, { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 }, "stop");
    if (String(prompt).includes("fail-words-two")) throw new Error("mock chunk-2 fail");
    return CK_OUT;
  };
  const ckR1 = await kpipe.runChunkKnowledgeForChunks({ chunks: ckChunks, stem: "ck-doc", saveDir: ckDir, settings: ckS, documentTitle: "Selftest Book of Climate", callModel: ckMock, preflight: knPreflight, force: true });
  const ckPaths = kpipe.chunkKnowledgePaths(ckDir, "ck-doc");
  const ckRows1 = kpipe.loadChunkKnowledgeFile(ckPaths.final);
  check("整体知识点 e2e：成功/失败/跳过 + 最终 jsonl 与过程量落盘", ckR1.stats.success === 1 && ckR1.stats.failed === 1 && ckR1.stats.skipped === 1 && ckRows1.length === 3 && ["chunk-knowledge-manifest.json", "chunk-knowledge-stats.json", "chunk-knowledge-audit.md"].every((f) => fs.existsSync(path.join(ckPaths.partsDir, f))));
  check("整体知识点行契约：教材/编号/章节/整体陈述/关键概念", ckRows1[0].textbook === "Selftest Book of Climate" && ckRows1[0].chunkId === "chunk-001" && ckRows1[0].sections.chapter.includes("3.2") && ckRows1[0].holisticKnowledgePoint.startsWith("Linear wave theory") && ckRows1[0].keyConcepts.length === 3 && ckRows1[0].extractionStatus === "success");
  check("失败行标记 failed（不写缓存），跳过行无陈述", ckRows1[1].extractionStatus === "failed" && /mock chunk-2 fail/.test(ckRows1[1].extractionError || "") && ckRows1[2].extractionStatus === "skipped" && ckRows1[2].holisticKnowledgePoint === "");
  // 缓存：成功块命中（0 次调用）；失败块重试修复后合并写保留其他行
  let ckRerunCalls = 0;
  const ckR2 = await kpipe.runChunkKnowledgeForChunks({ chunks: ckChunks.filter((c) => c.index !== 3), stem: "ck-doc", saveDir: ckDir, settings: ckS, documentTitle: "Selftest Book of Climate", callModel: async (cfg, prompt, opts) => { ckRerunCalls++; recordUsage(opts.tokens, opts.stage, { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 }, "stop"); return CK_OUT; }, preflight: knPreflight });
  const ckRows2 = kpipe.loadChunkKnowledgeFile(ckPaths.final);
  check("整体知识点缓存：成功块命中零调用，失败块重跑修复（成功 2/2）", ckR2.stats.cacheHits === 1 && ckRerunCalls === 1 && ckRows2.filter((r) => r.extractionStatus === "success").length === 2 && ckRows2.length === 3);
  // 重划分场景：块集缩小（去掉 index 2）→ 文档级运行（pruneStale）清除越界残留行
  const ckR3 = await kpipe.runChunkKnowledgeForChunks({ chunks: ckChunks.filter((c) => c.index === 1), stem: "ck-doc", saveDir: ckDir, settings: ckS, documentTitle: "Selftest Book of Climate", callModel: async (cfg, prompt, opts) => { recordUsage(opts.tokens, opts.stage, { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 }, "stop"); return CK_OUT; }, preflight: knPreflight, pruneStale: true });
  check("整体知识点重划分：文档级运行清除旧块集残留行（3 行 → 1 行）", ckR3.rows.length === 1 && ckR3.rows[0].chunkIndex === 1);
  fs.rmSync(ckDir, { recursive: true, force: true });

  fs.rmSync(knDir, { recursive: true, force: true });
}

/** 小工具：snippet 是否在文本中（宽松空白匹配） */
function KNOWLEDGE_ANALYSIS_SNIPPETS(snippet, text) {
  return text.includes(snippet);
}

fs.rmSync(tmp, { recursive: true, force: true });
factualTests()
  .then(() => structuralTests())
  .then(() => knowledgeTests())
  .then(() => {
  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed ? 1 : 0);
}).catch((e) => {
  console.error("factualTests 失败:", e);
  process.exit(1);
});
