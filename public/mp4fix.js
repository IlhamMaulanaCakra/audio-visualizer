// Chrome on Android records "fragmented" MP4 files whose track durations are wrong (a 41 s video can claim ~1 s, so gallery apps and editors show only a second).
// mp4fix(blob) rewrites such a file into a normal MP4 (sample tables + correct durations). Video and audio data are copied untouched, nothing is re-encoded.
// Returns the same blob when it is already a normal MP4. Works in the browser and in Node 18+ (for tests).
async function mp4fix(blob) {
  const rd = async (a, b) => new DataView(await blob.slice(a, b).arrayBuffer());
  const tag = (v, o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  const kids = (buf, s, e) => {                 // child boxes of buf[s..e]
    const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength), out = [];
    for (let p = s; p + 8 <= e;) { let sz = v.getUint32(p); if (sz === 0) sz = e - p; if (sz < 8) break; out.push({ t: tag(v, p + 4), s: p, e: p + sz }); p += sz; }
    return out;
  };
  const cat = parts => { const o = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let p = 0; for (const x of parts) { o.set(x, p); p += x.length; } return o; };
  const box = (t, parts) => { const body = cat([].concat(parts)), o = new Uint8Array(8 + body.length), v = new DataView(o.buffer); v.setUint32(0, o.length); for (let i = 0; i < 4; i++) o[4 + i] = t.charCodeAt(i); o.set(body, 8); return o; };
  const u32 = (...n) => { const o = new Uint8Array(4 * n.length), v = new DataView(o.buffer); n.forEach((x, i) => v.setUint32(i * 4, x >>> 0)); return o; };

  // 1. top-level boxes
  const top = []; let pos = 0;
  while (pos + 8 <= blob.size) {
    const h = await rd(pos, pos + 16); let sz = h.getUint32(0); const t = tag(h, 4);
    if (sz === 1) sz = Number(h.getBigUint64(8)); else if (sz === 0) sz = blob.size - pos;
    if (sz < 8) break; top.push({ t, s: pos, e: pos + sz }); pos += sz;
  }
  const ft = top.find(b => b.t === 'ftyp'), mv = top.find(b => b.t === 'moov');
  if (!ft || !mv || !top.some(b => b.t === 'moof')) return blob;                       // not fragmented: nothing to do
  const moov = new Uint8Array(await blob.slice(mv.s, mv.e).arrayBuffer()), mdv = new DataView(moov.buffer);

  // 2. tracks and the defaults from mvex/trex
  const tracks = {}, trex = {}; let mvTs = 1000;
  for (const k of kids(moov, 8, moov.length)) {
    if (k.t === 'mvhd') mvTs = mdv.getUint32(k.s + 8 + (moov[k.s + 8] ? 20 : 12));
    if (k.t === 'mvex') for (const x of kids(moov, k.s + 8, k.e)) if (x.t === 'trex') trex[mdv.getUint32(x.s + 12)] = { dur: mdv.getUint32(x.s + 20), size: mdv.getUint32(x.s + 24), flags: mdv.getUint32(x.s + 28) };
    if (k.t !== 'trak') continue;
    const tr = { box: k, ts: 0, samples: [], chunks: [], vid: false };
    for (const a of kids(moov, k.s + 8, k.e)) {
      if (a.t === 'tkhd') tr.id = mdv.getUint32(a.s + 8 + (moov[a.s + 8] ? 20 : 12));
      if (a.t === 'mdia') for (const b of kids(moov, a.s + 8, a.e)) {
        if (b.t === 'mdhd') tr.ts = mdv.getUint32(b.s + 8 + (moov[b.s + 8] ? 20 : 12));
        if (b.t === 'hdlr') tr.vid = String.fromCharCode(...moov.subarray(b.s + 16, b.s + 20)) === 'vide';
      }
    }
    tracks[tr.id] = tr;
  }

  // 3. read every fragment: list samples (duration, size, flags, composition offset) and where their bytes are in the source
  const order = [];                                                                       // chunks in file order
  for (const m of top.filter(b => b.t === 'moof')) {
    const buf = new Uint8Array(await blob.slice(m.s, m.e).arrayBuffer()), v = new DataView(buf.buffer);
    for (const tf of kids(buf, 8, buf.length).filter(b => b.t === 'traf')) {
      let tr, base = m.s, def = {}, end = 0;
      for (const c of kids(buf, tf.s + 8, tf.e)) {
        if (c.t === 'tfhd') {
          const f = v.getUint32(c.s + 8) & 0xffffff; tr = tracks[v.getUint32(c.s + 12)]; let p = c.s + 16;
          def = { ...trex[tr.id] };
          if (f & 1) { base = Number(v.getBigUint64(p)); p += 8; }
          if (f & 2) p += 4;
          if (f & 8) { def.dur = v.getUint32(p); p += 4; }
          if (f & 0x10) { def.size = v.getUint32(p); p += 4; }
          if (f & 0x20) { def.flags = v.getUint32(p); p += 4; }
          end = base;
        }
        if (c.t === 'tfdt') { tr.t = v.getUint8(c.s + 8) ? Number(v.getBigUint64(c.s + 12)) : v.getUint32(c.s + 12); }   // the real start time of this fragment (more reliable than the sample durations Chrome writes)
        if (c.t === 'trun') {
          const f = v.getUint32(c.s + 8) & 0xffffff, n = v.getUint32(c.s + 12); let p = c.s + 16, first = null, off = end;
          if (f & 1) { off = base + v.getInt32(p); p += 4; }
          if (f & 4) { first = v.getUint32(p); p += 4; }
          const start = off;
          for (let i = 0; i < n; i++) {
            const s = { dur: def.dur, size: def.size, flags: i === 0 && first !== null ? first : def.flags, cto: 0 };
            if (f & 0x100) { s.dur = v.getUint32(p); p += 4; }
            if (f & 0x200) { s.size = v.getUint32(p); p += 4; }
            if (f & 0x400) { s.flags = v.getUint32(p); p += 4; }
            if (f & 0x800) { s.cto = v.getInt32(p); p += 4; }
            s.dts = tr.t || 0; tr.t = s.dts + s.dur; tr.samples.push(s); off += s.size;
          }
          if (n) { const ch = { tr, n, src: start, len: off - start }; tr.chunks.push(ch); order.push(ch); }   // (empty runs are skipped)
          end = off;
        }
      }
    }
  }
  if (!order.length) return blob;
  for (const tr of Object.values(tracks)) for (let i = 0; i + 1 < tr.samples.length; i++) { const d = tr.samples[i + 1].dts - tr.samples[i].dts; if (d > 0) tr.samples[i].dur = d; }   // durations from the real timestamps

  // 4. new moov: copy the old one, replace the (empty) sample tables, fix all durations, drop mvex
  const rle = (arr, key) => { const o = []; for (const x of arr) { const k = key(x), l = o[o.length - 1]; if (l && l[1] === k) l[0]++; else o.push([1, k]); } return o; };
  const build = base => {
    let run = 0; for (const ch of order) { ch.out = base + run; run += ch.len; }
    const stbl = (tr, old) => {
      const S = tr.samples, parts = [];
      for (const k of kids(moov, old.s + 8, old.e)) if (k.t === 'stsd') parts.push(moov.slice(k.s, k.e));
      const stts = rle(S, s => s.dur); parts.push(box('stts', [u32(0, stts.length), ...stts.map(([c, d]) => u32(c, d))]));
      const sync = []; S.forEach((s, i) => { if (!(s.flags & 0x10000)) sync.push(i + 1); });
      if (tr.vid && sync.length < S.length) parts.push(box('stss', [u32(0, sync.length), ...sync.map(i => u32(i))]));
      if (S.some(s => s.cto)) { const neg = S.some(s => s.cto < 0), c = rle(S, s => s.cto); parts.push(box('ctts', [u32(neg ? 0x01000000 : 0, c.length), ...c.map(([n, o]) => u32(n, o))])); }
      const sc = []; tr.chunks.forEach((c, i) => { if (!sc.length || sc[sc.length - 1][1] !== c.n) sc.push([i + 1, c.n]); });
      parts.push(box('stsc', [u32(0, sc.length), ...sc.map(([f, n]) => u32(f, n, 1))]));
      parts.push(box('stsz', [u32(0, 0, S.length), ...S.map(s => u32(s.size))]));
      parts.push(box('stco', [u32(0, tr.chunks.length), ...tr.chunks.map(c => u32(c.out))]));
      return box('stbl', parts);
    };
    const secs = Math.max(...Object.values(tracks).map(t => t.samples.reduce((a, s) => a + s.dur, 0) / t.ts));
    const setDur = (b, off, secsVal, ts) => {                                           // b = copy of a box, off = offset of its duration field
      const v = new DataView(b.buffer), d = Math.round(secsVal * ts), ver = b[8];
      const o = off(ver); if (ver) v.setBigUint64(o, BigInt(d)); else v.setUint32(o, d);
    };
    const walk = (s, e, tr) => cat(kids(moov, s, e).map(k => {
      const raw = moov.slice(k.s, k.e);
      if (k.t === 'mvex') return new Uint8Array(0);
      if (k.t === 'trak') { const id = (() => { for (const a of kids(moov, k.s + 8, k.e)) if (a.t === 'tkhd') return mdv.getUint32(a.s + 8 + (moov[a.s + 8] ? 20 : 12)); })(); return box('trak', walk(k.s + 8, k.e, tracks[id])); }
      if (k.t === 'mdia' || k.t === 'minf') return box(k.t, walk(k.s + 8, k.e, tr));
      if (k.t === 'stbl') return stbl(tr, k);
      if (k.t === 'mvhd') { setDur(raw, ver => ver ? 32 : 24, secs, mvTs); return raw; }
      if (k.t === 'tkhd') { setDur(raw, ver => ver ? 36 : 28, tr.samples.reduce((a, s) => a + s.dur, 0) / tr.ts, mvTs); return raw; }
      if (k.t === 'mdhd') { setDur(raw, ver => ver ? 32 : 24, tr.samples.reduce((a, s) => a + s.dur, 0) / tr.ts, tr.ts); return raw; }
      return raw;
    }));
    return box('moov', walk(8, moov.length, null));
  };
  const ftyp = new Uint8Array(await blob.slice(ft.s, ft.e).arrayBuffer());
  const total = order.reduce((a, c) => a + c.len, 0), size = ftyp.length + build(0).length + 8;   // size does not depend on the offsets
  const out = build(size);
  const head = new Uint8Array(8); new DataView(head.buffer).setUint32(0, total + 8); head.set([0x6d, 0x64, 0x61, 0x74], 4);   // 'mdat'
  return new Blob([ftyp, out, head, ...order.map(c => blob.slice(c.src, c.src + c.len))], { type: 'video/mp4' });
}
if (typeof module !== 'undefined') module.exports = mp4fix;
