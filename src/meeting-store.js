"use strict";

const { randomUUID } = require("./util");
const path = require("node:path");
const api = require("./siyuan-api");
const { parseHotwords } = require("./hotwords");
const {
  sha256,
  escapeIal,
  defaultMeetingTitle,
  isBlockId,
  isAssetPath,
  sqlString,
} = require("./util");

const ATTR = {
  id: "custom-meeting-id",
  started: "custom-meeting-started",
  firstRecorded: "custom-meeting-first-recorded",
  status: "custom-meeting-status",
  mode: "custom-meeting-mode",
  segments: "custom-meeting-segments",
  preNotes: "custom-meeting-pre-notes",
  child: "custom-meeting-child",
  parent: "custom-meeting-parent",
  recordingId: "custom-recording-id",
  recordingIndex: "custom-recording-index",
  recordingStarted: "custom-recording-started",
  recordingData: "custom-recording-data",
  recordingSource: "custom-recording-source",
  recordingName: "custom-recording-name",
  recordingFormat: "custom-recording-format",
  recordingAsset: "custom-recording-asset",
  recordingDeleted: "custom-recording-deleted",
  recordingInterrupted: "custom-recording-interrupted",
  transcriptionStatus: "custom-recording-transcription-status",
  transcriptionError: "custom-recording-transcription-error",
  transcriptionIssue: "custom-recording-transcription-issue",
  transcriptionGaps: "custom-recording-transcription-gaps",
  transcriptionFingerprint: "custom-recording-transcription-fingerprint",
  realtimeEnabled: "custom-recording-realtime-enabled",
  recordingDevice: "custom-recording-device",
  transcriptMeeting: "custom-transcript-meeting",
  transcriptRecording: "custom-transcript-recording",
  transcriptStart: "custom-transcript-start",
  transcriptEnd: "custom-transcript-end",
  transcriptSpeaker: "custom-transcript-speaker",
  transcriptChannel: "custom-transcript-channel",
  transcriptLabel: "custom-transcript-label",
  transcriptNotice: "custom-transcript-notice",
  summaryGeneratedAt: "custom-summary-generated-at",
  summarySources: "custom-summary-sources",
  summaryFingerprint: "custom-summary-fingerprint",
  summaryTemplate: "custom-meeting-summary-template",
  summaryBasis: "custom-summary-basis",
  hotwordData: "custom-meeting-hotword-data",
  realtimeHotwords: "custom-recording-realtime-hotwords",
  fileHotwords: "custom-recording-file-hotwords",
};

const MEETING_STATUS = {
  draft: "draft",
  recording: "recording",
  paused: "paused",
  done: "done",
};

let storage;

function setDataStorage(plugin) {
  storage = plugin;
}

function dataPath(id, kind) {
  if (!isBlockId(id)) throw new Error("会议数据地址无效");
  return `meetings/${id}-${kind}.json`;
}

async function saveData(id, kind, value) {
  const file = dataPath(id, kind);
  // The plugin SDK rejects failed writes with a kernel response, not an Error.
  const result = await storage.saveData(file, value).catch((cause) => {
    throw new Error("会议数据保存失败，请重试", { cause });
  });
  if (result?.code) throw new Error("会议数据保存失败，请重试");
}

function validWords(words) {
  return Array.isArray(words) && words.every((word) => typeof word === "string");
}

async function loadData(id, kind) {
  const value = await storage.loadData(dataPath(id, kind));
  if (kind === "hotwords" && validWords(value?.hotwords) && validWords(value.excludedHotwords)
    && typeof value.useGlobalHotwords === "boolean") {
    return { hotwords: parseHotwords(value.hotwords), excludedHotwords: parseHotwords(value.excludedHotwords),
      useGlobalHotwords: value.useGlobalHotwords };
  }
  if (kind === "recording" && Number.isFinite(value?.seconds) && value.seconds >= 0
    && Number.isInteger(value.sampleRate) && value.sampleRate >= 0
    && Number.isInteger(value.channels) && value.channels >= 0
    && Array.isArray(value.events) && value.events.every((event) => typeof event?.type === "string"
      && (event.elapsedMs === undefined || Number.isFinite(event.elapsedMs)))) {
    return { seconds: value.seconds, sampleRate: value.sampleRate, channels: value.channels, events: value.events };
  }
  if (kind === "gaps" && Array.isArray(value) && value.every((gap) => Number.isFinite(gap?.startMs)
    && gap.startMs >= 0 && Number.isFinite(gap.endMs) && gap.endMs > gap.startMs && Number.isInteger(gap.channel))) {
    return value;
  }
  throw new Error("会议数据缺失或格式错误，请检查思源同步后重试");
}

