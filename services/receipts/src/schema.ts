export const RECEIPTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- One row per on-chain payment the indexer reported. Stage timestamps are unix ms as observed by this service
-- (block_timestamp is the chain's, in seconds); time-to-verified = verified_at/1000 − block_timestamp.
CREATE TABLE IF NOT EXISTS receipts (
  id TEXT PRIMARY KEY,                       -- keccak256(abi.encode(chainId, txHash, logIndex))
  chain_id INTEGER NOT NULL,
  kind TEXT NOT NULL,                        -- erc7710 | eip3009
  tx_hash TEXT NOT NULL COLLATE NOCASE,
  log_index INTEGER NOT NULL,
  block_number INTEGER NOT NULL,
  block_hash TEXT NOT NULL COLLATE NOCASE,
  block_timestamp INTEGER NOT NULL,
  batch_number INTEGER,
  payer TEXT NOT NULL COLLATE NOCASE,
  agent TEXT COLLATE NOCASE,
  leaf_delegate TEXT COLLATE NOCASE,
  redeemer TEXT NOT NULL COLLATE NOCASE,
  payee TEXT NOT NULL COLLATE NOCASE,
  amount TEXT NOT NULL,
  asset TEXT NOT NULL COLLATE NOCASE,
  purpose TEXT,
  request_hash TEXT,
  chain_json TEXT NOT NULL,
  nonce TEXT COLLATE NOCASE,
  status TEXT NOT NULL,                      -- sequenced | virtual | verified | orphaned
  stage TEXT NOT NULL,                       -- last on-chain stage reached (what the signature covers)
  signature TEXT NOT NULL,
  signer TEXT NOT NULL,
  issued_at INTEGER NOT NULL,                -- unix s, inside the signed message
  indexer_id INTEGER NOT NULL,
  signed_at INTEGER,
  submitted_at INTEGER,
  sequenced_at INTEGER,
  virtual_at INTEGER,
  verified_at INTEGER,
  orphaned_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS receipts_status ON receipts (status);
CREATE INDEX IF NOT EXISTS receipts_payer ON receipts (payer);
CREATE INDEX IF NOT EXISTS receipts_nonce ON receipts (nonce);

-- Off-chain part of the ladder (signed, submitted, failed), reported by the facilitator before or after settle.
-- key: the tx hash once known, else the EIP-3009 nonce (x402's idempotency key).
CREATE TABLE IF NOT EXISTS payment_status (
  key TEXT PRIMARY KEY COLLATE NOCASE,
  tx_hash TEXT COLLATE NOCASE,
  nonce TEXT COLLATE NOCASE,
  status TEXT NOT NULL,                      -- signed | submitted | failed
  request_hash TEXT,
  resource TEXT,
  error TEXT,
  signed_at INTEGER,
  submitted_at INTEGER,
  failed_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  events_json TEXT NOT NULL,                 -- ["*"] or a list of event names
  description TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,                       -- dlv_<uuid>, sent as x-qday-delivery-id
  webhook_id TEXT NOT NULL,
  event_key TEXT NOT NULL,                   -- e.g. receipt:<id>:verified; one delivery per subscriber per key
  event TEXT NOT NULL,
  payload TEXT NOT NULL,                     -- exact body bytes, reused on every retry
  status TEXT NOT NULL,                      -- pending | delivered | dead
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_status INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER,
  UNIQUE (webhook_id, event_key)
);
CREATE INDEX IF NOT EXISTS deliveries_due ON deliveries (status, next_attempt_at);
CREATE TABLE IF NOT EXISTS dead_letters (
  delivery_id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL,
  event TEXT NOT NULL,
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  last_status INTEGER,
  last_error TEXT,
  failed_at INTEGER NOT NULL
);
`;
