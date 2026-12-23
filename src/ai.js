"use strict";

const http = require("node:http");
const https = require("node:https");
const { URL } = require("node:url");
const TRUNCATION_NOTE = "> 注意：模型输出达到长度上限，纪要可能不完整。请重新生成，或只用笔记/选择部分录音段。";

function aiConfig() {
  return window.siyuan?.config?.ai || null;
}

/**
 * Resolve the same model SiYuan uses for editor AI. Meeting summaries follow the
 * user's existing AI configuration instead of introducing a second provider list.
 */
function getEditingModel(ai = aiConfig()) {
  if (!ai || !Array.isArray(ai.providers)) return null;
  const editing = ai.editing?.modelId ? ai.editing : ai.agent || {};
  const modelId = String(editing.modelId || "").trim();
  if (!modelId) return null;

  for (const provider of ai.providers) {
    if (!provider || provider.enabled === false) continue;
    const model = (provider.models || []).find(
      (item) => item && item.enabled !== false && (item.id === modelId || item.name === modelId),
    );
    if (model) {
      return { provider, model, editing, ai };
    }
  }
  return null;
}

function isConfigured() {
  return Boolean(getEditingModel());
}

function joinEndpoint(baseURL, protocol) {
  const base = String(baseURL || "").trim().replace(/\/+$/, "");
  if (!base) throw new Error("AI 服务地址为空");
  const kind = String(protocol || "").toLowerCase();
  if (kind.includes("anthropic")) {
    return /\/v1$/i.test(base) ? `${base}/messages` : `${base}/v1/messages`;
  }
  if (kind.includes("responses")) {
    return /\/v1$/i.test(base) ? `${base}/responses` : `${base}/v1/responses`;
  }
  if (/\/chat\/completions$/i.test(base)) return base;
  return /\/v1$/i.test(base) ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
}

function requestHeaders(provider, protocol) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    "User-Agent": "SiYuan-Meeting/0.1.1",
    ...(provider.headers || {}),
  };
  const kind = String(protocol || "").toLowerCase();
  if (kind.includes("anthropic")) {
    headers["anthropic-version"] = "2023-06-01";
    if (provider.apiKey) headers["x-api-key"] = provider.apiKey;
  } else if (provider.apiKey) {
    headers.Authorization = `Bearer ${provider.apiKey}`;
  }
  return headers;
}

function buildPayload({ provider, model, editing }, system, user, protocol) {
  const kind = String(protocol || "").toLowerCase();
  const modelName = model.name || model.id;
  const temperature = Number.isFinite(Number(editing.temperature)) ? Number(editing.temperature) : 0.3;
  const maxTokens = Number(editing.maxCompletionTokens) || 0;

  if (kind.includes("anthropic")) {
    return {
      model: modelName,
      system,
      messages: [{ role: "user", content: user }],
      max_tokens: maxTokens || 8192,
      temperature,
      stream: true,
    };
  }
  if (kind.includes("responses")) {
    return {
      model: modelName,
      instructions: system,
      input: user,
      temperature,
      ...(maxTokens ? { max_output_tokens: maxTokens } : {}),
      stream: true,
    };
  }
  return {
    model: modelName,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    temperature,
    ...(maxTokens ? { max_tokens: maxTokens } : {}),
    stream: true,
  };
}

function textFromOpenAIJson(data) {
  return data?.choices?.[0]?.message?.content || "";
}

function textFromAnthropicJson(data) {
  return (data?.content || [])
    .filter((block) => block?.type === "text")
    .map((block) => block.text)
    .join("");
}

function textFromResponsesJson(data) {
  if (typeof data?.output_text === "string") return data.output_text;
  return (data?.output || [])
    .flatMap((item) => item?.content || [])
    .filter((block) => block?.type === "output_text")
    .map((block) => block.text)
    .join("");
}

function serviceFailure(status = 0, serviceCode = "") {
  // Provider error messages may echo credentials or meeting text. Only retain
  // known error identifiers; never expose or persist the response body.
  const codes = ["invalid_api_key", "authentication_error", "permission_denied", "permission_error", "model_not_found", "insufficient_quota", "rate_limit_exceeded", "context_length_exceeded"];
  const knownCode = codes.includes(serviceCode) ? serviceCode : "";
  let category = "service";
  let message = "AI 服务未能完成本次纪要。请检查网络和思源 AI 设置后重试。";
  if (status === 401 || ["invalid_api_key", "authentication_error"].includes(knownCode)) {
    category = "authentication";
    message = "AI 服务鉴权失败。请检查思源中的 AI 密钥或登录状态。";
  } else if (knownCode === "model_not_found") {
    category = "model";
    message = "AI 服务无法使用当前模型。请检查思源中的模型名称及访问权限。";
  } else if (status === 403 || ["permission_denied", "permission_error"].includes(knownCode)) {
    category = "permission";
    message = "AI 服务拒绝了这次生成。请检查模型访问权限或服务限制。";
  } else if (status === 402 || knownCode === "insufficient_quota") {
    category = "balance";
    message = "AI 服务可用额度不足。请检查服务账户的余额或额度。";
  } else if (status === 429 || knownCode === "rate_limit_exceeded") {
    category = "rate-limit";
    message = "AI 服务当前请求过多。请稍后手动重试。";
  } else if (status === 413 || knownCode === "context_length_exceeded") {
    category = "capacity";
    message = "本次会议内容超出 AI 服务的处理范围。请选择较少的录音段后重试。";
  }
  return Object.assign(new Error(message), { httpStatus: status, category, serviceCode: knownCode });
}

