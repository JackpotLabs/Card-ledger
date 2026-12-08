import fs from 'node:fs';
import path from 'node:path';
import mysql, { type Pool, type PoolConnection } from 'mysql2/promise';

export function createPool(url = process.env.DATABASE_URL ?? 'mysql://ledger:ledger@127.0.0.1:3306/ledger'): Pool {
  return mysql.createPool({
    uri: url,
    connectionLimit: 20,
    decimalNumbers: true,
    multipleStatements: true, // only needed for migrate()
    // MySQL 8's default auth plugin needs the server's RSA key on a non-TLS
    // connection. Fine on a private Docker network (docker-compose, CI);
    // in production, connect over TLS instead and leave this off.
    allowPublicKeyRetrieval: process.env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL === 'true',
  });
}

export async function migrate(pool: Pool): Promise<void> {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8');
  await pool.query(sql);
}

/** Runs fn inside a transaction. Commits if it returns, rolls back if it throws. */
export async function inTransaction<T>(pool: Pool, fn: (conn: PoolConnection) => Promise<T>): Promise<T> {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}
