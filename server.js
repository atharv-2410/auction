const http = require('node:http');
const { openDatabase } = require('./src/db');
const { createAppHandler } = require('./src/app');

async function createAppServer(options = {}) {
  const db = options.db || await openDatabase(options.dbPath);
  const { handleRequest, closeAll } = createAppHandler({
    getDb: async () => db,
    publicDir: options.publicDir,
    isServerless: false
  });

  const server = http.createServer(handleRequest);
  server.closeAll = async () => {
    closeAll();
    server.close();
    if (typeof db.close === 'function') await db.close();
  };

  return { server, db };
}

if (require.main === module) {
  const port = parseInt(process.env.PORT || '3000', 10);
  const host = process.env.HOST || '0.0.0.0';
  createAppServer()
    .then(({ server }) => {
      server.listen(port, host, () => {
        console.log(`Player Auction Desk server listening at http://localhost:${port}`);
      });
    })
    .catch((err) => {
      console.error('Failed to start server:', err);
      process.exit(1);
    });
}

module.exports = { createAppServer };
