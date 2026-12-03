const { getSharedDb } = require('../src/db');
const { createAppHandler } = require('../src/app');

const { handleRequest } = createAppHandler({
  getDb: getSharedDb,
  isServerless: true
});

module.exports = async (req, res) => {
  return handleRequest(req, res);
};
