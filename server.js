// Tiny local server, no dependencies. Run: npm start  ->  http://localhost:3000
// Your songs, covers, backgrounds and playlists are stored in your BROWSER (IndexedDB), so this server only serves the page
// plus small helpers: song-info search, album-art relay (lib/music.js) and an optional ffmpeg MP4 converter.
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const { spawn } = require('child_process');
const music = require('./lib/music.js');

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';          // HOST=0.0.0.0 npm start  -> also reachable from your phone on the same Wi-Fi
const PUB = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

const ffmpeg = (args, signal) => new Promise(ok => { const c = spawn('ffmpeg', args, { stdio: 'ignore', signal }); c.on('error', () => ok(-1)); c.on('close', ok); });   // -1 = ffmpeg is not installed
let hasFfmpeg = false;
const ffReady = ffmpeg(['-version']).then(code => {
  hasFfmpeg = code === 0;
  console.log(hasFfmpeg ? 'ffmpeg found: exports are re-encoded to a clean H.264 + AAC MP4' : "ffmpeg not found: exports use the browser's own MP4 (install ffmpeg for the cleanest result)");
});
const rm = f => fs.rmSync(f, { force: true });

http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x'), p = u.pathname;

    if (req.method === 'GET' && p === '/api/ffmpeg') { await ffReady; res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ ffmpeg: hasFfmpeg })); }
    if (req.method === 'GET' && p === '/api/itunes') return music.itunes(req, res);
    if (req.method === 'GET' && p === '/api/art') return music.art(req, res);
    if (req.method === 'GET' && p === '/api/artist') return music.artist(req, res);
    if (req.method === 'GET' && p === '/api/lyrics') return music.lyrics(req, res);
    if (req.method === 'GET' && p === '/api/translate') return music.translate(req, res);

    if (req.method === 'POST' && p === '/api/convert') {      // browser recording -> clean H.264 + AAC MP4 (only when ffmpeg is installed)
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

    if (req.method === 'GET') {                                 // the page itself (public/ is flat: index.html, analyzer.js)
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
