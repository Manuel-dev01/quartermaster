import { appendFileSync } from "node:fs";
import { ponder } from "ponder:registry";
import { transfer } from "ponder:schema";

ponder.on("TUSD8:Transfer", async ({ event, context }) => {
  await context.db.insert(transfer).values({
    id: event.id,
    from: event.args.from,
    to: event.args.to,
    value: event.args.value,
    block: event.block.number,
  });
});

// Head lag: wall clock when Ponder hands us the block minus the block's own timestamp.
ponder.on("Heads:block", async ({ event }) => {
  const lag = Date.now() / 1000 - Number(event.block.timestamp);
  appendFileSync("lag.csv", `${event.block.number},${lag.toFixed(3)}\n`);
});