function meetingFrom(row, attrs = {}) {
  return {
    id: row.id,
    title: row.content,
    notebookId: row.box,
    hpath: row.hpath || "",
    meetingId: attrs[ATTR.id] || "",
    startedAt: attrs[ATTR.started] || "",
    firstRecordedAt: attrs[ATTR.firstRecorded] || "",
    status: attrs[ATTR.status] || "",
    mode: attrs[ATTR.mode] || "offline",
    segments: Number(attrs[ATTR.segments] || 0) || 0,
    preNotes: attrs[ATTR.preNotes] || "",
    isMeeting: Boolean(attrs[ATTR.id]),
    summaryTemplate: attrs[ATTR.summaryTemplate] || "general",
    hotwords: [], excludedHotwords: [], useGlobalHotwords: true,
  };
}

async function ensureMeetingDirectory(notebookId) {
  if (!notebookId) throw new Error("请先选择保存会议的笔记本");
  const rows = await api.sql(`SELECT id FROM blocks WHERE type='d' AND box=${sqlString(notebookId)} AND hpath='/会议' ORDER BY id`);
  if (rows.length > 1) throw new Error("笔记本中有多个同名「会议」目录，请先整理为一个目录");
  if (rows[0]) return rows[0].id;
  return api.createDoc({ notebookId, title: "会议", markdown: "" });
}

async function readBodyMarkdown(docId) {
  const body = await api.getDocMarkdown(docId);
  return /^[\s\u200d]*$/u.test(body) ? "" : body;
}

async function createMeeting({ title, notebookId, mode = "offline" }) {
  const meetingId = randomUUID();
  const startedAt = new Date().toISOString();
  const finalTitle = String(title || "").trim() || defaultMeetingTitle(new Date());
  const parentID = await ensureMeetingDirectory(notebookId);
  const docId = await api.createDoc({ notebookId, parentID, title: finalTitle, markdown: "" });
  await api.setBlockAttrs(docId, {
    [ATTR.id]: meetingId,
    [ATTR.started]: startedAt,
    [ATTR.status]: MEETING_STATUS.draft,
    [ATTR.mode]: mode,
    [ATTR.segments]: "0",
  });
  const meta = await api.getDocMeta(docId);
  return meetingFrom(
    {
      ...(meta || {}),
      id: docId,
      content: meta?.content || finalTitle,
      box: meta?.box || notebookId,
    },
    {
      [ATTR.id]: meetingId,
      [ATTR.started]: startedAt,
      [ATTR.status]: MEETING_STATUS.draft,
      [ATTR.mode]: mode,
      [ATTR.segments]: "0",
    },
  );
}

async function getMeeting(docId) {
  if (!isBlockId(docId)) throw new Error("无法找到这场会议，请从会议菜单重新打开");
  let row = await api.getDocMeta(docId);
  if (!row) {
    // SQL can lag right after createDocWithMd. The block tree is available
    // immediately, so use it as a fallback instead of claiming the new doc is
    // missing or deleted.
    try {
      const info = await api.getBlockInfo(docId);
      if (info) {
        row = {
          id: docId,
          content: info.rootTitle || "会议",
          box: info.box || "",
          hpath: info.path || "",
          created: new Date().toISOString(),
          updated: new Date().toISOString(),
        };
      }
    } catch {
      // fall through to the error below
    }
  }
  if (!row) throw new Error("会议文档不存在或已删除");
  let attrs = await api.getBlockAttrs(docId);
  for (let attempt = 0; attempt < 5 && !attrs["custom-meeting-id"]; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 120));
    attrs = await api.getBlockAttrs(docId);
  }
  const meeting = meetingFrom(row, attrs);
  if (attrs[ATTR.hotwordData]) Object.assign(meeting, await loadData(docId, "hotwords"));
  return meeting;
}

async function listMeetings(limit = 200, query = "", offset = 0) {
  return api.listMeetingDocs(limit, query, offset);
}

async function markStatus(docId, status) {
  await api.setBlockAttrs(docId, { [ATTR.status]: status });
}

async function setMode(docId, mode) {
  await api.setBlockAttrs(docId, { [ATTR.mode]: mode });
}

async function setSegmentCount(docId, count) {
  await api.setBlockAttrs(docId, { [ATTR.segments]: String(count) });
}

async function markFirstRecorded(docId) {
  if (!isBlockId(docId)) throw new Error("无法找到这场会议，请从会议菜单重新打开");
  const now = new Date().toISOString();
  await api.setBlockAttrs(docId, { [ATTR.firstRecorded]: now });
  return now;
}

async function savePreNotes(docId, markdown) {
  const value = String(markdown || "");
  await api.setBlockAttrs(docId, { [ATTR.preNotes]: value });
  return value;
}

