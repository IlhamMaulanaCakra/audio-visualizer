// analyzer.js - how the app "learns" a song: tempo (BPM), a few sound features, and a general-genre guess.
// Plain JS, no dependencies. Works in the browser (window.Analyzer) and in Node (require) for testing.
// The genre part is a rule-of-thumb scorer, not machine learning: every threshold below is a starting value to tune.
(function (exports) {
  const N = 1024;          // FFT size
  const WIN_SEC = 120;     // look at up to 2 minutes from the middle of the song
  const GENRES = ['electronic', 'hiphop', 'pop', 'rock', 'acoustic', 'ambient'];

  function fft(re, im) {   // in-place radix-2 FFT
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang), h = len >> 1;
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < h; k++) {
          const a = i + k, b = a + h;
          const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
          const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
        }
      }
    }
  }

  const ramp = (x, a, b) => Math.max(0, Math.min(1, (x - a) / (b - a)));          // a<b rises 0->1, a>b falls
  const trap = (x, a, b, c, d) => Math.min(ramp(x, a, b), ramp(x, d, c));          // 0 below a, 1 between b..c, 0 above d
  const rd = (v, d = 2) => +v.toFixed(d);

  // ---- 1. Measure the sound ----
  function features(x, sr) {
    const hop = Math.round(sr / 50), fps = sr / hop, binHz = sr / N, half = N / 2;
    const frames = Math.floor((x.length - N) / hop) + 1;
    const win = new Float64Array(N);
    for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1));
    const re = new Float64Array(N), im = new Float64Array(N), mag = new Float64Array(half), prev = new Float64Array(half);
    const flux = new Float64Array(frames), db = new Float64Array(frames);
    const e1 = Math.round(150 / binHz), e2 = Math.round(500 / binHz), e3 = Math.round(2000 / binHz), e4 = Math.min(half, Math.round(8000 / binHz));
    let sB = 0, sL = 0, sM = 0, sH = 0, cNum = 0, flatSum = 0, flatN = 0;

    for (let f = 0; f < frames; f++) {
      const o = f * hop; let e = 0;
      for (let i = 0; i < N; i++) { const v = x[o + i]; e += v * v; re[i] = v * win[i]; im[i] = 0; }
      db[f] = 10 * Math.log10(e / N + 1e-10);                  // loudness of this frame in dB
      fft(re, im);
      let fl = 0;
      for (let k = 1; k < half; k++) {
        const m = Math.sqrt(re[k] * re[k] + im[k] * im[k]); mag[k] = m;
        const l = Math.log1p(m), d = l - prev[k]; if (f > 0 && d > 0) fl += d; prev[k] = l;
      }
      flux[f] = fl;                                            // how much new sound appeared (onset strength)
      if (db[f] < -60) continue;                               // ignore silence for the spectrum stats
      let lg = 0, am = 0;
      for (let k = 1; k < e4; k++) {
        const m = mag[k]; cNum += k * binHz * m;
        if (k < e1) sB += m; else if (k < e2) sL += m; else if (k < e3) sM += m; else sH += m;
        if (k >= e2) { lg += Math.log(m + 1e-9); am += m; }
      }
      const n = e4 - e2;
      flatSum += Math.exp(lg / n) / (am / n + 1e-9); flatN++;
    }
    const total = sB + sL + sM + sH;
    if (!flatN || total <= 0) return null;

    // loudness level and how much it moves second to second
    const live = Array.from(db).filter(v => v > -60);
    const loud = live.reduce((a, b) => a + b, 0) / live.length;
    const blocks = [], bl = Math.round(fps);
    for (let s = 0; s + bl <= frames; s += bl) {
      let a = 0, c = 0; for (let i = s; i < s + bl; i++) if (db[i] > -60) { a += db[i]; c++; }
      if (c > bl / 2) blocks.push(a / c);
    }
    const bm = blocks.reduce((a, b) => a + b, 0) / (blocks.length || 1);
    const dyn = blocks.length > 2 ? Math.sqrt(blocks.reduce((a, b) => a + (b - bm) ** 2, 0) / blocks.length) : 0;

    // onset envelope = onset strength minus its local average
    const pre = new Float64Array(frames + 1);
    for (let i = 0; i < frames; i++) pre[i + 1] = pre[i] + flux[i];
    const env = new Float64Array(frames), w = Math.round(fps / 2);
    for (let i = 0; i < frames; i++) {
      const a = Math.max(0, i - w), b = Math.min(frames, i + w + 1);
      env[i] = Math.max(0, flux[i] - (pre[b] - pre[a]) / (b - a));
    }
    let mean = 0; for (const v of env) mean += v; mean /= frames;
    let sd = 0; for (const v of env) sd += (v - mean) ** 2; sd = Math.sqrt(sd / frames);

    let peaks = 0, last = -1e9;                                // notes/hits per second
    for (let i = 1; i < frames - 1; i++) {
      if (env[i] > mean + sd && env[i] >= env[i - 1] && env[i] > env[i + 1] && i - last >= fps * 0.1) { peaks++; last = i; }
    }
    const onset = peaks / (frames / fps);

    // tempo: where does the (lightly smoothed) onset envelope repeat itself?
    const sm = new Float64Array(frames);
    for (let i = 0; i < frames; i++) {
      let a = 0; for (let k = -2; k <= 2; k++) a += (3 - Math.abs(k)) * env[Math.min(frames - 1, Math.max(0, i + k))];
      sm[i] = a / 9;
    }
    let ms = 0; for (const v of sm) ms += v; ms /= frames;
    let ss = 0; for (const v of sm) ss += (v - ms) ** 2; ss = Math.sqrt(ss / frames);
    let bpm = null, pulse = 0;
    if (frames >= 8 * fps && ss > 0) {
      const maxLag = Math.min(Math.floor(frames / 2), Math.round(4 * 60 * fps / 55));
      const ac = new Float64Array(maxLag + 2);
      for (let l = 1; l <= maxLag + 1; l++) {
        let s = 0; for (let i = 0; i + l < frames; i++) s += (sm[i] - ms) * (sm[i + l] - ms);
        ac[l] = s / (frames - l) / (ss * ss);
      }
      const Lmin = Math.round(60 * fps / 200), Lmax = Math.min(maxLag, Math.round(60 * fps / 55));   // 55..200 BPM
      let best = -Infinity, bestL = Lmin;
      for (let l = Lmin; l <= Lmax; l++) {
        const t = 60 * fps / l;
        let s = ac[l];
        if (2 * l <= maxLag) s += 0.5 * ac[2 * l];             // a real beat also repeats at 2 and 4 beats
        if (4 * l <= maxLag) s += 0.25 * ac[4 * l];
        s *= Math.exp(-0.5 * Math.pow(Math.log2(t / 115) / 0.9, 2));   // gentle preference for common tempos
        if (s > best) { best = s; bestL = l; }
      }
      // the real beat may be the faster one (double tempo): prefer it when it is nearly as strong
      const h = Math.round(bestL / 2);
      if (h >= Lmin) {
        let hb = h; for (const j of [h - 1, h + 1]) if (ac[j] > ac[hb]) hb = j;
        if (ac[hb] >= 0.7 * ac[bestL] && 60 * fps / hb <= 190) bestL = hb;
      }
      const a = ac[bestL - 1], b = ac[bestL], c = ac[bestL + 1], den = 2 * (a - 2 * b + c);
      const lag = bestL + (den < 0 ? Math.max(-1, Math.min(1, (a - c) / den)) : 0);   // sub-frame precision (only for local maxima)
      bpm = 60 * fps / lag;
      pulse = Math.max(0, Math.min(1, b));                     // how steady/strong the beat is
      if (pulse < 0.08) bpm = null;                            // no steady beat -> no BPM
    }

    return {
      bpm: bpm && rd(bpm, 1), pulse: rd(pulse),
      bass: rd(sB / total), bright: rd(sH / total),            // share of low end / high end in the sound
      cent: Math.round(cNum / total),                          // spectral centroid in Hz ("brightness")
      flat: rd(flatSum / flatN), onset: rd(onset, 1),
      dyn: rd(dyn, 1), loud: rd(loud, 1)
    };
  }

  // ---- 2. Guess the general genre from the measurements ----
  function classify(f) {
    const t = f.bpm || 0, beat = ramp(f.pulse, .08, .25);      // tempo only counts when there is a steady beat
    const T = (a, b, c, d) => trap(t, a, b, c, d) * beat;
    return {
      electronic: .30 * T(105, 122, 150, 180) + .25 * ramp(f.pulse, .2, .5) + .20 * ramp(f.bass, .3, .5) + .15 * ramp(f.dyn, 3.5, 1.5) + .10 * ramp(f.loud, -26, -14),
      hiphop:     .30 * Math.max(T(62, 72, 102, 112), T(128, 138, 165, 180)) + .25 * ramp(f.bass, .3, .5) + .25 * ramp(f.pulse, .15, .4) + .20 * ramp(f.bright, .45, .25),
      pop:        .30 * T(85, 100, 128, 142) + .25 * ramp(f.pulse, .1, .35) + .20 * trap(f.bass, .15, .28, .42, .55) + .15 * trap(f.dyn, .5, 1.5, 3.5, 5) + .10 * ramp(f.loud, -26, -15),
      rock:       .30 * ramp(f.bright, .3, .5) + .25 * ramp(f.flat, .2, .4) + .20 * T(95, 110, 170, 190) + .15 * ramp(f.loud, -24, -13) + .10 * trap(f.dyn, 1, 2, 5, 7),
      acoustic:   .30 * ramp(f.bass, .3, .15) + .25 * ramp(f.loud, -18, -30) + .20 * trap(f.pulse, .05, .12, .35, .55) + .15 * T(50, 65, 110, 130) + .10 * ramp(f.onset, 4, 1.5),
      ambient:    .35 * ramp(f.pulse, .15, .05) + .25 * ramp(f.dyn, 2.5, 6) + .20 * ramp(f.onset, 3, 1) + .20 * ramp(f.loud, -20, -32)
    };
  }

  // samples: mono Float32Array. Returns { bpm, genre, conf, scores, f } or null if the audio is too short/silent.
  function analyze(samples, sr) {
    let x = samples;
    const max = WIN_SEC * sr;
    if (x.length > max) { const s = Math.floor((x.length - max) / 2); x = x.subarray(s, s + max); }
    if (x.length < N * 8) return null;
    const f = features(x, sr);
    if (!f) return null;
    const scores = classify(f);
    const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
    for (const k in scores) scores[k] = rd(scores[k]);
    return { bpm: f.bpm, genre: ranked[0][0], conf: rd(ranked[0][1] - ranked[1][1]), scores, f };
  }

  exports.GENRES = GENRES;
  exports.analyze = analyze;
  if (typeof importScripts === 'function') {
    self.onmessage = ({ data }) => {
      try { self.postMessage({ id: data.id, res: analyze(data.samples, data.sr) }); }
      catch { self.postMessage({ id: data.id, res: null }); }
    };
  }
})(typeof module !== 'undefined' && module.exports ? module.exports : (self.Analyzer = {}));
