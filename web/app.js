"use strict";

/**
 * md-chunks 前端交互：任务（文件夹扫盘 / 文件模式）→ 串行处理（暂停/继续/停止）→ 日志；设置自动保存。
 */

const $ = (id) => document.getElementById(id);

let entries = [];
let running = false;
let paused = false; // 暂停中：当前文献收尾后队列停在闸门，点「继续」接续
let stopRequested = false;
let defaults = {};

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

async function api(pathname, body, method) {
  const opt = { method: method || (body === undefined ? "GET" : "POST") };
  if (body !== undefined && opt.method === "POST") {
    opt.headers = { "Content-Type": "application/json" };
    opt.body = JSON.stringify(body);
  }
  const res = await fetch(pathname, opt);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const pad2 = (n) => String(n).padStart(2, "0");
/** 本地时间 HH:MM:SS（日志用；处理服务与浏览器同机，时区一致） */
function timeNow(d = new Date()) {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
/** 秒数 → 人读耗时（<60s 用 12.3s，否则 xm ys） */
function durationText(ms) {
  const sec = Math.max(0, ms) / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m${pad2(s)}s`;
}

function addLog(kind, title, detail) {
  const list = $("process-log");
  const li = document.createElement("li");
  const time = document.createElement("span");
  time.className = "log-time";
  time.textContent = timeNow();
  time.title = "日志时间（本地时区）";
  const status = document.createElement("span");
  status.className = "status " + (kind || "");
  status.textContent = kind === "ok" ? "✔ 成功" : kind === "fail" ? "✗ 失败" : kind === "pending" ? "○ 处理中" : "·";
  const main = document.createElement("div");
  main.className = "dl-main";
  const t = document.createElement("div");
  t.className = "dl-title";
  t.textContent = title;
  main.appendChild(t);
  if (detail) {
    const d = document.createElement("div");
    d.className = "dl-detail";
    d.textContent = detail; // 多行日志（每行自带服务端时间戳）按原样换行显示
    main.appendChild(d);
  }
  li.appendChild(time);
  li.appendChild(status);
  li.appendChild(main);
  list.appendChild(li);
  list.scrollTop = list.scrollHeight;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 设置读写
// ---------------------------------------------------------------------------

const MODEL_KEYS = ["primary"];
const MODEL_LABELS = { primary: "primary（「知识提取」与「语义增强」开启时调用；切分本身零 LLM）" };
let providers = [];
let modelSources = []; // 同目录下其他项目可导入的模型配置（/api/model-sources）

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

function renderModels(models) {
  const box = $("models-box");
  box.innerHTML = "";
  for (const key of MODEL_KEYS) {
    const m = models[key] || {};
    const providerOptions = providers
      .map((p) => `<option value="${esc(p.id)}" ${p.id === (m.provider || "custom") ? "selected" : ""}>${esc(p.label)}</option>`)
      .join("");
    const div = document.createElement("div");
    div.className = "model-block";
    div.innerHTML = `
      <div class="model-head">${MODEL_LABELS[key]}</div>
      <div class="settings-grid">
        <label class="field"><span>供应商（选择后自动填接口地址）</span>
          <select data-k="${key}" data-f="provider" class="browser-select model-provider">${providerOptions}</select>
        </label>
        <label class="field"><span>接口地址（改完自动扫描模型 ID）</span>
          <div class="field-row">
            <input type="text" data-k="${key}" data-f="endpoint" value="${esc(m.endpoint || "")}" style="width: 280px" />
            <button class="secondary mini" data-scan="${key}" type="button">重新扫描</button>
          </div>
        </label>
        <label class="field"><span>API Key（本地可空；填完自动重扫）</span><input type="text" data-k="${key}" data-f="apiKey" value="${esc(m.apiKey || "")}" style="width: 220px" /></label>
        <label class="field"><span>模型 ID（下拉选自扫描结果，或手填）</span>
          <select data-modelsel="${key}" class="model-select hidden" style="width: 340px"></select>
          <input type="text" data-k="${key}" data-f="modelId" value="${esc(m.modelId || "")}" style="width: 340px" />
        </label>
        <label class="field"><span>思考等级（扫描后选择；空=跟随模型默认）</span>
          <div class="field-row">
            <input type="hidden" data-k="${key}" data-f="reasoningId" value="${esc(m.reasoningId || "")}" />
            <select data-reasoningsel="${key}" class="browser-select" style="width: 250px"><option value="">（不使用）</option></select>
            <button class="secondary mini" data-reasonscan="${key}" type="button">扫描思考等级</button>
          </div>
        </label>
        <label class="field"><span>显示名</span><input type="text" data-k="${key}" data-f="modelName" value="${esc(m.modelName || "")}" style="width: 180px" /></label>
        <label class="field"><span>温度（分类用 0.3 求稳定）</span><input type="text" data-k="${key}" data-f="temperature" value="${m.temperature ?? 0.3}" style="width: 70px" /></label>
        <label class="field"><span>max tokens</span><input type="text" data-k="${key}" data-f="maxTokens" value="${m.maxTokens ?? 2048}" style="width: 90px" /></label>
        <div class="field"><span>&nbsp;</span><button class="secondary" data-test="${key}">测试</button></div>
      </div>
      <div class="model-test-out summary" data-out="${key}"></div>
      <div class="model-scan-out summary" data-scanout="${key}"></div>
      <div class="model-scan-out summary" data-reasonout="${key}"></div>
    `;
    box.appendChild(div);
  }
  box.querySelectorAll("[data-test]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const key = btn.dataset.test;
      const out = box.querySelector(`[data-out="${key}"]`);
      out.textContent = "测试中…";
      try {
        const r = await api("/api/test-model", { model: collectModels()[key] });
        out.textContent = (r.ok ? "✔ 可用: " : "✗ 失败: ") + r.detail;
      } catch (e) {
        out.textContent = "✗ " + e.message;
      }
    });
  });

  // 模型扫描：输入接口地址后 GET /models 列出模型 ID 供下拉选择（地址/供应商/API Key 变更自动扫 + 手动重扫）
  for (const key of MODEL_KEYS) {
    const block = box.querySelector(`[data-scan="${key}"]`).closest(".model-block");
    const providerEl = block.querySelector('[data-f="provider"]');
    const endpointEl = block.querySelector('[data-f="endpoint"]');
    const apiKeyEl = block.querySelector('[data-f="apiKey"]');
    const modelIdEl = block.querySelector('[data-f="modelId"]');
    const sel = block.querySelector(`[data-modelsel="${key}"]`);
    const scanOut = block.querySelector(`[data-scanout="${key}"]`);
    const scanBtn = block.querySelector(`[data-scan="${key}"]`);
    const rSel = block.querySelector(`[data-reasoningsel="${key}"]`);
    const rHidden = block.querySelector(`[data-k="${key}"][data-f="reasoningId"]`);
    const rOut = block.querySelector(`[data-reasonout="${key}"]`);
    const rBtn = block.querySelector(`[data-reasonscan="${key}"]`);
    let scanTimer = null;

    const scanModels = async () => {
      const endpoint = endpointEl.value.trim();
      if (!endpoint) {
        scanOut.textContent = "✗ 请先填写接口地址";
        return;
      }
      scanBtn.disabled = true;
      scanOut.textContent = `扫描模型中… ${endpoint}`;
      try {
        const r = await api("/api/list-models", { model: { endpoint, apiKey: apiKeyEl.value.trim() } });
        if (r.ok && r.models.length) {
          sel.innerHTML = "";
          for (const id of r.models) {
            sel.appendChild(new Option(id.length > 90 ? id.slice(0, 87) + "…" : id, id));
          }
          const current = modelIdEl.value.trim();
          if (current && !r.models.includes(current)) sel.appendChild(new Option(current + "（自定义）", current));
          sel.classList.remove("hidden");
          sel.value = current || r.models[0];
          modelIdEl.value = sel.value;
          scanOut.textContent = `✔ ${r.detail}：在下拉选择，模型 ID 自动同步`;
          scheduleSave();
        } else {
          sel.classList.add("hidden");
          scanOut.textContent = `✗ ${r.ok ? r.detail : "扫描失败：" + r.detail}`;
        }
      } catch (e) {
        scanOut.textContent = "✗ 扫描失败：" + e.message;
      } finally {
        scanBtn.disabled = false;
      }
    };

    const scanDebounced = () => {
      clearTimeout(scanTimer);
      scanTimer = setTimeout(scanModels, 500);
    };

    scanBtn.addEventListener("click", () => scanModels());
    endpointEl.addEventListener("change", scanDebounced); // 输入接口地址后自动扫描
    apiKeyEl.addEventListener("change", scanDebounced); // 填完 key 自动重扫（供应商列表需要 key）
    providerEl.addEventListener("change", () => {
      const p = providers.find((x) => x.id === providerEl.value);
      if (p && p.endpoint && endpointEl.value.trim() !== p.endpoint) {
        endpointEl.value = p.endpoint; // 选中供应商自动填接口地址
        scanDebounced();
      }
      scheduleSave();
    });
    sel.addEventListener("change", () => {
      modelIdEl.value = sel.value;
      scheduleSave();
    });
    modelIdEl.addEventListener("change", () => {
      if (sel.classList.contains("hidden")) return;
      const v = modelIdEl.value.trim();
      if (![...sel.options].some((o) => o.value === v)) sel.appendChild(new Option(v + "（自定义）", v));
      sel.value = v;
    });

    // 思考等级扫描：逐候选极小请求探测端点接受的参数写法；选择后存 reasoningId，调用时附加
    const scanReasoning = async () => {
      const endpoint = endpointEl.value.trim();
      const modelId = modelIdEl.value.trim();
      if (!endpoint) {
        rOut.textContent = "✗ 请先填写接口地址";
        return;
      }
      if (!modelId) {
        rOut.textContent = "✗ 请先选择或填写模型 ID";
        return;
      }
      rBtn.disabled = true;
      rOut.textContent = "扫描思考等级中…（逐候选发极小请求，约数秒）";
      try {
        const r = await api("/api/scan-reasoning", { model: { endpoint, apiKey: apiKeyEl.value.trim(), modelId } });
        if (r.ok) {
          rSel.innerHTML = "";
          rSel.appendChild(new Option("（不使用）", ""));
          // 经校验可信的排前；疑似被忽略的次之（带警示，仍可选择）；未接受的禁用
          for (const l of r.levels.filter((x) => x.supported && !x.ignored)) rSel.appendChild(new Option(l.label, l.id));
          for (const l of r.levels.filter((x) => x.supported && x.ignored)) rSel.appendChild(new Option(l.label + " — " + (l.note || "疑似忽略"), l.id));
          for (const l of r.levels.filter((x) => !x.supported)) {
            const opt = new Option(l.label + " — 端点未接受", l.id);
            opt.disabled = true;
            rSel.appendChild(opt);
          }
          const current = rHidden.value;
          if (current && !r.levels.some((l) => l.id === current)) rSel.appendChild(new Option(current + "（自定义）", current));
          rSel.value = current || "";
          rOut.textContent = `✔ ${r.detail}：选择后自动保存，调用时附加该参数`;
          scheduleSave();
        } else {
          rOut.textContent = "✗ " + r.detail;
        }
      } catch (e) {
        rOut.textContent = "✗ 扫描失败：" + e.message;
      } finally {
        rBtn.disabled = false;
      }
    };
    rBtn.addEventListener("click", () => scanReasoning());
    if (rHidden.value) {
      // 恢复已保存的思考等级（扫描前也能看到当前值；重新扫描后会换成带中文说明的标签）
      rSel.appendChild(new Option(rHidden.value + "（已保存）", rHidden.value));
      rSel.value = rHidden.value;
    }
    rSel.addEventListener("change", () => {
      rHidden.value = rSel.value; // 空 = 不附加思考等级参数
      scheduleSave();
    });
    block.querySelectorAll("[data-k]").forEach((el) => {
      if (el === rHidden) return; // reasoningId 由下拉代理写入
      el.addEventListener("change", scheduleSave);
    });
  }
}

function collectModels() {  const models = {};
  document.querySelectorAll("#models-box [data-k]").forEach((el) => {
    const k = el.dataset.k;
    models[k] = models[k] || {};
    const f = el.dataset.f;
    let v = el.value;
    if (f === "temperature" || f === "maxTokens") v = Number(v) || 0;
    models[k][f] = v;
  });
  return models;
}

/** 扫描同目录下其他项目（md-clean / md-chunks / chunks-q / q-a 家族）已保存的模型配置 */
async function loadModelSources() {
  try {
    const r = await api("/api/model-sources");
    modelSources = r.sources || [];
  } catch {
    modelSources = [];
  }
  const sel = $("model-source");
  sel.innerHTML = "";
  if (!modelSources.length) {
    sel.appendChild(new Option("（未扫描到其他项目）", ""));
    return;
  }
  for (const s of modelSources) sel.appendChild(new Option(s.project, s.project));
}

function fileRows() {
  return [...document.querySelectorAll("#files-list .files-row input")]
    .map((i) => i.value.trim())
    .filter(Boolean);
}

function addFileRow(value = "") {
  const list = $("files-list");
  const row = document.createElement("div");
  row.className = "files-row";
  const input = document.createElement("input");
  input.type = "text";
  input.placeholder = "/mnt/d/try/xxx/xxx-cleaned/xxx-processed.md";
  input.style.flex = "1";
  input.value = value;
  input.addEventListener("change", () => {
    scheduleSave();
    clearTimeout(filesRescanTimer);
    filesRescanTimer = setTimeout(() => {
      if (document.querySelector('input[name="mode"]:checked').value === "files") doScan(true).catch(() => {});
    }, 700);
  });
  const btn = document.createElement("button");
  btn.className = "secondary mini";
  btn.type = "button";
  btn.textContent = "选择…";
  btn.title = "在服务端目录弹窗中选择该 md / -chunks.jsonl";
  btn.addEventListener("click", () => openPicker({ mode: "file", input }));
  const removeBtn = document.createElement("button");
  removeBtn.className = "secondary mini";
  removeBtn.type = "button";
  removeBtn.textContent = "删除";
  removeBtn.addEventListener("click", () => {
    row.remove();
    if (!document.querySelector("#files-list .files-row")) addFileRow();
    scheduleSave();
  });
  row.append(input, btn, removeBtn);
  list.appendChild(row);
}

function renderFileRows(paths) {
  const list = $("files-list");
  list.innerHTML = "";
  for (const v of paths && paths.length ? paths : [""]) addFileRow(v);
}

function currentSettings() {
  return {
    root: $("scan-root").value.trim(),
    outputDir: $("output-dir").value.trim(),
    filesInput: fileRows().join("\n"),
    intervalSec: Number($("set-interval").value) || 0,
    force: $("force").checked,
    chunkLimit: Number($("set-chunklimit").value) || 0,
    taskConfig: {
      textSplitMinLength: Number($("set-minlen").value) || 1500,
      textSplitMaxLength: Number($("set-maxlen").value) || 2500,
      contextTokens: Number($("set-ctx").value) || 65536,
      promptReserveTokens: 1200,
      outputReserveTokens: Number($("set-outreserve").value) || 4096,
      questionGenLength: Number($("set-qgl").value) || 2000,
      charsPerToken: Number($("set-cpt").value) || 3.5,
      derivationContext: {
        enabled: $("set-deriv").checked,
        maxPremiseChars: Number($("set-deriv-max").value) || 2000,
      },
      symbolRefsMaxPerChunk: 12,
      semanticEnrichment: {
        enabled: $("set-enrich").checked,
        modelKey: "primary",
        timeoutMs: 60000,
        retries: 1,
        concurrency: 2,
        maxCalls: Number($("set-enrich-max").value) || 30,
        cache: true,
      },
      knowledgeExtraction: {
        modelKey: "primary",
        knowledgePointLength: Number($("set-kn-kpl").value) || 2000,
        timeoutMs: Number($("set-kn-timeout").value) || 600000,
        retries: Number($("set-kn-retries").value) || 0,
        concurrency: Math.max(1, Number($("set-kn-conc").value) || 1),
        cache: $("set-kn-cache").checked,
        atomicityAudit: $("set-kn-atom").checked,
        prompt: $("set-kn-prompt").value,
      },
    },
    models: collectModels(),
    pipeline: {
    },
  };
}

function applySettings(s) {
  if (!s) return;
  $("scan-root").value = s.root || "";
  $("output-dir").value = s.outputDir || "";
  renderFileRows((s.filesInput || "").split(/\r?\n/).map((x) => x.trim()).filter(Boolean));
  $("set-interval").value = s.intervalSec ?? 3;
  $("force").checked = !!s.force;
  $("set-chunklimit").value = s.chunkLimit ?? 0;
  $("set-minlen").value = s.taskConfig?.textSplitMinLength ?? 1500;
  $("set-maxlen").value = s.taskConfig?.textSplitMaxLength ?? 2500;
  $("set-cjk-ratio").value = s.taskConfig?.cjkToLatinCharRatio ?? 1;
  $("set-ctx").value = s.taskConfig?.contextTokens ?? 65536;
  $("set-outreserve").value = s.taskConfig?.outputReserveTokens ?? 4096;
  $("set-qgl").value = s.taskConfig?.questionGenLength ?? 2000;
  $("set-cpt").value = s.taskConfig?.charsPerToken ?? 3.5;
  $("set-deriv").checked = s.taskConfig?.derivationContext?.enabled !== false;
  $("set-deriv-max").value = s.taskConfig?.derivationContext?.maxPremiseChars ?? 2000;
  $("set-enrich").checked = !!s.taskConfig?.semanticEnrichment?.enabled;
  $("set-enrich-max").value = s.taskConfig?.semanticEnrichment?.maxCalls ?? 30;
  $("set-kn-kpl").value = s.taskConfig?.knowledgeExtraction?.knowledgePointLength ?? 2000;
  $("set-kn-conc").value = s.taskConfig?.knowledgeExtraction?.concurrency ?? 1;
  $("set-kn-retries").value = s.taskConfig?.knowledgeExtraction?.retries ?? 1;
  $("set-kn-timeout").value = s.taskConfig?.knowledgeExtraction?.timeoutMs ?? 600000;
  $("set-kn-cache").checked = s.taskConfig?.knowledgeExtraction?.cache !== false;
  $("set-kn-atom").checked = s.taskConfig?.knowledgeExtraction?.atomicityAudit !== false;
  $("set-kn-prompt").value = s.taskConfig?.knowledgeExtraction?.prompt || "";
  renderModels(s.models || {});
}

let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => api("/api/settings", { settings: currentSettings() }).catch(() => {}), 600);
}

// ---------------------------------------------------------------------------
// 任务
// ---------------------------------------------------------------------------

document.querySelectorAll('input[name="mode"]').forEach((el) =>
  el.addEventListener("change", () => {
    $("folder-box").classList.toggle("hidden", el.value !== "folder" || !el.checked);
    $("files-box").classList.toggle("hidden", el.value !== "files" || !el.checked);
  })
);

const STATUS_TEXT = { done: ["✔ 已切分", "ok"], ready: ["○ 待处理", "pending"], missing: ["✗ 缺 md-clean 产物", "fail"], error: ["✗ 不能作为输入", "fail"] };

function renderList() {
  const list = $("task-list");
  list.innerHTML = "";
  for (const e of entries) {
    const [text, cls] = STATUS_TEXT[e.status] || ["·", ""];
    const li = document.createElement("li");
    const st = document.createElement("span");
    st.className = "status " + cls;
    st.textContent = text;
    const main = document.createElement("div");
    main.className = "dl-main";
    const t = document.createElement("div");
    t.className = "dl-title";
    t.textContent = e.stem;
    const d = document.createElement("div");
    d.className = "dl-detail";
    d.textContent =
      e.relDir +
      (e.status === "ready" && e.inputPath ? "　" + e.inputPath : "") +
      (e.outDir ? "　→ " + e.outDir : "") +
      (e.skipReason ? "　" + e.skipReason : "");
    main.appendChild(t);
    main.appendChild(d);
    const browseBtn = document.createElement("button");
    browseBtn.className = "secondary mini";
    browseBtn.textContent = "浏览";
    browseBtn.disabled = !e.inputPath;
    browseBtn.title = e.inputPath ? "浏览该文献的分块" : "缺少 md 路径，无法浏览";
    browseBtn.addEventListener("click", () =>
      openBrowse({ inputPath: e.inputPath, outDir: e.outDir }).catch((err) => alert("浏览失败: " + err.message))
    );
    li.appendChild(st);
    li.appendChild(main);
    li.appendChild(browseBtn);
    list.appendChild(li);
  }
}

/** 开始处理按钮可用条件：有待处理条目，或（勾选覆盖且有已处理条目） */
function updateProcessBtn() {
  const hasReady = entries.some((e) => e.status === "ready");
  const canForce = $("force").checked && entries.length > 0;
  $("process-btn").disabled = !(hasReady || canForce);
}

async function doScan(silent) {
  const mode = document.querySelector('input[name="mode"]:checked').value;
  if (mode === "files") {
    const files = fileRows();
    if (!files.length) {
      if (!silent) return alert("请填写 md 文件路径");
      return;
    }
    // 输出目录可留空：留空 = 与输入同级（md → 同级 <stem>-chunks/；jsonl → 所在文件夹）
    const out = $("output-dir").value.trim();
    const r = await api("/api/scan", { mode: "files", files: files.join("\n"), outputDir: out });
    entries = r.entries;
    $("files-summary").textContent = `共 ${r.total}：待处理 ${r.ready}，已切分 ${r.done}，缺失 ${r.missing}${r.error ? `，无效输入 ${r.error}` : ""}`;
  } else {
    const root = $("scan-root").value.trim();
    if (!root) {
      if (!silent) return alert("请填写文献库根目录");
      return;
    }
    const r = await api("/api/scan", { mode: "folder", root });
    entries = r.entries;
    $("scan-summary").textContent = `共 ${r.total}：待处理 ${r.ready}，已切分 ${r.done}，缺失 ${r.missing}${r.error ? `，无效输入 ${r.error}` : ""}`;
    $("open-dir-btn").disabled = false;
  }
  updateProcessBtn();
  renderList();
}

$("files-add-btn").addEventListener("click", () => addFileRow());

$("scan-btn").addEventListener("click", () => doScan().catch((e) => alert("扫描失败: " + e.message)));
$("scan-files-btn").addEventListener("click", () => doScan().catch((e) => alert("失败: " + e.message)));
$("scan-root").addEventListener("keydown", (e) => e.key === "Enter" && doScan().catch(() => {}));
$("open-dir-btn").addEventListener("click", () => api("/api/open-dir", { dir: $("scan-root").value.trim() }).catch(() => {}));

// 文件模式：路径/输出目录变更后自动重新生成任务清单（静默），勾选"覆盖"后已处理条目也可点开始处理
let filesRescanTimer = null;
for (const id of ["output-dir", "force"]) {
  $(id).addEventListener("change", () => {
    updateProcessBtn();
    if (id === "force") return;
    clearTimeout(filesRescanTimer);
    filesRescanTimer = setTimeout(() => {
      if (document.querySelector('input[name="mode"]:checked').value === "files") doScan(true).catch(() => {});
    }, 700);
  });
}
// 逐行路径输入：任一行变化也触发防抖重扫（在行创建时逐个绑定）
$("stop-btn").addEventListener("click", async () => {
  stopRequested = true;
  paused = false; // 暂停等待中点停止：解除闸门等待，按停止收尾
  await api("/api/stop", {}).catch(() => {});
  $("process-summary").textContent = "正在立即停止（中断当前请求并清理未完成产物）…";
});

// 暂停/继续：暂停立即中止当前文献的模型请求（服务端章节分类软降级为规则结果，
// 当前文献照常收尾落盘），队列停在下一篇之前；再点（按钮变「继续」）从下一条接续。
$("pause-btn").addEventListener("click", async () => {
  if (!running) return;
  if (!paused) {
    paused = true;
    $("pause-btn").textContent = "继续";
    $("process-summary").textContent = "暂停中：正在中断当前模型请求…";
    await api("/api/pause", {}).catch(() => {});
  } else {
    paused = false;
    $("pause-btn").textContent = "暂停";
    $("process-summary").textContent = "继续处理…";
  }
});

// 队列状态跨暂停/继续保留；点「开始处理」时重置
let queueItems = [];
let queueIndex = 0;
let queueStartedAt = 0; // 队列开始时间（计算总用时 / 判断是否仍在队列中）
let queueSettings = null;
let queueStats = { ok: 0, fail: 0 };

/** 逐文件间隔等待：暂停/停止后 100ms 内响应，不睡满整个间隔 */
async function intervalSleep(ms) {
  const step = 100;
  for (let waited = 0; waited < ms; waited += step) {
    if (stopRequested || paused) return;
    await sleep(Math.min(step, ms - waited));
  }
}

/** 暂停闸门：下一篇开始前停在这里，直到「继续」或「停止」 */
async function pauseGate() {
  if (!paused) return;
  $("process-summary").textContent = `已暂停（成功 ${queueStats.ok}，失败 ${queueStats.fail}）：剩余 ${
    queueItems.length - queueIndex
  } 项，点「继续」恢复`;
  while (paused && !stopRequested) await sleep(150);
}

async function runQueue() {
  const interval = Math.max(0, queueSettings.intervalSec || 0);
  while (queueIndex < queueItems.length) {
    if (stopRequested) break;
    await pauseGate();
    if (stopRequested) break;
    const e = queueItems[queueIndex];
    $("process-summary").textContent = `处理中 ${queueIndex + 1}/${queueItems.length}：${e.stem}`;
    addLog("pending", `(${queueIndex + 1}/${queueItems.length}) ${e.stem}`, "已开始处理…");
    const itemStarted = Date.now();
    try {
      const r = await api("/api/process", {
        inputPath: e.inputPath,
        outDir: e.outDir,
        force: queueSettings.force,
      });
      if (r.skipped) {
        addLog("", `${e.stem}（跳过）`, `${r.reason}（用时 ${durationText(Date.now() - itemStarted)}）`);
      } else {
        queueStats.ok++;
        const body = (r.logs || []).join("\n");
        addLog("ok", `${e.stem}（完成）`, `${body}${body ? "\n" : ""}—— 本项用时 ${durationText(Date.now() - itemStarted)}`);
      }
    } catch (err) {
      if (paused) {
        // 暂停中止导致本条未完成：不计失败，继续时重做本条
        addLog("", `${e.stem}（暂停）`, `暂停中断（继续时重做本条）：${err.message}（已用 ${durationText(Date.now() - itemStarted)}）`);
        continue;
      }
      queueStats.fail++;
      addLog("fail", `${e.stem}（失败）`, `${err.message}\n—— 本项用时 ${durationText(Date.now() - itemStarted)}`);
    }
    queueIndex++;
    if (interval && queueIndex < queueItems.length && !stopRequested && !paused) {
      await intervalSleep(interval * 1000);
    }
  }
  running = false;
  paused = false;
  $("pause-btn").classList.add("hidden");
  $("pause-btn").textContent = "暂停";
  const totalMs = queueStartedAt ? Date.now() - queueStartedAt : 0;
  $("process-summary").textContent = `完成（${timeNow()}）：成功 ${queueStats.ok}，失败 ${queueStats.fail}${stopRequested ? "（已停止）" : ""}${
    queueIndex < queueItems.length ? `，未处理 ${queueItems.length - queueIndex} 项` : ""
  }，总用时 ${durationText(totalMs)}`;
  addLog(stopRequested ? "" : "ok", "队列结束", `成功 ${queueStats.ok}，失败 ${queueStats.fail}，总用时 ${durationText(totalMs)}`);
  updateProcessBtn();
  $("stop-btn").classList.add("hidden");
  doScan(true).catch(() => {});
}

$("process-btn").addEventListener("click", async () => {
  if (running) return;
  const items = entries.filter((e) => e.status !== "error" && (e.status === "ready" || $("force").checked));
  if (!items.length) return alert("没有待处理条目");
  running = true;
  stopRequested = false;
  paused = false;
  queueItems = items;
  queueIndex = 0;
  queueStats = { ok: 0, fail: 0 };
  queueSettings = currentSettings();
  $("process-btn").disabled = true;
  $("pause-btn").classList.remove("hidden");
  $("stop-btn").classList.remove("hidden");
  queueStartedAt = Date.now();
  addLog("", "队列开始", `共 ${queueItems.length} 项，逐文件串行${queueSettings.intervalSec ? `，间隔 ${queueSettings.intervalSec}s` : ""}`);
  await runQueue();
});

$("clear-log-btn").addEventListener("click", () => ($("process-log").innerHTML = ""));

// 切分长度自动计算（按上下文预算，尽量用满上下文）
$("split-calc-btn").addEventListener("click", async () => {
  const out = $("split-calc-out");
  out.textContent = "计算中…";
  try {
    const tc = currentSettings().taskConfig;
    const r = await api("/api/split-recommend", { taskConfig: tc });
    $("set-minlen").value = r.minChars;
    $("set-maxlen").value = r.maxChars;
    out.textContent = `✔ 建议并已填入：最小 ${r.minChars} / 最大 ${r.maxChars} 字符（可用 ${r.usableTokens} tokens × ${tc.charsPerToken} 字符/token）。实际块大小由章节边界决定`;
    scheduleSave();
  } catch (e) {
    out.textContent = "✗ 计算失败：" + e.message;
  }
});

// ---------------------------------------------------------------------------
// 浏览（分块）
// ---------------------------------------------------------------------------

// LaTeX 公式渲染（KaTeX 本地内置）：把 $$..$$ / \[..\] / $..$ / \(..\) 数学分段
// 交给 KaTeX，其余保持原文文本节点；行内 $..$ 需含公式特征符（\ ^ _ { } =）或是
// 单变量/简短关系式才视为数学，避免把正文里的美元金额等误当公式。未加载 KaTeX 或开关关闭时回退原文。
// 同时渲染 md-clean 留下的简单行内 HTML（sup/sub/br/i/b/em/strong），避免预览里出现字面标签。
const MATH_SEG_RE = /(\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\$[^$\n]+?\$|\\\([^)\n]*\\\)|<\/?(?:sup|sub|br|i|b|em|strong)\b[^>]*>)/gi;

function mathRenderOn() {
  return typeof window.katex !== "undefined" && $("browse-render-math") && $("browse-render-math").checked;
}

function looksLikeInlineMath(inner) {
  const t = String(inner || "").trim();
  if (!t) return false;
  // 公式特征符，或单变量/简短关系式（$a$、$g$、$x<2$）；纯数字（$5$）按金额处理，不渲染
  if (/[\\^_{}=]/.test(t)) return true;
  if (/^[A-Za-z]$/.test(t)) return true;
  if (/^[A-Za-z][A-Za-z0-9]*\s*[+\-−*/·<>]\s*[A-Za-z0-9.]+$/.test(t)) return true;
  return false;
}

function appendRenderedText(parent, text) {
  if (!text) return;
  text = String(text).replace(/<\/?span\b[^>]*>/g, ""); // 剥离 md-clean 的引用 span 标记，保留内容
  if (!mathRenderOn()) {
    parent.appendChild(document.createTextNode(text));
    return;
  }
  // 行内标签栈：文本/公式都塞进当前打开的元素，闭合标签出栈
  const stack = [{ el: parent, name: null }];
  const appendText = (s) => {
    if (s) stack[stack.length - 1].el.appendChild(document.createTextNode(s));
  };
  let last = 0;
  let m;
  MATH_SEG_RE.lastIndex = 0;
  while ((m = MATH_SEG_RE.exec(text)) !== null) {
    appendText(text.slice(last, m.index));
    const seg = m[0];
    last = m.index + seg.length;
    if (seg[0] === "<") {
      const closing = seg[1] === "/";
      const name = seg.replace(/^<\/?/, "").split(/[\s/>]/, 1)[0].toLowerCase();
      if (name === "br") {
        stack[stack.length - 1].el.appendChild(document.createElement("br"));
      } else if (closing) {
        if (stack.length > 1 && stack[stack.length - 1].name === name) stack.pop();
      } else {
        const el = document.createElement(name);
        stack[stack.length - 1].el.appendChild(el);
        stack.push({ el, name });
      }
      continue;
    }
    let tex = seg;
    let display = false;
    if (seg.startsWith("$$")) { tex = seg.slice(2, -2); display = true; }
    else if (seg.startsWith("\\[")) { tex = seg.slice(2, -2); display = true; }
    else if (seg.startsWith("\\(")) { tex = seg.slice(2, -2); }
    else {
      tex = seg.slice(1, -1);
      if (!looksLikeInlineMath(tex)) {
        appendText(seg);
        continue;
      }
    }
    const span = document.createElement(display ? "div" : "span");
    span.className = display ? "math-block" : "math-inline";
    try {
      window.katex.render(tex.trim(), span, { throwOnError: true, displayMode: display, strict: false });
    } catch (e) {
      span.textContent = seg; // 渲染失败回退原文
    }
    stack[stack.length - 1].el.appendChild(span);
  }
  appendText(text.slice(last));
}

function mathPre(className, text) {
  const el = document.createElement("pre");
  el.className = className;
  appendRenderedText(el, text);
  return el;
}

let browseData = null;
let knowledgeRows = []; // 最终知识清单（<stem>-knowledge.jsonl），按 chunkIndex 对齐浏览区展示

/** 知识点徽章中文标签（简洁短词） */
const KN_LABELS = {
  type: { fact: "事实", definition: "定义", mechanism: "机制", relationship: "关系", quantitative_relationship: "定量关系", empirical_finding: "实证发现", model: "模型", principle: "原理", limitation: "局限", application: "应用" },
  sig: { high: "核心", medium: "支撑", low: "次要" },
  gen: { general: "普适", typical_empirical: "典型实证", study_specific: "个例", incidental: "边角" },
  quan: { qualitative: "定性", quantitative: "定量", formula_based: "公式", parameter_specific: "拟合参数" },
  keep: { eligible: "值得保留", conditional: "需上下文", exclude: "建议舍弃" },
};

async function openBrowse({ inputPath, outDir }) {
  if (!inputPath) throw new Error("缺少 md 路径");
  $("browse-md").value = inputPath;
  if (outDir !== undefined) $("browse-outdir").value = outDir || "";
  $("browse-summary").textContent = "加载中…";
  const data = await api("/api/browse", { inputPath, outDir: $("browse-outdir").value.trim() });
  browseData = data;
  $("browse-layout").classList.remove("hidden");
  $("browse-open-btn").classList.remove("hidden");
  const from = data.chunksFrom === "resplit" ? "即时重切" : "已有分块文件";
  const profile = data.profile || {};
  $("browse-summary").textContent = `${data.stem}：共 ${data.chunks.length} 块${
    profile.docType ? ` · 类型 ${profile.docType}（科研流程）` : ""
  }（分块来源：${from}）· 下游 chunks-q 读取 -chunks.jsonl 生成问题 · 人读版：${data.chunksMdPath}`;
  renderLogicTree(data.logicTree, data.chunks);
  renderStructure(data);
  renderChunkList();
  $("browse-kn-btn").classList.remove("hidden");
  await loadKnowledgePanel();
}

// ---------------------------------------------------------------------------
// 知识清单（浏览区）：读取 <stem>-knowledge.jsonl → 文档级摘要 + 逐块知识点展示
// ---------------------------------------------------------------------------

/** 最终知识清单的保存目录与路径（与后端 resolveKnowledgeSaveDir 同规则：-chunks 目录 → 其所在目录） */
function knowledgeRequest() {
  if (!browseData) return null;
  return { stem: browseData.stem, outDir: browseData.outDir };
}

async function loadKnowledgePanel() {
  const box = $("browse-knowledge");
  const req = knowledgeRequest();
  if (!req) return;
  try {
    const r = await api("/api/knowledge-load", req);
    knowledgeRows = r.rows || [];
  } catch {
    knowledgeRows = [];
  }
  renderKnowledgeSummary(box);
  if (currentChunkIdx !== null) showChunk(currentChunkIdx);
  // 若该文献的知识提取任务正在后台运行：恢复进度显示与轮询（页面刷新/重进不丢状态）
  try {
    const st = await api("/api/status");
    const k = st.knowledge || {};
    if (k.running && k.stem === (browseData && browseData.stem)) {
      $("browse-kn-btn").disabled = true;
      $("browse-summary").textContent = `知识提取中… ${k.done ?? 0}/${k.total ?? "?"} 块完成（可「停止」中断；已完成的块有缓存）`;
      pollKnowledgeJob();
    }
  } catch {
    /* 状态查询失败不影响浏览 */
  }
}

function renderKnowledgeSummary(box) {
  box.innerHTML = "";
  if (!knowledgeRows.length) {
    box.classList.add("hidden");
    return;
  }
  box.classList.remove("hidden");
  const ok = knowledgeRows.filter((r) => r.extractionStatus === "success");
  const points = ok.reduce((n, r) => n + (r.knowledge || []).length, 0);
  const rels = ok.reduce((n, r) => n + (r.relations || []).length, 0);
  const failed = knowledgeRows.length - ok.length;
  const title = document.createElement("h4");
  title.className = "ga-stats-title";
  title.textContent = "科学知识清单（可选 LLM 知识提取产物；最终文件 <stem>-knowledge.jsonl，过程量在 <stem>-knowledge/）";
  const p = document.createElement("p");
  p.className = "hint";
  p.textContent =
    `教材：${knowledgeRows[0].textbook || knowledgeRows[0].documentId} · 已提取 ${ok.length}/${knowledgeRows.length} 块` +
    ` · 知识点 ${points} · 显式关系 ${rels}` +
    (failed ? ` · 失败 ${failed} 块（重跑自动重试失败块）` : "");
  box.appendChild(title);
  box.appendChild(p);
}

/** 文档结构面板：标题 / 文档级资源 / 符号注册表 / 章节 / 语义增强日志 */
function renderStructure(data) {
  const box = $("browse-structure");
  box.innerHTML = "";
  const res = data.resources || [];
  const chapters = data.chapters || [];
  const reg = data.registrySummary || null;
  const has = data.documentTitle || res.length || chapters.length || reg;
  box.classList.toggle("hidden", !has);
  if (!has) return;
  const title = document.createElement("h4");
  title.className = "ga-stats-title";
  title.textContent = "文档结构（标题与文档级资源不进入正文切分）";
  box.appendChild(title);
  const p = document.createElement("p");
  p.className = "hint";
  p.textContent =
    `标题：${data.documentTitle || "（未识别）"} · 章/附录 ${chapters.length} · 文档级资源 ${res.length}` +
    (reg ? ` · 符号 ${reg.symbols} 个（多义 ${reg.ambiguousSymbols}，无符号/畸形行 ${reg.unresolvedRows}）` : "");
  box.appendChild(p);
  if (res.length) {
    const ul = document.createElement("ul");
    ul.className = "tree-list";
    for (const r of res) {
      const li = document.createElement("li");
      li.className = "tree-node";
      li.textContent = `📚 ${r.heading}（${r.kind}${r.lineRange ? ` · 行 ${r.lineRange[0]}-${r.lineRange[1]}` : ""} · ${r.status}）`;
      ul.appendChild(li);
    }
    box.appendChild(ul);
  }
  if (data.enrichment && data.enrichment.enabled) {
    const logs = data.enrichment.logs || [];
    const el = document.createElement("p");
    el.className = "hint";
    el.textContent =
      `语义增强：模型调用 ${data.enrichment.calls || 0} 次，缓存命中 ${data.enrichment.cacheHits || 0}，失败 ${data.enrichment.errors || 0}` +
      (logs.length ? ` · 最近：${logs.slice(-2).map((l) => l.error || `${l.symbol || ""} ${l.decision || ""}`).join("；")}` : "");
    box.appendChild(el);
  }
}

/** 思路树：展示当前文献的切分逻辑（流程分流 / 角色聚合 / 双轨 GA 分配） */
function renderLogicTree(tree, chunks) {
  const box = $("logic-tree");
  box.innerHTML = "";
  box.classList.toggle("hidden", !Array.isArray(tree) || !tree.length);
  if (!Array.isArray(tree) || !tree.length) return;
  const title = document.createElement("h4");
  title.className = "ga-stats-title";
  title.textContent = "切分思路树";
  box.appendChild(title);
  const ul = document.createElement("ul");
  ul.className = "tree-list";
  for (const node of tree) {
    const li = document.createElement("li");
    li.className = "tree-node kind-" + (node.kind || "section");
    const head = document.createElement("div");
    head.className = "tree-head";
    const mark = node.kind === "skip" ? "⏭" : node.kind === "aggregate" ? "⊕" : node.kind === "root" ? "📄" : node.kind === "flow" ? "➜" : "▸";
    head.textContent = `${mark} ${node.text}`;
    li.appendChild(head);
    const extras = [];
    if (node.note) extras.push(node.note);
    if (Array.isArray(node.chunks) && node.chunks.length) extras.push(`块 ${node.chunks.join(",")}`);
    if (extras.length) {
      const sub = document.createElement("div");
      sub.className = "tree-sub";
      sub.textContent = extras.join(" · ");
      li.appendChild(sub);
    }
    if (Array.isArray(node.children) && node.children.length) {
      const childUl = document.createElement("ul");
      childUl.className = "tree-list";
      for (const ch of node.children) {
        const cli = document.createElement("li");
        cli.className = "tree-node kind-pair";
        const h = document.createElement("div");
        h.className = "tree-head";
        h.textContent = `· ${ch.text}`;
        cli.appendChild(h);
        if (ch.note) {
          const s = document.createElement("div");
          s.className = "tree-sub";
          s.textContent = ch.note;
          cli.appendChild(s);
        }
        childUl.appendChild(cli);
      }
      li.appendChild(childUl);
    }
    ul.appendChild(li);
  }
  box.appendChild(ul);
}

/** 紧凑标题：Chunk N - 包含章节 - 前提：…（与 server/review.js 的 chunkHeadingLine 同规则） */
function chunkTitle(c) {
  const heads = [];
  let fence = null;
  for (const line of String(c.content || "").split("\n")) {
    const t = line.trim();
    if (fence) {
      if (t.startsWith(fence)) fence = null;
      continue;
    }
    const fm = /^(```+|~~~+)/.exec(t);
    if (fm) {
      fence = fm[1].slice(0, 3);
      continue;
    }
    const m = /^#{1,6}\s+(.+)$/.exec(t);
    if (m && heads.length < 12) {
      // 标题里的行内公式降噪（与 server/util.js tidyHeading 同规则）：$\mathbf { C O _ { 2 } }$ → CO2
      const h = m[1]
        .trim()
        .replace(/\$([^$]*)\$/g, (_, x) =>
          x.replace(/\\(?:mathrm|mathbf|text|mathit|mathcal|bm|operatorname)\b\s*/g, "").replace(/[{}^_]/g, "").replace(/\\/g, "").replace(/\s+/g, "")
        )
        .replace(/\s+/g, " ")
        .trim();
      heads.push(h.length > 60 ? h.slice(0, 59) + "…" : h);
    }
  }
  let sections;
  if (heads.length) {
    sections = heads.slice(0, 6).join(", ") + (heads.length > 6 ? ` +${heads.length - 6} more headings` : "");
  } else {
    sections = String(c.summary || "").split(", ").pop().split(" > ").pop().trim() || "(untitled)";
  }
  const premisePart = (c.premiseRefs || []).length ? ` - premises: ${c.premiseRefs.map((r) => r.name).join(", ")}` : "";
  return `Chunk ${c.index} - ${sections}${premisePart}${c.skipGen ? " · ⏭ skip question generation" : ""}`;
}

