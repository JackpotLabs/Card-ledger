# card-ledger

A small credit card ledger API: authorizations, holds, settlement, refunds, payments and
category rewards, on MySQL. It's built to get the money right when requests arrive at the
same time, get retried, or fail halfway.

**Stack:** TypeScript · Node 22 · Express 5 · MySQL 8.4 · Zod · Vitest + Supertest · Docker · GitHub Actions

## How a card purchase works

A purchase on a credit card is two separate steps, and this API models both:

1. **Authorization.** At the till, the merchant asks "can this card spend $123.45?" If the
   card has enough *available credit*, the issuer approves and places a **hold**. Nothing is
   owed yet.
2. **Capture (settlement).** Later, usually in a nightly batch, the merchant settles. The hold
   is released and the final amount is **posted** to the balance. The final amount can be
   lower than the hold (a fuel pump authorizes $150 and settles at $62.34). Rewards are earned
   here, not at authorization, because only settled spend counts.

```
available credit = credit limit − posted balance − pending holds
```

After that, a settled purchase can be **refunded** (fully or in parts, and the points come
back off), an unsettled one can be **voided** (the hold is released), and the cardholder makes
**payments** against the posted balance.

## API

| method | path | what |
|---|---|---|
| `POST` | `/accounts` | open an account `{cardholder_name, credit_limit_cents}` |
| `GET` | `/accounts/:id` | balances, available credit, points |
| `GET` | `/accounts/:id/transactions` | the ledger, oldest first |
| `GET` | `/accounts/:id/reconciliation` | checks the stored balances against the ledger |
| `POST` | `/accounts/:id/authorizations` 🔑 | `{merchant_name, mcc, amount_cents}`, returns `APPROVED` or `DECLINED` |
| `POST` | `/accounts/:id/payments` 🔑 | `{amount_cents}` |
| `GET` | `/authorizations/:id` | one authorization |
| `POST` | `/authorizations/:id/capture` | `{amount_cents?}` (partial capture allowed) |
| `POST` | `/authorizations/:id/void` | release the hold |
| `POST` | `/authorizations/:id/refunds` 🔑 | `{amount_cents}` |

🔑 = requires an `Idempotency-Key` header. Errors come back as
`{"error": {"code", "message"}}`: 400 for bad input, 404 for not found, 409 when the state
is wrong (for example, capturing a voided authorization), and 422 when a business rule is
broken (for example, a refund larger than the capture).

**Rewards** are by merchant category code (MCC): 3× at grocery (5411, 5412), 2× at gas
(5541, 5542) and restaurants (5812, 5814), and 1× everywhere else, in points per whole dollar.

## Design decisions

**Money is integer cents.** Every amount is a `BIGINT` number of cents. Floating point can't
represent 0.10 exactly, and those errors add up in a ledger.

**An append-only ledger is the source of truth.** Every change to what's owed writes a row to
`ledger_entries`, and rows are never updated or deleted. Purchases are positive; refunds and
payments are negative. `accounts.posted_balance_cents` is a cached total so reads are fast.
`GET /reconciliation` recomputes it from the ledger (and the holds from open authorizations)
and reports any difference. In production you'd run that nightly and alert on a mismatch.

**Concurrency: lock the account row.** Every operation that moves money starts with
`SELECT … FROM accounts WHERE id = ? FOR UPDATE` inside a transaction. Two purchases on the
same card are therefore applied one after the other, and both can never see the same
available credit. A test fires 25 simultaneous $100 purchases at a $1,000 limit and checks
that exactly 10 are approved. Removing the `FOR UPDATE` makes that test fail. Locks are always
taken account first, then authorization, so two operations can't deadlock waiting on each
other.

**Idempotency keys stop double charges on retry.** If a client times out, it can't know
whether the charge went through, so it retries. The `Idempotency-Key` row is inserted *in
the same transaction* as the charge. They commit together or not at all.

- A retry after success gets the stored response back (with `Idempotent-Replayed: true`),
  and nothing runs a second time.
- A retry that arrives *while the first request is still running* waits on MySQL's
  unique-key lock, then gets the stored response.
- The same key with a *different* body is rejected with 422 instead of being silently
  replayed.
- If the operation fails, the transaction rolls back, the key is freed, and a retry runs
  normally.

Capture and void don't need a key, because they're state transitions: a second capture
finds the authorization already `CAPTURED` and gets a 409.

**A decline is data, not an error.** A declined authorization is stored with a reason and
returned as a normal `201`. Declines matter to fraud checks, to support teams, and to the
cardholder's history.

**Refund points round down, so they can't go negative.** Each refund takes back
`floor(amount × multiplier / 100)` points. Because `floor(a) + floor(b) ≤ floor(a + b)`, the
points taken back across any number of partial refunds never exceed what the purchase earned.

## Run it

```bash
docker compose up --build        # API on :3000, MySQL on :3306
```

```bash
curl -XPOST localhost:3000/accounts -H 'content-type: application/json' \
  -d '{"cardholder_name":"Demo","credit_limit_cents":50000}'

curl -XPOST localhost:3000/accounts/1/authorizations -H 'content-type: application/json' \
  -H 'Idempotency-Key: 7f9c1e' -d '{"merchant_name":"Co-op","mcc":"5411","amount_cents":12345}'

curl -XPOST localhost:3000/authorizations/1/capture -H 'content-type: application/json' -d '{}'

curl localhost:3000/accounts/1                  # balance 12345, 370 points
curl localhost:3000/accounts/1/reconciliation   # balanced: true
```

## Tests

The tests run against a real MySQL. Locking and transaction behaviour can't be meaningfully
mocked.

```bash
docker compose up -d db
npm install
DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true npm test
```

There are 18 tests covering authorization and declines, full and partial capture, void,
partial refunds, payments and overpayment, idempotent replay (including simultaneous
retries), the parallel-spend race, and a reconciliation check after a mixed burst of
operations. CI runs the typecheck, the tests and the Docker build on every push.

## What I'd add next

- Statement cycles: a closing date, minimum payment and interest on carried balances.
- Authorization expiry: release holds that are never captured, usually after about 7 days.
- Multiple captures per authorization (split shipments).
- A double-entry ledger, with a contra account for each entry, once there's more than one
  kind of account.
- Auth and rate limiting, and real database migrations instead of `CREATE TABLE IF NOT EXISTS`.
