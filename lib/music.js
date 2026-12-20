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
    const hasJP = /[\u3040-\u30ff]/.test(term), hasKR = /[\uac00-\ud7af]/.test(term), hasCJK = /[\u4e00-\u9faf]/.test(term);
    const regions = hasJP ? ['country=JP&lang=ja_jp', 'country=US']
      : hasKR ? ['country=KR&lang=ko_kr', 'country=US']
      : hasCJK ? ['country=JP&lang=ja_jp', 'country=TW', 'country=US']
      : ['country=US', 'country=JP&lang=ja_jp'];
    let results = [];
    for (const reg of regions) {
      const r = await fetch(`${ITUNES}?entity=song&limit=8&${reg}&term=${encodeURIComponent(term)}`, { signal: AbortSignal.timeout(6000) });
      if (!r.ok) continue;
      const j = await r.json();
      if (j.results && j.results.length) {
        results = j.results.map(x => ({ trackName: x.trackName, artistName: x.artistName, artworkUrl100: x.artworkUrl100 }));
        break;
      }
    }
    if (!results.length) {
      const dr = await fetch(`https://api.deezer.com/search/track?q=${encodeURIComponent(term)}&limit=8`, { signal: AbortSignal.timeout(6000) });
      if (dr.ok) {
        const dj = await dr.json();
        results = (dj.data || []).map(x => ({
          trackName: x.title,
          artistName: x.artist && x.artist.name,
          artworkUrl100: (x.album && (x.album.cover_big || x.album.cover_medium || x.album.cover_xl)) || ''
        })).filter(x => x.trackName && x.artworkUrl100);
      }
    }
    send(res, 200, 'application/json', JSON.stringify({ results }), 'public, s-maxage=86400');
  } catch { send(res, 502, 'application/json', '{"results":[]}'); }
};

// GET /api/artist?name=Artist  ->  { name, picture } (free Deezer artist search for profile picture)
const DEEZER_ARTIST = process.env.DEEZER_ARTIST_URL || 'https://api.deezer.com/search/artist';
exports.artist = async (req, res) => {
  const name = query(req, 'name').trim().slice(0, 120);
  if (!name) return send(res, 400, 'application/json', '{"picture":""}');
  try {
    const r = await fetch(`${DEEZER_ARTIST}?q=${encodeURIComponent(name)}&limit=5`, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) return send(res, 502, 'application/json', '{"picture":""}');
    const j = await r.json(), list = (j.data || []).filter(x => x.picture_big || x.picture_medium);
    const norm = s => (s || '').toLowerCase().replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9faf\uac00-\ud7af]+/g, '');
    const target = norm(name);
    const hit = list.find(x => norm(x.name) === target) || list.find(x => norm(x.name).includes(target) || target.includes(norm(x.name))) || list[0];
    const picture = hit ? (hit.picture_big || hit.picture_medium || '') : '';
    send(res, 200, 'application/json', JSON.stringify({ name: hit?.name || '', picture }), 'public, s-maxage=86400');
  } catch { send(res, 502, 'application/json', '{"picture":""}'); }
};

