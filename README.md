# md-chunks-factual · 教材/陈述性文献的 Markdown 切分器（md-chunks 的 factual 专版）

md-chunks-factual 是 [md-chunks](../md-chunks) 按 research / factual 拆分后的 **factual（教材/陈述性著作）专版切分器**：
**大章硬边界 + 章内规划式划分（chapter-complete-first, plan-then-split）**的确定性切分 + 文献级符号资源 + 类型化引用回溯。
切分主体**不调用任何模型**（零 LLM）；只有可选的「语义增强」（多义符号消歧）与「科学知识提取」
（自 [chunks-q-factual](../chunks-q-factual) 迁移的 Stage 1，逐块生成科学知识清单）会在开启时调用模型，
且都只返回结构化结果、不改写正文。

分块产物（`-chunks.jsonl`）是下游 [chunks-q-factual](../chunks-q-factual) 的输入契约；文献级资源（书名、符号表、术语表…）单独落在 `-resources.json`，与块正文严格分离。
开启知识提取时，另产出 `<stem>-knowledge.jsonl`（最终知识清单：每行一个 chunk 的知识点/关系/章节覆盖）与过程量目录（逐块缓存合并为 `*-cache.jsonl`，见产物表）。

流水线位置：

```
教材 md → 【md-chunks-factual】（切分 → 可选知识提取）→ chunks-q-factual（问题生成）→ q-a（答案生成）
                                                      ↘ 知识清单下游任务（读 <stem>-knowledge.jsonl）
```

## 启动

```bash
cd md-chunks-factual && npm start     # http://localhost:3219（PORT=xxxx 可换）
npm test                              # 离线自测（不联网、不调模型）
```

设置页底部的模型区：供应商下拉自动填接口地址、扫描模型（OpenAI 兼容 `/models`）、扫描思考等级（逐候选探测 `reasoning_effort` / `thinking.type` / `enable_thinking` 写法并存为 `reasoningId`）、测试连通性。
**只有「语义增强」开启或点击「生成知识清单」时才会真正调用模型**；切分流程不需要任何模型配置。

## 处理流程（Stage 1–7）

| 阶段 | 做什么 | 实现 |
|---|---|---|
| 1 结构识别 | 识别文档标题（→ `documentTitle` 元数据）与文献级资源（符号表 / 命名示例 / 目录 / 前言 / 致谢 / 索引…），连同原文、行号、来源、状态、置信度保留 | `server/docstruct.js` |
| 2 文献级资源 | 从符号表解析全局符号注册表：一个符号允许多个定义；畸形行（缺符号 / 缺定义 / 一行多义）保守标记，不臆造关联 | `server/symbols.js` |
| 3 规划式切分 | 大章硬边界（压平 md 按多级编号顶层数字归大章）；章内按总长度规划块数 K = ceil(L/max) 均衡归组（允许跨节、小节原子），标题亲和、超长节均衡再切 Part i/N | `server/segment.js` |
| 4 可选语义增强 | 仅对「多义符号」做 LLM 消歧（默认关闭；结构化决策 / 允许弃权 / 缓存 / 限流 / 失败回退） | `server/enrich.js` |
| 5 逐块引用 | 每块只附块内真正用到的符号定义（`symbolRefs`）；类型化引用索引回溯 Eq/Sec/Fig/Table/Appendix（`premise` / `premiseRefs` / `unresolvedRefs`） | `server/refindex.js` |
| 6 完整性校验 | 章边界、标题不孤立、正文无丢失（文本按原文行切片，行号可追溯） | `server/segment.js` + 自测 |
| 7 输出 | `-chunks.jsonl` / `-chunks.md` / `-resources.json` / `-refs.json` / `-chunks-meta.json` | `server/pipeline.js`、`server/review.js` |
| 8 知识提取（独立入口）| 浏览区「生成知识清单（LLM）」按钮 / CLI 对每个最终 chunk 跑「科学内容分析与知识提取」（Stage 1，自 chunks-q-factual 迁移）→ `<stem>-knowledge.jsonl` + `<stem>-knowledge/` 过程量；**不在处理流程内自动执行**；清单已最新时跳过（0 次模型调用） | `server/knowledge.js`、`server/knowledge-pipeline.js` |

