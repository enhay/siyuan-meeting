/* kmgcc/apple-like-waves @ bfb460c547edf4c07037bedb9ef6c46e5ab801db
MIT License

Copyright (c) 2026 apple-like-waves contributors

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
*/
Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
//#region ../../../../../private/tmp/alwave-review.6WvXZP/web/packages/core/src/band-layout.js
var BandLayout = class BandLayout {
	edges;
	parent;
	binWidth;
	static defaultBaseEdges = [
		20,
		81,
		170,
		527,
		1500,
		4500,
		1e4
	];
	constructor(edges, parent, binWidth = 0) {
		this.edges = edges;
		this.parent = parent ?? Array.from({ length: Math.max(0, edges.length - 1) }, (_, i) => i);
		this.binWidth = binWidth;
	}
	get count() {
		return Math.max(0, this.edges.length - 1);
	}
	get centres() {
		const res = new Array(this.count);
		for (let i = 0; i < this.count; i++) res[i] = Math.sqrt(this.edges[i] * this.edges[i + 1]);
		return res;
	}
	get widths() {
		const res = new Array(this.count);
		for (let i = 0; i < this.count; i++) res[i] = this.edges[i + 1] - this.edges[i];
		return res;
	}
	get octaves() {
		const res = new Array(this.count);
		for (let i = 0; i < this.count; i++) res[i] = Math.log2(this.edges[i + 1] / this.edges[i]);
		return res;
	}
	get densityScale() {
		const res = new Array(this.count);
		const defaultBase = BandLayout.defaultBaseEdges;
		for (let i = 0; i < this.count; i++) {
			const p = Math.min(Math.max(this.parent[i], 0), 5);
			if (this.binWidth <= 0) {
				const pw = defaultBase[p + 1] - defaultBase[p];
				res[i] = pw / this.widths[i];
			} else {
				const selfBins = this.binCount(this.edges[i], this.edges[i + 1]);
				const parentLo = p === 0 ? this.edges[0] : defaultBase[p];
				const parentBins = this.binCount(parentLo, defaultBase[p + 1]);
				res[i] = parentBins / selfBins;
			}
		}
		return res;
	}
	binCount(lo, hi) {
		if (this.binWidth <= 0) return 1;
		const first = Math.ceil(lo / this.binWidth);
		const last = Math.ceil(hi / this.binWidth);
		return Math.max(1, last - first);
	}
	static smoothCal(v, f, baseEdges = BandLayout.defaultBaseEdges) {
		if (v.length < 6) return v[0] ?? 0;
		const anchors = new Array(6);
		for (let i = 0; i < 6; i++) anchors[i] = Math.log2(Math.sqrt(baseEdges[i] * baseEdges[i + 1]));
		const x = Math.log2(Math.max(f, 1e-9));
		if (x <= anchors[0]) return v[0];
		if (x >= anchors[5]) return v[5];
		for (let i = 0; i < 5; i++) if (x < anchors[i + 1]) {
			const t = (x - anchors[i]) / (anchors[i + 1] - anchors[i]);
			const s = t * t * (3 - 2 * t);
			return v[i] + (v[i + 1] - v[i]) * s;
		}
		return v[5];
	}
	static make(n, binWidth, baseEdges = BandLayout.defaultBaseEdges, lowEdge = 40) {
		const base = Array.from(baseEdges);
		if (n <= 6) return new BandLayout(base, Array.from({ length: Math.max(0, base.length - 1) }, (_, i) => i), binWidth);
		const lo0 = Math.min(Math.max(lowEdge, 20), base[1] * .9);
		const lows = Array.from({ length: 6 }, (_, i) => i === 0 ? lo0 : base[i]);
		const firstBin = (p) => Math.ceil(lows[p] / binWidth - 1e-9);
		const lastBin = (p) => Math.ceil(base[p + 1] / binWidth - 1e-9);
		const avail = Array.from({ length: 6 }, (_, p) => Math.max(1, lastBin(p) - firstBin(p)));
		const oct = Array.from({ length: 6 }, (_, p) => Math.log2(base[p + 1] / lows[p]));
		const totalOct = oct.reduce((a, b) => a + b, 0);
		const ideal = oct.map((o) => n * o / totalOct);
		const alloc = Array.from({ length: 6 }, (_, p) => Math.min(Math.max(1, Math.floor(ideal[p])), avail[p]));
		const carry = Array.from({ length: 6 }, (_, p) => ideal[p] - Math.floor(ideal[p]));
		let delta = n - alloc.reduce((a, b) => a + b, 0);
		while (delta > 0) {
			let bestCandidate = -1;
			let maxCarry = -Infinity;
			for (let p = 0; p < 6; p++) if (alloc[p] < avail[p] && carry[p] > maxCarry) {
				maxCarry = carry[p];
				bestCandidate = p;
			}
			if (bestCandidate === -1) break;
			alloc[bestCandidate] += 1;
			carry[bestCandidate] -= 1;
			delta -= 1;
		}
		while (delta < 0) {
			let bestCandidate = -1;
			let minCarry = Infinity;
			for (let p = 0; p < 6; p++) if (alloc[p] > 1 && carry[p] < minCarry) {
				minCarry = carry[p];
				bestCandidate = p;
			}
			if (bestCandidate === -1) break;
			alloc[bestCandidate] -= 1;
			carry[bestCandidate] += 1;
			delta += 1;
		}
		while (delta > 0) {
			let bestCandidate = -1;
			let minRatio = Infinity;
			for (let p = 0; p < 6; p++) {
				const ratio = oct[p] / alloc[p];
				if (ratio < minRatio) {
					minRatio = ratio;
					bestCandidate = p;
				}
			}
			if (bestCandidate === -1) break;
			alloc[bestCandidate] += 1;
			delta -= 1;
		}
		const edges = [];
		const parent = [];
		for (let p = 0; p < 6; p++) {
			const lo = lows[p];
			const hi = base[p + 1];
			const b0 = firstBin(p);
			const b1 = lastBin(p);
			const m = Math.max(1, Math.min(alloc[p], Math.max(1, b1 - b0)));
			const bounds = [b0];
			for (let j = 1; j < m; j++) {
				const hz = lo * Math.pow(hi / lo, j / m);
				let b = Math.ceil(hz / binWidth - 1e-9);
				const lastBound = bounds[bounds.length - 1] ?? b0;
				b = Math.max(b, lastBound + 1);
				b = Math.min(b, b1 - (m - j));
				bounds.push(b);
			}
			bounds.push(b1);
			for (let j = 0; j < m; j++) {
				const e = j === 0 ? lo : bounds[j] * binWidth;
				edges.push(Math.min(Math.max(e, lo), hi));
				parent.push(p);
			}
		}
		edges.push(base[6]);
		return new BandLayout(edges, parent, binWidth);
	}
	isWholeParentBand(index, baseEdges = BandLayout.defaultBaseEdges) {
		if (index >= this.parent.length) return false;
		const p = Math.min(Math.max(this.parent[index], 0), 5);
		return Math.abs(this.edges[index] - baseEdges[p]) < .01 && Math.abs(this.edges[index + 1] - baseEdges[p + 1]) < .01;
	}
};
//#endregion
//#region ../../../../../private/tmp/alwave-review.6WvXZP/web/packages/core/src/fft.js
var RealFFT = class {
	fftSize;
	halfSize;
	window;
	bitRev;
	cosTable;
	sinTable;
	real;
	imag;
	mags;
	magScale;
	constructor(fftSize = 2048) {
		if (fftSize < 2 || (fftSize & fftSize - 1) !== 0) throw new Error(`fftSize must be a power of 2 >= 2, got ${fftSize}`);
		this.fftSize = fftSize;
		this.halfSize = fftSize / 2;
		this.magScale = Math.fround(1 / this.halfSize);
		this.window = new Float32Array(fftSize);
		for (let i = 0; i < fftSize; i++) this.window[i] = Math.fround(.5 - .5 * Math.cos(2 * Math.PI * i / fftSize));
		const bits = Math.round(Math.log2(fftSize));
		this.bitRev = new Int32Array(fftSize);
		for (let i = 0; i < fftSize; i++) {
			let rev = 0;
			for (let b = 0; b < bits; b++) rev = rev << 1 | i >> b & 1;
			this.bitRev[i] = rev;
		}
		this.cosTable = new Float32Array(fftSize);
		this.sinTable = new Float32Array(fftSize);
		for (let i = 0; i < fftSize; i++) {
			const angle = -2 * Math.PI * i / fftSize;
			this.cosTable[i] = Math.fround(Math.cos(angle));
			this.sinTable[i] = Math.fround(Math.sin(angle));
		}
		this.real = new Float32Array(fftSize);
		this.imag = new Float32Array(fftSize);
		this.mags = new Float32Array(this.halfSize);
	}
	computeMagnitudes(samples) {
		if (samples.length < this.fftSize) return /* @__PURE__ */ new Float32Array(0);
		const n = this.fftSize;
		const real = this.real;
		const imag = this.imag;
		const win = this.window;
		const bitRev = this.bitRev;
		const cosTable = this.cosTable;
		const sinTable = this.sinTable;
		for (let i = 0; i < n; i++) {
			const j = bitRev[i];
			real[j] = Math.fround(samples[i] * win[i]);
			imag[j] = 0;
		}
		for (let m = 2; m <= n; m <<= 1) {
			const m2 = m >> 1;
			const step = n / m;
			for (let j = 0; j < m2; j++) {
				const k = j * step;
				const wr = cosTable[k];
				const wi = sinTable[k];
				for (let i = j; i < n; i += m) {
					const idx2 = i + m2;
					const tr = Math.fround(Math.fround(wr * real[idx2]) - Math.fround(wi * imag[idx2]));
					const ti = Math.fround(Math.fround(wr * imag[idx2]) + Math.fround(wi * real[idx2]));
					real[idx2] = Math.fround(real[i] - tr);
					imag[idx2] = Math.fround(imag[i] - ti);
					real[i] = Math.fround(real[i] + tr);
					imag[i] = Math.fround(imag[i] + ti);
				}
			}
		}
		const half = this.halfSize;
		const scale = this.magScale;
		const dcNyquist = Math.fround(2 * Math.fround(Math.hypot(real[0], real[half])));
		this.mags[0] = Math.fround(dcNyquist * scale);
		for (let k = 1; k < half; k++) {
			const mag = Math.fround(2 * Math.fround(Math.hypot(real[k], imag[k])));
			this.mags[k] = Math.fround(mag * scale);
		}
		return this.mags;
	}
	static bands(mags, binWidth, layout, cleanAssignment = false) {
		const count = layout.count;
		if (count <= 0 || mags.length === 0) return [];
		const kFactor = 2 * Math.sqrt(8 / 3);
		const row = new Array(count).fill(0);
		let band = 0;
		for (let k = 0; k < mags.length; k++) {
			const f = k * binWidth;
			const m = mags[k];
			if (cleanAssignment) {
				if (f < layout.edges[0] || f >= layout.edges[count]) continue;
				while (band + 1 < count && f >= layout.edges[band + 1]) band++;
				row[band] += m;
				continue;
			}
			const lo = layout.edges[band];
			const hi = layout.edges[band + 1];
			if (f < lo || f > hi) {
				if (band + 1 < count && f >= hi) while (band + 1 < count && f >= layout.edges[band + 1]) band++;
				row[band] += m / (hi - lo);
			} else row[band] += m;
		}
		for (let b = 0; b < count; b++) row[b] *= kFactor;
		return row;
	}
};
//#endregion
//#region ../../../../../private/tmp/alwave-review.6WvXZP/web/packages/core/src/ring-buffer.js
var RingBuffer = class {
	buffer;
	capacity;
	writeIndex = 0;
	filled = 0;
	constructor(capacity = 2048) {
		this.capacity = capacity;
		this.buffer = new Float32Array(capacity);
	}
	push(samples) {
		const len = samples.length;
		if (len === 0) return;
		if (len >= this.capacity) {
			const start = len - this.capacity;
			for (let i = 0; i < this.capacity; i++) this.buffer[i] = samples[start + i];
			this.writeIndex = 0;
			this.filled = this.capacity;
			return;
		}
		let srcOffset = 0;
		let remaining = len;
		while (remaining > 0) {
			const chunk = Math.min(remaining, this.capacity - this.writeIndex);
			for (let i = 0; i < chunk; i++) this.buffer[this.writeIndex + i] = samples[srcOffset + i];
			this.writeIndex = (this.writeIndex + chunk) % this.capacity;
			srcOffset += chunk;
			remaining -= chunk;
		}
		this.filled = Math.min(this.capacity, this.filled + len);
	}
	getLatest(out) {
		if (out.length !== this.capacity) throw new Error(`Output buffer length (${out.length}) must match capacity (${this.capacity})`);
		if (this.filled < this.capacity) {
			out.fill(0);
			const start = (this.writeIndex - this.filled + this.capacity) % this.capacity;
			const targetStart = this.capacity - this.filled;
			for (let i = 0; i < this.filled; i++) out[targetStart + i] = this.buffer[(start + i) % this.capacity];
			return false;
		}
		const start = this.writeIndex;
		const firstChunk = this.capacity - start;
		for (let i = 0; i < firstChunk; i++) out[i] = this.buffer[start + i];
		for (let i = 0; i < start; i++) out[firstChunk + i] = this.buffer[i];
		return true;
	}
	reset() {
		this.buffer.fill(0);
		this.writeIndex = 0;
		this.filled = 0;
	}
};
//#endregion
//#region ../../../../../private/tmp/alwave-review.6WvXZP/web/packages/core/src/spectrum-chain.js
var SpectrumChain = class {
	bandCount;
	layout;
	gain;
	exponent;
	punch;
	history;
	slow;
	output;
	constructor(bandCount, layout, profile) {
		this.bandCount = bandCount;
		this.layout = layout;
		const centres = layout.centres;
		this.gain = centres.map((f) => BandLayout.smoothCal(profile.gains, f, profile.baseEdges));
		this.exponent = centres.map((f) => BandLayout.smoothCal(profile.exponents, f, profile.baseEdges));
		this.punch = centres.map((f) => BandLayout.smoothCal(profile.punch, f, profile.baseEdges));
		const n = Math.max(1, layout.count);
		this.history = [
			new Array(n).fill(0),
			new Array(n).fill(0),
			new Array(n).fill(0)
		];
		this.slow = new Array(n).fill(0);
		this.output = new Array(n).fill(0);
	}
	updateProfile(profile) {
		const centres = this.layout.centres;
		this.gain = centres.map((f) => BandLayout.smoothCal(profile.gains, f, profile.baseEdges));
		this.exponent = centres.map((f) => BandLayout.smoothCal(profile.exponents, f, profile.baseEdges));
		this.punch = centres.map((f) => BandLayout.smoothCal(profile.punch, f, profile.baseEdges));
	}
	step(acc, dt, reactivity, noiseGateScale, profile) {
		const n = this.output.length;
		if (n === 0) return [];
		const value = new Array(n);
		for (let i = 0; i < n; i++) {
			const raw = (i < acc.length ? acc[i] : 0) * this.gain[i];
			value[i] = Math.min(1, Math.max(0, Math.pow(Math.max(0, raw), this.exponent[i])));
		}
		const alpha = 1 - Math.exp(-Math.max(.001, Math.min(.2, dt)) / Math.max(1e-6, profile.slowTau));
		for (let i = 0; i < n; i++) this.slow[i] += (value[i] - this.slow[i]) * alpha;
		const smoothed = new Array(n).fill(0);
		for (let k = 0; k < profile.referenceKernel.length; k++) {
			const weight = profile.referenceKernel[k];
			const src = this.history[Math.min(k, 2)];
			for (let i = 0; i < n; i++) smoothed[i] += weight * src[i];
		}
		const low = profile.deadbandLow * Math.max(0, noiseGateScale);
		const high = profile.deadbandHigh * Math.max(0, noiseGateScale);
		for (let i = 0; i < n; i++) {
			const rise = Math.max(0, value[i] - smoothed[i]);
			const gate = Math.min(1, Math.max(0, 1 - this.slow[i] / Math.max(1e-6, profile.gateLow)));
			const amount = (this.punch[i] * gate + profile.punchBase) * Math.max(0, reactivity);
			const shape = high > low ? Math.min(1, Math.max(0, (rise - low) / (high - low))) : 1;
			this.output[i] = Math.fround(Math.min(1, Math.max(0, value[i] + amount * rise * shape)));
		}
		this.history[2] = [...this.history[1]];
		this.history[1] = [...this.history[0]];
		this.history[0] = [...value];
		return this.output;
	}
	reset() {
		const n = this.output.length;
		this.history = [
			new Array(n).fill(0),
			new Array(n).fill(0),
			new Array(n).fill(0)
		];
		this.slow = new Array(n).fill(0);
		this.output.fill(0);
	}
};
//#endregion
//#region ../../../../../private/tmp/alwave-review.6WvXZP/web/packages/core/src/tuning.js
const DEFAULT_TUNING_PROFILE = {
	version: "1.0.0",
	baseEdges: [
		20,
		81,
		170,
		527,
		1500,
		4500,
		1e4
	],
	gains: [
		.706,
		.706,
		.433,
		.433,
		.339,
		.3
	],
	exponents: [
		1.15,
		.85,
		.75,
		.85,
		.7,
		.75
	],
	punch: [
		3.45,
		2.07,
		3.45,
		11.5,
		1.38,
		1.38
	],
	referenceKernel: [
		.5,
		.3,
		.2
	],
	punchBase: 1.05,
	gateLow: .35,
	slowTau: .8,
	deadbandLow: .01,
	deadbandHigh: .06,
	multiBandLowEdge: 40,
	windowCalibration: [
		1.828,
		1.765,
		1.324,
		1.351,
		1.369,
		1.424
	],
	subBandTrim: .85,
	spring: {
		duration: .325,
		damping: .83,
		widthExpansion: .145,
		pauseDuration: .6,
		pauseDamping: 1
	}
};
//#endregion
//#region ../../../../../private/tmp/alwave-review.6WvXZP/web/packages/core/src/analyzer.js
var SpectrumAnalyzer = class {
	bandCount;
	sampleRate;
	windowSize = 2048;
	reactivity;
	noiseGateScale;
	inputGain;
	tuningProfile;
	ringBuffer;
	fft;
	layout;
	baseLayout;
	chain;
	windowBuf;
	constructor(options = {}) {
		const bandCount = Math.max(1, options.bandCount ?? 6);
		const sampleRate = Math.max(1, options.sampleRate ?? 48e3);
		const tuningProfile = options.tuningProfile ?? DEFAULT_TUNING_PROFILE;
		this.bandCount = bandCount;
		this.sampleRate = sampleRate;
		this.tuningProfile = tuningProfile;
		this.reactivity = Math.max(0, options.reactivity ?? 1);
		this.noiseGateScale = Math.max(0, options.noiseGateScale ?? 1);
		this.inputGain = Math.max(0, options.inputGain ?? 1);
		this.ringBuffer = new RingBuffer(2048);
		this.fft = new RealFFT(2048);
		this.windowBuf = /* @__PURE__ */ new Float32Array(2048);
		const binWidth = this.sampleRate / 2048;
		this.baseLayout = new BandLayout(Array.from(tuningProfile.baseEdges), Array.from({ length: Math.max(0, tuningProfile.baseEdges.length - 1) }, (_, i) => i), binWidth);
		this.layout = BandLayout.make(bandCount, binWidth, tuningProfile.baseEdges, tuningProfile.multiBandLowEdge);
		this.chain = new SpectrumChain(bandCount, this.layout, tuningProfile);
	}
	pushSamples(pcm) {
		this.ringBuffer.push(pcm);
	}
	step(dt) {
		this.ringBuffer.getLatest(this.windowBuf);
		const mags = this.fft.computeMagnitudes(this.windowBuf);
		if (mags.length === 0) return this.chain.step(new Array(this.bandCount).fill(0), dt, this.reactivity, this.noiseGateScale, this.tuningProfile);
		const binWidth = this.sampleRate / 2048;
		const baseMags = RealFFT.bands(mags, binWidth, this.baseLayout, false);
		const coarse = new Array(Math.min(6, baseMags.length));
		for (let i = 0; i < coarse.length; i++) coarse[i] = baseMags[i] / this.tuningProfile.windowCalibration[i];
		let acc;
		if (this.bandCount <= 6) acc = coarse;
		else {
			const rows = RealFFT.bands(mags, binWidth, this.layout, true);
			const weights = this.layout.densityScale;
			acc = new Array(this.layout.count).fill(0);
			for (let i = 0; i < this.layout.count; i++) {
				const p = Math.min(Math.max(this.layout.parent[i], 0), 5);
				const scale = this.tuningProfile.windowCalibration[p];
				if (this.layout.isWholeParentBand(i, this.tuningProfile.baseEdges)) acc[i] = coarse[p];
				else acc[i] = rows[i] * weights[i] / scale * this.tuningProfile.subBandTrim;
			}
		}
		if (this.inputGain !== 1) {
			const g = Math.max(0, this.inputGain);
			for (let i = 0; i < acc.length; i++) acc[i] *= g;
		}
		return this.chain.step(acc, dt, this.reactivity, this.noiseGateScale, this.tuningProfile);
	}
	reset() {
		this.ringBuffer.reset();
		this.chain.reset();
	}
	static recommendedBandCount(width, baseline = 6, baseWidth = 168, step = 28) {
		if (width <= baseWidth || step <= 0) return baseline;
		const extra = Math.floor((width - baseWidth) / step);
		return baseline + Math.max(0, extra);
	}
};
function createSpectrumAnalyzer(options) {
	return new SpectrumAnalyzer(options);
}
//#endregion
//#region ../../../../../private/tmp/alwave-review.6WvXZP/web/packages/canvas/src/geometry.js
var CapsuleMetrics = class CapsuleMetrics {
	barWidth;
	spacing;
	minHeight;
	maxBarHeight;
	originX;
	centerY;
	cornerRadius;
	widthExpansion;
	constructor(barWidth, spacing, minHeight, maxBarHeight, originX, centerY, cornerRadius, widthExpansion = .145) {
		this.barWidth = barWidth;
		this.spacing = spacing;
		this.minHeight = minHeight;
		this.maxBarHeight = maxBarHeight;
		this.originX = originX;
		this.centerY = centerY;
		this.cornerRadius = cornerRadius;
		this.widthExpansion = widthExpansion;
	}
	static centered(boundsWidth, boundsHeight, count, capsuleWidth = 4, capsuleSpacing = 3, maxHeightRatio = .9, widthExpansion = .145) {
		const n = Math.max(1, count);
		const totalWidth = n * capsuleWidth + Math.max(0, n - 1) * capsuleSpacing;
		return new CapsuleMetrics(capsuleWidth, capsuleSpacing, capsuleWidth, boundsHeight * maxHeightRatio, (boundsWidth - totalWidth) * .5, boundsHeight * .5, capsuleWidth * .5, widthExpansion);
	}
	frame(index, normalizedHeight) {
		const value = Math.min(1, Math.max(0, normalizedHeight));
		const height = this.minHeight + (this.maxBarHeight - this.minHeight) * value;
		const width = this.barWidth * (1 + this.widthExpansion * value);
		return {
			x: this.originX + index * (this.barWidth + this.spacing) + this.barWidth * .5 - width * .5,
			y: this.centerY - height * .5,
			width,
			height,
			cornerRadius: width * .5
		};
	}
};
//#endregion
//#region ../../../../../private/tmp/alwave-review.6WvXZP/web/packages/canvas/src/spring.js
var CapsuleSpringSolver = class CapsuleSpringSolver {
	response;
	dampingFraction;
	constructor(response = .2282, dampingFraction = .83) {
		this.response = Math.max(.001, response);
		this.dampingFraction = Math.max(0, dampingFraction);
	}
	static fromDuration(duration = .325, dampingFraction = .83) {
		const omega = 8.95 / Math.max(.01, duration);
		const response = 2 * Math.PI / omega;
		return new CapsuleSpringSolver(response, dampingFraction);
	}
	static step(position, velocity, target, omega, zeta, dt) {
		if (omega <= 0 || dt <= 0) return {
			position,
			velocity
		};
		const d0 = position - target;
		const v0 = velocity;
		if (zeta < .9999) {
			const omegaD = omega * Math.sqrt(Math.max(0, 1 - zeta * zeta));
			const e = Math.exp(-zeta * omega * dt);
			const cosw = Math.cos(omegaD * dt);
			const sinw = Math.sin(omegaD * dt);
			const a = d0;
			const b = (v0 + zeta * omega * d0) / Math.max(1e-12, omegaD);
			const d = e * (a * cosw + b * sinw);
			const v = e * (-zeta * omega * (a * cosw + b * sinw) + omegaD * (-a * sinw + b * cosw));
			return {
				position: target + d,
				velocity: v
			};
		} else if (zeta <= 1.0001) {
			const e = Math.exp(-omega * dt);
			const a = d0;
			const b = v0 + omega * d0;
			const d = (a + b * dt) * e;
			const v = (b - omega * (a + b * dt)) * e;
			return {
				position: target + d,
				velocity: v
			};
		} else {
			const s = Math.sqrt(Math.max(0, zeta * zeta - 1));
			const r1 = -omega * (zeta - s);
			const r2 = -omega * (zeta + s);
			const denom = r2 - r1;
			const c2 = Math.abs(denom) > 1e-12 ? (v0 - r1 * d0) / denom : 0;
			const c1 = d0 - c2;
			const e1 = Math.exp(r1 * dt);
			const e2 = Math.exp(r2 * dt);
			const d = c1 * e1 + c2 * e2;
			const v = c1 * r1 * e1 + c2 * r2 * e2;
			return {
				position: target + d,
				velocity: v
			};
		}
	}
};
var CapsuleSpringFollower = class {
	count;
	solver;
	positions;
	velocities;
	constructor(count = 6, solver = CapsuleSpringSolver.fromDuration(.325, .83)) {
		this.count = Math.max(1, count);
		this.solver = solver;
		this.positions = new Array(this.count).fill(0);
		this.velocities = new Array(this.count).fill(0);
	}
	setCount(newCount) {
		const count = Math.max(1, newCount);
		if (count === this.count) return;
		const newPositions = new Array(count).fill(0);
		const newVelocities = new Array(count).fill(0);
		const copyLen = Math.min(count, this.count);
		for (let i = 0; i < copyLen; i++) {
			newPositions[i] = this.positions[i];
			newVelocities[i] = this.velocities[i];
		}
		this.count = count;
		this.positions = newPositions;
		this.velocities = newVelocities;
	}
	step(targets, rawDt) {
		const dt = Math.max(0, Math.min(rawDt, 1 / 30));
		if (dt <= 0) return this.positions;
		const omega = 2 * Math.PI / Math.max(.001, this.solver.response);
		const zeta = this.solver.dampingFraction;
		const maxStep = 1 / 120;
		let remaining = dt;
		while (remaining > 0) {
			const stepDt = Math.min(remaining, maxStep);
			const limit = Math.min(this.count, targets.length);
			for (let i = 0; i < limit; i++) {
				const { position, velocity } = CapsuleSpringSolver.step(this.positions[i], this.velocities[i], targets[i], omega, zeta, stepDt);
				this.positions[i] = position;
				this.velocities[i] = velocity;
			}
			remaining -= stepDt;
		}
		return this.positions;
	}
	isSettled(targets, positionEpsilon = 8e-4, velocityEpsilon = .0016) {
		const limit = Math.min(this.count, targets.length);
		for (let i = 0; i < limit; i++) {
			if (Math.abs(targets[i] - this.positions[i]) > positionEpsilon) return false;
			if (Math.abs(this.velocities[i]) > velocityEpsilon) return false;
		}
		return true;
	}
	reset(to = 0) {
		this.positions.fill(to);
		this.velocities.fill(0);
	}
};
//#endregion
//#region ../../../../../private/tmp/alwave-review.6WvXZP/web/packages/canvas/src/renderer.js
var AlwaveCanvasRenderer = class {
	canvas;
	ctx;
	bandCount;
	color;
	capsuleWidth;
	capsuleSpacing;
	widthExpansion;
	maxHeightRatio;
	dpr;
	artworkCanvas = null;
	isPlaying = true;
	playSolver;
	pauseSolver;
	follower;
	cssWidth = 0;
	cssHeight = 0;
	constructor(canvas, options = {}) {
		this.canvas = canvas;
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("Failed to acquire 2D rendering context from canvas");
		this.ctx = ctx;
		this.bandCount = Math.max(1, options.bandCount ?? 6);
		this.color = options.color ?? "#ffffff";
		this.capsuleWidth = options.capsuleWidth ?? 4;
		this.capsuleSpacing = options.capsuleSpacing ?? 3;
		this.widthExpansion = options.widthExpansion ?? .145;
		this.maxHeightRatio = options.maxHeightRatio ?? .9;
		this.dpr = options.dpr ?? (typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1);
		this.playSolver = CapsuleSpringSolver.fromDuration(options.springDuration ?? .325, options.springDamping ?? .83);
		this.pauseSolver = CapsuleSpringSolver.fromDuration(options.pauseDuration ?? .6, options.pauseDamping ?? 1);
		this.follower = new CapsuleSpringFollower(this.bandCount, this.playSolver);
		if (options.artwork) this.setArtwork(options.artwork);
		this.resize();
	}
	setPlaying(playing) {
		if (this.isPlaying !== playing) {
			this.isPlaying = playing;
			this.follower.solver = playing ? this.playSolver : this.pauseSolver;
		}
	}
	setBandCount(count) {
		const n = Math.max(1, count);
		if (n !== this.bandCount) {
			this.bandCount = n;
			this.follower.setCount(n);
		}
	}
	setSpringParameters(duration, dampingFraction) {
		const omega = 8.95 / Math.max(.01, duration);
		this.playSolver.response = 2 * Math.PI / omega;
		this.playSolver.dampingFraction = Math.max(0, dampingFraction);
		if (this.isPlaying) this.follower.solver = this.playSolver;
	}
	setPauseParameters(duration, dampingFraction) {
		const omega = 8.95 / Math.max(.01, duration);
		this.pauseSolver.response = 2 * Math.PI / omega;
		this.pauseSolver.dampingFraction = Math.max(0, dampingFraction);
		if (!this.isPlaying) this.follower.solver = this.pauseSolver;
	}
	setColor(color) {
		this.color = color;
	}
	setArtwork(source, options) {
		if (!source) {
			this.artworkCanvas = null;
			return;
		}
		if (typeof document === "undefined") {
			this.artworkCanvas = null;
			return;
		}
		const size = 96;
		const offscreen = document.createElement("canvas");
		offscreen.width = size;
		offscreen.height = size;
		const offCtx = offscreen.getContext("2d");
		if (!offCtx) {
			this.artworkCanvas = null;
			return;
		}
		let sw = 0;
		let sh = 0;
		const srcAny = source;
		if (typeof srcAny.naturalWidth === "number" && srcAny.naturalWidth > 0) {
			sw = srcAny.naturalWidth;
			sh = srcAny.naturalHeight;
		} else if (typeof srcAny.videoWidth === "number" && srcAny.videoWidth > 0) {
			sw = srcAny.videoWidth;
			sh = srcAny.videoHeight;
		} else if (typeof srcAny.width === "number" && srcAny.width > 0) {
			sw = srcAny.width;
			sh = srcAny.height;
		}
		if (sw <= 0 || sh <= 0) {
			sw = size;
			sh = size;
		}
		const minDim = Math.min(sw, sh);
		const sx = (sw - minDim) * .5;
		const sy = (sh - minDim) * .5;
		try {
			offCtx.drawImage(source, sx, sy, minDim, minDim, 0, 0, size, size);
			const imgData = offCtx.getImageData(0, 0, size, size);
			applyBoxBlur(imgData, options?.blurRadius ?? 12);
			offCtx.putImageData(imgData, 0, 0);
			this.artworkCanvas = offscreen;
		} catch {
			this.artworkCanvas = offscreen;
		}
	}
	resize(width, height) {
		const w = width ?? (this.canvas.clientWidth || 300);
		const h = height ?? (this.canvas.clientHeight || 150);
		this.cssWidth = w;
		this.cssHeight = h;
		const physicalWidth = Math.round(w * this.dpr);
		const physicalHeight = Math.round(h * this.dpr);
		if (this.canvas.width !== physicalWidth || this.canvas.height !== physicalHeight) {
			this.canvas.width = physicalWidth;
			this.canvas.height = physicalHeight;
		}
	}
	render(energyTargets, dt, isPlaying) {
		if (isPlaying !== void 0) this.setPlaying(isPlaying);
		const targets = this.isPlaying ? energyTargets : new Array(this.bandCount).fill(0);
		const positions = this.follower.step(targets, dt);
		const ctx = this.ctx;
		const dpr = this.dpr;
		const width = this.cssWidth || this.canvas.clientWidth || 300;
		const height = this.cssHeight || this.canvas.clientHeight || 150;
		ctx.save();
		ctx.scale(dpr, dpr);
		ctx.clearRect(0, 0, width, height);
		const metrics = CapsuleMetrics.centered(width, height, this.bandCount, this.capsuleWidth, this.capsuleSpacing, this.maxHeightRatio, this.widthExpansion);
		if (this.artworkCanvas) {
			ctx.save();
			ctx.beginPath();
			for (let i = 0; i < this.bandCount; i++) {
				const normH = i < positions.length ? positions[i] : 0;
				const rect = metrics.frame(i, normH);
				this.appendCapsulePath(rect.x, rect.y, rect.width, rect.height, rect.cornerRadius);
			}
			ctx.clip();
			const clusterW = this.bandCount * this.capsuleWidth + Math.max(0, this.bandCount - 1) * this.capsuleSpacing;
			const squareSize = Math.max(clusterW, metrics.maxBarHeight) * 1.1;
			ctx.drawImage(this.artworkCanvas, (width - squareSize) * .5, (height - squareSize) * .5, squareSize, squareSize);
			ctx.restore();
		} else for (let i = 0; i < this.bandCount; i++) {
			const normH = i < positions.length ? positions[i] : 0;
			const rect = metrics.frame(i, normH);
			ctx.fillStyle = typeof this.color === "function" ? this.color(i, this.bandCount) : this.color;
			this.drawCapsule(rect.x, rect.y, rect.width, rect.height, rect.cornerRadius);
		}
		ctx.restore();
	}
	appendCapsulePath(x, y, width, height, radius) {
		const ctx = this.ctx;
		const r = Math.min(radius, width * .5, height * .5);
		if (typeof ctx.roundRect === "function") ctx.roundRect(x, y, width, height, r);
		else {
			ctx.moveTo(x + r, y);
			ctx.lineTo(x + width - r, y);
			ctx.arcTo(x + width, y, x + width, y + r, r);
			ctx.lineTo(x + width, y + height - r);
			ctx.arcTo(x + width, y + height, x + width - r, y + height, r);
			ctx.lineTo(x + r, y + height);
			ctx.arcTo(x, y + height, x, y + height - r, r);
			ctx.lineTo(x, y + r);
			ctx.arcTo(x, y, x + r, y, r);
			ctx.closePath();
		}
	}
	drawCapsule(x, y, width, height, radius) {
		const ctx = this.ctx;
		ctx.beginPath();
		this.appendCapsulePath(x, y, width, height, radius);
		ctx.fill();
	}
	reset() {
		this.follower.reset();
	}
};
function applyBoxBlur(imageData, radius) {
	const data = imageData.data;
	const w = imageData.width;
	const h = imageData.height;
	const r = Math.max(1, Math.floor(radius));
	const tmp = new Uint8ClampedArray(data.length);
	for (let pass = 0; pass < 3; pass++) {
		for (let y = 0; y < h; y++) {
			const row = y * w;
			for (let x = 0; x < w; x++) {
				let rSum = 0, gSum = 0, bSum = 0, aSum = 0, cnt = 0;
				const xMin = Math.max(0, x - r);
				const xMax = Math.min(w - 1, x + r);
				for (let k = xMin; k <= xMax; k++) {
					const idx = (row + k) * 4;
					rSum += data[idx];
					gSum += data[idx + 1];
					bSum += data[idx + 2];
					aSum += data[idx + 3];
					cnt++;
				}
				const outIdx = (row + x) * 4;
				tmp[outIdx] = rSum / cnt | 0;
				tmp[outIdx + 1] = gSum / cnt | 0;
				tmp[outIdx + 2] = bSum / cnt | 0;
				tmp[outIdx + 3] = aSum / cnt | 0;
			}
		}
		for (let x = 0; x < w; x++) for (let y = 0; y < h; y++) {
			let rSum = 0, gSum = 0, bSum = 0, aSum = 0, cnt = 0;
			const yMin = Math.max(0, y - r);
			const yMax = Math.min(h - 1, y + r);
			for (let k = yMin; k <= yMax; k++) {
				const idx = (k * w + x) * 4;
				rSum += tmp[idx];
				gSum += tmp[idx + 1];
				bSum += tmp[idx + 2];
				aSum += tmp[idx + 3];
				cnt++;
			}
			const outIdx = (y * w + x) * 4;
			data[outIdx] = rSum / cnt | 0;
			data[outIdx + 1] = gSum / cnt | 0;
			data[outIdx + 2] = bSum / cnt | 0;
			data[outIdx + 3] = aSum / cnt | 0;
		}
	}
	for (let i = 0; i < data.length; i += 4) {
		data[i] = Math.min(255, Math.max(20, data[i]));
		data[i + 1] = Math.min(255, Math.max(20, data[i + 1]));
		data[i + 2] = Math.min(255, Math.max(20, data[i + 2]));
	}
}
//#endregion
exports.AlwaveCanvasRenderer = AlwaveCanvasRenderer;
exports.createSpectrumAnalyzer = createSpectrumAnalyzer;
