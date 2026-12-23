"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

// Simulate the window right after createDocWithMd: SQL has no row yet, but the
// block tree and block attributes are already available.
let sqlRows = [];
let blockInfo = null;
let blockAttrs = {};
const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === "siyuan") {
    return {
      fetchSyncPost: async (url) => {
        if (url.endsWith("/query/sql")) return { code: 0, data: sqlRows };
        if (url.endsWith("/block/getBlockInfo")) {
          return blockInfo
            ? { code: 0, data: blockInfo }
            : { code: -1, msg: "not found" };
        }
        if (url.endsWith("/attr/getBlockAttrs")) return { code: 0, data: blockAttrs };
        return { code: 0, data: null };
      },
      openTab() {},
      getAllEditor() {
        return [];
      },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const meetingStore = require("../src/meeting-store");

test("native audio changes control the recording shown by the plugin", async (t) => {
  const api = require("../src/siyuan-api");
  const attrs = { [meetingStore.ATTR.recordingId]: "recording", [meetingStore.ATTR.recordingAsset]: "assets/old.wav" };
  let audioSrc = "assets/new.wav";
  t.mock.method(api, "listChildDocs", async () => [{ id: "transcript" }]);
  t.mock.method(api, "listBlocksWithAttr", async () => [{ id: "audio-block", attrs, audioSrc }]);
  let result = await meetingStore.readRecordings({ id: "meeting" });
  assert.equal(result.recordings[0].assetPath, "assets/new.wav");
  assert.equal(result.recordings[0].peaksStale, true);
  audioSrc = "";
  result = await meetingStore.readRecordings({ id: "meeting" });
  assert.equal(result.recordings[0].deleted, true);
});

test("deleting a recording removes its unshared attachment while retaining transcript association", async (t) => {
  const api = require("../src/siyuan-api");
  const attrs = { [meetingStore.ATTR.recordingId]: "recording", [meetingStore.ATTR.recordingAsset]: "assets/audio.wav", [meetingStore.ATTR.recordingIndex]: "1" };
  const previousWindow = globalThis.window;
  globalThis.window = { siyuan: { config: { system: { dataDir: "/workspace/data" } } } };
  t.after(() => { globalThis.window = previousWindow; });
  t.mock.method(api, "listChildDocs", async () => [{ id: "transcript" }]);
  t.mock.method(api, "listBlocksWithAttr", async () => [{ id: "audio-block", attrs }]);
  t.mock.method(api, "sql", async () => [{ block_id: "audio-block" }]);
  t.mock.method(api, "resolveAssetPath", async () => "/workspace/data/assets/audio.wav");
  t.mock.method(api, "getBlockAttrs", async () => ({ ...attrs }));
  t.mock.method(api, "setBlockAttrs", async (_id, next) => Object.assign(attrs, next));
  const calls = [];
  t.mock.method(api, "post", async (endpoint, payload) => { calls.push({ endpoint, payload }); });
  await meetingStore.deleteRecording({ id: "meeting" }, "recording");
  assert.equal(calls[0].payload.path, "/data/assets/audio.wav");
  assert.equal(attrs[meetingStore.ATTR.recordingId], "recording");
  assert.equal(attrs[meetingStore.ATTR.recordingAsset], "");
  assert.equal(attrs[meetingStore.ATTR.recordingDeleted], "1");
});

test("deleting a recording with its transcript removes only that recording's transcript blocks", async (t) => {
  const api = require("../src/siyuan-api");
  const attrs = { [meetingStore.ATTR.recordingId]: "recording", [meetingStore.ATTR.recordingAsset]: "assets/audio.wav" };
  const previousWindow = globalThis.window;
  globalThis.window = { siyuan: { config: { system: { dataDir: "/workspace/data" } } } };
  t.after(() => { globalThis.window = previousWindow; });
  t.mock.method(api, "listChildDocs", async () => [{ id: "transcript" }]);
  t.mock.method(api, "listBlocksWithAttr", async (_id, attr) => attr === meetingStore.ATTR.recordingId
    ? [{ id: "audio-block", attrs }]
    : [{ id: "own-text", attrs: { [meetingStore.ATTR.transcriptRecording]: "recording" } },
      { id: "other-text", attrs: { [meetingStore.ATTR.transcriptRecording]: "other" } }]);
  t.mock.method(api, "sql", async () => [{ block_id: "audio-block" }]);
  t.mock.method(api, "resolveAssetPath", async () => "/workspace/data/assets/audio.wav");
  t.mock.method(api, "getBlockAttrs", async () => ({ ...attrs }));
  t.mock.method(api, "setBlockAttrs", async () => {});
  t.mock.method(api, "post", async () => {});
  let deleted;
  t.mock.method(api, "deleteBlocks", async (ids) => { deleted = ids; });
  await meetingStore.deleteRecording({ id: "meeting" }, "recording", { deleteTranscript: true });
  assert.deepEqual(deleted, ["own-text"]);
});

// Protect meeting-only vocabulary when metadata serialization changes.
test("meeting hotword choices survive reopening without changing unrelated attributes", async (t) => {
  const api = require("../src/siyuan-api");
  const files = new Map();
  meetingStore.setDataStorage({
    saveData: async (key, value) => files.set(key, JSON.stringify(value)),
    loadData: async (key) => JSON.parse(files.get(key)),
  });
  const attrs = { [meetingStore.ATTR.id]: "meeting-hotwords", [meetingStore.ATTR.mode]: "online" };
  const id = "20261028135318-8vni2st";
  t.mock.method(api, "getDocMeta", async () => ({ id, content: "会议", box: "notebook" }));
  t.mock.method(api, "getBlockAttrs", async () => ({ ...attrs }));
  t.mock.method(api, "setBlockAttrs", async (_id, patch) => Object.assign(attrs, patch));
  await meetingStore.saveHotwords(id, { hotwords: "星河，晓岚 星河", excludedHotwords: ["云芽租"], useGlobalHotwords: false });
  const reopened = await meetingStore.getMeeting(id);
  assert.deepEqual(reopened.hotwords, ["星河", "晓岚"]);
  assert.deepEqual(reopened.excludedHotwords, ["云芽租"]);
  assert.equal(reopened.useGlobalHotwords, false);
  assert.equal(reopened.mode, "online");
  assert.deepEqual(JSON.parse(files.get(`meetings/${id}-hotwords.json`)), {
    hotwords: ["星河", "晓岚"], excludedHotwords: ["云芽租"], useGlobalHotwords: false,
  });
});

test("a newly created meeting falls back to block info while SQL catches up", async () => {
  sqlRows = [];
  blockInfo = { rootTitle: "会议 2026-10-26 14:30", box: "20261026135318-8vni2st", path: "/会议" };
  blockAttrs = {
    "custom-meeting-id": "meeting-1",
    "custom-meeting-started": "2026-10-26T14:30:00.000Z",
    "custom-meeting-status": "draft",
    "custom-meeting-mode": "online",
    "custom-meeting-segments": "0",
  };
  const meeting = await meetingStore.getMeeting("20261026135318-8vni2st");
  assert.equal(meeting.id, "20261026135318-8vni2st");
  assert.equal(meeting.title, "会议 2026-10-26 14:30");
  assert.equal(meeting.notebookId, "20261026135318-8vni2st");
  assert.equal(meeting.meetingId, "meeting-1");
  assert.equal(meeting.isMeeting, true);
  assert.equal(meeting.mode, "online");
});

// A future change to notebook selection must not scatter new meetings at the root.
test("new meetings share the selected notebook meeting directory while keeping notes on the meeting document", async (t) => {
  const api = require("../src/siyuan-api");
  const directoryId = "20261029100000-abcdefg";
  const meetingId = "20261029100100-abcdefg";
  const writes = [];
  let directory = [];
  t.mock.method(api, "sql", async () => directory);
  t.mock.method(api, "createDoc", async (payload) => {
    writes.push(payload);
    if (payload.title === "会议") { directory = [{ id: directoryId }]; return directoryId; }
    return meetingId;
  });
  t.mock.method(api, "setBlockAttrs", async () => {});
  t.mock.method(api, "getDocMeta", async () => ({ id: meetingId, box: "notebook", content: "评审" }));
  await meetingStore.createMeeting({ title: "评审", notebookId: "notebook" });
  await meetingStore.createMeeting({ title: "复盘", notebookId: "notebook" });
  assert.deepEqual(writes, [
    { notebookId: "notebook", title: "会议", markdown: "" },
    { notebookId: "notebook", parentID: directoryId, title: "评审", markdown: "" },
    { notebookId: "notebook", parentID: directoryId, title: "复盘", markdown: "" },
  ]);
});

test("creating transcript and summary children keeps the native documents free of navigation", async (t) => {
  const api = require("../src/siyuan-api");
  const parent = "20261029100000-abcdefg";
  const transcript = "20261029100100-abcdefg";
  const summary = "20261029100200-abcdefg";
  const docs = new Map([[parent, [{ id: "note", markdown: "**保留原始笔记**" }]]]);
  const children = [];
  t.mock.method(api, "listChildDocs", async (_id, kind) => children.filter((child) => child.attrs[meetingStore.ATTR.child] === kind));
  t.mock.method(api, "createDoc", async ({ title, parentID }) => {
    assert.equal(parentID, parent);
    const id = title === "转写" ? transcript : summary;
    docs.set(id, []);
    return id;
  });
  t.mock.method(api, "setBlockAttrs", async (id, attrs) => children.push({ id, attrs }));
  t.mock.method(api, "prependMarkdownRaw", async (id, markdown) => docs.get(id).unshift({ markdown }));
  t.mock.method(api, "getDocMarkdown", async (id) => docs.get(id).map((block) => block.markdown).join("\n\n"));
  const meeting = { id: parent, notebookId: "notebook" };
  assert.equal(await meetingStore.ensureTranscriptDoc(meeting), transcript);
  await meetingStore.ensureSummaryDoc(meeting);
  assert.equal(await meetingStore.ensureTranscriptDoc(meeting), transcript);
  assert.equal(await meetingStore.readBodyMarkdown(parent), "**保留原始笔记**");
  assert.deepEqual([...docs.values()], [[{ id: "note", markdown: "**保留原始笔记**" }], [], []]);
});

test("an old meeting with only a transcript link and a native empty paragraph has no notes", async (t) => {
  const api = require("../src/siyuan-api");
  const navigation = { id: "link", type: "p", markdown: "((20261125141629-riqa4ay '转写'))",
    attrs: { [meetingStore.ATTR.navigation]: "transcript" } };
  const blocks = [navigation, { id: "blank", type: "p", attrs: {} }];
  t.mock.method(api, "getDocMarkdown", async () => navigation.markdown + "\n\n\u200d");
  t.mock.method(api, "listBlocksWithAttr", async () => blocks);
  assert.equal(await meetingStore.readBodyMarkdown("meeting"), "");
});

// A completed transcription must not schedule a second paid repair from a stale file.
test("clearing transcription gaps supersedes saved ranges when the meeting reopens", async (t) => {
  const api = require("../src/siyuan-api");
  const meeting = { id: "20261029100000-abcdefg" };
  const block = { id: "20261029100100-abcdefg", attrs: { [meetingStore.ATTR.recordingId]: "recording" } };
  const files = new Map();
  meetingStore.setDataStorage({
    saveData: async (key, value) => files.set(key, JSON.stringify(value)),
    loadData: async (key) => JSON.parse(files.get(key)),
  });
  t.mock.method(api, "listChildDocs", async () => [{ id: "transcript" }]);
  t.mock.method(api, "listBlocksWithAttr", async () => [block]);
  t.mock.method(api, "setBlockAttrs", async (_id, patch) => Object.assign(block.attrs, patch));
  const gaps = [{ startMs: 1000, endMs: 5000, channel: 0 }];
  await meetingStore.updateRecordingTranscription(meeting, "recording", { gaps });
  assert.deepEqual((await meetingStore.readTranscriptData(meeting)).recordings[0].gaps, gaps);
  await meetingStore.updateRecordingTranscription(meeting, "recording", { gaps: [] });
  assert.deepEqual((await meetingStore.readTranscriptData(meeting)).recordings[0].gaps, []);
});
