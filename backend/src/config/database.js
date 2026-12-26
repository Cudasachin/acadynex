const { Pool } = require('pg');
require('dotenv').config();

const pool = new Pool({
  host: process.env.DB_HOST,
  port: process.env.DB_PORT,
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  max: 20,                        // 20 is sufficient for this workload; 30 wastes RAM on a small VPS
  idleTimeoutMillis: 30000,       // Release idle clients after 30s (was 60s)
  connectionTimeoutMillis: 10000, // Wait up to 10s for a connection during bursts
  statement_timeout: 15000,       // Abort runaway queries after 15s
  idle_in_transaction_session_timeout: 30000, // Reclaim abandoned transactions after 30s
  // Store and return all timestamps in UTC. Conversion to IST happens only at
  // the display layer (frontend).
  //
  // This used to be a `pool.on('connect')` handler that issued
  // `client.query("SET timezone = 'UTC'")`. The handler ran the query WITHOUT
  // awaiting it, so the client was handed to the first borrower while the SET
  // was still in flight: node-postgres logged "Calling client.query() when the
  // client is already executing a query" on every new connection, the promise
  // was unhandled (a failed SET would have taken the process down as an
  // unhandled rejection), and pg@9 turns that race into a hard error.
  //
  // `options` is a PostgreSQL startup parameter, so the server applies
  // `-c timezone=UTC` during the handshake: no extra round trip, no race, and
  // it cannot be skipped by a borrower that grabs the client first.
  options: '-c timezone=UTC',
});

pool.on('error', (err) => {
  // Log the error but DO NOT crash the process — a single idle client error
  // should never take down the entire backend.
  console.error('❌ Unexpected database pool error (non-fatal):', err.message);
});

module.exports = pool;
