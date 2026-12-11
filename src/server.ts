import { createApp } from './app.js';
import { applySchema, ingestPool, pool } from './db.js';
import { processor, sweepUnprocessed, unprocessedBacklog } from './topups/processor.js';
import { webhookSecret } from './topups/signature.js';

webhookSecret(); // fail at boot, not on the first webhook
await applySchema();
const requeued = await sweepUnprocessed();

const port = Number(process.env.PORT ?? 3000);
const server = createApp().listen(port, () => {
  console.log(`fintech-demo listening on http://localhost:${port}` + (requeued ? ` (re-queued ${requeued} webhook reference(s))` : ''));
});

// retry failed webhook processing without waiting for a restart, and shout if events pile up
const SWEEP_MS = Number(process.env.SWEEP_INTERVAL_MS ?? 30_000);
const sweeper = setInterval(async () => {
  try {
    await sweepUnprocessed();
    const stuck = await unprocessedBacklog(300);
    if (stuck > 0) console.warn(`[webhooks] ${stuck} event(s) unprocessed for over 5 minutes`);
  } catch (err) {
    console.error('[webhooks] sweep failed:', err);
  }
}, SWEEP_MS);
sweeper.unref();

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    clearInterval(sweeper);
    server.close(async () => {
      await processor.idle();
      await Promise.all([pool.end(), ingestPool.end()]);
      process.exit(0);
    });
  });
}