// GET /api/art?u=<album art url>  ->  the image. Only Apple's artwork servers are allowed (so this cannot be used as an open proxy).
exports.art = async (req, res) => {
  let u;
  try { u = new URL(query(req, 'u')); } catch { return send(res, 400, 'text/plain', 'bad url'); }
  const allowed = (u.protocol === 'https:' && (
    u.hostname.endsWith('.mzstatic.com') ||
    u.hostname.endsWith('.dzcdn.net') ||
    u.hostname.endsWith('.ytimg.com') || u.hostname === 'ytimg.com' ||
    u.hostname.endsWith('.ggpht.com') || u.hostname === 'ggpht.com' ||
    u.hostname.endsWith('.googleusercontent.com')
  )) || (!!process.env.ART_HOST && u.hostname === process.env.ART_HOST);   // ART_HOST is for local tests only
  if (!allowed) return send(res, 400, 'text/plain', 'bad url');
  try {
    const r = await fetch(u, { redirect: 'error', signal: AbortSignal.timeout(8000) });
    const type = r.headers.get('content-type') || '', cl = +(r.headers.get('content-length') || 0);
    if (!r.ok || !/^image\//.test(type) || cl > 3e6) return send(res, 502, 'text/plain', 'no image');
    const chunks = []; let total = 0;
    for await (const ch of r.body) { total += ch.length; if (total > 3e6) return send(res, 502, 'text/plain', 'no image'); chunks.push(ch); }
    send(res, 200, type, Buffer.concat(chunks), 'public, s-maxage=604800');
  } catch { send(res, 502, 'text/plain', 'no image'); }
};

// GET /api/lyrics?title=..&artist=..  (or ?q=..)  ->  [{ trackName, artistName, albumName, duration, instrumental, syncedLyrics, plainLyrics }]
// Looks songs up in LRCLIB, a free community lyrics database (no key needed). Synced lyrics = every line has a time stamp.
const LRCLIB = process.env.LRCLIB_URL || 'https://lrclib.net/api/search';
exports.lyrics = async (req, res) => {
  const title = query(req, 'title').slice(0, 200), artist = query(req, 'artist').slice(0, 200), q = query(req, 'q').slice(0, 300);
  const get = async qs => {
    const r = await fetch(`${LRCLIB}?${qs}`, { headers: { 'User-Agent': 'AudioVisualizer/2.0 (personal project)' }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error('upstream');
    return r.json();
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

// GET /api/translate?q=<lyric lines>&from=ja&to=en  ->  { text }
// Uses Google Translate (free gtx endpoint, no 5k/day cap, preserves newlines) with MyMemory as fallback.
const MYMEMORY = process.env.TRANSLATE_URL || 'https://api.mymemory.translated.net/get';
async function gtxTranslate(q, from, to) {
  const sl = from === 'autodetect' ? 'auto' : from;
  const r = await fetch(`https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(to)}&dt=t&q=${encodeURIComponent(q)}`, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) return '';
  const j = await r.json();
  return Array.isArray(j?.[0]) ? j[0].map(x => x?.[0] || '').join('') : '';
}
async function myMemoryOne(q, sl, to) {
  const r = await fetch(`${MYMEMORY}?q=${encodeURIComponent(q)}&langpair=${sl}|${to}`, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) return '';
  const j = await r.json(), text = j?.responseData?.translatedText || '';
  if (+j.responseStatus !== 200 || !text || /MYMEMORY WARNING/i.test(text)) return '';
  return text;
}
async function myMemoryTranslate(q, from, to) {
  const sl = from === 'auto' ? 'autodetect' : from;
  if (q.length <= 450) return myMemoryOne(q, sl, to);
  const parts = [], lines = q.split('\n'); let cur = '';
  for (const line of lines) {
    if (cur && cur.length + line.length + 1 > 450) { parts.push(cur); cur = line; }
    else cur = cur ? cur + '\n' + line : line;
  }
  if (cur) parts.push(cur);
  const out = [];
  for (const p of parts) {
    const t = await myMemoryOne(p.slice(0, 450), sl, to);
    if (!t) return '';
    out.push(t);
  }
  return out.join('\n');
}
exports.translate = async (req, res) => {
  const q = query(req, 'q').slice(0, 1500);
  const from = /^[a-zA-Z-]{2,12}$/.test(query(req, 'from')) ? query(req, 'from') : 'auto';
  const to = /^[a-zA-Z-]{2,12}$/.test(query(req, 'to')) ? query(req, 'to') : 'en';
  if (!q.trim()) return send(res, 400, 'application/json', '{"text":""}');
  try {
    let text = '';
    if (!process.env.TRANSLATE_URL) text = await gtxTranslate(q, from, to).catch(() => '');
    if (!text) text = await myMemoryTranslate(q, from, to).catch(() => '');
    if (!text) return send(res, 502, 'application/json', '{"text":"","error":"translation unavailable"}');
    send(res, 200, 'application/json', JSON.stringify({ text }), 'public, s-maxage=604800');
  } catch { send(res, 502, 'application/json', '{"text":""}'); }
};