## 从 md 到 chunks（完整流程）

1. **准备输入**：用 md-clean 的清洗产物 `<stem>-processed.md`。同目录的 `<stem>-tags.json`、`<stem>-preview.html` 是附带产物：`-tags.json` 只被读取用于在浏览页展示文献类型，**不参与切分决策**；`-preview.html` 与本工具无关。
2. **选入口**：任务区选「指定 md 文件」（常规切分）。若某个目录里**已有成对**的 `<stem>-chunks.md` + `<stem>-chunks.jsonl`、想把过粗分块重切，用「文件夹扫盘」。
3. **填路径与输出目录**（都支持点「选择…」在服务端目录弹窗里挑）：
   - 每行一个 md；`-chunks.md` 产物会被过滤，不允许再作为输入。
   - 输出目录决定产物落点（`stem` = 文件名去掉扩展名，**注意 `-processed` 会保留在 stem 里**）：

     | 输入 | 输出目录 | 产物位置 |
     |---|---|---|
     | md | 留空 | 输入在 `md-clean/`（旧版 `<stem>-cleaned/`）内 → 与其同级（教材文件夹）/`md-chunks-factual/`；否则 `<md 所在目录>/md-chunks-factual/` |
     | md | 目录 `D` | `D/md-chunks-factual/` |
     | `*-chunks.jsonl` | 留空 | jsonl 所在文件夹（原地更新） |
     | `*-chunks.jsonl` | 目录 `D` | 直接写进 `D`（不再套 `<stem>-chunks/`） |

     例：`…/Physics of Climate-cleaned/Physics of Climate-processed.md` + 输出目录 `…/Physics of Climate`
     → `…/Physics of Climate/md-chunks-factual/`（统一目录约定：产物文件夹固定为项目名 `md-chunks-factual`）。
     另：兼容旧版任务目录 `<stem>-chunks/`（从目录名反解 stem）；旧产物可原位继续使用。
4. **生成任务清单**：逐条判定并在条目里显示目标目录
   - `✔ 已切分`：`<stem>-chunks.jsonl` 存在，**且**同目录 meta 的 `tool = md-chunks-factual`；
   - `○ 待处理`：输入存在但目标产物还没有，或只有 research 版/旧配置的产物；
   - `✗ 缺 md-clean 产物` / `✗ 不能作为输入`：路径不存在 / 输入是 `*-chunks.md` 或非 `.md` 文件。
   勾选「覆盖已存在分块文件」后，已切分条目也会重切。
5. **开始处理**：逐文件串行（可设逐文件间隔），支持「暂停/继续」「停止」；停止会在当前文献收尾时清理本次未完成的新产物（重划分时保留输入 jsonl 本身）。
   **处理日志带时间**：每条日志 `HH:MM:SS`（本地时区），服务端每个阶段（读取/结构识别/切分/引用/落盘）各自带时间戳；另有「队列开始 / 队列结束」与每项「本项用时」，可直接判断任务是在排队还是已完成。
6. **处理中做什么**：剥离 References → 结构识别（书名/资源）→ 规划式切分 → 逐块符号引用 → 类型化引用回溯 → 落盘（详见上表）。处理流程零模型调用；知识提取请用浏览区「生成知识清单」按钮单独执行。
7. **浏览校验**：浏览区填 md 路径 + 输出目录 →「浏览」：优先读已有 `-chunks.jsonl`（结构信息取自 meta）；没有就按当前设置即时重切。页面展示**文档结构（标题/资源/符号统计）**、思路树、块列表（章节路径 / 原文行号 / 前提 / 符号 / 未解析引用）与全文（可渲染 LaTeX）。
   注意：浏览的即时重切只写 `-chunks.jsonl` / `-chunks.md`，**不写 meta / resources / refs**，任务清单仍显示「待处理」——要正式产物请走「开始处理」。
8. **交给下游**：chunks-q-factual 读 `<stem>-chunks.jsonl` 生成问题；本工具不分配提问角度（GA）、不做角色分类（`role` 固定 `"other"`、`skipGen` 固定 `false`）。若开启了知识提取，`<stem>-knowledge.jsonl` 可直接供知识清单下游任务使用（textbook / chunk 编号 / 章节覆盖 / 知识点一个文件读全）。

