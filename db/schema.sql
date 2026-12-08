-- All money is stored as integer cents (BIGINT). Never floats.

CREATE TABLE IF NOT EXISTS accounts (
  id                   BIGINT AUTO_INCREMENT PRIMARY KEY,
  cardholder_name      VARCHAR(200) NOT NULL,
  credit_limit_cents   BIGINT       NOT NULL,
  -- What the cardholder owes from settled activity. Must always equal
  -- SUM(ledger_entries.amount_cents) for the account (see /reconciliation).
  posted_balance_cents BIGINT       NOT NULL DEFAULT 0,
  -- Money reserved by approved-but-not-yet-captured authorizations.
  pending_holds_cents  BIGINT       NOT NULL DEFAULT 0,
  rewards_points       BIGINT       NOT NULL DEFAULT 0,
  created_at           TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS authorizations (
  id              BIGINT AUTO_INCREMENT PRIMARY KEY,
  account_id      BIGINT       NOT NULL,
  merchant_name   VARCHAR(200) NOT NULL,
  mcc             CHAR(4)      NOT NULL,  -- merchant category code, drives rewards
  amount_cents    BIGINT       NOT NULL,
  captured_cents  BIGINT       NOT NULL DEFAULT 0,
  refunded_cents  BIGINT       NOT NULL DEFAULT 0,
  status          ENUM('APPROVED','DECLINED','CAPTURED','VOIDED') NOT NULL,
  decline_reason  VARCHAR(50)  NULL,
  created_at      TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (account_id) REFERENCES accounts(id),
  INDEX idx_auth_account (account_id)
);

-- Append-only. Positive amount = cardholder owes more (purchase),
-- negative = owes less (refund, payment). Rows are never updated or deleted.
CREATE TABLE IF NOT EXISTS ledger_entries (
  id               BIGINT AUTO_INCREMENT PRIMARY KEY,
  account_id       BIGINT  NOT NULL,
  type             ENUM('PURCHASE','REFUND','PAYMENT') NOT NULL,
  amount_cents     BIGINT  NOT NULL,
  points_delta     BIGINT  NOT NULL DEFAULT 0,
  authorization_id BIGINT  NULL,
  created_at       TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (account_id) REFERENCES accounts(id),
  FOREIGN KEY (authorization_id) REFERENCES authorizations(id),
  INDEX idx_ledger_account (account_id, id)
);

-- Lets a client safely retry a request (e.g. after a network timeout)
-- without charging the card twice.
CREATE TABLE IF NOT EXISTS idempotency_keys (
  idem_key      VARCHAR(100) NOT NULL,
  endpoint      VARCHAR(200) NOT NULL,
  request_hash  CHAR(64)     NOT NULL,
  status_code   INT          NULL,
  response_body JSON         NULL,
  created_at    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (idem_key, endpoint)
);
