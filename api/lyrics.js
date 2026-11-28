// Vercel function: GET /api/lyrics   (small, stateless; see lib/music.js)
module.exports = require("../lib/music.js").lyrics;
