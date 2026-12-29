#!/usr/bin/env node
/**
 * Idempotent synthetic seed dataset for LIMS-Target (40 obviously synthetic TB research samples).
 * ZERO real patient data. All names, DOBs, IDs, and clinical/lab histories are 100% fictional.
 */
import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createPool } = require('../server/db.js');
const wf = require('../server/workflow_service.js');
const ls = require('../server/lineage_storage_service.js');
const qcSvc = require('../server/qc_service.js');
const seqSvc = require('../server/sequencing_service.js');
const sopSvc = require('../server/sop_service.js');
const invSvc = require('../server/inventory_service.js');
const authSvc = require('../server/auth_service.js');
const compSvc = require('../server/compliance_service.js');

const SEED_ACTOR = { id: 'seed-bot', role: 'admin' };
const LAB_ACTOR = { id: 'Petugas Sintetis A', role: 'lab_technician' };
const SUP_ACTOR = { id: 'Supervisor Sintetis B', role: 'lab_supervisor' };

function daysAgo(days) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

const STAGE_ORDER = [
  'received',
  'decontamination',
  'xpert',
  'extraction',
  'pcr',
  'library_prep',
  'sequencing',
  'analysis',
  'completed'
];

function buildSeedSpecs() {
  const specs = [];
  let idx = 1;
  const nextId = () => `SYN-TB-${String(idx++).padStart(4, '0')}`;

  // Group A (6): Received (3) & Decontamination (3) — includes 1 stuck sample > 2d/3d SLA
  for (let i = 0; i < 3; i++) {
    specs.push({
      id: nextId(),
      name: `Pasien Sintetis ${String(idx - 1).padStart(3, '0')}`,
      ref: `RUJ-SYN-${String(idx - 1).padStart(3, '0')}`,
      receivedDaysAgo: i === 0 ? 5 : 1, // #1 stuck > 2d threshold at received
      steps: []
    });
  }
  for (let i = 0; i < 3; i++) {
    specs.push({
      id: nextId(),
      name: `Pasien Sintetis ${String(idx - 1).padStart(3, '0')}`,
      ref: `RUJ-SYN-${String(idx - 1).padStart(3, '0')}`,
      receivedDaysAgo: i === 0 ? 8 : 2, // #4 stuck > 3d threshold at decontamination
      steps: [{ outcome: 'pass', processedDaysAgo: i === 0 ? 6 : 1.5, notes: 'Sputum diterima baik, lanjut dekontaminasi A/B/C' }]
    });
  }

  // Group B (8): Xpert MTB/RIF Ultra — 5 completed/advancing (including MTB Not Detected continuing!), 2 errors in decision queue, 1 stopped
  for (let i = 0; i < 8; i++) {
    const id = nextId();
    const num = String(idx - 1).padStart(3, '0');
    if (i < 2) {
      // Xpert error -> stays in decision_needed queue
      specs.push({
        id,
        name: `Pasien Sintetis ${num}`,
        ref: `RUJ-SYN-${num}`,
        receivedDaysAgo: 6 + i,
        steps: [
          { outcome: 'pass', processedDaysAgo: 5.5 + i, notes: 'Sputum diterima' },
          { outcome: 'pass', processedDaysAgo: 4.5 + i, notes: 'Dekontaminasi selesai -> tabung A, B, C' },
          { outcome: 'error', processedDaysAgo: 3.5 + i, notes: 'Xpert MTB/RIF Ultra: Error 5007 (probe check gagal)' }
        ]
      });
    } else if (i === 2) {
      // Xpert error -> explicit STOP decision
      specs.push({
        id,
        name: `Pasien Sintetis ${num}`,
        ref: `RUJ-SYN-${num}`,
        receivedDaysAgo: 10,
        steps: [
          { outcome: 'pass', processedDaysAgo: 9.5, notes: 'Sputum diterima' },
          { outcome: 'pass', processedDaysAgo: 8.5, notes: 'Dekontaminasi -> tabung A, B, C' },
          { outcome: 'error', processedDaysAgo: 7.5, notes: 'Xpert invalid, volume sputum kurang' }
        ],
        decision: { decision: 'stop', reason: 'Volume sampel tidak mencukupi untuk pengulangan Xpert maupun ekstraksi' }
      });
    } else if (i < 5) {
      // MTB Not Detected -> explicitly continues to DNA extraction!
      specs.push({
        id,
        name: `Pasien Sintetis ${num}`,
        ref: `RUJ-SYN-${num}`,
        receivedDaysAgo: 7,
        steps: [
          { outcome: 'pass', processedDaysAgo: 6.5, notes: 'Sputum diterima' },
          { outcome: 'pass', processedDaysAgo: 5.5, notes: 'Dekontaminasi -> A/B/C' },
          { outcome: 'mtb_not_detected', processedDaysAgo: 4.5, notes: 'Xpert MTB Not Detected — tetap dilanjutkan ke ekstraksi DNA sesuai protokol riset' }
        ]
      });
    } else {
      // MTB Detected -> at Xpert or extraction
      specs.push({
        id,
        name: `Pasien Sintetis ${num}`,
        ref: `RUJ-SYN-${num}`,
        receivedDaysAgo: 5,
        steps: [
          { outcome: 'pass', processedDaysAgo: 4.5, notes: 'Sputum diterima' },
          { outcome: 'pass', processedDaysAgo: 3.5, notes: 'Dekontaminasi -> A/B/C' },
          { outcome: 'mtb_detected', processedDaysAgo: 2.5, notes: 'Xpert MTB Detected (RIF-R/S sintetis)' }
        ]
      });
    }
  }

  // Group C (8): DNA Extraction & QC — 2 QC fail in queue, 1 QC fail -> CONTINUE override, 1 QC fail -> REPEAT using backup tube C, 4 normal
  for (let i = 0; i < 8; i++) {
    const id = nextId();
    const num = String(idx - 1).padStart(3, '0');
    const baseSteps = [
      { outcome: 'pass', processedDaysAgo: 12, notes: 'Sputum diterima' },
      { outcome: 'pass', processedDaysAgo: 11, notes: 'Dekontaminasi -> A/B/C' },
      { outcome: 'mtb_detected', processedDaysAgo: 10, notes: 'Xpert MTB Detected (tabung A)' }
    ];
    if (i < 2) {
      // Extraction QC fail -> waiting in decision queue
      specs.push({
        id,
        name: `Pasien Sintetis ${num}`,
        ref: `RUJ-SYN-${num}`,
        receivedDaysAgo: 13 + i,
        steps: [
          ...baseSteps,
          { outcome: 'qc_fail', processedDaysAgo: 8, notes: 'Konsentrasi DNA rendah (< 1 ng/uL) dari tabung B; tabung C tersedia' }
        ]
      });
    } else if (i === 2) {
      // Extraction QC fail -> explicit CONTINUE override to PCR
      specs.push({
        id,
        name: `Pasien Sintetis ${num}`,
        ref: `RUJ-SYN-${num}`,
        receivedDaysAgo: 14,
        steps: [
          ...baseSteps,
          { outcome: 'qc_fail', processedDaysAgo: 9, notes: 'Rasio A260/280 sedikit di bawah ambang (1.55)' }
        ],
        decision: { decision: 'continue', reason: 'Konsentrasi cukup untuk PCR target; disetujui lanjut oleh supervisor' }
      });
    } else if (i === 3) {
      // Extraction QC fail -> explicit REPEAT using backup tube C -> then PASS to PCR
      specs.push({
        id,
        name: `Pasien Sintetis ${num}`,
        ref: `RUJ-SYN-${num}`,
        receivedDaysAgo: 15,
        steps: [
          ...baseSteps,
          { outcome: 'qc_fail', processedDaysAgo: 10, notes: 'Ekstraksi tabung B gagal QC' }
        ],
        decision: { decision: 'repeat', reason: 'Ulang ekstraksi DNA menggunakan tabung cadangan C' },
        postDecisionSteps: [
          { outcome: 'pass', processedDaysAgo: 0, notes: 'Ekstraksi ulang tabung C lulus QC (12.4 ng/uL)' }
        ]
      });
    } else {
      // Normal extraction -> PCR (make one stuck > 5d at PCR)
      specs.push({
        id,
        name: `Pasien Sintetis ${num}`,
        ref: `RUJ-SYN-${num}`,
        receivedDaysAgo: i === 4 ? 18 : 10,
        steps: [
          { outcome: 'pass', processedDaysAgo: i === 4 ? 17 : 9, notes: 'Sputum diterima' },
          { outcome: 'pass', processedDaysAgo: i === 4 ? 16 : 8, notes: 'Dekontaminasi -> A/B/C' },
          { outcome: 'mtb_detected', processedDaysAgo: i === 4 ? 15 : 7, notes: 'Xpert MTB Detected' },
          { outcome: 'pass', processedDaysAgo: i === 4 ? 14 : 6, notes: 'Ekstraksi DNA lulus QC' }
        ]
      });
    }
  }

  // Group D (6): PCR (3) & Library Prep (3)
  for (let i = 0; i < 6; i++) {
    const id = nextId();
    const num = String(idx - 1).padStart(3, '0');
    const isLibPrep = i >= 3;
    const steps = [
      { outcome: 'pass', processedDaysAgo: 14, notes: 'Sputum diterima' },
      { outcome: 'pass', processedDaysAgo: 13, notes: 'Dekontaminasi -> A/B/C' },
      { outcome: 'mtb_detected', processedDaysAgo: 12, notes: 'Xpert MTB Detected' },
      { outcome: 'pass', processedDaysAgo: 10, notes: 'Ekstraksi DNA lulus QC' },
      { outcome: 'pass', processedDaysAgo: 8, notes: 'Amplifikasi PCR berhasil' }
    ];
    if (isLibPrep) {
      steps.push({ outcome: 'pass', processedDaysAgo: 6, notes: 'Preparasi library selesai (indeks sintetis)' });
    }
    specs.push({
      id,
      name: `Pasien Sintetis ${num}`,
      ref: `RUJ-SYN-${num}`,
      receivedDaysAgo: 15,
      steps
    });
  }

  // Group E (12): Sequencing (4) & Analysis/Completed (8) across Illumina, Nanopore, GeneMind, HUGO
  const platforms = ['Illumina', 'Nanopore', 'GeneMind', 'HUGO'];
  for (let i = 0; i < 12; i++) {
    const id = nextId();
    const num = String(idx - 1).padStart(3, '0');
    const plat = platforms[i % platforms.length];
    const isCompleted = i >= 4;
    const isAnalysisFail = i === 11;
    const steps = [
      { outcome: 'pass', processedDaysAgo: 20, notes: 'Sputum diterima' },
      { outcome: 'pass', processedDaysAgo: 19, notes: 'Dekontaminasi -> A/B/C' },
      { outcome: i % 3 === 0 ? 'mtb_not_detected' : 'mtb_detected', processedDaysAgo: 18, notes: 'Uji Xpert selesai' },
      { outcome: 'pass', processedDaysAgo: 16, notes: 'Ekstraksi DNA lulus QC' },
      { outcome: 'pass', processedDaysAgo: 14, notes: 'PCR selesai' },
      { outcome: 'pass', processedDaysAgo: 12, notes: `Library prep untuk platform ${plat}` }
    ];
    if (isCompleted) {
      steps.push({ outcome: 'pass', processedDaysAgo: 9, notes: `Sequencing ${plat} selesai` });
      if (isAnalysisFail) {
        steps.push({ outcome: 'qc_fail', processedDaysAgo: 5, notes: `Analisis ${plat}: QC FAIL (LOW_MEAN_DEPTH), menunggu keputusan` });
      } else {
        steps.push({ outcome: 'pass', processedDaysAgo: 4, notes: `Analisis bioinformatika ${plat} selesai (QC PASS)` });
      }
    }
    specs.push({
      id,
      name: `Pasien Sintetis ${num}`,
      ref: `RUJ-SYN-${num}`,
      receivedDaysAgo: 21,
      steps
    });
  }

  return specs;
}

