"use strict";
/**
 * 聚焦导向提取（v3）真模型回归（规范 §14/§15）：
 * 对 Intro Oceanography 的代表性块跑 v3 提取 + focus-audit 审计，
 * 与既有产物（v2 提示词 + 原子性审计的 642 点清单）逐案例对照。
 * 输出：regression-focus-report.md（工作区根目录）。
 */
const fs = require("fs");
const path = require("path");
const {
  extractKnowledgeForChunk,
  auditAtomicityForChunk,
  applyAtomicityDecisions,
} = require("../server/knowledge");
const { loadState, sanitizeSettings } = require("../server/state");

const ROOT = path.resolve(__dirname, "..");
const TRY = "/Users/xsc/d/try/Intro Oceanography";
const CHUNKS_JSONL = path.join(TRY, "Intro Oceanography-processed-chunks", "Intro Oceanography-processed-chunks.jsonl");
const KNOWLEDGE_JSONL = path.join(TRY, "Intro Oceanography-processed-knowledge.jsonl");
const REPORT = path.join(ROOT, "regression-focus-report.md");

const CASES = [
  { chunk: 5, name: "Case A · Echo sounding & ocean-depth measurement（回声测深：原理/频率/走时/精度）" },
  { chunk: 7, name: "Case B · Ocean-atmosphere heat fluxes（bulk 公式：风应力/感热/潜热）" },
  { chunk: 34, name: "Case C · Linear surface-wave theory（色散/相速/群速/深浅水极限）" },
  { chunk: 13, name: "Case D · Boussinesq approximation（假设/后果/适用条件）" },
  { chunk: 37, name: "Case E · Multiple distinct mechanisms（浅化/折射/潮汐等多机制）" },
  { chunk: 12, name: "Case F · Empirical results & fitted parameters（地中海箱模型 + 拟合值）" },
];

const log = (m) => console.log(new Date().toTimeString().slice(0, 8), " ", m);
const esc = (s) => String(s || "").replace(/\|/g, "/");

async function main() {
  const state = loadState();
  const settings = sanitizeSettings(state.settings);
  settings.taskConfig.knowledgeExtraction.jsonMode = true;
  const model = { ...settings.models.primary, temperature: 0, maxTokens: 32768 };
  const envKey = process.env.KNOWLEDGE_API_KEY || process.env.DEEPSEEK_API_KEY;
  if (envKey) model.apiKey = envKey;

  const chunks = new Map(fs.readFileSync(CHUNKS_JSONL, "utf8").split("\n").filter(Boolean).map((l) => { const c = JSON.parse(l); return [c.index, c]; }));
  const baseRows = new Map(fs.readFileSync(KNOWLEDGE_JSONL, "utf8").split("\n").filter(Boolean).map((l) => { const r = JSON.parse(l); return [r.chunkIndex, r]; }));

  const report = [];
  report.push("# 聚焦导向提取（knowledge-analysis-v3）回归报告", "",
    `- 模型：${model.model || "primary"}（temperature 0 / maxTokens 32768 / jsonMode true）`,
    `- 基线：现行产物（v2 提示词 + 原子性审计，共 ${[...baseRows.values()].reduce((n, r) => n + (r.knowledge || []).length, 0)} 点）`, "");

  for (const cs of CASES) {
    const chunk = chunks.get(cs.chunk);
    const base = baseRows.get(cs.chunk);
    if (!chunk || !base) { log(`chunk ${cs.chunk} 缺失，跳过`); continue; }
    log(`提取 chunk ${cs.chunk}（${chunk.charLen} 字符）…`);
    const ext = await extractKnowledgeForChunk({ chunk, settings, model, log });
    const inv = ext.inventory;
    log(`审计 chunk ${cs.chunk}（${inv.points.length} 点）…`);
    const aud = await auditAtomicityForChunk({ chunk, inventory: inv, settings, model, log, jsonMode: true });
    const applied = applyAtomicityDecisions(inv, aud.reviews, { log });

    report.push(`## ${cs.name}`, "",
      `**块 ${cs.chunk}**（${chunk.charLen} 字符；${(base.sections && base.sections.chapter) || ""}）`, "",
      `| | 点数 | 命题 |`, `|---|---|---|`);
    report.push(`| 基线 v2（含原子性审计拆分） | ${(base.knowledge || []).length} | 见下 |`);
    report.push(`| 新 v3（聚焦提取） | ${inv.points.length} | 见下 |`);
    report.push(`| 新 v3 + 聚焦审计应用 | ${applied.inventory.points.length} | 审计：keep ${aud.tallies.keep} / split ${aud.tallies.split} / rewrite ${aud.tallies.rewrite} / merge ${aud.tallies.merge ?? 0} / needs_review ${aud.tallies.needs_review} |`, "");
    report.push("### 基线命题（v2）", "");
    (base.knowledge || []).forEach((p) => report.push(`- **${p.id}** [${p.knowledgeType}] ${esc(p.proposition)}`));
    report.push("", "### 新命题（v3 + 聚焦审计）", "");
    applied.inventory.points.forEach((p) => {
      const tag = p.atomicityAudit ? ` ⌈${p.atomicityAudit.decision}${p.atomicityAudit.mergedFrom ? "·并入" + p.atomicityAudit.mergedFrom.length : ""}⌉` : "";
      report.push(`- **${p.id}** [${p.knowledgeType}]${tag} ${esc(p.proposition)}`);
    });
    report.push("");
  }

  fs.writeFileSync(REPORT, report.join("\n"));
  log(`报告已写入 ${REPORT}`);
}

main().catch((e) => { console.error("[regression-focus] 失败：", e); process.exit(1); });
