"use strict";

// The service accepts audio at its original rate. Keep at most one allowed
// packet-gap worth of unsent audio; longer outages are repaired from the WAV.
const PACKET_MS = 200;
const BUFFER_MS = 6000;
const RECONNECT_BUFFER_MS = 2000;
const CATCHUP_THRESHOLD_MS = 2000;
const CATCHUP_FACTOR = 0.8;
const FINISH_MS = 3000;
// Final sentences reach the meeting document in batches; captions are live.
const FLUSH_MS = 10000;
// Account-level rejections do not recover within one recording segment.
const TENCENT_ACCOUNT_ERRORS = {
  4002: "腾讯云验证未通过，实时转写没有进行；录音仍在保存，请检查插件设置中的配置和电脑时间。",
  4003: "腾讯云实时语音识别尚未开通，实时转写没有进行；录音仍在保存，结束后可以补齐转写。",
  4004: "腾讯云实时转写额度已用完，实时转写没有进行；录音仍在保存，结束后可以补齐转写。",
  4005: "腾讯云账户已欠费，实时转写没有进行；录音仍在保存，结束后可以补齐转写。",
};
const TEMPORARY_ERROR = "实时转写暂时不可用，录音仍在保存；结束后可以补齐转写。";

function mergeGaps(gaps) {
  const result = [];
  for (const gap of gaps.filter((item) => item.endMs > item.startMs)
    .sort((a, b) => a.channel - b.channel || a.startMs - b.startMs)) {
    const last = result[result.length - 1];
    if (last && last.channel === gap.channel && gap.startMs <= last.endMs + 0.1) {
      last.endMs = Math.max(last.endMs, gap.endMs);
    } else result.push({ ...gap });
  }
  return result;
}

class RealtimeChannel {
  constructor(owner, channel) {
    this.owner = owner;
    this.channel = channel;
    this.queue = [];
    this.socket = null;
    this.connecting = false;
    this.ready = false;
    this.closed = false;
    this.rejected = false;
    this.ending = false;
    this.sentEnd = 0;
    this.confirmedEnd = 0;
    this.base = null;
    this.buffered = new Map();
    this.retryAt = 0;
    this.nextSendAt = 0;
    this.timer = setInterval(() => this.tick(), 20);
  }

  trimQueue(limitMs) {
    let dropped = false;
    while (this.queue.length && this.queue[this.queue.length - 1].endMs - this.queue[0].startMs > limitMs) {
      const first = this.queue.shift();
      this.owner.gap(first.startMs, first.endMs, this.channel);
      dropped = true;
    }
    return dropped;
  }

  push(packet) {
    this.queue.push(packet);
    const dropped = this.trimQueue(BUFFER_MS);
    if (dropped && this.base !== null) {
      this.owner.diagnostic({ event: "buffer-overflow" });
      this.disconnect();
      this.trimQueue(RECONNECT_BUFFER_MS);
    }
    void this.tick();
  }

  async connect() {
    if (this.connecting || this.closed || this.socket || !this.queue.length) return;
    this.connecting = true;
    try {
      this.trimQueue(RECONNECT_BUFFER_MS);
      const url = await this.owner.requestUrl(this.channel);
      if (this.closed || this.ending && !this.queue.length) return;
      const socket = new this.owner.WebSocket(url);
      this.socket = socket;
      this.ready = false;
      this.base = null;
      this.lastIndex = -1;
      socket.onmessage = (event) => {
        if (this.socket !== socket) return;
        try {
          const { code, sentences, final } = JSON.parse(event.data);
          if (!Number.isInteger(code)) throw new Error("invalid status");
          if (code !== 0) {
            this.owner.diagnostic({ event: "service-error", serviceCode: code });
            this.rejected = Object.hasOwn(TENCENT_ACCOUNT_ERRORS, code);
            this.disconnect();
            this.owner.notice(TENCENT_ACCOUNT_ERRORS[code] || TEMPORARY_ERROR);
            return;
          }
          if (this.ready && sentences == null && final !== 1) throw new Error("missing sentences");
          if (!this.ready) {
            this.ready = true;
            this.owner.diagnostic({ event: "connected" });
            this.owner.error = "";
            this.owner.report();
          }
          if (sentences != null) {
            if (!Array.isArray(sentences.sentence_list) || this.base === null) throw new Error("invalid sentences");
            for (const sentence of sentences.sentence_list) this.receiveSentence(sentence);
          }
          if (final === 1) {
            this.confirmedEnd = this.sentEnd;
            this.disconnect(false);
            this.finishResolve?.();
          }
        } catch (error) {
          this.owner.diagnostic({ event: error instanceof RangeError ? "invalid-timestamp" : "invalid-response" });
          this.disconnect();
          this.owner.notice("实时转写返回内容无法读取。");
        }
      };
      socket.onerror = () => {
        if (this.socket !== socket) return;
        this.owner.diagnostic({ event: "socket-error", ready: this.ready });
        this.disconnect();
        this.owner.notice("实时转写连接中断。");
      };
      socket.onclose = (event) => {
        if (this.socket === socket) {
          this.owner.diagnostic({ event: "socket-close", ready: this.ready, closeCode: event.code, clean: event.wasClean });
          this.disconnect();
          this.owner.notice("实时转写连接中断。");
        }
      };
      // A connection that never completes the service handshake must not hold
      // the bounded audio queue forever.
      this.handshakeTimer = setTimeout(() => {
        if (this.socket === socket && !this.ready) {
          this.owner.diagnostic({ event: "handshake-timeout" });
          this.disconnect();
          this.owner.notice("实时转写连接未能建立。");
        }
      }, BUFFER_MS);
    } catch {
      this.owner.diagnostic({ event: "connection-setup-failed" });
      this.owner.notice("实时转写连接失败。");
      this.retryAt = Date.now() + 1000;
    } finally {
      this.connecting = false;
    }
  }

