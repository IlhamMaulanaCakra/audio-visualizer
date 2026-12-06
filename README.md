# Audio Visualizer

Import your audio or video files, build playlists, and export NCS-style visualizer videos (MP4, 720p 60 fps recommended).

**Where your songs live:** in your browser (IndexedDB), on the device you use. Nothing is uploaded to a server.
That is what makes it work on Vercel, whose functions cannot store files and reject uploads over 4.5 MB.
Clearing the site's data in your browser deletes the library. The library is per browser and per device.

## Features

- **Audio & Video import + Smart Auto-Fix:** Supports both audio (`.mp3`, `.wav`, `.flac`, `.ogg`, `.m4a`, etc.) and video (`.mp4`, `.webm`, `.mov`, `.mkv`, etc.) via button or full-window drag-and-drop. Automatically cleans imported filenames and tags (including Japanese, Korean, and Chinese titles/artists), looks up official song metadata via regional iTunes + Deezer fallback, and fills album cover art, artist profile picture (`/api/artist`), and blurred background. Includes **Auto-fix all** to batch-fix existing library tracks.
- **Playlists & library:** Drag to reorder, search + sort, duration & synced-lyrics (`♪`) badges, duplicate check, backup/restore to one `.avlib` file, **Repeat** (`off` / `all` / `Repeat 1`) + **Shuffle** with history, lock-screen media controls with cover art (desktop & mobile), `?` keyboard shortcuts, and remembers your last song and position.
- **Customizable visualizer:** 4096-FFT framerate-independent bar physics, separate **Disc**, **Info**, **Video bg**, and **Lyrics** toggles (toggling Disc off keeps bars in place), **Blur** & **Dim** sliders, 16:9 / 9:16 / 1:1 shapes, 11 horizontal bar styles (**Classic**, **Rounded glow**, **Mirrored**, **Smooth wave**, **Mirrored wave**, **Aurora waves**, **LED blocks**, **Floating peaks**, **Glowing dots**, **Neon outline**, **Split bars**), 3 disc designs (**Classic vinyl**, **Full cover CD**, **Square cover**), bars opacity, bars/disc/lyrics size sliders, interactive **Edit layout** (drag to move, corner handle or mouse wheel to resize per aspect ratio), built-in & custom **Presets**, custom font, watermark, and thumbnail previews in **Edit**.
- **Lyrics:** Found online (LRCLIB), imported (`.lrc` / `.txt`), or pasted; interactive **Timing list** with auto-scroll, click-to-jump, `±0.1s` nudge, and **Tap timing** (Undo/Rewind/Pause & resume from any line); smooth progressive karaoke highlight under the bars, plus optional 2nd line (Romaji via Web Worker or English) and selectable 3rd language line.
- **MP4 export:** Export the full song or a selected section (shown on the seek bar) with fade in/out, `[Song] - [Artist]` export filenames, playback locks while recording, and live progress. Phones default to a light 480p30 preview/export; PCs default to 720p60.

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
| `public/index.html` | the whole app (player, playlists, visualizer, lyrics, export) |
| `public/analyzer.js` | tempo + genre guess for each track (also runs as a Web Worker) |
| `public/romaji-worker.js` | background Web Worker for Japanese dictionary loading & tokenization |
| `public/mp4fix.js` | fixes wrong durations and A/V start offsets in fragmented MP4 exports |
| `lib/music.js`, `api/*.js` | tiny stateless helpers: song info (`itunes.js`), artist profile picture (`artist.js`), album art (`art.js`), lyrics lookup (`lyrics.js`), translation (`translate.js`) |
| `server.js` | local server for `npm start` |
| `vercel.json` | Vercel settings |
