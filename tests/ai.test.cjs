"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { getEditingModel, streamSummary } = require("../src/ai");

test("generation resolves the explicit kernel configuration rather than stale window settings", () => {
  const stale = { editing: { modelId: "selected" }, providers: [{ apiKey: "stale-key", models: [{ id: "selected", name: "synthetic" }] }] };
  const current = { ...stale, providers: [{ ...stale.providers[0], apiKey: "current-key" }] };
  global.window = { siyuan: { config: { ai: stale } } };
  try {
    assert.equal(getEditingModel(current).provider.apiKey, "current-key");
    assert.equal(getEditingModel().provider.apiKey, "stale-key");
    assert.equal(getEditingModel(null), null);
  } finally {
    delete global.window;
  }
});

test("AI failures distinguish authentication from request denial and retain only recognized error identifiers", async (t) => {
  let status, body;
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const resolved = { provider: { baseURL: `http://127.0.0.1:${server.address().port}`, protocol: "openai" }, model: { name: "synthetic" }, editing: {} };
  for (const item of [
    { status: 401, code: "invalid_api_key", category: "authentication", savedCode: "invalid_api_key" },
    { status: 403, code: "private-user-material", category: "permission", savedCode: "" },
    { status: 403, code: "model_not_found", category: "model", savedCode: "model_not_found" },
  ]) {
    status = item.status;
    body = { error: { code: item.code, message: "private API key and meeting text" } };
    await assert.rejects(streamSummary({ system: "synthetic", user: "test", resolved }), (error) => {
      assert.deepEqual({ httpStatus: error.httpStatus, category: error.category, serviceCode: error.serviceCode }, {
        httpStatus: item.status, category: item.category, serviceCode: item.savedCode,
      });
      return true;
    });
  }
});

test("a split reasoning block and title are never part of the meeting minutes", () => {
  const { summaryOutput } = require("../src/ai");
  const prefix = "<think>未公开推理\n多行</think>\n[建议标题] 上线安排\n";
  for (let n = 1; n <= prefix.length; n++) {
    assert.equal(summaryOutput(prefix.slice(0, n), true, true).markdown, "");
  }
  assert.deepEqual(summaryOutput(prefix + "• 周五上线", true), {
    title: "上线安排", markdown: "- 周五上线",
  });
  assert.throws(() => summaryOutput("结论\n<think>未结束", false));
});

// A trailing completion marker must not turn a corrupted stream into saved minutes.
test("a damaged AI event aborts the summary even if the service reports completion", async (t) => {
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end('data: {"choices":[{"delta":{"content":"开头"}}]}\n\ndata: {"choices":[bad]}\n\ndata: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const resolved = { provider: { baseURL: `http://127.0.0.1:${server.address().port}`, protocol: "openai" }, model: { name: "synthetic" }, editing: {} };
  await assert.rejects(streamSummary({ system: "test", user: "test", resolved }), { code: "INVALID_RESPONSE" });
});
