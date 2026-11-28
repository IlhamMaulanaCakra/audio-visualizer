// Vercel function: GET /api/itunes?term=...   (small, stateless; see lib/music.js)
module.exports = require('../lib/music.js').itunes;
