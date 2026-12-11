import { pool } from '../db.js';
import { processor, sweepUnprocessed } from './processor.js';

const count = await sweepUnprocessed();
await processor.idle();
console.log(`Re-processed events for ${count} reference(s).`);
await pool.end();
