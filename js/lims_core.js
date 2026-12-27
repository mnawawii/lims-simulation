/*
 * TB Genomics Portfolio — LIMS Simulation Core State, Masking & Contract Loop
 * Research use only — synthetic data only; not a validated clinical diagnostic or production LIMS.
 *
 * Zero external dependencies. Works in browser (<script>) and Node.js (require).
 */
(function (root, factory) {
  const contracts = typeof module === 'object' && module.exports
    ? require('./contracts.js')
    : root.LimsContracts;
  const exportsObj = factory(contracts);
  if (typeof module === 'object' && module.exports) {
    module.exports = exportsObj;
  }
  root.LimsCore = exportsObj;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (C) {
  'use strict';

  const STORAGE_KEY = 'lims-sim-2';
  const LEGACY_STORAGE_KEY = 'lims-sim-1';
  const JENIS = Object.freeze({
    Plasma: 'PLS',
    Swab: 'SWB',
    DNA: 'DNA',
    'Darah EDTA': 'WB'
  });

  function nowLabel() {
    try {
      return new Date().toLocaleString('id-ID', { dateStyle: 'short', timeStyle: 'short' });
    } catch (e) {
      return new Date().toISOString();
    }
  }

  function parseAliquotId(aliquotId) {
    const m = String(aliquotId || '').match(/^(.*)-A(\d+)$/);
    if (!m) return null;
    return { sampleId: m[1], aliquotNum: parseInt(m[2], 10) };
  }

  function liveAliquots(state) {
    const out = [];
    (state.s || []).forEach(function (s) {
      (s.a || []).forEach(function (a) {
        if (a.st !== 'Habis') {
          out.push({ s: s, a: a, id: s.id + '-A' + a.n });
        }
      });
    });
    return out;
  }

  function findAliquot(state, aliquotId) {
    for (let i = 0; i < (state.s || []).length; i++) {
      const s = state.s[i];
      for (let j = 0; j < (s.a || []).length; j++) {
        const a = s.a[j];
        const fullId = s.id + '-A' + a.n;
        if (fullId === aliquotId) {
          return { s: s, a: a, id: fullId };
        }
      }
    }
    return null;
  }

  function findSample(state, sampleId) {
    return (state.s || []).find(function (s) { return s.id === sampleId; }) || null;
  }

  function allocateSlots(state, jenis, count) {
    const used = new Set(liveAliquots(state).map(function (x) { return x.a.box + x.a.pos; }));
    const out = [];
    const code = JENIS[jenis] || 'DNA';
    for (let b = 1; out.length < count; b++) {
      const boxKey = 'BOX-' + code + '-' + String(b).padStart(3, '0');
      for (let i = 0; i < 81 && out.length < count; i++) {
        const pos = 'ABCDEFGHI'[(i / 9) | 0] + ((i % 9) + 1);
        if (!used.has(boxKey + pos)) {
          out.push({ box: boxKey, pos: pos });
        }
      }
    }
    return out;
  }

  function nextSampleId(state) {
    let maxNum = 0;
    (state.s || []).forEach(function (s) {
      const m = String(s.id || '').match(/^S-26-(\d+)$/);
      if (m) {
        const n = parseInt(m[1], 10);
        if (n > maxNum) maxNum = n;
      }
    });
    return 'S-26-' + String(maxNum + 1).padStart(4, '0');
  }

  function ensureMaskEntry(state, rawSampleId) {
    if (!rawSampleId) return '';
    if (!state.mask_map) state.mask_map = {};
    if (!state.mask_map[rawSampleId]) {
      const nextIdx = Object.keys(state.mask_map).length + 1;
      state.mask_map[rawSampleId] = 'RES-' + String(nextIdx).padStart(4, '0');
    }
    return state.mask_map[rawSampleId];
  }

  function appendLog(state, id, text, role) {
    if (!state.log) state.log = [];
    state.log.unshift({
      w: nowLabel(),
      id: id,
      t: text,
      o: role || 'Sistem'
    });
  }

  function addSample(state, draft, role) {
    const customId = draft.id ? String(draft.id).trim() : '';
    const id = customId || nextSampleId(state);
    if (customId) {
      const idErrs = C.validateSampleId(customId, 'sample_id');
      if (idErrs.length > 0) {
        throw new Error(idErrs.join('; '));
      }
      if (findSample(state, customId)) {
        throw new Error('Sample ID "' + customId + '" sudah terdaftar.');
      }
    }

    const aliquotCount = Number(draft.n) || 1;
    const volume = Number(draft.vol) || 200;
    const jenis = draft.jenis && JENIS[draft.jenis] ? draft.jenis : 'DNA';
    const slots = allocateSlots(state, jenis, aliquotCount);
    const sample = {
      id: id,
      nama: draft.nama || 'Pasien Contoh',
      jenis: jenis,
      ref: draft.ref || '',
      n: aliquotCount,
      vol: volume,
      d: new Date().toDateString(),
      a: slots.map(function (p, i) {
        return { box: p.box, pos: p.pos, n: i + 1, vol: volume, st: 'Utuh', ft: 0 };
      }),
      seq: draft.seq ? normalizeSeqFields(draft.seq) : defaultEmptySeq(),
      genomics: draft.genomics || null
    };
    state.s.push(sample);
    ensureMaskEntry(state, id);
    appendLog(state, id, 'Registrasi dan penyimpanan ' + aliquotCount + ' tabung (' + jenis + ')', role);
    return id;
  }

  function defaultEmptySeq() {
    return {
      batch_id: '',
      platform: 'illumina',
      assay: 'wgs',
      fastq_1: '',
      fastq_2: '',
      collection_date: '',
      pdst_file: ''
    };
  }

  function normalizeSeqFields(seq) {
    const s = seq || {};
    return {
      batch_id: String(s.batch_id || '').trim(),
      platform: s.platform === 'nanopore' ? 'nanopore' : 'illumina',
      assay: s.assay === 'tngs_amplicon' ? 'tngs_amplicon' : 'wgs',
      fastq_1: String(s.fastq_1 || '').trim(),
      fastq_2: String(s.fastq_2 || '').trim(),
      collection_date: String(s.collection_date || '').trim(),
      pdst_file: String(s.pdst_file || '').trim()
    };
  }

  function createInitialState() {
    const state = { schema_version: C.SCHEMA_VERSION, s: [], log: [], mask_map: {} };
    const seeds = [
      {
        nama: 'Pasien Contoh 1',
        jenis: 'Plasma',
        ref: '',
        n: 4,
        vol: 500
      },
      {
        nama: 'Pasien Contoh 2',
        jenis: 'Swab',
        ref: '',
        n: 4,
        vol: 500
      },
      {
        nama: 'Pasien Contoh 3',
        jenis: 'DNA',
        ref: 'RUJ-TB-001',
        n: 4,
        vol: 500,
        seq: {
          batch_id: 'LIMS-RT-01',
          platform: 'illumina',
          assay: 'wgs',
          fastq_1: 'data/fastq/S-26-0003_R1.fastq.gz',
          fastq_2: 'data/fastq/S-26-0003_R2.fastq.gz',
          collection_date: '2026-04',
          pdst_file: ''
        }
      },
      {
        nama: 'Pasien Contoh 4',
        jenis: 'DNA',
        ref: 'RUJ-TB-002',
        n: 4,
        vol: 500,
        seq: {
          batch_id: 'LIMS-RT-01',
          platform: 'illumina',
          assay: 'wgs',
          fastq_1: 'data/fastq/S-26-0004_R1.fastq.gz',
          fastq_2: 'data/fastq/S-26-0004_R2.fastq.gz',
          collection_date: '2026-04',
          pdst_file: ''
        }
      },
      {
        nama: 'Pasien Contoh 5',
        jenis: 'Darah EDTA',
        ref: '',
        n: 4,
        vol: 500
      },
      {
        nama: 'Pasien Contoh 6',
        jenis: 'DNA',
        ref: 'RUJ-TNGS-001',
        n: 2,
        vol: 200,
        seq: {
          batch_id: 'SYNTHETIC-TNGS-01',
          platform: 'illumina',
          assay: 'tngs_amplicon',
          fastq_1: 'data/fastq/S-26-0006_R1.fastq.gz',
          fastq_2: 'data/fastq/S-26-0006_R2.fastq.gz',
          collection_date: '2026-04',
          pdst_file: ''
        }
      }
    ];
    seeds.forEach(function (seed) {
      addSample(state, seed, 'Sistem');
    });
    return state;
  }

  function migrateState(raw) {
    if (!raw || !Array.isArray(raw.s)) return createInitialState();
    const state = {
      schema_version: C.SCHEMA_VERSION,
      s: raw.s.map(function (s) {
        return Object.assign({}, s, {
          seq: s.seq ? normalizeSeqFields(s.seq) : defaultEmptySeq(),
          genomics: s.genomics || null
        });
      }),
      log: Array.isArray(raw.log) ? raw.log : [],
      mask_map: raw.mask_map && typeof raw.mask_map === 'object' ? raw.mask_map : {}
    };
    state.s.forEach(function (s) { ensureMaskEntry(state, s.id); });
    return state;
  }

  // ---- Role-Based Masking (Peneliti vs Petugas Lab) ----

  function maskId(state, rawId, role) {
    if (!rawId) return '';
    if (role !== 'Peneliti') return rawId;
    const parsed = parseAliquotId(rawId);
    if (parsed) {
      return ensureMaskEntry(state, parsed.sampleId) + '-A' + parsed.aliquotNum;
    }
    return ensureMaskEntry(state, rawId);
  }

  function maskPatientName(nama, role) {
    return role === 'Peneliti' ? 'identitas disembunyikan' : String(nama || '');
  }

  function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function maskText(state, text, role) {
    const raw = String(text || '');
    if (role !== 'Peneliti' || !raw) return raw;
    let out = raw;

    // Collect all sensitive identifiers (sample IDs, neighbour IDs, patient names)
    const idPairs = [];
    const map = state.mask_map || {};
    Object.keys(map).forEach(function (rawId) {
      idPairs.push({ raw: rawId, masked: map[rawId] });
    });
    (state.s || []).forEach(function (s) {
      if (s.id && !map[s.id]) {
        idPairs.push({ raw: s.id, masked: ensureMaskEntry(state, s.id) });
      }
      if (s.genomics && s.genomics.cluster && s.genomics.cluster.nearest_neighbour_id) {
        const nid = s.genomics.cluster.nearest_neighbour_id;
        if (!map[nid]) {
          idPairs.push({ raw: nid, masked: ensureMaskEntry(state, nid) });
        }
      }
    });

    // Replace longer tokens first to avoid partial prefix replacement
    idPairs.sort(function (a, b) { return b.raw.length - a.raw.length; });
    idPairs.forEach(function (pair) {
      if (!pair.raw) return;
      const rx = new RegExp(escapeRegExp(pair.raw), 'g');
      out = out.replace(rx, pair.masked);
    });

    // Mask patient names if any leaked into log strings
    (state.s || []).forEach(function (s) {
      if (s.nama && s.nama.length >= 3) {
        const rx = new RegExp(escapeRegExp(s.nama), 'gi');
        out = out.replace(rx, '[identitas disembunyikan]');
      }
    });
    return out;
  }

  function maskReportPath(state, reportPath, role) {
    if (!reportPath) return '';
    return maskText(state, reportPath, role);
  }

  // ---- Sequencing Linkage & Samplesheet v1 Export ----

  function updateSequencingLinkage(state, sampleId, seqFields, role) {
    if (role === 'Peneliti') {
      return { ok: false, errors: ['Peran Peneliti hanya dapat melihat data (tidak dapat mengubah tautan sequencing).'] };
    }
    const sample = findSample(state, sampleId);
    if (!sample) {
      return { ok: false, errors: ['Sampel "' + sampleId + '" tidak ditemukan.'] };
    }
    const normalized = normalizeSeqFields(seqFields);
    const previewRow = Object.assign({ sample_id: sample.id }, normalized);
    const errors = C.validateSamplesheetRows([previewRow]);
    if (errors.length > 0) {
      return { ok: false, errors: errors };
    }
    sample.seq = normalized;
    appendLog(
      state,
      sample.id,
      'Perbarui tautan sequencing: batch ' + normalized.batch_id + ', ' + normalized.platform + '/' + normalized.assay,
      role
    );
    return { ok: true, errors: [], sample: sample };
  }

  function buildSamplesheetRowFromSample(sample) {
    const seq = sample.seq || defaultEmptySeq();
    return {
      sample_id: sample.id,
      fastq_1: seq.fastq_1 || '',
      fastq_2: seq.fastq_2 || '',
      platform: seq.platform || 'illumina',
      assay: seq.assay || 'wgs',
      batch_id: seq.batch_id || '',
      collection_date: seq.collection_date || '',
      pdst_file: seq.pdst_file || ''
    };
  }

  function exportSamplesheet(state, sampleIds, role) {
    if (role === 'Peneliti') {
      return {
        ok: false,
        errors: ['Peran Peneliti tidak diizinkan mengekspor Samplesheet v1 (hanya baca).'],
        csv: null,
        filename: null,
        rowCount: 0
      };
    }
    if (!Array.isArray(sampleIds) || sampleIds.length === 0) {
      return {
        ok: false,
        errors: ['Pilih minimal satu sampel untuk diekspor ke Samplesheet v1 CSV.'],
        csv: null,
        filename: null,
        rowCount: 0
      };
    }

    const rows = [];
    const missing = [];
    sampleIds.forEach(function (sid) {
      const s = findSample(state, sid);
      if (!s) {
        missing.push('Sampel "' + sid + '" tidak ditemukan di LIMS.');
      } else {
        rows.push(buildSamplesheetRowFromSample(s));
      }
    });
    if (missing.length > 0) {
      return { ok: false, errors: missing, csv: null, filename: null, rowCount: 0 };
    }

    const serialized = C.serializeSamplesheetCsv(rows);
    if (!serialized.ok) {
      return {
        ok: false,
        errors: serialized.errors,
        csv: null,
        filename: null,
        rowCount: 0
      };
    }

    const batches = Array.from(new Set(rows.map(function (r) { return r.batch_id; })));
    const batchLabel = batches.length === 1 ? batches[0] : 'MULTI-BATCH';
    const filename = 'samplesheet_' + batchLabel + '.v1.csv';

    appendLog(
      state,
      batchLabel,
      'Ekspor Samplesheet v1 (' + rows.length + ' sampel: ' + sampleIds.join(', ') + ')',
      role
    );
    return {
      ok: true,
      errors: [],
      csv: serialized.csv,
      filename: filename,
      rowCount: rows.length,
      batchId: batchLabel
    };
  }

  // ---- Batch Results Manifest v1 Import (JSON & Flattened CSV) ----

  function importManifest(state, rawText, options) {
    const opts = options || {};
    const role = opts.role || '';
    const filename = opts.filename || '';
    const createUnmatched = Boolean(opts.createUnmatched);

    if (role === 'Peneliti') {
      return {
        ok: false,
        format: 'unknown',
        errors: ['Peran Peneliti tidak diizinkan mengimpor hasil genomik (akses baca saja).'],
        batchMeta: null,
        matched: [],
        created: [],
        unmatched: []
      };
    }

    const parsed = C.parseAndValidateManifestImport(rawText, filename);
    if (!parsed.ok) {
      // Strictly reject with zero state mutation
      return {
        ok: false,
        format: parsed.format,
        errors: parsed.errors,
        batchMeta: null,
        matched: [],
        created: [],
        unmatched: []
      };
    }

    const importedAt = nowLabel();
    const matched = [];
    const created = [];
    const unmatched = [];

    parsed.records.forEach(function (rec) {
      let sample = findSample(state, rec.sample_id);
      if (!sample && createUnmatched) {
        addSample(
          state,
          {
            id: rec.sample_id,
            nama: 'Sampel Sintetis ' + rec.sample_id,
            jenis: 'DNA',
            ref: 'IMPORT-' + rec.batch_id,
            n: 2,
            vol: 200,
            seq: {
              batch_id: rec.batch_id,
              platform: rec.platform || 'illumina',
              assay: rec.assay || 'wgs',
              fastq_1: 'data/fastq/' + rec.sample_id + '_R1.fastq.gz',
              fastq_2: rec.platform === 'nanopore' ? '' : 'data/fastq/' + rec.sample_id + '_R2.fastq.gz',
              collection_date: '',
              pdst_file: ''
            }
          },
          role
        );
        sample = findSample(state, rec.sample_id);
        created.push(rec.sample_id);
      }

      if (!sample) {
        unmatched.push(rec.sample_id);
        return;
      }

      ensureMaskEntry(state, sample.id);
      if (rec.cluster && rec.cluster.nearest_neighbour_id) {
        ensureMaskEntry(state, rec.cluster.nearest_neighbour_id);
      }

      sample.genomics = Object.assign({}, rec, {
        source_format: parsed.format,
        imported_at: importedAt
      });

      const linLabel = rec.lineage && (rec.lineage.sub_lineage || rec.lineage.main_lineage)
        ? (rec.lineage.sub_lineage || rec.lineage.main_lineage)
        : '—';
      const drLabel = rec.dr_type || (rec.qc_status === 'FAIL' ? 'Not_Evaluated' : '—');
      const rDrugs = rec.resistant_drugs.length ? ' [' + rec.resistant_drugs.join(',') + ']' : '';
      const clLabel = rec.cluster && rec.cluster.cluster_id ? ', klaster ' + rec.cluster.cluster_id : '';
      appendLog(
        state,
        sample.id,
        'Impor hasil genomik (' + rec.batch_id + '): QC ' + rec.qc_status + ', ' + drLabel + rDrugs + ', lineage ' + linLabel + clLabel,
        role
      );
      matched.push(sample.id);
    });

    const batchId = (parsed.batchMeta && parsed.batchMeta.batch_id) || 'BATCH';
    appendLog(
      state,
      batchId,
      'Impor Manifest v1 (' + parsed.format.toUpperCase() + '): ' +
        matched.length + ' sampel diperbarui' +
        (created.length ? ' (' + created.length + ' sampel sintetis baru)' : '') +
        (unmatched.length ? ', ' + unmatched.length + ' ID tidak cocok' : ''),
      role
    );

    return {
      ok: true,
      format: parsed.format,
      errors: [],
      batchMeta: parsed.batchMeta,
      matched: matched,
      created: created,
      unmatched: unmatched
    };
  }

  return {
    STORAGE_KEY: STORAGE_KEY,
    LEGACY_STORAGE_KEY: LEGACY_STORAGE_KEY,
    JENIS: JENIS,
    parseAliquotId: parseAliquotId,
    liveAliquots: liveAliquots,
    findAliquot: findAliquot,
    findSample: findSample,
    allocateSlots: allocateSlots,
    nextSampleId: nextSampleId,
    ensureMaskEntry: ensureMaskEntry,
    appendLog: appendLog,
    addSample: addSample,
    defaultEmptySeq: defaultEmptySeq,
    normalizeSeqFields: normalizeSeqFields,
    createInitialState: createInitialState,
    migrateState: migrateState,
    maskId: maskId,
    maskPatientName: maskPatientName,
    maskText: maskText,
    maskReportPath: maskReportPath,
    updateSequencingLinkage: updateSequencingLinkage,
    buildSamplesheetRowFromSample: buildSamplesheetRowFromSample,
    exportSamplesheet: exportSamplesheet,
    importManifest: importManifest
  };
});