function renderChunkList() {
  const list = $("chunk-list");
  list.innerHTML = "";
  const ROLE_BADGE = { overview: "聚合概览", results: "结果整体", intro: "引言", methods: "方法", backmatter: "附属·不生成", captions: "题注·不生成" };
  for (const c of browseData.chunks) {
    const li = document.createElement("li");
    li.dataset.index = c.index;
    const head = document.createElement("div");
    head.className = "chunk-item-title";
    head.textContent = chunkTitle(c);
    const meta = document.createElement("div");
    meta.className = "chunk-item-meta";
    const badges = [];
    if (c.role && c.role !== "other" && ROLE_BADGE[c.role]) badges.push(ROLE_BADGE[c.role]);
    if (c.premise) badges.push(`前提 ${(c.premiseRefs || []).length} 条`);
    if ((c.symbolRefs || []).length) badges.push(`符号 ${c.symbolRefs.length} 条`);
    if ((c.unresolvedRefs || []).length) badges.push(`未解析 ${c.unresolvedRefs.length} 条`);
    meta.textContent = `${c.charLen} 字符${badges.length ? " · " + badges.join(" · ") : ""}`;
    li.appendChild(head);
    li.appendChild(meta);
    if (c.skipGen) li.classList.add("skip-gen");
    li.addEventListener("click", () => showChunk(c.index));
    list.appendChild(li);
  }
  if (browseData.chunks.length) showChunk(browseData.chunks[0].index);
}

