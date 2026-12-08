import crypto from 'node:crypto';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { inTransaction } from './db';
import { unprocessable } from './errors';

export interface StoredResponse {
  status: number;
  body: unknown;
  replayed: boolean;
}

class AlreadyProcessed extends Error {}

/**
 * Runs a money-moving operation at most once per Idempotency-Key.
 *
 * The key is inserted in the SAME transaction as the operation, so the two
 * are committed together or not at all. If a retry arrives while the first
 * request is still running, MySQL makes the retry's INSERT wait on the
 * first one's lock; once the first commits, the retry gets a duplicate-key
 * error and is answered with the stored response instead of running again.
 * If the operation fails, the transaction rolls back and the key is freed,
 * so the client can retry.
 */
export async function runIdempotent(
  pool: Pool,
  key: string,
  endpoint: string,
  requestBody: unknown,
  status: number,
  operation: (conn: PoolConnection) => Promise<unknown>,
): Promise<StoredResponse> {
  const hash = crypto.createHash('sha256').update(JSON.stringify(requestBody ?? {})).digest('hex');
  try {
    const body = await inTransaction(pool, async (conn) => {
      try {
        await conn.query('INSERT INTO idempotency_keys (idem_key, endpoint, request_hash) VALUES (?, ?, ?)',
          [key, endpoint, hash]);
      } catch (err) {
        if ((err as { code?: string }).code === 'ER_DUP_ENTRY') throw new AlreadyProcessed();
        throw err;
      }
      const result = await operation(conn);
      await conn.query(
        'UPDATE idempotency_keys SET status_code = ?, response_body = ? WHERE idem_key = ? AND endpoint = ?',
        [status, JSON.stringify(result), key, endpoint],
      );
      return result;
    });
    return { status, body, replayed: false };
  } catch (err) {
    if (!(err instanceof AlreadyProcessed)) throw err;
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT request_hash, status_code, response_body FROM idempotency_keys WHERE idem_key = ? AND endpoint = ?',
      [key, endpoint],
    );
    const stored = rows[0];
    if (stored.request_hash !== hash) {
      throw unprocessable('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body');
    }
    return { status: stored.status_code, body: stored.response_body, replayed: true };
  }
}
