# md-chunks-factual · 教材/陈述性文献的 Markdown 切分器（md-chunks 的 factual 专版）

md-chunks-factual 是 [md-chunks](../md-chunks) 按 research / factual 拆分后的 **factual（教材/陈述性著作）专版切分器**：
**章节优先（chapter-complete-first, section-complete-second）**的确定性切分 + 文献级符号资源 + 类型化引用回溯。
切分主体**不调用任何模型**（零 LLM）；只有可选的「语义增强」（多义符号消歧）会在开启时调用模型，且只返回结构化决策、不改写正文。

分块产物（`-chunks.jsonl`）是下游 [chunks-q-factual](../chunks-q-factual) 的输入契约；文献级资源（书名、符号表、术语表…）单独落在 `-resources.json`，与块正文严格分离。

流水线位置：

```
教材 md → 【md-chunks-factual】（切分）→ chunks-q-factual（问题生成）→ q-a（答案生成）
```

## 启动

```bash
cd md-chunks-factual && npm start     # http://localhost:3219（PORT=xxxx 可换）
npm test                              # 离线自测（不联网、不调模型）
```

设置页底部的模型区：供应商下拉自动填接口地址、扫描模型（OpenAI 兼容 `/models`）、扫描思考等级（逐候选探测 `reasoning_effort` / `thinking.type` / `enable_thinking` 写法并存为 `reasoningId`）、测试连通性。
**只有开启「语义增强」时才会真正调用模型**；默认关闭时切分不需要任何模型配置。

## 处理流程（Stage 1–7）

| 阶段 | 做什么 | 实现 |
|---|---|---|
| 1 结构识别 | 识别文档标题（→ `documentTitle` 元数据）与文献级资源（符号表 / 命名示例 / 目录 / 前言 / 致谢 / 索引…），连同原文、行号、来源、状态、置信度保留 | `server/docstruct.js` |
| 2 文献级资源 | 从符号表解析全局符号注册表：一个符号允许多个定义；畸形行（缺符号 / 缺定义 / 一行多义）保守标记，不臆造关联 | `server/symbols.js` |
| 3 章优先切分 | 章 / 附录为硬边界，章内以一级小节为原子单位装箱，标题亲和、超长节内部再切 Part i/N | `server/segment.js` |
| 4 可选语义增强 | 仅对「多义符号」做 LLM 消歧（默认关闭；结构化决策 / 允许弃权 / 缓存 / 限流 / 失败回退） | `server/enrich.js` |
| 5 逐块引用 | 每块只附块内真正用到的符号定义（`symbolRefs`）；类型化引用索引回溯 Eq/Sec/Fig/Table/Appendix（`premise` / `premiseRefs` / `unresolvedRefs`） | `server/refindex.js` |
| 6 完整性校验 | 章边界、标题不孤立、正文无丢失（文本按原文行切片，行号可追溯） | `server/segment.js` + 自测 |
| 7 输出 | `-chunks.jsonl` / `-chunks.md` / `-resources.json` / `-refs.json` / `-chunks-meta.json` | `server/pipeline.js`、`server/review.js` |

## 从 md 到 chunks（完整流程）