## 切分语义（大章硬边界 + 章内规划式划分）

1. **大章是硬边界**：数字编号章（`1. Introduction`）、`Chapter N`、`Appendix A/B`、`第 N 章` 识别为大章；块绝不跨大章，短章宁可短也不与邻章合并。
   压平的 md（全部标题同一层级、多级编号如 `1.2.1: …`）按多级编号的**顶层数字**归大章；单数字编号（多为列表项被提升为标题）与无编号标题（Intermezzo 等）并入当前大章；`Chapter N`/`第 N 章` 式标题作前瞻边界（其后小节键变化即开新章）。
2. **章内先规划后划分**：按章内总长度 L 定最少块数 K = ceil(L / max)（每块尽量长），以均衡划分（最小化最大块）把一级小节归组——**章内允许跨小节边界**，小节保持原子不拆开；极端短尾块由此避免。
3. **章标题跟随正文**：章标题永远与本章第一段正文同块；只有标题没有正文的"空小节"并入下一个正文单元，**不单独成块、也不留在上一块块尾**。
4. **超长小节内部再切**：单个小节 > max 时段落 → 句子 → 定长兜底**均衡**切分（消除 < min 短尾）；公式/表格为原子单元；块带 `Part i/N` 标注；切分点若正好落在小标题前，标题会移到下一块开头。
5. **短块兜底**：末尾仍 < min 的块并入相邻块（≤ max、同大章内；Part 块不参与合并）。

块摘要按真实层级生成（`章 > 节`，跨节块用 `;` 连接全部小节标题）。

## 文献级资源与符号引用

- **识别范围**：`List of Symbols and Definitions` / `List of Symbols` / `Nomenclature` / `Example of Nomenclature` / `Symbols and Notation` / `Glossary` / `List of Abbreviations` / `List of Acronyms` / `Units and Constants` / `Physical Constants` / `Table of Contents` / `Preface` / `Foreword` / `Acknowledgements` / `Index`。
- **结构约束**：只有位于正文开始之前（或文末 Index/Glossary）的同名标题才是资源；章节内部的 `Introduction`、`Definitions` 不会被误删。
- **保留原始内容**：资源的标题、原文、行号范围、来源、状态、置信度写入 `-resources.json`，不进入正文块，也不生成问题。
- **全局符号注册表**：支持拉丁/希腊字母、上下标、粗体/矢量/张量/上划线记号、多字符符号（`gpm`、`mb`、`div`…）；`v`、`\mathbf{v}`、`\bar{v}` 各自独立，不合并。
- **畸形表格保守处理**：缺符号的定义、缺定义的符号、被错放到符号列的定义都单独记录为 `incomplete/ambiguous`，保留原始行供人工复核；从不臆造符号—定义关联。
- **逐块匹配（`symbolRefs`）**：只在数学环境或词边界命中（`a` 不会命中 `data` 中的子串）；多义符号按局部上下文关键词打分消歧，分不出时明确标 `ambiguous`（附候选），不静默猜测。
- 定义**只写进 `symbolRefs`**，`content` 始终是原始正文；人读版 md 单列 "Symbol references" 区。

## 类型化引用回溯

每种引用只认"真实对象"，找不到就记 `unresolvedRefs`（绝不拿正文句子冒充）：

| 类型 | 索引对象 | 找不到时 |
|---|---|---|
| Equation | 公式块 + `\tag{}`/行尾编号 + 引导句 | unresolved `equation (x) not found` |
| Figure | **题注行**（"Figure 3.1 …"，排除 "Figure 3.1 shows…" 这类正文叙述） | unresolved（正文提及不算题注） |
| Table | 题注 + 实际表格块（表头与数据行） | unresolved（正文提及不算表格） |
| Section | 编号标题 + 首句 | unresolved |
| Appendix | `Appendix A/B` 标题 + 首句 | unresolved |

命中项写入 `premise` / `premiseRefs`（兼容字段 `name`/`chunkIndex` + 新增 `type`/`label`/`status`/`source`），并受 `maxPremiseChars` 上限约束。

## 可选语义增强（LLM）

