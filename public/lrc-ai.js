// lrc-ai.js — simple line-level timing via Groq Whisper (chunked 16 kHz mono WAV + vocal boost).
// Supports: (1) transcribing timed [mm:ss.xx] lines from audio, or (2) auto-timing plain manual lyrics line-by-line.
(function (exports) {
  const CHUNK_SEC = 90;       // 90s @ 16kHz 16-bit mono WAV = ~2.88 MB (safely under Vercel's 4.5 MB limit)
  const SR = 16000;

  function encodeWav16(samples, sampleRate) {
    const len = samples.length, buf = new ArrayBuffer(44 + len * 2), dv = new DataView(buf);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); dv.setUint32(4, 36 + len * 2, true); str(8, 'WAVE');
    str(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, sampleRate, true); dv.setUint32(28, sampleRate * 2, true);
    dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
    str(36, 'data'); dv.setUint32(40, len * 2, true);
    let o = 44;
    for (let i = 0; i < len; i++, o += 2) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      dv.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return new Blob([buf], { type: 'audio/wav' });
  }

  async function decodeForSpeech(file) {
    const raw = await file.arrayBuffer();
    const tmp = new (window.OfflineAudioContext || window.webkitOfflineAudioContext)(1, 1, SR);
    const decoded = await tmp.decodeAudioData(raw);
    const dur = decoded.duration, frames = Math.max(1, Math.ceil(dur * SR));
    const ctx = new (window.OfflineAudioContext || window.webkitOfflineAudioContext)(1, frames, SR);
    const src = ctx.createBufferSource();
    src.buffer = decoded;
    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 120;
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 7600;
    const eq = ctx.createBiquadFilter(); eq.type = 'peaking'; eq.frequency.value = 3000; eq.Q.value = 1.2; eq.gain.value = 3;
    const comp = ctx.createDynamicsCompressor(); comp.threshold.value = -24; comp.ratio.value = 4;
    src.connect(hp); hp.connect(lp); lp.connect(eq); eq.connect(comp); comp.connect(ctx.destination);
    src.start(0);
    const rendered = await ctx.startRendering();
    return { samples: rendered.getChannelData(0), duration: dur };
  }

  const normStr = s => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9faf\uac00-\ud7af]/g, '');

  // Character-bigram Dice similarity (fast, works equally well for English, Indonesian, Japanese, Korean, etc.)
  function lineSimilarity(a, b) {
    const na = normStr(a), nb = normStr(b);
    if (!na || !nb) return 0;
    if (na === nb) return 1;
    if (na.length < 2 || nb.length < 2) return na.includes(nb) || nb.includes(na) ? 0.8 : 0;
    const bg = s => { const m = new Map(); for (let i = 0; i < s.length - 1; i++) { const k = s.slice(i, i + 2); m.set(k, (m.get(k) || 0) + 1); } return m; };
    const ma = bg(na), mb = bg(nb);
    let hits = 0;
    for (const [k, v] of ma) if (mb.has(k)) hits += Math.min(v, mb.get(k));
    return (2 * hits) / (na.length - 1 + nb.length - 1);
  }

  // Align plain manual lyric lines to Whisper segment timestamps (line-by-line, keeping exact manual text)
  function alignPlainLines(knownLyricsText, segments, totalDuration) {
    const manual = knownLyricsText.split(/\r?\n/)
      .map(l => l.replace(/^\[\d+:\d+(?:\.\d+)?\]/g, '').replace(/<\d+:\d+(?:\.\d+)?>/g, '').trim())
      .filter(l => l && !/^\[[a-z]{2}:.*\]$/i.test(l));
    if (!manual.length) return [];

    const segs = (segments || []).filter(s => s.text && s.text.trim());
    const times = new Array(manual.length).fill(null);

    if (segs.length) {
      const N = manual.length, M = segs.length, GAP_L = -0.25, GAP_S = -0.15;
      const dp = Array.from({ length: N + 1 }, () => new Float32Array(M + 1));
      const tr = Array.from({ length: N + 1 }, () => new Uint8Array(M + 1));
      for (let i = 1; i <= N; i++) { dp[i][0] = i * GAP_L; tr[i][0] = 2; }
      for (let j = 1; j <= M; j++) { dp[0][j] = j * GAP_S; tr[0][j] = 3; }
      for (let i = 1; i <= N; i++) {
        for (let j = 1; j <= M; j++) {
          const sim = lineSimilarity(manual[i - 1], segs[j - 1].text);
          const diag = dp[i - 1][j - 1] + (sim >= 0.28 ? sim * 2.5 : -0.5);
          const up = dp[i - 1][j] + GAP_L, left = dp[i][j - 1] + GAP_S;
          if (diag >= up && diag >= left) { dp[i][j] = diag; tr[i][j] = 1; }
          else if (up >= left) { dp[i][j] = up; tr[i][j] = 2; }
          else { dp[i][j] = left; tr[i][j] = 3; }
        }
      }
      let i = N, j = M;
      while (i > 0 || j > 0) {
        const d = tr[i][j];
        if (d === 1) {
          if (lineSimilarity(manual[i - 1], segs[j - 1].text) >= 0.25) times[i - 1] = segs[j - 1].start;
          i--; j--;
        } else if (d === 2) i--;
        else j--;
      }
    }

    // Fill any unmatched lines smoothly between surrounding matched timestamps
    let i = 0;
    while (i < manual.length) {
      if (times[i] !== null) { i++; continue; }
      let j = i;
      while (j < manual.length && times[j] === null) j++;
      const count = j - i;
      const nextT = j < manual.length ? times[j] : null;
      const prevT = i > 0 ? times[i - 1] + 2.2 : (nextT !== null ? Math.max(0, nextT - count * 2.8) : 0.5);
      const endT = nextT !== null ? nextT : Math.max(prevT + count * 2.8, totalDuration - 1);
      const step = Math.max(0.8, (endT - prevT) / count);
      for (let k = i; k < j; k++) times[k] = +(prevT + (k - i) * step).toFixed(2);
      i = j;
    }

    // Ensure strictly non-decreasing timestamps
    for (let k = 1; k < times.length; k++) if (times[k] < times[k - 1] + 0.2) times[k] = +(times[k - 1] + 0.2).toFixed(2);
    return manual.map((text, idx) => ({ t: +Math.max(0, times[idx]).toFixed(2), text }));
  }

  async function transcribe(file, { lang = 'auto', knownLyrics = '', apiKey = '', onStatus = () => {} } = {}) {
    const t0 = Date.now();
    onStatus('Decoding audio (with vocal boost)…');
    const { samples, duration } = await decodeForSpeech(file);
    const chunkSamples = CHUNK_SEC * SR;
    const totalChunks = Math.max(1, Math.ceil(samples.length / chunkSamples));

    const allSegments = [];
    const rawHint = (knownLyrics || '').replace(/^\[\d+:\d+(?:\.\d+)?\]/gm, '').replace(/<\d+:\d+(?:\.\d+)?>/g, '').trim();
    let promptHint = '', promptBytes = 0;
    const enc = new TextEncoder();
    for (const ch of rawHint) {
      const n = enc.encode(ch).length;
      if (promptBytes + n > 800) break;
      promptHint += ch; promptBytes += n;
    }
    promptHint = promptHint.trim();

    for (let c = 0; c < totalChunks; c++) {
      onStatus(totalChunks > 1 ? `Analyzing timing with Groq AI (part ${c + 1}/${totalChunks})…` : 'Analyzing timing with Groq AI…');
      const offset = c * CHUNK_SEC;
      const slice = samples.subarray(c * chunkSamples, Math.min(samples.length, (c + 1) * chunkSamples));
      const wav = encodeWav16(slice, SR);
      const headers = { 'Content-Type': 'application/octet-stream' };
      if (apiKey) headers['X-Groq-Key'] = apiKey;
      if (promptHint) headers['X-Prompt'] = encodeURIComponent(promptHint);
      const r = await fetch('/api/transcribe?lang=' + encodeURIComponent(lang), { method: 'POST', headers, body: wav });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `Transcription failed (${r.status})`);

      for (const s of j.segments || []) {
        const text = (s.text || '').trim();
        if (!text) continue;
        allSegments.push({ start: +((s.start || 0) + offset).toFixed(2), end: +((s.end || 0) + offset).toFixed(2), text });
      }
    }

    onStatus(knownLyrics ? 'Matching timing to your lyrics…' : 'Building timed lyrics…');
    const lines = knownLyrics
      ? alignPlainLines(knownLyrics, allSegments, duration)
      : allSegments.map(s => ({ t: s.start, text: s.text }));
    return { lines, elapsed: ((Date.now() - t0) / 1000).toFixed(1), aligned: !!knownLyrics };
  }

  exports.transcribe = transcribe;
})(self.LrcAI = {});