function responseErrorCode(data) {
  const error = data?.error || data?.response?.error;
  return error?.code || error?.type || "";
}

/**
 * Make a streaming chat request with Node's http stack. The SiYuan renderer is
 * an http origin; Node avoids browser CORS while keeping provider credentials
 * inside the local process.
 */
function requestStream(urlString, headers, payload, { signal, onDelta } = {}) {
  if (signal?.aborted) return Promise.reject(new Error("已取消生成"));
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const transport = url.protocol === "http:" ? http : https;
    const body = JSON.stringify(payload);
    const request = transport.request(
      url,
      {
        method: "POST",
        headers: {
          ...headers,
          "Content-Length": Buffer.byteLength(body),
        },
        timeout: 120000,
      },
      (response) => {
        const status = response.statusCode || 0;
        const contentType = String(response.headers["content-type"] || "");
        let buffer = "";
        let full = "";
        let truncated = false;
        let completed = false;
        const finish = () => {
          if (truncated) {
            const note = `\n\n${TRUNCATION_NOTE}`;
            full += note;
            onDelta?.(note, full);
          }
          return full;
        };

        if (status < 200 || status >= 300) {
          const chunks = [];
          let bytes = 0;
          response.on("data", (chunk) => {
            bytes += chunk.length;
            if (bytes <= 65536) chunks.push(chunk);
          });
          response.on("end", () => {
            let code = "";
            if (bytes <= 65536) {
              try { code = responseErrorCode(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { /* Non-JSON errors retain their HTTP status. */ }
            }
            reject(serviceFailure(status, code));
          });
          response.on("error", () => reject(serviceFailure()));
          return;
        }

        const emit = (text) => {
          if (!text) return;
          full += text;
          onDelta?.(text, full);
        };

        if (contentType.includes("application/json")) {
          const chunks = [];
          response.on("data", (chunk) => chunks.push(chunk));
          response.on("end", () => {
            try {
              const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
              if (data?.error || data?.status === "failed") {
                reject(serviceFailure(status, responseErrorCode(data)));
                return;
              }
              const text =
                textFromOpenAIJson(data) || textFromAnthropicJson(data) || textFromResponsesJson(data);
              truncated =
                data?.choices?.[0]?.finish_reason === "length" ||
                data?.stop_reason === "max_tokens" ||
                data?.status === "incomplete";
              emit(text);
              resolve(finish());
            } catch {
              reject(new Error("AI 返回的内容无法读取，请稍后重试。"));
            }
          });
          response.on("error", () => reject(serviceFailure()));
          return;
        }

        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          buffer += chunk;
          let newline;
          while ((newline = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (!line || !line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (!data) continue;
            if (data === "[DONE]") {
              completed = true;
              continue;
            }
            let event;
            try {
              event = JSON.parse(data);
              if (!event || typeof event !== "object" || Array.isArray(event)) throw new Error("Invalid event");
            } catch {
              reject(Object.assign(new Error("AI 返回的纪要数据损坏，本次内容未保存。"), { code: "INVALID_RESPONSE" }));
              response.destroy();
              return;
            }
            if (event.error || event.type === "error" || event.type === "response.failed") {
              response.destroy();
              reject(serviceFailure(status, responseErrorCode(event)));
              return;
            }
            if (event.type === "message_stop") {
              completed = true;
            } else if (event.type === "content_block_delta" && event.delta?.type === "text_delta") {
              emit(event.delta.text);
            } else if (event.type === "message_delta" && event.delta?.stop_reason === "max_tokens") {
              truncated = true;
            } else if (event.type === "response.output_text.delta") {
              emit(event.delta);
            } else if (event.type === "response.completed" || event.type === "response.incomplete") {
              completed = true;
              if (!full && event.response) emit(textFromResponsesJson(event.response));
              if (event.response?.status === "incomplete") truncated = true;
            } else {
              const choice = event.choices?.[0];
              if (choice?.finish_reason) completed = true;
              if (choice?.finish_reason === "length") truncated = true;
              const text = choice?.delta?.content;
              if (typeof text === "string") emit(text);
            }
          }
        });
        response.on("end", () => {
          if (!completed) {
            reject(new Error("AI 连接在纪要完成前中断，本次内容尚未保存。请重新生成。"));
            return;
          }
          resolve(finish());
        });
        response.on("error", () => reject(serviceFailure()));
      },
    );

    const abort = () => request.destroy(new Error("已取消生成"));
    signal?.addEventListener("abort", abort, { once: true });
    request.on("timeout", () => request.destroy(new Error("AI 服务长时间未响应，请稍后重试。")));
    request.on("error", () => {
      signal?.removeEventListener("abort", abort);
      reject(signal?.aborted ? new Error("已取消生成") : serviceFailure());
    });
    request.on("close", () => signal?.removeEventListener("abort", abort));
    request.write(body);
    request.end();
  });
}

