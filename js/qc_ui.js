/*
 * LIMS-Target Phase 4 Frontend Module:
 *   - Entri & Evaluasi QC (dynamic DB-rule form, live PASS/WARN/FAIL preview, decision-gate feed)
 *   - Kontrol Batch (Internal/Positive/Negative/NTC controls & whole-batch failure flagging)
 *   - Aturan Ambang QC (Admin editable rules with clear [PLACEHOLDER] tags)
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
    open: ['#dfe8f8', '#163c7c', '● Terbuka'],
    passed: ['#d9efec', '#07504f', '✓ Kontrol Lulus'],
    flagged_control_fail: ['#fde2e2', '#8f1d23', '✕ BATCH DITANDAI: KONTROL GAGAL'],
    closed: ['#e8eced', '#33474e', '■ Ditutup']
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
      throw new Error(data.error || `HTTP ${resp.status}`);
    }
    return data;
  }

  const state = {
    subTab: 'evals', // 'evals' | 'batches' | 'rules'
    rules: [],
    evaluations: [],
    batches: [],
    selectedBatchDetail: null,
    selectedProcedure: 'extraction',
    previewResult: null,
    editingRuleId: null,
    error: '',
    notice: ''
  };

  function clearFeedback() {
    state.error = '';
    state.notice = '';
  }

  function renderBanner() {
    let out = '';
    if (state.error) {
      out += `<section class="alert-err" role="alert"><strong>Kesalahan QC:</strong> ${E(state.error)}</section>`;
    }
    if (state.notice) {
      out += `<section class="alert-ok" role="status">${E(state.notice)}</section>`;
    }
    return out;
  }

  async function loadAll(uiRole) {
    state.error = '';
    try {
      const [rRes, eRes, bRes] = await Promise.all([
        apiFetch('/qc/rules?include_inactive=true', uiRole),
        apiFetch('/qc/evaluations', uiRole),
        apiFetch('/qc/batches', uiRole)
      ]);
      state.rules = rRes.rules || [];
      state.evaluations = eRes.evaluations || [];
      state.batches = bRes.batches || [];
      if (!state.selectedBatchDetail && state.batches.length > 0) {
        state.selectedBatchDetail = await apiFetch('/qc/batches/' + encodeURIComponent(state.batches[0].batch_code), uiRole);
      }
    } catch (err) {
      state.error = err.message;
    }
  }

  function renderEvalsSubView(uiRole) {
    const rCode = apiRole(uiRole);
    const canWrite = ['admin', 'lab_supervisor', 'lab_technician'].includes(rCode);
    const procKeys = Array.from(new Set(state.rules.filter((r) => r.is_active).map((r) => r.procedure_key)));
    const activeProcRules = state.rules.filter((r) => r.is_active && r.procedure_key === state.selectedProcedure);

    let formCard = '';
    if (canWrite) {
      const metricInputs = activeProcRules.map((rule) => {
        const rangeHint = rule.rule_type === 'min'
          ? `PASS ≥ ${rule.pass_min}${rule.warn_min !== null ? ` · WARN ≥ ${rule.warn_min}` : ''}`
          : rule.rule_type === 'max'
            ? `PASS ≤ ${rule.pass_max}${rule.warn_max !== null ? ` · WARN ≤ ${rule.warn_max}` : ''}`
            : `PASS [${rule.pass_min}–${rule.pass_max}]`;
        return `<label>${E(rule.label)} (${E(rule.unit)}) <span class="m">${E(rangeHint)}</span>
          <input data-qc-metric="${E(rule.metric_key)}" type="number" step="any" placeholder="Masukkan nilai ${E(rule.metric_key)}">
        </label>`;
      }).join('') || '<p class="m">Belum ada aturan QC aktif untuk prosedur ini.</p>';

      const previewBox = state.previewResult
        ? `<div style="margin-top:12px;padding:12px;border-radius:8px;border:1px solid #dbe5e7;background:#f9fbfb">
            <strong>Pratinjau Evaluasi:</strong> ${pill(state.previewResult.status)}
            ${state.previewResult.reasons.length ? `<ul class="err-list">${state.previewResult.reasons.map((rs) => `<li>${E(rs)}</li>`).join('')}</ul>` : '<p class="m" style="margin:6px 0 0">Semua metrik memenuhi ambang PASS.</p>'}
          </div>`
        : '';

      formCard = `<section>
        <h2>Entri Hasil QC Sampel (Validasi Terhadap Aturan Terkonfigurasi)</h2>
        <div class="f" style="--n:3">
          <label>Sample ID<input id="qc_eval_sid" placeholder="SYN-TB-0010"></label>
          <label>Prosedur
            <select id="qc_eval_proc" data-qc-change="proc">
              ${procKeys.map((pk) => `<option value="${E(pk)}"${pk === state.selectedProcedure ? ' selected' : ''}>${E(pk)}</option>`).join('')}
            </select>
          </label>
          <label>Batch QC (opsional)
            <select id="qc_eval_batch">
              <option value="">Tanpa Batch</option>
              ${state.batches.map((b) => `<option value="${E(b.batch_code)}">${E(b.batch_code)} (${E(b.procedure_key)})</option>`).join('')}
            </select>
          </label>
        </div>
        <div class="f" style="--n:3">${metricInputs}</div>
        <div class="f" style="--n:1"><label>Catatan<input id="qc_eval_notes" placeholder="Catatan hasil pengukuran QC"></label></div>
        <div style="margin-bottom:12px"><label class="inline"><input id="qc_feed_gate" type="checkbox" checked> Kirim otomatis ke <strong>Antrean Keputusan (Phase 2)</strong> jika hasil <code>FAIL</code></label></div>
        <div class="bar">
          <button type="button" data-qc="preview_eval">Pratinjau PASS/WARN/FAIL</button>
          <button type="button" class="p" data-qc="submit_eval">Simpan Evaluasi QC</button>
        </div>
        ${previewBox}
      </section>`;
    }

    const rows = state.evaluations.map((ev) => `<tr>
      <td><strong class="mono">${E(ev.sample_id)}</strong></td>
      <td><span class="mono">${E(ev.procedure_key)}</span></td>
      <td>${ev.batch_code ? `<span class="mono">${E(ev.batch_code)}</span>` : '<span class="m">—</span>'}</td>
      <td>${pill(ev.status)}</td>
      <td><span class="mono" style="font-size:12px">${E(JSON.stringify(ev.metrics || {}))}</span></td>
      <td>${ev.reasons && ev.reasons.length ? E(ev.reasons.join('; ')) : '<span class="m">Lulus semua ambang</span>'}</td>
      <td>${ev.triggered_decision_gate ? '<span class="pill" style="background:#ffe8ad;color:#4d3800">→ Decision Gate</span>' : '—'}</td>
      <td>${fmtDate(ev.evaluated_at)}</td>
    </tr>`).join('') || '<tr><td colspan="8" class="m">Belum ada evaluasi QC tercatat.</td></tr>';

    return formCard +
      `<section><h2>Riwayat Evaluasi QC (${state.evaluations.length})</h2>
        <table><thead><tr><th>Sampel</th><th>Prosedur</th><th>Batch</th><th>Status</th><th>Metrik</th><th>Alasan</th><th>Gate</th><th>Waktu</th></tr></thead><tbody>${rows}</tbody></table>
      </section>`;
  }

  function renderBatchesSubView(uiRole) {
    const rCode = apiRole(uiRole);
    const canWrite = ['admin', 'lab_supervisor', 'lab_technician'].includes(rCode);

    const batchRows = state.batches.map((b) => `<tr>
      <td><button type="button" data-qc="open_batch:${E(b.batch_code)}" class="mono">${E(b.batch_code)}</button></td>
      <td>${E(b.procedure_label)}</td>
      <td>${pill(b.batch_status)}</td>
      <td>${b.passed_controls}/${b.total_controls} PASS${b.failed_controls ? ` (<strong style="color:#8f1d23">${b.failed_controls} FAIL</strong>)` : ''}</td>
      <td>${b.sample_eval_count}</td>
      <td>${E(b.control_flag_reason || '—')}</td>
    </tr>`).join('') || '<tr><td colspan="6" class="m">Belum ada batch QC.</td></tr>';

    const createBatchCard = canWrite
      ? `<section>
          <h2>+ Buat Batch QC Baru</h2>
          <div class="f" style="--n:3">
            <label>Kode Batch<input id="qc_new_bcode" placeholder="QC-EXT-SYN-02"></label>
            <label>Prosedur
              <select id="qc_new_bproc">
                <option value="extraction">extraction</option>
                <option value="xpert">xpert</option>
                <option value="pcr">pcr</option>
                <option value="library_prep">library_prep</option>
              </select>
            </label>
            <label>Catatan<input id="qc_new_bnotes" placeholder="Keterangan batch"></label>
          </div>
          <button type="button" class="p sm" data-qc="create_batch">Simpan Batch</button>
        </section>`
      : '';

    let detailCard = '';
    if (state.selectedBatchDetail) {
      const det = state.selectedBatchDetail;
      const b = det.batch;
      const flagAlert = b.batch_status === 'flagged_control_fail'
        ? `<div class="alert-err" style="padding:12px;border-radius:8px;border:1px solid #c81e1e;margin-bottom:12px">
            <strong>⚠ BATCH DITANDAI SEBAGAI GAGAL KONTROL:</strong> ${E(b.control_flag_reason)}
          </div>`
        : '';

      const ctrlRows = (det.controls || []).map((c) => `<tr>
        <td><strong class="mono">${E(c.control_code)}</strong></td>
        <td><span class="mono">${E(c.control_type.toUpperCase())}</span></td>
        <td>${E(c.expected_outcome || '—')}</td>
        <td>${pill(c.status)}</td>
        <td>${c.reasons && c.reasons.length ? E(c.reasons.join('; ')) : '<span class="m">Lulus</span>'}</td>
        <td>${E(c.operator)} · ${fmtDate(c.recorded_at)}</td>
      </tr>`).join('') || '<tr><td colspan="6" class="m">Belum ada sampel kontrol dicatat.</td></tr>';

      const addCtrlForm = canWrite
        ? `<div style="margin-top:14px;padding-top:12px;border-top:1px solid #dbe5e7">
            <h3>Catat Sampel Kontrol pada Batch <span class="mono">${E(b.batch_code)}</span></h3>
            <div class="f" style="--n:3">
              <label>Kode Kontrol<input id="qc_ctrl_code" placeholder="PCR-NTC-02"></label>
              <label>Jenis Kontrol
                <select id="qc_ctrl_type">
                  <option value="positive">Positive Control</option>
                  <option value="negative">Negative Control</option>
                  <option value="ntc">No-Template Control (NTC)</option>
                  <option value="internal">Internal Control</option>
                </select>
              </label>
              <label>Status
                <select id="qc_ctrl_status">
                  <option value="PASS">PASS</option>
                  <option value="WARN">WARN</option>
                  <option value="FAIL">FAIL (Tandai seluruh batch)</option>
                </select>
              </label>
              <label>Hasil Diharapkan<input id="qc_ctrl_exp" placeholder="Tidak ada amplifikasi"></label>
              <label style="grid-column:span 2">Alasan / Catatan<input id="qc_ctrl_notes" placeholder="Catatan hasil kontrol"></label>
            </div>
            <button type="button" class="p sm" data-qc="add_control:${E(b.batch_code)}">Simpan Kontrol</button>
          </div>`
        : '';

      detailCard = `<section>
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:10px">
          <h2 style="margin:0">Detail Batch: <span class="mono">${E(b.batch_code)}</span> (${E(b.procedure_key)})</h2>
          ${pill(b.batch_status)}
        </div>
        ${flagAlert}
        <h3>Sampel Kontrol (${det.controls.length})</h3>
        <table><thead><tr><th>Kode</th><th>Jenis</th><th>Ekspektasi</th><th>Status</th><th>Alasan</th><th>Dicatat</th></tr></thead><tbody>${ctrlRows}</tbody></table>
        ${addCtrlForm}
      </section>`;
    }

    return `<section><h2>Daftar Batch QC & Status Kontrol</h2>
        <table><thead><tr><th>Kode Batch</th><th>Prosedur</th><th>Status Batch</th><th>Kontrol</th><th>Sampel</th><th>Alasan Penandaan</th></tr></thead><tbody>${batchRows}</tbody></table>
      </section>` +
      detailCard +
      createBatchCard;
  }

  function renderRulesSubView(uiRole) {
    const isAdmin = apiRole(uiRole) === 'admin';
    const rows = state.rules.map((r) => `<tr>
      <td><span class="mono">${E(r.procedure_key)}</span></td>
      <td><span class="mono">${E(r.metric_key)}</span></td>
      <td><strong>${E(r.label)}</strong> ${r.is_placeholder ? '<span class="pill" style="background:#ffe8ad;color:#4d3800">PLACEHOLDER</span>' : ''}</td>
      <td>${E(r.rule_type)} (${E(r.unit || '—')})</td>
      <td>${r.pass_min ?? '—'} .. ${r.pass_max ?? '—'}</td>
      <td>${r.warn_min ?? '—'} .. ${r.warn_max ?? '—'}</td>
      <td>${r.is_active ? 'Aktif' : 'Nonaktif'}</td>
      <td>${isAdmin ? `<button type="button" class="sm" data-qc="edit_rule:${r.rule_id}">Ubah</button>` : '<span class="m">Hanya admin</span>'}</td>
    </tr>`).join('');

    let editCard = '';
    if (isAdmin && state.editingRuleId) {
      const target = state.rules.find((r) => r.rule_id === state.editingRuleId);
      if (target) {
        editCard = `<section>
          <h2>Ubah Ambang Aturan QC: <span class="mono">${E(target.procedure_key)}:${E(target.metric_key)}</span></h2>
          <div class="f" style="--n:3">
            <label>Label<input id="ed_qr_label" value="${E(target.label)}"></label>
            <label>Tipe Aturan
              <select id="ed_qr_type">
                ${['min', 'max', 'range', 'boolean_pass'].map((t) => `<option value="${t}"${t === target.rule_type ? ' selected' : ''}>${t}</option>`).join('')}
              </select>
            </label>
            <label>Satuan<input id="ed_qr_unit" value="${E(target.unit)}"></label>
            <label>PASS Min<input id="ed_qr_pmin" type="number" step="any" value="${target.pass_min ?? ''}"></label>
            <label>PASS Max<input id="ed_qr_pmax" type="number" step="any" value="${target.pass_max ?? ''}"></label>
            <label>WARN Min<input id="ed_qr_wmin" type="number" step="any" value="${target.warn_min ?? ''}"></label>
            <label>WARN Max<input id="ed_qr_wmax" type="number" step="any" value="${target.warn_max ?? ''}"></label>
            <label>Status<select id="ed_qr_active"><option value="true"${target.is_active ? ' selected' : ''}>Aktif</option><option value="false"${!target.is_active ? ' selected' : ''}>Nonaktif</option></select></label>
            <label class="inline" style="align-self:end"><input id="ed_qr_ph" type="checkbox"${target.is_placeholder ? ' checked' : ''}> Masih nilai PLACEHOLDER</label>
          </div>
          <div class="bar">
            <button type="button" class="p sm" data-qc="save_rule:${target.rule_id}">Simpan Ambang Baru</button>
            <button type="button" class="sm" data-qc="cancel_edit_rule">Batal</button>
          </div>
        </section>`;
      }
    }

    const addCard = isAdmin
      ? `<section>
          <h2>+ Tambah Aturan QC Baru (Tanpa Ubah Kode)</h2>
          <div class="f" style="--n:4">
            <label>Prosedur
              <select id="new_qr_proc">
                <option value="extraction">extraction</option>
                <option value="xpert">xpert</option>
                <option value="pcr">pcr</option>
                <option value="library_prep">library_prep</option>
                <option value="sequencing">sequencing</option>
              </select>
            </label>
            <label>metric_key<input id="new_qr_key" placeholder="frag_size_bp"></label>
            <label>Label<input id="new_qr_label" placeholder="Ukuran Fragmen Library"></label>
            <label>Satuan<input id="new_qr_unit" placeholder="bp"></label>
            <label>Tipe<select id="new_qr_type"><option value="range">range</option><option value="min">min</option><option value="max">max</option><option value="boolean_pass">boolean_pass</option></select></label>
            <label>PASS Min<input id="new_qr_pmin" type="number" step="any" placeholder="300"></label>
            <label>PASS Max<input id="new_qr_pmax" type="number" step="any" placeholder="600"></label>
            <label>WARN Min<input id="new_qr_wmin" type="number" step="any" placeholder="250"></label>
          </div>
          <button type="button" class="p sm" data-qc="add_rule">Tambah Aturan QC</button>
        </section>`
      : `<section><p class="m">Masuk sebagai <strong>Administrator</strong> untuk mengubah ambang QC atau mengganti nilai <code>PLACEHOLDER</code> dengan nilai tervalidasi lab.</p></section>`;

    return `<section>
        <h2>Aturan Ambang QC Terkonfigurasi (${state.rules.length})</h2>
        <p class="m">Semua nilai awal ditandai <strong>PLACEHOLDER</strong> dan dapat diganti langsung dari halaman ini tanpa perubahan kode.</p>
        <table><thead><tr><th>Prosedur</th><th>Metric Key</th><th>Label</th><th>Tipe</th><th>Rentang PASS</th><th>Rentang WARN</th><th>Status</th><th>Aksi</th></tr></thead><tbody>${rows}</tbody></table>
      </section>` +
      editCard +
      addCard;
  }

  function renderQcView(uiRole) {
    const flaggedCount = state.batches.filter((b) => b.batch_status === 'flagged_control_fail').length;
    const navBar = `<div class="bar">
      <button type="button" class="${state.subTab === 'evals' ? 'p' : ''}" data-qc="tab:evals">1. Entri & Evaluasi QC (${state.evaluations.length})</button>
      <button type="button" class="${state.subTab === 'batches' ? 'p' : ''}" data-qc="tab:batches">2. Kontrol Batch (${state.batches.length}${flaggedCount ? ` · ${flaggedCount} ditandai` : ''})</button>
      <button type="button" class="${state.subTab === 'rules' ? 'p' : ''}" data-qc="tab:rules">3. Aturan Ambang QC (${state.rules.length})</button>
    </div>`;

    let body = '';
    if (state.subTab === 'batches') body = renderBatchesSubView(uiRole);
    else if (state.subTab === 'rules') body = renderRulesSubView(uiRole);
    else body = renderEvalsSubView(uiRole);

    return `<div><h1>QC, Ambang Batas, & Sampel Kontrol</h1><span class="m">Aturan QC terkonfigurasi di database (tanpa hard-code), kegagalan QC masuk ke gerbang keputusan Phase 2, dan kegagalan kontrol menandai seluruh batch.</span></div>` +
      renderBanner() +
      navBar +
      body;
  }

  function collectMetricInputs() {
    const metrics = {};
    document.querySelectorAll('[data-qc-metric]').forEach((el) => {
      if (el.value !== '') metrics[el.dataset.qcMetric] = Number(el.value);
    });
    return metrics;
  }

  async function handleAction(actionStr, uiRole, onRedraw) {
    const colonIdx = actionStr.indexOf(':');
    const k = colonIdx === -1 ? actionStr : actionStr.slice(0, colonIdx);
    const v = colonIdx === -1 ? '' : actionStr.slice(colonIdx + 1);
    const $ = (id) => document.getElementById(id);

    clearFeedback();
    try {
      if (k === 'tab') {
        state.subTab = v;
        state.previewResult = null;
        onRedraw();
        return;
      }
      if (k === 'preview_eval') {
        const proc = $('qc_eval_proc').value;
        const metrics = collectMetricInputs();
        state.previewResult = await apiFetch('/qc/preview', uiRole, {
          method: 'POST',
          body: JSON.stringify({ procedure_key: proc, metrics })
        });
        onRedraw();
        return;
      }
      if (k === 'submit_eval') {
        const res = await apiFetch('/qc/evaluations', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            sample_id: $('qc_eval_sid').value.trim(),
            procedure_key: $('qc_eval_proc').value,
            batch_code: $('qc_eval_batch').value || undefined,
            metrics: collectMetricInputs(),
            notes: $('qc_eval_notes').value.trim(),
            feed_decision_gate: $('qc_feed_gate').checked
          })
        });
        state.previewResult = null;
        state.notice = `Evaluasi QC ${res.evaluation.sample_id} disimpan: ${res.evaluation.status}${res.evaluation.triggered_decision_gate ? ' (dikirim ke Antrean Keputusan Phase 2)' : ''}.`;
        await loadAll(uiRole);
        onRedraw();
        return;
      }
      if (k === 'open_batch') {
        state.selectedBatchDetail = await apiFetch('/qc/batches/' + encodeURIComponent(v), uiRole);
        onRedraw();
        return;
      }
      if (k === 'create_batch') {
        const res = await apiFetch('/qc/batches', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            batch_code: $('qc_new_bcode').value.trim(),
            procedure_key: $('qc_new_bproc').value,
            notes: $('qc_new_bnotes').value.trim()
          })
        });
        state.notice = `Batch QC ${res.batch.batch_code} berhasil dibuat.`;
        await loadAll(uiRole);
        state.selectedBatchDetail = await apiFetch('/qc/batches/' + encodeURIComponent(res.batch.batch_code), uiRole);
        onRedraw();
        return;
      }
      if (k === 'add_control') {
        const res = await apiFetch('/qc/batches/' + encodeURIComponent(v) + '/controls', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            control_code: $('qc_ctrl_code').value.trim(),
            control_type: $('qc_ctrl_type').value,
            status: $('qc_ctrl_status').value,
            expected_outcome: $('qc_ctrl_exp').value.trim(),
            notes: $('qc_ctrl_notes').value.trim()
          })
        });
        state.notice = res.batch.batch_status === 'flagged_control_fail'
          ? `Kontrol FAIL dicatat — seluruh batch ${v} DITANDAI gagal kontrol!`
          : `Kontrol ${res.control.control_code} (${res.control.status}) berhasil dicatat.`;
        await loadAll(uiRole);
        state.selectedBatchDetail = await apiFetch('/qc/batches/' + encodeURIComponent(v), uiRole);
        onRedraw();
        return;
      }
      if (k === 'edit_rule') {
        state.editingRuleId = Number(v);
        onRedraw();
        return;
      }
      if (k === 'cancel_edit_rule') {
        state.editingRuleId = null;
        onRedraw();
        return;
      }
      if (k === 'save_rule') {
        await apiFetch('/qc/rules/' + encodeURIComponent(v), uiRole, {
          method: 'PATCH',
          body: JSON.stringify({
            label: $('ed_qr_label').value.trim(),
            rule_type: $('ed_qr_type').value,
            unit: $('ed_qr_unit').value.trim(),
            pass_min: $('ed_qr_pmin').value === '' ? null : Number($('ed_qr_pmin').value),
            pass_max: $('ed_qr_pmax').value === '' ? null : Number($('ed_qr_pmax').value),
            warn_min: $('ed_qr_wmin').value === '' ? null : Number($('ed_qr_wmin').value),
            warn_max: $('ed_qr_wmax').value === '' ? null : Number($('ed_qr_wmax').value),
            is_active: $('ed_qr_active').value === 'true',
            is_placeholder: $('ed_qr_ph').checked
          })
        });
        state.editingRuleId = null;
        state.notice = 'Aturan ambang QC berhasil diperbarui tanpa perubahan kode.';
        await loadAll(uiRole);
        onRedraw();
        return;
      }
      if (k === 'add_rule') {
        await apiFetch('/qc/rules', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            procedure_key: $('new_qr_proc').value,
            metric_key: $('new_qr_key').value.trim(),
            label: $('new_qr_label').value.trim(),
            unit: $('new_qr_unit').value.trim(),
            rule_type: $('new_qr_type').value,
            pass_min: $('new_qr_pmin').value === '' ? null : Number($('new_qr_pmin').value),
            pass_max: $('new_qr_pmax').value === '' ? null : Number($('new_qr_pmax').value),
            warn_min: $('new_qr_wmin').value === '' ? null : Number($('new_qr_wmin').value),
            is_placeholder: false
          })
        });
        state.notice = 'Aturan QC baru berhasil ditambahkan.';
        await loadAll(uiRole);
        onRedraw();
      }
    } catch (err) {
      state.error = err.message;
      onRedraw();
    }
  }

  function handleProcedureChange(procKey, onRedraw) {
    state.selectedProcedure = procKey;
    state.previewResult = null;
    onRedraw();
  }

  root.LimsQcUI = {
    state,
    loadAll,
    renderQcView,
    handleAction,
    handleProcedureChange
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
