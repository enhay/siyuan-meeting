"use strict";

const { Menu, Dialog, showMessage, openSetting, Protyle } = require("siyuan");
const { observeTheme, playbackMeter, spectrum } = require("./spectrum");
const api = require("./siyuan-api");
const { openImport, bindAudioImport } = require("./audio-import");
const { scanImport } = require("./import-waveform");
const { parseCosEndpoint } = require("./cloud");
const meetingStore = require("./meeting-store");
const { parseHotwords, effectiveHotwords, validateHotwords } = require("./hotwords");
const prompts = require("./prompts");
const { templateOutline } = require("./summary-templates");
const { createTemplateManager, openTemplateManager } = require("./template-ui");
const ai = require("./ai");
const { secret } = require("./transcription");
const { findTranscriptMatches, playbackSegments, transcriptRecordings, visibleMeetingViews } = require("./transcript-view");
const {
  formatDuration,
  formatClock,
  formatClockSeconds,
  formatDateTime,
  formatDate,
  escapeHtml,
  sha256,
  debounce,
  waveformBars,
  isBlockId,
} = require("./util");

const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const MEETING_VIEWS = ["summary", "notes", "transcript"];

function icon(name, className = "") {
  return `<svg class="meeting-icon ${className}" aria-hidden="true"><use href="#${name}"></use></svg>`;
}

function h(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

const ICON_SPINNER = '<span class="meeting-spinner" aria-hidden="true"></span>';

const RECORDING_ICON =
  '<span class="recording-icon" aria-hidden="true"><span class="recording-icon__dot"></span></span>';

function loadUiState(docId) {
  try {
    const value = JSON.parse(localStorage.getItem(`siyuan-meeting.ui.${docId}`) || "{}");
    const view = MEETING_VIEWS.includes(value.view) ? value.view : "";
    return { view };
  } catch {
    return { view: "" };
  }
}

function saveUiState(docId, ui) {
  try {
    localStorage.setItem(`siyuan-meeting.ui.${docId}`, JSON.stringify({ view: ui.view }));
  } catch {
    // storage may be unavailable
  }
}

function recordingTitle(index) {
  return index <= 1 ? `录音 ${Math.max(1, index)}` : `补录 ${index}`;
}

function recordingRange(recording) {
  if (recording.source === "import") return recording.originalName || "导入录音";
  const start = recording.startedAt ? new Date(recording.startedAt) : new Date();
  let end = new Date(start.getTime() + Number(recording.seconds || 0) * 1000);
  const events = Array.isArray(recording.events) ? recording.events : [];
  for (const event of events) {
    if (!event.at) continue;
    const at = new Date(event.at);
    if (!Number.isNaN(at.getTime()) && at.getTime() > end.getTime()) end = at;
  }
  return `${formatClock(start)}–${formatClock(end)}`;
}

/**
 * Translate an audio-relative position into wall-clock time. Pauses and
 * reconnect gaps are not part of the WAV, so the transcription's actual time
 * must add them back rather than pretending the recording was continuous.
 */
function actualTimeFor(recording, startMs) {
  const base = recording.startedAt ? new Date(recording.startedAt).getTime() : NaN;
  if (!Number.isFinite(base)) return "";
  const events = Array.isArray(recording.events) ? recording.events : [];
  let offset = 0;
  let openPauseAt = null;
  let openPauseElapsed = 0;
  for (const event of events) {
    const at = event.at ? new Date(event.at).getTime() : NaN;
    if (!Number.isFinite(at)) continue;
    if (event.type === "pause" || event.type === "gap") {
      openPauseAt = at;
      openPauseElapsed = Number(event.elapsedMs || 0);
    } else if (event.type === "resume" && openPauseAt !== null) {
      if (Number(startMs || 0) >= openPauseElapsed) offset += Math.max(0, at - openPauseAt);
      openPauseAt = null;
    }
  }
  return formatClockSeconds(base + Number(startMs || 0) + offset);
}

function statusLabel(status, phase = "") {
  const phases = { checking: "准备中", confirming: "待确认", preparing: "准备中", uploading: "发送中", recognizing: "等待结果", saving: "保存中", submitting: "提交中", cleaning: "清理中" };
  if (phases[phase]) return phases[phase];
  switch (status) {
    case "uploading":
      return "上传中";
    case "recording":
      return "实时转写中";
    case "incomplete":
      return "转写未完成";
    case "processing":
      return "识别中";
    case "done":
      return "已转写";
    case "failed":
      return "转写失败";
    default:
      return "未转写";
  }
}

function transcriptStatus(recording, transcriptSegments, manager, meetingId) {
  const live = manager?.statusFor(meetingId, recording.recordingId) || {};
  const status = live.status || recording.transcriptionStatus || "";
  if (recording.transcriptionIssue === "configuration-required" && (!live.status || live.status === "incomplete" && !live.progress)) return "";
  if (status) return status;
  return "";
}

function transcriptionTask(state, recording) {
  const request = state.transcriptionRequests.get(recording.recordingId);
  const live = state.plugin.transcription.statusFor(state.docId, recording.recordingId);
  const status = request ? request.error ? "failed" : "processing"
    : transcriptStatus(recording, state.transcript, state.plugin.transcription, state.docId);
  return {
    status,
    phase: request?.phase || live.progress?.phase || status,
    error: request ? request.error || "" : live.error || (recording.transcriptionIssue !== "configuration-required" ? recording.transcriptionError : "") || "",
    progress: live.progress,
    running: Boolean(request && !request.error) || state.plugin.transcription.isRunning(recording.recordingId),
  };
}

function transcriptionTaskText(task) {
  const messages = {
    checking: "正在检查录音与已有转写…",
    confirming: "等待你确认转写…",
    preparing: "正在准备录音…",
    uploading: "正在发送录音…",
    recognizing: "等待识别结果…",
    submitting: "正在提交识别任务…",
    cleaning: "文字已保存，正在删除云端临时录音…",
    saving: "识别已完成，正在保存文字…",
    done: "转写完成，文字已保存。",
  };
  const progress = task.progress;
  const range = progress?.rangeCount > 1 ? `第 ${progress.rangeIndex} / ${progress.rangeCount} 处缺口 · ` : "";
  const parts = progress?.partCount > 1 ? `已识别 ${progress.completedParts} / ${progress.partCount} 部分 · ` : "";
  return `${range}${parts}${task.error || messages[task.phase] || statusLabel(task.status)}`;
}

function renderTranscriptionFeedback(state, recordingId) {
  if (state.destroyed) return;
  renderViewStatus(state);
  if (resolveMeetingView(state) !== "transcript") return;
  const recording = state.recordings.find((item) => item.recordingId === recordingId);
  if (recording && state.player?.recording?.recordingId === recordingId) {
    updatePlayerSegmentAction(state, recording);
  }
  const area = state.root.querySelector(".meeting-task-feedback");
  if (area) {
    const processing = renderTaskFeedback(state, area);
    const emptyText = area.parentElement.querySelector(".meeting-empty__text");
    if (emptyText && state.recordings.length && state.plugin.transcription.isConfigured()) {
      rootSetText(emptyText, processing ? "完成后，转写文字会显示在这里。" : "点击播放条上的「识别整段」。");
    }
  }
}

function safeMarkdown(markdown) {
  const lines = String(markdown || "").replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let inCode = false;
  let list = "";
  let paragraph = [];

  const flushParagraph = () => {
    if (!paragraph.length) return;
    out.push(`<p>${inline(paragraph.join(" "))}</p>`);
    paragraph = [];
  };
  const closeList = () => {
    if (list) {
      out.push(`</${list}>`);
      list = "";
    }
  };
  const inline = (text) => {
    let value = escapeHtml(text);
    value = value.replace(/&lt;u&gt;/g, "<u>").replace(/&lt;\/u&gt;/g, "</u>");
    value = value.replace(/`([^`]+)`/g, "<code>$1</code>");
    value = value.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    value = value.replace(/~~([^~]+)~~/g, "<del>$1</del>");
    value = value.replace(/<u>([^<]+)<\/u>/g, "<u>$1</u>");
    value = value.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
    value = value.replace(/(^|[^_])_([^_\n]+)_/g, "$1<em>$2</em>");
    value = value.replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
    );
    return value;
  };

  const cells = (row) => row.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index];
    const line = raw.replace(/\s+$/u, "");
    if (/^```/.test(line)) {
      closeList();
      flushParagraph();
      if (inCode) {
        out.push("</code></pre>");
        inCode = false;
      } else {
        out.push("<pre><code>");
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      out.push(`${escapeHtml(raw)}\n`);
      continue;
    }
    if (!line.trim()) {
      closeList();
      flushParagraph();
      continue;
    }
    const divider = lines[index + 1];
    if (line.includes("|") && divider?.includes("|")) {
      const headers = cells(line);
      const columns = cells(divider);
      if (headers.length === columns.length && columns.every((cell) => /^:?-{3,}:?$/.test(cell))) {
        closeList();
        flushParagraph();
        out.push("<div class='meeting-table-scroll'><table><thead><tr>", ...headers.map((cell) => `<th>${inline(cell)}</th>`), "</tr></thead><tbody>");
        index++;
        while (index + 1 < lines.length && lines[index + 1].includes("|") && !lines[index + 1].startsWith("```")) {
          const row = cells(lines[++index]);
          out.push("<tr>", ...headers.map((_, col) => `<td>${inline(row[col] || "")}</td>`), "</tr>");
        }
        out.push("</tbody></table></div>");
        continue;
      }
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      closeList();
      flushParagraph();
      const level = Math.min(6, heading[1].length);
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      continue;
    }
    const bullet = /^[-*+]\s+(.+)$/.exec(line);
    if (bullet) {
      flushParagraph();
      if (list !== "ul") {
        closeList();
        out.push("<ul>");
        list = "ul";
      }
      out.push(`<li>${inline(bullet[1])}</li>`);
      continue;
    }
    const ordered = /^\d+[.)]\s+(.+)$/.exec(line);
    if (ordered) {
      flushParagraph();
      if (list !== "ol") {
        closeList();
        out.push("<ol>");
        list = "ol";
      }
      out.push(`<li>${inline(ordered[1])}</li>`);
      continue;
    }
    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) {
      closeList();
      flushParagraph();
      out.push(`<blockquote>${inline(quote[1])}</blockquote>`);
      continue;
    }
    if (/^(-{3,}|\*{3,})$/.test(line.trim())) {
      closeList();
      flushParagraph();
      out.push("<hr>");
      continue;
    }
    paragraph.push(line.trim());
  }
  closeList();
  flushParagraph();
  if (inCode) out.push("</code></pre>");
  return out.join("\n");
}

function confirmDialog(title, message, confirmLabel, { option = "", danger = false } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const dialog = new Dialog({
      title,
      width: "460px",
      destroyCallback: () => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
      },
      content: `<div class="b3-dialog__content meeting-confirm">
        <p>${escapeHtml(message)}</p>
        ${option ? `<label><input type="checkbox" class="meeting-confirm__option" checked> ${escapeHtml(option)}</label>` : ""}
        <div class="meeting-confirm__actions">
          <button class="b3-button b3-button--cancel">取消</button>
          <button class="b3-button meeting-confirm__ok${danger ? " meeting-confirm__danger" : ""}">${escapeHtml(confirmLabel)}</button>
        </div>
      </div>`,
    });
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
      dialog.destroy();
    };
    dialog.element.querySelector(".b3-button--cancel").onclick = () => finish(false);
    dialog.element.querySelector(".meeting-confirm__ok").onclick = () => finish(option ? { checked: dialog.element.querySelector(".meeting-confirm__option").checked } : true);
    dialog.element.querySelector(".b3-dialog__close")?.addEventListener("click", () => finish(false));
  });
}

function syncTitleHeight(input) {
  if (!input) return;
  input.style.height = "auto";
  input.style.height = `${Math.max(32, input.scrollHeight)}px`;
}