1. **准备输入**：用 md-clean 的清洗产物 `<stem>-processed.md`。同目录的 `<stem>-tags.json`、`<stem>-preview.html` 是附带产物：`-tags.json` 只被读取用于在浏览页展示文献类型，**不参与切分决策**；`-preview.html` 与本工具无关。
2. **选入口**：任务区选「指定 md 文件」（常规切分）。若某个目录里**已有成对**的 `<stem>-chunks.md` + `<stem>-chunks.jsonl`、想把过粗分块重切，用「文件夹扫盘」。
3. **填路径与输出目录**（都支持点「选择…」在服务端目录弹窗里挑）：
   - 每行一个 md；`-chunks.md` 产物会被过滤，不允许再作为输入。
   - 输出目录决定产物落点（`stem` = 文件名去掉扩展名，**注意 `-processed` 会保留在 stem 里**）：

     | 输入 | 输出目录 | 产物位置 |
     |---|---|---|
     | md | 留空 | `<md 所在目录>/<stem>-chunks/` |
     | md | 目录 `D` | `D/<stem>-chunks/` |
     | `*-chunks.jsonl` | 留空 | jsonl 所在文件夹（原地更新） |
     | `*-chunks.jsonl` | 目录 `D` | 直接写进 `D`（不再套 `<stem>-chunks/`） |

     例：`…/Physics of Climate-cleaned/Physics of Climate-processed.md` + 输出目录 `…/Physics of Climate`
     → `…/Physics of Climate/Physics of Climate-processed-chunks/`。
     另：不要把 `-chunks` 产物目录本身选成输出目录，否则会再套一层 `<stem>-chunks/`。
4. **生成任务清单**：逐条判定并在条目里显示目标目录
   - `✔ 已切分`：`<stem>-chunks.jsonl` 存在，**且**同目录 meta 的 `tool = md-chunks-factual`；
   - `○ 待处理`：输入存在但目标产物还没有，或只有 research 版/旧配置的产物；
   - `✗ 缺 md-clean 产物` / `✗ 不能作为输入`：路径不存在 / 输入是 `*-chunks.md` 或非 `.md` 文件。
   勾选「覆盖已存在分块文件」后，已切分条目也会重切。
5. **开始处理**：逐文件串行（可设逐文件间隔），支持「暂停/继续」「停止」；停止会在当前文献收尾时清理本次未完成的新产物（重划分时保留输入 jsonl 本身）。
   **处理日志带时间**：每条日志 `HH:MM:SS`（本地时区），服务端每个阶段（读取/结构识别/切分/引用/落盘）各自带时间戳；另有「队列开始 / 队列结束」与每项「本项用时」，可直接判断任务是在排队还是已完成。
6. **处理中做什么**：剥离 References → 结构识别（书名/资源）→ 章优先切分 → 逐块符号引用 → 类型化引用回溯 → 落盘（详见上表）。
7. **浏览校验**：浏览区填 md 路径 + 输出目录 →「浏览」：优先读已有 `-chunks.jsonl`（结构信息取自 meta）；没有就按当前设置即时重切。页面展示**文档结构（标题/资源/符号统计）**、思路树、块列表（章节路径 / 原文行号 / 前提 / 符号 / 未解析引用）与全文（可渲染 LaTeX）。
   注意：浏览的即时重切只写 `-chunks.jsonl` / `-chunks.md`，**不写 meta / resources / refs**，任务清单仍显示「待处理」——要正式产物请走「开始处理」。
8. **交给下游**：chunks-q-factual 读 `<stem>-chunks.jsonl` 生成问题；本工具不分配提问角度（GA）、不做角色分类（`role` 固定 `"other"`、`skipGen` 固定 `false`）。

## 切分语义（章节优先）

1. **章/附录是硬边界**：数字编号（`1. Introduction`）、`Chapter N`、`Appendix A/B` 都识别为章级单元；块绝不跨章，短章宁可短也不与邻章合并。
2. **章标题跟随正文**：章标题永远与本章第一段正文同块；只有标题没有正文的"空小节"并入下一个正文单元，**不单独成块、也不留在上一块块尾**。
3. **章内小节优先**：以章内一级小节为原子单位（连同其子小节、公式、表格），小段累积到 ≥ min 才成块；`min ≤ 小节 ≤ max` 的小节整体成块，绝不拆开。
4. **超长小节内部再切**：段落 → 句子 → 定长兜底；公式/表格为原子单元；块带 `Part i/N` 标注；切分点若正好落在小标题前，标题会移到下一块开头。
5. **文末剩余小节**并入最后一块（≤ max 时）。

