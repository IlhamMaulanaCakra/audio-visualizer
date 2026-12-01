// Two tiny STATELESS helpers, shared by the Vercel functions in /api and by server.js.
// They only relay Apple's free song search and album art (the browser cannot always call them directly).
// They never receive or store your songs.
const ITUNES = process.env.ITUNES_URL || 'https://itunes.apple.com/search';
const send = (res, code, type, body, cache) => {
  res.statusCode = code; res.setHeader('Content-Type', type);
  if (cache) res.setHeader('Cache-Control', cache);
  res.end(body);
};
const query = (req, name) => new URL(req.url, 'http://x').searchParams.get(name) || '';

// GET /api/itunes?term=Artist Title  ->  { results: [{ trackName, artistName, artworkUrl100 }] }
exports.itunes = async (req, res) => {
  const term = query(req, 'term').trim().slice(0, 200);
  if (!term) return send(res, 400, 'application/json', '{"results":[]}');
  try {
    const r = await fetch(`${ITUNES}?entity=song&limit=8&term=${encodeURIComponent(term)}`, { signal: AbortSignal.timeout(6000) });
    const j = await r.json();
    const results = (j.results || []).map(x => ({ trackName: x.trackName, artistName: x.artistName, artworkUrl100: x.artworkUrl100 }));
    send(res, 200, 'application/json', JSON.stringify({ results }), 'public, s-maxage=86400');
  } catch { send(res, 502, 'application/json', '{"results":[]}'); }
};