function mountMeetingTab(plugin, tab) {
  const docId = String(tab.data?.id || "");
  const root = document.createElement("div");
  root.className = "meeting-page";
  root.dataset.phase = "idle";
  const viewId = `${plugin.name}-${docId}`;
  root.innerHTML = `
    <header class="meeting-header">
      <div class="meeting-view-slot">
        <div class="meeting-view-switcher meeting-switcher" role="tablist" aria-label="会议视角" hidden>
          <button type="button" role="tab" id="${viewId}-summary-tab" aria-controls="${viewId}-summary-panel" data-view="summary" aria-selected="false">
            <span class="meeting-tab__icon" data-field="summary-tab-icon">${icon("iconMeetingSparkle")}</span>
            <span class="meeting-tab__label"><span>纪要</span><span class="meeting-tab__sub" data-field="summary-tab-sub"></span></span>
            <span class="meeting-tab__suffix" data-field="summary-tab-suffix" hidden>${icon("iconMeetingChevron")}</span>
          </button>
          <button type="button" role="tab" id="${viewId}-notes-tab" aria-controls="${viewId}-notes-panel" data-view="notes" aria-selected="true">
            <span class="meeting-tab__icon">${icon("iconMeetingNotes")}</span>
            <span class="meeting-tab__label"><span>笔记</span></span>
          </button>
          <button type="button" role="tab" id="${viewId}-transcript-tab" aria-controls="${viewId}-transcript-panel" data-view="transcript" aria-selected="false">
            <span class="meeting-tab__icon" data-field="transcript-tab-icon">${icon("iconMeetingWave")}</span>
            <span class="meeting-tab__label"><span data-field="transcript-tab-label">转写</span></span>
            <span class="meeting-tab__suffix" data-field="transcript-tab-suffix" hidden>${icon("iconMeetingEdit")}</span>
          </button>
        </div>
        <div class="meeting-summary-popover" data-field="summary-popover" role="dialog" aria-label="纪要设置" hidden></div>
      </div>
      <div class="meeting-header__spacer"></div>
      <div class="meeting-controlbar">
        <div class="meeting-controlbar__setup">
          <div class="meeting-recording-preparation" data-field="recording-preparation">
            <details class="meeting-mode-picker">
              <summary><span data-field="mode-label">线下会议</span>${icon("iconMeetingChevron")}</summary>
              <div class="meeting-mode" role="group" aria-label="录音模式">
                <button type="button" data-mode="offline"><span>线下会议</span><small>录下你和身边人的声音</small></button>
                <button type="button" data-mode="online"><span>线上会议</span><small>同时录下麦克风和电脑播放的声音，请使用耳机</small></button>
                <div class="meeting-mode__divider" role="separator"></div>
                <button type="button" data-action="open-hotwords"><span data-field="hotwords-mode-label">本场热词</span><small>调整人名、产品名与术语词表</small></button>
              </div>
            </details>
            <button class="meeting-btn meeting-btn--start" data-action="start">
              ${RECORDING_ICON}
              <span data-field="start-label">开始录音</span>
            </button>
            <button type="button" class="meeting-btn meeting-btn--quiet" data-action="cancel-recording">取消</button>
          </div>
          <details class="meeting-recording-menu">
            <summary aria-label="补充录音"><span data-field="recording-entry-icon">${RECORDING_ICON}</span><span data-field="recording-entry-label">补录</span>${icon("iconMeetingChevron")}</summary>
            <div class="meeting-recording-menu__panel">
              <button type="button" data-action="prepare-recording"><span>现场补录</span><small>选择本段录音方式，新增一段录音</small></button>
              <button type="button" data-action="import-audio"><span>添加已有录音</span><small>导入手机或录音笔保存的文件</small></button>
              <div class="meeting-mode__divider" role="separator"></div>
              <button type="button" data-action="open-hotwords-menu"><span data-field="hotwords-menu-label">本场热词</span><small>调整人名、产品名与术语词表</small></button>
            </div>
          </details>
        </div>
        <div class="meeting-controlbar__live">
          <span class="meeting-live">
            <span class="meeting-live__dot"></span>
            <span class="meeting-timer" data-field="timer" role="timer">00:00</span>
            <span class="meeting-live__state" data-field="live-state"></span>
            <span class="meeting-levels" data-field="levels" hidden>
              <meter class="meeting-level meeting-level--mic" min="0" max="1" value="0" data-field="mic-level" title="麦克风" aria-label="麦克风音量"></meter>
              <meter class="meeting-level meeting-level--speaker" min="0" max="1" value="0" data-field="speaker-level" title="电脑声音" aria-label="电脑声音音量"></meter>
            </span>
          </span>
          <button class="meeting-btn meeting-btn--outline" data-action="pause">
            <span class="meeting-btn__icon" data-field="pause-icon"></span>
            <span data-field="pause-label">暂停</span>
          </button>
          <button class="meeting-btn meeting-btn--danger" data-action="stop">
            <span class="meeting-btn__icon meeting-btn__icon--danger" data-field="stop-icon"></span>
            <span data-field="stop-label">结束</span>
          </button>
        </div>
      </div>
      <div class="meeting-header__actions">
        <button class="meeting-icon-btn meeting-open-doc" data-action="open-doc" aria-label="在思源中编辑" title="在思源中编辑">${icon("iconMeetingOpen")}</button>
        <button class="meeting-icon-btn" data-action="more" data-menu="true" aria-haspopup="menu" aria-label="更多操作" title="更多">${icon("iconMeetingMore")}</button>
      </div>
    </header>
    <div class="meeting-hint" data-field="hint"></div>
    <div class="meeting-banners" data-field="banners"></div>
    <div class="meeting-sheet">
      <div class="meeting-doc-anchor">
        <textarea class="meeting-title" rows="1" aria-label="会议标题" placeholder="未命名会议" spellcheck="false" autocomplete="off"></textarea>
        <div class="meeting-doc-meta" data-field="doc-meta"></div>
      </div>
      <div class="meeting-body">
        <div class="meeting-editor" data-field="editor" role="tabpanel" id="${viewId}-notes-panel" aria-labelledby="${viewId}-notes-tab"></div>
        <section class="meeting-view meeting-view--summary" data-view-content="summary" role="tabpanel" id="${viewId}-summary-panel" aria-labelledby="${viewId}-summary-tab" hidden></section>
        <section class="meeting-view meeting-view--transcript" data-view-content="transcript" role="tabpanel" id="${viewId}-transcript-panel" aria-labelledby="${viewId}-transcript-tab" hidden>
          <div class="meeting-audio-section">
            <div class="meeting-player-section" data-section="player"></div>
          </div>
          <div class="meeting-transcript-find" data-field="transcript-find" hidden>
            <label class="meeting-search meeting-transcript-search">${icon("iconMeetingSearch")}<input type="search" data-field="transcript-search" aria-label="搜索转写内容" placeholder="搜索转写内容"></label>
            <span class="meeting-search-count" data-field="search-count" role="status" aria-live="polite"></span>
            <button type="button" class="meeting-icon-btn" data-action="previous-match" aria-label="上一处匹配" title="上一处（Shift+Enter）">${icon("iconMeetingArrowUp")}</button>
            <button type="button" class="meeting-icon-btn" data-action="next-match" aria-label="下一处匹配" title="下一处（Enter）">${icon("iconMeetingArrowDown")}</button>
            <button type="button" class="meeting-icon-btn" data-action="close-search" aria-label="关闭搜索" title="关闭（Esc）">${icon("iconMeetingClose")}</button>
          </div>
          <div class="meeting-transcript-reader" data-field="transcript-reader" tabindex="0" aria-label="转写阅读区">
            <div class="meeting-transcript-section" data-section="transcript"></div>
          </div>
          <button type="button" hidden class="meeting-btn meeting-return" data-action="return-current"></button>
          <div class="meeting-transcript-native-editor" data-field="transcript-editor" hidden></div>
        </section>
      </div>
    </div>
    <div class="meeting-mini-player" data-field="mini-player" role="region" aria-label="跨视图回听控制" hidden>
      <button type="button" class="meeting-mini-player__play" data-action="mini-toggle" aria-label="暂停回听">${icon("iconMeetingPause")}</button>
      <span class="meeting-mini-player__wave" aria-hidden="true">${icon("iconMeetingWave")}</span>
      <span class="meeting-mini-player__label" data-field="mini-label"></span>
      <span class="meeting-mini-player__times" data-field="mini-times">00:00 / 00:00</span>
      <button type="button" class="meeting-link" data-action="mini-locate">定位转写</button>
      <button type="button" class="meeting-icon-btn meeting-mini-player__close" data-action="mini-close" aria-label="关闭迷你播放器" title="关闭并暂停">${icon("iconMeetingClose")}</button>
    </div>
    <div class="meeting-hotwords-host" data-field="hotwords" hidden></div>`;
  tab.element.replaceChildren(root);

  const field = (name) => root.querySelector(`[data-field="${name}"]`);
  const action = (name) => root.querySelector(`[data-action="${name}"]`);
  const titleInput = root.querySelector(".meeting-title");
  const editorElement = field("editor");
  const ui = loadUiState(docId);

  const state = {
    docId,
    tab,
    root,
    plugin,
    controller: plugin.controller,
    meeting: null,
    recordings: [],
    transcript: [],
    sentences: [],
    transcriptId: "",
    transcriptBlocks: new Set(),
    transcriptRevision: 0,
    materialRevision: 0,
    transcriptionRequests: new Map(),
    summaries: [],
    summaryDocId: "",
    summaryContent: "",
    summaryGenerating: false,
    summarySaving: false,
    summaryStream: "",
    summaryDraft: null,
    summaryError: "",
    summaryNotice: "",
    summaryOnlyNotes: false,
    summarySelectedIds: null,
    summaryTemplateId: "general",
    summaryTemplateSaving: false,
    summaryScopeInitialized: false,
    summaryAbort: null,
    summaryPopoverOpen: false,
    material: null,
    materialDirty: true,
    hasNotes: false,
    visibleViews: ["notes"],
    selectedRecordingId: "",
    transcriptEditing: false,
    transcriptProtyle: null,
    transcriptSearchOpen: false,
    transcriptQuery: "",
    transcriptMatches: [],
    activeMatch: -1,
    followPlayback: true,
    followLive: true,
    transcriptRows: new Map(),
    playing: [],
    playbackKey: "",
    transcriptScrollTop: 0,
    peaks: null,
    playbackRate: 1,
    miniPlayerVisible: false,
    audio: new Audio(),
    ui,
    snapshot: plugin.controller.snapshot(),
    devices: [],
    micDeviceId: "",
    recordingSettingsDialog: null,
    hotwordsDialog: null,
    hotwordsContainer: field("hotwords"),
    hotwordError: "",
    recordingPreparation: false,
    mode: plugin.controller.getPrefs().mode || "offline",
    protyle: null,
    summaryProtyle: null,
    summaryEditorId: "",
    summaryEditorElement: null,
    destroyed: false,
    timers: new Set(),
    cleanups: [],
    lastSavedKey: "",
  };
  state.audio.preload = "metadata";
  state.micDeviceId = plugin.controller.getPrefs().deviceId || "";

  const cleanupFns = [];
  const onCleanup = (fn) => cleanupFns.push(fn);
  onCleanup(() => state.recordingSettingsDialog?.destroy());
  onCleanup(() => state.hotwordsDialog?.destroy());
  // SiYuan calls custom-tab update after a sync merge or native doc reload.
  const refreshSyncedMeeting = debounce(async () => {
    if (state.destroyed || !state.meeting) return;
    try {
      await Promise.all(tab.editors.map((editor) => editor.flushPendingTransactions()));
      if (state.destroyed) return;
      await refreshAll(state);
      if (state.destroyed) return;
      for (const editor of tab.editors) editor.reload(false);
    } catch (error) {
      if (!state.destroyed) showMessage(`刷新会议数据失败：${error.message}`, 6000, "error");
    }
  }, 300);
  tab.meetingRefresh = refreshSyncedMeeting;
  onCleanup(() => {
    refreshSyncedMeeting.cancel();
    delete tab.meetingRefresh;
    tab.editors = [];
  });

  onCleanup(observeTheme(root, () => updatePlayer(state)));
  const rerenderChrome = () => renderChrome(state, field, action);
  const unsubscribe = plugin.controller.subscribe((snapshot) => {
    if (state.destroyed) return;
    const previous = state.snapshot;
    state.snapshot = snapshot;
    if (snapshot.meeting?.id === docId && state.meeting) {
      if (snapshot.phase === "preparing" && previous.phase !== "preparing") {
        state.meeting.preNotes = snapshot.meeting.preNotes;
        state.materialDirty = true;
      }
      if (snapshot.meeting.firstRecordedAt) state.meeting.firstRecordedAt = snapshot.meeting.firstRecordedAt;
    }
    rerenderChrome();
    if (state.meeting && previous.phase !== snapshot.phase) {
      renderMeetingView(state);
    } else if (state.meeting && snapshot.meeting?.id === docId &&
        (previous.realtimeConnected !== snapshot.realtimeConnected || previous.realtimeNotice !== snapshot.realtimeNotice) &&
        resolveMeetingView(state) === "transcript" && !state.transcriptEditing) {
      renderTranscriptView(state);
    }
    if (
      snapshot.phase === "saved" &&
      snapshot.lastSaved?.meetingDocId === docId &&
      snapshot.savedAt !== previous.savedAt
    ) {
      void refreshAfterSave(state);
    }
    if (snapshot.pendingRecoveries !== previous.pendingRecoveries) {
      renderBanners(state);
    }
  });
  onCleanup(unsubscribe);

  let pendingHit = tab.data?.hit;
  if (pendingHit) delete tab.data.hit;
  let ready = false;
  tab.meetingHit = (hit) => {
    if (!ready) { pendingHit = hit; return; }
    if (!MEETING_VIEWS.includes(hit.view)) return;
    if (hit.view === "transcript") {
      const target = state.transcript.find((item) => item.blockId === hit.blockId);
      if (target && state.recordings.some((recording) => recording.recordingId === target.recordingId && !recording.deleted)) {
        state.selectedRecordingId = target.recordingId;
      }
      state.transcriptEditing = false;
      state.followPlayback = state.followLive = false;
      state.transcriptSearchOpen = Boolean(hit.query);
      field("transcript-search").value = state.transcriptQuery = hit.query;
    }
    setMeetingView(state, hit.view);
    requestAnimationFrame(() => {
      if (state.destroyed) return;
      if (hit.view === "transcript") {
        const index = state.transcriptMatches.findIndex((match) => match.blockId === hit.blockId);
        if (index >= 0) navigateTranscriptMatch(state, index - state.activeMatch);
        else {
          const node = state.transcriptRows.get(hit.blockId);
          if (node) revealTranscriptNode(state, node);
        }
      } else if (isBlockId(hit.blockId)) {
        root.querySelector(`[data-node-id="${hit.blockId}"]`)?.scrollIntoView({ block: "center" });
      }
    });
  };
  onCleanup(() => { delete tab.meetingHit; });
  const onSeek = (seek) => {
    if (state.destroyed || seek?.docId !== docId || !state.meeting) return;
    plugin.controller.consumeSeek(docId);
    void applySeekToMeeting(state, seek).catch((error) =>
      showMessage(`定位录音失败：${error.message}`, 5000, "error"),
    );
  };
  plugin.controller.seekEmitter.on("seek", onSeek);
  onCleanup(() => plugin.controller.seekEmitter.off("seek", onSeek));

  const unsubscribeTranscription = plugin.transcription.subscribe((event) => {
    if (state.destroyed || !state.meeting || event.meetingId !== docId) return;
    const recording = state.recordings.find((item) => item.recordingId === event.recordingId);
    if (recording) {
      recording.transcriptionStatus = event.status;
      recording.transcriptionError = event.error || "";
    }
    renderTranscriptionFeedback(state, event.recordingId);
    if (event.status === "processing" || event.status === "uploading") return;
    // Realtime batches carry their written rows; the whole transcript is
    // reread only when the recording segment's state settles.
    if (event.status === "recording" && recording) {
      if (!event.appended?.length) return;
      const added = event.appended.filter((segment) => !state.transcriptBlocks.has(segment.blockId));
      if (!added.length) return;
      ++state.transcriptRevision;
      const last = state.transcript.at(-1);
      const ordered = (!last || last.recordingId !== recording.recordingId || last.startMs <= added[0].startMs) &&
        added.every((item, index) => !index || item.startMs >= added[index - 1].startMs);
      if (!ordered) {
        refreshTranscriptView();
        return;
      }
      state.transcript.push(...added);
      state.sentences.push(...added.filter((segment) => !segment.notice));
      for (const segment of added) state.transcriptBlocks.add(segment.blockId);
      state.materialDirty = true;
      if (resolveMeetingView(state) === "transcript" && !state.transcriptEditing) {
        if (state.appendLiveRows && state.snapshot.recordingId === event.recordingId) {
          state.appendLiveRows(added);
          if (state.transcriptQuery.trim()) updateTranscriptSearch(state);
          else if (state.followLive) scrollTranscriptTo(state, reader.scrollHeight);
        } else {
          renderTranscriptView(state);
        }
      }
      if (resolveMeetingView(state) === "summary") void safeRefreshMaterial(state);
      renderViewStatus(state);
      return;
    }
    state.materialDirty = true;
    refreshTranscriptView();
  });
  onCleanup(unsubscribeTranscription);
  onCleanup(plugin.summaryTemplates.subscribe(() => {
    if (!state.destroyed) renderSummary(state);
  }));

  const refreshTitleFromServer = debounce(async () => {
    if (state.destroyed || !state.meeting) return;
    if (document.activeElement === titleInput) return;
    try {
      const info = await api.getBlockInfo(docId);
      if (state.destroyed) return;
      const title = String(info?.rootTitle || info?.title || "").trim();
      if (!title || title === state.meeting.title) return;
      state.meeting.title = title;
      titleInput.value = title;
      syncTitleHeight(titleInput);
      state.tab.tab?.updateTitle?.(title);
      state.controller.noteMeetingTitle(docId, title);
      state.materialDirty = true;
    } catch {
      // A rename in another tab may race with indexing; the next ws event retries.
    }
  }, 400);
  onCleanup(() => refreshTitleFromServer.cancel());

  const onWs = (event) => {
    if (state.destroyed) return;
    const payload = event?.detail || event;
    if (!payload) return;
    const cmd = payload.cmd || payload.command;
    if (cmd === "rename") {
      const title = payload.data?.title;
      const renamedId = payload.data?.id;
      if ((!renamedId || renamedId === docId) && title && state.meeting) {
        state.meeting.title = title;
        if (document.activeElement !== titleInput) {
          titleInput.value = title;
          syncTitleHeight(titleInput);
        }
        state.tab.tab?.updateTitle?.(title);
        state.controller.noteMeetingTitle(docId, title);
      }
      // Some rename events do not carry the title/id; verify against the doc.
      if (!renamedId || renamedId === docId) refreshTitleFromServer();
    }
    if (cmd !== "transactions" || !Array.isArray(payload.data)) return;
    for (const transaction of payload.data) {
      if (!Array.isArray(transaction.doOperations)) continue;
      for (const op of transaction.doOperations) {
        const ids = [op.id, op.parentID, op.previousID, op.nextID, op.rootID].filter(Boolean);
        // Live batches arrive from the recorder with the actual persisted rows.
        if (ids.some((id) => id === state.transcriptId || state.transcriptBlocks.has(id) ||
            state.recordings.some((item) => item.blockId === id))) {
          if (!isLiveTranscript(state)) refreshNativeTranscript();
        } else if (ids.some((id) => id === docId || (isBlockId(id) && editorElement.querySelector(`[data-node-id="${id}"]`)))) {
          markMaterialDirty();
        }
      }
    }
  };
  plugin.eventBus.on("ws-main", onWs);
  onCleanup(() => plugin.eventBus.off("ws-main", onWs));

  const titleObserver = new ResizeObserver(() => syncTitleHeight(titleInput));
  titleObserver.observe(titleInput);
  onCleanup(() => titleObserver.disconnect());
  titleInput.addEventListener("input", () => {
    if (/[\r\n]/.test(titleInput.value)) titleInput.value = titleInput.value.replace(/[\r\n]+/g, " ");
    syncTitleHeight(titleInput);
  });
  titleInput.addEventListener("change", () => void renameFromInput(state, titleInput));
  titleInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      titleInput.blur();
    }
    if (event.key === "Escape") {
      titleInput.value = state.meeting?.title || "";
      syncTitleHeight(titleInput);
      titleInput.blur();
    }
  });

  root.querySelectorAll("[data-mode]").forEach((button) => {
    button.addEventListener("click", () => {
      state.mode = button.dataset.mode;
      plugin.controller.setPrefs({ mode: state.mode });
      renderChrome(state, field, action);
      const picker = root.querySelector(".meeting-mode-picker");
      picker.open = false;
      picker.querySelector("summary").focus();
    });
  });

  const openHotwordsFromSetup = () => {
    root.querySelector(".meeting-mode-picker").open = false;
    root.querySelector(".meeting-recording-menu").open = false;
    openMeetingHotwords(state);
  };
  action("open-hotwords").addEventListener("click", openHotwordsFromSetup);
  action("open-hotwords-menu").addEventListener("click", openHotwordsFromSetup);

  const popup = ".meeting-mode-picker, .meeting-recording-menu";
  const closeSummaryPopover = () => {
    if (!state.summaryPopoverOpen) return;
    state.summaryPopoverOpen = false;
    renderSummaryPopover(state);
    renderViewSwitcher(state);
  };
  const closeOutside = (target) => {
    for (const details of root.querySelectorAll(popup)) {
      if (details.open && !details.contains(target)) details.open = false;
    }
    const viewSlot = root.querySelector(".meeting-view-slot");
    if (state.summaryPopoverOpen && viewSlot && !viewSlot.contains(target)) closeSummaryPopover();
  };
  const outside = (event) => closeOutside(event.target);
  document.addEventListener("pointerdown", outside, true);
  onCleanup(() => document.removeEventListener("pointerdown", outside, true));
  root.addEventListener("toggle", (event) => {
    if (event.target.matches(popup) && event.target.open) closeOutside(event.target);
  }, true);
  root.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.defaultPrevented && state.summaryPopoverOpen) {
      event.preventDefault();
      closeSummaryPopover();
      root.querySelector('[data-view="summary"]')?.focus();
      return;
    }
    const details = event.target.closest(popup);
    if (event.key !== "Escape" || event.defaultPrevented || !details?.open) return;
    event.preventDefault();
    details.open = false;
    details.querySelector("summary").focus();
  });

  action("prepare-recording").addEventListener("click", () => {
    state.recordingPreparation = true;
    root.querySelector(".meeting-recording-menu").open = false;
    renderChrome(state, field, action);
    root.querySelector(".meeting-mode-picker summary").focus();
  });
  action("cancel-recording").addEventListener("click", () => {
    state.recordingPreparation = false;
    root.querySelector(".meeting-mode-picker").open = false;
    renderChrome(state, field, action);
    root.querySelector(".meeting-recording-menu summary").focus();
  });

  function addAudio(file) {
    if (!state.meeting?.isMeeting) return;
    root.querySelector(".meeting-recording-menu").open = false;
    const dialog = openImport(state.meeting, () => refreshAll(state), file);
    onCleanup(() => dialog.destroy());
  }
  action("import-audio").addEventListener("click", () => addAudio());
  bindAudioImport(root, addAudio);
  action("start").addEventListener("click", () => void startFromMeeting(state));
  action("pause").addEventListener("click", () => void togglePause(state));
  action("stop").addEventListener("click", () => void stopMeeting(state));
  action("more").addEventListener("click", () => openMoreMenu(state));

  action("mini-toggle").addEventListener("click", () => {
    if (!state.audio.getAttribute("src")) return;
    if (state.audio.paused) void playAudio(state);
    else state.audio.pause();
  });
  action("mini-locate").addEventListener("click", () => {
    state.followPlayback = true;
    state.playbackKey = null;
    setMeetingView(state, "transcript");
    updatePlaybackTranscript(state, true);
  });
  action("mini-close").addEventListener("click", () => {
    state.miniPlayerVisible = false;
    state.audio.pause();
    updateMiniPlayer(state);
  });

  const reader = field("transcript-reader");
  reader.addEventListener("scroll", () => {
    if (Math.abs(reader.scrollTop - state.transcriptScrollTop) > 1) {
      if (isLiveTranscript(state)) state.followLive = false;
      else state.followPlayback = false;
      renderTranscriptTools(state);
    }
    state.transcriptScrollTop = reader.scrollTop;
  });
  const openTranscriptSearch = () => {
    if (state.transcriptEditing || !state.sentences.length) return;
    state.transcriptSearchOpen = true;
    renderTranscriptTools(state);
    const input = field("transcript-search");
    input.focus();
    input.select();
  };
  const closeTranscriptSearch = () => {
    state.transcriptSearchOpen = false;
    field("transcript-search").value = state.transcriptQuery = "";
    state.activeMatch = -1;
    updateTranscriptSearch(state);
    reader.focus();
  };
  state.toggleTranscriptSearch = () => {
    if (state.transcriptSearchOpen) closeTranscriptSearch();
    else openTranscriptSearch();
  };
  field("transcript-search").addEventListener("input", (event) => {
    if (event.isComposing) return;
    state.transcriptQuery = event.target.value;
    state.activeMatch = -1;
    if (state.transcriptQuery.trim()) state.followPlayback = state.followLive = false;
    updateTranscriptSearch(state);
    navigateTranscriptMatch(state, 0);
  });
  field("transcript-search").addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      navigateTranscriptMatch(state, event.shiftKey ? -1 : 1);
    }
    if (event.key === "Escape") {
      event.preventDefault();
      closeTranscriptSearch();
    }
  });
  action("previous-match").onclick = () => navigateTranscriptMatch(state, -1);
  action("next-match").onclick = () => navigateTranscriptMatch(state, 1);
  action("close-search").onclick = () => closeTranscriptSearch();
  action("return-current").onclick = () => {
    const live = isLiveTranscript(state);
    if (live) state.followLive = true;
    else state.followPlayback = true;
    state.playbackKey = null;
    renderTranscriptTools(state);
    if (live) scrollTranscriptTo(state, reader.scrollHeight);
    else updatePlaybackTranscript(state, true);
  };
  reader.addEventListener("contextmenu", (event) => {
    if (!state.sentences.length || state.transcriptEditing) return;
    event.preventDefault();
    openTranscriptMenu(state, event, reader);
  });
  root.addEventListener("keydown", (event) => {
    if (resolveMeetingView(state) === "transcript" && state.transcriptEditing &&
        ((event.key === "Escape" && !root.querySelector(".meeting-transcript-native-editor .protyle-hint:not(.fn__none), .meeting-transcript-native-editor .protyle-util:not(.fn__none)")) ||
         ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s"))) {
      event.preventDefault();
      event.stopPropagation();
      void toggleTranscriptEditor(state);
      return;
    }
    if (!(event.ctrlKey || event.metaKey) || !event.altKey || event.shiftKey || event.isComposing ||
        !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    const views = state.visibleViews.length > 1 ? state.visibleViews : [];
    if (!views.length) return;
    event.preventDefault();
    event.stopPropagation();
    const i = Math.max(0, views.indexOf(resolveMeetingView(state)));
    const next = views[(i + (event.key === "ArrowLeft" ? -1 : 1) + views.length) % views.length];
    setMeetingView(state, next);
    root.querySelector(`[data-view="${next}"][role="tab"]`)?.focus();
  }, true);
  root.addEventListener("keydown", (event) => {
    if (resolveMeetingView(state) !== "transcript" || state.transcriptEditing) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
      event.preventDefault();
      event.stopPropagation();
      openTranscriptSearch();
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a" &&
        !event.target.closest('input, select, textarea, [contenteditable="true"]') &&
        state.sentences.length) {
      const section = root.querySelector('[data-section="transcript"]');
      const selection = window.getSelection?.();
      if (section && selection) {
        event.preventDefault();
        selection.selectAllChildren(section);
      }
    } else if (event.code === "Space" && !event.ctrlKey && !event.metaKey && !event.altKey &&
        !event.target.closest('button, input, select, textarea, summary, a, [contenteditable="true"]') &&
        !isLiveTranscript(state) && state.audio.getAttribute("src")) {
      event.preventDefault();
      if (state.audio.paused) void playAudio(state);
      else state.audio.pause();
    }
  });
  action("open-doc").addEventListener("click", () => {
    openCurrentDoc(state);
  });
  root.querySelectorAll(".meeting-view-switcher [data-view]").forEach((button) => {
    button.addEventListener("click", () => {
      const target = button.dataset.view;
      const current = resolveMeetingView(state);
      if (target === "summary" && current === "summary") {
        state.summaryPopoverOpen = !state.summaryPopoverOpen;
        renderSummaryPopover(state);
        renderViewSwitcher(state);
        return;
      }
      if (target === "transcript" && current === "transcript" && !isLiveTranscript(state) &&
          (state.transcriptEditing || state.sentences.length > 0)) {
        void toggleTranscriptEditor(state);
        return;
      }
      setMeetingView(state, target);
    });
    button.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      openViewTabMenu(state, button.dataset.view, event);
    });
    button.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const tabs = Array.from(root.querySelectorAll(".meeting-view-switcher [data-view]")).filter((tabButton) => !tabButton.hidden);
      if (tabs.length < 2) return;
      const index = tabs.indexOf(button);
      const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
        : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
      setMeetingView(state, tabs[next].dataset.view);
      tabs[next].focus();
    });
  });

  state.meter = playbackMeter(state.audio, () => state.player?.spectrumView?.wake());
  state.audio.addEventListener("playing", () => state.player?.spectrumView?.wake());
  state.audio.addEventListener("timeupdate", () => updatePlayer(state));
  state.audio.addEventListener("play", () => updatePlayer(state));
  state.audio.addEventListener("pause", () => updatePlayer(state));
  state.audio.addEventListener("ended", () => updatePlayer(state));
  state.audio.addEventListener("loadedmetadata", () => updatePlayer(state));
  state.audio.addEventListener("error", () => {
    if (state.audio.getAttribute("src")) {
      showMessage("无法播放这段录音，资源可能尚未同步到本机", 5000, "error");
    }
  });

  const markMaterialDirty = debounce(() => {
    if (state.destroyed) return;
    state.materialDirty = true;
    const wysiwyg = state.protyle?.protyle?.wysiwyg?.element;
    if (wysiwyg) {
      const hasNotes = Boolean(wysiwyg.textContent.replace(/\u200b/g, "").trim());
      if (hasNotes !== state.hasNotes) {
        state.hasNotes = hasNotes;
        renderViewSwitcher(state);
      }
    }
    if (resolveMeetingView(state) === "summary") {
      state.materialDirty = false;
      void safeRefreshMaterial(state);
    }
  }, 500);
  function refreshTranscriptView() {
    void refreshTranscriptData(state).then((data) => {
      if (data && !state.destroyed && resolveMeetingView(state) === "summary") void safeRefreshMaterial(state);
    }).catch((error) => showMessage(`刷新转写失败：${error.message}`, 5000, "error"));
  }
  const refreshNativeTranscript = debounce(() => {
    if (state.destroyed || !state.meeting || state.transcriptEditing || isLiveTranscript(state)) return;
    refreshTranscriptView();
  }, 500);
  onCleanup(() => refreshNativeTranscript.cancel());

  void initialize();

  async function initialize() {
    try {
      state.meeting = await meetingStore.getMeeting(docId);
      if (state.destroyed) return;
      state.summaryTemplateId = state.meeting.summaryTemplate || "general";
      plugin.controller.selectMeeting(state.meeting);
      titleInput.value = state.meeting.title || "";
      syncTitleHeight(titleInput);
      tab.tab?.updateTitle?.(state.meeting.title || "");
      if (!state.meeting.isMeeting) {
        showMessage("这篇文档没有会议属性，录音功能不可用", 6000, "error");
      }
      state.protyle = new Protyle(plugin.app, editorElement, {
        blockId: docId,
        mode: "wysiwyg",
        action: ["cb-get-all"],
        render: {
          background: false,
          title: false,
          gutter: true,
          breadcrumb: false,
          scroll: true,
        },
      });
      registerMeetingEditors(state);
      const wysiwyg = state.protyle?.protyle?.wysiwyg?.element;
      if (wysiwyg) {
        wysiwyg.classList.add("meeting-notes-editor");
        wysiwyg.addEventListener("input", markMaterialDirty);
        onCleanup(() => wysiwyg.removeEventListener("input", markMaterialDirty));
      }
      await Promise.all([refreshTranscriptData(state), refreshSummaries(state)]);
      if (state.destroyed) return;
      await safeRefreshMaterial(state);
      if (state.destroyed) return;
      // Opening notes must still work if the capture window is unavailable.
      await loadDevices(state).catch((error) => console.warn("[siyuan-meeting] microphone list", error));
      if (state.destroyed) return;
      renderChrome(state, field, action);
      renderMeetingView(state);
      renderBanners(state);
      ready = true;
      if (pendingHit) tab.meetingHit(pendingHit);
      await plugin.transcription.resumePending(state.meeting);
      if (state.destroyed) return;
      const pendingSeek = plugin.controller.consumeSeek(docId);
      if (pendingSeek) {
        await applySeekToMeeting(state, pendingSeek).catch((error) =>
          showMessage(`定位录音失败：${error.message}`, 5000, "error"),
        );
      }
    } catch (error) {
      if (state.destroyed) return;
      showMessage(`打开会议失败：${error.message}`, 8000, "error");
      renderFatal(state, error);
    }
  }

  function destroy() {
    state.destroyed = true;
    cleanupFns.forEach((fn) => {
      try {
        fn();
      } catch {
        // ignore cleanup errors
      }
    });
    state.player?.stopScan?.();
    state.player?.spectrumView?.dispose();
    state.meter?.dispose();
    markMaterialDirty.cancel();
    state.waveObserver?.disconnect();
    try {
      state.audio.pause();
      state.audio.src = "";
    } catch {
      // ignore
    }
    state.summaryAbort?.abort();
    clearTimeout(state.streamTimer);
    try {
      state.summaryProtyle?.destroy();
      state.transcriptProtyle?.destroy();
      state.protyle?.destroy();
    } catch {
      // editor may already be destroyed by SiYuan
    }
  }

  tab.meetingCleanup = destroy;
  return destroy;
}

async function renameFromInput(state, input) {
  const title = input.value.replace(/[\r\n]+/g, " ").trim();
  if (!title) {
    input.value = state.meeting?.title || "";
    syncTitleHeight(input);
    return;
  }
  if (title === state.meeting?.title) {
    syncTitleHeight(input);
    return;
  }
  try {
    const next = await state.controller.renameMeeting(state.docId, title);
    state.meeting.title = next;
    input.value = next;
    syncTitleHeight(input);
    state.materialDirty = true;
    state.tab.tab?.updateTitle?.(next);
  } catch (error) {
    input.value = state.meeting?.title || "";
    syncTitleHeight(input);
    showMessage(`重命名失败：${error.message}`, 6000, "error");
  }
}

async function loadDevices(state, select) {
  const devices = await state.controller.getDevices(true);
  if (state.destroyed) return;
  state.devices = devices;
  if (state.micDeviceId && !devices.some((item) => item.deviceId === state.micDeviceId)) {
    state.micDeviceId = "";
  }
  if (select) {
    select.replaceChildren(new Option("系统默认麦克风", ""));
    devices.forEach((device, index) => {
      select.add(new Option(device.label || `麦克风 ${index + 1}`, device.deviceId));
    });
    select.value = state.micDeviceId;
  }
}

async function startFromMeeting(state) {
  if (state.controller.isBusy()) {
    showMessage("已有会议在录音", 4000, "error");
    return;
  }
  try {
    await state.controller.startRecording({
      docId: state.docId,
      online: state.mode === "online",
      deviceId: state.micDeviceId,
    });
  } catch (error) {
    showMessage(error.message, 7000, "error");
  }
}

async function togglePause(state) {
  try {
    if (state.snapshot.phase === "paused") await state.controller.resume();
    else await state.controller.pause();
  } catch (error) {
    showMessage(error.message, 6000, "error");
  }
}

async function stopMeeting(state) {
  try {
    await state.controller.stop();
  } catch (error) {
    showMessage(error.message, 6000, "error");
  }
}