async function saveHotwords(docId, { hotwords, excludedHotwords, useGlobalHotwords }) {
  const saved = { hotwords: parseHotwords(hotwords), excludedHotwords: parseHotwords(excludedHotwords),
    useGlobalHotwords: useGlobalHotwords !== false };
  await saveData(docId, "hotwords", saved);
  await api.setBlockAttrs(docId, { [ATTR.hotwordData]: "1" });
  return saved;
}

async function renameMeeting(docId, title) {
  if (!isBlockId(docId)) throw new Error("无法找到这场会议，请从会议菜单重新打开");
  return api.renameDoc(docId, title);
}

async function findChild(parentID, kind) {
  const children = await api.listChildDocs(parentID, kind);
  return children[0] || null;
}

async function ensureTranscriptDoc(meeting) {
  const existing = await findChild(meeting.id, "transcript");
  if (existing) return existing.id;
  const title = "转写";
  const id = await api.createDoc({
    notebookId: meeting.notebookId,
    parentID: meeting.id,
    title,
    markdown: "",
  });
  await api.setBlockAttrs(id, {
    [ATTR.child]: "transcript",
    [ATTR.parent]: meeting.id,
  });
  return id;
}

async function ensureSummaryDoc(meeting) {
  const title = "纪要";
  const id = await api.createDoc({
    notebookId: meeting.notebookId,
    parentID: meeting.id,
    title,
    markdown: "",
  });
  await api.setBlockAttrs(id, {
    [ATTR.child]: "summary",
    [ATTR.parent]: meeting.id,
  });
  return { id, title };
}

// Recording ids are known before audio archival. Keep the block id returned by
// the write so live sentence batches do not depend on the SQL index catching up.
const recordingBlocks = new Map();

async function recordingBlockId(transcriptId, recordingId) {
  const blocks = await api.listBlocksWithAttr(transcriptId, ATTR.recordingId);
  return blocks.find(({ attrs }) => attrs[ATTR.recordingId] === recordingId)?.id;
}

async function ensureRecording(meeting, meta) {
  const key = `${meeting.id}:${meta.recordingId}`;
  if (recordingBlocks.has(key)) return recordingBlocks.get(key).id;
  const transcriptId = await ensureTranscriptDoc(meeting);
  const existing = await recordingBlockId(transcriptId, meta.recordingId);
  if (existing) {
    recordingBlocks.set(key, { id: existing, transcriptId });
    return existing;
  }
  const id = new Date().toISOString().replace(/\D/g, "").slice(0, 14) + "-" + randomUUID().slice(0, 7);
  const attrs = {
    id,
    [ATTR.recordingId]: meta.recordingId,
    [ATTR.recordingIndex]: String(Number(meta.segmentNo || 0) + 1),
    [ATTR.recordingStarted]: meta.source === "import" ? "" : meta.startedAt || new Date().toISOString(),
    [ATTR.realtimeEnabled]: meta.realtimeEnabled ? "1" : "0",
    [ATTR.realtimeHotwords]: parseHotwords(meta.hotwords).join(" "),
    [ATTR.recordingDevice]: meta.deviceId || "",
    [ATTR.transcriptionStatus]: "recording",
  };
  const ial = Object.entries(attrs).map(([key, value]) => `${key}="${escapeIal(value)}"`).join(" ");
  await api.prependMarkdownRaw(transcriptId, `录音正在保存，结束后可回听。\n{: ${ial}}\n`);
  recordingBlocks.set(key, { id, transcriptId });
  return id;
}

async function appendRecording(meeting, { assetPath, meta, seconds, events = [] }) {
  if (!isAssetPath(assetPath)) throw new Error("录音尚未保存到思源，已保留本机文件");
  const recordingId = meta.recordingId || randomUUID();
  const blockId = await ensureRecording(meeting, { ...meta, recordingId });
  await saveData(blockId, "recording", {
    seconds: Math.max(0, Number(seconds) || 0), sampleRate: meta.sampleRate ?? 16000,
    channels: meta.channels ?? 1, events,
  });
  const savedAttrs = await api.getBlockAttrs(blockId);
  await api.post("/api/block/updateBlock", {
    id: blockId, dataType: "markdown",
    data: `<audio controls="controls" src="${escapeIal(assetPath)}"></audio>`,
  });
  await api.setBlockAttrs(blockId, {
    ...savedAttrs,
    [ATTR.recordingId]: recordingId,
    [ATTR.recordingAsset]: assetPath,
    ...(meta.source === "import" ? {
      [ATTR.recordingSource]: "import",
      [ATTR.recordingName]: meta.originalName,
      [ATTR.recordingFormat]: meta.format,
      [ATTR.transcriptionStatus]: "idle",
    } : {}),
    [ATTR.recordingData]: "1",
    [ATTR.recordingInterrupted]: meta.interrupted ? "1" : "0",
    ...(meta.interrupted ? { [ATTR.transcriptionStatus]: "incomplete", [ATTR.transcriptionError]: "录音意外中断，转写可能不完整，可手动重新转写" } : {}),
  });
  return { blockId, recordingId, index: Number(meta.segmentNo || 0) + 1,
    transcriptId: await ensureTranscriptDoc(meeting), seconds, assetPath, meta, events };
}

