import type { Pool, PoolConnection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { inTransaction } from './db';
import { conflict, notFound, unprocessable } from './errors';
import { pointsFor } from './rewards';

export interface Account {
  id: number;
  cardholder_name: string;
  credit_limit_cents: number;
  posted_balance_cents: number;
  pending_holds_cents: number;
  available_credit_cents: number;
  rewards_points: number;
}

export interface Authorization {
  id: number;
  account_id: number;
  merchant_name: string;
  mcc: string;
  amount_cents: number;
  captured_cents: number;
  refunded_cents: number;
  status: 'APPROVED' | 'DECLINED' | 'CAPTURED' | 'VOIDED';
  decline_reason: string | null;
}

type AccountRow = Omit<Account, 'available_credit_cents'> & RowDataPacket;
type AuthRow = Authorization & RowDataPacket;

function toAccount(row: AccountRow): Account {
  return {
    id: row.id,
    cardholder_name: row.cardholder_name,
    credit_limit_cents: row.credit_limit_cents,
    posted_balance_cents: row.posted_balance_cents,
    pending_holds_cents: row.pending_holds_cents,
    available_credit_cents: row.credit_limit_cents - row.posted_balance_cents - row.pending_holds_cents,
    rewards_points: row.rewards_points,
  };
}

function toAuth(row: AuthRow): Authorization {
  const { id, account_id, merchant_name, mcc, amount_cents, captured_cents, refunded_cents, status, decline_reason } = row;
  return { id, account_id, merchant_name, mcc, amount_cents, captured_cents, refunded_cents, status, decline_reason };
}

/**
 * Locks the account row until the transaction ends. Every money-moving
 * operation takes this lock first, so two requests on the same card are
 * applied one after the other and can never both spend the same credit.
 * Always locking the account before the authorization also keeps the lock
 * order the same everywhere, which avoids deadlocks.
 */
async function lockAccount(conn: PoolConnection, accountId: number): Promise<AccountRow> {
  const [rows] = await conn.query<AccountRow[]>('SELECT * FROM accounts WHERE id = ? FOR UPDATE', [accountId]);
  if (rows.length === 0) throw notFound('Account');
  return rows[0];
}

async function lockAuthorization(conn: PoolConnection, authId: number): Promise<{ account: AccountRow; auth: AuthRow }> {
  // Find the owning account without locking, then lock account -> authorization.
  const [found] = await conn.query<RowDataPacket[]>('SELECT account_id FROM authorizations WHERE id = ?', [authId]);
  if (found.length === 0) throw notFound('Authorization');
  const account = await lockAccount(conn, found[0].account_id);
  const [rows] = await conn.query<AuthRow[]>('SELECT * FROM authorizations WHERE id = ? FOR UPDATE', [authId]);
  return { account, auth: rows[0] };
}

async function getAuthIn(conn: PoolConnection | Pool, authId: number): Promise<Authorization> {
  const [rows] = await conn.query<AuthRow[]>('SELECT * FROM authorizations WHERE id = ?', [authId]);
  if (rows.length === 0) throw notFound('Authorization');
  return toAuth(rows[0]);
}

async function getAccountIn(conn: PoolConnection | Pool, accountId: number): Promise<Account> {
  const [rows] = await conn.query<AccountRow[]>('SELECT * FROM accounts WHERE id = ?', [accountId]);
  if (rows.length === 0) throw notFound('Account');
  return toAccount(rows[0]);
}

export class Ledger {
  constructor(private readonly pool: Pool) {}

  async createAccount(input: { cardholder_name: string; credit_limit_cents: number }): Promise<Account> {
    const [res] = await this.pool.query<ResultSetHeader>(
      'INSERT INTO accounts (cardholder_name, credit_limit_cents) VALUES (?, ?)',
      [input.cardholder_name, input.credit_limit_cents],
    );
    return this.getAccount(res.insertId);
  }

  getAccount(accountId: number): Promise<Account> {
    return getAccountIn(this.pool, accountId);
  }

  getAuthorization(authId: number): Promise<Authorization> {
    return getAuthIn(this.pool, authId);
  }

  async listEntries(accountId: number) {
    await this.getAccount(accountId);
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT id, type, amount_cents, points_delta, authorization_id, created_at
         FROM ledger_entries WHERE account_id = ? ORDER BY id`,
      [accountId],
    );
    return rows;
  }

  /**
   * Step 1 of a card purchase: the merchant asks "can this card spend $X?".
   * If there is enough available credit we place a hold; nothing is owed yet.
   * A decline is a normal business outcome, so it is recorded, not thrown.
   */
  authorize(
    accountId: number,
    input: { merchant_name: string; mcc: string; amount_cents: number },
    conn?: PoolConnection,
  ): Promise<Authorization> {
    const work = async (c: PoolConnection) => {
      const account = toAccount(await lockAccount(c, accountId));
      const approved = input.amount_cents <= account.available_credit_cents;

      const [res] = await c.query<ResultSetHeader>(
        `INSERT INTO authorizations (account_id, merchant_name, mcc, amount_cents, status, decline_reason)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [accountId, input.merchant_name, input.mcc, input.amount_cents,
         approved ? 'APPROVED' : 'DECLINED', approved ? null : 'INSUFFICIENT_CREDIT'],
      );
      if (approved) {
        await c.query('UPDATE accounts SET pending_holds_cents = pending_holds_cents + ? WHERE id = ?',
          [input.amount_cents, accountId]);
      }
      return getAuthIn(c, res.insertId);
    };
    return conn ? work(conn) : inTransaction(this.pool, work);
  }

  /**
   * Step 2: the merchant settles. The hold is released and the final amount
   * (which may be lower, e.g. a fuel pump pre-auth) is posted to the balance
   * and earns rewards points.
   */
  capture(authId: number, amountCents: number | undefined, conn?: PoolConnection): Promise<Authorization> {
    const work = async (c: PoolConnection) => {
      const { account, auth } = await lockAuthorization(c, authId);
      if (auth.status !== 'APPROVED') {
        throw conflict('INVALID_STATE', `Cannot capture an authorization that is ${auth.status}`);
      }
      const amount = amountCents ?? auth.amount_cents;
      if (amount > auth.amount_cents) {
        throw unprocessable('CAPTURE_EXCEEDS_AUTH', 'Capture amount is more than was authorized');
      }
      const points = pointsFor(amount, auth.mcc);

      await c.query(
        `UPDATE accounts
            SET pending_holds_cents = pending_holds_cents - ?,
                posted_balance_cents = posted_balance_cents + ?,
                rewards_points = rewards_points + ?
          WHERE id = ?`,
        [auth.amount_cents, amount, points, account.id],
      );
      await c.query("UPDATE authorizations SET status = 'CAPTURED', captured_cents = ? WHERE id = ?", [amount, authId]);
      await c.query(
        `INSERT INTO ledger_entries (account_id, type, amount_cents, points_delta, authorization_id)
         VALUES (?, 'PURCHASE', ?, ?, ?)`,
        [account.id, amount, points, authId],
      );
      return getAuthIn(c, authId);
    };
    return conn ? work(conn) : inTransaction(this.pool, work);
  }

  /** The merchant cancels before settling: release the hold. */
  voidAuthorization(authId: number, conn?: PoolConnection): Promise<Authorization> {
    const work = async (c: PoolConnection) => {
      const { account, auth } = await lockAuthorization(c, authId);
      if (auth.status !== 'APPROVED') {
        throw conflict('INVALID_STATE', `Cannot void an authorization that is ${auth.status}`);
      }
      await c.query('UPDATE accounts SET pending_holds_cents = pending_holds_cents - ? WHERE id = ?',
        [auth.amount_cents, account.id]);
      await c.query("UPDATE authorizations SET status = 'VOIDED' WHERE id = ?", [authId]);
      return getAuthIn(c, authId);
    };
    return conn ? work(conn) : inTransaction(this.pool, work);
  }

  /**
   * Merchant refunds all or part of a settled purchase. The points earned on
   * the refunded part are taken back. Rounding each refund down means the
   * points taken back can never add up to more than were earned.
   */
  refund(authId: number, amountCents: number, conn?: PoolConnection): Promise<Authorization> {
    const work = async (c: PoolConnection) => {
      const { account, auth } = await lockAuthorization(c, authId);
      if (auth.status !== 'CAPTURED') {
        throw conflict('INVALID_STATE', `Cannot refund an authorization that is ${auth.status}`);
      }
      if (auth.refunded_cents + amountCents > auth.captured_cents) {
        throw unprocessable('REFUND_EXCEEDS_CAPTURE', 'Refunds cannot exceed the captured amount');
      }
      const points = pointsFor(amountCents, auth.mcc);
      await c.query(
        `UPDATE accounts
            SET posted_balance_cents = posted_balance_cents - ?,
                rewards_points = rewards_points - ?
          WHERE id = ?`,
        [amountCents, points, account.id],
      );
      await c.query('UPDATE authorizations SET refunded_cents = refunded_cents + ? WHERE id = ?', [amountCents, authId]);
      await c.query(
        `INSERT INTO ledger_entries (account_id, type, amount_cents, points_delta, authorization_id)
         VALUES (?, 'REFUND', ?, ?, ?)`,
        [account.id, -amountCents, -points, authId],
      );
      return getAuthIn(c, authId);
    };
    return conn ? work(conn) : inTransaction(this.pool, work);
  }

  /** Cardholder pays down their balance. Overpaying is rejected. */
  pay(accountId: number, amountCents: number, conn?: PoolConnection): Promise<Account> {
    const work = async (c: PoolConnection) => {
      const account = await lockAccount(c, accountId);
      if (amountCents > account.posted_balance_cents) {
        throw unprocessable('OVERPAYMENT', 'Payment is more than the posted balance');
      }
      await c.query('UPDATE accounts SET posted_balance_cents = posted_balance_cents - ? WHERE id = ?',
        [amountCents, accountId]);
      await c.query(
        "INSERT INTO ledger_entries (account_id, type, amount_cents) VALUES (?, 'PAYMENT', ?)",
        [accountId, -amountCents],
      );
      return getAccountIn(c, accountId);
    };
    return conn ? work(conn) : inTransaction(this.pool, work);
  }

  /**
   * Checks the stored balances against what the ledger and the open holds
   * say they should be. In a real system a job like this runs every night,
   * and any mismatch pages someone.
   */
  async reconcile(accountId: number) {
    const account = await this.getAccount(accountId);
    const [[ledger]] = await this.pool.query<RowDataPacket[]>(
      `SELECT CAST(COALESCE(SUM(amount_cents), 0) AS SIGNED) AS balance,
              CAST(COALESCE(SUM(points_delta), 0) AS SIGNED) AS points
         FROM ledger_entries WHERE account_id = ?`,
      [accountId],
    );
    const [[holds]] = await this.pool.query<RowDataPacket[]>(
      `SELECT CAST(COALESCE(SUM(amount_cents), 0) AS SIGNED) AS holds
         FROM authorizations WHERE account_id = ? AND status = 'APPROVED'`,
      [accountId],
    );
    const checks = {
      posted_balance: { stored: account.posted_balance_cents, expected: ledger.balance },
      rewards_points: { stored: account.rewards_points, expected: ledger.points },
      pending_holds: { stored: account.pending_holds_cents, expected: holds.holds },
    };
    const balanced = Object.values(checks).every((c) => c.stored === c.expected);
    return { account_id: accountId, balanced, checks };
  }
}