export async function runSeed(databaseUrl = process.env.DATABASE_URL) {
  const pool = createPool(databaseUrl);
  try {
    const specs = buildSeedSpecs();
    let inserted = 0;
    let skipped = 0;

    for (const spec of specs) {
      const exists = await pool.query('SELECT 1 FROM samples WHERE sample_id = $1', [spec.id]);
      if (exists.rows.length > 0) {
        skipped++;
        continue;
      }

      await wf.createSample(pool, SEED_ACTOR, {
        sample_id: spec.id,
        specimen_type: 'Sputum',
        referral_code: spec.ref,
        received_at: daysAgo(spec.receivedDaysAgo),
        patient: {
          full_name: spec.name,
          date_of_birth: '1990-01-01',
          sex: 'Tidak disebutkan',
          address: 'Alamat Sintetis (Data Fiktif)'
        },
        notes: 'Seed sintetis awal'
      });

      for (const st of spec.steps) {
        await wf.recordStageOutcome(pool, LAB_ACTOR, spec.id, {
          outcome: st.outcome,
          processed_at: daysAgo(st.processedDaysAgo),
          operator: LAB_ACTOR.id,
          notes: st.notes
        });
      }

      if (spec.decision) {
        await wf.recordDecision(pool, SUP_ACTOR, spec.id, spec.decision);
      }

      if (spec.postDecisionSteps) {
        for (const st of spec.postDecisionSteps) {
          await wf.recordStageOutcome(pool, LAB_ACTOR, spec.id, {
            outcome: st.outcome,
            processed_at: st.processedDaysAgo ? daysAgo(st.processedDaysAgo) : new Date(Date.now() + 1000).toISOString(),
            operator: LAB_ACTOR.id,
            notes: st.notes
          });
        }
      }

      inserted++;
    }

    // Phase 3: idempotently seed physical items & parent-child lineage matching each sample's stage
    const lineageStats = await seedLineageForSamples(pool);

    // Phase 4: idempotently seed QC batches, control samples (incl. 1 failed NTC batch), and sample evaluations
    const qcStats = await seedQcBatchesAndEvals(pool);

    // Phase 5: idempotently seed 4 platform batches (Illumina, Nanopore, GeneMind, HUGO) & sequencing runs
    const seqStats = await seedSequencingBatchesAndRuns(pool);

    // Phase 7: idempotently seed generic synthetic SOPs (v1+v2) and v1-pinned execution
    const sopStats = await seedSyntheticSops(pool);

    // Phase 8: idempotently seed synthetic reagent inventory and equipment registry
    const invStats = await seedInventoryAndEquipment(pool);

    // Phase 10: idempotently seed synthetic user accounts & backfill AES-256-GCM PII encryption
    const secStats = await seedSecurityAccountsAndEncryption(pool);

    return {
      total: specs.length,
      inserted,
      skipped,
      lineage: lineageStats,
      qc: qcStats,
      sequencing: seqStats,
      sops: sopStats,
      inventory: invStats,
      security: secStats
    };
  } finally {
    await pool.end();
  }
}

