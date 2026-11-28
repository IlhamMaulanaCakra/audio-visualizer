# Audio Visualizer

Import your songs, build playlists, and export NCS-style visualizer videos (MP4, 720p 60 fps recommended).

**Where your songs live:** in your browser (IndexedDB), on the device you use. Nothing is uploaded to a server.
That is what makes it work on Vercel, whose functions cannot store files and reject uploads over 4.5 MB.
Clearing the site's data in your browser deletes the library. The library is per browser and per device.

## Features

Playlists (drag to reorder), search + sort, duplicate check, backup/restore to one `.avlib` file, remembers your last song,
vinyl + bars design in 16:9 / 9:16 / 1:1, export a section with fade in/out and live progress.
Lyrics: found online (LRCLIB), imported (.lrc / .txt) or pasted, edited and timed by tapping; karaoke under the bars, optional romaji or English translation line.
Phones get a light 480p30 preview and export by default; PCs default to 720p60.

## Run locally

```bash
npm start            # Node 18+  ->  http://localhost:3000
```

Optional: install [ffmpeg](https://ffmpeg.org). The local server then re-encodes exports to a clean constant-frame-rate H.264 + AAC MP4.
Without it, Chrome / Edge export their own MP4.
To open it from your phone on the same Wi-Fi: `HOST=0.0.0.0 npm start`.

## Deploy on Vercel

1. Push this folder to GitHub.
2. In Vercel: **Add New > Project**, pick the repo, click **Deploy**. `vercel.json` sets everything (no build step).

## Files

| File | What it does |
| --- | --- |
| `public/index.html` | the whole app (player, playlists, visualizer, export) |
| `public/analyzer.js` | tempo + genre guess for each song |
| `lib/music.js`, `api/*.js` | tiny stateless helpers: song info, album art, lyrics lookup, translation |
| `public/mp4fix.js` | fixes the wrong durations phones write into MP4 exports |
| `server.js` | local server for `npm start` |
| `vercel.json` | Vercel settings |