function showChunk(index) {
  const c = browseData.chunks.find((x) => x.index === index);
  if (!c) return;
  currentChunkIdx = index;
  document.querySelectorAll("#chunk-list li").forEach((el) => el.classList.toggle("active", Number(el.dataset.index) === index));
  const detail = $("chunk-detail");
  detail.innerHTML = "";
  const h = document.createElement("h3");
  h.className = "chunk-detail-title";
  h.textContent = chunkTitle(c);
  const meta = document.createElement("p");
  meta.className = "hint";
  const path = [...(c.chapterPath || []), ...(c.sectionPath || [])].filter(Boolean).join(" > ");
  meta.textContent = `${c.charLen} 字符${c.skipGen ? " · 不生成问题（保留为引用回溯目标）" : ""}${path ? ` · ${path}` : ""}${c.sourceRange ? ` · 原文行 ${c.sourceRange.startLine}-${c.sourceRange.endLine}` : ""}`;
  detail.appendChild(h);
  detail.appendChild(meta);

  // 前文前提包（引用回溯）：折叠显示
  if (c.premise) {
    const det = document.createElement("details");
    det.className = "premise-box";
    const sum = document.createElement("summary");
    sum.textContent = `前文前提引用（${(c.premiseRefs || []).length} 条 · 引用回溯自更早块，chunks-q 生成问题时注入）`;
    det.appendChild(sum);
    det.appendChild(mathPre("chunk-content", c.premise));
    detail.appendChild(det);
  }

  // 符号引用（补充定义，独立于正文；content 本身不含这些定义）
  if ((c.symbolRefs || []).length) {
    const det = document.createElement("details");
    det.className = "premise-box";
    const sum = document.createElement("summary");
    sum.textContent = `符号引用（${c.symbolRefs.length} 条${c.symbolRefsTruncated ? `，另有 ${c.symbolRefsTruncated} 条截断` : ""} · 仅补充定义，不修改正文）`;
    det.appendChild(sum);
    const ul = document.createElement("ul");
    ul.className = "symbol-list";
    for (const r of c.symbolRefs) {
      const li = document.createElement("li");
      const defs = (r.definitions || []).map((d) => d.meaning).filter(Boolean).join(" / ") || "（无定义）";
      li.textContent = `${r.symbol} — ${defs}（${r.status}${r.occurrences ? `，×${r.occurrences}` : ""}${r.resolvedBy ? `，${r.resolvedBy}` : ""}）`;
      ul.appendChild(li);
    }
    det.appendChild(ul);
    detail.appendChild(det);
  }

  // 未解析引用：找不到真实对象时明确标注，不用正文句子冒充
  if ((c.unresolvedRefs || []).length) {
    const det = document.createElement("details");
    det.className = "premise-box";
    const sum = document.createElement("summary");
    sum.textContent = `未解析引用（${c.unresolvedRefs.length} 条 · 目标对象未找到，未编造前提）`;
    det.appendChild(sum);
    const ul = document.createElement("ul");
    ul.className = "symbol-list";
    for (const r of c.unresolvedRefs) {
      const li = document.createElement("li");
      li.textContent = `${r.name || r.label} — ${r.reason || "未找到"}`;
      ul.appendChild(li);
    }
    det.appendChild(ul);
    detail.appendChild(det);
  }

  // 科学知识清单（可选 LLM 提取产物）：检测到已生成 <stem>-knowledge.jsonl 时同步显示。
  // 简洁样式：默认折叠；知识点 = 命题 + 徽章行 + 证据引用；关系 = 单行摘要。
  const krow = knowledgeRows.find((r) => r.chunkIndex === index);
  if (krow) {
    const pts = krow.knowledge || [];
    const rels = krow.relations || [];
    const ov = krow.chunkOverview || {};
    const stale = typeof c.charLen === "number" && typeof krow.charLen === "number" && c.charLen !== krow.charLen;
    const det = document.createElement("details");
    det.className = "kn-box";
    det.open = krow.extractionStatus !== "success";
    const sum = document.createElement("summary");
    if (krow.extractionStatus === "success") {
      sum.textContent = `✦ 科学知识清单 · ${pts.length} 知识点${rels.length ? ` · ${rels.length} 关系` : ""}${krow.cached ? " · 缓存" : ""}${stale ? " · 旧版结果（分块已更新）" : ""}`;
    } else if (krow.extractionStatus === "failed") {
      sum.textContent = "✦ 知识提取失败（重跑自动重试该块）";
    } else {
      sum.textContent = "✦ 本块未提取（空块或跳过）";
    }
    det.appendChild(sum);
    if (krow.extractionStatus === "failed") {
      const err = document.createElement("p");
      err.className = "kn-overview";
      err.textContent = krow.extractionError || "未知错误";
      det.appendChild(err);
    } else if (krow.extractionStatus === "success") {
      if (ov.mainPurpose) {
        const ovP = document.createElement("p");
        ovP.className = "kn-overview";
        ovP.textContent = `概览：${ov.mainPurpose}${ov.scope ? `（${ov.scope}）` : ""}`;
        det.appendChild(ovP);
      }
      if (pts.length) {
        const ol = document.createElement("ol");
        ol.className = "kn-list";
        for (const k of pts) {
          const li = document.createElement("li");
          const prop = document.createElement("div");
          prop.className = "kn-prop";
          prop.textContent = k.proposition;
          li.appendChild(prop);
          const badges = document.createElement("div");
          badges.className = "kn-badges";
          const chip = (text, hl) => {
            const b = document.createElement("span");
            b.className = "kn-badge" + (hl ? " hl" : "");
            b.textContent = text;
            return b;
          };
          badges.appendChild(chip(KN_LABELS.type[k.knowledgeType] || k.knowledgeType));
          badges.appendChild(chip(KN_LABELS.sig[k.scientificSignificance] || k.scientificSignificance, k.scientificSignificance === "high"));
          badges.appendChild(chip(KN_LABELS.gen[k.generalizability] || k.generalizability));
          if (k.quantitativeStatus && k.quantitativeStatus !== "not_applicable") badges.appendChild(chip(KN_LABELS.quan[k.quantitativeStatus] || k.quantitativeStatus));
          if (k.independentValue) badges.appendChild(chip("独立价值"));
          if (k.individualAssessment) {
            const kb = document.createElement("span");
            kb.className = "kn-badge" + (k.individualAssessment.disposition === "eligible" ? " hl" : k.individualAssessment.disposition === "exclude" ? " bad" : "");
            kb.textContent = KN_LABELS.keep[k.individualAssessment.disposition] || k.individualAssessment.disposition;
            badges.appendChild(kb);
          }
          const anchors = [...(k.keyEntities || []), ...(k.keyVariables || []), ...(k.keyProcesses || [])].filter(Boolean).slice(0, 8);
          if (anchors.length) {
            const anchorText = anchors.join(" ");
            badges.appendChild(chip("锚点 " + (anchorText.length > 48 ? anchorText.slice(0, 48) + "…" : anchorText)));
          }
          li.appendChild(badges);
          if ((k.sourceEvidence || []).length) {
            const ev = document.createElement("div");
            ev.className = "kn-evidence";
            const quote = k.sourceEvidence[0].length > 150 ? k.sourceEvidence[0].slice(0, 150) + "…" : k.sourceEvidence[0];
            ev.textContent = `❝ ${quote}${k.sourceEvidence.length > 1 ? `（等 ${k.sourceEvidence.length} 处）` : ""}❞`;
            li.appendChild(ev);
          }
          if (k.individualAssessment && k.individualAssessment.reason) {
            const kr = document.createElement("div");
            kr.className = "kn-evidence";
            kr.textContent = "评估理由：" + k.individualAssessment.reason;
            li.appendChild(kr);
          }
          ol.appendChild(li);
        }
        det.appendChild(ol);
      }
      if (rels.length) {
        const ul = document.createElement("ul");
        ul.className = "kn-rels";
        for (const r of rels) {
          const li = document.createElement("li");
          const text = r.relationship && r.relationship.length > 90 ? r.relationship.slice(0, 90) + "…" : r.relationship;
          li.textContent = `${r.source} → ${r.target}${r.relationType ? ` · ${r.relationType}` : ""}：${text}`;
          ul.appendChild(li);
        }
        det.appendChild(ul);
      }
    }
    detail.appendChild(det);
  }

  detail.appendChild(mathPre("chunk-content", c.content));
}

