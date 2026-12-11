// npm run reconcile -- --file fixtures/provider-report-2026-12-09.json
// exits 1 on any discrepancy so a cron can alert
import { parseArgs } from 'node:util';
import { pool } from '../db.js';
import { hasDiscrepancies, loadReport, reconcileDay } from './reconcile.js';

const { values } = parseArgs({ options: { file: { type: 'string' }, date: { type: 'string' } } });
if (!values.file) {
  console.error('Usage: npm run reconcile -- --file <provider-report.json> [--date YYYY-MM-DD]');
  process.exit(2);
}

let report;
try {
  report = loadReport(values.file);
} catch (err) {
  console.error(`Could not read ${values.file}: ${err instanceof Error ? err.message : err}`);
  process.exit(2);
}
if (values.date && values.date !== report.date) {
  console.error(`--date ${values.date} does not match the report date ${report.date}`);
  process.exit(2);
}

const result = await reconcileDay(pool, report);
console.log(JSON.stringify(result, null, 2));
await pool.end();
process.exit(hasDiscrepancies(result) ? 1 : 0);
