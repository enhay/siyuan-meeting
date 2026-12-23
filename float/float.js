"use strict";

const { ipcRenderer } = require("electron");
const channel = new URLSearchParams(location.search).get("channel");
const body = document.body;
const envelope = document.getElementById("envelope");
const stop = document.getElementById("stop");
const stopContent = document.getElementById("stop-content");
const timer = document.getElementById("timer");
const pause = document.getElementById("pause");
const open = document.getElementById("open");
const message = document.getElementById("message");
const captions = document.getElementById("captions");
const captionToggle = document.getElementById("caption-toggle");
const historyLines = document.getElementById("caption-history");
const interimLines = document.getElementById("caption-interim");
const captionNotice = document.getElementById("caption-notice");
const latest = document.getElementById("caption-latest");
const controls = document.getElementById("controls");
const STICK_COUNT = 5;
function icon(name, size = 14) {
  return `<svg width="${size}" height="${size}" aria-hidden="true"><use href="#iconMeeting${name}"></use></svg>`;
}

let state = {
  phase: "idle",
  elapsedMs: 0,
  levels: [0, 0],
  error: "",
  needsAttention: "",
  dark: false,
  opacity: 0.9,
  saveFailed: false,
  captions: { available: false, visible: false, online: false, notice: "" },
};
const HISTORY_LIMIT = 200;
let following = true;
const interim = new Map();
let stickParams = [];
let stopMode = "";
let stopPaused = false;
let sticksElement = null;