function renderChrome(state, field, action) {
  renderMeetingHotwords(state);
  const snapshot = state.snapshot || state.controller.snapshot();
  const phase = snapshot.phase || "idle";
  const activeHere = snapshot.meeting?.id === state.docId;
  state.root.dataset.theme = state.controller.isDark() ? "dark" : "light";
  const anotherActive = state.controller.isBusy() && !activeHere;
  state.root.dataset.phase = activeHere ? phase : anotherActive ? "blocked" : "idle";
  const live = activeHere && (["preparing", "recording", "paused", "saving"].includes(phase) ||
    (phase === "error" && (snapshot.hasStore || snapshot.hasFrames)));
  state.root.classList.toggle("is-active", live);
  const setup = state.root.querySelector(".meeting-controlbar__setup");
  const liveBar = state.root.querySelector(".meeting-controlbar__live");
  setup.hidden = live;
  liveBar.hidden = !live;
  if (live) {
    state.recordingPreparation = false;
    state.root.querySelector(".meeting-mode-picker").open = false;
    state.root.querySelector(".meeting-recording-menu").open = false;
    state.recordingSettingsDialog?.destroy();
  }

  const hasSegments = Boolean(state.meeting?.segments) || state.recordings.length > 0;
  rootSetText(field("start-label"), hasSegments ? "开始补录" : "开始录音");
  field("recording-preparation").hidden = hasSegments && !state.recordingPreparation;
  action("cancel-recording").hidden = !hasSegments;
  const recordingMenu = state.root.querySelector(".meeting-recording-menu");
  recordingMenu.hidden = hasSegments && state.recordingPreparation;
  recordingMenu.dataset.compact = String(!hasSegments);
  recordingMenu.querySelector("summary").setAttribute("aria-label", hasSegments ? "补充录音" : "更多录音方式");
  recordingMenu.querySelector("summary").title = hasSegments ? "补录或添加已有录音" : "添加已有录音";
  field("recording-entry-icon").hidden = !hasSegments;
  field("recording-entry-label").hidden = !hasSegments;
  action("prepare-recording").hidden = !hasSegments;
  action("start").disabled = Boolean(anotherActive) || Boolean(state.hotwordsSaving) || state.meeting?.isMeeting === false;
  action("prepare-recording").disabled = action("start").disabled;
  action("start").title = anotherActive ? "已有其他会议在录音" : hasSegments ? "在原会议下新增录音段" : "开始录音";

  state.root.querySelectorAll("[data-mode]").forEach((button) => {
    const selected = button.dataset.mode === state.mode;
    button.setAttribute("aria-pressed", String(selected));
  });

  // Live controls
  const timer = field("timer");
  if (timer) timer.textContent = formatDuration(snapshot.elapsedMs || 0);
  field("live-state").textContent =
    phase === "preparing" ? "正在准备" : phase === "paused" ? "已暂停" : phase === "saving" ? "正在保存" : phase === "error" ? "需要处理" : "";

  const pauseButton = action("pause");
  const stopButton = action("stop");
  const pauseIcon = pauseButton.querySelector('[data-field="pause-icon"]');
  const stopIcon = stopButton.querySelector('[data-field="stop-icon"]');
  const paused = phase === "paused";
  const pauseKind = paused ? "play" : "pause";
  if (pauseIcon && pauseIcon.dataset.kind !== pauseKind) {
    pauseIcon.dataset.kind = pauseKind;
    pauseIcon.innerHTML = icon(paused ? "iconMeetingPlay" : "iconMeetingPause");
  }
  rootSetText(pauseButton.querySelector('[data-field="pause-label"]'), paused ? "继续" : "暂停");
  pauseButton.disabled = !["recording", "paused"].includes(phase);
  const stopKind = phase === "saving" ? "loading" : "square";
  if (stopIcon && stopIcon.dataset.kind !== stopKind) {
    stopIcon.dataset.kind = stopKind;
    stopIcon.innerHTML = stopKind === "loading" ? ICON_SPINNER : icon("iconMeetingStop");
  }
  rootSetText(
    stopButton.querySelector('[data-field="stop-label"]'),
    phase === "saving" ? "正在保存…" : "结束",
  );
  stopButton.disabled = phase === "saving";

  const online = live ? snapshot.online : state.mode === "online";
  const deviceId = live ? snapshot.deviceId : state.micDeviceId;
  const deviceName = (live ? snapshot.devices : state.devices).find((device) => device.deviceId === deviceId)?.label || "系统默认麦克风";
  rootSetText(field("mode-label"), online ? "线上会议" : "线下会议");
  const source = `${online ? "麦克风 + 电脑声音" : "仅麦克风"} · ${deviceName}`;
  const capturing = live && ["recording", "paused"].includes(phase);
  field("levels").hidden = !capturing;
  field("levels").title = source;
  if (!anotherActive) action("start").title += ` · ${source}${online ? "。请使用耳机，避免外放声音被重复录入" : ""}`;
  field("speaker-level").hidden = !online;
  field("mic-level").value = phase === "recording" ? Math.min(1, Math.max(0, Number(snapshot.levels?.[0] || 0)) * 6) : 0;
  field("speaker-level").value = phase === "recording" ? Math.min(1, Math.max(0, Number(snapshot.levels?.[1] || 0)) * 6) : 0;
  if (live) {
    state.miniPlayerVisible = false;
    if (!state.audio.paused) state.audio.pause();
  }
  renderDocMeta(state);
  renderViewSwitcher(state);
  renderViewStatus(state);
  updateMiniPlayer(state);
  renderHint(state, field);
  renderBanners(state);
}

function renderDocMeta(state) {
  const host = state.root.querySelector('[data-field="doc-meta"]');
  if (!host || !state.meeting) return;
  const parts = [];
  const when = state.meeting.firstRecordedAt || state.meeting.startedAt;
  if (when) parts.push(formatDateTime(when));
  const live = isLiveTranscript(state);
  if (live) {
    const mode = state.snapshot.online ? "线上会议" : "线下会议";
    const status = state.snapshot.phase === "paused" ? "已暂停"
      : state.snapshot.phase === "saving" ? "正在保存"
        : state.snapshot.phase === "preparing" ? "正在准备" : "正在录音";
    parts.push(mode, status);
  } else {
    const available = state.recordings.filter((item) => !item.deleted);
    const totalSeconds = available.reduce((sum, item) => sum + (Number(item.seconds) || 0), 0);
    if (totalSeconds > 0) parts.push(formatDuration(totalSeconds * 1000, { alwaysHours: totalSeconds >= 3600 }));
    if (available.length > 1) parts.push(`${available.length} 段录音`);
    const latest = state.summaries[0];
    if (resolveMeetingView(state) === "summary" && latest) {
      if (latest.generatedAt) parts.push(`生成于 ${formatClock(latest.generatedAt)}`);
      if (latest.sources) parts.push(latest.sources);
    }
  }
  rootSetText(host, parts.join(" · "));
}

function renderViewSwitcher(state) {
  const switcher = state.root.querySelector(".meeting-view-switcher");
  if (!switcher) return;
  const current = resolveMeetingView(state);
  const live = isLiveTranscript(state);
  const available = state.recordings.filter((item) => !item.deleted);
  const views = visibleMeetingViews({
    live,
    hasRecordings: available.length > 0,
    hasTranscript: state.sentences.length > 0,
    hasSummary: state.summaries.length > 0,
    hasNotes: state.hasNotes,
    summaryBusy: state.summaryGenerating || state.summarySaving,
    summaryPending: Boolean(state.summaryError || state.summaryDraft),
    currentView: current,
  });
  state.visibleViews = views;
  switcher.hidden = views.length <= 1;

  const summaryTab = switcher.querySelector('[data-view="summary"]');
  const notesTab = switcher.querySelector('[data-view="notes"]');
  const transcriptTab = switcher.querySelector('[data-view="transcript"]');
  const template = state.plugin.summaryTemplates.get(state.summaryTemplateId);
  const summaryActive = current === "summary";
  const transcriptActive = current === "transcript";
  const canEditTranscript = transcriptActive && !live && (state.transcriptEditing || state.sentences.length > 0);

  if (summaryTab) {
    summaryTab.hidden = !views.includes("summary");
    summaryTab.classList.toggle("is-active", summaryActive);
    summaryTab.setAttribute("aria-selected", String(summaryActive));
    summaryTab.tabIndex = summaryActive ? 0 : -1;
    summaryTab.setAttribute("aria-haspopup", summaryActive ? "dialog" : "false");
    summaryTab.setAttribute("aria-expanded", summaryActive ? String(state.summaryPopoverOpen) : "false");
    const sub = summaryTab.querySelector('[data-field="summary-tab-sub"]');
    if (sub) rootSetText(sub, template?.name ? ` · ${template.name}` : "");
    const suffix = summaryTab.querySelector('[data-field="summary-tab-suffix"]');
    if (suffix) suffix.hidden = !summaryActive;
    const iconHost = summaryTab.querySelector('[data-field="summary-tab-icon"]');
    const busy = state.summaryGenerating || state.summarySaving;
    if (iconHost && iconHost.dataset.kind !== (busy ? "busy" : "idle")) {
      iconHost.dataset.kind = busy ? "busy" : "idle";
      iconHost.innerHTML = busy ? ICON_SPINNER : icon("iconMeetingSparkle");
    }
    summaryTab.title = summaryActive ? "点击切换纪要模板、材料范围或重新生成" : "纪要";
  }

  if (notesTab) {
    notesTab.hidden = !views.includes("notes");
    const active = current === "notes";
    notesTab.classList.toggle("is-active", active);
    notesTab.setAttribute("aria-selected", String(active));
    notesTab.tabIndex = active ? 0 : -1;
    notesTab.title = "笔记";
  }

  if (transcriptTab) {
    transcriptTab.hidden = !views.includes("transcript");
    transcriptTab.classList.toggle("is-active", transcriptActive);
    transcriptTab.classList.toggle("is-editing", transcriptActive && state.transcriptEditing);
    transcriptTab.setAttribute("aria-selected", String(transcriptActive));
    transcriptTab.tabIndex = transcriptActive ? 0 : -1;
    const label = transcriptTab.querySelector('[data-field="transcript-tab-label"]');
    if (label) rootSetText(label, state.transcriptEditing ? "完成编辑" : "转写");
    const suffix = transcriptTab.querySelector('[data-field="transcript-tab-suffix"]');
    if (suffix) {
      suffix.hidden = !canEditTranscript;
      const kind = state.transcriptEditing ? "done" : "edit";
      if (suffix.dataset.kind !== kind) {
        suffix.dataset.kind = kind;
        suffix.innerHTML = icon(state.transcriptEditing ? "iconMeetingCheck" : "iconMeetingEdit");
      }
    }
  }
}

function openViewTabMenu(state, view, event) {
  const menu = new Menu("meeting-view-tab-menu");
  if (view === "summary") {
    menu.addItem({
      icon: "iconMeetingCopy",
      label: "复制纪要",
      disabled: !state.summaryContent.trim(),
      click: () => void copyText(state.summaryContent.trim(), "纪要已复制"),
    });
    menu.addItem({
      icon: "iconMeetingRefresh",
      label: state.summaries.length ? "重新生成纪要" : "生成纪要",
      disabled: state.summaryGenerating || state.summarySaving || !state.plugin.summaryTemplates.get(state.summaryTemplateId),
      click: () => {
        setMeetingView(state, "summary");
        void generateSummary(state);
      },
    });
  } else if (view === "transcript") {
    menu.addItem({
      icon: "iconMeetingCopy",
      label: "复制全部转写",
      disabled: !state.sentences.length,
      click: () => void copyTranscriptText(state),
    });
    if (!isLiveTranscript(state) && (state.transcriptEditing || state.sentences.length > 0)) {
      menu.addItem({
        icon: "iconMeetingEdit",
        label: state.transcriptEditing ? "完成编辑" : "编辑转写",
        click: () => {
          if (resolveMeetingView(state) !== "transcript") setMeetingView(state, "transcript");
          void toggleTranscriptEditor(state);
        },
      });
    }
  } else {
    menu.addItem({
      icon: "iconMeetingCopy",
      label: "复制会议内容",
      click: () => openCopyMeeting(state),
    });
  }
  menu.addSeparator();
  menu.addItem({
    icon: "iconMeetingOpen",
    label: "在思源中编辑",
    click: () => {
      if (view === "notes") void api.openDoc(state.plugin.app, state.docId).catch((error) => showMessage(error.message, 5000, "error"));
      else openChildDoc(state, view, view === "summary" ? state.summaryDocId : "");
    },
  });
  menu.open({ x: event.clientX, y: event.clientY });
}

function rootSetText(node, text) {
  if (node && node.textContent !== text) node.textContent = text;
}

function renderHint(state, field) {
  const snapshot = state.snapshot;
  const phase = snapshot.phase;
  const activeHere = snapshot.meeting?.id === state.docId;
  const anotherActive = state.controller.isBusy() && !activeHere;
  let hint = "";
  if (anotherActive) {
    hint = `已有会议在录音：${snapshot.meeting?.title || "其他会议"}`;
  } else if (phase === "recording" || phase === "paused") {
    // The control bar carries routine state; this row is for notices only.
    hint = snapshot.notice || "";
  } else if (phase === "error" && activeHere) {
    hint = snapshot.saveFailed
      ? "音频仍保存在本机，归档失败不会丢弃已录内容。"
      : "采集需要处理；已写入的部分不会丢弃。";
  } else if (state.hotwordError) {
    hint = `本场热词需要处理：${state.hotwordError}（可在「⋯ → 本场热词」调整）`;
  }
  rootSetText(field("hint"), hint);
}

function renderBanners(state) {
  const container = state.root.querySelector('[data-field="banners"]');
  if (!container) return;
  const snapshot = state.snapshot;
  const recovery = state.controller.pendingRecoveries.find(
    (item) => item.meta?.docId === state.docId,
  );
  const signature = [
    recovery?.dir || "",
    recovery?.seconds || "",
    snapshot.saveFailed ? 1 : 0,
    snapshot.error || "",
    snapshot.needsAttention || "",
    snapshot.hasStore ? 1 : 0,
    snapshot.phase || "",
  ].join("|");
  if (state.bannerSignature === signature) return;
  state.bannerSignature = signature;
  container.replaceChildren();

  if (recovery) {
    const banner = h("div", "meeting-banner meeting-banner--warning");
    const text = recovery.interrupted
      ? `上次录音开始于 ${formatClock(recovery.meta?.startedAt)}，意外中断前已保存 ${formatDuration(
          (recovery.seconds || 0) * 1000,
        )}。`
      : `上次录音已保存在本机但尚未归档（${formatDuration((recovery.seconds || 0) * 1000)}）。`;
    banner.innerHTML = `${icon("iconMeetingWarning")}<span>${escapeHtml(text)}</span>`;
    const save = h("button", "meeting-banner__action", "保存已录部分");
    save.onclick = async () => {
      save.disabled = true;
      try {
        await state.controller.recoverRecording(recovery.dir);
        await refreshAfterSave(state);
        showMessage("已恢复并归档上次录音", 4000);
      } catch (error) {
        showMessage(`恢复失败：${error.message}`, 7000, "error");
        save.disabled = false;
      }
    };
    const later = h("button", "meeting-banner__quiet", "稍后处理");
    later.onclick = () => void state.controller.dismissRecovery(recovery.dir);
    banner.append(save, later);
    container.append(banner);
  }

  if (snapshot.saveFailed && snapshot.meeting?.id === state.docId) {
    const banner = h("div", "meeting-banner meeting-banner--error");
    banner.innerHTML = `${icon("iconMeetingWarning")}<span>${escapeHtml(snapshot.error || "保存失败")}</span>`;
    const retry = h("button", "meeting-banner__action", snapshot.lastSaved ? "重试归档" : "重试保存");
    retry.onclick = async () => {
      retry.disabled = true;
      if (snapshot.lastSaved) await state.controller.retryPendingArchives();
      else await state.controller.stop();
      await refreshAfterSave(state);
      retry.disabled = false;
    };
    banner.append(retry);
    if (state.snapshot.lastSaved?.file) {
      const open = h("button", "meeting-banner__quiet", "在文件夹中显示");
      open.onclick = () => showLastSaved(state);
      banner.append(open);
    }
    container.append(banner);
  } else if (
    snapshot.needsAttention &&
    snapshot.meeting?.id === state.docId &&
    state.controller.isActive()
  ) {
    const banner = h("div", "meeting-banner meeting-banner--warning");
    banner.innerHTML = `${icon("iconMeetingWarning")}<span>${escapeHtml(
      snapshot.needsAttention,
    )}</span>`;
    const reconnect = h("button", "meeting-banner__action", "重新连接");
    reconnect.onclick = async () => {
      try {
        await state.controller.reconnect();
      } catch (error) {
        showMessage(error.message, 6000, "error");
      }
    };
    const stop = h("button", "meeting-banner__quiet", "结束并保存");
    stop.onclick = () => void stopMeeting(state);
    banner.append(reconnect, stop);
    container.append(banner);
  } else if (state.snapshot.error && state.snapshot.meeting?.id === state.docId && !state.snapshot.saveFailed) {
    const banner = h("div", "meeting-banner meeting-banner--error");
    banner.innerHTML = `${icon("iconMeetingWarning")}<span>${escapeHtml(state.snapshot.error)}</span>`;
    if (state.snapshot.hasStore && ["recording", "preparing"].includes(state.snapshot.phase)) {
      const reconnect = h("button", "meeting-banner__action", "重新连接");
      reconnect.onclick = async () => {
        try {
          await state.controller.reconnect();
        } catch (error) {
          showMessage(error.message, 6000, "error");
        }
      };
      const stop = h("button", "meeting-banner__quiet", "结束并保存");
      stop.onclick = () => void stopMeeting(state);
      banner.append(reconnect, stop);
    } else if (state.snapshot.hasStore) {
      const stop = h("button", "meeting-banner__action", "结束并保存");
      stop.onclick = () => void stopMeeting(state);
      banner.append(stop);
    } else {
      const close = h("button", "meeting-banner__quiet", "知道了");
      close.onclick = () => {
        state.snapshot = { ...state.snapshot, error: "", needsAttention: "" };
        renderBanners(state);
      };
      banner.append(close);
    }
    container.append(banner);
  }
}

function showLastSaved(state) {
  const saved = state.snapshot.lastSaved;
  const file = saved?.file;
  if (!file) return;
  try {
    const { shell } = require("@electron/remote");
    shell.showItemInFolder(file);
  } catch {
    showMessage(file, 6000);
  }
}

function defaultMeetingView(state) {
  const active =
    state.snapshot.meeting?.id === state.docId &&
    ["preparing", "recording", "paused", "saving"].includes(state.snapshot.phase);
  if (active) return "notes";
  return state.summaries.length ? "summary" : "notes";
}

function resolveMeetingView(state) {
  return MEETING_VIEWS.includes(state.ui.view) ? state.ui.view : defaultMeetingView(state);
}

function registerMeetingEditors(state) {
  state.tab.editors = [state.protyle, state.summaryProtyle, state.transcriptProtyle].filter(Boolean);
}

function setMeetingView(state, view) {
  if (!MEETING_VIEWS.includes(view)) return;
  const previous = resolveMeetingView(state);
  if (previous === "transcript" && view !== "transcript") {
    state.miniPlayerVisible = !state.audio.paused && Boolean(state.audio.getAttribute("src")) && !isLiveTranscript(state);
  } else if (view === "transcript") {
    state.miniPlayerVisible = false;
  }
  if (view !== "summary") state.summaryPopoverOpen = false;
  state.ui.view = view;
  saveUiState(state.docId, state.ui);
  renderMeetingView(state);
}

function renderMeetingView(state) {
  if (state.destroyed) return;
  const view = resolveMeetingView(state);
  state.root.dataset.view = view;
  if (isLiveTranscript(state) && !state.audio.paused) {
    state.audio.pause();
    state.miniPlayerVisible = false;
  }
  if (view !== "summary") state.summaryPopoverOpen = false;
  const editor = state.root.querySelector(".meeting-editor");
  const summary = state.root.querySelector('[data-view-content="summary"]');
  const transcript = state.root.querySelector('[data-view-content="transcript"]');
  if (editor) editor.hidden = view !== "notes";
  if (summary) summary.hidden = view !== "summary";
  if (transcript) transcript.hidden = view !== "transcript";
  renderViewSwitcher(state);
  renderSummaryPopover(state);
  renderDocMeta(state);
  updateMiniPlayer(state);
  if (view === "notes") {
    requestAnimationFrame(() => {
      try {
        state.protyle?.resize?.();
      } catch {
        // the editor may have been disposed
      }
    });
    return;
  }
  if (view === "summary") {
    if (state.materialDirty) {
      state.materialDirty = false;
      void safeRefreshMaterial(state);
    } else {
      renderSummary(state);
    }
    return;
  }
  renderTranscriptView(state);
}

function renderTranscriptView(state) {
  const transcript = state.root.querySelector('[data-section="transcript"]');
  const active = isLiveTranscript(state);
  const player = state.root.querySelector('[data-section="player"]');
  if (player) player.hidden = active || state.transcriptEditing;
  if (!active && !state.transcriptEditing) renderRecordings(state);
  else if (active && !state.audio.paused) state.audio.pause();
  if (transcript) renderTranscript(state, transcript);
  renderTranscriptTools(state);
  state.transcriptProtyle?.resize?.();
}

async function applySeekToMeeting(state, seek) {
  if (isLiveTranscript(state)) {
    showMessage("本场录音结束保存后可回听", 3000);
    return;
  }
  if (!state.recordings.some((item) => item.recordingId === seek.recordingId)) {
    await refreshTranscriptData(state);
  }
  if (!state.recordings.some((item) => item.recordingId === seek.recordingId)) return;
  if (state.transcriptEditing) {
    state.transcriptEditing = false;
    state.materialDirty = true;
  }
  state.selectedRecordingId = seek.recordingId;
  state.miniPlayerVisible = false;
  state.ui.view = "transcript";
  saveUiState(state.docId, state.ui);
  renderMeetingView(state);
  const play = () => {
    if (state.destroyed || state.audio.dataset.recordingId !== seek.recordingId || isLiveTranscript(state)) return;
    try {
      state.audio.currentTime = Math.max(0, Number(seek.startMs || 0) / 1000);
      state.playbackKey = null;
      void playAudio(state);
    } catch {
      // the asset may not be playable on this device
    }
  };
  if (!state.audio.getAttribute("src")) return;
  if (state.audio.readyState > 0) play();
  else state.audio.addEventListener("loadedmetadata", play, { once: true });
}

async function refreshTranscriptData(state) {
  const revision = ++state.transcriptRevision;
  const data = await meetingStore.readTranscriptData(state.meeting);
  if (state.destroyed || revision !== state.transcriptRevision) return;
  state.transcriptId = data.transcriptId;
  applyRecordings(state, data.recordings);
  applyTranscript(state, data.segments);
  return data;
}

function applyRecordings(state, recordings) {
  state.recordings = recordings;
  state.meeting.segments = recordings.length;
  const available = recordings.filter((item) => !item.deleted);
  if (
    !state.selectedRecordingId ||
    !available.some((item) => item.recordingId === state.selectedRecordingId)
  ) {
    state.selectedRecordingId = available[available.length - 1]?.recordingId || "";
  }
  if (!isLiveTranscript(state) && !state.transcriptEditing) renderRecordings(state);
  renderDocMeta(state);
  renderViewSwitcher(state);
  renderViewStatus(state);
}

function applyTranscript(state, segments) {
  state.transcript = segments;
  state.sentences = segments.filter((segment) => !segment.notice);
  state.transcriptBlocks = new Set(segments.map((segment) => segment.blockId));
  state.materialDirty = true;
  const section = state.root.querySelector('[data-section="transcript"]');
  if (section && resolveMeetingView(state) === "transcript" && !state.transcriptEditing) renderTranscript(state, section);
  if (state.player?.recording) updatePlayerSegmentAction(state, state.player.recording);
  renderViewSwitcher(state);
  renderViewStatus(state);
}

async function refreshSummaries(state) {
  const summaries = await meetingStore.readSummaries(state.meeting);
  if (state.destroyed) return;
  const latest = summaries[0];
  const content = latest ? await meetingStore.readSummaryContent(latest.id) : "";
  if (state.destroyed) return;
  state.summaries = summaries;
  if (latest) {
    state.summaryDocId = latest.id;
    state.summaryContent = content;
    if (!state.summaryScopeInitialized && !state.summaryGenerating) {
      state.summaryOnlyNotes = Boolean(latest.basis?.onlyNotes);
      state.summarySelectedIds = Array.isArray(latest.basis?.recordingIds) ? latest.basis.recordingIds : null;
      state.materialDirty = true;
    }
  } else {
    state.summaryDocId = "";
    state.summaryContent = "";
  }
  state.summaryScopeInitialized = true;
  renderSummary(state);
}

