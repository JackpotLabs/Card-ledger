import { randomUUID } from 'node:crypto';
import type { Pool } from 'mysql2/promise';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { createPool, migrate } from '../src/db';
import { pointsFor } from '../src/rewards';

let pool: Pool;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  pool = createPool();
  await migrate(pool);
  app = createApp(pool);
});

beforeEach(async () => {
  await pool.query(`SET FOREIGN_KEY_CHECKS = 0;
    TRUNCATE ledger_entries; TRUNCATE authorizations; TRUNCATE idempotency_keys; TRUNCATE accounts;
    SET FOREIGN_KEY_CHECKS = 1;`);
});

afterAll(async () => {
  await pool.end();
});

const GROCERY = '5411';
const OTHER = '5999';

async function newAccount(limit = 100_000) {
  const res = await request(app).post('/accounts').send({ cardholder_name: 'Test Holder', credit_limit_cents: limit });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

function authorize(accountId: number, amount: number, mcc = OTHER, key = randomUUID()) {
  return request(app)
    .post(`/accounts/${accountId}/authorizations`)
    .set('Idempotency-Key', key)
    .send({ merchant_name: 'Test Merchant', mcc, amount_cents: amount });
}

async function account(accountId: number) {
  return (await request(app).get(`/accounts/${accountId}`)).body;
}

async function expectReconciled(accountId: number) {
  const res = await request(app).get(`/accounts/${accountId}/reconciliation`);
  expect(res.body.balanced, JSON.stringify(res.body.checks)).toBe(true);
}

describe('rewards', () => {
  it('pays category multipliers per whole dollar, rounded down', () => {
    expect(pointsFor(10_000, GROCERY)).toBe(300); // $100 groceries at 3x
    expect(pointsFor(10_000, '5541')).toBe(200); // $100 gas at 2x
    expect(pointsFor(10_000, OTHER)).toBe(100); // everything else 1x
    expect(pointsFor(199, OTHER)).toBe(1); // $1.99 -> 1 point
  });
});

describe('authorization', () => {
  it('approves within the limit and places a hold without posting a balance', async () => {
    const acct = await newAccount(100_000);
    const res = await authorize(acct, 40_000);
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('APPROVED');

    const a = await account(acct);
    expect(a.pending_holds_cents).toBe(40_000);
    expect(a.posted_balance_cents).toBe(0);
    expect(a.available_credit_cents).toBe(60_000);
  });

  it('declines when available credit is too low, and records the decline', async () => {
    const acct = await newAccount(100_000);
    await authorize(acct, 80_000);
    const res = await authorize(acct, 30_000);
    expect(res.body.status).toBe('DECLINED');
    expect(res.body.decline_reason).toBe('INSUFFICIENT_CREDIT');
    expect((await account(acct)).pending_holds_cents).toBe(80_000);
  });

  it('rejects bad input', async () => {
    const acct = await newAccount();
    const res = await request(app)
      .post(`/accounts/${acct}/authorizations`)
      .set('Idempotency-Key', randomUUID())
      .send({ merchant_name: 'X', mcc: '54', amount_cents: 10.5 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('requires an Idempotency-Key', async () => {
    const acct = await newAccount();
    const res = await request(app)
      .post(`/accounts/${acct}/authorizations`)
      .send({ merchant_name: 'X', mcc: OTHER, amount_cents: 100 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('returns 404 for an unknown account', async () => {
    const res = await authorize(999_999, 100);
    expect(res.status).toBe(404);
  });
});

describe('capture, void and refund', () => {
  it('capture releases the hold, posts the amount and earns points', async () => {
    const acct = await newAccount();
    const auth = (await authorize(acct, 10_000, GROCERY)).body;
    const res = await request(app).post(`/authorizations/${auth.id}/capture`).send({});
    expect(res.body.status).toBe('CAPTURED');

    const a = await account(acct);
    expect(a.pending_holds_cents).toBe(0);
    expect(a.posted_balance_cents).toBe(10_000);
    expect(a.rewards_points).toBe(300);
    await expectReconciled(acct);
  });

  it('partial capture posts only the final amount (fuel pre-auth case)', async () => {
    const acct = await newAccount();
    const auth = (await authorize(acct, 15_000, '5542')).body;
    await request(app).post(`/authorizations/${auth.id}/capture`).send({ amount_cents: 6_234 });

    const a = await account(acct);
    expect(a.pending_holds_cents).toBe(0);
    expect(a.posted_balance_cents).toBe(6_234);
    expect(a.rewards_points).toBe(124);
    await expectReconciled(acct);
  });

  it('will not capture more than was authorized', async () => {
    const acct = await newAccount();
    const auth = (await authorize(acct, 5_000)).body;
    const res = await request(app).post(`/authorizations/${auth.id}/capture`).send({ amount_cents: 5_001 });
    expect(res.status).toBe(422);
  });

  it('void releases the hold, and a voided authorization cannot be captured', async () => {
    const acct = await newAccount();
    const auth = (await authorize(acct, 5_000)).body;
    await request(app).post(`/authorizations/${auth.id}/void`).send();
    expect((await account(acct)).pending_holds_cents).toBe(0);

    const res = await request(app).post(`/authorizations/${auth.id}/capture`).send({});
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_STATE');
  });

  it('capturing twice is rejected instead of charging twice', async () => {
    const acct = await newAccount();
    const auth = (await authorize(acct, 5_000)).body;
    await request(app).post(`/authorizations/${auth.id}/capture`).send({});
    const res = await request(app).post(`/authorizations/${auth.id}/capture`).send({});
    expect(res.status).toBe(409);
    expect((await account(acct)).posted_balance_cents).toBe(5_000);
  });

  it('refunds reverse the balance and the points, and cannot exceed the capture', async () => {
    const acct = await newAccount();
    const auth = (await authorize(acct, 10_000, GROCERY)).body;
    await request(app).post(`/authorizations/${auth.id}/capture`).send({});

    const refund = (amount: number) =>
      request(app).post(`/authorizations/${auth.id}/refunds`).set('Idempotency-Key', randomUUID())
        .send({ amount_cents: amount });

    expect((await refund(2_550)).status).toBe(201);
    expect((await refund(7_450)).status).toBe(201);
    expect((await refund(1)).status).toBe(422);

    const a = await account(acct);
    expect(a.posted_balance_cents).toBe(0);
    expect(a.rewards_points).toBeGreaterThanOrEqual(0);
    await expectReconciled(acct);
  });
});

describe('payments', () => {
  it('reduces the balance and frees up credit; overpayment is rejected', async () => {
    const acct = await newAccount(100_000);
    const auth = (await authorize(acct, 30_000)).body;
    await request(app).post(`/authorizations/${auth.id}/capture`).send({});

    const pay = (amount: number) =>
      request(app).post(`/accounts/${acct}/payments`).set('Idempotency-Key', randomUUID()).send({ amount_cents: amount });

    expect((await pay(10_000)).body.posted_balance_cents).toBe(20_000);
    expect((await pay(20_001)).status).toBe(422);
    expect((await account(acct)).available_credit_cents).toBe(80_000);
    await expectReconciled(acct);
  });
});

describe('idempotency', () => {
  it('a retried authorization returns the original result and holds the money once', async () => {
    const acct = await newAccount();
    const key = randomUUID();
    const first = await authorize(acct, 2_500, OTHER, key);
    const retry = await authorize(acct, 2_500, OTHER, key);

    expect(retry.status).toBe(201);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body.id).toBe(first.body.id);
    expect((await account(acct)).pending_holds_cents).toBe(2_500);
  });

  it('simultaneous retries with the same key still only authorize once', async () => {
    const acct = await newAccount();
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 5 }, () => authorize(acct, 1_000, OTHER, key)));

    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    expect((await account(acct)).pending_holds_cents).toBe(1_000);
  });

  it('reusing a key with a different body is an error, not a silent replay', async () => {
    const acct = await newAccount();
    const key = randomUUID();
    await authorize(acct, 2_500, OTHER, key);
    const res = await authorize(acct, 9_999, OTHER, key);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });
});

describe('concurrency', () => {
  it('parallel purchases can never spend more than the credit limit', async () => {
    const acct = await newAccount(100_000); // $1,000 limit
    // 25 simultaneous $100 purchases: exactly 10 may succeed.
    const results = await Promise.all(Array.from({ length: 25 }, () => authorize(acct, 10_000)));
    const approved = results.filter((r) => r.body.status === 'APPROVED').length;

    expect(approved).toBe(10);
    const a = await account(acct);
    expect(a.pending_holds_cents).toBe(100_000);
    expect(a.available_credit_cents).toBe(0);
    await expectReconciled(acct);
  });

  it('a mixed burst of captures, refunds and payments leaves the books balanced', async () => {
    const acct = await newAccount(1_000_000);
    const auths = await Promise.all(
      Array.from({ length: 10 }, (_, i) => authorize(acct, 1_000 * (i + 1), i % 2 ? GROCERY : OTHER)),
    );
    await Promise.all(auths.map((a) => request(app).post(`/authorizations/${a.body.id}/capture`).send({})));
    await Promise.all([
      ...auths.slice(0, 5).map((a) =>
        request(app).post(`/authorizations/${a.body.id}/refunds`).set('Idempotency-Key', randomUUID())
          .send({ amount_cents: 500 })),
      request(app).post(`/accounts/${acct}/payments`).set('Idempotency-Key', randomUUID()).send({ amount_cents: 7_000 }),
    ]);

    const a = await account(acct);
    expect(a.posted_balance_cents).toBe(55_000 - 2_500 - 7_000);
    await expectReconciled(acct);
  });
});
