// Vercel function: GET /api/art?u=...   (small, stateless; see lib/music.js)
module.exports = require('../lib/music.js').art;