async function readTranscriptData(meeting) {
  const transcript = await findChild(meeting.id, "transcript");
  if (!transcript) return { transcriptId: "", recordings: [], segments: [] };
  const blocks = await api.listBlocksWithAttr(transcript.id);
  return {
    transcriptId: transcript.id,
    recordings: await recordingRows(transcript.id, blocks.filter(({ attrs }) => attrs[ATTR.recordingId])),
    segments: transcriptRows(blocks),
  };
}

async function readRecordings(meeting, recordingId) {
  const transcript = await findChild(meeting.id, "transcript");
  if (!transcript) return { transcriptId: "", recordings: [], count: 0 };
  const blocks = await api.listBlocksWithAttr(transcript.id, ATTR.recordingId);
  const selected = recordingId ? blocks.filter(({ attrs }) => attrs[ATTR.recordingId] === recordingId) : blocks;
  return { transcriptId: transcript.id, recordings: await recordingRows(transcript.id, selected), count: blocks.length };
}

async function recordingRows(transcriptId, blocks) {
  const recordings = await Promise.all(blocks.map(async (block) => {
    const attrs = block.attrs;
    const details = attrs[ATTR.recordingData] ? await loadData(block.id, "recording")
      : { seconds: 0, sampleRate: 0, channels: 0, events: [] };
    const actualAsset = Object.hasOwn(block, "audioSrc") ? block.audioSrc : attrs[ATTR.recordingAsset];
    return {
      blockId: block.id,
      transcriptId,
      recordingId: attrs[ATTR.recordingId] || "",
      index: Number(attrs[ATTR.recordingIndex] || 0) || 0,
      startedAt: attrs[ATTR.recordingStarted] || "",
      ...details,
      archiveComplete: Boolean(attrs[ATTR.recordingData] && attrs[ATTR.recordingAsset] === actualAsset && isAssetPath(actualAsset)),
      source: attrs[ATTR.recordingSource] || "",
      originalName: attrs[ATTR.recordingName] || "",
      format: attrs[ATTR.recordingFormat] || "",
      assetPath: isAssetPath(actualAsset) ? actualAsset : "",
      peaksStale: Boolean(actualAsset && attrs[ATTR.recordingAsset] && actualAsset !== attrs[ATTR.recordingAsset]),
      deleted: attrs[ATTR.recordingDeleted] === "1" || (Boolean(attrs[ATTR.recordingAsset]) && !actualAsset),
      interrupted: attrs[ATTR.recordingInterrupted] === "1",
      transcriptionStatus: attrs[ATTR.transcriptionStatus] || "",
      transcriptionError: attrs[ATTR.transcriptionError] || "",
      transcriptionIssue: attrs[ATTR.transcriptionIssue] || "",
      transcriptionFingerprint: attrs[ATTR.transcriptionFingerprint] || "",
      gaps: attrs[ATTR.transcriptionGaps] === "file" ? await loadData(block.id, "gaps") : [],
      realtimeEnabled: attrs[ATTR.realtimeEnabled] === "1",
      realtimeHotwords: parseHotwords(attrs[ATTR.realtimeHotwords]),
      fileHotwords: parseHotwords(attrs[ATTR.fileHotwords]),
      deviceId: attrs[ATTR.recordingDevice] || "",
    };
  }));
  return recordings.filter((item) => item.recordingId).sort((a, b) => a.index - b.index);
}

