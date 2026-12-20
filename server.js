// Tiny local server, no dependencies. Run: npm start  ->  http://localhost:3000
// Your songs, covers, backgrounds and playlists are stored in your BROWSER (IndexedDB), so this server only serves the page
// plus small helpers: song-info search, album-art relay (lib/music.js) and an optional ffmpeg MP4 converter.
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const { spawn } = require('child_process');
const music = require('./lib/music.js');

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const PUB = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

const testBin = (bin, arg) => new Promise(ok => { const c = spawn(bin, [arg], { stdio: 'ignore' }); c.on('error', () => ok(false)); c.on('close', code => ok(code === 0)); });
const findExe = (dir, target, depth = 0) => {
  if (depth > 3 || !fs.existsSync(dir)) return null;
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isFile() && ent.name.toLowerCase() === target) return full;
      if (ent.isDirectory()) { const hit = findExe(full, target, depth + 1); if (hit) return hit; }
    }
  } catch {}
  return null;
};
async function resolveBin(name, arg) {
  if (await testBin(name, arg)) return name;
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || '', exe = name.toLowerCase() + '.exe';
    const link = path.join(local, 'Microsoft', 'WinGet', 'Links', exe);
    if (fs.existsSync(link) && await testBin(link, arg)) return link;
    const hit = findExe(path.join(local, 'Microsoft', 'WinGet', 'Packages'), exe);
    if (hit && await testBin(hit, arg)) return hit;
  }
  return null;
}

let ffmpegBin = 'ffmpeg', hasFfmpeg = false;
const ffmpeg = (args, signal) => new Promise(ok => { const c = spawn(ffmpegBin, args, { stdio: 'ignore', signal }); c.on('error', () => ok(-1)); c.on('close', ok); });
const ffReady = resolveBin('ffmpeg', '-version').then(bin => {
  if (bin) { ffmpegBin = bin; hasFfmpeg = true; }
  console.log(hasFfmpeg ? 'ffmpeg found: exports are re-encoded to a clean H.264 + AAC MP4' : "ffmpeg not found: exports use the browser's own MP4 (install ffmpeg for the cleanest result)");
});
const rm = f => fs.rmSync(f, { force: true });
const sendJson = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

// Optional local-only YouTube fetcher (gitignored)
let yt = null;
try {
  yt = require('./lib/yt.js')({ resolveBin, ffReady, getFfmpeg: () => ({ hasFfmpeg, ffmpegBin }) });
} catch {}

http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x'), p = u.pathname;

    if (req.method === 'GET' && p === '/api/ffmpeg') {
      await Promise.all([ffReady, yt ? yt.ready : Promise.resolve()]);
      return sendJson(res, 200, { ffmpeg: hasFfmpeg, ytdlp: yt ? yt.has() : false });
    }
    if (req.method === 'GET' && p === '/api/itunes') return music.itunes(req, res);
    if (req.method === 'GET' && p === '/api/art') return music.art(req, res);
    if (req.method === 'GET' && p === '/api/artist') return music.artist(req, res);
    if (req.method === 'GET' && p === '/api/lyrics') return music.lyrics(req, res);
    if (req.method === 'GET' && p === '/api/translate') return music.translate(req, res);

    if (req.method === 'POST' && p === '/api/convert') {
      await ffReady;
      if (!hasFfmpeg) { res.writeHead(501); return res.end('ffmpeg not available'); }
      const tmp = path.join(os.tmpdir(), 'av-' + Date.now() + Math.random().toString(36).slice(2, 6)), inp = tmp + '.rec', out = tmp + '.mp4';
      const MAX_BYTES = 500e6;
      try {
        await new Promise((ok, no) => {
          const w = fs.createWriteStream(inp); let bytes = 0, failed = false;
          const fail = err => { if (failed) return; failed = true; w.destroy(); rm(inp); no(err); };
          req.on('data', ch => { bytes += ch.length; if (bytes > MAX_BYTES) fail(Object.assign(new Error('too large'), { code: 413 })); });
          req.on('aborted', () => fail(new Error('aborted')));
          req.on('error', fail); w.on('error', fail); w.on('finish', ok);
          req.pipe(w);
        });
      } catch (e) {
        rm(inp);
        if (!res.headersSent) { res.writeHead(e.code === 413 ? 413 : 400); res.end(e.code === 413 ? 'file too large' : 'upload interrupted'); }
        return;
      }
      const ac = new AbortController();
      res.on('close', () => { if (!res.writableEnded) ac.abort(); });
      const fps = Math.min(60, Math.max(24, +u.searchParams.get('fps') || 30));
      const code = await ffmpeg(['-y', '-i', inp, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-vf', 'scale=out_range=tv,format=yuv420p', '-r', String(fps), '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out], ac.signal);
      rm(inp);
      if (code !== 0 || ac.signal.aborted) { rm(out); if (!res.headersSent) { res.writeHead(500); res.end('conversion failed'); } return; }
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      const rs = fs.createReadStream(out);
      rs.on('error', () => { rm(out); if (!res.writableEnded) res.end(); });
      return rs.pipe(res).on('close', () => rm(out));
    }

    if (req.method === 'POST' && p === '/api/yt') {
      if (!yt) return sendJson(res, 501, { error: 'YouTube import is disabled' });
      return yt.handle(req, res);
    }

    if (req.method === 'GET') {
      const file = path.join(PUB, p === '/' ? 'index.html' : path.basename(p));
      return fs.readFile(file, (err, data) => {
        if (err) { res.writeHead(404); return res.end('Not found'); }
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
        res.end(data);
      });
    }
    res.writeHead(404); res.end('Not found');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) { res.writeHead(500); res.end('server error'); }
  }
}).listen(PORT, HOST, () => console.log(`Audio Visualizer running -> http://localhost:${PORT}`));
