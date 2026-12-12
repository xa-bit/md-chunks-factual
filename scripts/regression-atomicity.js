"use strict";
/**
 * Stage 1B 原子性审计真模型回归（规范 §10/§13E）：
 * A. 对 Intro Oceanography v1 清单的真实块（chunk 3/4/5/7/8）跑审计，抽样核对 keep/split/rewrite/needs_review 决策；
 * B. 规范经典例子（ ocean 方程章节引入段）分别用 v1 / v2 提示词提取 + 对 v1 结果跑审计，做旧/新对照。
 * 输出：regression-atomicity-report.md（工作区根目录）。
 */
const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");
const {
  auditAtomicityForChunk,
  applyAtomicityDecisions,
  atomicityWarningsOf,
  extractKnowledgeForChunk,
} = require("../server/knowledge");
const { loadState, sanitizeSettings } = require("../server/state");

const ROOT = path.resolve(__dirname, "..");
const TRY = "/Users/xsc/d/try/Intro Oceanography";
const CHUNKS_JSONL = path.join(TRY, "Intro Oceanography-processed-chunks", "Intro Oceanography-processed-chunks.jsonl");
const KNOWLEDGE_JSONL = path.join(TRY, "Intro Oceanography-processed-knowledge.jsonl");
const REPORT = path.join(ROOT, "regression-atomicity-report.md");

// 抽样：chunkIndex -> [点 id]（覆盖规范要求的类别）
const SAMPLES = {
  3: ["K9", "K11"],
  4: ["K5", "K10"],
  5: ["K15", "K16", "K25"],
  7: ["K7", "K11", "K17"],
  8: ["K1", "K5", "K6", "K7", "K9", "K12", "K15"],
};

// 规范经典例子原文（Intro Oceanography 第 7 章引入 + 7.1 节，line 1435-1462 区域）
const CLASSIC_TEXT = `# 7. Some Mathematics: The Equations of Motion

In this chapter I consider the response of a fluid to internal and external forces. This leads to a derivation of some of the basic equations describing ocean dynamics. In the next chapter, we will consider the influence of viscosity, and in chapter 12 we will consider the consequences of vorticity.

Fluid mechanics used in oceanography is based on Newtonian mechanics modified by our evolving understanding of turbulence. Conservation of mass, momentum, angular momentum, and energy lead to particular equations having names that hide their origins (table 7.1).

## 7.1 Dominant Forces for Ocean Dynamics

Only a few forces are important in physical oceanography: gravity, friction, and Coriolis (table 7.2). Remember that forces are vectors. They have magnitude and direction.

- *Gravity* is the dominant force. The weight of the water in the ocean produces pressure. Changes in gravity, due to the motion of sun and moon relative to earth produces tides, tidal currents, and tidal mixing in the interior of the ocean.

*Buoyancy* is the upward or downward force due to gravity acting on a parcel of water that is more or less dense than other water at its level. For example, cold air blowing over the sea cools surface waters causing them to be more dense than the water beneath. Gravity acting on the difference in density results in a force that causes the water to sink.

*Horizontal pressure gradients* are due to the varying weight of water in different regions of the ocean.

- *Friction* is the force acting on a body as it moves past another body while in contact with that body. The bodies can be parcels of water or air.

*Wind stress* is the friction due to wind blowing across the sea surface. It transfers horizontal momentum to the sea, creating currents. Wind blowing over waves on the sea surface leads to an uneven distribution of pressure over the waves. The pressure distribution transfers energy to the waves, causing them to grow into bigger waves.

- *Pseudo-forces* are apparent forces that arise from motion in curvilinear or rotating coordinate systems. For example, Newton's first law states that there is no change in motion of a body unless a resultant force acts on it. Yet a body moving at constant velocity seems to change direction when viewed from a rotating coordinate system. The change in direction is due to a pseudo-force, the Coriolis force.

*Coriolis Force* is the dominant pseudo-force influencing motion in a coordinate system fixed to the earth.`;

function v1Prompt() {
  const src = execSync("git show 43d056c:server/knowledge.js", { cwd: ROOT, encoding: "utf8" });
  const m = src.match(/const KNOWLEDGE_ANALYSIS_PROMPT_EN = `([\s\S]*?)`;\n/);
  if (!m) throw new Error("无法从 git 历史提取 v1 提示词");
  return m[1];
}

