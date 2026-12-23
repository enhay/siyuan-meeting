"use strict";

function findTranscriptMatches(segments, query) {
  const text = String(query || "").trim();
  if (!text) return [];
  const pattern = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  return segments.flatMap((segment) => Array.from(String(segment.text || "").matchAll(pattern), (match) => ({
    blockId: segment.blockId,
    start: match.index,
    end: match.index + match[0].length,
  })));
}

function playbackSegments(segments, recordingId, currentMs) {
  return segments.filter((segment) => !segment.notice && segment.recordingId === recordingId &&
    currentMs >= segment.startMs && currentMs < segment.endMs);
}

function transcriptRecordings(recordings, segments) {
  const known = new Set(recordings.map((recording) => recording.recordingId));
  const missing = [...new Set(segments.map((segment) => segment.recordingId))]
    .filter((id) => !known.has(id))
    .map((recordingId) => ({ recordingId, orphaned: true, assetPath: "" }));
  return [...recordings, ...missing];
}

function visibleMeetingViews({
  live = false,
  hasRecordings = false,
  hasTranscript = false,
  hasSummary = false,
  hasNotes = false,
  summaryBusy = false,
  summaryPending = false,
  currentView = "",
} = {}) {
  const showTranscript = Boolean(live || hasRecordings || hasTranscript || currentView === "transcript");
  const showSummary = Boolean(
    hasSummary ||
    summaryBusy ||
    summaryPending ||
    currentView === "summary" ||
    (!live && (hasRecordings || hasTranscript || hasNotes)),
  );
  const views = [];
  if (showSummary) views.push("summary");
  views.push("notes");
  if (showTranscript) views.push("transcript");
  return views;
}

module.exports = { findTranscriptMatches, playbackSegments, transcriptRecordings, visibleMeetingViews };
