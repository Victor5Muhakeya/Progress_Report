import 'dotenv/config';
import pg from 'pg';
import fs from 'node:fs';

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: true, ca: fs.readFileSync('./certs/supabase-ca.crt','utf8') }
});
const r = await pool.query("SELECT proname FROM pg_proc WHERE proname = 'create_first_administrator'");
console.log(r.rows);
await pool.end();