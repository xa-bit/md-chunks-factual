"use strict";

/**
 * LLM 输出解析工具。
 * 借用自 easy-dataset lib/llm/common/util.js（extractJsonFromLLMOutput / safeParseJSON /
 * extractThinkChain / extractAnswer）；上游依赖的 jsonrepair 包未随迁，
 * 对格式略乱的 JSON 回退为「括号配对截取 + 二次解析」，标准输出行为与上游一致。
 */

function tryJsonRepair(s) {
  // 轻量修复：补全字符串外的括号（应对模型截断），仅尽力而为
  let out = s;
  let inStr = false;
  let esc = false;
  const stack = [];
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{" || ch === "[") stack.push(ch);
    else if (ch === "}" || ch === "]") {
      const open = stack.pop();
      if (ch === "}" && open !== "{") out = out.slice(0, i) + out.slice(i + 1);
      if (ch === "]" && open !== "[") out = out.slice(0, i) + out.slice(i + 1);
    }
  }
  if (inStr) out += '"';
  while (stack.length) out += stack.pop() === "{" ? "}" : "]";
  try {
    return JSON.parse(out);
  } catch {
    return undefined;
  }
}

/**
 * 收集文本中所有顶层括号配对完整的 JSON 值区间（单趟字符串感知扫描）。
 * 字符串内部的 {}/[] 不参与配对；散落/错配的闭括号视为结构断裂，重开扫描。
 */
function topLevelJsonSpans(s) {
  const spans = [];
  const stack = [];
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      continue;
    }
    if (c === "{" || c === "[") stack.push({ ch: c, start: i });
    else if (c === "}" || c === "]") {
      const top = stack.pop();
      if (!top) continue; // 散落的闭括号：忽略
      if ((c === "}" && top.ch !== "{") || (c === "]" && top.ch !== "[")) {
        stack.length = 0; // 错配：结构已坏，其后内容重新开始
        continue;
      }
      if (!stack.length) spans.push({ start: top.start, end: i });
    }
  }
  return spans;
}

/**
 * 从文本中提取最后一个括号配对完整的 JSON 值。
 * 用途：推理型模型把思维链泄漏进 content 时，真正的 JSON 答案通常位于推理文本之后；
 * 逐个取顶层完整值（从最后一个向前）尝试解析，比"首括号到尾括号截取"更能命中。
 */
function extractLastBalancedJson(text) {
  const s = String(text ?? "");
  const spans = topLevelJsonSpans(s);
  for (let i = spans.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(s.slice(spans[i].start, spans[i].end + 1));
    } catch {
      /* 该片段不合法，向前找更早的完整值 */
    }
  }
  return undefined;
}

function extractJsonDetailed(output) {
  let text = String(output ?? "");
  if (text.trim().startsWith("<think")) {
    text = extractAnswer(text);
  }
  try {
    return { value: JSON.parse(text), repaired: false };
  } catch {
    /* 继续 */
  }
  const jsonStart = text.indexOf("```json");
  const jsonEnd = text.lastIndexOf("```");
  if (jsonStart !== -1 && jsonEnd !== -1) {
    const match = /```json\s*([\s\S]*?)```/.exec(text);
    if (match) {
      const jsonString = match[1].trim();
      try {
        return { value: JSON.parse(jsonString), repaired: false };
      } catch {
        // 与原实现一致：围栏块存在时只修围栏内容，修复失败即返回（不落到后面的兜底路径）
        const repaired = tryJsonRepair(jsonString);
        return repaired !== undefined ? { value: repaired, repaired: true } : { value: undefined, repaired: false };
      }
    }
  }
  // 无围栏：尝试括号配对截取后再解析
  const first = text.search(/[[{]/);
  const lastCurly = text.lastIndexOf("}");
  const lastSquare = text.lastIndexOf("]");
  const last = Math.max(lastCurly, lastSquare);
  if (first !== -1 && last > first) {
    const slice = text.slice(first, last + 1);
    try {
      return { value: JSON.parse(slice), repaired: false };
    } catch {
      const repaired = tryJsonRepair(slice);
      if (repaired !== undefined) return { value: repaired, repaired: true };
    }
  }
  // 思维链泄漏兜底：取最后一个括号配对完整的 JSON 值（真正的答案通常在推理文本之后）
  const lastBalanced = extractLastBalancedJson(text);
  if (lastBalanced !== undefined) return { value: lastBalanced, repaired: false };
  const repaired = tryJsonRepair(text);
  if (repaired !== undefined) return { value: repaired, repaired: true };
  return { value: undefined, repaired: false };
}

function extractJsonFromLLMOutput(output) {
  return extractJsonDetailed(output).value;
}

function safeParseJSON(output) {
  const parsed = extractJsonFromLLMOutput(output);
  if (parsed !== undefined) return parsed;
  return String(output ?? "");
}

function extractThinkChain(text) {
  const startTags = ["think", "thinking"].map((t) => "<" + t);
  const endTags = ["think", "thinking"].map((t) => "</" + t);
  const str = String(text ?? "");
  for (let i = 0; i < startTags.length; i++) {
    const startIndex = str.indexOf(startTags[i]);
    if (startIndex !== -1) {
      const endIndex = str.indexOf(endTags[i], startIndex + startTags[i].length);
      if (endIndex === -1) return "";
      return str.slice(startIndex + startTags[i].length, endIndex).trim();
    }
  }
  return "";
}

function extractAnswer(text) {
  const str = String(text ?? "");
  const startTags = ["think", "thinking"].map((t) => "<" + t);
  const endTags = ["think", "thinking"].map((t) => "</" + t);
  for (let i = 0; i < startTags.length; i++) {
    const start = startTags[i];
    const end = endTags[i];
    if (str.includes(start) && str.includes(end)) {
      const partsBefore = str.split(start);
      const partsAfter = partsBefore[1].split(end);
      return (partsBefore[0].trim() + " " + partsAfter[1].trim()).trim();
    }
  }
  return str;
}

/** 从多种可能的响应包裹结构中取出有效载荷 */
function unwrap(json) {
  if (json && typeof json === "object" && "data" in json && json.data !== null && json.data !== undefined) {
    if (json.code !== undefined && json.code !== 0) return json;
    return json.data;
  }
  return json;
}

module.exports = { extractJsonFromLLMOutput, extractJsonDetailed, safeParseJSON, extractThinkChain, extractAnswer, unwrap, topLevelJsonSpans, extractLastBalancedJson };