async function seedLineageForSamples(pool) {
  const { rows: samples } = await pool.query(
    'SELECT sample_id, current_stage_key FROM samples ORDER BY sample_id ASC'
  );
  const stageRank = {
    received: 1,
    decontamination: 2,
    xpert: 3,
    extraction: 4,
    pcr: 5,
    library_prep: 6,
    sequencing: 7,
    analysis: 8,
    completed: 9,
    stopped: 3
  };
  let itemsCreated = 0;
  let samplesSkipped = 0;
  let decBoxToggle = 0;

  for (const s of samples) {
    const existing = await pool.query(
      'SELECT 1 FROM biospecimen_items WHERE sample_id = $1 LIMIT 1',
      [s.sample_id]
    );
    if (existing.rows.length > 0) {
      samplesSkipped++;
      continue;
    }

    const rank = stageRank[s.current_stage_key] || 1;
    // 1. Root sputum
    const sputum = await ls.createItem(pool, SEED_ACTOR, {
      sample_id: s.sample_id,
      item_type: 'sputum',
      volume_ul: 3000,
      box_code: 'BOX-SPT-001',
      notes: 'Sputum primer diterima'
    });
    itemsCreated++;

    if (rank >= 2) {
      // 2. Decontamination split into 3 screw tubes A, B, C (distribute across BOX-DEC-001 & BOX-DEC-002)
      const targetDecBox = decBoxToggle < 24 ? 'BOX-DEC-001' : 'BOX-DEC-002';
      decBoxToggle++;
      const splitRes = await ls.splitDecontaminationABC(pool, LAB_ACTOR, sputum.item_id, {
        box_code: targetDecBox,
        volume_ul: 500
      });
      itemsCreated += 3;

      const tubeA = splitRes.tubes.find((t) => t.item_type === 'tube_a');
      const tubeB = splitRes.tubes.find((t) => t.item_type === 'tube_b');

      // Tube A used for Xpert if rank >= 3
      if (rank >= 3 && tubeA) {
        await ls.checkoutItem(pool, LAB_ACTOR, tubeA.item_id, { reason: 'Uji Xpert MTB/RIF Ultra' });
        await ls.returnItem(pool, LAB_ACTOR, tubeA.item_id, {
          volume_used_ul: 500,
          increment_freeze_thaw: false,
          reason: 'Habis dipakai untuk cartridge Xpert MTB/RIF Ultra'
        });
      }

      // Tube B -> DNA extract if rank >= 4
      if (rank >= 4 && tubeB) {
        await ls.checkoutItem(pool, LAB_ACTOR, tubeB.item_id, { reason: 'Ekstraksi DNA dari tabung B' });
        await ls.returnItem(pool, LAB_ACTOR, tubeB.item_id, {
          volume_used_ul: 250,
          increment_freeze_thaw: true,
          reason: 'Sisa tabung B dikembalikan setelah ekstraksi DNA'
        });
        const dna = await ls.createItem(pool, LAB_ACTOR, {
          sample_id: s.sample_id,
          parent_item_id: tubeB.item_id,
          item_type: 'dna_extract',
          volume_ul: 100,
          box_code: 'BOX-DNA-001',
          notes: 'Ekstrak DNA dari tabung B (tabung C cadangan)'
        });
        itemsCreated++;

        // DNA -> PCR product if rank >= 5
        if (rank >= 5) {
          const pcr = await ls.createItem(pool, LAB_ACTOR, {
            sample_id: s.sample_id,
            parent_item_id: dna.item_id,
            item_type: 'pcr_product',
            volume_ul: 50,
            box_code: 'BOX-LIB-001',
            notes: 'Amplikon PCR target TB'
          });
          itemsCreated++;

          // PCR -> Library if rank >= 6
          if (rank >= 6) {
            await ls.createItem(pool, LAB_ACTOR, {
              sample_id: s.sample_id,
              parent_item_id: pcr.item_id,
              item_type: 'library',
              volume_ul: 30,
              box_code: 'BOX-LIB-001',
              notes: 'Library siap sequencing'
            });
            itemsCreated++;
          }
        }
      }
    }
  }
  return { itemsCreated, samplesSkipped };
}