async function kernelCompletion(system, user, { signal, onDelta } = {}) {
  if (signal?.aborted) throw new Error("已取消生成");
  const send = async (msg) => {
    const response = await fetch("/api/ai/chatGPT", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ msg }),
      signal,
    });
    if (!response.ok) throw serviceFailure(response.status);
    const data = await response.json();
    if (data.code !== 0) throw serviceFailure();
    return String(data.data || "");
  };
  // The kernel's editor endpoint keeps a conversation cache. Clear it so a
  // meeting summary cannot inherit an unrelated editor conversation.
  await send("Clear context");
  const text = await send(`${system}\n\n${user}`);
  if (!text.trim()) throw new Error("AI 没有返回内容，请检查思源 AI 配置");
  onDelta?.(text, text);
  return text;
}

/**
 * Stream a summary. Returns the complete text. Callers are responsible for
 * persisting the result only after this promise resolves.
 */
async function streamSummary({ system, user, signal, onDelta, resolved = getEditingModel() }) {
  if (signal?.aborted) throw new Error("已取消生成");
  if (!resolved) throw new Error("尚未配置 AI：请在思源设置中配置 AI 模型");
  const { provider, editing } = resolved;
  const protocol = String(provider.protocol || "").toLowerCase();
  const authType = String(provider.authType || "").toLowerCase();

  const supportedProtocol =
    !protocol ||
    protocol.includes("anthropic") ||
    protocol.includes("responses") ||
    protocol.includes("openai") ||
    protocol.includes("chat-completions");
  if (authType === "chatgpt" || !supportedProtocol) {
    return kernelCompletion(system, user, { signal, onDelta });
  }

  const endpoint = joinEndpoint(provider.baseURL, protocol);
  const headers = requestHeaders(provider, protocol);
  const payload = buildPayload(resolved, system, user, protocol);
  const text = await requestStream(endpoint, headers, payload, { signal, onDelta });
  if (!text.trim()) throw new Error("AI 没有返回内容");
  return text;
}

// Parse the accumulated response at preview cadence and again before saving.
// A reasoning tag or the title line may span any number of SSE events.
function summaryOutput(raw, suggestTitle, streaming = false) {
  let body = "";
  let depth = 0;
  let fence = "";
  for (const line of raw.split("\n")) {
    const boundary = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence || (boundary && !depth)) {
      if (!fence) fence = boundary;
      else if (boundary?.startsWith(fence) && line.trim() === boundary) fence = "";
      body += line + "\n";
      continue;
    }
    let visible = "";
    let start = 0;
    for (const match of line.matchAll(/<\/?think\s*>/gi)) {
      if (!depth) visible += line.slice(start, match.index);
      depth = match[0][1] === "/" ? Math.max(0, depth - 1) : depth + 1;
      start = match.index + match[0].length;
    }
    if (!depth) visible += line.slice(start) + "\n";
    body += visible.replace(/^(\s*)•[ \t]+/, "$1- ");
  }
  if (depth && !streaming) throw new Error("AI 推理内容未结束，请重新生成。");
  body = body.trim();
  if (streaming) body = body.replace(/<\/?(?:t|th|thi|thin|think)?$/i, "");
  let title = "";
  const marker = "[建议标题]";
  if (suggestTitle && body.startsWith(marker)) {
    const line = body.indexOf("\n");
    if (line < 0) return { title, markdown: "" };
    const name = body.slice(marker.length, line).replace(/^[：:\s]+/, "").trim();
    if (name && !/[\p{Cc}<>\\/]/u.test(name)) title = name;
    body = body.slice(line + 1).trimStart();
  } else if (suggestTitle && streaming && marker.startsWith(body)) {
    body = "";
  }
  return { title, markdown: body === TRUNCATION_NOTE ? "" : body };
}

module.exports = {
  summaryOutput,
  aiConfig,
  getEditingModel,
  isConfigured,
  streamSummary,
  joinEndpoint,
  buildPayload,
};
