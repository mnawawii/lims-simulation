/*
 * LIMS-Target Phase 5 Frontend Module:
 *   - Batch/Plate/Pool Management (wells, indexes/barcodes, kit & reagent lot)
 *   - Multi-platform Samplesheet Export (Illumina, Nanopore, GeneMind, HUGO + Generic Pipeline v1 CSV)
 *   - Sequencing Run Records & Configurable Platform Definitions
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
    draft: ['#e8eced', '#33474e', '● Draf'],
    ready: ['#dfe8f8', '#163c7c', '● Siap'],
    planned: ['#dfe8f8', '#163c7c', '● Direncanakan'],
    running: ['#ffe8ad', '#4d3800', '▶ Berjalan'],
    completed: ['#d9efec', '#07504f', '✓ Selesai'],
    failed: ['#fde2e2', '#8f1d23', '✕ Gagal'],
    aborted: ['#fde2e2', '#8f1d23', '■ Dibatalkan']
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

  function triggerDownload(filename, content) {
    const blob = new Blob([content], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const state = {
    subTab: 'batches', // 'batches' | 'runs' | 'platforms'
    platforms: [],
    batches: [],
    runs: [],
    selectedBatchDetail: null,
    lastExport: null,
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
      out += `<section class="alert-err" role="alert"><strong>Kesalahan Batch / Sequencing:</strong> ${E(state.error)}${list}</section>`;
    }
    if (state.notice) {
      out += `<section class="alert-ok" role="status">${E(state.notice)}</section>`;
    }
    return out;
  }

  async function loadAll(uiRole) {
    state.error = '';
    state.errorDetails = [];
    try {
      const [pRes, bRes, rRes] = await Promise.all([
        apiFetch('/platforms?include_inactive=true', uiRole),
        apiFetch('/batches', uiRole),
        apiFetch('/runs', uiRole)
      ]);
      state.platforms = pRes.platforms || [];
      state.batches = bRes.batches || [];
      state.runs = rRes.runs || [];
      if (state.batches.length > 0) {
        const targetId = (state.selectedBatchDetail && state.selectedBatchDetail.batch.batch_id) || state.batches[0].batch_id;
        state.selectedBatchDetail = await apiFetch('/batches/' + encodeURIComponent(targetId), uiRole);
      }
    } catch (err) {
      state.error = err.message;
      state.errorDetails = Array.isArray(err.details) ? err.details : [];
    }
  }

  function renderBatchesSubView(uiRole) {
    const rCode = apiRole(uiRole);
    const canWrite = ['admin', 'lab_supervisor', 'lab_technician'].includes(rCode);
    const isRes = rCode === 'researcher';

    const bRows = state.batches.map((b) => `<tr>
      <td><button type="button" data-seq="open_batch:${E(b.batch_id)}" class="mono">${E(b.batch_id)}</button></td>
      <td><strong>${E(b.platform_name)}</strong> <span class="m">(${E(b.read_layout)})</span></td>
      <td><span class="mono">${E(b.assay)}</span></td>
      <td>${E(b.kit_name || '—')}<br><span class="m mono">Lot: ${E(b.reagent_lot || '—')}</span></td>
      <td>${b.item_count} sampel · ${b.run_count} run</td>
      <td>${pill(b.status)}</td>
    </tr>`).join('') || '<tr><td colspan="6" class="m">Belum ada batch sequencing.</td></tr>';

    let detailCard = '';
    if (state.selectedBatchDetail) {
      const det = state.selectedBatchDetail;
      const b = det.batch;
      const itemRows = (det.items || []).map((it) => `<tr>
        <td><strong>${E(it.well_position || '—')}</strong></td>
        <td class="mono"><strong>${E(it.sample_id)}</strong></td>
        <td class="mono">${E(it.index_i7 || '—')} / ${E(it.index_i5 || '—')}</td>
        <td class="mono">${E(it.barcode_id || '—')}</td>
        <td class="mono" style="font-size:12px">${E(it.fastq_1 || '—')}${it.fastq_2 ? `<br>${E(it.fastq_2)}` : ''}</td>
        <td>${E(it.collection_date || '—')}</td>
        <td>${canWrite ? `<button type="button" class="d sm" data-seq="del_item:${E(b.batch_id)}:${it.batch_item_id}">Hapus</button>` : '—'}</td>
      </tr>`).join('') || '<tr><td colspan="7" class="m">Belum ada sampel ditetapkan pada batch ini.</td></tr>';

      const exportButtons = isRes
        ? '<p class="m">Peran <strong>Peneliti</strong> tidak diizinkan mengekspor samplesheet (akses baca saja).</p>'
        : `<div class="bar" style="margin:12px 0">
            <button type="button" class="p" data-seq="export:${E(b.batch_id)}:pipeline">Ekspor Pipeline Samplesheet v1 (CSV)</button>
            <button type="button" data-seq="export:${E(b.batch_id)}:platform">Ekspor Samplesheet ${E(b.platform_name)} (CSV)</button>
          </div>`;

      const exportPreview = state.lastExport && state.lastExport.batch_id === b.batch_id
        ? `<div style="margin-top:10px">
            <strong>Pratinjau Ekspor Terakhir (${E(state.lastExport.filename)} · ${state.lastExport.rowCount} baris):</strong>
            <pre class="csv-box">${E(state.lastExport.csv)}</pre>
          </div>`
        : '';

      const addItemForm = canWrite
        ? `<div style="margin-top:14px;padding-top:12px;border-top:1px solid #dbe5e7">
            <h3>+ Tambah Sampel / Library ke Batch <span class="mono">${E(b.batch_id)}</span></h3>
            <div class="f" style="--n:4">
              <label>Sample ID<input id="sq_it_sid" placeholder="SYN-TB-0020"></label>
              <label>Well / Posisi<input id="sq_it_well" placeholder="D1"></label>
              <label>Index i7${b.requires_i7_index ? ' (wajib)' : ''}<input id="sq_it_i7" placeholder="IDX-01"></label>
              <label>Index i5${b.requires_i5_index ? ' (wajib)' : ''}<input id="sq_it_i5" placeholder="I5-01"></label>
              <label>Barcode${b.requires_barcode ? ' (wajib)' : ''}<input id="sq_it_bc" placeholder="barcode04"></label>
              <label>FASTQ R1<input id="sq_it_fq1" placeholder="data/fastq/SYN-TB-0020_R1.fastq.gz"></label>
              <label>FASTQ R2 (${b.read_layout === 'paired_end' ? 'wajib' : 'kosongkan'})<input id="sq_it_fq2" placeholder="${b.read_layout === 'paired_end' ? 'data/fastq/SYN-TB-0020_R2.fastq.gz' : ''}"></label>
              <label>Tanggal Koleksi<input id="sq_it_cdate" value="2026-04"></label>
            </div>
            <button type="button" class="p sm" data-seq="add_item:${E(b.batch_id)}">Tambah ke Batch</button>
          </div>`
        : '';

      detailCard = `<section>
        <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;align-items:center">
          <div>
            <h2 style="margin:0">Detail Batch: <span class="mono">${E(b.batch_id)}</span> — ${E(b.platform_name)}</h2>
            <span class="m">Assay: ${E(b.assay)} · Plate: ${E(b.plate_type)} · Kit: ${E(b.kit_name || '—')} · Lot: ${E(b.reagent_lot || '—')} · Tanggal: ${E(String(b.prep_date || '').slice(0, 10))}</span>
          </div>
          ${pill(b.status)}
        </div>
        ${exportButtons}
        ${exportPreview}
        <h3>Sampel & Indeks (${det.items.length})</h3>
        <table><thead><tr><th>Well</th><th>Sample ID</th><th>Index i7 / i5</th><th>Barcode</th><th>FASTQ</th><th>Koleksi</th><th>Aksi</th></tr></thead><tbody>${itemRows}</tbody></table>
        ${addItemForm}
      </section>`;
    }

    const createBatchCard = canWrite
      ? `<section>
          <h2>+ Buat Batch / Plate / Pool Baru</h2>
          <div class="f" style="--n:3">
            <label>Batch ID<input id="sq_nb_id" placeholder="BATCH-ILL-SYN-02"></label>
            <label>Platform Sequencing
              <select id="sq_nb_plat">
                ${state.platforms.filter((p) => p.is_active).map((p) => `<option value="${E(p.platform_key)}">${E(p.display_name)} (${E(p.read_layout)})</option>`).join('')}
              </select>
            </label>
            <label>Assay
              <select id="sq_nb_assay">
                <option value="wgs">wgs</option>
                <option value="tngs_amplicon">tngs_amplicon</option>
                <option value="targeted_panel">targeted_panel</option>
              </select>
            </label>
            <label>Tipe Plate/Pool
              <select id="sq_nb_plate">
                <option value="96_well_plate">96_well_plate</option>
                <option value="pool">pool</option>
                <option value="flowcell">flowcell</option>
              </select>
            </label>
            <label>Nama Kit<input id="sq_nb_kit" placeholder="Illumina DNA Prep"></label>
            <label>Lot Reagen<input id="sq_nb_lot" placeholder="LOT-2604-X"></label>
          </div>
          <button type="button" class="p sm" data-seq="create_batch">Buat Batch</button>
        </section>`
      : '';

    return `<section><h2>Daftar Batch Sequencing (${state.batches.length})</h2>
        <table><thead><tr><th>Batch ID</th><th>Platform</th><th>Assay</th><th>Kit & Lot</th><th>Isi</th><th>Status</th></tr></thead><tbody>${bRows}</tbody></table>
      </section>` +
      detailCard +
      createBatchCard;
  }

  function renderRunsSubView(uiRole) {
    const rCode = apiRole(uiRole);
    const canWrite = ['admin', 'lab_supervisor', 'lab_technician'].includes(rCode);
    const rows = state.runs.map((r) => `<tr>
      <td class="mono"><strong>${E(r.run_code)}</strong></td>
      <td class="mono">${E(r.batch_id)}</td>
      <td>${E(r.platform_name)} (${E(r.assay)})</td>
      <td>${E(r.instrument_name || '—')}<br><span class="m mono">FC: ${E(r.flowcell_id || '—')}</span></td>
      <td>${r.sample_count} sampel</td>
      <td>${pill(r.run_status)}</td>
      <td>${fmtDate(r.started_at)}</td>
    </tr>`).join('') || '<tr><td colspan="7" class="m">Belum ada catatan sequencing run.</td></tr>';

    const createRunCard = canWrite
      ? `<section>
          <h2>+ Catat Sequencing Run Baru</h2>
          <div class="f" style="--n:3">
            <label>Kode Run<input id="sq_nr_code" placeholder="RUN-ILL-2604-02"></label>
            <label>Batch Terkait
              <select id="sq_nr_batch">
                ${state.batches.map((b) => `<option value="${E(b.batch_id)}">${E(b.batch_id)} (${E(b.platform_name)})</option>`).join('')}
              </select>
            </label>
            <label>Status Run
              <select id="sq_nr_status">
                <option value="planned">planned</option>
                <option value="running">running</option>
                <option value="completed">completed</option>
              </select>
            </label>
            <label>Instrumen<input id="sq_nr_inst" placeholder="NextSeq 1000"></label>
            <label>Flowcell ID<input id="sq_nr_fc" placeholder="FC-002"></label>
            <label>Catatan<input id="sq_nr_notes" placeholder="Catatan run"></label>
          </div>
          <button type="button" class="p sm" data-seq="create_run">Simpan Run</button>
        </section>`
      : '';

    return `<section><h2>Catatan Sequencing Run (${state.runs.length})</h2>
        <table><thead><tr><th>Run Code</th><th>Batch</th><th>Platform / Assay</th><th>Instrumen & Flowcell</th><th>Sampel</th><th>Status</th><th>Mulai</th></tr></thead><tbody>${rows}</tbody></table>
      </section>` + createRunCard;
  }

  function renderPlatformsSubView(uiRole) {
    const rows = state.platforms.map((p) => {
      const cols = (p.samplesheet_format_jsonb && p.samplesheet_format_jsonb.columns) || [];
      return `<tr>
        <td class="mono"><strong>${E(p.platform_key)}</strong></td>
        <td><strong>${E(p.display_name)}</strong><br><span class="m">${E(p.vendor)}</span></td>
        <td class="mono">${E(p.read_layout)}</td>
        <td>${p.requires_i7_index ? 'i7 ' : ''}${p.requires_i5_index ? 'i5 ' : ''}${p.requires_barcode ? 'barcode' : ''}</td>
        <td class="mono">${E(p.pipeline_platform_value)}</td>
        <td class="mono" style="font-size:12px">${E(cols.map((c) => c.header).join(', '))}</td>
      </tr>`;
    }).join('');

    return `<section>
      <h2>Definisi Platform Sequencing Terkonfigurasi (${state.platforms.length})</h2>
      <p class="m">Format samplesheet dan aturan validasi (paired-end vs single-end, i7/i5 vs barcode) dibaca langsung dari tabel <code>sequencing_platforms</code> tanpa percabangan kode khusus platform.</p>
      <table><thead><tr><th>Key</th><th>Platform & Vendor</th><th>Read Layout</th><th>Wajib Indeks</th><th>Pipeline Value</th><th>Kolom Samplesheet Platform</th></tr></thead><tbody>${rows}</tbody></table>
    </section>`;
  }

  function renderSequencingView(uiRole) {
    const navBar = `<div class="bar">
      <button type="button" class="${state.subTab === 'batches' ? 'p' : ''}" data-seq="tab:batches">1. Batch & Samplesheet (${state.batches.length})</button>
      <button type="button" class="${state.subTab === 'runs' ? 'p' : ''}" data-seq="tab:runs">2. Sequencing Runs (${state.runs.length})</button>
      <button type="button" class="${state.subTab === 'platforms' ? 'p' : ''}" data-seq="tab:platforms">3. Definisi Platform (${state.platforms.length})</button>
    </div>`;

    let body = '';
    if (state.subTab === 'runs') body = renderRunsSubView(uiRole);
    else if (state.subTab === 'platforms') body = renderPlatformsSubView(uiRole);
    else body = renderBatchesSubView(uiRole);

    return `<div><h1>Batch & Sequencing Runs</h1><span class="m">Manajemen plate/pool, indeks/barcode, lot reagen, dan ekspor samplesheet tervalidasi untuk Illumina, Nanopore, GeneMind, dan HUGO.</span></div>` +
      renderBanner() +
      navBar +
      body;
  }

  async function handleAction(actionStr, uiRole, onRedraw) {
    const parts = actionStr.split(':');
    const k = parts[0];
    const v1 = parts[1] || '';
    const v2 = parts[2] || '';
    const $ = (id) => document.getElementById(id);

    clearFeedback();
    try {
      if (k === 'tab') {
        state.subTab = v1;
        onRedraw();
        return;
      }
      if (k === 'open_batch') {
        state.selectedBatchDetail = await apiFetch('/batches/' + encodeURIComponent(v1), uiRole);
        onRedraw();
        return;
      }
      if (k === 'create_batch') {
        const res = await apiFetch('/batches', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            batch_id: $('sq_nb_id').value.trim(),
            platform_key: $('sq_nb_plat').value,
            assay: $('sq_nb_assay').value,
            plate_type: $('sq_nb_plate').value,
            kit_name: $('sq_nb_kit').value.trim(),
            reagent_lot: $('sq_nb_lot').value.trim()
          })
        });
        state.notice = `Batch ${res.batch.batch_id} berhasil dibuat.`;
        await loadAll(uiRole);
        state.selectedBatchDetail = await apiFetch('/batches/' + encodeURIComponent(res.batch.batch_id), uiRole);
        onRedraw();
        return;
      }
      if (k === 'add_item') {
        await apiFetch('/batches/' + encodeURIComponent(v1) + '/items', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            sample_id: $('sq_it_sid').value.trim(),
            well_position: $('sq_it_well').value.trim(),
            index_i7: $('sq_it_i7').value.trim(),
            index_i5: $('sq_it_i5').value.trim(),
            barcode_id: $('sq_it_bc').value.trim(),
            fastq_1: $('sq_it_fq1').value.trim(),
            fastq_2: $('sq_it_fq2').value.trim(),
            collection_date: $('sq_it_cdate').value.trim()
          })
        });
        state.notice = `Sampel berhasil ditambahkan ke batch ${v1}.`;
        await loadAll(uiRole);
        onRedraw();
        return;
      }
      if (k === 'del_item') {
        await apiFetch(`/batches/${encodeURIComponent(v1)}/items/${encodeURIComponent(v2)}`, uiRole, {
          method: 'DELETE'
        });
        state.notice = `Sampel dihapus dari batch ${v1}.`;
        await loadAll(uiRole);
        onRedraw();
        return;
      }
      if (k === 'export') {
        const res = await apiFetch(`/batches/${encodeURIComponent(v1)}/samplesheet?mode=${encodeURIComponent(v2)}&format=json`, uiRole);
        state.lastExport = { batch_id: v1, ...res };
        triggerDownload(res.filename, res.csv);
        state.notice = `Samplesheet (${res.filename}, ${res.rowCount} baris) lolos validasi, diunduh, dan dicatat di audit log.`;
        onRedraw();
        return;
      }
      if (k === 'create_run') {
        const res = await apiFetch('/runs', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            run_code: $('sq_nr_code').value.trim(),
            batch_id: $('sq_nr_batch').value,
            run_status: $('sq_nr_status').value,
            instrument_name: $('sq_nr_inst').value.trim(),
            flowcell_id: $('sq_nr_fc').value.trim(),
            notes: $('sq_nr_notes').value.trim()
          })
        });
        state.notice = `Run ${res.run.run_code} berhasil dicatat dan ditautkan ke batch ${res.run.batch_id}.`;
        await loadAll(uiRole);
        onRedraw();
      }
    } catch (err) {
      state.error = err.message;
      state.errorDetails = Array.isArray(err.details) ? err.details : [];
      onRedraw();
    }
  }

  root.LimsSequencingUI = {
    state,
    loadAll,
    renderSequencingView,
    handleAction
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