async function deleteRecording(meeting, recordingId, { deleteTranscript, expectedBlockId, expectedAssetPath, expectedFingerprint }) {
  const { recordings } = await readRecordings(meeting, recordingId);
  const recording = recordings.find((item) => item.recordingId === recordingId);
  if (!recording || !recording.assetPath || recording.deleted) throw new Error("录音不存在或已经删除");
  if (recording.blockId !== expectedBlockId || recording.assetPath !== expectedAssetPath) {
    throw new Error("录音附件已变化，请重新确认删除");
  }
  const refs = await api.sql(`SELECT block_id FROM assets WHERE path=${sqlString(recording.assetPath.split("?")[0])}`);
  if (refs.some((ref) => ref.block_id !== recording.blockId)) throw new Error("这份录音还被其他内容引用，请先移除其他引用");
  const absolute = await api.resolveAssetPath(recording.assetPath);
  const dataDir = globalThis.window?.siyuan?.config?.system?.dataDir;
  if (!dataDir || !path.isAbsolute(absolute || "")) throw new Error("无法确认录音附件位置，未删除录音");
  const relative = path.relative(dataDir, absolute);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("录音附件位置无效，未删除录音");
  const attrs = await api.getBlockAttrs(recording.blockId);
  if (deleteTranscript) {
    const blocks = await transcriptBlocks(meeting, recordingId);
    if (blocksFingerprint(blocks) !== expectedFingerprint) throw new Error("转写已变化，请重新确认删除");
    await api.deleteBlocks(blocks.map((block) => block.id));
  }
  try {
    await api.post("/api/file/removeFile", { path: `/data/${relative.split(path.sep).join("/")}` });
  } catch (error) {
    if (deleteTranscript) throw new Error("转写文字已删除，但录音附件未能删除；请重试删除录音");
    throw error;
  }
  try {
    await api.post("/api/block/updateBlock", { id: recording.blockId, dataType: "markdown", data: deleteTranscript ? "录音及转写已删除。" : "录音已删除，转写文字保留。" });
    await api.setBlockAttrs(recording.blockId, { ...attrs, [ATTR.recordingAsset]: "", [ATTR.recordingDeleted]: "1" });
  } catch {
    throw new Error("录音附件已删除，但会议中的录音状态未能更新；请重新打开会议检查");
  }
}

async function readTranscript(meeting) {
  const transcript = await findChild(meeting.id, "transcript");
  if (!transcript) return { transcriptId: "", segments: [] };
  const blocks = await api.listBlocksWithAttr(transcript.id);
  return { transcriptId: transcript.id, segments: transcriptRows(blocks) };
}

function transcriptRows(blocks) {
  const indices = new Map();
  for (const { attrs } of blocks) {
    if (attrs[ATTR.recordingId]) indices.set(attrs[ATTR.recordingId], Number(attrs[ATTR.recordingIndex]));
  }
  return blocks
    .filter(({ attrs }) => Object.hasOwn(attrs, ATTR.transcriptStart))
    .map((block) => {
      const attrs = block.attrs;
      return {
        blockId: block.id,
        recordingId: attrs[ATTR.transcriptRecording] || "",
        startMs: Number(attrs[ATTR.transcriptStart] || 0) || 0,
        endMs: Number(attrs[ATTR.transcriptEnd] || 0) || 0,
        speaker: Number(attrs[ATTR.transcriptSpeaker] || 0) || 0,
        channel: Number(attrs[ATTR.transcriptChannel] || 0) || 0,
        speakerLabel: attrs[ATTR.transcriptLabel] || `说话人 ${Number(attrs[ATTR.transcriptSpeaker] || 0) + 1}`,
        notice: attrs[ATTR.transcriptNotice] === "1",
        text: String(block.content || "").replace(/^\[?\d{1,2}:\d{2}(?::\d{2})?\]?(?:\s+siyuan:\/\/plugins\/siyuan-meeting\/seek)?\s*[^：:]*[：:]\s*/u, ""),
      };
    })
    .filter((item) => item.text.trim())
    .sort((a, b) => (indices.get(a.recordingId) || 0) - (indices.get(b.recordingId) || 0) || a.startMs - b.startMs);
}

