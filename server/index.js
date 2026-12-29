'use strict';

require('dotenv').config();
const { createPool } = require('./db.js');
const { createApp } = require('./app.js');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';

const pool = createPool();
const app = createApp(pool);

const server = app.listen(PORT, HOST, () => {
  console.log(`LIMS-Target server running at http://${HOST}:${PORT}`);
});

function shutdown() {
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