$("browse-btn").addEventListener("click", () =>
  openBrowse({ inputPath: $("browse-md").value.trim(), outDir: $("browse-outdir").value.trim() }).catch((e) =>
    alert("浏览失败: " + e.message)
  )
);
let currentChunkIdx = null;
$("browse-render-math").addEventListener("change", () => {
  if (browseData && currentChunkIdx !== null) showChunk(currentChunkIdx);
});

$("browse-open-btn").addEventListener("click", () => {
  if (browseData) api("/api/open-dir", { dir: browseData.outDir }).catch(() => {});
});

// 浏览区「生成知识清单（LLM）」：唯一的知识提取入口——对当前浏览文献的已有分块独立执行
//（不重切分）。异步任务：立即启动、前端轮询 /api/status 进度；已完成的块走缓存，0 次重复调用。
let knPollTimer = null;
function pollKnowledgeJob() {
  if (knPollTimer) clearInterval(knPollTimer);
  knPollTimer = setInterval(async () => {
    let k = null;
    try {
      k = (await api("/api/status")).knowledge || { running: false };
    } catch {
      return; // 网络抖动：下一轮重试
    }
    if (k.running) {
      if (browseData && k.stem === browseData.stem) {
        $("browse-summary").textContent = `知识提取中… ${k.done ?? 0}/${k.total ?? "?"} 块完成（可「停止」中断；已完成的块有缓存）`;
      }
      return;
    }
    clearInterval(knPollTimer);
    knPollTimer = null;
    $("browse-kn-btn").disabled = false;
    if (k.error) {
      $("browse-summary").textContent = "✗ 知识提取失败：" + k.error;
      addLog("fail", "知识提取失败", k.error);
      return;
    }
    if (k.stats) {
      const s = k.stats;
      $("browse-summary").textContent = `知识提取完成：成功 ${s.success}/${s.totalChunks}，知识点 ${s.knowledgePoints}，关系 ${s.relations}（缓存命中 ${s.cacheHits}）`;
      addLog("ok", "知识提取完成", `成功 ${s.success}/${s.totalChunks} · 知识点 ${s.knowledgePoints} · 关系 ${s.relations} · 缓存命中 ${s.cacheHits}`);
    } else {
      $("browse-summary").textContent = "知识提取任务已结束（服务可能重启过），清单已刷新";
    }
    if (browseData) await loadKnowledgePanel();
  }, 4000);
}