function safeRefreshMaterial(state) {
  return refreshMaterial(state).catch((error) => {
    state.summaryError = `读取纪要材料失败：${error.message}`;
    renderSummary(state);
  });
}

async function refreshMaterial(state) {
  const revision = ++state.materialRevision;
  const notes = await meetingStore.readBodyMarkdown(state.docId);
  if (state.destroyed || revision !== state.materialRevision) return;
  state.hasNotes = Boolean(String(notes || "").trim());
  state.material = summaryMaterial(state.meeting, notes, state.transcript,
    state.summaryOnlyNotes, state.summarySelectedIds);
  state.materialDirty = false;
  renderViewSwitcher(state);
  renderSummary(state);
}

function summaryMaterial(meeting, notes, segments, onlyNotes, recordingIds) {
  return prompts.buildMeetingMaterial({
    title: meeting.title,
    startedAt: meeting.firstRecordedAt || meeting.startedAt,
    preMeetingNotes: meeting.preNotes,
    meetingNotes: notes, segments, onlyNotes, recordingIds,
  });
}

async function refreshAfterSave(state) {
  if (!state.meeting) return;
  try {
    await refreshTranscriptData(state);
    if (state.destroyed) return;
    await safeRefreshMaterial(state);
    if (state.destroyed) return;
    renderChrome(
      state,
      (name) => state.root.querySelector(`[data-field="${name}"]`),
      (name) => state.root.querySelector(`[data-action="${name}"]`),
    );
    renderMeetingView(state);
  } catch (error) {
    showMessage(`刷新会议数据失败：${error.message}`, 6000, "error");
  }
}

function renderRecordings(state) {
  const playerSection = state.root.querySelector('[data-section="player"]');
  const available = state.recordings.filter((recording) => !recording.deleted);
  const selected = available.find((item) => item.recordingId === state.selectedRecordingId);
  const previous = state.player?.recording;
  const multi = available.length > 1;
  const recreate = !selected || selected.recordingId !== previous?.recordingId || selected.assetPath !== previous?.assetPath ||
    selected.peaksStale !== previous?.peaksStale || selected.seconds !== previous?.seconds ||
    Boolean(state.player?.multi) !== multi;
  if (recreate) {
    state.waveObserver?.disconnect();
    state.player?.stopScan?.();
    state.player?.spectrumView?.dispose();
    state.player = null;
    playerSection?.replaceChildren();
  }

  if (!selected && state.audio.dataset.recordingId) {
    state.audio.pause();
    state.audio.removeAttribute("src");
    delete state.audio.dataset.recordingId;
    state.audio.load();
    state.miniPlayerVisible = false;
    updateMiniPlayer(state);
  }
  if (!available.length || !selected) return;

  if (playerSection && !isLiveTranscript(state) && !state.transcriptEditing) {
    if (!state.player) playerSection.append(playerView(state, selected, available));
    const player = state.player;
    player.recording = selected;
    player.available = available;
    updatePlayerSegmentAction(state, selected);
    if (player.recording !== previous) {
      layoutWaveform(state);
      updatePlayer(state);
    }
  }
}

async function discardTranscriptionTask(state, recording) {
  if (!await confirmDialog("放弃本次识别结果", "保留现有转写，清理本次任务及云端临时录音。", "放弃结果", { danger: true })) return;
  try {
    await state.plugin.transcription.discard(state.meeting, recording);
    renderRecordings(state);
    renderTranscriptionFeedback(state, recording.recordingId);
  } catch (error) {
    showMessage(error.message, 6000, "error");
  }
}

async function deleteRecordingAction(state, recording) {
  const { recordingId, blockId: expectedBlockId, assetPath: expectedAssetPath } = recording;
  let edited, expectedFingerprint;
  try {
    await state.transcriptProtyle?.flushPendingTransactions();
    expectedFingerprint = await meetingStore.transcriptFingerprint(state.meeting, recordingId);
    const { segments } = await meetingStore.readTranscript(state.meeting);
    if (state.destroyed) return;
    edited = segments.some((segment) => !segment.notice && segment.recordingId === recordingId) &&
      expectedFingerprint !== recording.transcriptionFingerprint;
  } catch (error) {
    showMessage(`读取转写失败：${error.message}`, 6000, "error");
    return;
  }
  const warning = edited ? "这段转写含人工修改，勾选同时删除会丢失这些文字。" : "取消勾选可保留已有转写文字。";
  const choice = await confirmDialog("删除录音", `删除这段录音及其附件后无法回听。${warning}`, "删除录音", { danger: true, option: "同时删除这段录音的转写文字" });
  if (!choice || state.destroyed) return;
  if (state.plugin.transcription.isRunning(recording.recordingId) || state.plugin.transcription.pendingFor(state.docId, recording.recordingId) ||
      (state.snapshot?.recordingId === recording.recordingId && state.plugin.controller.isBusy())) {
    showMessage("请先完成录音和转写任务", 6000, "error");
    return;
  }
  try {
    await meetingStore.deleteRecording(state.meeting, recordingId, {
      deleteTranscript: choice.checked, expectedBlockId, expectedAssetPath, expectedFingerprint,
    });
    await refreshTranscriptData(state);
    showMessage(choice.checked ? "录音及转写文字已删除" : "录音已删除，转写文字已保留");
  } catch (error) {
    showMessage(error.message, 6000, "error");
  }
}

function updatePlayerSegmentAction(state, recording) {
  const player = state.player;
  if (!player || player.recording?.recordingId !== recording.recordingId) return;
  const task = transcriptionTask(state, recording);
  const taskPending = state.plugin.transcription.pendingFor?.(state.docId, recording.recordingId);
  const running = task.running;
  const configured = state.plugin.transcription.isConfigured();
  const hasText = state.sentences.some((item) => item.recordingId === recording.recordingId);
  const hasGaps = Boolean(recording.gaps?.length && configured);
  const needsRecognition = Boolean(recording.assetPath) && (
    running ||
    Boolean(taskPending) ||
    ["failed", "incomplete"].includes(task.status) ||
    hasGaps ||
    (!hasText && task.status !== "done")
  );

  const actionButton = player.actionButton;
  if (actionButton) {
    actionButton.hidden = !needsRecognition;
    actionButton.setAttribute("aria-busy", String(running));
    if (running) {
      actionButton.className = "meeting-btn meeting-btn--small meeting-player__action";
      actionButton.textContent = `${statusLabel("processing", task.phase)}…`;
      actionButton.disabled = true;
      actionButton.onclick = null;
    } else if (taskPending) {
      actionButton.className = "meeting-btn meeting-btn--small meeting-btn--attention meeting-player__action";
      actionButton.textContent = taskPending.saved ? "重试清理" : taskPending.failed ? "清理失败任务" : "继续原任务";
      actionButton.disabled = false;
      actionButton.onclick = () => void continueTranscription(state, recording);
    } else if (needsRecognition) {
      const failed = ["failed", "incomplete"].includes(task.status);
      actionButton.className = `meeting-btn meeting-btn--small ${failed ? "meeting-btn--attention" : "meeting-btn--primary"} meeting-player__action`;
      actionButton.textContent = failed ? "重试识别" : hasGaps ? "识别整段" : "识别整段";
      actionButton.disabled = false;
      actionButton.onclick = () => void startTranscription(state, recording);
    }
  }

  if (player.segmentTrigger) {
    const available = state.recordings.filter((item) => !item.deleted);
    const hasAnyAttention = available.some((item) => {
      const itemTask = transcriptionTask(state, item);
      return itemTask.running || ["failed", "incomplete"].includes(itemTask.status) || Boolean(item.gaps?.length && configured);
    });
    player.segmentTrigger.dataset.attention = String(hasAnyAttention);
    const range = recordingRange(recording);
    player.segmentTrigger.title = `${recordingTitle(recording.index)} · ${range}（点击切换录音段）`;
    const label = player.segmentTrigger.querySelector('[data-field="segment-label"]');
    if (label) rootSetText(label, `${recordingTitle(recording.index)} · ${formatDuration(Number(recording.seconds || 0) * 1000)}`);
  }

  if (player.searchButton) {
    player.searchButton.hidden = !state.sentences.length;
    player.searchButton.classList.toggle("is-active", state.transcriptSearchOpen);
  }
}

function openSegmentPicker(state, anchor) {
  const available = state.recordings.filter((item) => !item.deleted);
  if (available.length < 2) return;
  const configured = state.plugin.transcription.isConfigured();
  const menu = new Menu("meeting-segment-picker");
  for (const recording of available) {
    const task = transcriptionTask(state, recording);
    const hasText = state.sentences.some((item) => item.recordingId === recording.recordingId);
    const stateNote = task.running ? `${statusLabel("processing", task.phase)}…`
      : task.status === "failed" ? "识别失败"
        : recording.gaps?.length && configured ? "部分未转写"
          : hasText || task.status === "done" ? "已转写" : "未转写";
    const duration = formatDuration(Number(recording.seconds || 0) * 1000, {
      alwaysHours: Number(recording.seconds || 0) >= 3600,
    });
    menu.addItem({
      icon: recording.recordingId === state.selectedRecordingId ? "iconMeetingCheck" : "",
      label: `${escapeHtml(recordingTitle(recording.index))} · ${escapeHtml(recordingRange(recording))} · ${duration} · ${stateNote}`,
      click: () => {
        state.selectedRecordingId = recording.recordingId;
        renderRecordings(state);
      },
    });
  }
  const rect = anchor.getBoundingClientRect();
  menu.open({ x: Math.round(rect.left), y: Math.round(rect.bottom + 4) });
}

async function continueTranscription(state, recording) {
  state.transcriptionRequests.delete(recording.recordingId);
  try {
    await state.plugin.transcription.start(state.meeting, recording, { resume: true });
    renderTranscriptionFeedback(state, recording.recordingId);
  } catch (error) { showMessage(error.message, 6000, "error"); }
}

async function startTranscription(state, recording) {
  const recordingId = recording.recordingId;
  const task = transcriptionTask(state, recording);
  if (task.running) return;
  if (!state.plugin.transcription.isFileConfigured()) {
    openSettings(state.plugin);
    return;
  }
  state.transcriptionRequests.set(recordingId, { phase: "checking" });
  renderTranscriptionFeedback(state, recording.recordingId);
  try {
    await state.transcriptProtyle?.flushPendingTransactions();
    const { recordings, segments } = await meetingStore.readTranscriptData(state.meeting);
    const current = recordings.find((item) => item.recordingId === recordingId);
    if (!current || current.deleted || current.blockId !== recording.blockId || current.assetPath !== recording.assetPath) {
      throw new Error("录音已变化，请重新加载会议后重试");
    }
    recording = current;
    const hasText = segments.some((item) => !item.notice && item.recordingId === recordingId);
    const fingerprint = await meetingStore.transcriptFingerprint(state.meeting, recording.recordingId);
    if (hasText || recording.transcriptionStatus === "done") {
      state.transcriptionRequests.set(recordingId, { phase: "confirming" });
      renderTranscriptionFeedback(state, recording.recordingId);
      const edited = !recording.transcriptionFingerprint || fingerprint !== recording.transcriptionFingerprint;
      const accepted = await confirmDialog("重新转写", edited
        ? "这段转写已被修改。重新识别整段会替换现有转写，你的修改会丢失。"
        : "重新识别整段会替换这段录音的现有转写。", "重新转写", { danger: true });
      if (!accepted) return;
    }
    if (state.destroyed) return;
    state.transcriptionRequests.delete(recordingId);
    await state.plugin.transcription.start(state.meeting, recording, { expectedFingerprint: fingerprint });
  } catch (error) {
    state.transcriptionRequests.set(recordingId, { phase: "failed", error: error.message });
  } finally {
    if (!state.transcriptionRequests.get(recordingId)?.error) state.transcriptionRequests.delete(recordingId);
    renderTranscriptionFeedback(state, recording.recordingId);
  }
}

function playerView(state, recording, available = []) {
  const multi = available.length > 1;
  const wrapper = h("div", "meeting-player");
  wrapper.dataset.recordingId = recording.recordingId;
  if (state.audio.dataset.recordingId !== recording.recordingId || state.audio.dataset.assetPath !== recording.assetPath) {
    try {
      state.audio.pause();
    } catch {
      // ignore
    }
    state.audio.dataset.recordingId = recording.recordingId;
    state.audio.dataset.assetPath = recording.assetPath;
    if (recording.assetPath) {
      state.audio.src = `/${String(recording.assetPath).replace(/^\/+/, "")}`;
    } else {
      state.audio.removeAttribute("src");
      state.audio.load();
    }
    state.audio.playbackRate = state.playbackRate;
  }
  const split = !recording.source && !recording.peaksStale && recording.channels === 2;
  state.meter.center(split);
  const cacheable = !recording.peaksStale && /^[\w-]+$/.test(recording.recordingId);
  state.peaks = cacheable ? state.controller.readPeaks(recording) : null;

  const row = h("div", "meeting-player__row");
  let segmentTrigger = null;
  if (multi) {
    segmentTrigger = h("button", "meeting-player__segment");
    segmentTrigger.type = "button";
    segmentTrigger.setAttribute("aria-haspopup", "menu");
    segmentTrigger.innerHTML = `<span data-field="segment-label"></span>${icon("iconMeetingChevron")}`;
    segmentTrigger.onclick = () => openSegmentPicker(state, segmentTrigger);
    row.append(segmentTrigger);
  }
  const play = h("button", "meeting-player__play");
  play.type = "button";
  play.setAttribute("aria-label", "播放录音");
  play.title = "播放 / 暂停";
  play.onclick = () => {
    if (!state.audio.getAttribute("src")) return;
    if (state.audio.paused) void playAudio(state);
    else state.audio.pause();
  };
  row.append(play);

  const wave = h("div", "meeting-player__wave");
  if (!state.peaks?.points?.length) wave.title = "这段录音暂无波形，仍可正常回听";
  const canvas = document.createElement("canvas");
  canvas.className = "meeting-waveform";
  canvas.setAttribute("aria-hidden", "true");
  wave.append(canvas);
  const seek = document.createElement("input");
  seek.type = "range";
  seek.className = "meeting-player__seek";
  seek.min = "0";
  seek.max = String(Math.max(1, Number(recording.seconds || 0) * 1000));
  seek.step = "100";
  seek.value = "0";
  seek.setAttribute("aria-label", "回听位置");
  if (split) seek.setAttribute("aria-description", "上方为麦克风，下方为电脑声音");
  seek.oninput = () => {
    state.audio.currentTime = Number(seek.value) / 1000;
    updatePlayer(state, true);
  };
  wave.append(seek);
  const marks = h("div", "meeting-wave-marks");
  wave.append(marks);
  const hoverLine = h("span", "meeting-wave-hover");
  hoverLine.setAttribute("aria-hidden", "true");
  hoverLine.hidden = true;
  const hoverTip = h("span", "meeting-wave-tooltip");
  hoverTip.setAttribute("aria-hidden", "true");
  hoverTip.hidden = true;
  wave.append(hoverLine, hoverTip);
  const cursor = h("span", "meeting-wave-cursor");
  cursor.setAttribute("aria-hidden", "true");
  wave.append(cursor);
  wave.addEventListener("pointermove", (event) => {
    if (event.pointerType === "touch") return;
    const total = Number.isFinite(state.audio.duration) && state.audio.duration > 0
      ? state.audio.duration
      : Number(state.player?.recording?.seconds || 0);
    const rect = wave.getBoundingClientRect();
    if (!total || rect.width <= 0) return;
    const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const px = fraction * rect.width;
    hoverLine.style.left = `${fraction * 100}%`;
    hoverTip.style.left = `${Math.max(22, Math.min(rect.width - 22, px))}px`;
    hoverTip.textContent = formatDuration(fraction * total * 1000, { alwaysHours: total >= 3600 });
    hoverLine.hidden = hoverTip.hidden = false;
  });
  wave.addEventListener("pointerleave", () => {
    hoverLine.hidden = hoverTip.hidden = true;
  });
  row.append(wave);

  const meta = h("div", "meeting-player__meta");
  const times = h("span", "meeting-player__times", "00:00 / 00:00");
  const rate = document.createElement("select");
  rate.className = "meeting-player__rate";
  rate.setAttribute("aria-label", "播放速度");
  for (const value of PLAYBACK_RATES) {
    rate.add(new Option(`${value}x`, String(value), false, value === state.playbackRate));
  }
  rate.onchange = () => {
    state.playbackRate = Number(rate.value);
    state.audio.playbackRate = state.playbackRate;
  };
  const actionButton = h("button", "meeting-btn meeting-btn--small meeting-player__action");
  actionButton.type = "button";
  actionButton.hidden = true;
  const searchButton = h("button", "meeting-icon-btn meeting-player__icon");
  searchButton.type = "button";
  searchButton.innerHTML = icon("iconMeetingSearch");
  searchButton.setAttribute("aria-label", "搜索转写内容");
  searchButton.title = "搜索转写（Ctrl/Cmd+F）";
  searchButton.onclick = () => state.toggleTranscriptSearch?.();
  const moreButton = h("button", "meeting-icon-btn meeting-player__icon");
  moreButton.type = "button";
  moreButton.innerHTML = icon("iconMeetingMore");
  moreButton.setAttribute("aria-label", "当前录音操作");
  moreButton.setAttribute("aria-haspopup", "menu");
  moreButton.title = "当前录音操作";
  moreButton.onclick = (event) => {
    const rect = moreButton.getBoundingClientRect();
    openPlayerMenu(state, { clientX: Math.round(rect.right), clientY: Math.round(rect.bottom + 4) }, state.player?.recording || recording);
  };
  meta.append(times, rate, actionButton, searchButton, moreButton);
  row.append(meta);
  const frequency = h("canvas", "meeting-player__spectrum");
  frequency.setAttribute("aria-hidden", "true");
  const controls = h("div", "meeting-player__controls");
  controls.append(row, frequency);
  wrapper.append(controls);
  const spectrumView = spectrum(frequency, state.meter.read, 8);
  state.player = { bars: [], split, multi, spectrumView, frequency, play, canvas, times, marks, recording, seek, cursor, segmentTrigger, actionButton, searchButton, moreButton };
  function scanVisibleImport() {
    if (state.peaks || state.player.stopScan || recording.source !== "import" || !recording.assetPath || !canvas.clientWidth) return;
    state.player.stopScan = scanImport(state.audio.src, (peaks, complete) => {
      if (state.destroyed || state.player?.canvas !== canvas) return;
      state.peaks = peaks;
      wave.removeAttribute("title");
      if (complete && cacheable) state.controller.savePeaks(recording.recordingId, peaks);
      layoutWaveform(state);
      updatePlayer(state);
    });
  }
  wrapper.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    openPlayerMenu(state, event, state.player?.recording || recording);
  });

  requestAnimationFrame(() => {
    if (state.destroyed || state.player?.canvas !== canvas) return;
    layoutWaveform(state);
    updatePlayer(state);
  });
  state.waveObserver = new ResizeObserver(() => {
    if (state.destroyed || state.player?.canvas !== canvas) return;
    scanVisibleImport();
    layoutWaveform(state);
    updatePlayer(state);
  });
  state.waveObserver.observe(wave);
  return wrapper;
}

function openPlayerMenu(state, event, recording) {
  const menu = new Menu("meeting-player-menu");
  const task = transcriptionTask(state, recording);
  const taskPending = state.plugin.transcription.pendingFor?.(state.docId, recording.recordingId);
  const running = task.running;
  const hasText = state.sentences.some((item) => item.recordingId === recording.recordingId);
  menu.addItem({
    icon: state.audio.paused ? "iconMeetingPlay" : "iconMeetingPause",
    label: state.audio.paused ? "播放" : "暂停",
    disabled: !state.audio.getAttribute("src"),
    click: () => {
      if (state.audio.paused) void playAudio(state);
      else state.audio.pause();
    },
  });
  menu.addItem({
    icon: "iconMeetingStop",
    label: "停止",
    disabled: !state.audio.getAttribute("src"),
    click: () => {
      state.audio.pause();
      state.audio.currentTime = 0;
      updatePlayer(state);
    },
  });
  menu.addSeparator();
  if (taskPending) {
    menu.addItem({
      icon: "iconMeetingRefresh",
      label: taskPending.saved ? "重试清理云端录音" : taskPending.failed ? "清理失败任务" : "继续原任务",
      disabled: running,
      click: () => void continueTranscription(state, recording),
    });
    if (taskPending.canDiscard && !taskPending.saved && !taskPending.failed) {
      menu.addItem({
        label: "保留现有文字，放弃本次结果",
        disabled: running,
        click: () => void discardTranscriptionTask(state, recording),
      });
    }
  }
  menu.addItem({
    icon: "iconMeetingTranscript",
    label: hasText || task.status === "done" ? "重新识别整段" : "识别整段",
    disabled: running || !recording.assetPath || Boolean(taskPending && !taskPending.saved && !taskPending.failed),
    click: () => void startTranscription(state, recording),
  });
  if (state.sentences.length) {
    menu.addItem({
      icon: "iconMeetingCopy",
      label: "复制全部转写",
      click: () => void copyTranscriptText(state),
    });
  }
  menu.addSeparator();
  menu.addItem({
    icon: "iconMeetingFolder",
    label: "在文件夹中显示",
    disabled: !recording.assetPath,
    click: () => {
      void api
        .resolveAssetPath(recording.assetPath)
        .then((absolute) => {
          if (!absolute) throw new Error("无法解析资源路径");
          const { shell } = require("@electron/remote");
          shell.showItemInFolder(absolute);
        })
        .catch((error) => showMessage(error.message, 5000, "error"));
    },
  });
  if (recording.assetPath && !recording.deleted) {
    const busy = running || Boolean(taskPending) ||
      (state.snapshot?.recordingId === recording.recordingId && state.plugin.controller.isBusy());
    menu.addItem({
      icon: "iconMeetingClose",
      label: "删除录音…",
      disabled: busy,
      click: () => void deleteRecordingAction(state, recording),
    });
  }
  menu.open({ x: event.clientX, y: event.clientY });
}

function layoutWaveform(state) {
  const player = state.player;
  if (!player) return;
  const { canvas, recording } = player;
  const dpr = window.devicePixelRatio || 1;
  const width = Math.max(40, canvas.clientWidth || 220);
  const height = 24;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  canvas.style.height = `${height}px`;
  const points = state.peaks?.points;
  player.bars = points?.length ? waveformBars(points, Math.max(1, Math.floor(width / 4)), player.split) : [];

  const marks = player.marks;
  marks.replaceChildren();
  const events = Array.isArray(recording.events) ? recording.events : [];
  for (let index = 0; index < events.length; index++) {
    const event = events[index];
    if (!["pause", "gap"].includes(event.type)) continue;
    const at = Number(event.elapsedMs || 0);
    const total = Math.max(1, Number(recording.seconds || 0) * 1000);
    const left = Math.min(100, Math.max(0, (at / total) * 100));
    const next = events.slice(index + 1).find((item) => item.type === "resume" || item.type === "start");
    const mark = h("span", "meeting-wave-mark");
    mark.style.left = `${left}%`;
    const label =
      event.type === "pause"
        ? `${formatClock(event.at)} 暂停${next ? `，${formatClock(next.at)} 继续` : ""}`
        : `${formatClock(event.at)} 重新连接`;
    mark.title = label;
    mark.setAttribute("aria-label", label);
    marks.append(mark);
  }
}

