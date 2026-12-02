# md-chunks-factual · 教材/陈述性文献的 Markdown 切分器（md-chunks 的 factual 专版）

md-chunks-factual 是 [md-chunks](../md-chunks) 按 research / factual 拆分后的 **factual（教材/陈述性著作）专版切分器**：simple 模式切分（**小节完整优先**：max 内不拆小节、小段累积至 min、仅单个小节超长时才内部再切并带 Part i/N 标注）+ 引用回溯前提包，**全流程零 LLM、零角色分类**（切分链路不调用任何模型、也不读取模型配置）。research 科研文献的角色分类 + 章节聚合切分在 md-chunks 项目中。分块产物（`-chunks.jsonl`）是下游 [chunks-q-factual](../chunks-q-factual) 的输入契约。

流水线位置：

```
教材 md → 【md-chunks-factual】（切分）→ chunks-q-factual（问题生成）→ q-a（答案生成）
```

## 启动

```bash
cd md-chunks-factual && npm start     # http://localhost:3219（PORT=xxxx 可换）
npm test                              # 离线自测（不联网、不调模型）
```

设置页底部的模型区仅为**界面兼容**：供应商下拉自动填接口地址、扫描模型（OpenAI 兼容 `/models`）、扫描思考等级（逐候选探测 `reasoning_effort` / `thinking.type` / `enable_thinking` 写法并存为 `reasoningId`）、测试连通性——这些接口存在，但**切分全程不调用模型**，`reasoningId` 只会在未来出现 LLM 调用时才被附加。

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
     → `…/Physics of Climate/Physics of Climate-processed-chunks/Physics of Climate-processed-chunks.jsonl`。
     另：不要把 `-chunks` 产物目录本身选成输出目录，否则会再套一层 `<stem>-chunks/`。
4. **生成任务清单**：逐条判定并在条目里显示目标目录
   - `✔ 已切分`：目标目录里已有本工具产物——`<stem>-chunks.jsonl` 存在，**且**同目录 `<stem>-chunks-meta.json` 的 `tool = md-chunks-factual`；
   - `○ 待处理`：输入存在但目标产物还没有，或只有 research 版/旧配置的产物（没有该 meta，允许重切）；
   - `✗ 缺 md-clean 产物` / `✗ 不能作为输入`：路径不存在 / 输入是 `*-chunks.md` 或非 `.md` 文件。
   勾选「覆盖已存在分块文件」后，已切分条目也会重切。
5. **开始处理**：逐文件串行（可设逐文件间隔），支持「暂停/继续」「停止」；停止会在当前文献收尾时清理本次未完成的新产物（重划分时保留输入 jsonl 本身），日志逐篇输出。
6. **处理中做了什么**（[server/pipeline.js](server/pipeline.js:122) `chunkDocument`）：
   1. 读全文，**剥离 References 段**并把文献表快照写入 `-refs.json`（切分与下游都不见文献表）；
   2. 按标题切小节 → simple 模式装箱（见「切分语义」）；
   3. 逐块生成摘要：把块内所有标题按层级拼成路径串（规则生成，无模型）；
   4. **引用回溯前提包**：从块内抽取 Eq / Sec / Fig / Table / Appendix 引用，先在**前文**块、找不到再搜**文末**块，取被依赖片段写入 `premise` / `premiseRefs`，总长受「前提包上限」限制；
   5. 落盘 `-chunks.jsonl` / `-chunks.md` / `-chunks-meta.json` / `-refs.json`。
7. **浏览校验**：浏览区填同一条 md 路径 + 输出目录 →「浏览」：优先读已有 `-chunks.jsonl`，没有就按当前设置**即时重切**；页面展示思路树、块列表、前提包与全文（可渲染 LaTeX 公式），另可「打开浏览文件所在目录」。
   注意：浏览的即时重切只写 `-chunks.jsonl` / `-chunks.md`，**不写 meta 与 refs**，所以任务清单仍会显示「待处理」——要正式产物请走「开始处理」。
8. **交给下游**：chunks-q-factual 读 `<stem>-chunks.jsonl` 生成问题。本工具不分配提问角度（GA）、不做角色分类：`role` 固定 `"other"`、`skipGen` 固定 `false`。

## 任务入口（两类输入）

