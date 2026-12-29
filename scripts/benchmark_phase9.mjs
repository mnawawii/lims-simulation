#!/usr/bin/env node
/**
 * Phase 9 Performance Benchmark (5,000 synthetic samples in lims_target_test).
 * Measures real latency for:
 *   1. Bulk insert of 5,000 synthetic samples + pseudonyms
 *   2. GET /api/v1/dashboard/summary
 *   3. GET /api/v1/master/samples (page 1 & page 50, filtered & unfiltered)
 *   4. GET /api/v1/master/export (5,000-row role-masked CSV export)
 */
import 'dotenv/config';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { runMigrations } from './migrate.mjs';

const require = createRequire(import.meta.url);
const { createPool } = require('../server/db.js');
const analyticsSvc = require('../server/analytics_service.js');

const TEST_DB_URL = process.env.TEST_DATABASE_URL || 'postgres://lims_app:lims_dev_password@127.0.0.1:5432/lims_target_test';
const SAMPLE_COUNT = 5000;

async function main() {
  await runMigrations('down', TEST_DB_URL, { all: true });
  await runMigrations('up', TEST_DB_URL);

  const pool = createPool(TEST_DB_URL);
  try {
    const tInsertStart = performance.now();
    await pool.query(`
      WITH gs AS (
        SELECT generate_series(1, $1) AS n
      ),
      ins_samples AS (
        INSERT INTO samples (
          sample_id, referral_code, specimen_type, current_stage_key,
          workflow_status, mtb_status, received_at, completed_at
        )
        SELECT
          'SYN-BENCH-' || LPAD(n::text, 5, '0'),
          'RUJ-B-' || LPAD((n % 50)::text, 2, '0'),
          CASE WHEN n % 5 = 0 THEN 'isolat' ELSE 'sputum' END,
          (ARRAY['received','decontamination','xpert','extraction','pcr','library_prep','sequencing','analysis','completed','stopped'])[(n % 10) + 1],
          CASE
            WHEN (n % 10) + 1 = 9 THEN 'completed'
            WHEN (n % 10) + 1 = 10 THEN 'stopped'
            WHEN n % 17 = 0 THEN 'decision_needed'
            ELSE 'in_progress'
          END,
          CASE WHEN n % 3 = 0 THEN 'detected' WHEN n % 3 = 1 THEN 'not_detected' ELSE 'pending' END,
          NOW() - ((n % 60) || ' days')::interval,
          CASE WHEN (n % 10) + 1 = 9 THEN NOW() - ((n % 5) || ' days')::interval ELSE NULL END
        FROM gs
        RETURNING sample_id
      )
      INSERT INTO research_pseudonyms (sample_id, research_code)
      SELECT sample_id, 'RES-' || LPAD((ROW_NUMBER() OVER (ORDER BY sample_id))::text, 5, '0')
      FROM ins_samples
    `, [SAMPLE_COUNT]);
    await pool.query('ANALYZE samples; ANALYZE research_pseudonyms;');
    const insertMs = Number((performance.now() - tInsertStart).toFixed(1));

    const adminActor = { id: 'bench-admin', role: 'admin' };
    const researcherActor = { id: 'bench-researcher', role: 'researcher' };

    // 1. Dashboard summary
    const tDash = performance.now();
    const dash = await analyticsSvc.getDashboardSummary(pool, adminActor);
    const dashMs = Number((performance.now() - tDash).toFixed(1));

    // 2. Master search page 1 (unfiltered, 50 rows)
    const tPage1 = performance.now();
    const p1 = await analyticsSvc.searchMasterSamples(pool, adminActor, { page: 1, page_size: 50 });
    const page1Ms = Number((performance.now() - tPage1).toFixed(1));

    // 3. Master search page 50 (filtered by stage + mtb_status)
    const tFiltered = performance.now();
    const pf = await analyticsSvc.searchMasterSamples(pool, researcherActor, {
      stage_key: 'extraction',
      mtb_status: 'detected',
      page: 1,
      page_size: 50
    });
    const filteredMs = Number((performance.now() - tFiltered).toFixed(1));

    // 4. Full 5,000-row role-masked CSV export
    const tExport = performance.now();
    const exp = await analyticsSvc.exportMasterSamples(pool, researcherActor, {
      format: 'csv',
      columns: 'sample_id,specimen_type,current_stage_label,workflow_status,mtb_status,received_at'
    });
    const exportMs = Number((performance.now() - tExport).toFixed(1));

    console.log(JSON.stringify({
      dataset_samples: dash.totals.total_samples,
      seed_5000_ms: insertMs,
      dashboard_summary_ms: dashMs,
      master_page1_50rows_ms: page1Ms,
      master_page1_total: p1.total,
      master_filtered_researcher_ms: filteredMs,
      master_filtered_matches: pf.total,
      csv_export_5000_masked_ms: exportMs,
      csv_export_rows: exp.row_count,
      csv_export_bytes: Buffer.byteLength(exp.content, 'utf8')
    }, null, 2));
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
