"use strict";

const path = require("node:path");
const fs = require("node:fs");
const api = require("./siyuan-api");
const meetingStore = require("./meeting-store");
const { isAssetPath, isBlockId } = require("./util");
const { recover, readRecording, finalizeInterrupted, atomicWrite } = require("../capture/storage.cjs");
const { removeVerifiedCopy } = require("./archive-cleanup");

// Only patch the original capture record. A message or synced document must
// never be able to opt an existing local copy into automatic removal.
function patchRecording(dir, patch) {
  const file = path.join(dir, "recording.json");
  const meta = JSON.parse(fs.readFileSync(file, "utf8"));
  Object.assign(meta, patch);
  atomicWrite(file, JSON.stringify(meta));
  return meta;
}

class RecordingArchive {
  constructor(root, otherRecordingActive) {
    this.root = root;
    this.otherRecordingActive = otherRecordingActive;
    this.inFlight = new Map();
  }

  pending() {
    try {
      return recover(this.root, { pendingOnly: true })
        .filter((item) => item.meta)
        .map((item) => ({
          ...item,
          startedAt: item.meta.startedAt,
          interrupted: item.meta.phase !== "saved" || Boolean(item.meta.interrupted),
        }));
    } catch {
      // A temporarily unreadable local folder must not disable meeting notes.
      return [];
    }
  }

  // Startup retries and the recovery button can target the same recording.
  save(dir) {
    if (this.inFlight.has(dir)) return this.inFlight.get(dir);
    const operation = this.archiveSegment(dir).finally(() => this.inFlight.delete(dir));
    this.inFlight.set(dir, operation);
    return operation;
  }

  async archiveSegment(dir) {
    const { file, meta, seconds, peaks } = readRecording(dir);
    if (!file) throw new Error("无法读取本机录音文件");
    const { recordingId, docId, events } = meta;
    if (!isBlockId(docId) || !recordingId || meta.phase !== "saved") throw new Error("录音未完成或缺少会议信息");
    const meeting = await meetingStore.getMeeting(docId);
    if (!meeting.isMeeting) throw new Error("这篇文档不是会议，请从会议菜单打开");
    const { recordings: [existing], count } = await meetingStore.readRecordings(meeting, recordingId);
    if (existing?.deleted || existing?.peaksStale ||
        (existing?.assetPath && meta.asset && existing.assetPath !== meta.asset)) {
      throw new Error("录音附件已被替换或删除，已保留本机录音，请检查会议文档");
    }
    let assetPath = existing?.assetPath || meta.asset;
    if (!assetPath) {
      const uploaded = await api.insertLocalAssets([file], docId);
      assetPath = uploaded[path.basename(file)] || Object.values(uploaded)[0];
      if (!isAssetPath(assetPath)) throw new Error("录音尚未保存到思源，已保留本机文件");
      patchRecording(dir, { asset: assetPath });
    } else if (!isAssetPath(assetPath)) {
      throw new Error("录音附件地址无效，已保留本机录音");
    }

    // An audio block can already exist when its metadata or the parent update failed.
    const segmentNo = existing ? existing.index - 1 : Math.max(meta.segmentNo, count);
    const saved = existing?.archiveComplete ? existing : await meetingStore.appendRecording(meeting, {
      assetPath, meta: { ...meta, segmentNo }, seconds, events,
    });
    const segmentCount = Math.max(meeting.segments, count, saved.index);
    if (meeting.segments !== segmentCount) await meetingStore.setSegmentCount(docId, segmentCount);
    if (meeting.status !== "done" && !this.otherRecordingActive(docId, recordingId)) {
      await meetingStore.markStatus(docId, "done");
    }
    const local = patchRecording(dir, { archived: true, retryArchive: false, asset: assetPath });
    if (local.removeAfterVerifiedArchive === true) void removeVerifiedCopy(file, assetPath, this.root);
    return { ...saved, segmentCount, dir, file, assetPath, seconds, meetingDocId: docId, peaks };
  }

  markFailed(dir) {
    try {
      patchRecording(dir, { retryArchive: true });
    } catch {
      // A full disk may prevent auto-retry marking. The scan still finds the WAV.
    }
  }

  markEmpty(dir) {
    try {
      patchRecording(dir, { archived: true });
    } catch {
      // There is no audio to recover or remove. Release the recorder anyway.
    }
  }

  repair(dir) {
    finalizeInterrupted(dir);
    const recording = readRecording(dir);
    if (!recording.file) throw new Error("恢复后无法读取录音文件");
    return recording;
  }
}

module.exports = { RecordingArchive };