```jsonc
// settings.taskConfig.semanticEnrichment（默认关闭）
{ "enabled": false, "modelKey": "primary", "timeoutMs": 60000,
  "retries": 1, "concurrency": 2, "maxCalls": 30, "cache": true }
```

- **只做多义符号消歧**：输入符号 + 候选定义 + 局部原文；输出 `{decision:"resolved", selected_index, evidence, confidence}` 或 `{decision:"unresolved", reason}`，允许弃权。
- **绝不改写正文**：决策只影响 `symbolRefs` 的状态与选中定义。
- **控制项**：开关、超时、重试、并发、每篇调用上限；按 `prompt 版本 + 模型 + 输入哈希` 缓存（`server/.enrich-cache.json`，gitignored）。
- **日志**：`meta.enrichment` 记录每次调用的任务/符号/模型/耗时/决策/错误（**不含 API Key**）。
- **回退**：模型不可用、超时或返回不可解析时保持确定性结果（`ambiguous`），流程不中断。

## 可选科学知识提取（自 chunks-q-factual 迁移）

对每个**最终 chunk** 的正文跑一次「科学内容分析与知识提取」（Stage 1，提示词 `KNOWLEDGE_ANALYSIS_PROMPT_EN`），
产出**聚焦导向**的结构化 **Scientific Knowledge Inventory**：回答「这个块在讲哪些主要科学主题」——每个知识点 =
一个**主要科学聚焦**（核心概念/机制/过程/模型/关系/发现的简洁陈述，可综合多句、不追求命题原子化），
而非逐句命题清单。三级信息筛选（主要聚焦保留 / 必要语境选择性保留 / 支撑细节通常省略）；
定量内容提取科学含义而非完整数学表示（`formula_based` 仅在数学形式本身即聚焦时）。块概览 + 知识点
（`proposition`、`knowledge_type`、`scientific_significance`、`generalizability`、`quantitative_status`、
`independent_value` + 逐字 `source_evidence` 与精简 `key_entities/variables/processes` 锚点）+ 块内显式关系
（聚焦级连接：`source/target/relationship/relation_type/direction/evidence`）。校验规则（枚举白名单、重复 id 剔除、
证据逐字匹配过滤、悬空关系剔除）与源项目 `normalizeInventory` 完全一致。

- **独立入口（唯一 UI 按钮）**：浏览区「生成知识清单（LLM）」；处理流程零模型调用，切分产物与流程完全不变。重复保护：全部块已生成且缓存一致时立即跳过提取（0 次模型调用）；部分完成时只补缺失/失败块。
- **Stage 2 个体可问性评估**（忠实迁移自 chunks-q-factual Step 2）：`keepAssessment` 开启时（默认开），每块在提取后追加一次独立评估调用，为每个知识点判定 `eligible / conditional / exclude` + 理由，写入知识点的 `individualAssessment` 字段并在浏览界面以徽章展示（值得保留 / 需上下文 / 建议舍弃）；失败不放弃 Stage 1 结果，独立 keep 缓存层断点续跑。开启后每块调用次数 ×2。
- **Stage 1B 聚焦审计**（`atomicityAudit`，默认开）：Stage 1 与 Stage 2 之间追加一次逐点审计调用，**双向**检查聚焦质量（防过度拆分也防过度合并）；模型对每个知识点给出 `keep / split / rewrite / merge / needs_review` 决策与理由——
  - `split`：仅当命题**合并了 genuinely different 的主要聚焦**时才拆，子命题必须逐字引用原文证据，证据不足回退 `keep`；不因子句「独立可考」而拆（独立可考性不是粒度标准）；
  - `merge`：该点只是支撑细节/同一聚焦的碎片时并入 `merge_into` 指定的幸存点（幸存点带 `atomicityAudit.mergedFrom` 溯源，成员点关系自动重定向，不静默丢失）；自指/链式/未知目标自动回退 `keep`；
  - `rewrite`：聚焦选择合适但措辞/科学范围不准时替换命题，保留原命题溯源（`atomicityAudit.originalProposition`）；`needs_review` 原样保留并标记，留待人工复核；
  - 应用决策后全部知识点按块重编 `K1..Kn`，关系自动重定向，失败时原清单完整保留（1B 各层错误独立捕获，不阻塞 Stage 2）；
  - 审计前本地轻量结构预警（超长命题 / 多分分句 / 多句 / 转折对比分句，只标记不驱动拆分，随点写入 `atomicityWarnings`）；
  - 审计结果按「内容哈希 + 版本 + 清单签名」独立缓存，命中时零调用直接复用；`split` 子点继承父点全部元数据并带溯源字段（`atomicityAudit.parentId / parentProposition`）。
