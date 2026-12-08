import express, { type NextFunction, type Request, type Response } from 'express';
import type { Pool } from 'mysql2/promise';
import { z, ZodError } from 'zod';
import { AppError } from './errors';
import { runIdempotent } from './idempotency';
import { Ledger } from './ledger';

const cents = z.number().int().positive().max(100_000_000_00); // up to $100M
const id = z.coerce.number().int().positive();

const schemas = {
  createAccount: z.object({ cardholder_name: z.string().min(1).max(200), credit_limit_cents: cents }),
  authorize: z.object({
    merchant_name: z.string().min(1).max(200),
    mcc: z.string().regex(/^\d{4}$/, 'mcc must be 4 digits'),
    amount_cents: cents,
  }),
  capture: z.object({ amount_cents: cents.optional() }),
  refund: z.object({ amount_cents: cents }),
  payment: z.object({ amount_cents: cents }),
};

function requireIdempotencyKey(req: Request): string {
  const key = req.header('Idempotency-Key');
  if (!key || key.length > 100) {
    throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header (max 100 chars)');
  }
  return key;
}

export function createApp(pool: Pool) {
  const ledger = new Ledger(pool);
  const app = express();
  app.use(express.json());

  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.post('/accounts', async (req, res) => {
    const input = schemas.createAccount.parse(req.body);
    res.status(201).json(await ledger.createAccount(input));
  });

  app.get('/accounts/:id', async (req, res) => {
    res.json(await ledger.getAccount(id.parse(req.params.id)));
  });

  app.get('/accounts/:id/transactions', async (req, res) => {
    res.json(await ledger.listEntries(id.parse(req.params.id)));
  });

  app.get('/accounts/:id/reconciliation', async (req, res) => {
    res.json(await ledger.reconcile(id.parse(req.params.id)));
  });

  // Money-moving endpoints below require an Idempotency-Key, so a client
  // that times out and retries can never charge or credit twice.

  app.post('/accounts/:id/authorizations', async (req, res) => {
    const accountId = id.parse(req.params.id);
    const input = schemas.authorize.parse(req.body);
    const key = requireIdempotencyKey(req);
    const out = await runIdempotent(pool, key, `POST /accounts/${accountId}/authorizations`, input, 201,
      (conn) => ledger.authorize(accountId, input, conn));
    res.status(out.status).set('Idempotent-Replayed', String(out.replayed)).json(out.body);
  });

  app.post('/accounts/:id/payments', async (req, res) => {
    const accountId = id.parse(req.params.id);
    const input = schemas.payment.parse(req.body);
    const key = requireIdempotencyKey(req);
    const out = await runIdempotent(pool, key, `POST /accounts/${accountId}/payments`, input, 201,
      (conn) => ledger.pay(accountId, input.amount_cents, conn));
    res.status(out.status).set('Idempotent-Replayed', String(out.replayed)).json(out.body);
  });

  app.get('/authorizations/:id', async (req, res) => {
    res.json(await ledger.getAuthorization(id.parse(req.params.id)));
  });

  // Capture and void are naturally safe to retry: the state check rejects a
  // second attempt with 409 instead of applying it twice.
  app.post('/authorizations/:id/capture', async (req, res) => {
    const input = schemas.capture.parse(req.body ?? {});
    res.json(await ledger.capture(id.parse(req.params.id), input.amount_cents));
  });

  app.post('/authorizations/:id/void', async (req, res) => {
    res.json(await ledger.voidAuthorization(id.parse(req.params.id)));
  });

  // Partial refunds are legitimately repeatable, so these need a key too.
  app.post('/authorizations/:id/refunds', async (req, res) => {
    const authId = id.parse(req.params.id);
    const input = schemas.refund.parse(req.body);
    const key = requireIdempotencyKey(req);
    const out = await runIdempotent(pool, key, `POST /authorizations/${authId}/refunds`, input, 201,
      (conn) => ledger.refund(authId, input.amount_cents, conn));
    res.status(out.status).set('Idempotent-Replayed', String(out.replayed)).json(out.body);
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.status).json({ error: { code: err.code, message: err.message } });
    } else if (err instanceof ZodError) {
      res.status(400).json({ error: { code: 'VALIDATION_FAILED', message: 'Invalid request', details: err.issues } });
    } else if (err instanceof SyntaxError) {
      res.status(400).json({ error: { code: 'BAD_JSON', message: 'Request body is not valid JSON' } });
    } else {
      console.error(err);
      res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong' } });
    }
  });

  return app;
}
