#!/usr/bin/env node
// Container health probe: exit 0 when the URL answers 2xx within 4 s, else 1. No curl in the slim image.
//   node /app/deploy/bin/qm-health.mjs http://127.0.0.1:8402/health
const url = process.argv[2];
if (!url) {
  console.error("usage: qm-health.mjs <url>");
  process.exit(2);
}
fetch(url, { signal: AbortSignal.timeout(4000) })
  .then((r) => process.exit(r.ok ? 0 : 1))
  .catch(() => process.exit(1));