async function renameTranscriptSpeaker(meeting, oldLabel, nextLabel, targets) {
  const label = String(nextLabel || "").trim();
  if (!label || /[\r\n：:]/u.test(label)) throw new Error("名称不能为空，也不能包含换行或冒号");
  if (label === oldLabel) return;
  const transcript = await findChild(meeting.id, "transcript");
  if (!transcript) throw new Error("还没有转写内容");
  const blocks = (await api.listBlocksWithAttr(transcript.id, ATTR.transcriptLabel))
    .filter((block) => (!targets || targets.has(block.id)) && block.attrs[ATTR.transcriptLabel] === oldLabel &&
      block.attrs[ATTR.transcriptNotice] !== "1");
  if (targets && blocks.length !== targets.size) throw new Error("说话人标签已变化，请重新选择修改范围。");
  for (const block of blocks) {
    const source = await api.post("/api/block/getBlockKramdown", { id: block.id });
    const attrs = await api.getBlockAttrs(block.id);
    if (attrs[ATTR.transcriptLabel] !== oldLabel || attrs[ATTR.transcriptMeeting] !== meeting.id) {
      throw new Error("转写在改名期间发生了修改，已停止改名。请检查后重试。");
    }
    const raw = String(source.kramdown || "");
    const prefix = /^(\[[^\n]+?\]\(siyuan:\/\/plugins\/siyuan-meeting\/seek\)\s+)([^\n]*?)([：:])/u;
    const match = prefix.exec(raw);
    if (!match || match[2] !== escapeMarkdownText(oldLabel)) {
      throw new Error("部分说话人标签已在文档中修改，请在编辑转写中检查后再改名。");
    }
    // Rewrite just the label and its attribute in the native source. Rebuilding
    // the paragraph from plain text would erase manual emphasis and links.
    const data = raw.replace(prefix, (_all, stamp, _old, colon) => `${stamp}${escapeMarkdownText(label)}${colon}`)
      .replace(/(\n\{:[^\n]*custom-transcript-label=")[^"]*(")/u, (_all, before, after) => `${before}${escapeIal(label)}${after}`);
    const current = await api.post("/api/block/getBlockKramdown", { id: block.id });
    if (current.kramdown !== raw) throw new Error("转写在改名期间发生了修改，已停止改名。请检查后重试。");
    await api.post("/api/block/updateBlock", { id: block.id, dataType: "markdown", data });
  }
}

function escapeMarkdownText(value) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/([\\`*_[\]{}()#+.!|~-])/g, "\\$1")
    .replace(/\s+/g, " ")
    .trim();
}

function transcriptStamp(startMs) {
  const total = Math.max(0, Math.floor(Number(startMs || 0) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function transcriptLine(segment) {
  const label = segment.speakerLabel || `说话人 ${Number(segment.speaker || 0) + 1}`;
  return `[${transcriptStamp(segment.startMs)}](siyuan://plugins/siyuan-meeting/seek) ${escapeMarkdownText(label)}：${escapeMarkdownText(segment.text)}`;
}

async function transcriptBlocks(meeting, recordingId) {
  const transcript = await findChild(meeting.id, "transcript");
  if (!transcript) return [];
  const blocks = await api.listBlocksWithAttr(transcript.id, ATTR.transcriptRecording);
  return blocks.filter((block) => block.attrs[ATTR.transcriptRecording] === recordingId);
}

function updateDigest(hash, id, markdown) {
  hash.update(JSON.stringify([id, markdown]));
}

function blocksFingerprint(blocks) {
  return sha256(JSON.stringify(blocks.map((block) => [block.id, block.markdown || block.content || ""]).sort((a, b) => a[0].localeCompare(b[0]))));
}

function orderedDigest(blocks) {
  const hash = require("node:crypto").createHash("sha256");
  for (const block of blocks) updateDigest(hash, block.id, block.markdown || block.content || "");
  return hash.digest("hex");
}

async function transcriptFingerprint(meeting, recordingId) {
  return blocksFingerprint(await transcriptBlocks(meeting, recordingId));
}

async function appendSentences(transcriptId, meeting, recordingId, segments) {
  const list = [...segments].sort((a, b) => a.startMs - b.startMs);
  const addedIds = [];
  try {
    for (let offset = 0; offset < list.length; offset += 200) {
      const data = list.slice(offset, offset + 200).map((segment) => {
        const id = new Date().toISOString().replace(/\D/g, "").slice(0, 14) + "-" + randomUUID().slice(0, 7);
        addedIds.push(id);
        const attrs = {
          id,
          [ATTR.transcriptMeeting]: meeting.id,
          [ATTR.transcriptRecording]: recordingId,
          [ATTR.transcriptStart]: String(Math.max(0, Math.floor(segment.startMs || 0))),
          [ATTR.transcriptEnd]: String(Math.max(0, Math.floor(segment.endMs || 0))),
          [ATTR.transcriptSpeaker]: String(Number(segment.speaker || 0)),
          [ATTR.transcriptChannel]: String(Number(segment.channel || 0)),
          [ATTR.transcriptLabel]: segment.speakerLabel || `说话人 ${Number(segment.speaker || 0) + 1}`,
          [ATTR.transcriptNotice]: segment.notice ? "1" : "0",
        };
        const ial = Object.entries(attrs).map(([key, value]) => `${key}="${escapeIal(value)}"`).join(" ");
        return `${transcriptLine(segment)}\n{: ${ial}}`;
      }).join("\n\n");
      await api.appendMarkdownRaw(transcriptId, data);
    }
  } catch (error) {
    await api.deleteBlocks(addedIds).catch(() => {});
    throw error;
  }
  return list.map((segment, index) => ({
    blockId: addedIds[index],
    recordingId,
    startMs: Math.max(0, Math.floor(segment.startMs || 0)),
    endMs: Math.max(0, Math.floor(segment.endMs || 0)),
    speaker: Number(segment.speaker || 0),
    channel: Number(segment.channel || 0),
    speakerLabel: segment.speakerLabel || `说话人 ${Number(segment.speaker || 0) + 1}`,
    notice: Boolean(segment.notice),
    text: segment.text,
  }));
}

// The recorder serializes batches. Keep only the digest of the generated
// Markdown, never rescan the native document or bless a user's edits as generated.
async function appendRealtime(meeting, recordingId, segments) {
  const entry = recordingBlocks.get(`${meeting.id}:${recordingId}`);
  const rows = await appendSentences(entry.transcriptId, meeting, recordingId, segments);
  entry.digest ??= require("node:crypto").createHash("sha256");
  for (const row of rows) updateDigest(entry.digest, row.blockId, transcriptLine(row));
  return rows;
}

async function finishRealtime(meeting, recordingId) {
  const entry = recordingBlocks.get(`${meeting.id}:${recordingId}`);
  if (!entry?.digest) return "";
  const digest = entry.digest.digest("hex");
  delete entry.digest;
  const blocks = await transcriptBlocks(meeting, recordingId);
  return orderedDigest(blocks) === digest ? blocksFingerprint(blocks) : "";
}

async function writeTranscript(meeting, recordingId, segments, { append = false, expectedFingerprint } = {}) {
  const transcriptId = await ensureTranscriptDoc(meeting);
  const blocks = await api.listBlocksWithAttr(transcriptId);
  const previous = blocks.filter(({ attrs }) => attrs[ATTR.transcriptRecording] === recordingId);
  const savedFingerprint = blocks.find(({ attrs }) => attrs[ATTR.recordingId] === recordingId)?.attrs[ATTR.transcriptionFingerprint];
  const preserveEditedFingerprint = append && previous.length && (!savedFingerprint || savedFingerprint !== blocksFingerprint(previous));
  if (expectedFingerprint !== undefined && blocksFingerprint(previous) !== expectedFingerprint) {
    const error = new Error("转写文字已被修改，已保留修改");
    error.code = "TRANSCRIPT_CHANGED";
    throw error;
  }
  if (!append && previous.length && !segments.length) {
    throw new Error("识别结果为空，已保留已有转写");
  }
  const rows = await appendSentences(transcriptId, meeting, recordingId, segments);
  if (!append) {
    // Check the exact old blocks again before removing them: the native editor
    // stays editable while a long recognition request is in progress.
    const oldIds = new Set(previous.map((block) => block.id));
    const current = (await transcriptBlocks(meeting, recordingId)).filter((block) => oldIds.has(block.id));
    if (blocksFingerprint(current) !== blocksFingerprint(previous)) {
      await api.deleteBlocks(rows.map((row) => row.blockId));
      const error = new Error("转写文字已被修改，已保留修改");
      error.code = "TRANSCRIPT_CHANGED";
      throw error;
    }
    await api.deleteBlocks(previous.map((block) => block.id));
  }
  // A generated fingerprint lets the confirmation distinguish edited text.
  if (!preserveEditedFingerprint) {
    await updateRecordingTranscription(meeting, recordingId, {
      transcriptionFingerprint: await transcriptFingerprint(meeting, recordingId),
    });
  }
  return rows;
}

async function updateRecordingTranscription(meeting, recordingId, patch) {
  const key = `${meeting.id}:${recordingId}`;
  let blockId = recordingBlocks.get(key)?.id;
  if (!blockId) {
    const transcript = await findChild(meeting.id, "transcript");
    if (transcript) blockId = await recordingBlockId(transcript.id, recordingId);
  }
  if (!blockId) throw new Error("找不到对应的录音，请重新打开会议");
  const fields = {
    transcriptionStatus: ATTR.transcriptionStatus,
    transcriptionError: ATTR.transcriptionError,
    transcriptionIssue: ATTR.transcriptionIssue,
    transcriptionFingerprint: ATTR.transcriptionFingerprint,
    fileHotwords: ATTR.fileHotwords,
    realtimeEnabled: ATTR.realtimeEnabled,
  };
  const attrs = {};
  if (patch.gaps) {
    if (patch.gaps.length) await saveData(blockId, "gaps", patch.gaps);
    attrs[ATTR.transcriptionGaps] = patch.gaps.length ? "file" : "";
  }
  for (const [name, value] of Object.entries(patch)) {
    if (!fields[name]) continue;
    attrs[fields[name]] = name === "realtimeEnabled" ? (value ? "1" : "0") : String(value || "");
  }
  await api.setBlockAttrs(blockId, attrs);
}

async function readSummaries(meeting) {
  const children = await api.listChildDocs(meeting.id, "summary");
  return children
    .map((child) => ({
      id: child.id,
      title: child.title,
      generatedAt: child.attrs[ATTR.summaryGeneratedAt] || "",
      sources: child.attrs[ATTR.summarySources] || "",
      fingerprint: child.attrs[ATTR.summaryFingerprint] || "",
      basis: readSummaryBasis(child.attrs[ATTR.summaryBasis]),
    }));
}

function readSummaryBasis(value) {
  try {
    const basis = JSON.parse(value || "null");
    return basis && typeof basis === "object" && !Array.isArray(basis) ? basis : null;
  } catch {
    return null;
  }
}

async function readSummaryContent(docId) {
  return readBodyMarkdown(docId);
}

async function saveSummary(meeting, { markdown, sources = "", generatedAt = new Date().toISOString(), expectedFingerprint = "", receipt = {}, basis = null }) {
  const content = String(markdown || "").trim();
  if (!content) throw new Error("纪要内容为空，未写入文档");
  const summaries = await readSummaries(meeting);
  if (summaries.length > 1) {
    throw new Error("这场会议中有多份旧纪要。请先在思源中保留一份，再重新生成。");
  }
  const latest = summaries[0] || null;
  // Capture the deletion set before checking the approved document revision.
  const oldBlocks = latest && !receipt.docId ? await api.post("/api/block/getChildBlocks", { id: latest.id }) : [];
  const currentContent = latest ? (await readSummaryContent(latest.id)).trim() : "";
  const currentHash = latest ? sha256(currentContent) : "";
  const metadata = {
    [ATTR.child]: "summary",
    [ATTR.parent]: meeting.id,
    [ATTR.summaryGeneratedAt]: generatedAt,
    [ATTR.summarySources]: sources,
    [ATTR.summaryBasis]: basis ? JSON.stringify(basis) : "",
  };
  // A metadata write or the subsequent UI refresh can fail after the content
  // was saved. A retry must not append that content a second time.
  if (receipt.docId) {
    if (latest?.id !== receipt.docId || currentHash !== receipt.fingerprint) {
      throw new Error("纪要已被修改，未覆盖原文。请检查纪要文档，或复制本次生成结果。");
    }
    await api.setBlockAttrs(latest.id, { ...metadata, [ATTR.summaryFingerprint]: currentHash });
    return { ...receipt, content: currentContent, sources, generatedAt };
  }
  // Native editors remain usable while the model is generating. Do not erase
  // edits made after the user confirmed the replacement.
  const hasCurrentContent = Boolean(currentContent.replace(/\u200d/g, "").trim());
  if ((latest && currentHash !== expectedFingerprint && (hasCurrentContent || expectedFingerprint)) || (!latest && expectedFingerprint)) {
    throw new Error("纪要已发生修改或已有部分结果，未覆盖原文。请检查纪要文档，或复制本次生成结果。");
  }

  let target;
  let replaced = false;
  if (!latest) {
    target = await ensureSummaryDoc(meeting);
  } else {
    target = { id: latest.id, title: latest.title };
    replaced = true;
  }

  await api.appendMarkdown(target.id, content);
  if (oldBlocks.length) {
    const currentBlocks = await api.post("/api/block/getChildBlocks", { id: target.id });
    const oldIds = new Set(oldBlocks.map((block) => block.id));
    const currentOld = currentBlocks.filter((block) => oldIds.has(block.id));
    if (blocksFingerprint(currentOld) !== blocksFingerprint(oldBlocks)) {
      // The new draft may remain beside the edits; never delete a user's edit
      // merely to make a partially completed replacement look successful.
      throw new Error("纪要在保存期间被修改，已保留修改和新生成的内容，请检查纪要文档。");
    }
    await api.deleteBlocks(oldBlocks.map((block) => block.id));
  }
  const persisted = (await readSummaryContent(target.id)).trim();
  const fingerprint = sha256(persisted);
  Object.assign(receipt, { docId: target.id, replaced, fingerprint });
  await api.setBlockAttrs(target.id, {
    ...metadata,
    [ATTR.summaryFingerprint]: fingerprint,
  });

  return {
    docId: target.id,
    replaced,
    content: persisted,
    generatedAt,
    sources,
    fingerprint,
  };
}

module.exports = {
  ATTR,
  MEETING_STATUS,
  setDataStorage,
  createMeeting,
  getMeeting,
  listMeetings,
  markStatus,
  setMode,
  setSegmentCount,
  markFirstRecorded,
  savePreNotes,
  saveHotwords,
  renameMeeting,
  findChild,
  ensureTranscriptDoc,
  ensureSummaryDoc,
  ensureRecording,
  appendRecording,
  readRecordings,
  deleteRecording,
  readTranscript,
  readTranscriptData,
  renameTranscriptSpeaker,
  writeTranscript,
  appendRealtime,
  finishRealtime,
  transcriptFingerprint,
  updateRecordingTranscription,
  readSummaries,
  readSummaryContent,
  readBodyMarkdown,
  saveSummary,
  transcriptLine,
};