- **配额松散参考**：每 N 字符（`knowledgePointLength`，默认 2000）约 1 个主要聚焦，经 `{{number}}` 注入提示词，
  仅为**规模参照**——明确禁止当作下限、禁止为凑数生成更多点或拆分支撑细节；聚焦覆盖优先于数量。
- **输出布局**（保存目录 = 用户设置的输出目录）：

  ```text
  <保存目录>/
    <stem>-knowledge.jsonl      最终知识清单（每行一个 chunk：textbook / chunkIndex / sections / knowledge / relations）
    <stem>-knowledge.md         人读版知识点清单（只列知识点：按块分组，每条 = id + 类型/显著性/评估 + 命题）
    <stem>-overview1.md        总览第 1 部（每部 ≤15 块分部；知识点粒度高亮 + 💡 就地对照）
    <stem>-knowledge/           过程量子目录
        knowledge-<i>-<hash>-knowledge-v1.json   逐块提取缓存（断点续跑）
        atomicity-<i>-<hash>-focus-v1.json       逐块聚焦审计缓存（含决策与计数）
        manifest.json          文档身份 / 模型 / 提示词版本 / 计数（不含 API Key）
        extraction-stats.json  总量 / 按类型·显著性·普适性·定量分桶 / token 用量
        extraction-audit.md    逐块配额、状态、点数、delivery（ok / under N/M 低产标记）、剔除数、错误、token、耗时、缓存 hit/miss（skipped 块也入账）
        relations.jsonl        显式关系（带所属块上下文，scope=within_chunk）
  ```

- **最终 jsonl 行结构**（下游唯一入口，一个文件可读全貌）：
  `textbook`（文献标题）+ `documentId`（stem）+ `chunkIndex`（阿拉伯数字编号）/`chunkId`（`chunk-001`）+
  `sections`（涵盖章节：`chapter`/`chapterPath`/`sectionPath`/`headings`/`part`）+
  `chunkOverview` + `knowledge[]` + `relations[]` + `extractionStatus`（`success`/`failed`/`skipped`）+ `contentHash`。
  知识点为纯增量字段：`atomicityWarnings`（本地结构预警数组）、`atomicityAudit`（1B 溯源：`decision`/`reason`/`issues`/`parentId`/`parentProposition` 或 `originalProposition`）；既有字段全部保留。
- **缓存与续跑**：逐块结果按「内容哈希 + 提示词哈希 + 模型 + 配额 + 温度」缓存；任一变化自动失效重提取；
  中断后重跑直接复用已完成块；失败块不写缓存、重跑自动重试，**单块失败不影响其余块与分块产物**。
- **低产重试（under-delivered retry）**：点数低于 `max(2, ceil(配额/4))` 视为交付不足——
  含「截断 JSON 被括号修补救回且点数过低」的情形（`finish_reason=length` 的典型症状）——
  自动追加**聚焦重扫指令**重试一次（仅重扫遗漏的主要科学聚焦：不同机制/模型/方法/主要经验发现；
  明确禁止为凑数拆分支撑细节或重复已覆盖内容）；重试后仍不足则接受结果，
  但在审计表 delivery 列与 stats/manifest 的 `underDelivered` 计数中标记，便于定位低产块。
- **提示词编辑与预览**：设置页可编辑提取提示词（留空 = 内置默认）、一键恢复默认；「预览提示词模板」零 LLM，
  直接展示运行时实际使用的统一模板原文（`effectiveKnowledgePrompt`，编辑版优先），附 `{{number}}`/`{{text}}`
  占位符注入说明与注入示例；预览与执行共用同一定义，杜绝双实现漂移。
