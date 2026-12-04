const { getSupabaseClient } = require('../src/supabase');
const { createAppHandler } = require('../src/app');

const { handleRequest } = createAppHandler({
  getSupabase: async () => getSupabaseClient(),
  isServerless: true
});

module.exports = async (req, res) => {
  return handleRequest(req, res);
};