| 入口 | 输入 | 输出 |
|---|---|---|
| **文件夹扫盘（次级扫描）** | 指定文件夹后递归检索：某文件夹下**同时**存在 `<stem>-chunks.md` 与 `<stem>-chunks.jsonl` 时，把该 **jsonl 加入队列**（拼接既有分块正文后按当前切分长度重新划分） | **该文件夹为输出目录**：`-chunks.jsonl` / `-chunks.md` / `-chunks-meta.json` 原地更新；`-refs.json` 保留原文件（重划分无法从 jsonl 还原文献表） |
| **文件模式** | `*.md`（常规切分）或 `*-chunks.jsonl`（重划分），可混用 | md → `<输出目录>/<stem>-chunks/`（输出目录留空则 md 同级）；jsonl → 默认 jsonl 所在文件夹（可显式覆盖） |

典型用途：research 版/旧配置把教材切成过少过大的块（如整本 2 块）时，把重划分任务交给本工具——拼接既有分块正文后按 simple 模式重新划分，前提包整体重建，meta 记录 `rechunkOf` 与 `before`（划分前后块数、最大块字符数）。

**输入/输出选择**：文件模式每行「选择…」在服务端目录弹窗中挑 `.md` 或 `*-chunks.jsonl`（`*-chunks.md` 产物与隐藏目录已过滤；含 jsonl 的 `*-chunks` 产物目录仍可见，便于重划分）；「输出目录」「文献库根目录」点「选择…」后进到目标目录按「选择当前目录」。设置里保存的旧机器路径（如 `/mnt/d/...`）会自动回退到最近存在的上级目录。

**模型配置同步**：设置页模型区与其它项目一致（供应商→接口地址、扫描模型、扫描思考等级、测试），并可「同步模型配置」从同目录下其他项目（md-clean / md-chunks / chunks-q / q-a）一键导入（含 DeepSeek 端点与 API Key）。

## 切分语义（simple 模式）

1. 相邻小段预处理合并（合并后 ≤ max 才合）；
2. 小节累积到 ≥ min 才成块；min ≤ 小节 ≤ max 的小节**整体单独成块，绝不拆开**；
3. 仅单个小节 > max 时在小节内部再切（段落 → 句子 → 定长兜底；公式/表格为原子单元），块带 `Part i/N` 标注；
4. 文末剩余小节尽量并入最后一块（≤ max 时）。

已修复 easy-dataset 原方案的一个静默丢字缺陷：超长小节内部再切时，句切正则只保留以终止符结尾的句子，**最后一个终止符之后的未收尾文本（无句号的公式/表格/列表段）会被整段丢弃**——本工具已修正为尾段参与装箱。

## 上下文预算（与下游生成对齐）

设置页的「按上下文自动计算切分长度」沿用 md-chunks 的双约束（取小）：

- 输入约束 =（上下文 − 模板预留 − 输出预留）× 字符/token − 前提预留（前提包会随块内容一起进入生成对话）；
- 输出约束 = 该块将生成的 `ceil(max / 每 N 字符 1 问)` 个问题 JSON 能放进「预留输出 tokens」（另有 chunks-q 单次调用 **8192 tokens 硬顶**）；
- `min` 是碎块合并门槛，取 `clamp(max/16, 800, 4000)`，实际块大小仍由章节边界决定。

参数 `questionGenLength` 与 chunks-q-factual 的「每 N 字符 1 问」对齐。

## 产物（内容纯英文）

| 文件 | 内容 |
|---|---|
| `<stem>-chunks.jsonl` | 每行 `{index, summary, charLen, content, role:"other", skipGen:false, premise, premiseRefs}`；`premise` 为 `null` 表示该块无需前提 |
| `<stem>-chunks.md` | 人读版（紧凑英文块标题 + 前提引用 + 全文，公式可直接预览渲染） |
| `<stem>-chunks-meta.json` | 运行元数据：`tool` / `version` / `stem` / `input` / `outDir` / `createdAt` / `durationSec` / `partial` / `docProfile` / `logicTree`（思路树：块 → 所属小节 → 字符数）/ `taskConfig` / `counts{chunks,skipped,premiseChunks}` / `files`；重划分另含 `rechunkOf` / `before` |
| `<stem>-refs.json` | 参考文献快照（仅 md 切分入口写；重划分保留原文件） |

## 设置项速查

| 设置 | 作用 |
|---|---|
| 切分最小 / 最大长度 | simple 装箱的 min / max（字符），详见「切分语义」 |
| 上下文 tokens、预留输出 tokens、每 N 字符 1 问、字符/token | 「按上下文自动计算切分长度」的输入 |
| 前提回溯 / 前提包上限 | 引用回溯开关；每块前提包字符上限（0 或关 = 不生成前提） |
| 仅切分前 N 块 | 调试用（0 = 全部） |
| 逐文件间隔 | 批量处理时两篇之间的等待秒数 |
| 覆盖已存在分块文件 | 已切分的条目也重切（否则「开始处理」只跑待处理条目） |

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
