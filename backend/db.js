const { Pool } = require('pg');
require('dotenv').config();

// Hosted PostgreSQL typically requires TLS; local PostgreSQL normally does not.
// Never disable certificate verification in application code.
const connectionString = process.env.DATABASE_URL;
const pool = new Pool({
  connectionString,
  ...(process.env.DATABASE_SSL === 'true' ? { ssl: { rejectUnauthorized: true } } : {})
});

module.exports = {
  query: (text, params) => pool.query(text, params),
  pool
};