function drawWaveform(state, progress) {
  const player = state.player;
  if (!player) return;
  const { canvas } = player;
  const context = canvas.getContext("2d");
  if (!context) return;
  const dpr = window.devicePixelRatio || 1;
  const width = canvas.width / dpr;
  const height = canvas.height / dpr;
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.clearRect(0, 0, width, height);
  const styles = getComputedStyle(canvas);
  const played = styles.getPropertyValue("--meeting-wave-played").trim() || "#5b5b57";
  const muted = styles.getPropertyValue("--meeting-wave-muted").trim() || "rgba(127,127,127,.3)";
  const peaks = player.bars;
  const bars = peaks.length;
  if (!bars) {
    context.fillStyle = muted;
    context.fillRect(0, height / 2, width, 2);
    context.fillStyle = played;
    context.fillRect(0, height / 2, width * progress, 2);
    return;
  }
  const spacing = width / bars;
  const barWidth = Math.min(2, spacing * 0.5);
  const systemColor = styles.getPropertyValue("--b3-theme-secondary").trim() || "#dc8751";
  for (let index = 0; index < bars; index++) {
    const fraction = (index + 0.5) / bars;
    const value = peaks[index];
    const x = index * spacing + (spacing - barWidth) / 2;
    if (player.split) {
      const half = height / 2;
      context.globalAlpha = fraction <= progress ? 1 : 0.42;
      context.fillStyle = played;
      context.fillRect(x, half, barWidth, -Math.max(1, value[0] * (half - 1)));
      context.fillStyle = systemColor;
      context.fillRect(x, half, barWidth, Math.max(1, value[1] * (half - 1)));
      context.globalAlpha = 1;
      continue;
    }
    const heightValue = Math.max(2, Math.min(1, value) * (height - 4));
    const y = (height - heightValue) / 2;
    context.fillStyle = fraction <= progress ? played : muted;
    context.beginPath();
    context.roundRect(x, y, barWidth, heightValue, 1);
    context.fill();
  }
}

function updatePlayer(state, seeking = false) {
  updateMiniPlayer(state);
  const player = state.player;
  if (!player) return;
  const total = Number.isFinite(state.audio.duration) && state.audio.duration > 0
    ? state.audio.duration
    : Number(player.recording.seconds || 0);
  const current = Number(state.audio.currentTime || 0);
  const progress = total > 0 ? Math.min(1, current / total) : 0;
  player.cursor.style.left = `${progress * 100}%`;
  const withHours = total >= 3600;
  player.times.textContent = `${formatDuration(current * 1000, { alwaysHours: withHours })} / ${formatDuration(
    total * 1000,
    { alwaysHours: withHours },
  )}`;
  const playing = !state.audio.paused;
  if (playing !== player.playing) {
    player.playing = playing;
    player.frequency.hidden = !playing;
    player.play.innerHTML = icon(playing ? "iconMeetingPause" : "iconMeetingPlay");
    player.play.setAttribute("aria-label", playing ? "暂停录音" : "播放录音");
  }
  player.seek.disabled = !state.audio.getAttribute("src") || total <= 0;
  player.seek.max = String(Math.max(1, total * 1000));
  player.seek.value = String(current * 1000);
  player.seek.setAttribute("aria-valuetext", `${formatDuration(current * 1000)} / ${formatDuration(total * 1000)}`);
  drawWaveform(state, progress);
  updatePlaybackTranscript(state, seeking);
}

function updateMiniPlayer(state) {
  const bar = state.root.querySelector('[data-field="mini-player"]');
  if (!bar) return;
  const visible = state.miniPlayerVisible && resolveMeetingView(state) !== "transcript" &&
    !isLiveTranscript(state) && Boolean(state.audio.getAttribute("src"));
  bar.hidden = !visible;
  if (!visible) return;
  const playing = !state.audio.paused;
  bar.dataset.playing = String(playing);
  const toggle = bar.querySelector('[data-action="mini-toggle"]');
  if (toggle && toggle.dataset.playing !== String(playing)) {
    toggle.dataset.playing = String(playing);
    toggle.innerHTML = icon(playing ? "iconMeetingPause" : "iconMeetingPlay");
    toggle.setAttribute("aria-label", playing ? "暂停回听" : "继续回听");
    toggle.title = playing ? "暂停回听" : "继续回听";
  }
  const available = state.recordings.filter((item) => !item.deleted);
  const currentRec = available.find((item) => item.recordingId === state.audio.dataset.recordingId);
  const label = bar.querySelector('[data-field="mini-label"]');
  if (label) {
    label.hidden = available.length <= 1 || !currentRec;
    if (currentRec) rootSetText(label, recordingTitle(currentRec.index));
  }
  const total = Number.isFinite(state.audio.duration) && state.audio.duration > 0
    ? state.audio.duration
    : Number(currentRec?.seconds || 0);
  const current = Number(state.audio.currentTime || 0);
  const withHours = total >= 3600;
  const times = bar.querySelector('[data-field="mini-times"]');
  if (times) {
    rootSetText(times, `${formatDuration(current * 1000, { alwaysHours: withHours })} / ${formatDuration(total * 1000, { alwaysHours: withHours })}`);
  }
}

async function playAudio(state) {
  try {
    await state.audio.play();
  } catch (error) {
    if (error.name === "AbortError") return;
    if (!state.destroyed) showMessage("无法播放这段录音，请确认资源已同步到本机", 5000, "error");
  }
}

function isLiveTranscript(state) {
  return state.snapshot.meeting?.id === state.docId &&
    ["preparing", "recording", "paused", "saving"].includes(state.snapshot.phase);
}

function renderViewStatus(state) {
  const button = state.root.querySelector('[data-view="transcript"]');
  if (!button) return;
  const current = state.recordings.find((recording) => recording.recordingId === state.snapshot.recordingId);
  const tasks = state.recordings.map((recording) => transcriptionTask(state, recording));
  const status = isLiveTranscript(state)
    ? !state.snapshot.realtimeEnabled || !state.snapshot.realtimeConfigured ? "off"
      : state.snapshot.phase === "saving" ? "processing"
      : state.snapshot.realtimeNotice ? "failed"
      : state.snapshot.phase === "paused" ? "paused"
      : !state.snapshot.realtimeConnected ? "connecting" : "recording"
    : tasks.some((task) => task.running || task.status === "processing") ? "processing"
      : tasks.some((task) => ["failed", "incomplete"].includes(task.status)) ||
        state.recordings.some((recording) => recording.transcriptionIssue !== "configuration-required" && recording.gaps?.length) ? "failed"
        : current ? transcriptionTask(state, current).status || "idle" : "idle";
  button.dataset.state = status;
  const active = resolveMeetingView(state) === "transcript";
  const canEdit = active && !isLiveTranscript(state) && (state.transcriptEditing || state.sentences.length > 0);
  const label = status === "failed" ? "转写需要查看" : status === "processing" ? "正在处理转写" : status === "connecting" ? "正在连接转写服务" : status === "recording" ? "实时转写" : status === "off" ? "本段录音未进行实时转写" : status === "paused" ? "实时转写已暂停" : "转写";
  button.title = canEdit ? (state.transcriptEditing ? "点击完成转写编辑（Esc）" : "点击原地编辑转写") : label;
  button.setAttribute("aria-label", label);
  const iconHost = button.querySelector('[data-field="transcript-tab-icon"]');
  if (iconHost) {
    const kind = status === "processing" ? "busy" : "wave";
    if (iconHost.dataset.kind !== kind) {
      iconHost.dataset.kind = kind;
      iconHost.innerHTML = kind === "busy" ? ICON_SPINNER : icon("iconMeetingWave");
    }
  }
}

function renderTranscriptTools(state) {
  const editing = state.transcriptEditing;
  const live = isLiveTranscript(state);
  const visible = state.sentences;
  const find = (name) => state.root.querySelector(`[data-action="${name}"]`);
  state.root.querySelector('[data-field="transcript-reader"]').hidden = editing;
  state.root.querySelector('[data-field="transcript-editor"]').hidden = !editing;
  state.root.querySelector('[data-section="player"]').hidden = editing || live;
  const noSearch = editing || !visible.length;
  if (noSearch) state.transcriptSearchOpen = false;
  const search = Boolean(state.transcriptQuery.trim());
  const findBar = state.root.querySelector('[data-field="transcript-find"]');
  if (findBar) findBar.hidden = noSearch || (!state.transcriptSearchOpen && !search);
  const searchField = state.root.querySelector('[data-field="transcript-search"]');
  if (searchField) searchField.disabled = noSearch;
  find("previous-match").hidden = noSearch || !search;
  find("next-match").hidden = noSearch || !search;
  state.root.querySelector('[data-field="search-count"]').hidden = noSearch || !search;
  const count = state.transcriptMatches.length;
  state.root.querySelector('[data-field="search-count"]').textContent = search ? `${count ? state.activeMatch + 1 : 0} / ${count}` : "";
  find("previous-match").disabled = find("next-match").disabled = editing || !count;
  const back = find("return-current");
  back.hidden = noSearch || search || (live ? state.followLive : state.followPlayback || !state.audio.getAttribute("src"));
  back.textContent = live ? "回到最新" : "回到当前播放";
  if (state.player?.recording) updatePlayerSegmentAction(state, state.player.recording);
  renderViewSwitcher(state);
}

function scrollTranscriptTo(state, top) {
  const reader = state.root.querySelector('[data-field="transcript-reader"]');
  reader.scrollTop = Math.max(0, top);
  state.transcriptScrollTop = reader.scrollTop;
}

function revealTranscriptNode(state, node) {
  const reader = state.root.querySelector('[data-field="transcript-reader"]');
  const rect = node.getBoundingClientRect();
  const bounds = reader.getBoundingClientRect();
  if (rect.top >= bounds.top && rect.bottom <= bounds.bottom) return;
  scrollTranscriptTo(state, reader.scrollTop + rect.top - bounds.top - Math.max(0, (reader.clientHeight - rect.height) / 2));
}

function updatePlaybackTranscript(state, seeking = false) {
  const playing = playbackSegments(state.transcript, state.audio.dataset.recordingId, state.audio.currentTime * 1000)
    .map((segment) => segment.blockId);
  const key = playing.join(":");
  if (key === state.playbackKey && !seeking) return;
  for (const id of state.playing) {
    const node = state.transcriptRows.get(id);
    if (node && !playing.includes(id)) delete node.dataset.playbackCurrent;
  }
  for (const id of playing) {
    const node = state.transcriptRows.get(id);
    if (node && !state.playing.includes(id)) node.dataset.playbackCurrent = "true";
  }
  if ((seeking || !state.audio.paused) && state.followPlayback && !state.transcriptQuery.trim() &&
      resolveMeetingView(state) === "transcript" && !state.transcriptEditing) {
    const active = playing[0] || (seeking && state.transcript.findLast((item) => !item.notice &&
      item.recordingId === state.audio.dataset.recordingId && item.startMs <= state.audio.currentTime * 1000)?.blockId);
    const node = state.transcriptRows.get(active);
    if (node) revealTranscriptNode(state, node);
  }
  state.playing = playing;
  state.playbackKey = key;
}

function navigateTranscriptMatch(state, direction) {
  const matches = state.transcriptMatches;
  if (!matches.length) return;
  const previous = state.matchNodes[state.activeMatch];
  if (previous) previous.dataset.searchCurrent = "false";
  state.activeMatch = (Math.max(0, state.activeMatch) + direction + matches.length) % matches.length;
  const node = state.matchNodes[state.activeMatch];
  node.dataset.searchCurrent = "true";
  revealTranscriptNode(state, node);
  renderTranscriptTools(state);
}

async function toggleTranscriptEditor(state) {
  if (state.transcriptToggling) return;
  state.transcriptToggling = true;
  try {
    if (state.transcriptEditing) {
      await state.transcriptProtyle?.flushPendingTransactions?.();
      await refreshTranscriptData(state);
      state.transcriptEditing = false;
      state.materialDirty = true;
    } else {
      const blockId = await meetingStore.ensureTranscriptDoc(state.meeting);
      if (state.destroyed) return;
      state.audio.pause();
      state.miniPlayerVisible = false;
      state.transcriptEditing = true;
      if (!state.transcriptProtyle) {
        state.transcriptProtyle = new Protyle(state.plugin.app, state.root.querySelector('[data-field="transcript-editor"]'), {
          blockId, mode: "wysiwyg", action: ["cb-get-all"],
          render: { background: false, title: false, gutter: true, breadcrumb: false, scroll: true },
        });
        registerMeetingEditors(state);
      }
    }
    renderTranscriptView(state);
  } catch (error) {
    showMessage(`切换转写编辑失败：${error.message}`, 5000, "error");
  } finally {
    state.transcriptToggling = false;
    renderTranscriptTools(state);
  }
}

function renderTaskFeedback(state, area) {
  area.replaceChildren();
  const live = isLiveTranscript(state);
  const activeTasks = [];
  for (const recording of state.recordings) {
    if (live && recording.recordingId === state.snapshot.recordingId) continue;
    const task = transcriptionTask(state, recording);
    const active = task.running || task.status === "processing";
    const failed = Boolean(task.error);
    if (active) activeTasks.push({ recording, task });
    if (!failed || active) continue;
    const feedback = h("div", "meeting-transcription-feedback");
    feedback.dataset.recordingId = recording.recordingId;
    feedback.dataset.state = task.status;
    feedback.dataset.phase = task.phase;
    feedback.setAttribute("role", "alert");
    feedback.append(h("span", "", `${recordingTitle(recording.index)} · ${transcriptionTaskText(task)}`));
    const pending = state.plugin.transcription.pendingFor?.(state.docId, recording.recordingId);
    area.append(feedback);
    const retry = h("button", "meeting-link", pending ? pending.saved ? "重试清理" : "继续原任务" : "重新识别整段");
    retry.onclick = () => pending ? void continueTranscription(state, recording) : void startTranscription(state, recording);
    feedback.append(retry);
  }
  const processing = activeTasks.length > 0;
  if (processing) {
    const status = h("span", "meeting-view-status");
    status.dataset.state = "processing";
    status.setAttribute("role", "status");
    status.setAttribute("aria-busy", "true");
    const text = activeTasks.length === 1
      ? `${recordingTitle(activeTasks[0].recording.index)} · ${transcriptionTaskText(activeTasks[0].task)}`
      : `正在转写 ${activeTasks.length} 段录音`;
    status.append(h("span", "meeting-view-status__text", text));
    status.title = activeTasks.map(({ recording, task }) => `${recordingTitle(recording.index)} · ${transcriptionTaskText(task)}`).join("\n");
    const parts = activeTasks.reduce((sum, { task }) => sum + (task.progress?.partCount > 1 ? task.progress.partCount : 0), 0);
    if (parts) {
      const progress = document.createElement("progress");
      progress.max = parts;
      progress.value = activeTasks.reduce((sum, { task }) => sum + (task.progress?.partCount > 1 ? task.progress.completedParts : 0), 0);
      progress.setAttribute("aria-label", "已识别的录音部分");
      status.append(progress);
    }
    area.prepend(status);
  }

  return processing;
}

// Search changes affect only the matched sentence spans. Keep time buttons,
// speaker controls, paragraph layout and playback highlighting intact.
function updateTranscriptSearch(state) {
  const previous = state.transcriptMatches[state.activeMatch];
  for (const id of new Set(state.transcriptMatches.map((match) => match.blockId))) {
    const text = state.transcriptRows.get(id);
    if (text) text.textContent = text.textContent;
  }
  state.transcriptMatches = findTranscriptMatches(state.sentences, state.transcriptQuery);
  const retained = previous ? state.transcriptMatches.findIndex((match) =>
    match.blockId === previous.blockId && match.start === previous.start) : -1;
  state.activeMatch = state.transcriptMatches.length ? Math.max(0, retained) : -1;
  state.matchNodes = [];
  let index = 0;
  while (index < state.transcriptMatches.length) {
    const { blockId } = state.transcriptMatches[index];
    const node = state.transcriptRows.get(blockId);
    const text = node.textContent;
    node.replaceChildren();
    let offset = 0;
    do {
      const match = state.transcriptMatches[index];
      const mark = h("mark", "", text.slice(match.start, match.end));
      state.matchNodes.push(mark);
      mark.dataset.searchCurrent = String(index === state.activeMatch);
      node.append(text.slice(offset, match.start), mark);
      offset = match.end;
      index++;
    } while (state.transcriptMatches[index]?.blockId === blockId);
    node.append(text.slice(offset));
  }
  renderTranscriptTools(state);
}

function renderTranscript(state, section = state.root.querySelector('[data-section="transcript"]')) {
  if (!section) return;
  const reader = state.root.querySelector('[data-field="transcript-reader"]');
  const scrollTop = reader.scrollTop;
  const visible = state.sentences;
  state.appendLiveRows = null;
  state.transcriptRows.clear();
  state.playing = [];
  state.matchNodes = [];
  section.replaceChildren();
  const feedbackArea = h("div", "meeting-task-feedback");
  section.append(feedbackArea);

  const live = isLiveTranscript(state);
  const configured = state.plugin.transcription.isConfigured();
  if (!configured) {
    const notice = h("div", "meeting-inline-notice", "配置转写服务后可识别录音。");
    notice.dataset.state = "configuration-required";
    const settings = h("button", "meeting-link", "去配置");
    settings.onclick = () => openSettings(state.plugin);
    notice.append(settings);
    section.append(notice);
  } else if (live && state.snapshot.phase !== "saving") {
    // Connection details belong to this view, not the meeting-wide audio alerts.
    const message = !state.snapshot.realtimeEnabled ? "本段录音未开启实时转写，结束保存后可以手动转写。"
      : !state.snapshot.realtimeConfigured ? "本段录音开始时尚未配置转写服务，未进行实时转写；新配置用于下一段录音。"
      : state.snapshot.realtimeNotice ? state.snapshot.phase === "paused" ? "实时转写尚未完成，录音已暂停。" : "实时转写暂时中断，不影响录音。"
      : state.snapshot.phase !== "paused" && !state.snapshot.realtimeConnected ? "正在连接转写服务…" : "";
    if (message) {
      const notice = h("div", "meeting-inline-notice", message);
      notice.dataset.state = !state.snapshot.realtimeEnabled ? "off" : !state.snapshot.realtimeConfigured ? "configuration-required" : state.snapshot.realtimeNotice ? "interrupted" : "connecting";
      notice.setAttribute("role", "status");
      if (state.snapshot.realtimeNotice) {
        const detail = h("details");
        detail.append(h("summary", "", "查看原因"), h("p", "", state.snapshot.realtimeNotice));
        notice.append(detail);
      }
      section.append(notice);
    }
  } else if (["saved", "idle"].includes(state.snapshot.phase) && state.snapshot.meeting?.id === state.docId && state.snapshot.realtimeNotice) {
    const notice = h("div", "meeting-inline-notice", state.snapshot.realtimeNotice);
    notice.dataset.state = "incomplete";
    notice.setAttribute("role", "status");
    section.append(notice);
  }
  const listening = live && configured && state.snapshot.phase === "recording" &&
    state.snapshot.realtimeEnabled && state.snapshot.realtimeConfigured && state.snapshot.realtimeConnected && !state.snapshot.realtimeNotice;
  const listeningLine = () => h("p", "meeting-transcript-listening meeting-pulse", "正在聆听…");

  const processing = renderTaskFeedback(state, feedbackArea);
  if (!visible.length) {
    if (listening) section.append(listeningLine());
    if (!live) section.append(
      emptyState(
        "iconMeetingTranscript",
        "尚无转写",
        processing ? "完成后，转写文字会显示在这里。"
          : !state.recordings.length ? "开始录音后，转写文字会显示在这里。"
          : configured ? "点击播放条上的「识别整段」。" : "录音保存后，可在这里回听和转写。",
      ),
    );
    state.transcriptMatches = [];
    state.activeMatch = -1;
    renderTranscriptTools(state);
    return;
  }

  const colors = new Map();
  const groups = new Map();
  for (const segment of state.transcript) {
    if (!groups.has(segment.recordingId)) groups.set(segment.recordingId, []);
    groups.get(segment.recordingId).push(segment);
  }
  for (const recording of transcriptRecordings(state.recordings, visible)) {
    const segments = groups.get(recording.recordingId);
    if (!segments?.some((item) => !item.notice)) continue;
    const group = h("div", "meeting-transcript-group");
    const title = h("div", "meeting-transcript-group__title", recording.orphaned ? "录音已移除" : recordingTitle(recording.index));
    if (!recording.orphaned) title.append(h("span", "meeting-transcript-group__meta", recordingRange(recording)));
    group.append(title);
    let previous, paragraph, paragraphLength;
    const breaks = [
      ...(recording.events || []).filter((item) => ["pause", "gap"].includes(item.type)).map((item) => item.elapsedMs),
      ...(recording.gaps || []).map((item) => item.startMs),
    ];
    const appendSentence = (segment) => {
      if (segment.notice) {
        breaks.push(segment.startMs);
        return;
      }
      const label = segment.speakerLabel || `说话人 ${Number(segment.speaker || 0) + 1}`;
      const continued = previous && previous.speakerLabel === label &&
        segment.startMs - previous.endMs <= 3000 && paragraphLength + segment.text.length <= 240 &&
        !breaks.some((at) => previous.startMs < at && at <= segment.startMs);
      previous = { speakerLabel: label, startMs: segment.startMs, endMs: segment.endMs };
      const text = h("span", "meeting-transcript-text");
      text.dataset.blockId = segment.blockId;
      state.transcriptRows.set(segment.blockId, text);
      if (!continued) {
        paragraphLength = 0;
        const row = h("div", "meeting-transcript-row");
        const seek = h(
          "button",
          "meeting-transcript-time",
          formatDuration(segment.startMs),
        );
        seek.type = "button";
        const actual = actualTimeFor(recording, segment.startMs);
        seek.disabled = live || !recording.assetPath;
        seek.title = live ? "结束保存后可回听" : `${actual ? `${actual} · ` : ""}点击回听`;
        seek.onclick = () => {
          void applySeekToMeeting(state, { recordingId: recording.recordingId, startMs: segment.startMs });
        };
        const body = h("div", "meeting-transcript-body");
        const speaker = h("button", "meeting-transcript-speaker", label);
        speaker.type = "button";
        speaker.disabled = live || Boolean(segment.notice);
        if (!colors.has(label)) colors.set(label, colors.size);
        speaker.style.setProperty("--speaker-hue", String((colors.get(label) * 137.508 + 250) % 360));
        speaker.title = "修改说话人";
        speaker.onclick = () => renameTranscriptSpeaker(state, segment);
        paragraph = h("div", "meeting-transcript-paragraph");
        body.append(speaker, paragraph);
        row.append(seek, body);
        group.append(row);
      } else if (/[a-z0-9]$/i.test(paragraph.textContent) && /^[a-z0-9]/i.test(segment.text)) {
        paragraph.append(" ");
      }
      paragraphLength += segment.text.length;
      text.textContent = segment.text;
      paragraph.append(text);
    };
    segments.forEach(appendSentence);
    if (live && state.snapshot.recordingId === recording.recordingId) {
      state.appendLiveRows = (added) => added.forEach(appendSentence);
    }
    section.append(group);
  }
  if (listening) section.append(listeningLine());
  state.playbackKey = null;
  updateTranscriptSearch(state);
  if (!state.transcriptEditing) {
    if (live && state.followLive && !state.transcriptQuery.trim()) scrollTranscriptTo(state, reader.scrollHeight);
    else scrollTranscriptTo(state, scrollTop);
    updatePlaybackTranscript(state);
  }
}

function formatTranscriptForCopy(segments) {
  return segments
    .filter((segment) => !segment.notice && String(segment.text || "").trim())
    .map((segment) => {
      const speaker = segment.speakerLabel || `说话人 ${Number(segment.speaker || 0) + 1}`;
      return `[${formatDuration(segment.startMs)}] ${speaker}：${segment.text}`;
    })
    .join("\n");
}

async function copyText(text, successMessage) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    showMessage(successMessage, 3000);
  } catch {
    showMessage("复制失败，请使用快捷键复制选中内容", 5000, "error");
  }
}

async function copyTranscriptText(state) {
  const text = formatTranscriptForCopy(state.transcript);
  if (!text) {
    showMessage("当前没有可复制的转写内容", 3000);
    return;
  }
  await copyText(text, "转写内容已复制");
}

function openTranscriptMenu(state, event, reader) {
  const selection = window.getSelection?.();
  const selectedText = selection && selection.rangeCount && reader.contains(selection.anchorNode) && reader.contains(selection.focusNode)
    ? selection.toString().trim()
    : "";
  const menu = new Menu("meeting-transcript-menu");
  const start = selectedText ? selection.getRangeAt(0).startContainer : event.target;
  const id = (start.nodeType === 1 ? start : start.parentElement)?.closest("[data-block-id]")?.dataset.blockId;
  const segment = id && state.transcript.find((item) => item.blockId === id);
  if (segment && !isLiveTranscript(state)) {
    if (state.recordings.some((item) => item.recordingId === segment.recordingId && item.assetPath)) {
      menu.addItem({ icon: "iconMeetingPlay", label: "从本句播放", click: () => void applySeekToMeeting(state, segment) });
    }
    menu.addItem({ label: "修改本句说话人", click: () => renameTranscriptSpeaker(state, segment) });
  }
  if (selectedText) {
    if (parseHotwords(selectedText).length) menu.addItem({
      label: "加入本场热词",
      click: () => state.addSelectedHotwords(selectedText),
    });
    menu.addItem({
      icon: "iconMeetingCopy",
      label: "复制选中内容",
      click: () => void copyText(selectedText, "已复制选中内容"),
    });
  }
  menu.addItem({
    icon: "iconMeetingCopy",
    label: "复制全部转写",
    click: () => void copyTranscriptText(state),
  });
  menu.open({ x: event.clientX, y: event.clientY });
}