  receiveSentence({ sentence_id: id, sentence_type: type, sentence, speaker_id: speaker, start_time: start, end_time: end }) {
    if (!Number.isSafeInteger(id) || id < 0 || ![0, 1].includes(type) || typeof sentence !== "string" ||
        !Number.isInteger(speaker) || speaker < -1 || speaker > 9) throw new Error("invalid sentence");
    const label = speaker === -1 ? "" : `说话人 ${speaker + 1}`;
    // V2 may resend confirmed sentences when speaker clustering catches up.
    // Only amend unsaved segments, never a block the user may have edited.
    if (id <= this.lastIndex) {
      const segment = this.buffered.get(id);
      if (segment && type === 1 && speaker !== -1) {
        segment.speaker = speaker;
        segment.speakerLabel = label;
      }
      return;
    }
    const text = sentence.trim();
    if (type === 1) {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start ||
          start > this.sentEnd - this.base || end > this.sentEnd - this.base + 1000) throw new RangeError("invalid timestamp");
      this.lastIndex = id;
      const endMs = Math.min(this.sentEnd, this.base + end);
      this.confirmedEnd = Math.max(this.confirmedEnd, endMs);
      if (text) {
        const segment = { startMs: this.base + start, endMs, speaker: Math.max(0, speaker),
          channel: this.channel, speakerLabel: label || "说话人", text };
        this.buffered.set(id, segment);
        this.owner.sentences.push(segment);
      }
    }
    this.owner.caption({ channel: this.channel, label, text, final: type === 1 });
  }

  disconnect(unconfirmed = true) {
    this.buffered.clear();
    clearTimeout(this.handshakeTimer);
    if (unconfirmed && this.base !== null) this.owner.gap(this.confirmedEnd, this.sentEnd, this.channel);
    const socket = this.socket;
    this.socket = null;
    this.ready = false;
    this.base = null;
    this.nextSendAt = 0;
    this.retryAt = Date.now() + 1000;
    if (socket) {
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try { socket.close(); } catch { /* already closed */ }
    }
  }

  async tick() {
    const now = Date.now();
    if (this.closed || now < this.nextSendAt) return;
    if (!this.socket) {
      if (!this.rejected && now >= this.retryAt) void this.connect();
      return;
    }
    if (!this.ready || this.socket.readyState !== 1 || !this.queue.length || this.socket.bufferedAmount) return;
    const packet = this.queue.shift();
    if (this.base === null) {
      this.base = packet.startMs;
      this.sentEnd = packet.startMs;
      this.confirmedEnd = packet.startMs;
    }
    if (Math.abs(packet.startMs - this.sentEnd) > 0.1) {
      this.queue.unshift(packet);
      this.disconnect();
      return;
    }
    try {
      this.socket.send(packet.data);
      this.sentEnd = packet.endMs;
      const duration = packet.endMs - packet.startMs;
      const queuedMs = this.queue.length
        ? this.queue[this.queue.length - 1].endMs - this.queue[0].startMs
        : 0;
      const pace = queuedMs > CATCHUP_THRESHOLD_MS ? duration * CATCHUP_FACTOR : duration;
      this.nextSendAt = !this.nextSendAt || now - this.nextSendAt > PACKET_MS * 2
        ? now + pace
        : this.nextSendAt + pace;
    } catch {
      this.owner.diagnostic({ event: "audio-send-failed" });
      this.queue.unshift(packet);
      this.disconnect();
    }
  }

  pending() {
    const gaps = [];
    if (this.base !== null && this.sentEnd > this.confirmedEnd) {
      gaps.push({ startMs: this.confirmedEnd, endMs: this.sentEnd, channel: this.channel });
    }
    if (this.queue.length) gaps.push({
      startMs: this.queue[0].startMs,
      endMs: this.queue[this.queue.length - 1].endMs,
      channel: this.channel,
    });
    return gaps;
  }

  async finish() {
    this.ending = true;
    const deadline = Date.now() + BUFFER_MS;
    while (this.queue.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    this.closed = true;
    clearInterval(this.timer);
    if (this.socket?.readyState === 1 && this.ready && this.base !== null) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, FINISH_MS);
        this.finishResolve = () => { clearTimeout(timer); resolve(); };
        try { this.socket.send(JSON.stringify({ type: "end" })); } catch { this.finishResolve(); }
      });
    }
    for (const gap of this.pending()) this.owner.gap(gap.startMs, gap.endMs, gap.channel);
    this.queue = [];
    this.disconnect();
    this.finishResolve = null;
  }

  abort() {
    this.closed = true;
    clearInterval(this.timer);
    for (const gap of this.pending()) this.owner.gap(gap.startMs, gap.endMs, gap.channel);
    this.queue = [];
    this.disconnect();
    this.finishResolve?.();
  }
}