$("browse-kn-btn").addEventListener("click", async () => {
  if (!browseData) return;
  const chunksPath = browseData.outDir ? `${browseData.outDir.replace(/\/+$/, "")}/${browseData.stem}-chunks.jsonl` : "";
  if (!chunksPath) return alert("缺少输出目录，无法定位 -chunks.jsonl");
  $("browse-kn-btn").disabled = true;
  $("browse-summary").textContent = "启动知识提取…";
  try {
    const r = await api("/api/knowledge-extract", { chunksPath, force: false });
    addLog("", `${r.stem}（知识提取已启动）`, `共 ${r.total} 块；已完成的块自动跳过（0 次重复调用）`);
    $("browse-summary").textContent = `知识提取已启动：共 ${r.total} 块（已缓存的块自动跳过）`;
    pollKnowledgeJob();
  } catch (e) {
    $("browse-kn-btn").disabled = false;
    addLog("fail", `${browseData.stem}（知识提取启动失败）`, e.message);
    $("browse-summary").textContent = "✗ 知识提取启动失败：" + e.message;
  }
});

// 提示词预览（零 LLM）：后端返回运行时实际使用的统一提示词模板（与执行逐字一致，
// 设置编辑版优先，否则内置默认）。注入示例不再整份重复模板，只截取两处注入点
// 的实际上下文（配额句 + 正文注入位），避免满屏两份相同的 9k 字符模板。
$("kn-prompt-preview-btn").addEventListener("click", async () => {
  const out = $("kn-prompt-preview");
  const status = $("kn-prompt-status");
  try {
    scheduleSave();
    const r = await api("/api/knowledge-preview", {});
    out.classList.remove("hidden");
    const legend = r.placeholders.map((p) => `${p.name} = ${p.meaning}`).join("\n");
    const quotaLine = (r.example.match(/[^\n]*approximately \d+\.[^\n]*/) || ["（未找到配额句）"])[0].trim();
    const textTail = (r.example.match(/## Text to Analyze:\n([\s\S]*)$/) || [null, "（未找到注入位）"])[1].trim().slice(0, 200);
    out.textContent =
      `─── 实际使用的统一提示词模板（与执行逐字一致，仅 {{number}}/{{text}} 两处占位）───\n\n${r.template}\n\n` +
      `─── 占位符注入说明 ───\n${legend}\n\n` +
      `─── 注入效果（每次调用仅此两处被替换，其余逐字不变）───\n[{{number}} 注入处] …${quotaLine}…\n[{{text}} 注入处] ## Text to Analyze:\n${textTail}`;
    status.textContent = `✔ 提示词版本 ${r.promptVersion} #${r.promptHash}${r.overridden ? "（使用编辑版）" : "（内置默认）"} · 模型 ${r.model.modelId || "未配置"} · 每 ${r.knowledgePointLength} 字符约 1 知识点`;
  } catch (e) {
    out.classList.remove("hidden");
    out.textContent = "✗ 预览失败：" + e.message;
    status.textContent = "";
  }
});

// 恢复默认提示词：清空覆盖（内置模板即默认），保存设置后刷新预览状态
$("kn-prompt-restore-btn").addEventListener("click", () => {
  $("set-kn-prompt").value = "";
  scheduleSave();
  $("kn-prompt-status").textContent = "已恢复内置默认提示词（覆盖已清空；缓存将按新提示词哈希失效）";
});

// ---------------------------------------------------------------------------
// 文件/目录选择弹窗（服务端目录浏览）：
//   任务区「指定 md 文件」每行「选择…」、「输出目录」、「文献库根目录」、浏览区「选择文件…」共用。
//   mode=file → 列出 .md（排除 *-chunks.md 产物）与 *-chunks.jsonl，点 📄 写回目标输入框；
//   mode=dir  → 只列子目录（含 *-chunks 产物目录），进到目标目录后点「选择当前目录」写回。
// ---------------------------------------------------------------------------

const picker = { target: null, dir: "" };

/** 弹窗打开时定位：优先目标框里已有路径；否则退回最近用过的输出目录/文献库目录 */
function pickerStartDir(target) {
  const own = target && target.input ? target.input.value.trim() : "";
  if (own) return own;
  if (target && target.mode === "dir") {
    return $("output-dir").value.trim() || $("scan-root").value.trim() || $("browse-outdir").value.trim() || "/";
  }
  return $("browse-md").value.trim() || $("output-dir").value.trim() || $("scan-root").value.trim() || "/";
}

/** 路径写回目标输入框并触发 change（自动保存 + 防抖重扫任务清单） */
function setPickedPath(input, value) {
  if (!input) return;
  input.value = value;
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

async function loadPickDir(dir) {
  const mode = picker.target && picker.target.mode === "dir" ? "dir" : "file";
  try {
    const r = await api("/api/list-dir", { dir, mode });
    picker.dir = r.dir;
    $("pick-path").value = r.dir;
    const files = r.files || r.mdFiles || [];
    const list = $("pick-list");
    list.innerHTML = "";
    if (r.parent !== null && r.parent !== undefined) {
      const up = document.createElement("li");
      up.className = "pick-item dir";
      up.textContent = "📁 ..（上一级）";
      up.addEventListener("click", () => loadPickDir(r.parent).catch(() => {}));
      list.appendChild(up);
    }
    for (const d of r.dirs) {
      const li = document.createElement("li");
      li.className = "pick-item dir";
      li.textContent = "📁 " + d;
      li.addEventListener("click", () => loadPickDir(r.dir + (r.dir.endsWith("/") ? "" : "/") + d).catch(() => {}));
      list.appendChild(li);
    }
    for (const f of files) {
      const li = document.createElement("li");
      li.className = "pick-item file";
      li.textContent = (/\.jsonl$/i.test(f) ? "🗂 " : "📄 ") + f;
      li.addEventListener("click", () => {
        setPickedPath(picker.target && picker.target.input, r.dir + (r.dir.endsWith("/") ? "" : "/") + f);
        closePicker();
      });
      list.appendChild(li);
    }
    if (!r.dirs.length && !files.length) {
      const empty = document.createElement("li");
      empty.className = "pick-item";
      empty.textContent = mode === "dir" ? "（此目录没有子目录）" : "（此目录没有 md / -chunks.jsonl 文件）";
      list.appendChild(empty);
    }
    $("pick-hint").textContent = r.fallback
      ? `原路径不存在，已定位到最近的上级目录：${r.dir}`
      : mode === "dir"
        ? `当前目录：${r.dir}（点 📁 进入目标目录后按「选择当前目录」；隐藏目录与 "MinerU output" 已过滤）`
        : `当前目录：${r.dir}（点 📁 进入子目录，点 📄 填入该文件；可选 .md 与 *-chunks.jsonl，*-chunks.md 产物已过滤）`;
  } catch (e) {
    $("pick-hint").textContent = "✗ 读取目录失败：" + e.message;
  }
}

function openPicker(target) {
  picker.target = target || null;
  const isDir = !!target && target.mode === "dir";
  $("pick-choose-btn").classList.toggle("hidden", !isDir);
  $("pick-modal").classList.remove("hidden");
  loadPickDir(pickerStartDir(target)).catch(() => {});
}

function closePicker() {
  $("pick-modal").classList.add("hidden");
}

$("browse-pick-btn").addEventListener("click", () => openPicker({ mode: "file", input: $("browse-md") }));
$("scan-root-pick").addEventListener("click", () => openPicker({ mode: "dir", input: $("scan-root") }));
$("output-dir-pick").addEventListener("click", () => openPicker({ mode: "dir", input: $("output-dir") }));
$("pick-close-btn").addEventListener("click", closePicker);
$("pick-root-btn").addEventListener("click", () => loadPickDir("/").catch(() => {}));
$("pick-go-btn").addEventListener("click", () => loadPickDir($("pick-path").value.trim()).catch(() => {}));
$("pick-path").addEventListener("keydown", (e) => e.key === "Enter" && loadPickDir($("pick-path").value.trim()).catch(() => {}));
$("pick-choose-btn").addEventListener("click", () => {
  const target = picker.target;
  if (!target || target.mode !== "dir") return;
  const typed = $("pick-path").value.trim();
  if (typed && typed !== picker.dir) {
    // 地址栏里手改了路径：先加载它，确认后再点一次「选择当前目录」
    loadPickDir(typed).catch(() => {});
    return;
  }
  setPickedPath(target.input, picker.dir);
  closePicker();
});
$("pick-modal").addEventListener("click", (e) => {
  if (e.target === $("pick-modal")) closePicker();
});

// 模型配置同步：列出同目录下其他项目已保存的模型配置，一键导入本页
$("model-source").addEventListener("change", () => {
  $("model-sync-out").textContent = "";
});
$("model-sync-btn").addEventListener("click", () => {
  const src = modelSources.find((s) => s.project === $("model-source").value);
  if (!src) {
    $("model-sync-out").textContent = "✗ 请先在下拉里选择来源项目（下拉为空说明同目录下没有可导入的模型配置）";
    return;
  }
  const merged = { ...collectModels() };
  const keys = Object.keys(src.models).filter((k) => MODEL_KEYS.includes(k));
  if (!keys.length) {
    $("model-sync-out").textContent = `✗ ${src.project} 没有本工具用到的模型项（${MODEL_KEYS.join(" / ")}）`;
    return;
  }
  for (const key of keys) merged[key] = { ...merged[key], ...src.models[key] };
  renderModels(merged);
  scheduleSave();
  $("model-sync-out").textContent = `✔ 已从 ${src.project} 同步模型配置（${keys.join(" / ")}），已自动保存`;
});

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------

async function loadAbout() {
  try {
    const a = await api("/api/about");
    const body = $("about-body");
    body.innerHTML = "";
    const flow = document.createElement("div");
    flow.className = "about-block";
    const ft = document.createElement("b");
    ft.textContent = "运行流程（按当前设置）";
    flow.appendChild(ft);
    const ol = document.createElement("ol");
    ol.className = "about-flow";
    for (const line of a.flow) {
      const li = document.createElement("li");
      li.textContent = line;
      ol.appendChild(li);
    }
    flow.appendChild(ol);
    body.appendChild(flow);

    const files = document.createElement("details");
    files.className = "about-files";
    files.innerHTML = `<summary>项目文件（${a.files.length} 个，含大小与更新时间）</summary>`;
    const ul = document.createElement("ul");
    ul.className = "about-file-list";
    for (const f of a.files) {
      const li = document.createElement("li");
      li.textContent = `${f.path}  （${f.size} B · ${f.mtime}）`;
      ul.appendChild(li);
    }
    files.appendChild(ul);
    body.appendChild(files);
  } catch {
    $("about-body").textContent = "（加载失败）";
  }
}

async function init() {
  document.querySelectorAll("input, textarea, select").forEach((el) => {
    el.addEventListener("change", scheduleSave);
  });
  try {
    const r = await api("/api/info");
    defaults = r.defaults || {};
    providers = r.providers || [];
  } catch {
    /* 忽略 */
  }
  try {
    const r = await api("/api/settings");
    applySettings(r.settings);
  } catch {
    /* 忽略 */
  }
  $("browse-render-math").checked = true; // 每次加载默认开启公式渲染（避免浏览器 reload 恢复旧状态）
  loadModelSources();
  loadAbout();
}

init();
