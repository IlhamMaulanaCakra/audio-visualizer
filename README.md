# Audio Visualizer

Import your audio or video files, build playlists, and export NCS-style visualizer videos (MP4, 720p 60 fps recommended).

**Where your songs live:** in your browser (IndexedDB), on the device you use. Nothing is stored on a server.
That is what makes it work on Vercel, whose functions cannot store files and reject uploads over 4.5 MB.
Clearing the site's data in your browser deletes the library. The library is per browser and per device.

## Features

- **Audio & Video import:** Supports both audio (`.mp3`, `.wav`, `.flac`, `.ogg`, `.m4a`, etc.) and video (`.mp4`, `.webm`, `.mov`, `.mkv`, etc.). Imported videos are scanned for title, artist, album cover (for the spinning vinyl), BPM, and genre just like audio, while the video plays in sync as the background (toggleable with **Video bg**).
- **Playlists & library:** Drag to reorder, search + sort, duplicate check, backup/restore to one `.avlib` file, remembers your last song and position.
- **Customizable visualizer:** Separate **Disc**, **Info**, **Video bg**, and **Lyrics** toggles; 16:9 / 9:16 / 1:1 shapes; 7 horizontal bar styles (**Classic**, **Rounded glow**, **Mirrored**, **Smooth wave**, **LED blocks**, **Floating peaks**, **Glowing dots**), bar count, width, sensitivity, glow, custom font, and watermark.
- **Timed lyrics:** Found online (LRCLIB), imported (`.lrc` / `.txt`), pasted, timed by tapping, or auto-timed line-by-line (`[mm:ss.xx]`) via **AI Auto-time** (Groq Whisper — adds timing to plain lyrics or transcribes from audio). Smooth progressive karaoke color sweep under the bars, plus optional Romaji (background Web Worker) or English translation second line.
- **MP4 export:** Export the full song or a selected section with fade in/out and live progress. Phones default to a light 480p30 preview/export; PCs default to 720p60.

## Run locally

```bash
npm start            # Node 18+  ->  http://localhost:3000
```

- **Optional (AI Auto-time lyrics):** Create a `.env` file with `GROQ_API_KEY=your_key` (or paste your key inside the **Lyrics…** window).
- **Optional (cleanest MP4 export):** Install [ffmpeg](https://ffmpeg.org). The local server then re-encodes exports to a clean constant-frame-rate H.264 + AAC MP4. Without it, Chrome / Edge export their own MP4.
- To open it from your phone on the same Wi-Fi: `HOST=0.0.0.0 npm start`.

## Deploy on Vercel

1. Push this folder to GitHub.
2. In Vercel: **Add New > Project**, pick the repo, click **Deploy**. `vercel.json` sets everything (no build step).
3. *(Optional, for AI Auto-time lyrics)* Add `GROQ_API_KEY` in Vercel → **Settings → Environment Variables** and redeploy.

## Files

| File | What it does |
| --- | --- |
| `public/index.html` | the whole app (player, playlists, visualizer, lyrics, export) |
| `public/analyzer.js` | tempo + genre guess for each track |
| `public/lrc-ai.js` | browser-side vocal-boost audio prep + line-level AI timing alignment |
| `public/romaji-worker.js` | background Web Worker for Japanese dictionary loading & tokenization |
| `public/mp4fix.js` | fixes the wrong durations phones write into MP4 exports |
| `lib/music.js`, `api/*.js` | stateless helpers: song info, album art, lyrics lookup, translation, Groq Whisper timing |
| `server.js` | local server for `npm start` (reads `.env` if present) |
| `vercel.json` | Vercel settings (including 60s timeout for `/api/transcribe`) |