- **独立运行**：浏览区「生成知识清单」对已有分块单独提取；CLI `scripts/run-knowledge.js`；
  不重跑切分（消费 `-chunks.jsonl`），`-chunks.md` / `-chunks.jsonl` 等原有产物不被修改。

## 产物（内容纯英文）

| 文件 | 内容 |
|---|---|
| `<stem>-chunks.jsonl` | 每行：`index` / `summary` / `charLen` / `content` / `role:"other"` / `skipGen:false` / `premise` / `premiseRefs`（下游契约，保持不变）<br>新增：`documentTitle` / `chapterPath` / `sectionPath` / `headings` / `symbolRefs` / `unresolvedRefs` / `sourceRange` / `part` |
| `<stem>-chunks.md` | 人读版：逐块正文 + **Premises** / **Symbol references** / **Unresolved references** 分区；正文按原文内嵌（标题降 2 级），公式可渲染 |
| `<stem>-resources.json` | `documentTitle` + `resources[]`（标题/原文/行号/状态/置信度/父子关系）+ `symbols[]`（含多定义）+ `unresolvedSymbolRows[]` + `tables[]` + `structure.chapters[]` + `counts` |
| `<stem>-refs.json` | 参考文献快照（仅 md 切分入口写；重划分保留原文件） |
| `<stem>-chunks-meta.json` | 运行元数据：`tool` / `version` / `stem` / `input` / `outDir` / `docProfile` / `logicTree` / `taskConfig` / `documentTitle` / `resources`（摘要） / `structure`（章节） / `enrichment`（调用日志） / `counts` / `files`；重划分另含 `rechunkOf` / `before` |
| `<stem>-knowledge.jsonl` | 可选知识提取最终产物：每行一个 chunk 的知识清单（`textbook` / `chunkIndex` / `sections` / `knowledge[]` / `relations[]` / `extractionStatus`） |
| `<stem>-knowledge.md` | 可选知识提取人读版：全部知识点按块分组（块号 + 涵盖章节），每条 = id + 类型/显著性/评估结论 + 命题；不含关系与过程信息 |
| `<stem>-overview1.md`, `<stem>-overview2.md`, … | **总览（汇总信息文件，自动分部：每部 ≤15 块，防预览卡顿；头部含跨部导航）**：每部两节——一、本部 Chunks 编号 × 整体知识点（表格，编号可锚点跳转）；二、本部 Chunks 完整内容 × 单独知识点就地对照。高亮为**知识点粒度**：正文仅高亮知识点依赖的原文依据（`sourceEvidence` 精确/空白归一化定位；未依据部分保持原样；依据落在**列表**时逐项高亮、落在 **$$ 公式块**时整块 div 高亮（KaTeX/MathJax 定界符不受影响）、落在表格/标题时不高亮并在该知识点笔记如实呈现），每个知识点循环 8 色（块内按出现顺序交替），依据展示完全后立即以 💡 同色引用行**就地**插在依据段落之后（非块末堆放；正文高亮色与笔记色严格同源——按知识点首次出现顺序循环 8 色；引文与先前知识点完全相同时笔记标注「依据与 Kx 相同」）；无法定位或未提供依据的知识点收进块末并标注。知识提取与整体知识点每轮完成后自动重渲；缺哪个知识文件即降级生成；CLI 可手动重出：`node scripts/export-overview.js <stem>-chunks.jsonl` |
| `<stem>-knowledge/`（或与 chunks 产物合并的目录） | 可选知识提取过程量：**合并缓存 `knowledge-cache.jsonl` / `keep-cache.jsonl` / `atomicity-cache.jsonl` / `chunk-knowledge-cache.jsonl`**（逐块缓存按 `缓存键:块号` 复合键合并为单一 JSONL，不再产生 `knowledge-N-*.json` 等逐块单文件；旧单文件只读兼容）/ `knowledge-manifest.json` / `knowledge-stats.json` / `knowledge-audit.md` / `relations.jsonl` |

`charLen` 只度量**原始块正文**，不含前提、符号定义等补充区；`content` 只含原文，符号定义与引用信息全部在独立字段。

## 兼容性

