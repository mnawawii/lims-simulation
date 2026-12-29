/*
 * LIMS-Target Phase 6 Frontend Module:
 *   - Preview-before-commit result import (Xpert MTB/RIF Ultra CSV, Sequencing QC CSV, TB Pipeline JSON Manifest)
 *   - Idempotent SHA-256 duplicate notice & unmatched row quarantine report
 *   - Imported results profile card renderer (shared with Linimasa Sampel)
 */
(function (root) {
  'use strict';

  const ROLE_MAP = {
    'Administrator': 'admin',
    'Supervisor Lab': 'lab_supervisor',
    'Petugas Lab': 'lab_technician',
    'Petugas Klinis': 'clinical_officer',
    'Peneliti': 'researcher'
  };

  const STATUS_PILL = {
    PASS: ['#d9efec', '#07504f', '✓ PASS'],
    WARN: ['#ffe8ad', '#4d3800', '▲ WARN'],
    FAIL: ['#fde2e2', '#8f1d23', '✕ FAIL'],
    committed: ['#d9efec', '#07504f', '✓ Tersimpan'],
    duplicate_skipped: ['#dfe8f8', '#163c7c', '≡ Duplikat (Idempoten)'],
    quarantined: ['#ffe8ad', '#4d3800', '⚠ Karantina']
  };

  const TYPE_LABELS = {
    xpert_csv: 'Xpert MTB/RIF Ultra (CSV)',
    seq_qc_csv: 'Ringkasan QC Sequencing (CSV)',
    pipeline_manifest_json: 'Manifest Hasil Pipeline TB (JSON v1)'
  };

  const E = (s) => String(s === null || s === undefined ? '' : s).replace(/[&<>"]/g, (c) => '&#' + c.charCodeAt(0) + ';');

  function apiRole(uiRole) {
    return ROLE_MAP[uiRole] || 'lab_technician';
  }

  function pill(key) {
    const cfg = STATUS_PILL[key];
    if (!cfg) return E(key || '—');
    return `<span class="pill" style="background:${cfg[0]};color:${cfg[1]}">${cfg[2]}</span>`;
  }

  function fmtDate(iso) {
    if (!iso) return '—';
    try {
      return new Date(iso).toLocaleString('id-ID', { dateStyle: 'short', timeStyle: 'short' });
    } catch {
      return String(iso);
    }
  }

  async function apiFetch(path, uiRole, options = {}) {
    const roleCode = apiRole(uiRole);
    const headers = Object.assign(
      {
        'Content-Type': 'application/json',
        'x-lims-role': roleCode,
        'x-lims-user': uiRole || roleCode
      },
      options.headers || {}
    );
    const resp = await fetch('/api/v1' + path, Object.assign({}, options, { headers }));
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const err = new Error(data.error || `HTTP ${resp.status}`);
      err.details = data.details || null;
      throw err;
    }
    return data;
  }

  const state = {
    importType: 'xpert_csv',
    filename: '',
    rawText: '',
    preview: null,
    jobs: [],
    quarantine: [],
    error: '',
    errorDetails: [],
    notice: ''
  };

  function clearFeedback() {
    state.error = '';
    state.errorDetails = [];
    state.notice = '';
  }

  function renderBanner() {
    let out = '';
    if (state.error) {
      const list = state.errorDetails && state.errorDetails.length
        ? `<ul class="err-list">${state.errorDetails.map((d) => `<li>${E(d)}</li>`).join('')}</ul>`
        : '';
      out += `<section class="alert-err" role="alert"><strong>Validasi Impor Gagal:</strong> ${E(state.error)}${list}</section>`;
    }
    if (state.notice) {
      out += `<section class="alert-ok" role="status">${E(state.notice)}</section>`;
    }
    return out;
  }

  async function loadJobs(uiRole) {
    state.error = '';
    state.errorDetails = [];
    try {
      const res = await apiFetch('/imports/jobs', uiRole);
      state.jobs = res.jobs || [];
      state.quarantine = res.quarantine || [];
    } catch (err) {
      state.error = err.message;
    }
  }

  function renderSampleResultsCards(resultsData) {
    if (!resultsData || !resultsData.latest || Object.keys(resultsData.latest).length === 0) {
      return `<section><h2>Hasil Impor (Xpert, Sequencing QC, & Genomik Pipeline)</h2><p class="m">Belum ada hasil terimpor untuk sampel ini. Gunakan menu <strong>Impor Hasil</strong> untuk mengunggah berkas Xpert, Sequencing QC, atau Manifest Pipeline TB.</p></section>`;
    }

    const latest = resultsData.latest;
    let html = '<section><h2>Hasil Terimpor pada Profil Sampel</h2>';

    if (latest.xpert) {
      const x = latest.xpert;
      const s = x.summary || {};
      html += `<h3>1. Xpert MTB/RIF Ultra (v${x.version_no} · ${pill(x.qc_status)})</h3>
        <table><tbody>
          <tr><th>Hasil MTB</th><td><strong>${E(s.mtb_result || '—')}</strong></td><th>Resistensi RIF</th><td><strong>${E(s.rif_resistance || '—')}</strong></td></tr>
          <tr><th>SPC Ct</th><td>${s.spc_ct ?? '—'}</td><th>Tanggal / Instrumen</th><td>${E(s.test_date || '—')} · ${E(s.instrument_sn || '—')}</td></tr>
        </tbody></table>`;
    }

    if (latest.seq_qc) {
      const q = latest.seq_qc;
      const s = q.summary || {};
      html += `<h3>2. Sequencing Run QC (v${q.version_no} · ${pill(q.qc_status)})</h3>
        <table><tbody>
          <tr><th>Batch / Run</th><td class="mono">${E(s.batch_id || '—')} / ${E(s.run_code || '—')}</td><th>Platform</th><td>${E(s.platform || '—')}</td></tr>
          <tr><th>Metrik QC</th><td colspan="3">Q30: <strong>${s.q30_pct ?? '—'}%</strong> · Depth: <strong>${s.mean_depth ?? '—'}×</strong> · Mapped: <strong>${s.pct_mapped ?? '—'}%</strong> · Breadth ≥10×: <strong>${s.breadth_10x_pct ?? '—'}%</strong> · Kontaminasi: <strong>${s.contamination_pct ?? '—'}%</strong></td></tr>
          <tr><th>Laporan QC</th><td colspan="3" class="mono">${E(q.report_path || '—')}</td></tr>
        </tbody></table>`;
    }

    if (latest.genomics_manifest) {
      const g = latest.genomics_manifest;
      const s = g.summary || {};
      const lin = s.lineage ? `${s.lineage.sub_lineage || s.lineage.main_lineage || '—'}${s.lineage.mixed_infection ? ' (Campuran)' : ''}` : '—';
      const cl = s.cluster
        ? `${s.cluster.cluster_id || 'Singleton'} (${s.cluster.nearest_neighbour_snp_distance ?? '—'} SNP${s.cluster.nearest_neighbour_id ? ', tetangga: ' + s.cluster.nearest_neighbour_id : ''})`
        : '—';
      const resDrugs = (s.resistance || []).length
        ? (s.resistance || []).map((r) => `${r.drug_code}: ${r.call}${r.supporting_variants && r.supporting_variants.length ? ' (' + r.supporting_variants.map((v) => `${v.gene} ${v.hgvs}`).join(', ') + ')' : ''}`).join('<br>')
        : (s.qc_status === 'FAIL' ? 'Not Evaluated (QC FAIL)' : 'Susceptible (tidak ada mutasi resistensi)');

      html += `<h3>3. Hasil Pipeline Genomik TB (v${g.version_no} · ${pill(g.qc_status)})</h3>
        <table><tbody>
          <tr><th>DR Type</th><td><strong>${E(s.dr_type || '—')}</strong></td><th>Lineage</th><td><strong>${E(lin)}</strong></td></tr>
          <tr><th>Klaster Transmisi</th><td class="mono">${E(cl)}</td><th>Tautan Laporan</th><td class="mono">${E(g.report_path || '—')}</td></tr>
          <tr><th>Ringkasan Resistensi per Obat</th><td colspan="3" class="mono">${resDrugs}</td></tr>
        </tbody></table>`;
    }

    html += '</section>';
    return html;
  }

  function renderImportsView(uiRole) {
    const rCode = apiRole(uiRole);
    const canWrite = ['admin', 'lab_supervisor', 'lab_technician'].includes(rCode);

    let uploadCard = '';
    if (!canWrite) {
      uploadCard = `<section><p class="m">Peran <strong>${E(uiRole)}</strong> hanya memiliki akses baca. Pengunggahan hasil Xpert, Sequencing QC, dan Manifest Pipeline hanya diizinkan bagi Petugas Lab, Supervisor, atau Administrator.</p></section>`;
    } else {
      let previewBox = '';
      if (state.preview) {
        const p = state.preview;
        if (!p.ok) {
          previewBox = `<div class="alert-err" style="padding:12px;border-radius:8px;border:1px solid #c81e1e;margin-top:12px">
            <strong>Pratinjau Ditolak (${p.errors.length} kesalahan validasi):</strong>
            <ul class="err-list">${p.errors.map((err) => `<li>${E(err)}</li>`).join('')}</ul>
          </div>`;
        } else {
          const dupNote = p.is_duplicate
            ? `<p style="color:#163c7c"><strong>ℹ Berkas Identik (SHA-256 cocok dengan Import #${p.existing_import_id}):</strong> Konfirmasi impor akan bersifat idempoten tanpa menduplikasi data.</p>`
            : '';
          const matchRows = p.matched.map((m) => `<tr>
            <td>${m.row_index + 1}</td>
            <td class="mono"><strong>${E(m.sample_id)}</strong></td>
            <td class="mono">${E(m.stage_key)}</td>
            <td>${pill(m.qc_status)}</td>
            <td><span class="mono" style="font-size:12px">${E(JSON.stringify(m.summary).slice(0, 120))}</span></td>
          </tr>`).join('') || '<tr><td colspan="5" class="m">Tidak ada baris yang cocok.</td></tr>';

          const quarRows = p.quarantined.map((q) => `<tr>
            <td>${q.row_index + 1}</td>
            <td class="mono"><strong>${E(q.raw_sample_id)}</strong></td>
            <td>${E(q.reason)}</td>
          </tr>`).join('');

          previewBox = `<div style="margin-top:14px;padding:14px;border-radius:10px;border:1px solid #0b6464;background:#f4fbfa">
            <h3 style="margin-top:0">Pratinjau Sebelum Simpan (Belum Ada Perubahan ke Database)</h3>
            ${dupNote}
            <p>Total baris: <strong>${p.total_rows}</strong> · Cocok (exact pseudonymous ID): <strong>${p.matched.length}</strong> · Dikarantina (tidak cocok): <strong style="color:#8f1d23">${p.quarantined.length}</strong></p>
            <table><thead><tr><th>Baris</th><th>Sample ID</th><th>Tahap</th><th>QC</th><th>Ringkasan</th></tr></thead><tbody>${matchRows}</tbody></table>
            ${quarRows ? `<h3 style="color:#8f1d23">Baris Tidak Cocok → Akan Dikarantina (${p.quarantined.length})</h3><table><thead><tr><th>Baris</th><th>Raw ID</th><th>Alasan</th></tr></thead><tbody>${quarRows}</tbody></table>` : ''}
            <div class="bar" style="margin-top:12px">
              <button type="button" class="p" data-imp="commit">Konfirmasi & Simpan Impor</button>
              <button type="button" data-imp="clear_preview">Batal</button>
            </div>
          </div>`;
        }
      }

      uploadCard = `<section>
        <h2>1. Unggah & Pratinjau Hasil (Preview Before Commit)</h2>
        <div class="f" style="--n:2">
          <label>Jenis Berkas Hasil
            <select id="imp_type" data-imp-change="type">
              ${Object.entries(TYPE_LABELS).map(([k, lbl]) => `<option value="${k}"${k === state.importType ? ' selected' : ''}>${E(lbl)}</option>`).join('')}
            </select>
          </label>
          <label>Unggah Berkas (.csv / .json)
            <input id="imp_file" type="file" accept=".csv,.tsv,.json,text/csv,application/json">
          </label>
        </div>
        <label>Atau tempel isi CSV / JSON di sini (atau muat contoh sintetis di bawah)
          <textarea id="imp_raw_text" placeholder="Tempel isi Xpert CSV, Sequencing QC CSV, atau Pipeline Manifest JSON v1...">${E(state.rawText)}</textarea>
        </label>
        <div class="bar" style="margin-top:10px">
          <button type="button" class="p" data-imp="preview">Validasi & Pratinjau</button>
          <button type="button" data-imp="load_demo:xpert_csv:examples/xpert_synthetic_batch.csv">Muat Demo Xpert CSV</button>
          <button type="button" data-imp="load_demo:seq_qc_csv:examples/seq_qc_synthetic_batch.csv">Muat Demo Seq QC CSV</button>
          <button type="button" data-imp="load_demo:pipeline_manifest_json:examples/pipeline_manifest_syn_tb.v1.json">Muat Demo Pipeline Manifest JSON</button>
        </div>
        ${previewBox}
      </section>`;
    }

    const jobRows = state.jobs.map((j) => `<tr>
      <td class="mono">#${j.import_id}</td>
      <td>${E(TYPE_LABELS[j.import_type] || j.import_type)}</td>
      <td class="mono">${E(j.filename || '—')}</td>
      <td>${pill(j.status)}</td>
      <td>${j.matched_count} cocok / ${j.quarantined_count} karantina</td>
      <td class="mono" style="font-size:12px">${E(j.payload_sha256.slice(0, 12))}…</td>
      <td>${E(j.imported_by)} · ${fmtDate(j.imported_at)}</td>
    </tr>`).join('') || '<tr><td colspan="7" class="m">Belum ada riwayat impor hasil.</td></tr>';

    const quarRows = state.quarantine.map((q) => `<tr>
      <td class="mono">#${q.import_id}</td>
      <td>${E(q.filename || q.import_type)}</td>
      <td>${q.row_index + 1}</td>
      <td class="mono"><strong>${E(q.raw_sample_id)}</strong></td>
      <td>${E(q.reason)}</td>
      <td>${pill(q.status)}</td>
    </tr>`).join('') || '<tr><td colspan="6" class="m">Tidak ada baris yang dikarantina.</td></tr>';

    return `<div><h1>Impor Hasil Laboratorium & Pipeline</h1><span class="m">Validasi ketat dengan pratinjau sebelum simpan, pencocokan eksak ID pseudonim (karantina bila tidak cocok), idempoten (SHA-256), dan berversi.</span></div>` +
      renderBanner() +
      uploadCard +
      `<section><h2>2. Riwayat Impor Hasil (${state.jobs.length})</h2>
        <table><thead><tr><th>ID</th><th>Jenis</th><th>Berkas</th><th>Status</th><th>Hasil</th><th>SHA-256</th><th>Oleh</th></tr></thead><tbody>${jobRows}</tbody></table>
      </section>` +
      `<section><h2>3. Baris Dikarantina / Tidak Cocok (${state.quarantine.length})</h2>
        <table><thead><tr><th>Import</th><th>Berkas</th><th>Baris</th><th>Raw ID</th><th>Alasan</th><th>Status</th></tr></thead><tbody>${quarRows}</tbody></table>
      </section>`;
  }

  async function handleAction(actionStr, uiRole, onRedraw) {
    const parts = actionStr.split(':');
    const k = parts[0];
    const v1 = parts[1] || '';
    const v2 = parts.slice(2).join(':');
    const $ = (id) => document.getElementById(id);

    clearFeedback();
    try {
      if (k === 'clear_preview') {
        state.preview = null;
        onRedraw();
        return;
      }
      if (k === 'load_demo') {
        const resp = await fetch(v2);
        if (!resp.ok) throw new Error(`Gagal memuat contoh ${v2} (HTTP ${resp.status})`);
        state.importType = v1;
        state.filename = v2.split('/').pop();
        state.rawText = await resp.text();
        state.preview = await apiFetch('/imports/preview', uiRole, {
          method: 'POST',
          body: JSON.stringify({ import_type: state.importType, filename: state.filename, raw_text: state.rawText })
        });
        onRedraw();
        return;
      }
      if (k === 'preview') {
        state.importType = $('imp_type').value;
        state.rawText = $('imp_raw_text').value;
        state.preview = await apiFetch('/imports/preview', uiRole, {
          method: 'POST',
          body: JSON.stringify({ import_type: state.importType, filename: state.filename || 'manual_input', raw_text: state.rawText })
        });
        onRedraw();
        return;
      }
      if (k === 'commit') {
        const res = await apiFetch('/imports/commit', uiRole, {
          method: 'POST',
          body: JSON.stringify({ import_type: state.importType, filename: state.filename || 'manual_input', raw_text: state.rawText })
        });
        state.preview = null;
        if (res.status === 'duplicate_skipped') {
          state.notice = res.message;
        } else {
          state.notice = `Impor #${res.import_id} berhasil disimpan: ${res.matched_count} sampel diperbarui, ${res.quarantined_count} baris dikarantina.`;
        }
        await loadJobs(uiRole);
        onRedraw();
      }
    } catch (err) {
      state.error = err.message;
      state.errorDetails = Array.isArray(err.details) ? err.details : [];
      onRedraw();
    }
  }

  function handleFileSelected(file, uiRole, onRedraw) {
    const reader = new FileReader();
    reader.onload = async () => {
      state.filename = file.name;
      state.rawText = String(reader.result || '');
      if (file.name.toLowerCase().endsWith('.json')) {
        state.importType = 'pipeline_manifest_json';
      }
      await handleAction('preview', uiRole, onRedraw);
    };
    reader.readAsText(file);
  }

  function handleTypeChange(newType, onRedraw) {
    state.importType = newType;
    state.preview = null;
    onRedraw();
  }

  root.LimsImportsUI = {
    state,
    loadJobs,
    renderImportsView,
    renderSampleResultsCards,
    handleAction,
    handleFileSelected,
    handleTypeChange
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
