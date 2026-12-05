// Chrome on Android records "fragmented" MP4 files whose track durations are wrong (a 41 s video can claim ~1 s, so gallery apps and editors show only a second).
// mp4fix(blob) rewrites such a file into a normal MP4 (sample tables + correct durations + A/V start offset). Video and audio data are copied untouched, nothing is re-encoded.
// Returns the same blob when it is already a normal MP4. Works in the browser and in Node 18+ (for tests).
async function mp4fix(blob) {
  const rd = async (a, b) => new DataView(await blob.slice(a, b).arrayBuffer());
  const tag = (v, o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  const kids = (buf, s, e) => {                 // child boxes of buf[s..e] (handles 64-bit sizes & strict bounds)
    const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength), out = [];
    for (let p = s; p + 8 <= e;) {
      let sz = v.getUint32(p), h = 8;
      if (sz === 1) { if (p + 16 > e) break; sz = Number(v.getBigUint64(p + 8)); h = 16; }
      else if (sz === 0) sz = e - p;
      if (sz < h || p + sz > e) break;
      out.push({ t: tag(v, p + 4), s: p, e: p + sz, h });
      p += sz;
    }
    return out;
  };
  const cat = parts => { const o = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let p = 0; for (const x of parts) { o.set(x, p); p += x.length; } return o; };
  const box = (t, parts) => { const body = cat([].concat(parts)), o = new Uint8Array(8 + body.length), v = new DataView(o.buffer); v.setUint32(0, o.length); for (let i = 0; i < 4; i++) o[4 + i] = t.charCodeAt(i); o.set(body, 8); return o; };
  const u32 = (...n) => { const o = new Uint8Array(4 * n.length), v = new DataView(o.buffer); n.forEach((x, i) => v.setUint32(i * 4, x >>> 0)); return o; };
  const i32 = (...n) => { const o = new Uint8Array(4 * n.length), v = new DataView(o.buffer); n.forEach((x, i) => v.setInt32(i * 4, x | 0)); return o; };

  // 1. top-level boxes
  const top = []; let pos = 0;
  while (pos + 8 <= blob.size) {
    const h = await rd(pos, Math.min(blob.size, pos + 16)); let sz = h.getUint32(0), hdr = 8; const t = tag(h, 4);
    if (sz === 1) { if (h.byteLength < 16) break; sz = Number(h.getBigUint64(8)); hdr = 16; } else if (sz === 0) sz = blob.size - pos;
    if (sz < hdr || pos + sz > blob.size) break; top.push({ t, s: pos, e: pos + sz }); pos += sz;
  }
  const ft = top.find(b => b.t === 'ftyp'), mv = top.find(b => b.t === 'moov');
  if (!ft || !mv || !top.some(b => b.t === 'moof')) return blob;                       // not fragmented: nothing to do
  const moov = new Uint8Array(await blob.slice(mv.s, mv.e).arrayBuffer()), mdv = new DataView(moov.buffer);

  // 2. tracks and the defaults from mvex/trex
  const tracks = {}, trex = {}; let mvTs = 1000;
  for (const k of kids(moov, 8, moov.length)) {
    if (k.t === 'mvhd') mvTs = mdv.getUint32(k.s + k.h + (moov[k.s + k.h] ? 20 : 12)) || 1000;
    if (k.t === 'mvex') for (const x of kids(moov, k.s + k.h, k.e)) if (x.t === 'trex') trex[mdv.getUint32(x.s + x.h + 4)] = { dur: mdv.getUint32(x.s + x.h + 12), size: mdv.getUint32(x.s + x.h + 16), flags: mdv.getUint32(x.s + x.h + 20) };
    if (k.t !== 'trak') continue;
    const tr = { box: k, ts: 0, samples: [], chunks: [], vid: false };
    for (const a of kids(moov, k.s + k.h, k.e)) {
      if (a.t === 'tkhd') tr.id = mdv.getUint32(a.s + a.h + (moov[a.s + a.h] ? 20 : 12));
      if (a.t === 'mdia') for (const b of kids(moov, a.s + a.h, a.e)) {
        if (b.t === 'mdhd') tr.ts = mdv.getUint32(b.s + b.h + (moov[b.s + b.h] ? 20 : 12));
        if (b.t === 'hdlr') tr.vid = String.fromCharCode(...moov.subarray(b.s + b.h + 8, b.s + b.h + 12)) === 'vide';
      }
    }
    if (tr.id != null) tracks[tr.id] = tr;
  }

  // 3. read every fragment: list samples (duration, size, flags, composition offset) and where their bytes are in the source
  const order = [];                                                                       // chunks in file order
  for (const m of top.filter(b => b.t === 'moof')) {
    const buf = new Uint8Array(await blob.slice(m.s, m.e).arrayBuffer()), v = new DataView(buf.buffer);
    for (const tf of kids(buf, 8, buf.length).filter(b => b.t === 'traf')) {
      let tr, base = m.s, def = { dur: 0, size: 0, flags: 0 }, end = 0;
      for (const c of kids(buf, tf.s + tf.h, tf.e)) {
        if (c.t === 'tfhd') {
          const f = v.getUint32(c.s + c.h) & 0xffffff; tr = tracks[v.getUint32(c.s + c.h + 4)];
          if (!tr) break;
          let p = c.s + c.h + 8;
          const tx = trex[tr.id] || {};
          def = { dur: tx.dur || 0, size: tx.size || 0, flags: tx.flags || 0 };
          if (f & 1) { base = Number(v.getBigUint64(p)); p += 8; }
          if (f & 2) p += 4;
          if (f & 8) { def.dur = v.getUint32(p); p += 4; }
          if (f & 0x10) { def.size = v.getUint32(p); p += 4; }
          if (f & 0x20) { def.flags = v.getUint32(p); p += 4; }
          end = base;
        }
        if (!tr) continue;
        if (c.t === 'tfdt') { tr.t = v.getUint8(c.s + c.h) ? Number(v.getBigUint64(c.s + c.h + 4)) : v.getUint32(c.s + c.h + 4); }   // the real start time of this fragment
        if (c.t === 'trun') {
          const f = v.getUint32(c.s + c.h) & 0xffffff, n = v.getUint32(c.s + c.h + 4); let p = c.s + c.h + 8, first = null, off = end;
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
  for (const tr of Object.values(tracks)) {
    const S = tr.samples;
    for (let i = 0; i + 1 < S.length; i++) { const d = S[i + 1].dts - S[i].dts; if (d > 0) S[i].dur = d; }   // durations from real timestamps
    if (S.length >= 2) {
      const prev = S[S.length - 2].dur, last = S[S.length - 1];
      if (prev > 0 && (last.dur <= 0 || last.dur > prev * 4 || last.dur < prev * 0.25)) last.dur = prev;     // patch bad final sample duration
    }
  }

  // Compute per-track initial tfdt start offset so audio/video tracks stay in sync via edts/elst
  const trSecs = tr => tr.ts > 0 ? tr.samples.reduce((a, s) => a + s.dur, 0) / tr.ts : 0;
  const active = Object.values(tracks).filter(t => t.samples.length && t.ts > 0);
  const minStart = active.length ? Math.min(...active.map(t => t.samples[0].dts / t.ts)) : 0;
  for (const tr of active) tr.delay = Math.max(0, tr.samples[0].dts / tr.ts - minStart);

  // 4. new moov: copy the old one, replace the (empty) sample tables, fix all durations, add edts if delayed, drop mvex
  const rle = (arr, key) => { const o = []; for (const x of arr) { const k = key(x), l = o[o.length - 1]; if (l && l[1] === k) l[0]++; else o.push([1, k]); } return o; };
  const build = base => {
    let run = 0; for (const ch of order) { ch.out = base + run; run += ch.len; }
    const stbl = (tr, old) => {
      const S = tr.samples, parts = [];
      for (const k of kids(moov, old.s + old.h, old.e)) if (k.t === 'stsd') parts.push(moov.slice(k.s, k.e));
      const stts = rle(S, s => s.dur); parts.push(box('stts', [u32(0, stts.length), ...stts.map(([c, d]) => u32(c, d))]));
      const sync = []; S.forEach((s, i) => { if (!(s.flags & 0x10000)) sync.push(i + 1); });
      if (tr.vid && sync.length > 0 && sync.length < S.length) parts.push(box('stss', [u32(0, sync.length), ...sync.map(i => u32(i))]));
      if (S.some(s => s.cto)) { const neg = S.some(s => s.cto < 0), c = rle(S, s => s.cto); parts.push(box('ctts', [u32(neg ? 0x01000000 : 0, c.length), ...c.map(([n, o]) => u32(n, o))])); }
      const sc = []; tr.chunks.forEach((c, i) => { if (!sc.length || sc[sc.length - 1][1] !== c.n) sc.push([i + 1, c.n]); });
      parts.push(box('stsc', [u32(0, sc.length), ...sc.map(([f, n]) => u32(f, n, 1))]));
      parts.push(box('stsz', [u32(0, 0, S.length), ...S.map(s => u32(s.size))]));
      parts.push(box('stco', [u32(0, tr.chunks.length), ...tr.chunks.map(c => u32(c.out))]));
      return box('stbl', parts);
    };
    const secs = Math.max(0, ...active.map(t => trSecs(t) + (t.delay || 0)));
    const setDur = (b, off, secsVal, ts) => {                                           // b = copy of a box, off = offset of its duration field
      if (!isFinite(secsVal) || !ts) return;
      const v = new DataView(b.buffer), d = Math.max(0, Math.round(secsVal * ts)), ver = b[8];
      const o = off(ver); if (ver) v.setBigUint64(o, BigInt(d)); else v.setUint32(o, d);
    };
    const walk = (s, e, tr) => cat(kids(moov, s, e).map(k => {
      const raw = moov.slice(k.s, k.e);
      if (k.t === 'mvex') return new Uint8Array(0);
      if (k.t === 'edts' && tr?.delay > 0.002) return new Uint8Array(0);                 // replaced by updated edts below
      if (k.t === 'trak') {
        const id = (() => { for (const a of kids(moov, k.s + k.h, k.e)) if (a.t === 'tkhd') return mdv.getUint32(a.s + a.h + (moov[a.s + a.h] ? 20 : 12)); })();
        const t = tracks[id], inner = walk(k.s + k.h, k.e, t);
        if (t?.delay > 0.002) {
          const elst = box('elst', [u32(0, 2), u32(Math.round(t.delay * mvTs)), i32(-1), u32(0x00010000), u32(Math.round(trSecs(t) * mvTs)), i32(0), u32(0x00010000)]);
          return box('trak', [inner, box('edts', elst)]);
        }
        return box('trak', inner);
      }
      if (k.t === 'mdia' || k.t === 'minf') return box(k.t, walk(k.s + k.h, k.e, tr));
      if (k.t === 'stbl') return stbl(tr, k);
      if (k.t === 'mvhd') { setDur(raw, ver => ver ? 32 : 24, secs, mvTs); return raw; }
      if (k.t === 'tkhd') { setDur(raw, ver => ver ? 36 : 28, tr ? trSecs(tr) + (tr.delay || 0) : 0, mvTs); return raw; }
      if (k.t === 'mdhd') { setDur(raw, ver => ver ? 32 : 24, tr ? trSecs(tr) : 0, tr?.ts || 0); return raw; }
      return raw;
    }));
    return box('moov', walk(8, moov.length, null));
  };
  const ftyp = new Uint8Array(await blob.slice(ft.s, ft.e).arrayBuffer());
  const total = order.reduce((a, c) => a + c.len, 0), size = ftyp.length + build(0).length + 8;   // size does not depend on the offsets
  const out = build(size);
  const head = new Uint8Array(8); new DataView(head.buffer).setUint32(0, total + 8); head.set([0x6d, 0x64, 0x61, 0x74], 4);   // 'mdat'
  // Coalesce contiguous source byte ranges so fewer Blob slices are created
  const slices = [];
  for (const c of order) {
    const prev = slices[slices.length - 1];
    if (prev && prev.e === c.src) prev.e = c.src + c.len;
    else slices.push({ s: c.src, e: c.src + c.len });
  }
  return new Blob([ftyp, out, head, ...slices.map(x => blob.slice(x.s, x.e))], { type: 'video/mp4' });
}
if (typeof module !== 'undefined') module.exports = mp4fix;