function mulberry32(seed) {
  let value = seed;
  return () => {
    value += 0x6d2b79f5;
    let t = value;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildStickParams() {
  const mid = (STICK_COUNT - 1) / 2;
  stickParams = [];
  for (let index = 0; index < STICK_COUNT; index++) {
    const distance = Math.abs(index - mid) / mid;
    const base = 50 + 50 * (1 - distance);
    const random = mulberry32((index + 1) * 10007);
    const speed = 4 + random() * 3;
    const phase = random() * Math.PI * 2;
    const duration = (Math.PI * 2) / speed;
    const delay = -(phase / (Math.PI * 2)) * duration;
    stickParams.push({ maxScale: Math.max(0.25, Math.min(1, base / 100)), duration, delay });
  }
}

function renderStopContent(amplitude, { flat = false, warning = false, paused = false } = {}) {
  const mode = warning ? "warning" : flat || amplitude <= 0 ? "flat" : "sticks";
  const clamped = Math.max(0, Math.min(1, amplitude));
  const scale = 0.2 + 0.8 * clamped;

  // Rebuilding the sticks every second would restart their CSS animation.
  // Only switch the DOM on a mode change; otherwise just update the envelope.
  if (mode !== stopMode || (mode === "flat" && paused !== stopPaused)) {
    stopMode = mode;
    stopPaused = paused;
    sticksElement = null;
    if (mode === "warning") {
      stopContent.innerHTML = `<span class="warning" aria-hidden="true">${icon("Warning", 20)}</span>`;
      return;
    }
    if (mode === "flat") {
      stopContent.innerHTML = `<div class="sticks is-flat${paused ? " is-paused" : ""}"><div class="flat-line"></div></div>`;
      return;
    }
    const slots = stickParams
      .map(
        (item) =>
          `<div class="stick-slot" style="transform:scaleY(${item.maxScale})"><div class="stick" style="animation-duration:${item.duration.toFixed(2)}s;animation-delay:${item.delay.toFixed(2)}s"></div></div>`,
      )
      .join("");
    stopContent.innerHTML = `<div class="sticks" style="transform:scaleY(${scale.toFixed(3)})">${slots}</div>`;
    sticksElement = stopContent.querySelector(".sticks");
    return;
  }

  if (mode === "sticks" && sticksElement) {
    sticksElement.style.transform = `scaleY(${scale.toFixed(3)})`;
  }
}

function formatDuration(ms) {
  const total = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
    : `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function applyColors() {
  const opacity = Math.min(0.95, Math.max(0.35, Number(state.opacity) || 0.9));
  const dark = Boolean(state.dark);
  const content = dark ? "rgb(255, 255, 255)" : "rgb(31, 28, 26)";
  const rgb = dark ? "34, 34, 38" : "244, 241, 235";
  const root = document.documentElement.style;
  root.setProperty("--bar-surface", `rgba(${rgb}, ${opacity})`);
  root.setProperty("--bar-envelope-surface", `rgba(${rgb}, ${Math.min(opacity * 1.08, 0.95)})`);
  root.setProperty("--bar-content", content);
  root.setProperty("--bar-handle", dark ? "rgba(255, 255, 255, 0.48)" : "rgba(31, 28, 26, 0.36)");
  root.setProperty("--bar-stroke", dark ? "rgba(255, 255, 255, 0.14)" : "rgba(31, 28, 26, 0.12)");
  root.setProperty("--bar-control-fill", dark ? "rgba(255, 255, 255, 0.08)" : "rgba(31, 28, 26, 0.07)");
  root.setProperty("--bar-control-fill-strong", dark ? "rgba(255, 255, 255, 0.14)" : "rgba(31, 28, 26, 0.12)");
  root.setProperty("--bar-label-surface", `rgba(${rgb}, 0.8)`);
  root.setProperty("--bar-accent", dark ? "#ffacb7" : "#93172f");
  root.setProperty("--bar-error", dark ? "#ffb1a7" : "#94271e");
}

function renderCaptions() {
  const captionsVisible = body.classList.contains("has-captions");
  const { available, visible, notice } = state.captions || {};
  body.classList.toggle("has-caption-toggle", Boolean(available));
  body.classList.toggle("has-captions", Boolean(visible));
  captionToggle.hidden = !available;
  const label = visible ? "隐藏字幕" : "显示字幕";
  captionToggle.setAttribute("aria-label", label);
  captionToggle.title = label;
  captionToggle.setAttribute("aria-pressed", visible ? "true" : "false");
  body.classList.toggle("opens-below", Boolean(state.below));
  controls.style.transform = `translateX(${state.controlOffset || 0}px)`;
  if (!visible) {
    latest.hidden = true;
    following = true;
    return;
  }
  if (!historyLines.childElementCount && !interim.size) {
    captionNotice.textContent = notice || "正在聆听…";
  }
  if (following && !captionsVisible) scrollToLatest();
}

function scrollToLatest() {
  following = true;
  latest.hidden = true;
  captions.scrollTop = captions.scrollHeight;
}

captions.addEventListener("scroll", () => {
  if (!state.captions?.visible) return;
  following = captions.scrollHeight - captions.scrollTop - captions.clientHeight <= 1;
  latest.hidden = following;
});
latest.addEventListener("click", scrollToLatest);

function onCaption(caption) {
  if (!state.captions?.available) return;
  const key = Number(caption.channel) || 0;
  const line = interim.get(key) || document.createElement("p");
  line.textContent = caption.label ? `${caption.label}：${caption.text}` : caption.text;
  if (caption.final || !caption.text) {
    interim.delete(key);
    if (caption.text) {
      line.className = "caption";
      historyLines.append(line);
      if (historyLines.childElementCount > HISTORY_LIMIT) {
        const first = historyLines.firstElementChild;
        const offset = following ? 0 : captions.scrollTop - first.offsetHeight;
        first.remove();
        if (!following) captions.scrollTop = offset;
      }
    } else {
      line.remove();
    }
  } else if (!interim.has(key)) {
    line.className = "caption is-pending";
    interim.set(key, line);
    interimLines.append(line);
  }
  captionNotice.hidden = Boolean(historyLines.childElementCount || interim.size);
  if (following && state.captions.visible) scrollToLatest();
}

function render() {
  const phase = state.phase || "idle";
  renderCaptions();
  body.dataset.phase = phase;
  applyColors();
  body.classList.toggle("is-saving", phase === "saving");
  body.classList.toggle("is-saved", phase === "saved");
  body.classList.toggle("is-save-failed", Boolean(state.saveFailed));

  if (phase === "saving") {
    const spinner = document.createElement("span");
    spinner.className = "message__spinner";
    spinner.setAttribute("aria-hidden", "true");
    message.replaceChildren(spinner, document.createTextNode("正在保存…"));
    const hide = document.createElement("button");
    hide.type = "button";
    hide.textContent = "隐藏";
    hide.title = "隐藏浮条；归档仍会继续";
    hide.onclick = () => ipcRenderer.send(channel, { type: "hide" });
    message.append(hide);
    return;
  }
  if (phase === "saved") {
    message.replaceChildren(document.createTextNode("✓ 已保存"));
    const hide = document.createElement("button");
    hide.type = "button";
    hide.textContent = "隐藏";
    hide.title = "隐藏浮条";
    hide.onclick = () => ipcRenderer.send(channel, { type: "hide" });
    message.append(hide);
    return;
  }
  if (state.saveFailed) {
    const label = document.createElement("span");
    label.textContent = "保存失败";
    message.replaceChildren(label);
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "打开会议";
    button.onclick = () => ipcRenderer.send(channel, { type: "open" });
    const hide = document.createElement("button");
    hide.type = "button";
    hide.textContent = "隐藏";
    hide.title = "隐藏浮条；录音仍保存在本机，可在会议页重试归档";
    hide.onclick = () => ipcRenderer.send(channel, { type: "hide" });
    message.append(button, hide);
    return;
  }

  timer.textContent = formatDuration(state.elapsedMs);
  const warning = phase === "error" || Boolean(state.needsAttention);
  const amplitude =
    phase === "recording"
      ? Math.min(1, Math.hypot(Number(state.levels?.[0] || 0), Number(state.levels?.[1] || 0)) * 6)
      : 0;
  renderStopContent(amplitude, {
    flat: phase !== "recording",
    warning,
    paused: phase === "paused",
  });

  const paused = phase === "paused";
  if (pause.dataset.kind !== (paused ? "play" : "pause")) {
    pause.dataset.kind = paused ? "play" : "pause";
    pause.innerHTML = icon(paused ? "Play" : "Pause");
  }
  const pauseLabel = paused ? "继续录音" : "暂停录音";
  pause.setAttribute("aria-label", pauseLabel);
  pause.title = pauseLabel;
  pause.disabled = !["recording", "paused"].includes(phase);
  stop.disabled = phase === "saving";
  stop.setAttribute(
    "aria-label",
    warning
      ? `${state.needsAttention || state.error || "录音需要处理"}；结束录音`
      : "结束录音",
  );
  stop.title = warning
    ? `${state.needsAttention || state.error || "录音需要处理"}；点击结束并保存，或打开会议查看。`
    : "结束录音";
}

function setHovered(hovered) {
  body.classList.toggle("is-hovered", hovered);
  ipcRenderer.send(channel, { type: "hover", hovered });
}
envelope.addEventListener("mouseenter", () => setHovered(true));
envelope.addEventListener("mouseleave", () => setHovered(false));
document.addEventListener("visibilitychange", () => {
  if (document.hidden) setHovered(false);
});

pause.addEventListener("click", () => {
  ipcRenderer.send(channel, { type: state.phase === "paused" ? "resume" : "pause" });
});
stop.addEventListener("click", () => {
  ipcRenderer.send(channel, { type: "stop" });
});
open.addEventListener("click", () => ipcRenderer.send(channel, { type: "open" }));
captionToggle.addEventListener("click", () => {
  ipcRenderer.send(channel, { type: "captions", visible: !state.captions?.visible });
});

ipcRenderer.on(channel, (_, next) => {
  if (next?.caption) {
    onCaption(next.caption);
    return;
  }
  const changedRecording = next.recordingId !== state.recordingId;
  if (changedRecording || (next.phase !== state.phase && ["idle", "saving", "saved"].includes(next.phase))) {
    historyLines.replaceChildren();
    following = true;
    latest.hidden = true;
  }
  if (changedRecording || (state.captions.available && !next.captions.available)) {
    interim.clear();
    interimLines.replaceChildren();
  }
  captionNotice.hidden = Boolean(historyLines.childElementCount || interim.size);
  state = { ...state, ...next };
  render();
});

buildStickParams();
open.innerHTML = icon("Open");
captionToggle.innerHTML = icon("Captions");
render();