- 下游 chunks-q-factual 依赖的字段（`index`/`summary`/`charLen`/`content`/`role`/`skipGen`/`premise`/`premiseRefs`）**名称与语义不变**，新增字段为纯增量，旧代码忽略即可。
- 知识提取为**纯增量可选功能**：不改变 `-chunks.jsonl` / `-chunks.md` 等既有产物，不修改切分设置，默认关闭时零模型调用；提取失败只影响 `<stem>-knowledge.jsonl` 中对应块的状态标记，分块产物照常有效。
- `premiseRefs` 仍含 `name` 与 `chunkIndex`；`chunkIndex` 为引用对象所在块号（找不到所属块时为 `null`，此时凭 `source.lineRange` 定位）。
- 行号 `sourceRange` 为原始 md 的 1 基行号，便于人工核对；`-resources.json` 的 `lineRange` 同一坐标。

## 设置项速查

| 设置 | 作用 |
|---|---|
| 切分最小 / 最大长度 | min = 均衡下限与短块合并线；max = 单块硬上限（章内规划块数 K = ceil(L/max)），详见「切分语义」 |
| 上下文 tokens、预留输出 tokens、每 N 字符 1 问、字符/token | 「按上下文自动计算切分长度」的输入（另有 chunks-q 8192 tokens 硬顶） |
| 前提回溯 / 前提包上限 | 类型化引用回溯开关；每块前提字符上限（0 或关 = 不生成前提） |
| 语义增强 / 增强调用上限 | 可选 LLM 多义符号消歧；默认关闭（关闭时零模型调用） |
| 知识提取生成入口 | 浏览区「生成知识清单（LLM）」按钮（唯一 UI 入口；CLI：`run-knowledge.js` / `run-files.js --knowledge`）；清单已最新时自动跳过（0 次模型调用） |
| 个体可问性评估（Stage 2） | `keepAssessment`（默认开）：每块额外 1 次调用，逐知识点 eligible/conditional/exclude + 理由 → `individualAssessment` 字段；失败不放弃提取结果 |
| 聚焦审计（Stage 1B） | `atomicityAudit`（默认开）：Stage 1 与 2 之间每块额外 1 次调用，keep/split/rewrite/merge/needs_review 逐点决策，双向防过度拆分/过度合并；split 需逐字证据否则回退 keep；merge 并入幸存点并带 mergedFrom 溯源；决策后全块重编 ID、关系重定向；结果独立缓存；统计与审计表 `atom (k/s/r/m/n)` 列同步 |
| 知识提取配额 / 并发 / 重试 / 超时 / 缓存 | 每 N 字符约 1 知识点（软引导）；并发块数；每块重试次数；单次调用超时；逐块缓存开关 |
| 仅切分前 N 块 | 调试用（0 = 全部） |
| 逐文件间隔 | 批量处理时两篇之间的等待秒数 |
| 覆盖已存在分块文件 | 已切分的条目也重切 |

## CLI

```bash
node scripts/run-files.js <md 或 -chunks.jsonl...> --out <输出目录> [--force] [--limit N] [--knowledge] [--knowledge-point-length N]
node scripts/run-knowledge.js <stem>-chunks.jsonl [--out <保存目录>] [--knowledge-point-length N] [--force]
npm test
```

`--out` **必填**（run-files），含义与 Web 的「输出目录」一致（md → `<out>/md-chunks-factual/`；jsonl → 直接写进 `<out>`）。其余参数沿用 `server/state.json` 里的设置，`--force` / `--limit` 仅对本次运行临时覆盖、不回写配置文件。
`--knowledge`：切分完成后逐篇执行知识提取（最终 `<stem>-knowledge.jsonl` 直接落 `--out` 目录，过程量落 `<stem>-knowledge/`）。
`run-knowledge.js`：对已有 `-chunks.jsonl` **只**跑知识提取（不重切分）；API Key 可用环境变量 `KNOWLEDGE_API_KEY` 临时注入（不落盘）。

## 端口约定（家族）

| 项目 | 端口 |
|---|---|
| md-chunks（research 切分） | 3216 |
| chunks-q（research 问题生成） | 3217 |
| chunks-q-factual（factual 问题生成） | 3218 |
| **md-chunks-factual（本工具）** | **3219** |
| q-a-factual（答案生成） | 3220 |
