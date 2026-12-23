"use strict";

// Let the media decoder stream compressed recordings. Decoding the entire
// file into an AudioBuffer would hold hours of uncompressed PCM in memory.
function scanImport(url, onProgress) {
  const media = new Audio();
  const rate = 4;
  let context, timer, disposed = false;

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearInterval(timer);
    media.onended = media.onerror = media.onloadedmetadata = null;
    media.pause();
    media.removeAttribute("src");
    media.load();
    if (context) void context.close();
  }

  async function start() {
    const duration = media.duration;
    if (!Number.isFinite(duration) || duration <= 0) return dispose();
    context = new AudioContext({ sampleRate: 24000 });
    const meter = context.createAnalyser();
    meter.fftSize = 32768;
    const mute = context.createGain();
    mute.gain.value = 0;
    context.createMediaElementSource(media).connect(meter).connect(mute).connect(context.destination);
    const samples = new Float32Array(meter.fftSize);
    const count = Math.min(3000, Math.ceil(duration * 10));
    const points = Array.from({ length: count }, () => [0, 0]);
    const peaks = { version: 1, channels: 1, duration, points };
    let last = 0, complete = true, rendered = 0;
    function read(final) {
      if (disposed) return;
      const end = media.currentTime;
      const frames = Math.round((end - last) * context.sampleRate / rate);
      if (frames > samples.length) complete = false;
      if (frames > 0) {
        meter.getFloatTimeDomainData(samples);
        for (let i = Math.max(0, samples.length - frames); i < samples.length; i++) {
          const time = end - (samples.length - i) * rate / context.sampleRate;
          const index = Math.max(0, Math.min(count - 1, Math.floor(time * count / duration)));
          points[index][0] = Math.max(points[index][0], Math.abs(samples[i]));
        }
        last = end;
      }
      if (final || end - rendered >= 2) {
        rendered = end;
        onProgress(peaks, final && complete && end >= duration && points.some(([level]) => level > 0));
      }
      if (final) dispose();
    }

    media.preservesPitch = false;
    media.playbackRate = rate;
    await context.resume();
    if (disposed) return;
    media.onended = () => read(true);
    timer = setInterval(() => read(false), 100);
    await media.play();
  }
  media.onerror = dispose;
  media.onloadedmetadata = () => void start().catch(dispose);
  media.src = url;
  return dispose;
}

module.exports = { scanImport };
