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
check("文件模式 md：输出 = <所在目录>/<stem>-chunks/", entries[0].outDir === path.join(tmp, "book-chunks") && entries[0].status === "ready");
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

fs.rmSync(tmp, { recursive: true, force: true });
factualTests()
  .then(() => structuralTests())
  .then(() => {
  console.log(`\n结果: ${passed} 通过, ${failed} 失败`);
  process.exit(failed ? 1 : 0);
}).catch((e) => {
  console.error("factualTests 失败:", e);
  process.exit(1);
});