function renameTranscriptSpeaker(state, segment) {
  const label = segment.speakerLabel || `说话人 ${Number(segment.speaker || 0) + 1}`;
  const same = state.transcript.filter((item) => !item.notice && item.speakerLabel === label);
  const recording = same.filter((item) => item.recordingId === segment.recordingId);
  const dialog = new Dialog({
    title: "重命名说话人", width: "440px",
    content: `<div class="b3-dialog__content meeting-rename-speaker">
      <label>修改范围 <select class="b3-select" aria-label="修改范围">
        <option value="one">仅当前句 · ${formatDuration(segment.startMs)}</option>
        <option value="recording">本段录音同名标签（${recording.length} 处）</option>
        <option value="meeting">本场会议同名标签（${same.length} 处）</option>
      </select></label>
      <label>新的名称 <input class="b3-text-field" aria-label="新的说话人名称" value="${escapeHtml(label)}"></label>
      <p data-field="error" role="alert"></p>
      <div class="meeting-confirm__actions"><button type="button" class="b3-button b3-button--cancel">取消</button><button type="button" class="b3-button" data-action="save">保存名称</button></div>
    </div>`,
  });
  const input = dialog.element.querySelector("input");
  const save = dialog.element.querySelector('[data-action="save"]');
  dialog.element.querySelector(".b3-button--cancel").onclick = () => dialog.destroy();
  const submit = async () => {
    if (save.disabled) return;
    save.disabled = true;
    try {
      const scope = dialog.element.querySelector("select").value;
      const targets = scope === "meeting" ? same : scope === "recording" ? recording : [segment];
      await meetingStore.renameTranscriptSpeaker(state.meeting, label, input.value, new Set(targets.map((item) => item.blockId)));
      state.materialDirty = true;
      await refreshTranscriptData(state);
      dialog.destroy();
    } catch (error) {
      dialog.element.querySelector('[data-field="error"]').textContent = error.message;
      await refreshTranscriptData(state).catch(() => {});
      save.disabled = false;
    }
  };
  save.onclick = () => void submit();
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") { event.preventDefault(); void submit(); }
  });
  input.focus();
  input.select();
}

function renderSummaryPopover(state) {
  const host = state.root.querySelector('[data-field="summary-popover"]');
  if (!host) return;
  const open = Boolean(state.summaryPopoverOpen && resolveMeetingView(state) === "summary");
  host.hidden = !open;
  if (!open) {
    host.replaceChildren();
    return;
  }
  host.replaceChildren();
  const busy = Boolean(state.summaryGenerating || state.summarySaving || state.summaryTemplateSaving);
  const templates = state.plugin.summaryTemplates.list();
  const selectedTemplate = state.plugin.summaryTemplates.get(state.summaryTemplateId);

  const tplSection = h("div", "meeting-summary-popover__section");
  tplSection.append(h("div", "meeting-summary-popover__title", "纪要模板"));
  if (!selectedTemplate) {
    tplSection.append(h("p", "meeting-summary-popover__warn", "当前模板已不可用，请重新选择"));
  }
  for (const item of templates) {
    const btn = h("button", "meeting-summary-popover__item");
    btn.type = "button";
    const active = item.id === state.summaryTemplateId;
    btn.classList.toggle("is-selected", active);
    btn.disabled = busy;
    btn.append(h("span", "", item.name));
    if (active) btn.insertAdjacentHTML("beforeend", icon("iconMeetingCheck"));
    btn.onclick = () => void selectSummaryTemplate(state, item.id).catch(() => {});
    tplSection.append(btn);
  }
  const manage = h("button", "meeting-summary-popover__item meeting-summary-popover__manage", "管理模板…");
  manage.type = "button";
  manage.disabled = busy;
  manage.onclick = () => {
    state.summaryPopoverOpen = false;
    renderSummaryPopover(state);
    renderViewSwitcher(state);
    openTemplateManager({
      store: state.plugin.summaryTemplates,
      selectedId: state.summaryTemplateId,
      onUse: (id) => {
        if (state.destroyed) return;
        if (state.summaryGenerating || state.summarySaving) throw new Error("纪要正在生成或保存，请完成后再选择模板。");
        return selectSummaryTemplate(state, id);
      },
      confirm: confirmDialog,
    });
  };
  tplSection.append(manage);
  host.append(tplSection);

  if (state.material) {
    const scopeSection = h("div", "meeting-summary-popover__section");
    scopeSection.append(h("div", "meeting-summary-popover__title", "材料范围"));
    appendSummaryScope(state, scopeSection);
    host.append(scopeSection);
  }

  const footer = h("div", "meeting-summary-popover__footer");
  const latest = state.summaries[0];
  const changes = latest && state.material ? prompts.summaryChanges(latest.basis, currentSummaryBasis(state)) : [];
  const run = h("button", `meeting-btn meeting-btn--block ${changes.length ? "meeting-btn--attention" : "meeting-btn--primary"}`, latest ? "重新生成纪要" : "生成纪要");
  run.type = "button";
  run.disabled = busy || !selectedTemplate;
  run.onclick = () => {
    state.summaryPopoverOpen = false;
    renderSummaryPopover(state);
    renderViewSwitcher(state);
    void generateSummary(state);
  };
  footer.append(run);
  host.append(footer);
}

function renderSummary(state) {
  if (state.destroyed) return;
  const section = state.root.querySelector('[data-view-content="summary"]');
  if (!section) return;
  const latest = state.summaries[0];
  const changes = latest && state.material ? prompts.summaryChanges(latest.basis, currentSummaryBasis(state)) : [];
  const selectedTemplate = state.plugin.summaryTemplates.get(state.summaryTemplateId);
  const templateUnavailable = !selectedTemplate;
  section.dataset.state = state.summaryError ? "error" : state.summaryGenerating || state.summarySaving ? "generating" : templateUnavailable ? "template-unavailable" : !latest ? "empty" : changes.length ? "outdated" : "current";
  const retainedEditor = state.summaryEditorElement;
  const summaryTab = state.root.querySelector('[data-view="summary"]');
  if (summaryTab) {
    summaryTab.dataset.state = state.summaryError ? "failed" : state.summaryGenerating || state.summarySaving ? "processing" : changes.length ? "outdated" : "idle";
    summaryTab.setAttribute("aria-label", state.summaryError ? "纪要需要查看" : state.summarySaving ? "正在保存纪要" : state.summaryGenerating ? "正在生成纪要" : "纪要");
  }
  renderViewSwitcher(state);
  renderSummaryPopover(state);
  renderDocMeta(state);
  // Keep the native editor alive through material refreshes; replacing it
  // while typing would lose focus and pending edits.
  for (const child of Array.from(section.children)) {
    if (child !== retainedEditor) child.remove();
  }
  if (retainedEditor) retainedEditor.hidden = Boolean(state.summaryGenerating || state.summarySaving || state.summaryError || !latest);

  if (state.summaryGenerating || state.summarySaving) {
    renderSummaryStreaming(state, section);
    return;
  }

  if (state.summaryError) {
    const error = h("div", "meeting-summary-state");
    error.innerHTML = `${icon("iconMeetingWarning", "meeting-summary-state__icon")}
      <p class="meeting-summary-state__title">${state.summaryDraft ? "纪要尚未保存完成" : "纪要生成失败"}</p>
      <p class="meeting-summary-state__text">${escapeHtml(state.summaryError)}</p>`;
    error.setAttribute("role", "alert");
    const stateActions = h("div", "meeting-summary-state__actions");
    const retry = h("button", "meeting-btn meeting-btn--primary", state.summaryDraft ? "重试保存" : "重新生成");
    retry.onclick = () => void (state.summaryDraft ? retrySummarySave(state) : generateSummary(state));
    stateActions.append(retry);
    if (state.summaryDraft) {
      const copy = h("button", "meeting-btn meeting-btn--outline", "复制生成结果");
      copy.onclick = () => void copySummaryDraft(state);
      const check = h("button", "meeting-link", "查看纪要文档");
      check.onclick = () => openChildDoc(state, "summary");
      stateActions.append(copy, check);
      error.append(stateActions, h("p", "meeting-summary-state__text", "本页保留了本次生成结果。重试保存不会再次调用 AI，也不会覆盖之后的人工修改。"));
    } else {
      const settings = h("button", "meeting-btn meeting-btn--outline", "打开思源 AI 设置");
      settings.onclick = () => openSetting(state.plugin.app);
      stateActions.append(settings);
      if (latest) {
        const back = h("button", "meeting-link", "返回原纪要");
        back.onclick = () => { state.summaryError = ""; renderSummary(state); };
        stateActions.append(back);
      }
      error.append(stateActions);
      appendSummaryScope(state, error);
    }
    section.append(error);
    if (state.summaryDraft) {
      const draft = h("div", "meeting-summary-content");
      draft.innerHTML = safeMarkdown(state.summaryDraft.markdown);
      section.append(draft);
    }
    return;
  }

  const hasContent = Boolean(latest);
  if (!hasContent && !ai.isConfigured()) {
    section.append(configError(state));
    return;
  }
  const budget = prompts.contextCharacterBudget(ai.getEditingModel()?.model);
  const material = state.material;
  const overBudget = Boolean(budget && material && material.characters > budget);

  if (!hasContent) {
    if (templateUnavailable) {
      section.append(h("p", "meeting-inline-notice", state.plugin.summaryTemplates.error || "此模板已不可用，请重新选择模板后再生成。"));
    }
    if (overBudget) {
      section.append(capacityError(state, material.characters, budget));
      return;
    }
    const empty = h("div", "meeting-summary-state");
    empty.innerHTML = `${icon("iconMeetingSparkle", "meeting-summary-state__icon")}
      <p class="meeting-summary-state__title">生成会议纪要</p>
      <p class="meeting-summary-state__text">${summaryMaterialText(state)}</p>`;
    const generate = h("button", "meeting-btn meeting-btn--primary", "生成纪要");
    generate.disabled = Boolean(state.summaryTemplateSaving || templateUnavailable);
    generate.onclick = () => void generateSummary(state, {});
    empty.append(generate);
    if (state.summaryNotice) empty.append(h("p", "meeting-summary-state__notice", state.summaryNotice));
    appendSummaryScope(state, empty);
    section.append(empty);
    return;
  }

  const insertAnchor = retainedEditor?.parentNode === section ? retainedEditor : null;
  const quiet = h("div", "meeting-summary-quiet");
  if (changes.length) {
    const outdated = h("span", "meeting-summary-quiet__text", `${changes.join("、")}已更新，重新生成后生效`);
    outdated.dataset.state = "outdated";
    const regen = h("button", "meeting-link", "重新生成");
    regen.type = "button";
    regen.disabled = Boolean(state.summaryTemplateSaving || templateUnavailable);
    regen.onclick = () => void regenerateSummary(state);
    quiet.append(outdated, regen);
  }
  const basis = latest.basis;
  if (basis?.originalTitle === state.meeting?.title && basis?.suggestedTitle && isTimeTitle(basis.originalTitle)) {
    const apply = h("button", "meeting-link", `采用标题「${basis.suggestedTitle}」`);
    apply.type = "button";
    apply.onclick = async () => {
      apply.disabled = true;
      try {
        const input = state.root.querySelector(".meeting-title");
        const info = await meetingStore.getMeeting(state.docId);
        if (state.destroyed || !apply.isConnected) return;
        if (info.title !== basis.originalTitle || input.value !== basis.originalTitle ||
            state.meeting.title !== basis.originalTitle || input === document.activeElement) {
          throw new Error("会议标题已修改，请刷新会议");
        }
        input.value = basis.suggestedTitle;
        await renameFromInput(state, input);
        await safeRefreshMaterial(state);
      } catch (error) {
        showMessage(error.message, 5000, "error");
      } finally {
        apply.disabled = false;
      }
    };
    quiet.append(apply);
  }
  if (quiet.childNodes.length) section.insertBefore(quiet, insertAnchor);
  if (templateUnavailable) {
    section.insertBefore(h("p", "meeting-inline-notice", state.plugin.summaryTemplates.error || "此模板已不可用，请重新选择模板后再生成。"), insertAnchor);
  }
  if (state.summaryNotice) {
    section.insertBefore(h("p", "meeting-summary-state__notice", state.summaryNotice), insertAnchor);
  }
  if (state.summaryEditorId !== latest.id) {
    state.summaryProtyle?.destroy();
    state.summaryEditorElement?.remove();
    state.summaryProtyle = null;
    state.summaryEditorElement = h("div", "meeting-summary-editor");
    state.summaryEditorId = latest.id;
  }
  state.summaryEditorElement.hidden = false;
  if (state.summaryEditorElement.parentNode !== section) section.append(state.summaryEditorElement);
  if (!state.summaryProtyle) {
    state.summaryProtyle = new Protyle(state.plugin.app, state.summaryEditorElement, {
      blockId: latest.id,
      mode: "wysiwyg",
      action: ["cb-get-all"],
      render: { background: false, title: false, gutter: true, breadcrumb: false, scroll: true },
    });
    registerMeetingEditors(state);
  } else {
    state.summaryProtyle.resize?.();
  }
}

async function selectSummaryTemplate(state, templateId) {
  if (state.summaryTemplateSaving) throw new Error("正在保存模板选择，请稍后重试。");
  const previous = state.summaryTemplateId;
  if (!state.plugin.summaryTemplates.get(templateId)) throw new Error("模板已不可用，请重新选择。");
  state.summaryTemplateId = templateId;
  state.summaryNotice = "";
  state.summaryTemplateSaving = true;
  renderSummary(state);
  try {
    await api.setBlockAttrs(state.docId, { [meetingStore.ATTR.summaryTemplate]: state.summaryTemplateId });
    state.meeting.summaryTemplate = state.summaryTemplateId;
  } catch (error) {
    state.summaryTemplateId = previous;
    state.summaryNotice = "模板选择未能保存，请重试。";
    throw new Error(state.summaryNotice);
  } finally {
    state.summaryTemplateSaving = false;
    renderSummary(state);
  }
}

function isTimeTitle(title) {
  return /^会议 \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(title);
}

function currentSummaryBasis(state) {
  const template = state.plugin.summaryTemplates.get(state.summaryTemplateId);
  if (!template) return null;
  return prompts.buildSummaryBasis(state.material, template, {
    onlyNotes: state.summaryOnlyNotes, recordingIds: state.summarySelectedIds,
    hotwords: state.summaries[0]?.basis?.hotwords
      ? effectiveHotwords(state.controller.getPrefs().hotwords, state.meeting) : [],
  });
}

function summaryMaterialText(state) {
  const material = state.material;
  if (!material) return "正在读取笔记与转写…";
  if (state.summaryOnlyNotes) return `仅根据笔记生成，共约 ${material.characters} 字`;
  if (!material.transcriptSegments) return `暂无转写，仅根据笔记生成，共约 ${material.characters} 字`;
  return `将使用本场笔记与 ${material.transcriptSegments} 条转写，共约 ${material.characters} 字`;
}

function appendSummaryScope(state, container) {
  const material = state.material;
  if (!material) return;
  const scope = h("div", "meeting-summary-scope");
  const notesOnly = h("label", "meeting-summary-scope__item");
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.checked = state.summaryOnlyNotes;
  checkbox.onchange = () => {
    state.summaryOnlyNotes = checkbox.checked;
    if (checkbox.checked) state.summarySelectedIds = null;
    state.materialDirty = true;
    void safeRefreshMaterial(state);
  };
  notesOnly.append(checkbox, document.createTextNode("只用笔记"));
  scope.append(notesOnly);
  const words = effectiveHotwords(state.controller.getPrefs().hotwords, state.meeting);
  if (words.length) {
    const label = h("label", "meeting-summary-scope__item");
    const include = document.createElement("input");
    include.type = "checkbox";
    const fingerprint = sha256(JSON.stringify(words));
    include.checked = state.summaryHotwordConsent === fingerprint;
    include.onchange = () => { state.summaryHotwordConsent = include.checked ? fingerprint : ""; };
    label.append(include, document.createTextNode(`发送 ${words.length} 个热词给纪要 AI`));
    scope.append(label);
  }
  if (state.recordings.length > 1) {
    const pick = h("button", "meeting-link", "选择录音段");
    pick.onclick = () => openRecordingSelection(state);
    scope.append(pick);
  }
  if (state.summarySelectedIds) {
    scope.append(h("span", "meeting-summary-scope__note", `已选择 ${state.summarySelectedIds.length} 段录音`));
  }
  container.append(scope);
  const incomplete = incompleteSummaryRecordings(state);
  if (incomplete.length) {
    const warning = h("details", "meeting-summary-missing");
    warning.append(h("summary", "", `${incomplete.length} 份录音转写未完整，仅使用已有内容。`));
    const list = h("ul", "");
    incomplete.forEach((item) => list.append(h("li", "", item)));
    warning.append(list);
    container.append(warning);
  }
}

function incompleteSummaryRecordings(state) {
  if (state.summaryOnlyNotes) return [];
  const selected = state.summarySelectedIds ? new Set(state.summarySelectedIds) : null;
  const recordedText = new Set(state.sentences.map((segment) => segment.recordingId));
  const items = state.recordings
    .filter((recording) => !selected || selected.has(recording.recordingId))
    .filter((recording) => recording.transcriptionStatus !== "done" || recording.gaps?.length)
    .map((recording) => {
      const gaps = (recording.gaps || []).map((gap) =>
        `${formatDuration(gap.startMs)}–${formatDuration(gap.endMs)}`,
      );
      const reason = gaps.length
        ? `缺少 ${gaps.join("、")} 的转写`
        : recordedText.has(recording.recordingId) ? "转写尚未完成" : "尚无转写";
      return `${recordingTitle(recording.index)}：${reason}`;
    });
  if (state.snapshot.meeting?.id === state.docId &&
      ["preparing", "recording", "paused", "saving"].includes(state.snapshot.phase)) {
    items.push("当前录音尚未结束，只会使用本次生成前已保存的转写。");
  }
  return items;
}

function configError(state) {
  const card = h("div", "meeting-summary-state");
  card.innerHTML = `${icon("iconMeetingSparkle", "meeting-summary-state__icon")}
    <p class="meeting-summary-state__title">尚未配置思源 AI</p>
    <p class="meeting-summary-state__text">在思源设置中配置 AI 模型后，即可基于本场笔记与转写生成纪要。</p>`;
  const open = h("button", "meeting-btn meeting-btn--primary", "打开思源 AI 设置");
  open.type = "button";
  open.onclick = () => {
    try {
      openSetting(state.plugin.app);
    } catch {
      showMessage("请打开思源设置 → AI 配置模型", 5000);
    }
  };
  card.append(open);
  return card;
}

function capacityError(state, characters, budget) {
  const card = h("div", "meeting-summary-state");
  card.innerHTML = `${icon("iconMeetingWarning", "meeting-summary-state__icon")}
    <p class="meeting-summary-state__title">材料超出模型容量</p>
    <p class="meeting-summary-state__text">当前材料约 ${characters} 字，超过所用模型约 ${budget} 字的处理范围。请选择较少的录音段，或只用笔记生成。</p>`;
  const actions = h("div", "meeting-summary-state__actions");
  const notesOnly = h("button", "meeting-btn meeting-btn--primary", "只用笔记");
  notesOnly.onclick = () => {
    state.summaryOnlyNotes = true;
    state.summarySelectedIds = null;
    void safeRefreshMaterial(state).then(() => renderSummary(state));
  };
  const pick = h("button", "meeting-btn meeting-btn--outline", "选择录音段");
  pick.onclick = () => openRecordingSelection(state);
  actions.append(notesOnly, pick);
  card.append(actions);
  return card;
}

function openRecordingSelection(state) {
  const selected = new Set(
    state.summarySelectedIds || state.recordings.map((item) => item.recordingId),
  );
  const content = document.createElement("div");
  content.className = "b3-dialog__content meeting-pick";
  const intro = h("p", "meeting-pick__intro", "选择要纳入纪要的录音段。未选择的录音不会发给模型。");
  content.append(intro);
  for (const recording of state.recordings) {
    const label = h("label", "meeting-pick__item");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.defaultChecked = selected.has(recording.recordingId);
    checkbox.dataset.recordingId = recording.recordingId;
    label.append(
      checkbox,
      document.createTextNode(
        `${recordingTitle(recording.index)} · ${recordingRange(recording)} · ${formatDuration(
          Number(recording.seconds || 0) * 1000,
        )}`,
      ),
    );
    content.append(label);
  }
  const actions = h("div", "meeting-confirm__actions");
  const cancel = h("button", "b3-button b3-button--cancel", "取消");
  const ok = h("button", "b3-button", "使用所选录音");
  actions.append(cancel, ok);
  content.append(actions);
  const dialog = new Dialog({ title: "选择录音段", width: "460px", content: content.outerHTML });
  dialog.element.querySelectorAll("input[data-recording-id]").forEach((checkbox) => {
    checkbox.onchange = () => {
      const id = checkbox.dataset.recordingId;
      if (checkbox.checked) selected.add(id);
      else selected.delete(id);
    };
  });
  const close = () => dialog.destroy();
  dialog.element.querySelector(".b3-button--cancel").onclick = close;
  dialog.element.querySelector(".b3-button:not(.b3-button--cancel)").onclick = () => {
    state.summarySelectedIds = Array.from(selected);
    state.summaryOnlyNotes = state.summarySelectedIds.length === 0;
    dialog.destroy();
    void safeRefreshMaterial(state).then(() => renderSummary(state));
  };
}

function renderSummaryStreaming(state, section) {
  const meta = h("div", "meeting-summary-streaming-bar");
  const label = h("span", "meeting-summary-streaming-bar__text");
  label.innerHTML = `${ICON_SPINNER}<span>${state.summarySaving ? "正在保存纪要…" : "正在整理会议内容…"}</span>`;
  meta.append(label);
  if (!state.summarySaving) {
    const cancel = h("button", "meeting-btn meeting-btn--quiet meeting-btn--small", "取消");
    cancel.type = "button";
    cancel.onclick = () => state.summaryAbort?.abort();
    meta.append(cancel);
  }
  section.append(meta);
  const content = h("div", "meeting-summary-content meeting-summary-content--streaming");
  updateSummaryStream(state, content);
  section.append(content);
}

function updateSummaryStream(state, content) {
  const text = state.summaryDraft?.markdown ?? ai.summaryOutput(state.summaryStream, state.suggestTitle, true).markdown;
  if (text) {
    content.innerHTML = `${safeMarkdown(text)}<span class="meeting-caret" aria-hidden="true"></span>`;
  } else {
    content.innerHTML = `<p class="meeting-pulse">正在整理会议内容…</p>`;
  }
}

