const http = require('node:http');
const { loadLocalEnv, getSupabaseClient } = require('./src/supabase');
const { createAppHandler } = require('./src/app');

loadLocalEnv();

async function createAppServer(options = {}) {
  const supabase = options.supabase || getSupabaseClient();
  const { handleRequest, closeAll } = createAppHandler({
    getSupabase: async () => supabase,
    publicDir: options.publicDir,
    isServerless: false
  });

  const server = http.createServer(handleRequest);
  server.closeAll = async () => {
    closeAll();
    server.close();
  };

  return { server, supabase };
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