class RealtimeTranscriber {
  constructor({ sampleRate, channels, enabled, configured, requestUrl, emit, caption = () => {}, diagnostic = () => {},
    WebSocket: Socket = globalThis.WebSocket }) {
    this.diagnostic = diagnostic;
    this.sampleRate = sampleRate;
    this.sourceChannels = channels;
    this.channels = 1;
    this.enabled = enabled;
    this.configured = configured;
    this.requestUrl = requestUrl;
    this.emit = emit;
    this.caption = caption;
    this.WebSocket = Socket;
    this.gaps = [];
    this.sentences = [];
    this.error = enabled && !configured ? "尚未配置转写服务，本段未进行实时转写。" : "";
    this.lastReport = 0;
    this.reported = "";
    this.finished = false;
    this.resume();
  }

  resume() {
    this.connections = this.enabled && this.configured
      ? Array.from({ length: this.channels }, (_, channel) => new RealtimeChannel(this, channel)) : [];
  }

  gap(startMs, endMs, channel) {
    if (endMs > startMs) this.gaps = mergeGaps([...this.gaps, { startMs, endMs, channel }]);
  }

  notice(error) {
    if (error === this.error) return;
    this.error = error;
    this.report();
  }

  snapshotGaps() {
    return mergeGaps([...this.gaps, ...this.connections.flatMap((connection) => connection.pending())]);
  }

  report(final = false) {
    this.lastReport = Date.now();
    const gaps = this.snapshotGaps();
    const update = {
      gaps,
      connected: this.connections.length > 0 && this.connections.every((connection) => connection.ready),
      status: !this.enabled ? "none"
        : !this.configured ? "incomplete"
          : final ? (!gaps.length ? "done" : "incomplete") : "recording",
      error: this.error,
      configurationRequired: this.enabled && !this.configured,
      final,
    };
    const reported = JSON.stringify(update);
    if (!final && !this.sentences.length && reported === this.reported) return;
    this.reported = reported;
    for (const connection of this.connections) connection.buffered.clear();
    this.emit({ segments: this.sentences.splice(0), ...update });
  }

  push(samples, startMs) {
    const frames = samples.length / this.sourceChannels;
    const endMs = startMs + frames / this.sampleRate * 1000;
    if (!this.enabled) return;
    if (!this.configured) {
      for (let channel = 0; channel < this.channels; channel++) this.gap(startMs, endMs, channel);
    } else {
      const packetFrames = Math.round(this.sampleRate * PACKET_MS / 1000);
      for (let offset = 0; offset < frames; offset += packetFrames) {
        const count = Math.min(packetFrames, frames - offset);
        for (let channel = 0; channel < this.channels; channel++) {
          const data = new ArrayBuffer(count * 2);
          const view = new DataView(data);
          for (let i = 0; i < count; i++) {
            const frame = (offset + i) * this.sourceChannels;
            const mixed = this.sourceChannels === 2 ? (samples[frame] + samples[frame + 1]) / 2 : samples[frame];
            const sample = Math.max(-1, Math.min(1, mixed));
            view.setInt16(i * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
          }
          this.connections[channel]?.push({
            data,
            startMs: startMs + offset / this.sampleRate * 1000,
            endMs: startMs + (offset + count) / this.sampleRate * 1000,
          });
        }
      }
    }
    if (Date.now() - this.lastReport >= FLUSH_MS) this.report();
  }

  async pause() {
    await Promise.all(this.connections.map((connection) => connection.finish()));
    this.connections = [];
    this.report();
  }

  async finish() {
    await this.pause();
    this.finished = true;
    this.report(true);
  }

  abort() {
    if (this.finished) return;
    this.finished = true;
    if (this.enabled) {
      this.configured = false;
      this.error = this.error || "实时转写已中断。";
    }
    for (const connection of this.connections) connection.abort();
    this.connections = [];
    this.report(true);
  }
}

module.exports = { RealtimeTranscriber, mergeGaps };