async function generateSummary(state) {
  if (state.summaryGenerating || state.summarySaving || state.summaryTemplateSaving) return;
  if (!state.meeting?.isMeeting) {
    state.summaryError = "这篇文档不是会议文档，无法生成纪要";
    renderSummary(state);
    return;
  }
  state.summaryGenerating = true;
  state.summaryError = "";
  state.summaryNotice = "";
  state.summaryStream = "";
  renderSummary(state);
  const abort = new AbortController();
  state.summaryAbort = abort;
  let phase = "preparing";
  try {
    // A synced summary can change while the editors flush. Its stored basis must
    // never expand the user's selection for the current request.
    const meeting = { ...state.meeting };
    const onlyNotes = state.summaryOnlyNotes;
    const recordingIds = state.summarySelectedIds?.slice() ?? null;
    const template = state.plugin.summaryTemplates.get(state.summaryTemplateId);
    if (!template) throw new Error("模板已不可用，请重新选择模板后再生成。");
    const words = effectiveHotwords(state.controller.getPrefs().hotwords, state.meeting);
    const hotwords = state.summaryHotwordConsent === sha256(JSON.stringify(words)) ? words : [];
    await Promise.all(state.tab.editors.map((editor) => editor.flushPendingTransactions()));
    abort.signal.throwIfAborted();
    // A meeting tab can outlive a settings update or synchronization. Resolve
    // once from the kernel, then freeze it for the entire generation.
    const { conf } = await api.post("/api/system/getConf");
    abort.signal.throwIfAborted();
    const resolved = JSON.parse(JSON.stringify(ai.getEditingModel(conf.ai || null)));
    if (!resolved) throw new Error("尚未配置 AI：请在思源设置中配置 AI 模型");
    const [{ segments }, summaries, notes] = await Promise.all([
      onlyNotes ? { segments: [] } : meetingStore.readTranscript(meeting),
      meetingStore.readSummaries(meeting),
      meetingStore.readBodyMarkdown(state.docId),
    ]);
    abort.signal.throwIfAborted();
    if (summaries.length > 1) {
      throw new Error("这场会议中有多份旧纪要。请先在思源中保留一份，再重新生成。");
    }
    const material = summaryMaterial(meeting, notes, segments, onlyNotes, recordingIds);
    const budget = prompts.contextCharacterBudget(resolved?.model);
    const suggestTitle = isTimeTitle(material.title);
    state.suggestTitle = suggestTitle;
    const system = prompts.buildSystemPrompt({ date: new Date(), template, suggestTitle });
    const user = prompts.withHotwords(material.userPrompt, hotwords);
    const basis = prompts.buildSummaryBasis(material, template, { onlyNotes, recordingIds, hotwords });
    const characters = prompts.countNormalizedCharacters(`${system}\n${user}`);
    if (budget && characters > budget) {
      throw new Error(
        `本次内容约 ${characters} 字，超过所选模型约 ${budget} 字的处理范围。请${hotwords.length ? "取消发送热词、" : ""}只用笔记或选择较少的录音段。`,
      );
    }
    const sources = material.sources;
    const existing = summaries[0];
    const expectedFingerprint = existing ? sha256((await meetingStore.readSummaryContent(existing.id)).trim()) : "";
    const edited = Boolean(existing && (!existing.fingerprint || existing.fingerprint !== expectedFingerprint));
    const warnings = [];
    if (existing) {
      warnings.push(edited
        ? "当前纪要已被修改。重新生成会替换这份纪要，你的修改将丢失。"
        : "重新生成会替换这份纪要。");
    }
    if (abort.signal.aborted) throw new Error("已取消生成");
    if (warnings.length) {
      const confirmed = await confirmDialog(
        existing ? "重新生成纪要" : "使用已有材料生成纪要",
        warnings.join("\n\n"),
        existing ? "替换纪要" : "使用已有材料生成", { danger: Boolean(existing) },
      );
      if (!confirmed) {
        state.summaryNotice = "已取消生成，未修改纪要";
        return;
      }
    }
    if (abort.signal.aborted) throw new Error("已取消生成");
    const generatedAt = new Date().toISOString();
    phase = "generating";
    const text = await ai.streamSummary({
      system,
      user,
      resolved,
      signal: abort.signal,
      onDelta: (_delta, full) => {
        state.summaryStream = full;
        throttledStreamRender(state);
      },
    });
    if (abort.signal.aborted) throw new Error("已取消生成");
    const { markdown, title } = ai.summaryOutput(text, suggestTitle);
    if (!markdown) throw new Error("AI 未返回纪要正文，请重新生成。");
    if (title && title !== material.title) {
      basis.originalTitle = material.title;
      basis.suggestedTitle = title;
      basis.suggestedNotes = material.notesFingerprintFor(title);
    }
    state.summaryDraft = { markdown, sources, generatedAt, expectedFingerprint, basis, receipt: {} };
    state.summarySaving = true;
    renderSummary(state);
    await saveSummaryDraft(state);
  } catch (error) {
    if (state.summarySaving) {
      state.summaryError = error.message;
    } else if (abort.signal.aborted || String(error.message).includes("已取消")) {
      state.summaryNotice = "已取消生成，未写入任何内容";
    } else {
      state.summaryError = error.message;
      state.controller.recordSummaryFailure({ meetingId: state.docId, phase, error });
    }
  } finally {
    state.summaryGenerating = false;
    state.summarySaving = false;
    state.summaryAbort = null;
    renderSummary(state);
  }
}

async function saveSummaryDraft(state) {
  const draft = state.summaryDraft;
  const saved = await meetingStore.saveSummary(state.meeting, draft);
  state.summaries = [{ id: saved.docId, generatedAt: draft.generatedAt, sources: draft.sources, fingerprint: saved.fingerprint, basis: draft.basis }];
  state.summaryDocId = saved.docId;
  state.summaryContent = saved.content;
  state.summaryNotice = "";
  state.summaryStream = "";
  state.summaryDraft = null;
  try {
    await refreshMaterial(state);
  } catch {
    state.materialDirty = true;
    state.summaryNotice = "材料状态未能刷新，重新打开会议页可更新。";
  }
}

async function retrySummarySave(state) {
  if (!state.summaryDraft || state.summarySaving || state.summaryGenerating) return;
  state.summarySaving = true;
  state.summaryError = "";
  state.summaryStream = state.summaryDraft.markdown;
  renderSummary(state);
  try {
    await saveSummaryDraft(state);
  } catch (error) {
    state.summaryError = error.message;
  } finally {
    state.summarySaving = false;
    renderSummary(state);
  }
}

async function copySummaryDraft(state) {
  try {
    await navigator.clipboard.writeText(state.summaryDraft.markdown);
    showMessage("生成结果已复制", 3000);
  } catch {
    showMessage("未能复制，请在下方选中生成结果后复制", 5000, "error");
  }
}

function throttledStreamRender(state) {
  if (state.streamTimer) return;
  state.streamTimer = setTimeout(() => {
    state.streamTimer = null;
    const content = state.root.querySelector(".meeting-summary-content--streaming");
    if (state.summaryGenerating && content) updateSummaryStream(state, content);
  }, 80);
}

async function regenerateSummary(state) {
  await generateSummary(state);
}

function openChildDoc(state, kind, docId = "") {
  const open = async () => {
    let target = docId;
    if (!target) {
      const child = await meetingStore.findChild(state.docId, kind);
      if (!child) throw new Error(kind === "transcript" ? "还没有转写文档" : "还没有纪要文档");
      target = child.id;
    }
    await api.openDoc(state.plugin.app, target);
  };
  void open().catch((error) => showMessage(error.message, 5000, "error"));
}

function emptyState(iconName, title, text) {
  const node = h("div", "meeting-empty");
  node.innerHTML = `${icon(iconName, "meeting-empty__icon")}
    <p class="meeting-empty__title">${escapeHtml(title)}</p>
    <p class="meeting-empty__text">${escapeHtml(text)}</p>`;
  return node;
}

function renderFatal(state, error) {
  const editor = state.root.querySelector('[data-field="editor"]');
  if (editor) {
    editor.replaceChildren(
      emptyState("iconMeetingWarning", "无法打开会议", error.message),
    );
  }
}

function openRecordingSettings(state) {
  state.recordingSettingsDialog?.destroy();
  const online = state.mode === "online";
  let preview;
  const dialog = new Dialog({
    title: "录音设备",
    width: "420px",
    content: `<div class="b3-dialog__content meeting-recording-settings">
      <label>麦克风设备<select class="b3-select" data-field="mic" aria-label="麦克风设备"></select></label>
      <button type="button" class="b3-button b3-button--outline" data-action="refresh-devices">刷新麦克风列表</button>
      <button type="button" class="b3-button" data-action="preview">试音</button>
      <div data-field="preview" hidden>
        <label>麦克风<meter class="fn__block" min="0" max="1" value="0"></meter></label>
        ${online ? '<label>电脑声音<meter class="fn__block" min="0" max="1" value="0"></meter></label>' : ""}
      </div>
    </div>`,
    destroyCallback: () => {
      preview?.abort();
      state.recordingSettingsDialog = null;
    },
  });
  state.recordingSettingsDialog = dialog;
  const select = dialog.element.querySelector('[data-field="mic"]');
  const refresh = dialog.element.querySelector('[data-action="refresh-devices"]');
  const test = dialog.element.querySelector('[data-action="preview"]');
  const levels = dialog.element.querySelector('[data-field="preview"]');
  const meters = levels.querySelectorAll("meter");
  test.onclick = async () => {
    if (preview) {
      preview.abort();
      return;
    }
    preview = new AbortController();
    select.disabled = refresh.disabled = true;
    test.textContent = "结束试音";
    levels.hidden = false;
    try {
      await state.controller.previewDevices({ online, deviceId: select.value }, preview.signal, (values) => {
        meters.forEach((meter, index) => { meter.value = Math.min(1, values[index] * 6); });
      });
    } catch (error) {
      if (!preview.signal.aborted) showMessage(error.message, 5000, "error");
    } finally {
      preview = null;
      select.disabled = refresh.disabled = false;
      test.textContent = "试音";
      levels.hidden = true;
      meters.forEach((meter) => { meter.value = 0; });
    }
  };
  const render = () => renderChrome(state,
    (name) => state.root.querySelector(`[data-field="${name}"]`),
    (name) => state.root.querySelector(`[data-action="${name}"]`));
  select.onchange = () => {
    state.micDeviceId = select.value;
    state.controller.setPrefs({ deviceId: state.micDeviceId });
    render();
  };
  const refreshDevices = async () => {
    test.disabled = select.disabled = refresh.disabled = true;
    try {
      await loadDevices(state, select);
      if (!state.destroyed) render();
    } catch (error) {
      showMessage(`刷新麦克风失败：${error.message}`, 5000, "error");
    } finally {
      test.disabled = select.disabled = refresh.disabled = false;
    }
  };
  refresh.onclick = () => void refreshDevices();
  void refreshDevices();
}

function openCurrentDoc(state) {
  const view = resolveMeetingView(state);
  if (view === "notes") {
    void api.openDoc(state.plugin.app, state.docId).catch((error) => showMessage(error.message, 5000, "error"));
  } else {
    openChildDoc(state, view, view === "summary" ? state.summaryDocId : "");
  }
}

function openMeetingHotwords(state) {
  state.hotwordsDialog?.destroy();
  const container = state.hotwordsContainer;
  const home = container.parentElement;
  const dialog = new Dialog({
    title: "本场热词",
    width: "400px",
    content: '<div class="b3-dialog__content meeting-hotword-dialog"></div>',
    destroyCallback: () => {
      container.hidden = true;
      home.append(container);
      const disclosure = container.querySelector("details");
      if (disclosure) disclosure.open = false;
      state.hotwordsDialog = null;
    },
  });
  state.hotwordsDialog = dialog;
  container.hidden = false;
  dialog.element.querySelector(".meeting-hotword-dialog").append(container);
  const disclosure = container.querySelector("details");
  if (disclosure) disclosure.open = true;
  container.querySelector(".meeting-hotword__add")?.focus();
}

function openCopyMeeting(state) {
  const dialog = new Dialog({
    title: "复制会议内容", width: "360px",
    content: `<div class="b3-dialog__content meeting-confirm">
      <label><input type="checkbox" value="summary" ${state.summaries.length ? "checked" : "disabled"}> 纪要</label>
      <label><input type="checkbox" value="notes" checked> 笔记</label>
      <label><input type="checkbox" value="transcript" ${state.sentences.length ? "" : "disabled"}> 转写</label>
      <div class="meeting-confirm__actions"><button type="button" class="b3-button">复制</button></div>
    </div>`,
  });
  const button = dialog.element.querySelector(".meeting-confirm button");
  const selected = () => Array.from(dialog.element.querySelectorAll("input:checked"), (input) => input.value);
  dialog.element.onchange = () => { button.disabled = !selected().length; };
  button.onclick = async () => {
    button.disabled = true;
    const scope = selected();
    try {
      await Promise.all(state.tab.editors.map((editor) => editor.flushPendingTransactions()));
      const meeting = await meetingStore.getMeeting(state.docId);
      const parts = [];
      if (scope.includes("summary")) {
        for (const doc of await meetingStore.readSummaries(meeting)) {
          const body = await meetingStore.readSummaryContent(doc.id);
          if (body) parts.push("## 纪要\n\n" + body);
        }
      }
      if (scope.includes("notes")) {
        const body = await meetingStore.readBodyMarkdown(state.docId);
        if (body) parts.push("## 笔记\n\n" + body);
      }
      if (scope.includes("transcript")) {
        const { segments, recordings } = await meetingStore.readTranscriptData(meeting);
        const groups = transcriptRecordings(recordings, segments);
        const body = groups.map((recording) => {
          const text = formatTranscriptForCopy(segments.filter((item) => item.recordingId === recording.recordingId));
          if (!text || groups.length === 1) return text;
          return `### ${recording.orphaned ? "录音已移除" : recordingTitle(recording.index)}\n\n${text}`;
        }).filter(Boolean).join("\n\n");
        if (body) parts.push("## 转写\n\n" + body);
      }
      if (!parts.length) throw new Error("暂无可复制内容");
      const date = formatDateTime(meeting.firstRecordedAt || meeting.startedAt);
      await copyText([`# ${meeting.title}`, date, ...parts].filter(Boolean).join("\n\n"), "会议内容已复制");
      dialog.destroy();
    } catch (error) {
      showMessage(error.message, 5000, "error");
      button.disabled = false;
    }
  };
}

async function insertOutline(state, headings) {
  try {
    await state.protyle.flushPendingTransactions();
    await api.appendMarkdown(state.docId, headings.join("\n\n"));
    state.materialDirty = true;
    setMeetingView(state, "notes");
    state.protyle.reload(false);
    showMessage("已在笔记末尾插入大纲", 2500);
  } catch (error) {
    showMessage(error.message, 5000, "error");
  }
}

function openMoreMenu(state) {
  const button = state.root.querySelector('[data-action="more"]');
  const rect = button.getBoundingClientRect();
  const menu = new Menu("meeting-more");
  menu.addItem({
    icon: "iconFile",
    label: "在思源中编辑",
    click: () => openCurrentDoc(state),
  });
  menu.addItem({ icon: "iconMeetingCopy", label: "复制会议内容", click: () => openCopyMeeting(state) });
  const outlines = state.plugin.summaryTemplates.list().flatMap((template) => {
    const headings = templateOutline(template.markdown);
    return headings.length ? [{ label: escapeHtml(template.name), click: () => void insertOutline(state, headings) }] : [];
  });
  menu.addItem({ label: "插入笔记大纲", submenu: outlines, disabled: !state.protyle });
  menu.addSeparator();
  menu.addItem({
    icon: "iconMeetingMic",
    label: "录音设备",
    disabled: state.root.classList.contains("is-active"),
    click: () => openRecordingSettings(state),
  });
  const hotwordCount = state.meeting?.isMeeting ? effectiveHotwords(state.controller.getPrefs().hotwords, state.meeting).length : 0;
  menu.addItem({
    icon: "iconMeetingSettings",
    label: button.dataset.hotwordError === "true" ? "本场热词 · 需要处理"
      : hotwordCount ? `本场热词 · ${hotwordCount}` : "本场热词",
    disabled: !state.meeting?.isMeeting,
    click: () => openMeetingHotwords(state),
  });
  menu.addSeparator();
  menu.addItem({
    icon: "iconMeetingRefresh",
    label: "刷新会议",
    click: () => state.tab.meetingRefresh(),
  });
  menu.addItem({
    icon: "iconMeetingSettings",
    label: "插件设置",
    click: () => openSettings(state.plugin),
  });
  menu.open({ x: Math.round(rect.right), y: Math.round(rect.bottom + 4) });
}

async function refreshAll(state) {
  try {
    state.meeting = await meetingStore.getMeeting(state.docId);
    if (state.destroyed) return;
    await Promise.all([refreshTranscriptData(state), refreshSummaries(state)]);
    if (state.destroyed) return;
    await refreshMaterial(state);
    if (state.destroyed) return;
    renderChrome(state, (name) => state.root.querySelector(`[data-field="${name}"]`), (name) => state.root.querySelector(`[data-action="${name}"]`));
    renderMeetingView(state);
    state.tab.tab?.updateTitle?.(state.meeting.title || "");
  } catch (error) {
    showMessage(`刷新失败：${error.message}`, 6000, "error");
  }
}

// ---- settings -------------------------------------------------------------

function hotwordTag(word, remove, global = false) {
  const tag = h("span", "meeting-hotword", word);
  if (remove) {
    const button = h("button", "meeting-hotword__remove", "×");
    button.type = "button";
    button.setAttribute("aria-label", global ? `移除常用热词 ${word}` : `本场不使用 ${word}`);
    button.onclick = remove;
    tag.append(button);
  }
  return tag;
}


const HOTWORD_HINT = "腾讯云合并后最多支持 128 个热词，单词最多 10 个汉字或 30 个英文字母。";

function createHotwordEditor(initial) {
  const element = h("div", "meeting-hotword-editor");
  const preview = h("div", "meeting-hotwords__tags");
  const input = h("textarea", "b3-text-field meeting-hotwords__input");
  input.setAttribute("aria-label", "常用热词");
  input.placeholder = "输入人名、产品名、专业术语，可一次粘贴多个";
  input.rows = 4;
  input.value = parseHotwords(initial).join("\n");
  input.hidden = true;
  const toggle = h("button", "meeting-link", "编辑");
  toggle.type = "button";
  const error = h("p", "meeting-hotwords__error");
  error.setAttribute("role", "alert");
  const render = () => {
    const words = parseHotwords(input.value);
    preview.replaceChildren(...words.map((word) => hotwordTag(word, () => {
      input.value = words.filter((item) => item !== word).join("\n");
      render();
    }, true)));
    if (!words.length) preview.append(h("span", "meeting-hotwords__hint", "尚未添加常用热词"));
  };
  const read = () => validateHotwords(input.value);
  toggle.onclick = () => {
    if (!input.hidden) {
      try { input.value = read().join("\n"); } catch (failure) { error.textContent = failure.message; return; }
      render();
    }
    input.hidden = !input.hidden;
    preview.hidden = !input.hidden;
    toggle.textContent = input.hidden ? "编辑" : "预览";
    error.textContent = "";
    if (!input.hidden) input.focus();
  };
  render();
  element.append(preview, input, toggle,
    h("p", "meeting-settings__hint", "空格、换行及中英文标点会自动切分为多个词，重复词自动合并。保存后用于后续转写，不改变已有文字。"), error);
  return { element, read, input, focus() {
    if (input.hidden) toggle.click();
    input.focus();
  } };
}

function renderMeetingHotwords(state) {
  const container = state.hotwordsContainer;
  if (!container || !state.meeting?.isMeeting || state.hotwordsSaving) return;
  const prefs = state.controller.getPrefs();
  const key = JSON.stringify([prefs.hotwords, state.meeting.hotwords, state.meeting.excludedHotwords,
    state.meeting.useGlobalHotwords]);
  if (state.hotwordsKey === key) return;
  state.hotwordsKey = key;
  const wasOpen = container.querySelector("details")?.open || false;
  container.replaceChildren();
  const disclosure = h("details", "meeting-hotwords__disclosure");
  disclosure.open = wasOpen;
  const words = effectiveHotwords(prefs.hotwords, state.meeting);
  const labelText = words.length ? `本场热词 · ${words.length}` : "本场热词";
  rootSetText(state.root.querySelector('[data-field="hotwords-mode-label"]'), labelText);
  rootSetText(state.root.querySelector('[data-field="hotwords-menu-label"]'), labelText);
  const toggle = h("summary", "");
  toggle.innerHTML = `<span>热词 · ${words.length}</span>${icon("iconMeetingChevron")}`;
  const panel = h("div", "meeting-hotwords__panel");
  disclosure.append(toggle, panel);
  container.append(disclosure);
  const tags = h("div", "meeting-hotwords__tags");
  const error = h("p", "meeting-hotwords__error");
  error.setAttribute("role", "alert");
  const save = async (change) => {
    if (state.hotwordsSaving) return;
    const restoreFocus = container.contains(document.activeElement);
    let savedChanges = false;
    state.hotwordsSaving = true;
    const start = state.root.querySelector('[data-action="start"]');
    start.disabled = true;
    container.setAttribute("aria-busy", "true");
    for (const control of container.querySelectorAll("button, input, textarea")) control.disabled = true;
    try {
      const current = await meetingStore.getMeeting(state.docId);
      const next = change(current);
      const globalWords = state.controller.getPrefs().hotwords;
      const previousWords = new Set(effectiveHotwords(globalWords, current));
      const nextWords = effectiveHotwords(globalWords, next);
      // Removing terms must remain possible when an existing list exceeds the limit.
      if (nextWords.some((word) => !previousWords.has(word))) validateHotwords(nextWords);
      const saved = await meetingStore.saveHotwords(state.docId, next);
      Object.assign(state.meeting, saved);
      savedChanges = true;
      renderSummary(state);
      state.hotwordsKey = "";
    } catch (failure) {
      error.textContent = failure.message;
      setMoreStatus();
    } finally {
      state.hotwordsSaving = false;
      container.removeAttribute("aria-busy");
      for (const control of container.querySelectorAll("button, input, textarea")) control.disabled = false;
      renderMeetingHotwords(state);
      renderChrome(state, (name) => state.root.querySelector(`[data-field="${name}"]`),
        (name) => state.root.querySelector(`[data-action="${name}"]`));
      if (savedChanges && restoreFocus && !state.destroyed) container.querySelector(".meeting-hotword__add")?.focus();
    }
  };
  try { validateHotwords(words); } catch (failure) {
    error.textContent = failure.message;
    disclosure.open = true;
  }
  function setMoreStatus() {
    state.hotwordError = error.textContent || "";
    const more = state.root.querySelector('[data-action="more"]');
    more.dataset.hotwordError = String(Boolean(state.hotwordError));
    more.setAttribute("aria-label", state.hotwordError ? `更多操作，本场热词需要处理：${state.hotwordError}` : "更多操作");
  }
  setMoreStatus();
  if (!words.length) tags.append(h("span", "meeting-hotwords__empty", "尚未设置本场热词"));
  for (const word of words) tags.append(hotwordTag(word, () => void save((current) => ({
    ...current, hotwords: current.hotwords.filter((item) => item !== word),
    excludedHotwords: parseHotwords([...current.excludedHotwords, word]),
  }))));
  const add = h("button", "meeting-hotword meeting-hotword__add", "+");
  add.type = "button";
  add.setAttribute("aria-label", "添加本场热词");
  add.setAttribute("aria-expanded", "false");
  add.title = "添加本场热词";
  tags.append(add);
  const editor = h("div", "meeting-hotwords__add-editor");
  editor.hidden = true;
  const input = h("textarea", "b3-text-field meeting-hotwords__input");
  input.rows = 2;
  input.setAttribute("aria-label", "添加本场热词");
  input.placeholder = "可粘贴多个词，按空格、换行和标点自动切分";
  const confirm = h("button", "meeting-btn meeting-btn--primary meeting-btn--small", "添加");
  confirm.type = "button";
  const cancel = h("button", "meeting-btn meeting-btn--quiet meeting-btn--small", "取消");
  cancel.type = "button";
  const addActions = h("div", "meeting-hotwords__add-actions");
  addActions.append(confirm, cancel);
  add.onclick = () => { editor.hidden = false; add.setAttribute("aria-expanded", "true"); input.focus(); };
  cancel.onclick = () => { editor.hidden = true; add.setAttribute("aria-expanded", "false"); input.value = ""; error.textContent = ""; add.focus(); };
  confirm.onclick = () => {
    const added = parseHotwords(input.value);
    if (!added.length) { input.focus(); return; }
    void save((current) => ({ ...current, hotwords: parseHotwords([...current.hotwords, ...added]),
      excludedHotwords: current.excludedHotwords.filter((word) => !added.includes(word)) }));
  };
  state.addSelectedHotwords = (value) => {
    openMeetingHotwords(state);
    add.click();
    input.value = value;
    input.select();
  };
  input.onkeydown = (event) => {
    if (event.isComposing) return;
    if (event.key === "Escape") { event.preventDefault(); cancel.click(); }
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); confirm.click(); }
  };
  editor.append(input, addActions);
  const options = h("div", "meeting-hotwords__options");
  const optionsBar = h("div", "meeting-hotwords__options-bar");
  const label = h("label", "meeting-hotwords__global");
  const useGlobal = h("input");
  useGlobal.type = "checkbox";
  useGlobal.checked = state.meeting.useGlobalHotwords !== false;
  useGlobal.onchange = () => {
    const checked = useGlobal.checked;
    useGlobal.checked = state.meeting.useGlobalHotwords !== false;
    void save((current) => ({ ...current, useGlobalHotwords: checked }));
  };
  label.append(useGlobal, document.createTextNode("使用全局常用词"));
  const reset = h("button", "meeting-link", "恢复为全局词表");
  reset.type = "button";
  reset.onclick = () => void save((current) => ({ ...current, hotwords: [], excludedHotwords: [], useGlobalHotwords: true }));
  optionsBar.append(label, reset);
  const help = h("details", "meeting-settings-help");
  help.append(
    h("summary", "", "热词说明"),
    h("p", "meeting-hotwords__hint", "× 和 + 仅调整本场会议。修改用于下一段录音或会后重新识别，不改变当前实时转写与已有文字。热词帮助识别，不保证命中。"),
    h("p", "meeting-hotwords__hint", HOTWORD_HINT),
  );
  options.append(optionsBar, help);
  panel.append(tags, editor, options, error);
}

