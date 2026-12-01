// lrc-ai.js — browser-side audio prep (16 kHz mono WAV + vocal boost, chunked for Vercel's 4.5 MB limit)
// + word-level karaoke LRC builder & Needleman-Wunsch known-lyrics forced alignment (ported from analyze-lyrics).
(function (exports) {
  const CHUNK_SEC = 90;       // 90s @ 16kHz 16-bit mono WAV = ~2.88 MB (safely under Vercel's 4.5 MB body limit)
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

  // Decode any audio/video File/Blob to 16 kHz mono Float32Array with vocal-presence EQ boost
  async function decodeForSpeech(file) {
    const raw = await file.arrayBuffer();
    const tmp = new (window.OfflineAudioContext || window.webkitOfflineAudioContext)(1, 1, SR);
    const decoded = await tmp.decodeAudioData(raw);
    const dur = decoded.duration, frames = Math.max(1, Math.ceil(dur * SR));
    const ctx = new (window.OfflineAudioContext || window.webkitOfflineAudioContext)(1, frames, SR);
    const src = ctx.createBufferSource();
    src.buffer = decoded;
    // Vocal boost chain matching analyze-lyrics: highpass 120Hz -> lowpass 7600Hz -> peaking 3000Hz +3dB -> compressor
    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 120;
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 7600;
    const eq = ctx.createBiquadFilter(); eq.type = 'peaking'; eq.frequency.value = 3000; eq.Q.value = 1.2; eq.gain.value = 3;
    const comp = ctx.createDynamicsCompressor(); comp.threshold.value = -24; comp.ratio.value = 4;
    src.connect(hp); hp.connect(lp); lp.connect(eq); eq.connect(comp); comp.connect(ctx.destination);
    src.start(0);
    const rendered = await ctx.startRendering();
    return { samples: rendered.getChannelData(0), duration: dur };
  }

  function stripInlineCreditPrefix(words) {
    if (!Array.isArray(words) || !words.length) return words;
    const compact = words.map(w => w.word).join('');
    if (!/^(?:[作詞曲編・／/:：]{0,4}(?:作詞|作曲|編曲|詞・|曲・)|歌[：:]|ボーカル[：:]|字幕[：:])/.test(compact)) return words;
    const creditTokenRe = /^(?:[作詞曲編歌・／/:：、\s]|ボーカル|字幕|音楽|初音ミク|初音|ミク|初|音|ミ|ク|VOCALOID)+$/i;
    let i = 0;
    while (i < words.length && creditTokenRe.test(words[i].word.trim())) i++;
    return words.slice(i);
  }

  function normalizeToken(str) {
    return str.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9faf\uac00-\ud7af]/g, '');
  }

  function levenshtein(a, b) {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j), cur = new Array(b.length + 1);
    for (let i = 1; i <= a.length; i++) {
      cur[0] = i;
      for (let j = 1; j <= b.length; j++) {
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
      [prev, cur] = [cur, prev];
    }
    return prev[b.length];
  }

  function tokenSimilarity(a, b) {
    const na = normalizeToken(a), nb = normalizeToken(b);
    if (!na && !nb) return 1;
    if (!na || !nb) return 0;
    if (na === nb) return 1;
    return 1 - levenshtein(na, nb) / Math.max(na.length, nb.length);
  }

  // Split a lyric line into alignable units: space-separated words for Latin/Korean, or script-grouped chunks for spaceless CJK/Japanese
  function splitLineTokens(clean) {
    if (/\s/.test(clean)) return { parts: clean.split(/\s+/).filter(Boolean), cjk: false };
    if (/[぀-ヿ一-鿿]/.test(clean)) {
      const m = clean.match(/[一-鿿]{1,2}|[ぁ-ゖー]{1,3}|[ァ-ヶー]{1,3}|[A-Za-z0-9']+|[^\s]/g);
      return { parts: m || [clean], cjk: true };
    }
    return { parts: [clean], cjk: false };
  }

  // Needleman-Wunsch sequence alignment between pasted plain lyrics and Whisper word timestamps
  function alignKnownLyrics(knownLyricsText, whisperWords, totalDuration) {
    const rawLines = knownLyricsText.split(/\r?\n/).map(l => l.trim()).filter(l => l && !/^\[[a-z]{2}:.*\]$/i.test(l));
    const targetWords = [], lineIsCjk = [];
    rawLines.forEach((lineText, lineIdx) => {
      const clean = lineText.replace(/^\[\d+:\d+(?:\.\d+)?\]/g, '').replace(/<\d+:\d+(?:\.\d+)?>/g, '').trim();
      if (!clean) return;
      const { parts, cjk } = splitLineTokens(clean);
      lineIsCjk[lineIdx] = cjk;
      parts.forEach(w => targetWords.push({ word: w, lineIdx, matchedStart: null, matchedEnd: null }));
    });
    if (!targetWords.length) return [];

    // Expand spaceless CJK Whisper segments/words into comparable chunks if needed
    const asrWords = [];
    for (const w of whisperWords || []) {
      if (!w.word) continue;
      if (!/\s/.test(w.word) && /[぀-ヿ一-鿿]/.test(w.word) && w.word.length > 3) {
        const { parts } = splitLineTokens(w.word);
        const step = Math.max(0.08, (w.end - w.start) / parts.length);
        parts.forEach((p, k) => asrWords.push({ word: p, start: w.start + k * step, end: w.start + (k + 1) * step }));
      } else {
        asrWords.push(w);
      }
    }
    if (asrWords.length) {
      const N = targetWords.length, M = asrWords.length, GAP_T = -0.35, GAP_A = -0.25;
      const score = Array.from({ length: N + 1 }, () => new Float32Array(M + 1));
      const trace = Array.from({ length: N + 1 }, () => new Uint8Array(M + 1));
      for (let i = 1; i <= N; i++) { score[i][0] = i * GAP_T; trace[i][0] = 2; }
      for (let j = 1; j <= M; j++) { score[0][j] = j * GAP_A; trace[0][j] = 3; }
      for (let i = 1; i <= N; i++) {
        for (let j = 1; j <= M; j++) {
          const sim = tokenSimilarity(targetWords[i - 1].word, asrWords[j - 1].word);
          const diag = score[i - 1][j - 1] + (sim >= 0.45 ? sim * 2.0 : -0.6);
          const up = score[i - 1][j] + GAP_T, left = score[i][j - 1] + GAP_A;
          if (diag >= up && diag >= left) { score[i][j] = diag; trace[i][j] = 1; }
          else if (up >= left) { score[i][j] = up; trace[i][j] = 2; }
          else { score[i][j] = left; trace[i][j] = 3; }
        }
      }
      let i = N, j = M;
      while (i > 0 || j > 0) {
        const d = trace[i][j];
        if (d === 1) {
          const aw = asrWords[j - 1];
          targetWords[i - 1].matchedStart = aw.start;
          targetWords[i - 1].matchedEnd = Math.max(aw.end, aw.start + 0.12);
          i--; j--;
        } else if (d === 2) i--;
        else j--;
      }
    }

    let idx = 0;
    while (idx < targetWords.length) {
      if (targetWords[idx].matchedStart !== null) { idx++; continue; }
      let endGap = idx;
      while (endGap < targetWords.length && targetWords[endGap].matchedStart === null) endGap++;
      const count = endGap - idx;
      const nextStart = endGap < targetWords.length ? targetWords[endGap].matchedStart : null;
      // Leading unmatched words sit right before the first matched word (not stretched back to 0.5s over an instrumental intro)
      const prevEnd = idx > 0
        ? targetWords[idx - 1].matchedEnd
        : (nextStart !== null ? Math.max(0, nextStart - count * 0.4) : 0.5);
      const endTarget = nextStart !== null ? nextStart : Math.max(prevEnd + count * 0.45, totalDuration - 0.5);
      const step = Math.max(0.15 * count, endTarget - prevEnd) / count;
      for (let k = idx; k < endGap; k++) {
        const s = prevEnd + (k - idx) * step;
        targetWords[k].matchedStart = s;
        targetWords[k].matchedEnd = s + Math.max(0.12, step * 0.92);
      }
      idx = endGap;
    }

    const linesMap = new Map();
    for (const tw of targetWords) {
      if (!linesMap.has(tw.lineIdx)) linesMap.set(tw.lineIdx, []);
      linesMap.get(tw.lineIdx).push({ word: tw.word, start: +tw.matchedStart.toFixed(2), end: +Math.max(tw.matchedEnd, tw.matchedStart + 0.1).toFixed(2) });
    }
    const lines = [];
    for (const [lineIdx, words] of [...linesMap.entries()].sort((a, b) => a[0] - b[0])) {
      for (let w = 0; w < words.length - 1; w++) if (words[w].end > words[w + 1].start) words[w].end = words[w + 1].start;
      lines.push({ start: words[0].start, end: words[words.length - 1].end, words, cjk: !!lineIsCjk[lineIdx] });
    }
    return lines;
  }

  function groupWordsIntoLines(words, pauseThreshold = 1.0) {
    if (!words || !words.length) return [];
    const lines = []; let cur = [];
    for (const w of words) {
      if (!w.word) continue;
      const prev = cur[cur.length - 1], gap = prev ? w.start - prev.end : 0;
      const punct = prev && /[.!?。！？]$/.test(prev.word);
      if (cur.length && (gap > pauseThreshold || punct)) {
        lines.push({ start: cur[0].start, end: cur[cur.length - 1].end, words: cur });
        cur = [];
      }
      cur.push({ word: w.word, start: +w.start.toFixed(2), end: +Math.max(w.end, w.start + 0.08).toFixed(2) });
    }
    if (cur.length) lines.push({ start: cur[0].start, end: cur[cur.length - 1].end, words: cur });
    return lines;
  }

  function fixIntroDrift(lines) {
    if (!Array.isArray(lines) || !lines.length) return [];
    return lines.map((line, lineIdx) => {
      if (!line.words || !line.words.length) return null;
      let words = line.words.map(w => ({ ...w }));
      if (lineIdx <= 1) { words = stripInlineCreditPrefix(words); if (!words.length) return null; }
      if (words[0].end - words[0].start > 3.0) words[0].start = +Math.max(0, words[0].end - 0.65).toFixed(2);
      for (let i = words.length - 2; i >= 0; i--) {
        if (words[i + 1].start - words[i].end > 3.0 && lineIdx === 0 && words[0].start < 1.0) {
          const dur = Math.min(0.65, Math.max(0.2, words[i].end - words[i].start));
          words[i].end = +words[i + 1].start.toFixed(2);
          words[i].start = +Math.max(0, words[i].end - dur).toFixed(2);
        }
      }
      return { start: words[0].start, end: words[words.length - 1].end, words };
    }).filter(Boolean);
  }

  function toVisualizerLines(lines) {
    return lines.map(l => ({
      t: l.start,
      text: l.words.map(w => w.word).join(l.cjk ? '' : ' '),
      words: l.words.map(w => ({ t: w.start, w: w.word }))
    }));
  }

  async function transcribe(file, { lang = 'auto', knownLyrics = '', apiKey = '', onStatus = () => {} } = {}) {
    const t0 = Date.now();
    onStatus('Decoding audio (with vocal boost)…');
    const { samples, duration } = await decodeForSpeech(file);
    const chunkSamples = CHUNK_SEC * SR;
    const totalChunks = Math.max(1, Math.ceil(samples.length / chunkSamples));

    const allWords = [], allSegmentLines = [];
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
      onStatus(totalChunks > 1 ? `Transcribing with Groq AI (part ${c + 1}/${totalChunks})…` : 'Transcribing with Groq AI…');
      const offset = c * CHUNK_SEC;
      const slice = samples.subarray(c * chunkSamples, Math.min(samples.length, (c + 1) * chunkSamples));
      const wav = encodeWav16(slice, SR);
      const headers = { 'Content-Type': 'application/octet-stream' };
      if (apiKey) headers['X-Groq-Key'] = apiKey;
      if (promptHint) headers['X-Prompt'] = encodeURIComponent(promptHint);
      const r = await fetch('/api/transcribe?lang=' + encodeURIComponent(lang), { method: 'POST', headers, body: wav });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `Transcription failed (${r.status})`);

      for (const w of j.words || []) {
        allWords.push({ word: w.word, start: +(w.start + offset).toFixed(2), end: +(w.end + offset).toFixed(2) });
      }
      for (const sl of j.segmentLines || []) {
        const ws = (sl.words || []).map(w => ({ word: w.word, start: +(w.start + offset).toFixed(2), end: +(w.end + offset).toFixed(2) }));
        if (ws.length) allSegmentLines.push({ start: ws[0].start, end: ws[ws.length - 1].end, words: ws });
      }
    }

    onStatus(knownLyrics ? 'Aligning lyrics to vocals…' : 'Building karaoke timestamps…');
    const rawLines = knownLyrics
      ? alignKnownLyrics(knownLyrics, allWords, duration)
      : (allSegmentLines.length ? allSegmentLines : groupWordsIntoLines(allWords));
    const lines = toVisualizerLines(fixIntroDrift(rawLines));
    return { lines, elapsed: ((Date.now() - t0) / 1000).toFixed(1), aligned: !!knownLyrics };
  }

  exports.transcribe = transcribe;
})(self.LrcAI = {});