async function seedQcBatchesAndEvals(pool) {
  let batchesCreated = 0;
  let evalsCreated = 0;

  // Batch 1: Extraction QC batch with all PASSING controls
  const b1Exists = await pool.query("SELECT 1 FROM qc_batches WHERE batch_code = 'QC-EXT-SYN-01'");
  if (b1Exists.rows.length === 0) {
    await qcSvc.createBatch(pool, LAB_ACTOR, {
      batch_code: 'QC-EXT-SYN-01',
      procedure_key: 'extraction',
      notes: 'Batch ekstraksi DNA sintetis — seluruh kontrol lulus'
    });
    await qcSvc.recordControlSample(pool, LAB_ACTOR, 'QC-EXT-SYN-01', {
      control_code: 'EXT-POS-01',
      control_type: 'positive',
      expected_outcome: 'DNA >= 2.0 ng/uL',
      measured_metrics: { dna_conc_ng_ul: 14.2, a260_280: 1.86 },
      status: 'PASS',
      notes: 'Kontrol positif H37Rv sintetis lulus'
    });
    await qcSvc.recordControlSample(pool, LAB_ACTOR, 'QC-EXT-SYN-01', {
      control_code: 'EXT-NEG-01',
      control_type: 'negative',
      expected_outcome: 'Tidak terdeteksi DNA (< 0.1 ng/uL)',
      measured_metrics: { dna_conc_ng_ul: 0.02 },
      status: 'PASS',
      notes: 'Kontrol ekstraksi negatif bersih'
    });
    batchesCreated++;
  }

  // Batch 2: PCR QC batch with FAILED NTC control (flags the entire batch!)
  const b2Exists = await pool.query("SELECT 1 FROM qc_batches WHERE batch_code = 'QC-PCR-SYN-01'");
  if (b2Exists.rows.length === 0) {
    await qcSvc.createBatch(pool, LAB_ACTOR, {
      batch_code: 'QC-PCR-SYN-01',
      procedure_key: 'pcr',
      notes: 'Batch PCR sintetis — kontrol NTC gagal (kontaminasi amplikon)'
    });
    await qcSvc.recordControlSample(pool, LAB_ACTOR, 'QC-PCR-SYN-01', {
      control_code: 'PCR-POS-01',
      control_type: 'positive',
      expected_outcome: 'Amplikon >= 5.0 ng/uL',
      measured_metrics: { pcr_conc_ng_ul: 22.5 },
      status: 'PASS',
      notes: 'Kontrol positif PCR lulus'
    });
    await qcSvc.recordControlSample(pool, LAB_ACTOR, 'QC-PCR-SYN-01', {
      control_code: 'PCR-NTC-01',
      control_type: 'ntc',
      expected_outcome: 'Tidak ada amplifikasi (< 0.5 ng/uL)',
      measured_metrics: { pcr_conc_ng_ul: 6.4 },
      status: 'FAIL',
      reasons: ['NTC terdeteksi amplifikasi (6.4 ng/uL) — indikasi kontaminasi silang'],
      notes: 'Seluruh batch harus ditinjau ulang sebelum lanjut ke library prep'
    });
    batchesCreated++;
  }

  // Seed sample QC evaluations (feed_decision_gate: false so seeded workflow states stay intact)
  const existingEvals = await pool.query('SELECT COUNT(*)::int AS cnt FROM qc_evaluations');
  if (existingEvals.rows[0].cnt === 0) {
    const sampleEvals = [
      { sample_id: 'SYN-TB-0015', procedure_key: 'extraction', batch_code: 'QC-EXT-SYN-01', metrics: { dna_conc_ng_ul: 0.6, a260_280: 1.42, a260_230: 1.1 }, notes: 'DNA rendah dari tabung B' },
      { sample_id: 'SYN-TB-0017', procedure_key: 'extraction', batch_code: 'QC-EXT-SYN-01', metrics: { dna_conc_ng_ul: 3.1, a260_280: 1.55, a260_230: 1.65 }, notes: 'A260/280 rentang WARN' },
      { sample_id: 'SYN-TB-0019', procedure_key: 'extraction', batch_code: 'QC-EXT-SYN-01', metrics: { dna_conc_ng_ul: 15.8, a260_280: 1.88, a260_230: 2.05 }, notes: 'Ekstraksi DNA PASS' },
      { sample_id: 'SYN-TB-0023', procedure_key: 'pcr', batch_code: 'QC-PCR-SYN-01', metrics: { pcr_conc_ng_ul: 18.4 }, notes: 'Dalam batch PCR dengan NTC gagal' }
    ];
    for (const ev of sampleEvals) {
      await qcSvc.recordEvaluation(pool, LAB_ACTOR, { ...ev, feed_decision_gate: false });
      evalsCreated++;
    }
  }

  return { batchesCreated, evalsCreated };
}

