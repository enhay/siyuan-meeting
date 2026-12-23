"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { createInterface } = require("node:readline");

function um10sDeviceId(devices) {
  const matches = devices.filter(({ deviceId, label }) =>
    deviceId && deviceId !== "default" && deviceId !== "communications" && /\bUM10S\b/i.test(label));
  if (matches.length > 1) throw new Error("检测到多支 UM10S，请只连接一支");
  if (!matches.length) {
    if (devices.some((device) => !device.label)) throw new Error("未获取到麦克风名称，请刷新录音设备");
    throw new Error("录音设备中未找到 UM10S，请检查连接");
  }
  return matches[0].deviceId;
}

function listenUM10S(plugin, onError) {
  const executable = process.platform === "win32" ? "um10s.exe" : "um10s";
  const binary = path.join(window.siyuan.config.system.dataDir, "plugins", plugin.name, "capture", executable);
  if (!fs.existsSync(binary)) return;
  const child = spawn(binary, [], { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout });
  const controller = plugin.controller;
  let waiting = false;
  let closed = false;

  function close() {
    closed = true;
    lines.close();
    child.stdin.end();
  }
  function failed() {
    if (closed) return;
    close();
    onError("UM10S 按键监听失败");
  }
  child.once("error", failed);
  child.stdin.on("error", failed);
  child.once("exit", failed);
  lines.on("line", (line) => {
    if (closed) return;
    if (line === "error" || line === "disconnected") {
      if (waiting || line === "error") onError("请检查 UM10S 连接");
      waiting = false;
    } else if (line === "mute" || line === "unmute") {
      if (controller.isActive()) {
        void controller.execCapture(`window.meetingUM10SMute(${line === "mute"})`)
          .catch((error) => onError(error.message));
      }
    } else if (line === "double" && !waiting) {
      const { phase } = controller.state;
      if (phase === "recording" || phase === "paused") {
        void controller.stop().catch((error) => onError(error.message));
      } else if (!controller.isBusy()) {
        waiting = true;
        child.stdin.write("u");
      }
    } else if (line === "unmuted" && waiting) {
      waiting = false;
      void controller.startRecording({ fromUM10S: true }).catch((error) => {
        if (!closed) onError(error.message);
      });
    }
  });
  return close;
}

module.exports = { listenUM10S, um10sDeviceId };
