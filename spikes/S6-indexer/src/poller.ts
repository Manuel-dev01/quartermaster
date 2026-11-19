/**
 * S6 fallback indexer: the kit's getLogsChunked (≤1,000-block eth_getLogs) + SQLite (node:sqlite, built in).
 * Indexes tUSD8 Transfer on Aevum, then follows the head over HTTPS polling (no WebSocket on Aevum).
 *
 * Measures:
 *   backfill  blocks/s over BACKFILL blocks (default 5,000 → 5 chunked requests)
 *   head lag  for each new head: wall-clock now − block.timestamp when that block is indexed (go: < 5 s)
 * Usage: tsx src/poller.ts [seconds=60]
 */
import { DatabaseSync } from "node:sqlite";
import { aevumTestnet, getLogsChunked } from "@aevum-kit/aevum";
import { createPublicClient, http, parseAbiItem, type PublicClient } from "viem";

const TUSD8 = "0x456569838f1d43009A91ebA4263147Afd7233483" as const;
const transfer = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const RUN_S = Number(process.argv[2] ?? 60);
const BACKFILL = BigInt(process.env.BACKFILL ?? 5000);
const POLL_MS = Number(process.env.POLL_MS ?? 500);

const client = createPublicClient({ chain: aevumTestnet, transport: http() }) as PublicClient;
const db = new DatabaseSync(process.env.DB ?? ":memory:");
db.exec(`CREATE TABLE IF NOT EXISTS transfers (block INTEGER, tx TEXT, log INTEGER, src TEXT, dst TEXT, value TEXT,
         PRIMARY KEY (tx, log));
         CREATE TABLE IF NOT EXISTS cursor (id INTEGER PRIMARY KEY CHECK (id = 1), block INTEGER);`);
const insert = db.prepare("INSERT OR IGNORE INTO transfers VALUES (?, ?, ?, ?, ?, ?)");
const setCursor = db.prepare("INSERT INTO cursor (id, block) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET block = excluded.block");

function store(logs: Awaited<ReturnType<typeof getLogsChunked<typeof transfer>>>) {
  for (const l of logs) {
    insert.run(Number(l.blockNumber), l.transactionHash, l.logIndex, l.args.from!, l.args.to!, l.args.value!.toString());
  }
}

async function main() {
  const head = await client.getBlockNumber();
  const from = head - BACKFILL + 1n;
  const t0 = performance.now();
  const logs = await getLogsChunked(client, { address: TUSD8, event: transfer, fromBlock: from, toBlock: head });
  const sec = (performance.now() - t0) / 1000;
  store(logs);
  setCursor.run(Number(head));
  console.log(`backfill ${BACKFILL} blocks (${from}…${head}) in ${sec.toFixed(1)} s → ${(Number(BACKFILL) / sec).toFixed(0)} blocks/s, ${logs.length} transfers`);

  let cursor = head;
  const lags: number[] = [];
  const end = Date.now() + RUN_S * 1000;
  while (Date.now() < end) {
    const tip = await client.getBlockNumber();
    if (tip > cursor) {
      const newLogs = await getLogsChunked(client, { address: TUSD8, event: transfer, fromBlock: cursor + 1n, toBlock: tip });
      store(newLogs);
      setCursor.run(Number(tip));
      const block = await client.getBlock({ blockNumber: tip });
      const lag = Date.now() / 1000 - Number(block.timestamp);
      lags.push(lag);
      if (newLogs.length) console.log(`block ${tip}: +${newLogs.length} transfer(s), lag ${lag.toFixed(2)} s`);
      cursor = tip;
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  lags.sort((a, b) => a - b);
  const pct = (p: number) => lags[Math.min(lags.length - 1, Math.floor((p / 100) * lags.length))]!.toFixed(2);
  const rows = (db.prepare("SELECT COUNT(*) AS n FROM transfers").get() as { n: number }).n;
  console.log(`followed ${lags.length} heads in ${RUN_S} s · lag p50 ${pct(50)} s · p95 ${pct(95)} s · max ${lags.at(-1)!.toFixed(2)} s · rows ${rows}`);
  console.log(`go criterion (< 5 s): ${Number(pct(95)) < 5 ? "PASS" : "FAIL"} at p95 (block timestamps have 1 s resolution)`);
}

main().catch((e) => {
  console.error(`poller failed: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