async function seedSequencingBatchesAndRuns(pool) {
  let batchesCreated = 0;
  let runsCreated = 0;

  const plans = [
    {
      batch_id: 'BATCH-ILL-SYN-01',
      platform_key: 'illumina',
      assay: 'wgs',
      plate_type: '96_well_plate',
      kit_name: 'Illumina DNA Prep (Synthetic)',
      reagent_lot: 'LOT-ILL-2604A',
      run_code: 'RUN-ILL-2604-01',
      instrument_name: 'NextSeq 1000 (Synthetic)',
      flowcell_id: 'FC-ILL-001',
      samples: [
        { sid: 'SYN-TB-0029', well: 'A1', i7: 'UDP0001', i5: 'UDP0001', fq1: 'data/fastq/SYN-TB-0029_R1.fastq.gz', fq2: 'data/fastq/SYN-TB-0029_R2.fastq.gz' },
        { sid: 'SYN-TB-0033', well: 'A2', i7: 'UDP0002', i5: 'UDP0002', fq1: 'data/fastq/SYN-TB-0033_R1.fastq.gz', fq2: 'data/fastq/SYN-TB-0033_R2.fastq.gz' },
        { sid: 'SYN-TB-0037', well: 'A3', i7: 'UDP0003', i5: 'UDP0003', fq1: 'data/fastq/SYN-TB-0037_R1.fastq.gz', fq2: 'data/fastq/SYN-TB-0037_R2.fastq.gz' }
      ]
    },
    {
      batch_id: 'BATCH-ONT-SYN-01',
      platform_key: 'nanopore',
      assay: 'tngs_amplicon',
      plate_type: 'flowcell',
      kit_name: 'SQK-NBD114.24 (Synthetic)',
      reagent_lot: 'LOT-ONT-2604B',
      run_code: 'RUN-ONT-2604-01',
      instrument_name: 'MinION Mk1C (Synthetic)',
      flowcell_id: 'FAW00123',
      samples: [
        { sid: 'SYN-TB-0030', well: 'P1', barcode: 'barcode01', fq1: 'data/fastq/SYN-TB-0030_ont.fastq.gz', fq2: '' },
        { sid: 'SYN-TB-0034', well: 'P2', barcode: 'barcode02', fq1: 'data/fastq/SYN-TB-0034_ont.fastq.gz', fq2: '' },
        { sid: 'SYN-TB-0038', well: 'P3', barcode: 'barcode03', fq1: 'data/fastq/SYN-TB-0038_ont.fastq.gz', fq2: '' }
      ]
    },
    {
      batch_id: 'BATCH-GM-SYN-01',
      platform_key: 'genemind',
      assay: 'wgs',
      plate_type: '96_well_plate',
      kit_name: 'GeneMind GenoLab M Kit (Synthetic)',
      reagent_lot: 'LOT-GM-2604C',
      run_code: 'RUN-GM-2604-01',
      instrument_name: 'GenoLab M (Synthetic)',
      flowcell_id: 'GM-FC-001',
      samples: [
        { sid: 'SYN-TB-0031', well: 'B1', i7: 'GM-IDX-01', i5: 'GM-I5-01', fq1: 'data/fastq/SYN-TB-0031_R1.fastq.gz', fq2: 'data/fastq/SYN-TB-0031_R2.fastq.gz' },
        { sid: 'SYN-TB-0035', well: 'B2', i7: 'GM-IDX-02', i5: 'GM-I5-02', fq1: 'data/fastq/SYN-TB-0035_R1.fastq.gz', fq2: 'data/fastq/SYN-TB-0035_R2.fastq.gz' },
        { sid: 'SYN-TB-0039', well: 'B3', i7: 'GM-IDX-03', i5: 'GM-I5-03', fq1: 'data/fastq/SYN-TB-0039_R1.fastq.gz', fq2: 'data/fastq/SYN-TB-0039_R2.fastq.gz' }
      ]
    },
    {
      batch_id: 'BATCH-HUGO-SYN-01',
      platform_key: 'hugo',
      assay: 'targeted_panel',
      plate_type: 'pool',
      kit_name: 'HUGO TB Targeted Panel (Synthetic)',
      reagent_lot: 'LOT-HUGO-2604D',
      run_code: 'RUN-HUGO-2604-01',
      instrument_name: 'HUGO Sequencer (Synthetic)',
      flowcell_id: 'HG-FC-001',
      samples: [
        { sid: 'SYN-TB-0032', well: 'C1', i7: 'HG-01', i5: '', fq1: 'data/fastq/SYN-TB-0032_R1.fastq.gz', fq2: 'data/fastq/SYN-TB-0032_R2.fastq.gz' },
        { sid: 'SYN-TB-0036', well: 'C2', i7: 'HG-02', i5: '', fq1: 'data/fastq/SYN-TB-0036_R1.fastq.gz', fq2: 'data/fastq/SYN-TB-0036_R2.fastq.gz' },
        { sid: 'SYN-TB-0040', well: 'C3', i7: 'HG-03', i5: '', fq1: 'data/fastq/SYN-TB-0040_R1.fastq.gz', fq2: 'data/fastq/SYN-TB-0040_R2.fastq.gz' }
      ]
    }
  ];

  for (const p of plans) {
    const exists = await pool.query('SELECT 1 FROM sequencing_batches WHERE batch_id = $1', [p.batch_id]);
    if (exists.rows.length > 0) continue;

    await seqSvc.createBatch(pool, LAB_ACTOR, {
      batch_id: p.batch_id,
      platform_key: p.platform_key,
      assay: p.assay,
      plate_type: p.plate_type,
      kit_name: p.kit_name,
      reagent_lot: p.reagent_lot,
      prep_date: '2026-04-15',
      notes: `Batch sintetis ${p.platform_key}`
    });
    batchesCreated++;

    for (const s of p.samples) {
      await seqSvc.addBatchItem(pool, LAB_ACTOR, p.batch_id, {
        sample_id: s.sid,
        well_position: s.well,
        index_i7: s.i7 || '',
        index_i5: s.i5 || '',
        barcode_id: s.barcode || '',
        fastq_1: s.fq1,
        fastq_2: s.fq2,
        collection_date: '2026-04'
      });
    }

    await seqSvc.createRun(pool, LAB_ACTOR, {
      run_code: p.run_code,
      batch_id: p.batch_id,
      instrument_name: p.instrument_name,
      flowcell_id: p.flowcell_id,
      run_status: 'completed',
      notes: `Run sintetis ${p.platform_key}`
    });
    runsCreated++;
  }

  return { batchesCreated, runsCreated };
}