// GET /api/art?u=<album art url>  ->  the image. Only Apple's artwork servers are allowed (so this cannot be used as an open proxy).
exports.art = async (req, res) => {
  try {
    const u = new URL(query(req, 'u'));
    const allowed = (u.protocol === 'https:' && u.hostname.endsWith('.mzstatic.com')) || (!!process.env.ART_HOST && u.hostname === process.env.ART_HOST);   // ART_HOST is for local tests only
    if (!allowed) return send(res, 400, 'text/plain', 'bad url');
    const r = await fetch(u, { signal: AbortSignal.timeout(8000) });
    const type = r.headers.get('content-type') || '', buf = Buffer.from(await r.arrayBuffer());
    if (!r.ok || buf.length > 3e6 || !/^image\//.test(type)) return send(res, 502, 'text/plain', 'no image');
    send(res, 200, type, buf, 'public, s-maxage=604800');
  } catch { send(res, 400, 'text/plain', 'bad url'); }
};

// GET /api/lyrics?title=..&artist=..  (or ?q=..)  ->  [{ trackName, artistName, albumName, duration, instrumental, syncedLyrics, plainLyrics }]
// Looks songs up in LRCLIB, a free community lyrics database (no key needed). Synced lyrics = every line has a time stamp.
const LRCLIB = process.env.LRCLIB_URL || 'https://lrclib.net/api/search';
exports.lyrics = async (req, res) => {
  const title = query(req, 'title').slice(0, 200), artist = query(req, 'artist').slice(0, 200), q = query(req, 'q').slice(0, 300);
  const get = async qs => {
    const r = await fetch(`${LRCLIB}?${qs}`, { headers: { 'User-Agent': 'AudioVisualizer/2.0 (personal project)' }, signal: AbortSignal.timeout(8000) });
    return r.ok ? r.json() : [];
  };
  try {
    let list = [];
    if (q) list = await get('q=' + encodeURIComponent(q));
    else {
      if (title) list = await get('track_name=' + encodeURIComponent(title) + (artist ? '&artist_name=' + encodeURIComponent(artist) : ''));
      if (!list.length && (title || artist)) list = await get('q=' + encodeURIComponent((artist + ' ' + title).trim()));
    }
    const out = (Array.isArray(list) ? list : []).slice(0, 8).map(x => ({ trackName: x.trackName, artistName: x.artistName, albumName: x.albumName, duration: x.duration, instrumental: !!x.instrumental, syncedLyrics: x.syncedLyrics || '', plainLyrics: x.plainLyrics || '' }));
    send(res, 200, 'application/json', JSON.stringify(out), 'public, s-maxage=3600');
  } catch { send(res, 502, 'application/json', '[]'); }
};

// GET /api/translate?q=<one lyric line>&from=ja  ->  { text }   (free MyMemory translation service, to English; small daily limit without a key)
const MYMEMORY = process.env.TRANSLATE_URL || 'https://api.mymemory.translated.net/get';
exports.translate = async (req, res) => {
  const q = query(req, 'q').slice(0, 450), from = /^[a-zA-Z-]{2,12}$/.test(query(req, 'from')) ? query(req, 'from') : 'autodetect';
  if (!q.trim()) return send(res, 400, 'application/json', '{"text":""}');
  try {
    const r = await fetch(`${MYMEMORY}?q=${encodeURIComponent(q)}&langpair=${from}|en`, { signal: AbortSignal.timeout(8000) });
    const j = await r.json(), text = j?.responseData?.translatedText;
    if (+j.responseStatus !== 200 || !text) return send(res, 502, 'application/json', JSON.stringify({ text: '', error: j.responseDetails || 'no result' }));
    send(res, 200, 'application/json', JSON.stringify({ text }), 'public, s-maxage=604800');
  } catch { send(res, 502, 'application/json', '{"text":""}'); }
};

// GET /api/transcribe -> { hasGroqKey }
// POST /api/transcribe?lang=auto (body = audio/wav or audio/mpeg) -> { words, segmentLines, duration }
// Uses Groq Whisper large-v3 for word-level karaoke timestamps + hallucination filtering (from analyze-lyrics).
const HALLUCINATIONS = [
  /^thank(s| you)( so much| very much)?( for watching)?[.!]*$/i,
  /^please subscribe[.!]*$/i,
  /^subtitles? by .*$/i,
  /^transcribed by .*$/i,
  /^amara\.org$/i,
  /^[♪♫•.\s]+$/,
  /ご視聴ありがとう/,
  /チャンネル登録/,
  /高評価.*お願い/,
  /^(字幕|翻訳|音楽|bgm)[：:・\s]*/i
];
function isHallucinated(seg) {
  const txt = (seg.text || '').trim();
  if (!txt) return true;
  if (typeof seg.no_speech_prob === 'number' && seg.no_speech_prob > 0.78) return true;
  if (typeof seg.avg_logprob === 'number' && seg.avg_logprob < -1.35) return true;
  if (/^(?:(?:作詞|作曲|編曲|歌|ボーカル)[・／/：:\s]*)+(?:初音ミク|\S{1,6})?$/.test(txt.replace(/\s+/g, ''))) return true;
  return HALLUCINATIONS.some(rx => rx.test(txt));
}
exports.transcribe = async (req, res) => {
  if (req.method === 'GET') {
    return send(res, 200, 'application/json', JSON.stringify({ hasGroqKey: Boolean(process.env.GROQ_API_KEY) }));
  }
  if (req.method !== 'POST') return send(res, 405, 'application/json', '{"error":"Method not allowed"}');
  const apiKey = (req.headers['x-groq-key'] || process.env.GROQ_API_KEY || '').trim();
  if (!apiKey) return send(res, 400, 'application/json', JSON.stringify({ error: 'No Groq API key configured. Add GROQ_API_KEY on the server or paste your key in the Lyrics window.' }));
  try {
    const parts = []; let total = 0;
    for await (const ch of req) { total += ch.length; if (total > 24e6) return send(res, 413, 'application/json', '{"error":"Audio chunk too large"}'); parts.push(ch); }
    const buf = Buffer.concat(parts);
    if (!buf.length) return send(res, 400, 'application/json', '{"error":"Empty audio payload"}');

    const lang = query(req, 'lang').trim().toLowerCase();
    const model = (query(req, 'model') || 'whisper-large-v3').trim();
    let prompt = '';
    try {
      const raw = decodeURIComponent(req.headers['x-prompt'] || '').trim();
      for (const ch of raw) {
        if (Buffer.byteLength(prompt + ch, 'utf8') > 800) break;
        prompt += ch;
      }
      prompt = prompt.trim();
    } catch {}

    const fd = new FormData();
    fd.append('file', new Blob([buf], { type: 'audio/wav' }), 'audio.wav');
    fd.append('model', model);
    fd.append('response_format', 'verbose_json');
    fd.append('temperature', '0');
    fd.append('timestamp_granularities[]', 'word');
    fd.append('timestamp_granularities[]', 'segment');
    if (lang && lang !== 'auto' && /^[a-z]{2,3}$/.test(lang)) fd.append('language', lang);
    if (prompt) fd.append('prompt', prompt);

    const r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: fd,
      signal: AbortSignal.timeout(55000)
    });
    if (!r.ok) {
      const errText = await r.text().catch(() => '');
      return send(res, r.status, 'application/json', JSON.stringify({ error: `Groq API error (${r.status}): ${errText || r.statusText}` }));
    }
    const data = await r.json();
    const badRanges = (data.segments || []).filter(isHallucinated).map(s => [Number(s.start) || 0, Number(s.end) || 0]);
    const inBad = (s, e) => { const m = (s + e) / 2; return badRanges.some(([bs, be]) => m >= bs - 0.05 && m <= be + 0.05); };

    let words = [];
    if (Array.isArray(data.words) && data.words.length) {
      words = data.words.map(w => {
        const start = Number(w.start) || 0, end = Math.max(start + 0.08, Number(w.end) || start + 0.25);
        return { word: (w.word || '').trim(), start: +start.toFixed(2), end: +end.toFixed(2) };
      }).filter(w => w.word && !inBad(w.start, w.end));
    } else if (Array.isArray(data.segments)) {
      for (const seg of data.segments) {
        if (isHallucinated(seg)) continue;
        const ws = (seg.text || '').trim().split(/\s+/).filter(Boolean);
        if (!ws.length) continue;
        const s0 = Number(seg.start) || 0, s1 = Math.max(s0 + 0.2, Number(seg.end) || s0 + 1), step = (s1 - s0) / ws.length;
        ws.forEach((word, i) => words.push({ word, start: +(s0 + i * step).toFixed(2), end: +(s0 + (i + 1) * step).toFixed(2) }));
      }
    }

    const segmentLines = [];
    for (const seg of (data.segments || []).filter(s => !isHallucinated(s))) {
      const s0 = Number(seg.start) || 0, s1 = Math.max(s0 + 0.15, Number(seg.end) || s0 + 1);
      const sw = words.filter(w => { const m = (w.start + w.end) / 2; return m >= s0 - 0.08 && m <= s1 + 0.08; });
      if (sw.length) segmentLines.push({ start: sw[0].start, end: sw[sw.length - 1].end, words: sw });
      else {
        const ws = (seg.text || '').trim().split(/\s+/).filter(Boolean);
        if (ws.length) {
          const step = (s1 - s0) / ws.length;
          const mapped = ws.map((word, i) => ({ word, start: +(s0 + i * step).toFixed(2), end: +(s0 + (i + 1) * step).toFixed(2) }));
          segmentLines.push({ start: mapped[0].start, end: mapped[mapped.length - 1].end, words: mapped });
        }
      }
    }

    send(res, 200, 'application/json', JSON.stringify({ words, segmentLines, duration: Number(data.duration) || 0 }));
  } catch (e) {
    send(res, 502, 'application/json', JSON.stringify({ error: e.message || 'Transcription failed' }));
  }
};