function readJsonl(p) {
  return fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

const log = (m) => console.log(new Date().toTimeString().slice(0, 8), " ", m);

async function main() {
  const state = loadState();
  const settings = sanitizeSettings(state.settings);
  const model = { ...settings.models.primary, temperature: 0, maxTokens: 32768 };
  const envKey = process.env.KNOWLEDGE_API_KEY || process.env.DEEPSEEK_API_KEY;
  if (envKey) model.apiKey = envKey;

  const chunks = new Map(readJsonl(CHUNKS_JSONL).map((c) => [c.index, c]));
  const knowRows = new Map(readJsonl(KNOWLEDGE_JSONL).map((r) => [r.chunkIndex, r]));

  const report = [];
  report.push("# Stage 1B 原子性审计回归报告", "",
    `- 模型：${model.model || model.name || "primary"}（temperature 0 / maxTokens 32768 / jsonMode true）`,
    `- 数据来源：Intro Oceanography v1 清单（${path.basename(KNOWLEDGE_JSONL)}，提示词版本 knowledge-analysis-v1）`, "");

  // ---------- Part A：真实块审计 ----------
  report.push("## A. 真实块审计抽样（v1 清单 → Stage 1B）", "",
    "| 块 | 点 | 预警 | 决策 | 理由 | 拆分子命题 |", "|---|---|---|---|---|---|");
  const detail = [];
  for (const [ciStr, ids] of Object.entries(SAMPLES)) {
    const ci = Number(ciStr);
    const chunk = chunks.get(ci);
    const row = knowRows.get(ci);
    if (!chunk || !row || row.extractionStatus !== "success") { log(`chunk ${ci} 缺失或非成功，跳过`); continue; }
    const inventory = { overview: row.chunkOverview, points: row.knowledge, relations: row.relations || [] };
    log(`审计 chunk ${ci}（${inventory.points.length} 点）…`);
    const res = await auditAtomicityForChunk({ chunk, inventory, settings, model, log, jsonMode: true });
    const applied = applyAtomicityDecisions(inventory, res.reviews, { log });
    const newByParent = new Map();
    for (const p of applied.inventory.points) {
      if (p.atomicityAudit && p.atomicityAudit.parentId) {
        const arr = newByParent.get(p.atomicityAudit.parentId) || [];
        arr.push(p);
        newByParent.set(p.atomicityAudit.parentId, arr);
      }
    }
    const reviewOf = new Map(res.reviews.map((r) => [r.node_id, r]));
    for (const id of ids) {
      const rev = reviewOf.get(id);
      const old = inventory.points.find((p) => p.id === id);
      if (!old) continue;
      const w = atomicityWarningsOf(old).join(", ") || "-";
      const decision = rev ? rev.decision : "未评审";
      const reason = (rev && rev.reason || "").replace(/\|/g, "/").slice(0, 140);
      const children = (newByParent.get(id) || []).map((p) => p.proposition.replace(/\|/g, "/").slice(0, 110));
      report.push(`| ${ci} | ${id} | ${w} | ${decision} | ${reason} | ${children.length ? children.length + " 个：见下" : "-"} |`);
      detail.push({ ci, id, old: old.proposition, warnings: w, decision, reason: rev && rev.reason || "",
        issues: rev && rev.issues || [], children });
    }
    report.push(`| ${ci} | （块合计） | | k${res.tallies.keep}/s${res.tallies.split}/r${res.tallies.rewrite}/n${res.tallies.needs_review} | | 应用后 ${applied.inventory.points.length} 点（拆分新增 ${applied.applied.newChildren}） |`);
  }
  report.push("", "### 抽样明细", "");
  for (const d of detail) {
    report.push(`#### chunk-${d.ci} ${d.id} → ${d.decision}`,
      `- 预警：${d.warnings}`, `- 原命题：${d.old}`, `- 理由：${d.reason}`);
    if (d.issues.length) report.push(`- 校验问题：${d.issues.join("; ")}`);
    d.children.forEach((c, i) => report.push(`- 子命题 ${i + 1}：${c}`));
    report.push("");
  }

  // ---------- Part B：经典例子旧 vs 新 ----------
  report.push("## B. 经典例子：v1 提取 vs v2 提取 vs v1+审计", "");
  const chunk = { index: 900, content: CLASSIC_TEXT };
  settings.taskConfig.knowledgeExtraction.jsonMode = true;
  const oldPrompt = v1Prompt();
  log("B1: v1 提示词提取经典例子…");
  const v1inv = (await extractKnowledgeForChunk({ chunk, settings, model, log, promptOverride: oldPrompt })).inventory;
  log("B2: v2 提示词提取经典例子…");
  const v2inv = (await extractKnowledgeForChunk({ chunk, settings, model, log })).inventory;
  log("B3: 对 v1 结果跑原子性审计…");
  const v1audit = await auditAtomicityForChunk({ chunk, inventory: v1inv, settings, model, log, jsonMode: true });
  const v1fixed = applyAtomicityDecisions(v1inv, v1audit.reviews, { log });

  const dumpInv = (title, inv) => {
    report.push(`### ${title}（${inv.points.length} 点）`, "");
    inv.points.forEach((p) => report.push(`- ${p.id} [${p.knowledgeType}] ${p.proposition}`));
    report.push("");
  };
  dumpInv("B1 · v1 提示词（knowledge-analysis-v1）", v1inv);
  dumpInv("B2 · v2 提示词（knowledge-analysis-v2，含 Atomicity 区块）", v2inv);
  dumpInv(`B3 · v1 提取 + Stage 1B 审计（${JSON.stringify(v1audit.tallies)}）`, v1fixed.inventory);
  const merged = v1inv.points.find((p) => /hide their origins/i.test(p.proposition));
  report.push("### 合并命题对照", "",
    `- v1 是否产出合并命题（含 “hide their origins”）：${merged ? "是" : "否"}${merged ? `（${merged.id}，见 B1）` : ""}`,
    `- 审计对合并命题的决策：${merged ? (v1audit.reviews.find((r) => r.node_id === merged.id) || {}).decision || "未评审" : "-"}`,
    `- v2 是否仍合并该两句：${v2inv.points.some((p) => /hide their origins/i.test(p.proposition)) ? "是" : "否（已拆）"}`, "");

  fs.writeFileSync(REPORT, report.join("\n"));
  log(`报告已写入 ${REPORT}`);
}

main().catch((e) => { console.error("[regression] 失败：", e); process.exit(1); });