async function seedSyntheticSops(pool) {
  let sopsCreated = 0;
  let executionsCreated = 0;

  // Generic Synthetic SOP 1: Linked to decontamination
  const s1 = await pool.query("SELECT 1 FROM sops WHERE sop_code = 'SOP-SYN-001'");
  if (s1.rows.length === 0) {
    await sopSvc.createSop(pool, SUP_ACTOR, {
      sop_code: 'SOP-SYN-001',
      title: 'Prosedur Dekontaminasi & Pembagian Tabung A/B/C [SINTETIS]',
      purpose: 'Contoh SOP generik sintetis untuk dekontaminasi sputum dan pembagian ke 3 tabung ulir.',
      owner: 'Supervisor Sintetis B',
      linked_stage_key: 'decontamination',
      approver: 'Supervisor Sintetis B',
      change_note: 'Rilis awal v1 (contoh sintetis)',
      steps: [
        { title: 'Persiapan BSC & Verifikasi ID Pseudonim', instructions: 'Pastikan aliran udara BSC stabil dan verifikasi label tabung.', duration_min: 5, checkpoint: true },
        { title: 'Inkubasi Reagen Dekontaminasi', instructions: 'Campurkan reagen dekontaminasi sesuai volume sintetis.', duration_min: 15, temperature_c: 22, reagent: 'Reagen Sintetis A' },
        { title: 'Sentrifugasi & Resuspensi', instructions: 'Sentrifugasi dan resuspensi pelet dengan buffer.', duration_min: 20, temperature_c: 4, reagent: 'Buffer Sintetis B' },
        { title: 'Pembagian ke Tabung Ulir A, B, C', instructions: 'Bagi suspensi ke 3 tabung ulir dan simpan di kotak penyimpanan.', duration_min: 10, checkpoint: true }
      ]
    });
    sopsCreated++;
  }

  // Generic Synthetic SOP 2: Linked to extraction (with v1, a signed-off execution on v1, THEN v2 published!)
  const s2 = await pool.query("SELECT 1 FROM sops WHERE sop_code = 'SOP-SYN-002'");
  if (s2.rows.length === 0) {
    const created = await sopSvc.createSop(pool, SUP_ACTOR, {
      sop_code: 'SOP-SYN-002',
      title: 'Prosedur Ekstraksi DNA Generik [SINTETIS]',
      purpose: 'Contoh SOP generik sintetis untuk ekstraksi DNA dan pengukuran QC.',
      owner: 'Supervisor Sintetis B',
      linked_stage_key: 'extraction',
      approver: 'Supervisor Sintetis B',
      change_note: 'Rilis awal v1 (contoh sintetis)',
      steps: [
        { title: 'Lisis Sel', instructions: 'Inkubasi sampel dengan buffer lisis sintetis.', duration_min: 30, temperature_c: 56, reagent: 'Lysis Buffer Sintetis' },
        { title: 'Purifikasi Kolom', instructions: 'Cuci dan elusi DNA menggunakan kolom silika.', duration_min: 20, reagent: 'Elution Buffer Sintetis' },
        { title: 'Pengukuran Konsentrasi QC', instructions: 'Ukur konsentrasi dan rasio kemurnian DNA.', duration_min: 10, checkpoint: true }
      ]
    });
    sopsCreated++;

    // Run & sign off an execution pinned to v1 BEFORE publishing v2
    const exec = await sopSvc.startExecution(pool, LAB_ACTOR, {
      sop_id: created.sop.sop_id,
      linked_sample_ids: ['SYN-TB-0019', 'SYN-TB-0020'],
      linked_batch_id: 'QC-EXT-SYN-01',
      reagent_lots: [{ name: 'Lysis Buffer Sintetis', lot: 'LOT-EXT-01' }],
      notes: 'Eksekusi sintetis menggunakan v1'
    });
    await sopSvc.updateExecution(pool, LAB_ACTOR, exec.execution_id, {
      step_completions: [
        { step_no: 1, completed: true, note: 'Selesai 30 menit', completed_at: new Date().toISOString() },
        { step_no: 2, completed: true, note: 'Elusi 100 uL', completed_at: new Date().toISOString() },
        { step_no: 3, completed: true, note: 'QC lulus', completed_at: new Date().toISOString() }
      ],
      sign_off: true,
      signed_off_by: 'Supervisor Sintetis B'
    });
    executionsCreated++;

    // Now publish v2 (adds a 4th step) — old execution MUST still show v1 (3 steps)!
    await sopSvc.publishNewVersion(pool, SUP_ACTOR, created.sop.sop_id, {
      change_note: 'Menambahkan langkah verifikasi tabung cadangan C (v2 sintetis)',
      approver: 'Supervisor Sintetis B',
      steps: [
        { title: 'Verifikasi Tabung B & Cadangan C', instructions: 'Pastikan tabung B siap dan tabung C tetap tersimpan di -80C.', duration_min: 5, checkpoint: true },
        { title: 'Lisis Sel', instructions: 'Inkubasi sampel dengan buffer lisis sintetis.', duration_min: 30, temperature_c: 56, reagent: 'Lysis Buffer Sintetis' },
        { title: 'Purifikasi Kolom', instructions: 'Cuci dan elusi DNA menggunakan kolom silika.', duration_min: 20, reagent: 'Elution Buffer Sintetis' },
        { title: 'Pengukuran Konsentrasi QC', instructions: 'Ukur konsentrasi dan rasio kemurnian DNA.', duration_min: 10, checkpoint: true }
      ]
    });
  }

  return { sopsCreated, executionsCreated };
}