function openSettings(plugin) {
  const prefs = plugin.controller.getPrefs();
  const notebooks = api.notebooks();
  const secretFields = [
    ["secretId", "meeting.tencent.secretId"],
    ["secretKey", "meeting.tencent.secretKey"],
  ];
  const savedSecrets = Object.fromEntries(secretFields.map(([field, name]) => [field, secret(plugin, name)]));
  const categories = [
    ["recording", "会议与录音"],
    ["transcription", "语音转写"],
    ["cloud", "腾讯云与 COS"],
    ["summary", "AI 纪要"],
  ];
  const settingsId = `meeting-settings-${Date.now()}`;
  const panel = (key) => `role="tabpanel" id="${settingsId}-${key}" aria-labelledby="${settingsId}-tab-${key}" tabindex="0" data-settings-panel="${key}"${key === "recording" ? "" : " hidden"}`;
  const content = `
    <div class="meeting-settings">
      <nav class="meeting-settings__nav" role="tablist" aria-label="设置分类" aria-orientation="vertical">
        ${categories.map(([key, label], index) => `<button type="button" role="tab" id="${settingsId}-tab-${key}" aria-controls="${settingsId}-${key}" aria-selected="${index === 0}" tabindex="${index === 0 ? 0 : -1}" data-settings-tab="${key}">${label}</button>`).join("")}
      </nav>
      <div class="meeting-settings__content">
      <section ${panel("recording")}>
        <div class="meeting-settings__block">
          <h3>会议与录音</h3>
          <label class="meeting-settings__row"><span>新会议保存到</span>
            <select class="b3-select meeting-settings__select" name="notebook">${notebooks
              .map(
                (item) =>
                  `<option value="${escapeHtml(item.id)}"${item.id === prefs.notebookId ? " selected" : ""}>${escapeHtml(item.name)}</option>`,
              )
              .join("")}</select>
          </label>
          <label class="meeting-settings__row"><span>默认模式</span>
            <select class="b3-select meeting-settings__select" name="mode">
              <option value="offline"${prefs.mode === "offline" ? " selected" : ""}>线下（仅麦克风）</option>
              <option value="online"${prefs.mode === "online" ? " selected" : ""}>线上（麦克风 + 电脑声音）</option>
            </select>
          </label>
          <label class="meeting-settings__row"><span>浮条不透明度</span>
            <input class="b3-slider meeting-settings__slider" type="range" name="opacity" min="35" max="95" value="${Math.round((prefs.opacity || 0.9) * 100)}">
            <span class="meeting-settings__value" data-field="opacity-value">${Math.round((prefs.opacity || 0.9) * 100)}%</span>
          </label>
        </div>
      </section>
      <section ${panel("transcription")}>
        <div class="meeting-settings__block">
          <h3>腾讯云语音识别 · 大模型 2.0</h3>
          <p class="meeting-settings__hint">实时和会后转写均向腾讯云发送录音并区分说话人。密钥仅保存在本机。</p>
          <div class="meeting-settings__group">
            <div class="meeting-settings__test-row">
              <button type="button" class="b3-button b3-button--outline" data-action="test-service">测试会后识别</button>
              <button type="button" class="meeting-link" data-action="open-cloud"></button>
            </div>
            <span class="meeting-settings__hint">使用 1 秒测试音频，将产生一次短录音识别及 COS 请求费用。</span>
            <span class="meeting-settings__test-result" role="status" data-field="test-result"></span>
          </div>
        </div>
        <div class="meeting-settings__block">
          <h3>转写行为</h3>
          <label class="meeting-settings__toggle">
            <span class="meeting-settings__toggle-copy">
              <strong>实时转写</strong>
              <small>从下一段录音开始生效。线上会议混合为单声道识别，原录音保留双声道。</small>
            </span>
            <input class="b3-switch" type="checkbox" name="realtime"${prefs.realtimeTranscription !== false ? " checked" : ""}>
          </label>
          <label class="meeting-settings__toggle">
            <span class="meeting-settings__toggle-copy">
              <strong>结束后自动补齐缺口</strong>
              <small>只补齐实时转写缺口；关闭实时转写时，由你手动识别整段。</small>
            </span>
            <input class="b3-switch" type="checkbox" name="autoFillGaps"${prefs.autoFillGaps !== false ? " checked" : ""}>
          </label>
        </div>
        <div class="meeting-settings__block">
          <h3>常用热词</h3>
          <div data-field="hotword-editor"></div>
          <p class="meeting-settings__hint">${HOTWORD_HINT}</p>
        </div>
      </section>
      <section ${panel("cloud")}>
        <div class="meeting-settings__block">
          <h3>腾讯云与 COS 临时录音</h3>
          <p class="meeting-settings__hint">密钥需具备 ASR、GetUserAppId 和私有 COS 临时目录的上传、下载、删除权限。</p>
          <label class="meeting-settings__row"><span>SecretId</span>
            <input class="b3-text-field" name="secretId" type="password" placeholder="填写 SecretId" autocomplete="off" autocapitalize="off" spellcheck="false">
          </label>
          <label class="meeting-settings__row"><span>SecretKey</span>
            <input class="b3-text-field" name="secretKey" type="password" placeholder="填写 SecretKey" autocomplete="off" autocapitalize="off" spellcheck="false">
          </label>
          <label class="meeting-settings__row"><span>COS 存储桶地址</span>
            <input class="b3-text-field" name="cosEndpoint" value="${escapeHtml(prefs.cosEndpoint || "")}" placeholder="https://meeting-1250000000.cos.ap-shanghai.myqcloud.com">
          </label>
          <p class="meeting-hotwords__error" role="alert" data-field="cos-error"></p>
          <p class="meeting-settings__hint">从 COS 控制台复制存储桶默认域名，桶名和地域自动识别。请使用私有桶。</p>
          <details class="meeting-settings-help"><summary>录音留存与计费</summary><p class="meeting-settings__hint">录音通过限时链接供识别服务读取，文字成功保存后删除 COS 临时录音，思源原录音保留。中断任务保留至继续处理；清理失败可重试。</p>
          <p class="meeting-settings__hint">计费：实时识别、会后识别分别按腾讯云规则收费；自动补齐只提交缺口，手动识别提交整段，会再次产生识别费用。COS 存储、请求及下载流量另计。继续查询原任务或重试清理不会新建识别任务。</p></details>
        </div>
      </section>
      <section ${panel("summary")}>
        <div class="meeting-settings__block">
          <h3>AI 模型</h3>
          <p class="meeting-settings__hint">纪要使用思源设置中的 AI 模型；本插件不保存模型密钥。<button class="meeting-link" type="button" data-action="open-ai">打开思源设置</button></p>
        </div>
        <div class="meeting-settings__block">
          <h3>纪要模板</h3>
          <div data-field="template-manager"></div>
        </div>
      </section>
      </div>
    </div>
    <div class="b3-dialog__action meeting-settings__actions">
      <button class="b3-button b3-button--cancel">取消</button>
      <button class="b3-button b3-button--text" data-action="save">保存</button>
    </div>`;
  let testAbort;
  const dialog = new Dialog({
    title: "会议录音 · 插件设置", width: "800px", content,
    destroyCallback() { testAbort?.abort(); },
  });
  const element = dialog.element;
  const tabs = Array.from(element.querySelectorAll("[data-settings-tab]"));
  const selectCategory = (tab) => {
    for (const item of tabs) {
      const selected = item === tab;
      item.setAttribute("aria-selected", String(selected));
      item.tabIndex = selected ? 0 : -1;
    }
    for (const item of element.querySelectorAll("[data-settings-panel]")) {
      item.hidden = item.dataset.settingsPanel !== tab.dataset.settingsTab;
    }

    element.querySelector(".meeting-settings__content").scrollTop = 0;
  };
  for (const tab of tabs) {
    tab.onclick = () => selectCategory(tab);
    tab.onkeydown = (event) => {
      const index = tabs.indexOf(tab);
      let next;
      if (event.key === "ArrowDown" || event.key === "ArrowRight") next = (index + 1) % tabs.length;
      else if (event.key === "ArrowUp" || event.key === "ArrowLeft") next = (index + tabs.length - 1) % tabs.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = tabs.length - 1;
      else return;
      event.preventDefault();
      selectCategory(tabs[next]);
      tabs[next].focus();
    };
  }
  const value = (name) => element.querySelector(`[name="${name}"]`)?.value || "";
  const selectPanel = (key) => selectCategory(tabs.find((item) => item.dataset.settingsTab === key));
  const serviceDraft = () => Object.fromEntries(["secretId", "secretKey", "cosEndpoint"].map((name) => [name, value(name).trim()]));
  const cloudLink = element.querySelector('[data-action="open-cloud"]');
  const refreshCloudLink = () => {
    const configured = value("cosEndpoint").trim() && value("secretId").trim() && value("secretKey").trim();
    cloudLink.textContent = `腾讯云密钥与会后识别 COS · ${configured ? "查看配置" : "去配置"}`;
  };
  cloudLink.onclick = () => { selectPanel("cloud"); element.querySelector('[name="secretId"]').focus(); };
  const testButton = element.querySelector('[data-action="test-service"]');
  const testResult = element.querySelector('[data-field="test-result"]');
  testButton.onclick = async () => {
    const draft = serviceDraft();
    testAbort = new AbortController();
    testButton.disabled = true;
    testResult.textContent = "测试中…";
    testResult.dataset.state = "testing";
    try {
      const result = await plugin.transcription.testConnection(draft, testAbort.signal);
      testResult.textContent = result;
      testResult.dataset.state = "success";
    } catch (error) {
      testResult.textContent = error.message;
      testResult.dataset.state = "error";
    } finally {
      testAbort = null;
      testButton.disabled = false;
      if (JSON.stringify(draft) !== JSON.stringify(serviceDraft())) testResult.textContent = "";
    }
  };
  const cosError = element.querySelector('[data-field="cos-error"]');
  for (const [field] of secretFields) {
    const input = element.querySelector(`[name="${field}"]`);
    const labelText = input.parentElement.querySelector("span").textContent;
    input.value = savedSecrets[field];
    const controls = h("span", "meeting-secret-field");
    input.replaceWith(controls);
    const reveal = h("button", "meeting-icon-btn meeting-secret-field__toggle");
    reveal.type = "button";
    reveal.innerHTML = icon("iconMeetingEye");
    reveal.setAttribute("aria-pressed", "false");
    reveal.setAttribute("aria-label", `显示 ${labelText}`);
    reveal.title = `显示 ${labelText}`;
    reveal.onclick = (event) => {
      event.preventDefault();
      const showing = input.type === "password";
      input.type = showing ? "text" : "password";
      reveal.innerHTML = icon(showing ? "iconMeetingEyeOff" : "iconMeetingEye");
      reveal.setAttribute("aria-pressed", String(showing));
      const nextLabel = `${showing ? "隐藏" : "显示"} ${labelText}`;
      reveal.setAttribute("aria-label", nextLabel);
      reveal.title = nextLabel;
    };
    const clear = h("button", "meeting-link", "清空");
    clear.type = "button";
    clear.setAttribute("aria-label", `清空 ${labelText}`);
    clear.onclick = (event) => { event.preventDefault(); input.value = ""; input.dispatchEvent(new Event("input", { bubbles: true })); input.focus(); };
    controls.append(input, reveal, clear);
  }
  element.addEventListener("input", (event) => {
    if (event.target.name === "cosEndpoint") cosError.textContent = "";
    if (Object.hasOwn(serviceDraft(), event.target.name)) {
      refreshCloudLink();
      if (!testButton.disabled) { testResult.textContent = ""; delete testResult.dataset.state; }
    }
  });
  refreshCloudLink();
  const hotwordEditor = createHotwordEditor(prefs.hotwords);
  element.querySelector('[data-field="hotword-editor"]').append(hotwordEditor.element);
  element.querySelector('[data-field="opacity-value"]').textContent = `${value("opacity")}%`;
  element.querySelector('[name="opacity"]').addEventListener("input", (event) => {
    element.querySelector('[data-field="opacity-value"]').textContent = `${event.target.value}%`;
  });
  element.querySelector('[data-action="open-ai"]').onclick = () => {
    try {
      openSetting(plugin.app);
    } catch {
      showMessage("请打开思源设置 → AI", 5000);
    }
  };
  const templateManager = createTemplateManager({
    store: plugin.summaryTemplates, confirm: confirmDialog, embedded: true,
  });
  element.querySelector('[data-field="template-manager"]').append(templateManager.element);
  const actions = element.querySelector(".meeting-settings__actions");
  const snapshot = () => JSON.stringify([
    ...Array.from(element.querySelectorAll("[data-settings-panel]:not([data-settings-panel='summary']) [name]"),
      (input) => input.type === "checkbox" ? input.checked : input.value),
    hotwordEditor.input.value,
  ]);
  const initial = snapshot();
  const save = actions.querySelector('[data-action="save"]');
  const cancel = actions.querySelector(".b3-button--cancel");
  // SiYuan 3.8.7 routes Escape, the scrim and the close icon through destroy().
  // Its Dialog has no beforeClose hook.
  const close = dialog.destroy.bind(dialog);
  dialog.destroy = requestClose;
  let closing = false;
  async function requestClose() {
    if (closing || save.disabled) return;
    closing = true;
    try {
      if (initial !== snapshot() || templateManager.dirty()) {
        if (!await confirmDialog("放弃设置修改", "尚未保存的设置和模板修改会丢失。", "放弃修改", { danger: true })) return;
      }
      if (!templateManager.busy) close();
    } finally {
      closing = false;
    }
  }
  cancel.onclick = requestClose;
  save.onclick = async () => {
    save.disabled = true;
    try {
      let hotwords;
      try { hotwords = hotwordEditor.read(); }
      catch (error) { selectPanel("transcription"); hotwordEditor.focus(); throw error; }
      cosError.textContent = "";
      if (value("cosEndpoint").trim()) {
        try { parseCosEndpoint(value("cosEndpoint")); }
        catch (error) {
          selectPanel("cloud");
          cosError.textContent = error.message;
          element.querySelector('[name="cosEndpoint"]').focus();
          throw error;
        }
      }
      if (!await templateManager.saveDraft()) {
        selectPanel("summary");
        templateManager.focusInvalid();
        return;
      }
      element.querySelector(".meeting-settings").inert = true;
      await api.writeSecrets(secretFields
        .filter(([field]) => value(field).trim() !== savedSecrets[field])
        .map(([field, name]) => ({ name, value: value(field) })));
      plugin.controller.setPrefs({
        hotwords,
        notebookId: value("notebook"),
        mode: value("mode"),
        opacity: Number(value("opacity")) / 100,
        cosEndpoint: value("cosEndpoint").trim(),
        realtimeTranscription: element.querySelector('[name="realtime"]').checked,
        autoFillGaps: element.querySelector('[name="autoFillGaps"]').checked,
      });
      showMessage("设置已保存", 3000);
      close();
    } catch (error) {
      showMessage(`保存设置失败：${error.message}`, 7000, "error");
    } finally {
      element.querySelector(".meeting-settings").inert = false;
      save.disabled = false;
    }
  };
}

// ---- all meetings ---------------------------------------------------------

function mountAllMeetingsTab(plugin, tab) {
  const root = h("div", "meeting-page meeting-all-page");
  root.innerHTML = `
    <header class="meeting-header">
      <div class="meeting-crumb">
        <span class="meeting-crumb__icon">${icon("iconMeetingCalendar")}</span>
        <span class="meeting-crumb__root">全部会议</span>
      </div>
      <div class="meeting-header__spacer"></div>
      <label class="meeting-search">
        ${icon("iconMeetingSearch")}
        <input class="meeting-search__input" type="search" placeholder="搜索标题、笔记、纪要、转写" aria-label="搜索会议">
      </label>
      <button class="meeting-icon-btn" data-action="refresh" aria-label="刷新会议" title="刷新会议">${icon("iconMeetingRefresh")}</button>
      <button class="meeting-btn meeting-btn--primary" data-action="new">
        ${icon("iconMeetingPlus")}<span>新建会议</span>
      </button>
    </header>
    <div class="meeting-all-body">
      <div class="meeting-all-list" data-field="list"></div>
    </div>`;
  tab.element.replaceChildren(root);
  const list = root.querySelector('[data-field="list"]');
  const search = root.querySelector(".meeting-search__input");
  const refreshButton = root.querySelector('[data-action="refresh"]');
  let meetings = null;
  let loadError = "";
  let requestId = 0;
  let destroyed = false;
  let liveKey = "";
  const pageSize = 50;
  let more = false;

  const render = () => {
    if (destroyed) return;
    const live = plugin.controller.snapshot();
    liveKey = `${live.meeting?.id || ""}:${live.phase}:${live.pendingRecoveries}`;
    const query = search.value.trim().toLowerCase();
    const pending = new Map();
    for (const item of plugin.controller.pendingRecoveries || []) {
      const id = item.meta?.docId;
      if (isBlockId(id) && !pending.has(id)) pending.set(id, item);
    }
    const known = new Map((meetings || []).map((meeting) => [meeting.id, meeting]));
    const recoveries = Array.from(pending, ([id, item]) => known.get(id) || {
      id, title: item.meta?.title || "会议", startedAt: item.startedAt,
    });
    const items = [...recoveries, ...(meetings || []).filter((meeting) => !pending.has(meeting.id))];
    const visible = items.filter((item) => !query || item.hit || String(item.title).toLowerCase().includes(query));
    list.replaceChildren();
    if (loadError) list.append(emptyState("iconMeetingWarning", "读取会议失败", loadError));
    if (!meetings && !loadError) {
      const loading = h("div", "meeting-empty meeting-empty--loading");
      loading.setAttribute("role", "status");
      loading.innerHTML = `${ICON_SPINNER}<span>正在读取会议…</span>`;
      list.append(loading);
    }
    if (!visible.length && (!meetings || loadError)) return;
    if (!visible.length) {
      list.append(h("div", "meeting-empty", "暂无数据"));
      return;
    }
    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);
    const monday = new Date(today);
    monday.setDate(today.getDate() - (today.getDay() + 6) % 7);
    let previous;
    for (const meeting of visible) {
      const date = formatDate(meeting.firstRecordedAt || meeting.startedAt || meeting.created);
      const bucket = pending.has(meeting.id) ? "待处理" : date === formatDate(today) ? "今天"
        : date === formatDate(yesterday) ? "昨天" : date >= formatDate(monday) ? "本周" : "更早";
      if (bucket !== previous) list.append(h("h3", "meeting-day", bucket));
      previous = bucket;
      const row = h("button", "meeting-all-row");
      row.type = "button";
      const isLive =
        live.meeting?.id === meeting.id && ["recording", "paused"].includes(live.phase);
      const stateKind = pending.has(meeting.id) ? "recovery" : isLive ? (live.phase === "paused" ? "paused" : "recording") : "";
      const stateText = stateKind === "recovery" ? "有录音待恢复或归档" : stateKind === "paused" ? "已暂停" : stateKind === "recording" ? "录音中" : "";
      row.innerHTML = `<span class="meeting-all-row__title">${escapeHtml(meeting.title)}</span>
        <span class="meeting-all-row__meta">${escapeHtml(
          meeting.firstRecordedAt
            ? formatDateTime(meeting.firstRecordedAt)
            : meeting.startedAt
              ? formatDateTime(meeting.startedAt)
              : formatDate(meeting.created),
        )}${meeting.segments ? ` · ${meeting.segments} 段录音` : ""}</span>
        <span class="meeting-all-row__state"${stateKind ? ` data-state="${stateKind}"` : ""}>${stateText}</span>`;
      const hit = meeting.hit;
      if (hit && hit.view !== "title") {
        const source = { notes: "笔记", summary: "纪要", transcript: "转写" }[hit.view];
        const snippet = h("span", "meeting-excerpt", source + " · ");
        const i = hit.excerpt.toLowerCase().indexOf(query);
        if (i >= 0) snippet.append(hit.excerpt.slice(0, i), h("mark", "", hit.excerpt.slice(i, i + query.length)), hit.excerpt.slice(i + query.length));
        else snippet.append(hit.excerpt);
        row.append(snippet);
      }
      row.onclick = () => plugin.openMeetingTab(meeting.id, meeting.title, hit && hit.view !== "title"
        ? { view: hit.view, blockId: hit.blockId, query: hit.query } : undefined);
      list.append(row);
    }
    if (more) {
      const next = h("button", "meeting-btn", "加载更多");
      next.disabled = refreshButton.disabled;
      next.onclick = () => void refresh(true);
      list.append(next);
    }
  };

  root.querySelector('[data-action="new"]').onclick = async () => {
    try {
      await plugin.controller.createMeeting({});
    } catch (error) {
      showMessage(error.message, 6000, "error");
    }
  };
  const changeSearch = () => {
    requestId++;
    list.parentElement.scrollTop = 0;
    meetings = null;
    more = false;
    loadError = "";
    render();
    sync();
  };
  search.addEventListener("input", changeSearch);
  search.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && search.value) {
      event.preventDefault();
      search.value = "";
      changeSearch();
    }
  });
  root.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
      event.preventDefault();
      event.stopPropagation();
      search.focus();
      search.select();
    }
  });
  const refresh = async (append = false) => {
    const id = ++requestId;
    loadError = "";
    refreshButton.disabled = true;
    list.setAttribute("aria-busy", "true");
    render();
    try {
      const items = await meetingStore.listMeetings(pageSize + 1, search.value.trim(), append ? meetings.length : 0);
      if (id === requestId && !destroyed) {
        more = items.length > pageSize;
        meetings = [...(append ? meetings : []), ...items.slice(0, pageSize)];
      }
    } catch (error) {
      if (id === requestId && !destroyed) loadError = error.message;
    } finally {
      if (id === requestId && !destroyed) {
        list.setAttribute("aria-busy", "false");
        refreshButton.disabled = false;
        render();
      }
    }
  };
  refreshButton.onclick = () => void refresh();
  const sync = debounce(() => void refresh(), 250);
  const onWs = (event) => {
    const payload = event.detail || event;
    if (["createDoc", "removeDoc", "rename", "moveDoc", "syncMergeResult"].includes(payload.cmd)) sync();
    if (payload.cmd === "transactions" && payload.data?.some?.((transaction) =>
      transaction.doOperations?.some((op) => op.action === "setAttrs" && JSON.stringify(op.data || {}).includes(meetingStore.ATTR.segments)))) sync();
  };
  plugin.eventBus.on("ws-main", onWs);
  const unsubscribe = plugin.controller.subscribe((snapshot) => {
    if (destroyed) return;
    const key = `${snapshot.meeting?.id || ""}:${snapshot.phase}:${snapshot.pendingRecoveries}`;
    if (key !== liveKey) {
      render();
      if (snapshot.phase === "saved") sync();
    }
  });
  tab.meetingRefresh = sync;
  void refresh();
  const cleanup = () => {
    destroyed = true;
    sync.cancel();
    delete tab.meetingRefresh;
    plugin.eventBus.off("ws-main", onWs);
    unsubscribe();
  };
  tab.meetingCleanup = cleanup;
  return cleanup;
}

module.exports = {
  mountMeetingTab,
  mountAllMeetingsTab,
  openSettings,
  safeMarkdown,
};