块摘要按真实层级生成（`章 > 节`，多节块用 `;` 连接），不再把互不相关的标题串成一条。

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

## 产物（内容纯英文）

| 文件 | 内容 |
|---|---|
| `<stem>-chunks.jsonl` | 每行：`index` / `summary` / `charLen` / `content` / `role:"other"` / `skipGen:false` / `premise` / `premiseRefs`（下游契约，保持不变）<br>新增：`documentTitle` / `chapterPath` / `sectionPath` / `headings` / `symbolRefs` / `unresolvedRefs` / `sourceRange` / `part` |
| `<stem>-chunks.md` | 人读版：逐块正文 + **Premises** / **Symbol references** / **Unresolved references** 分区；正文按原文内嵌（标题降 2 级），公式可渲染 |
| `<stem>-resources.json` | `documentTitle` + `resources[]`（标题/原文/行号/状态/置信度/父子关系）+ `symbols[]`（含多定义）+ `unresolvedSymbolRows[]` + `tables[]` + `structure.chapters[]` + `counts` |
| `<stem>-refs.json` | 参考文献快照（仅 md 切分入口写；重划分保留原文件） |
| `<stem>-chunks-meta.json` | 运行元数据：`tool` / `version` / `stem` / `input` / `outDir` / `docProfile` / `logicTree` / `taskConfig` / `documentTitle` / `resources`（摘要） / `structure`（章节） / `enrichment`（调用日志） / `counts` / `files`；重划分另含 `rechunkOf` / `before` |

`charLen` 只度量**原始块正文**，不含前提、符号定义等补充区；`content` 只含原文，符号定义与引用信息全部在独立字段。

## 兼容性

- 下游 chunks-q-factual 依赖的字段（`index`/`summary`/`charLen`/`content`/`role`/`skipGen`/`premise`/`premiseRefs`）**名称与语义不变**，新增字段为纯增量，旧代码忽略即可。
- `premiseRefs` 仍含 `name` 与 `chunkIndex`；`chunkIndex` 为引用对象所在块号（找不到所属块时为 `null`，此时凭 `source.lineRange` 定位）。
- 行号 `sourceRange` 为原始 md 的 1 基行号，便于人工核对；`-resources.json` 的 `lineRange` 同一坐标。

## 设置项速查

| 设置 | 作用 |
|---|---|
| 切分最小 / 最大长度 | 章内装箱的 min / max（字符），详见「切分语义」 |
| 上下文 tokens、预留输出 tokens、每 N 字符 1 问、字符/token | 「按上下文自动计算切分长度」的输入（另有 chunks-q 8192 tokens 硬顶） |
| 前提回溯 / 前提包上限 | 类型化引用回溯开关；每块前提字符上限（0 或关 = 不生成前提） |
| 语义增强 / 增强调用上限 | 可选 LLM 多义符号消歧；默认关闭（关闭时零模型调用） |
| 仅切分前 N 块 | 调试用（0 = 全部） |
| 逐文件间隔 | 批量处理时两篇之间的等待秒数 |
| 覆盖已存在分块文件 | 已切分的条目也重切 |

## CLI

```bash
node scripts/run-files.js <md 或 -chunks.jsonl...> --out <输出目录> [--force] [--limit N]
npm test
```

`--out` **必填**，含义与 Web 的「输出目录」一致（md → `<out>/<stem>-chunks/`；jsonl → 直接写进 `<out>`）。其余参数沿用 `server/state.json` 里的设置，`--force` / `--limit` 仅对本次运行临时覆盖、不回写配置文件。

## 端口约定（家族）

| 项目 | 端口 |
|---|---|
| md-chunks（research 切分） | 3216 |
| chunks-q（research 问题生成） | 3217 |
| chunks-q-factual（factual 问题生成） | 3218 |
| **md-chunks-factual（本工具）** | **3219** |
| q-a-factual（答案生成） | 3220 |