function dateOffsetIso(daysFromToday) {
  return new Date(Date.now() + daysFromToday * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

async function seedInventoryAndEquipment(pool) {
  let reagentsCreated = 0;
  let equipmentCreated = 0;

  const syntheticReagents = [
    {
      reagent_code: 'REG-SYN-001',
      name: 'Kit Ekstraksi DNA Sintetis (Kolom Silika)',
      category: 'kit',
      lot_number: 'LOT-EXT-SYN-26A',
      expiry_date: dateOffsetIso(180),
      quantity: 96,
      unit: 'rxn',
      min_stock: 20,
      storage_location: 'Kulkas Reagen 4°C — Rak 1',
      notes: 'Stok sehat sintetis untuk ekstraksi DNA'
    },
    {
      reagent_code: 'REG-SYN-002',
      name: 'Kartrid Xpert MTB/RIF Ultra [SINTETIS]',
      category: 'consumable',
      lot_number: 'LOT-XPT-SYN-26B',
      expiry_date: dateOffsetIso(14),
      quantity: 8,
      unit: 'cartridge',
      min_stock: 15,
      storage_location: 'Lemari Suhu Ruang 22°C — Rak B',
      notes: 'Stok rendah & mendekati kedaluwarsa (uji peringatan)'
    },
    {
      reagent_code: 'REG-SYN-003',
      name: 'Master Mix PCR Target TB [SINTETIS - KEDALUWARSA]',
      category: 'reagent',
      lot_number: 'LOT-PCR-SYN-25Z',
      expiry_date: dateOffsetIso(-20),
      quantity: 40,
      unit: 'rxn',
      min_stock: 10,
      storage_location: 'Freezer -20°C — Rak 2',
      notes: 'Lot sintetis kedaluwarsa untuk demonstrasi peringatan pemakaian'
    },
    {
      reagent_code: 'REG-SYN-004',
      name: 'Illumina DNA Prep Library Kit [SINTETIS]',
      category: 'kit',
      lot_number: 'LOT-ILL-2604A',
      expiry_date: dateOffsetIso(240),
      quantity: 48,
      unit: 'rxn',
      min_stock: 12,
      storage_location: 'Freezer -20°C — Rak 1',
      notes: 'Kit sintetis terhubung dengan BATCH-ILL-SYN-01'
    }
  ];

  for (const r of syntheticReagents) {
    const ex = await pool.query('SELECT 1 FROM reagent_inventory WHERE reagent_code = $1', [r.reagent_code]);
    if (ex.rows.length > 0) continue;
    await invSvc.createReagent(pool, SUP_ACTOR, r);
    reagentsCreated++;
  }

  // Record 1 synthetic usage linked to BATCH-ILL-SYN-01 if not yet logged
  const uEx = await pool.query(
    `SELECT 1 FROM reagent_usage_logs u
       JOIN reagent_inventory r ON r.reagent_id = u.reagent_id
      WHERE r.reagent_code = 'REG-SYN-004' AND u.linked_batch_id = 'BATCH-ILL-SYN-01'`
  );
  if (uEx.rows.length === 0) {
    const bEx = await pool.query("SELECT 1 FROM sequencing_batches WHERE batch_id = 'BATCH-ILL-SYN-01'");
    if (bEx.rows.length > 0) {
      await invSvc.recordReagentUsage(pool, LAB_ACTOR, 'REG-SYN-004', {
        quantity_used: 3,
        linked_batch_id: 'BATCH-ILL-SYN-01',
        notes: 'Pemakaian sintetis untuk 3 sampel pada BATCH-ILL-SYN-01'
      });
    }
  }

  const syntheticEquipment = [
    {
      equipment_code: 'EQ-SYN-001',
      name: 'GeneXpert XVI Modul [SINTETIS]',
      equipment_type: 'xpert',
      serial_number: 'SN-GX-SYN-001',
      location: 'Ruang BSL-2A',
      status: 'operational',
      last_calibration_date: dateOffsetIso(-90),
      next_calibration_date: dateOffsetIso(275),
      last_maintenance_date: dateOffsetIso(-30),
      next_maintenance_date: dateOffsetIso(60),
      calibration_interval_days: 365,
      notes: 'Instrumen Xpert sintetis aktif'
    },
    {
      equipment_code: 'EQ-SYN-002',
      name: 'Thermal Cycler PCR-96 [SINTETIS - KALIBRASI TERLAMBAT]',
      equipment_type: 'pcr_cycler',
      serial_number: 'SN-PCR-SYN-002',
      location: 'Ruang Pre-PCR',
      status: 'operational',
      last_calibration_date: dateOffsetIso(-395),
      next_calibration_date: dateOffsetIso(-30),
      last_maintenance_date: dateOffsetIso(-60),
      next_maintenance_date: dateOffsetIso(30),
      calibration_interval_days: 365,
      notes: 'Kalibrasi sintetis melewati jatuh tempo untuk uji peringatan'
    },
    {
      equipment_code: 'EQ-SYN-003',
      name: 'NextSeq 1000 Sequencer [SINTETIS]',
      equipment_type: 'sequencer',
      serial_number: 'SN-NSQ-SYN-003',
      location: 'Ruang Sekuensing',
      status: 'operational',
      last_calibration_date: dateOffsetIso(-45),
      next_calibration_date: dateOffsetIso(320),
      last_maintenance_date: dateOffsetIso(-15),
      next_maintenance_date: dateOffsetIso(75),
      calibration_interval_days: 365,
      notes: 'Platform sekuensing sintetis operasional'
    },
    {
      equipment_code: 'EQ-SYN-004',
      name: 'Sentrifus Dingin 4°C [SINTETIS]',
      equipment_type: 'centrifuge',
      serial_number: 'SN-CNT-SYN-004',
      location: 'Ruang Dekontaminasi BSL-2',
      status: 'maintenance',
      last_calibration_date: dateOffsetIso(-180),
      next_calibration_date: dateOffsetIso(185),
      last_maintenance_date: dateOffsetIso(-100),
      next_maintenance_date: dateOffsetIso(-5),
      calibration_interval_days: 365,
      notes: 'Sedang dalam perawatan berkala sintetis'
    }
  ];

  for (const eq of syntheticEquipment) {
    const ex = await pool.query('SELECT 1 FROM equipment_registry WHERE equipment_code = $1', [eq.equipment_code]);
    if (ex.rows.length > 0) continue;
    await invSvc.createEquipment(pool, SUP_ACTOR, eq);
    equipmentCreated++;
  }

  return { reagentsCreated, equipmentCreated };
}

async function seedSecurityAccountsAndEncryption(pool) {
  const syntheticUsers = [
    { username: 'admin_syn', display_name: 'Admin Sintetis', role: 'admin', password: 'SynAdmin#2026!' },
    { username: 'sup_syn', display_name: 'Supervisor Sintetis B', role: 'lab_supervisor', password: 'SynSuper#2026!' },
    { username: 'lab_syn', display_name: 'Petugas Sintetis A', role: 'lab_technician', password: 'SynLabTech#2026!' },
    { username: 'clin_syn', display_name: 'Klinis Sintetis C', role: 'clinical_officer', password: 'SynClinic#2026!' },
    { username: 'res_syn', display_name: 'Peneliti Sintetis D', role: 'researcher', password: 'SynResearch#2026!' }
  ];
  let usersCreated = 0;
  for (const u of syntheticUsers) {
    const ex = await pool.query('SELECT 1 FROM users WHERE username = $1', [u.username]);
    if (ex.rows.length > 0) continue;
    await authSvc.createUser(pool, SEED_ACTOR, u, { bypassAuth: true });
    usersCreated++;
  }
  const encRes = await compSvc.encryptExistingPiiRows(pool);
  return { usersCreated, piiEncryptedBackfilled: encRes.encrypted };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runSeed()
    .then((res) => {
      console.log(JSON.stringify(res, null, 2));
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
