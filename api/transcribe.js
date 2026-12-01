// Vercel function: GET/POST /api/transcribe   (stateless Groq Whisper relay; see lib/music.js)
module.exports = require("../lib/music.js").transcribe;
