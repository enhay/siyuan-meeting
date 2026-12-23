const {AlwaveCanvasRenderer, createSpectrumAnalyzer} = require("./vendor/alwave");
// A media element can only be attached to one Web Audio source during its lifetime.
function playbackMeter(audio, onReady) {
    const win = audio.ownerDocument.defaultView;
    let context, meter, mix, centered = false, disposed = false;
    async function start() {
        if (disposed || !win.AudioContext) return;
        try {
            context ??= new win.AudioContext();
            await context.resume();
            if (disposed || meter) return;
            const next = context.createAnalyser();
            next.fftSize = 2048;
            next.connect(context.destination);
            mix = context.createGain();
            mix.channelCount = 1;
            mix.channelInterpretation = 'speakers';
            mix.channelCountMode = centered ? 'explicit' : 'max';
            mix.connect(next);
            context.createMediaElementSource(audio).connect(mix);
            meter = next;
            onReady?.();
        } catch {
            // The native player still handles playback when analysis is unavailable.
        }
    }
    audio.addEventListener('play', start);
    if (!audio.paused) void start();
    return {
        center(enabled) {
            centered = enabled;
            if (mix) mix.channelCountMode = enabled ? 'explicit' : 'max';
        },
        read: () => audio.paused || audio.ended || audio.readyState < 3 ? null : meter,
        dispose() {
            disposed = true;
            audio.removeEventListener('play', start);
            if (context && context.state !== 'closed') void context.close();
        }
    };
}

function observeTheme(element, callback) {
    const doc = element.ownerDocument;
    const observer = new doc.defaultView.MutationObserver(callback);
    observer.observe(doc.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme-mode', 'data-light-theme', 'data-dark-theme']
    });
    const onLoad = event => {
        if (event.target.rel === 'stylesheet') callback();
    };
    doc.head.addEventListener('load', onLoad, true);
    return () => {
        observer.disconnect();
        doc.head.removeEventListener('load', onLoad, true);
    };
}

function spectrum(canvas, read, bands) {
    const win = canvas.ownerDocument.defaultView;
    const renderer = new AlwaveCanvasRenderer(canvas, { bandCount: bands, capsuleWidth: 4, capsuleSpacing: 3 });
    const zeros = Array(bands).fill(0), samples = new Float32Array(2048);
    let analyzer, rate, frame, last = 0, settle = 0;
    const reduced = win.matchMedia('(prefers-reduced-motion: reduce)');
    function draw(now) {
        frame = 0;
        const dt = Math.min((now - last) / 1000, 0.05);
        last = now;
        const meter = reduced.matches ? null : read();
        if (meter) {
            if (rate !== meter.context.sampleRate) {
                rate = meter.context.sampleRate;
                analyzer = createSpectrumAnalyzer({ bandCount: bands, sampleRate: rate });
            }
            meter.getFloatTimeDomainData(samples);
            analyzer.pushSamples(samples);
            settle = now + 900;
        }
        renderer.render(meter ? analyzer.step(dt) : zeros, dt, !!meter);
        if (meter || now < settle) frame = win.requestAnimationFrame(draw);
    }
    function wake() {
        settle = win.performance.now() + 900;
        if (!frame) frame = win.requestAnimationFrame(draw);
    }
    function resize() {
        renderer.resize();
        const pitch = Math.min(7, canvas.clientWidth / bands);
        renderer.capsuleWidth = pitch * 4 / 7;
        renderer.capsuleSpacing = pitch * 3 / 7;
        refreshColor();
    }
    function refreshColor() {
        renderer.setColor(win.getComputedStyle(canvas).color);
        if (read() || frame) wake();
        else renderer.render(zeros, 1 / 60, false);
    }
    const observer = new win.ResizeObserver(resize);
    observer.observe(canvas);
    const stopTheme = observeTheme(canvas, refreshColor);
    reduced.addEventListener('change', wake);
    resize();
    return { wake, dispose() {
        observer.disconnect();
        stopTheme();
        reduced.removeEventListener('change', wake);
        win.cancelAnimationFrame(frame);
    }};
}

module.exports = { observeTheme, playbackMeter, spectrum };
