// Vercel serverless entry point: re-exports the Express app from ../server.js
// (server.js only calls app.listen() when VERCEL is not set).
module.exports = require("../server");
