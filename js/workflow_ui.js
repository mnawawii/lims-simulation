/*
 * LIMS-Target Phase 2 Frontend Module:
 *   - Status Board (Papan Status)
 *   - Needs-Decision Queue (Antrean Keputusan)
 *   - Sample Timeline (Linimasa Sampel)
 *   - Admin Configurable Workflow Stages (Tahapan Workflow)
 *
 * Talks to /api/v1/* with server-side RBAC headers (x-lims-role, x-lims-user).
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

  const OUTCOME_LABELS = {
    pending: 'Menunggu',
    pass: 'Lulus (PASS)',
    warn: 'Peringatan (WARN)',
    qc_fail: 'Gagal QC (QC FAIL)',
    error: 'Error',
    mtb_detected: 'MTB Terdeteksi',
    mtb_not_detected: 'MTB Tidak Terdeteksi',
    completed: 'Selesai',
    stopped: 'Dihentikan'
  };

  const STATUS_PILL = {
    in_progress: ['#dfe8f8', '#163c7c', '● Berjalan'],
    decision_needed: ['#ffe8ad', '#4d3800', '⚠ Perlu Keputusan'],
    completed: ['#d9efec', '#07504f', '✓ Selesai'],
    stopped: ['#e8eced', '#33474e', '■ Dihentikan']
  };

  const MTB_PILL = {
    pending: ['#e8eced', '#33474e', 'MTB: Menunggu'],
    detected: ['#fde2e2', '#8f1d23', 'MTB: Terdeteksi'],
    not_detected: ['#d9efec', '#07504f', 'MTB: Tidak Terdeteksi'],
    error: ['#ffe8ad', '#4d3800', 'MTB: Error'],
    indeterminate: ['#ffe8ad', '#4d3800', 'MTB: Indeterminate']
  };

  const E = (s) => String(s === null || s === undefined ? '' : s).replace(/[&<>"]/g, (c) => '&#' + c.charCodeAt(0) + ';');

  function fmtDate(iso) {
    if (!iso) return '—';
    try {
      return new Date(iso).toLocaleString('id-ID', { dateStyle: 'short', timeStyle: 'short' });
    } catch {
      return String(iso);
    }
  }

  function renderPill(map, key) {
    const cfg = map[key];
    if (!cfg) return E(key || '—');
    return `<span class="pill" style="background:${cfg[0]};color:${cfg[1]}">${cfg[2]}</span>`;
  }

  function apiRole(uiRole) {
    return ROLE_MAP[uiRole] || 'lab_technician';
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
    board: null,
    tat: null,
    queue: null,
    stages: null,
    timeline: null,
    sampleResults: null,
    suggestedSops: [],
    selectedSampleId: '',
    loading: false,
    error: '',
    notice: '',
    showCreateForm: false,
    editingStageKey: ''
  };

  function clearFeedback() {
    state.error = '';
    state.notice = '';
  }

  function renderBanner() {
    let out = '';
    if (state.error) {
      out += `<section class="alert-err" role="alert"><strong>Kesalahan Workflow:</strong> ${E(state.error)}</section>`;
    }
    if (state.notice) {
      out += `<section class="alert-ok" role="status">${E(state.notice)}</section>`;
    }
    return out;
  }

  async function loadBoard(uiRole) {
    state.loading = true;
    state.error = '';
    try {
      const [board, tat, stagesRes] = await Promise.all([
        apiFetch('/board', uiRole),
        apiFetch('/tat/summary', uiRole),
        apiFetch('/stages', uiRole)
      ]);
      state.board = board;
      state.tat = tat;
      state.stages = stagesRes.stages;
    } catch (err) {
      state.error = err.message;
    } finally {
      state.loading = false;
    }
  }

  async function loadQueue(uiRole) {
    state.loading = true;
    state.error = '';
    try {
      const [q, stagesRes] = await Promise.all([
        apiFetch('/decisions/queue', uiRole),
        apiFetch('/stages', uiRole)
      ]);
      state.queue = q;
      state.stages = stagesRes.stages;
    } catch (err) {
      state.error = err.message;
    } finally {
      state.loading = false;
    }
  }

  async function loadTimeline(uiRole, sampleId) {
    state.loading = true;
    state.error = '';
    state.selectedSampleId = sampleId;
    try {
      const [tl, stagesRes, resData] = await Promise.all([
        apiFetch('/samples/' + encodeURIComponent(sampleId) + '/timeline', uiRole),
        apiFetch('/stages', uiRole),
        apiFetch('/samples/' + encodeURIComponent(sampleId) + '/results', uiRole).catch(() => null)
      ]);
      state.timeline = tl;
      state.stages = stagesRes.stages;
      state.sampleResults = resData;
      const stageKey = tl && tl.sample ? tl.sample.current_stage_key : '';
      if (stageKey) {
        const sopRes = await apiFetch('/sops?stage_key=' + encodeURIComponent(stageKey), uiRole).catch(() => ({ sops: [] }));
        state.suggestedSops = sopRes.sops || [];
      } else {
        state.suggestedSops = [];
      }
    } catch (err) {
      state.error = err.message;
    } finally {
      state.loading = false;
    }
  }

  async function loadStages(uiRole) {
    state.loading = true;
    state.error = '';
    try {
      const res = await apiFetch('/stages?include_inactive=true', uiRole);
      state.stages = res.stages;
    } catch (err) {
      state.error = err.message;
    } finally {
      state.loading = false;
    }
  }

  function renderBoardView(uiRole) {
    const rCode = apiRole(uiRole);
    const canWrite = ['admin', 'lab_supervisor', 'lab_technician'].includes(rCode);

    if (state.loading && !state.board) {
      return `<div><h1>Papan Status Workflow</h1><span class="m">Memuat data dari PostgreSQL…</span></div>`;
    }
    const b = state.board;
    if (!b) {
      return `<div><h1>Papan Status Workflow</h1></div>${renderBanner()}<section><p class="m">Server API <code>/api/v1/board</code> belum terhubung. Jalankan <code>npm start</code> untuk mengaktifkan backend PostgreSQL.</p></section>`;
    }

    const s = b.summary;
    const kpis = `<div class="s" style="grid-template-columns:repeat(auto-fit,minmax(145px,1fr))">${[
      ['Total Sampel', s.total_samples],
      ['Berjalan', s.in_progress],
      ['Perlu Keputusan', s.decision_needed],
      ['Terlambat (> SLA)', s.stuck_samples],
      ['Selesai', s.completed],
      ['Dihentikan', s.stopped]
    ].map(([k, v]) => `<section><span class="m">${k}</span><strong>${v}</strong></section>`).join('')}</div>`;

    const createPanel = canWrite && state.showCreateForm
      ? `<section>
          <h2>Daftarkan Sampel Sputum TB Baru (Sintetis)</h2>
          <div class="f" style="--n:3">
            <label>Sample ID Pseudonim<input id="wf_new_id" placeholder="SYN-TB-0041"></label>
            <label>Jenis Spesimen<input id="wf_new_type" value="Sputum"></label>
            <label>Kode Rujukan<input id="wf_new_ref" placeholder="RUJ-SYN-041"></label>
            <label>Nama Pasien (Sintetis — disimpan di tabel PII terpisah)<input id="wf_new_pname" value="Pasien Sintetis Baru"></label>
            <label>Catatan Awal<input id="wf_new_notes" placeholder="Sputum diterima baik"></label>
          </div>
          <div class="bar">
            <button type="button" class="p" data-wf="create_sample">Simpan Sampel</button>
            <button type="button" data-wf="toggle_create">Batal</button>
          </div>
        </section>`
      : '';

    const boardCols = b.columns.map((col) => {
      const cards = col.samples.map((item) => {
        const stuckBadge = item.tat.is_stuck
          ? `<span class="pill" style="background:#fde2e2;color:#8f1d23">⏰ Terlambat ${item.tat.current_stage_elapsed_days}h</span>`
          : '';
        const decBadge = item.workflow_status === 'decision_needed'
          ? `<span class="pill" style="background:#ffe8ad;color:#4d3800">⚠ Keputusan</span>`
          : '';
        return `<div class="wf-card" data-wf="open_timeline:${E(item.sample_id)}" role="button" tabindex="0">
          <div style="display:flex;justify-content:space-between;gap:6px;align-items:center">
            <strong class="mono">${E(item.sample_id)}</strong>
            <span class="m" style="font-size:12px">TAT ${item.tat.end_to_end_days}h</span>
          </div>
          <div style="margin-top:6px;display:flex;flex-wrap:wrap;gap:4px">
            ${renderPill(MTB_PILL, item.mtb_status)}
            ${decBadge}
            ${stuckBadge}
          </div>
        </div>`;
      }).join('') || '<div class="m" style="font-size:13px;padding:8px 0">Tidak ada sampel</div>';

      return `<div class="wf-col">
        <div class="wf-col-head">
          <strong>${E(col.label)}</strong>
          <span class="pill" style="background:#eef4f5;color:#10272f">${col.count}</span>
        </div>
        <div class="m" style="font-size:12px;margin-bottom:8px">
          SLA: ${col.is_terminal ? 'Terminal' : col.stuck_threshold_days + ' hari'}
          ${col.stuck_count ? ` · <span style="color:#8f1d23;font-weight:600">${col.stuck_count} terlambat</span>` : ''}
        </div>
        <div class="wf-col-body">${cards}</div>
      </div>`;
    }).join('');

    const tatRows = (state.tat && state.tat.per_stage ? state.tat.per_stage : []).map((r) => `<tr>
      <td><strong>${E(r.label)}</strong> <span class="mono m">(${E(r.stage_key)})</span></td>
      <td>${r.completed_entries}</td>
      <td>${r.avg_hours} jam (${r.avg_days} hari)</td>
      <td>${r.stuck_threshold_days > 0 ? r.stuck_threshold_days + ' hari' : 'Terminal'}</td>
      <td>${r.stuck_samples > 0 ? `<span class="pill" style="background:#fde2e2;color:#8f1d23">${r.stuck_samples} terlambat</span>` : '0'}</td>
    </tr>`).join('');

    return `<div><h1>Papan Status Workflow TB</h1><span class="m">Tahapan terkonfigurasi PostgreSQL · ${rCode === 'researcher' ? 'Mode Peneliti (ID disamarkan ke RES-####, tanpa PII)' : 'Klik kartu sampel untuk membuka linimasa & aksi'}</span></div>` +
      renderBanner() +
      kpis +
      `<div class="bar">
        ${canWrite ? `<button type="button" class="p" data-wf="toggle_create">+ Daftarkan Sampel TB</button>` : ''}
        <button type="button" data-wf="refresh_board">Muat Ulang</button>
        <button type="button" data-a="go:Antrean Keputusan">Antrean Keputusan (${s.decision_needed})</button>
      </div>` +
      createPanel +
      `<div class="wf-board">${boardCols}</div>` +
      `<section><h2>Ringkasan Turnaround Time (TAT) per Tahapan</h2>
        <p class="m">Rata-rata TAT End-to-End (${state.tat ? state.tat.end_to_end_completed_count : 0} sampel selesai/dihentikan): <strong>${state.tat ? state.tat.end_to_end_avg_days : 0} hari</strong></p>
        <table><thead><tr><th>Tahapan</th><th>Entri Selesai</th><th>Rata-rata TAT</th><th>Ambang SLA</th><th>Sampel Terlambat</th></tr></thead><tbody>${tatRows}</tbody></table>
      </section>`;
  }

  function renderQueueView(uiRole) {
    const rCode = apiRole(uiRole);
    const canDecide = ['admin', 'lab_supervisor', 'lab_technician'].includes(rCode);
    const items = (state.queue && state.queue.items) || [];
    const stages = (state.stages || []).filter((s) => s.is_active && !s.is_terminal);

    const rows = items.map((item) => {
      const att = item.latest_attempt || {};
      const formHtml = canDecide
        ? `<div style="margin-top:10px;padding-top:10px;border-top:1px solid #dbe5e7">
            <div class="f" style="--n:3">
              <label>Keputusan Manusia
                <select id="q_dec_${E(item.sample_id)}">
                  <option value="continue">Lanjutkan (Continue)</option>
                  <option value="repeat">Ulangi Tahap (Repeat)</option>
                  <option value="stop">Hentikan Sampel (Stop)</option>
                </select>
              </label>
              <label>Target Tahapan (opsional untuk Continue/Repeat)
                <select id="q_tgt_${E(item.sample_id)}">
                  <option value="">Otomatis (default)</option>
                  ${stages.map((st) => `<option value="${E(st.stage_key)}">${E(st.label)}</option>`).join('')}
                </select>
              </label>
              <label>Alasan Wajib (min. 3 karakter)
                <input id="q_rsn_${E(item.sample_id)}" placeholder="Contoh: Ulang ekstraksi menggunakan tabung C">
              </label>
            </div>
            <div class="bar">
              <button type="button" class="p sm" data-wf="submit_queue_decision:${E(item.sample_id)}">Catat Keputusan</button>
              <button type="button" class="sm" data-wf="open_timeline:${E(item.sample_id)}">Buka Linimasa</button>
            </div>
          </div>`
        : `<div style="margin-top:8px"><button type="button" class="sm" data-wf="open_timeline:${E(item.sample_id)}">Lihat Linimasa</button></div>`;

      return `<section>
        <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;align-items:center">
          <div>
            <strong class="mono" style="font-size:16px">${E(item.sample_id)}</strong>
            · <span>${E(item.current_stage_label)}</span>
            · <span class="m">Percobaan #${att.attempt_no || 1}</span>
          </div>
          <div class="bar">
            ${renderPill(STATUS_PILL, item.workflow_status)}
            ${renderPill(MTB_PILL, item.mtb_status)}
            ${item.tat && item.tat.is_stuck ? `<span class="pill" style="background:#fde2e2;color:#8f1d23">⏰ Terlambat ${item.tat.current_stage_elapsed_days}h</span>` : ''}
          </div>
        </div>
        <p style="margin:8px 0 4px"><strong>Hasil pemicu:</strong> <span class="mono">${E(OUTCOME_LABELS[att.outcome] || att.outcome || '—')}</span> · <strong>Operator:</strong> ${E(att.operator || '—')} · <strong>Diproses:</strong> ${fmtDate(att.processed_at)}</p>
        <p class="m" style="margin:0"><strong>Catatan:</strong> ${E(att.notes || '—')}</p>
        ${formHtml}
      </section>`;
    }).join('') || `<section><p class="m">Tidak ada sampel yang menunggu keputusan saat ini.</p></section>`;

    return `<div><h1>Antrean Keputusan (Decision Queue)</h1><span class="m">Keputusan lanjut / ulang / henti selalu dicatat secara eksplisit oleh pengguna dengan alasan wajib.</span></div>` +
      renderBanner() +
      `<div class="bar"><button type="button" data-wf="refresh_queue">Muat Ulang Antrean</button><button type="button" data-a="go:Papan Status">Kembali ke Papan Status</button></div>` +
      rows;
  }

  function renderTimelineView(uiRole) {
    const rCode = apiRole(uiRole);
    const canWrite = ['admin', 'lab_supervisor', 'lab_technician'].includes(rCode);
    const tl = state.timeline;
    if (!tl) {
      return `<div><h1>Linimasa Sampel</h1></div>${renderBanner()}<section><p class="m">Pilih sampel dari Papan Status atau Antrean Keputusan untuk melihat linimasa lengkap.</p></section>`;
    }
    const s = tl.sample;
    const tat = tl.tat;
    const activeStages = (state.stages || []).filter((st) => st.is_active);

    const piiCard = s.patient
      ? `<section><h2>Identitas Pasien (Akses Terbatas — ${E(uiRole)})</h2>
          <table><tbody>
            <tr><th>Nama (Sintetis)</th><td>${E(s.patient.full_name)}</td><th>Tanggal Lahir</th><td>${E(s.patient.date_of_birth || '—')}</td></tr>
            <tr><th>Jenis Kelamin</th><td>${E(s.patient.sex || '—')}</td><th>Alamat</th><td>${E(s.patient.address || '—')}</td></tr>
          </tbody></table>
        </section>`
      : `<section><p class="m"><strong>Privasi UU PDP:</strong> Identitas pasien disembunyikan untuk peran <strong>${E(uiRole)}</strong>.</p></section>`;

    let actionCard = '';
    if (canWrite && s.workflow_status === 'in_progress') {
      actionCard = `<section>
        <h2>Catat Hasil Tahapan Saat Ini (${E(s.current_stage_label)})</h2>
        <div class="f" style="--n:3">
          <label>Hasil (Outcome)
            <select id="tl_outcome">
              <option value="pass">Lulus (pass)</option>
              <option value="mtb_detected">MTB Terdeteksi (mtb_detected)</option>
              <option value="mtb_not_detected">MTB Tidak Terdeteksi (mtb_not_detected — tetap lanjut)</option>
              <option value="warn">Peringatan (warn)</option>
              <option value="qc_fail">Gagal QC (qc_fail → gerbang keputusan)</option>
              <option value="error">Error (error → gerbang keputusan)</option>
            </select>
          </label>
          <label>Tahap Berikutnya (opsional)
            <select id="tl_next_stage">
              <option value="">Otomatis (tahap berikutnya)</option>
              ${activeStages.map((st) => `<option value="${E(st.stage_key)}">${E(st.label)}</option>`).join('')}
            </select>
          </label>
          <label>Operator<input id="tl_operator" value="${E(uiRole)}"></label>
          <label style="grid-column:1/-1">Catatan<input id="tl_notes" placeholder="Catatan pemeriksaan / QC"></label>
        </div>
        <div class="bar">
          <button type="button" class="p" data-wf="submit_outcome:${E(s.sample_id)}">Simpan Hasil Tahapan</button>
        </div>
        <hr style="border:0;border-top:1px solid #dbe5e7;margin:16px 0">
        <h3>Atau Hentikan Sampel Secara Eksplisit</h3>
        <div class="f" style="--n:2">
          <label>Alasan Penghentian (wajib)<input id="tl_stop_reason" placeholder="Contoh: Sampel habis atau atas instruksi peneliti"></label>
        </div>
        <button type="button" class="d sm" data-wf="submit_stop:${E(s.sample_id)}">Hentikan Sampel (Stop)</button>
      </section>`;
    } else if (canWrite && s.workflow_status === 'decision_needed') {
      actionCard = `<section class="alert-err" style="background:#fffbeb;border-color:#d97706;color:#4d3800">
        <h2>Gerbang Keputusan Diperlukan (${E(s.current_stage_label)})</h2>
        <div class="f" style="--n:3">
          <label>Keputusan
            <select id="tl_dec">
              <option value="continue">Lanjutkan (Continue)</option>
              <option value="repeat">Ulangi Tahap (Repeat)</option>
              <option value="stop">Hentikan Sampel (Stop)</option>
            </select>
          </label>
          <label>Target Tahap (opsional)
            <select id="tl_dec_target">
              <option value="">Otomatis</option>
              ${activeStages.filter((st) => !st.is_terminal).map((st) => `<option value="${E(st.stage_key)}">${E(st.label)}</option>`).join('')}
            </select>
          </label>
          <label>Alasan Keputusan (wajib)<input id="tl_dec_reason" placeholder="Wajib diisi min. 3 karakter"></label>
        </div>
        <button type="button" class="p" data-wf="submit_tl_decision:${E(s.sample_id)}">Catat Keputusan</button>
      </section>`;
    }

    const histRows = tl.history.map((h) => {
      const tatEntry = (tat.per_stage || []).find((p) => p.history_id === h.history_id);
      return `<tr>
        <td><strong>${E(h.stage_label)}</strong> (#${h.attempt_no})</td>
        <td>${fmtDate(h.received_at)}</td>
        <td>${fmtDate(h.processed_at)}</td>
        <td>${tatEntry ? `${tatEntry.duration_hours} jam` : '—'}</td>
        <td>${E(h.operator || '—')}</td>
        <td><span class="mono">${E(OUTCOME_LABELS[h.outcome] || h.outcome)}</span></td>
        <td>${E(h.notes || '—')}</td>
      </tr>`;
    }).join('');

    const decRows = tl.decisions.map((d) => `<tr>
      <td>${fmtDate(d.decided_at)}</td>
      <td>${E(d.stage_label)}</td>
      <td><strong class="mono">${E(d.decision.toUpperCase())}</strong></td>
      <td>${E(d.target_stage_label || d.target_stage_key || '—')}</td>
      <td>${E(d.reason)}</td>
      <td>${E(d.decided_by)} (${E(d.decided_role)})</td>
    </tr>`).join('') || '<tr><td colspan="6" class="m">Belum ada keputusan manual tercatat.</td></tr>';

    const auditRows = tl.audit.map((a) => `<tr>
      <td>${fmtDate(a.occurred_at_utc)}</td>
      <td><span class="mono">${E(a.action)}</span></td>
      <td>${E(a.actor_id)} (${E(a.actor_role)})</td>
      <td><span class="mono" style="font-size:12px">${E(JSON.stringify(a.after_json || {}))}</span></td>
    </tr>`).join('');

    return `<div>
        <h1>Linimasa Sampel: <span class="mono">${E(s.sample_id)}</span></h1>
        <div class="bar" style="margin-top:6px">
          ${renderPill(STATUS_PILL, s.workflow_status)}
          ${renderPill(MTB_PILL, s.mtb_status)}
          <span class="pill" style="background:#eef4f5;color:#10272f">Tahap: ${E(s.current_stage_label)}</span>
          <span class="pill" style="background:#eef4f5;color:#10272f">TAT End-to-End: ${tat.end_to_end_days} hari</span>
          ${tat.is_stuck ? `<span class="pill" style="background:#fde2e2;color:#8f1d23">⏰ Terlambat (${tat.current_stage_elapsed_days}h > ${tat.stuck_threshold_days}h)</span>` : ''}
        </div>
      </div>` +
      renderBanner() +
      `<div class="bar">
        <button type="button" data-a="go:Papan Status">← Papan Status</button>
        <button type="button" data-a="go:Antrean Keputusan">Antrean Keputusan</button>
        <button type="button" class="p" data-ls="open_sample_lineage:${E(s.sample_id)}">Lihat Silsilah (Lineage)</button>
      </div>` +
      (state.suggestedSops && state.suggestedSops.length
        ? `<section class="alert-ok"><strong>SOP Disarankan untuk Tahap ${E(s.current_stage_label)}:</strong> ${
            state.suggestedSops.map((sp) => `<button type="button" class="sm" data-sop="open_from_stage:${E(sp.sop_code)}">${E(sp.sop_code)} v${sp.current_version_no} — ${E(sp.title)}</button>`).join(' ')
          }</section>`
        : '') +
      piiCard +
      (root.LimsImportsUI ? root.LimsImportsUI.renderSampleResultsCards(state.sampleResults) : '') +
      actionCard +
      `<section><h2>Riwayat Tahapan (Date Received & Date Processed)</h2>
        <table><thead><tr><th>Tahapan</th><th>Tgl Diterima</th><th>Tgl Diproses</th><th>Durasi</th><th>Operator</th><th>Hasil</th><th>Catatan</th></tr></thead><tbody>${histRows}</tbody></table>
      </section>` +
      `<section><h2>Riwayat Keputusan Manusia</h2>
        <table><thead><tr><th>Waktu</th><th>Tahapan</th><th>Keputusan</th><th>Target</th><th>Alasan</th><th>Oleh</th></tr></thead><tbody>${decRows}</tbody></table>
      </section>` +
      `<section><h2>Jejak Audit Sampel (Append-Only)</h2>
        <table><thead><tr><th>Waktu (UTC)</th><th>Aksi</th><th>Aktor</th><th>Ringkasan Perubahan (After)</th></tr></thead><tbody>${auditRows}</tbody></table>
      </section>`;
  }

  function renderStagesAdminView(uiRole) {
    const isAdmin = apiRole(uiRole) === 'admin';
    const stages = state.stages || [];

    const rows = stages.map((st) => {
      const triggers = (st.decision_trigger_outcomes || []).join(', ');
      return `<tr>
        <td><span class="mono">${E(st.stage_key)}</span></td>
        <td><strong>${E(st.label)}</strong><br><span class="m" style="font-size:12px">${E(st.description)}</span></td>
        <td>${st.sort_order}</td>
        <td>${st.is_terminal ? 'Terminal' : st.stuck_threshold_days + ' hari'}</td>
        <td><span class="mono">${E(triggers || '—')}</span></td>
        <td>${st.is_active ? 'Aktif' : 'Nonaktif'}</td>
        <td>${isAdmin ? `<button type="button" class="sm" data-wf="edit_stage:${E(st.stage_key)}">Ubah</button>` : '<span class="m">Hanya admin</span>'}</td>
      </tr>`;
    }).join('');

    let editCard = '';
    if (isAdmin && state.editingStageKey) {
      const target = stages.find((s) => s.stage_key === state.editingStageKey);
      if (target) {
        editCard = `<section>
          <h2>Ubah Tahapan: <span class="mono">${E(target.stage_key)}</span></h2>
          <div class="f" style="--n:3">
            <label>Label Tampilan<input id="ed_st_label" value="${E(target.label)}"></label>
            <label>Urutan (sort_order)<input id="ed_st_order" type="number" value="${target.sort_order}"></label>
            <label>Ambang Terlambat / SLA (hari)<input id="ed_st_sla" type="number" step="0.5" value="${target.stuck_threshold_days}"></label>
            <label>Pemicu Keputusan (pisahkan koma)<input id="ed_st_trig" value="${E((target.decision_trigger_outcomes || []).join(','))}"></label>
            <label>Deskripsi<input id="ed_st_desc" value="${E(target.description)}"></label>
            <label>Status<select id="ed_st_active"><option value="true"${target.is_active ? ' selected' : ''}>Aktif</option><option value="false"${!target.is_active ? ' selected' : ''}>Nonaktif</option></select></label>
          </div>
          <div class="bar">
            <button type="button" class="p" data-wf="save_stage:${E(target.stage_key)}">Simpan Perubahan</button>
            <button type="button" data-wf="cancel_edit_stage">Batal</button>
          </div>
        </section>`;
      }
    }

    const addCard = isAdmin
      ? `<section>
          <h2>Tambah Tahapan Workflow Baru (Tanpa Ubah Kode)</h2>
          <div class="f" style="--n:3">
            <label>stage_key (huruf kecil/underscore)<input id="new_st_key" placeholder="culture_check"></label>
            <label>Label Tampilan<input id="new_st_label" placeholder="Kultur MGIT"></label>
            <label>Urutan (sort_order)<input id="new_st_order" type="number" value="25"></label>
            <label>Ambang SLA (hari)<input id="new_st_sla" type="number" step="0.5" value="7"></label>
            <label>Pemicu Keputusan (koma)<input id="new_st_trig" value="error,qc_fail"></label>
            <label>Deskripsi<input id="new_st_desc" placeholder="Tahapan opsional"></label>
          </div>
          <button type="button" class="p" data-wf="add_stage">Tambah Tahapan</button>
        </section>`
      : `<section><p class="m">Masuk sebagai <strong>Administrator</strong> untuk menambah atau mengubah konfigurasi tahapan workflow dan ambang SLA.</p></section>`;

    return `<div><h1>Konfigurasi Tahapan Workflow</h1><span class="m">Tahapan sampel, urutan, ambang SLA keterlambatan, dan pemicu gerbang keputusan dapat diubah tanpa perubahan kode.</span></div>` +
      renderBanner() +
      `<section><h2>Daftar Tahapan Terkonfigurasi (${stages.length})</h2>
        <table><thead><tr><th>Key</th><th>Nama & Deskripsi</th><th>Urutan</th><th>SLA</th><th>Pemicu Keputusan</th><th>Status</th><th>Aksi</th></tr></thead><tbody>${rows}</tbody></table>
      </section>` +
      editCard +
      addCard;
  }

  async function handleAction(actionStr, uiRole, onRedraw, onNavigate) {
    const colonIdx = actionStr.indexOf(':');
    const k = colonIdx === -1 ? actionStr : actionStr.slice(0, colonIdx);
    const v = colonIdx === -1 ? '' : actionStr.slice(colonIdx + 1);
    const $ = (id) => document.getElementById(id);

    clearFeedback();
    try {
      if (k === 'toggle_create') {
        state.showCreateForm = !state.showCreateForm;
        onRedraw();
        return;
      }
      if (k === 'refresh_board') {
        await loadBoard(uiRole);
        onRedraw();
        return;
      }
      if (k === 'refresh_queue') {
        await loadQueue(uiRole);
        onRedraw();
        return;
      }
      if (k === 'open_timeline') {
        onNavigate('Linimasa Sampel');
        await loadTimeline(uiRole, v);
        onRedraw();
        return;
      }
      if (k === 'create_sample') {
        const res = await apiFetch('/samples', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            sample_id: $('wf_new_id').value.trim(),
            specimen_type: $('wf_new_type').value.trim() || 'Sputum',
            referral_code: $('wf_new_ref').value.trim(),
            notes: $('wf_new_notes').value.trim(),
            patient: { full_name: $('wf_new_pname').value.trim() || 'Pasien Sintetis' }
          })
        });
        state.showCreateForm = false;
        state.notice = `Sampel ${res.sample.sample_id} berhasil didaftarkan ke PostgreSQL.`;
        await loadBoard(uiRole);
        onRedraw();
        return;
      }
      if (k === 'submit_queue_decision') {
        const dec = $('q_dec_' + v).value;
        const tgt = $('q_tgt_' + v).value;
        const rsn = $('q_rsn_' + v).value.trim();
        await apiFetch('/samples/' + encodeURIComponent(v) + '/decisions', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            decision: dec,
            reason: rsn,
            target_stage_key: tgt || undefined
          })
        });
        state.notice = `Keputusan "${dec.toUpperCase()}" untuk ${v} berhasil dicatat dan diaudit.`;
        await loadQueue(uiRole);
        onRedraw();
        return;
      }
      if (k === 'submit_outcome') {
        const outcome = $('tl_outcome').value;
        const nextStage = $('tl_next_stage').value;
        const operator = $('tl_operator').value.trim();
        const notes = $('tl_notes').value.trim();
        await apiFetch('/samples/' + encodeURIComponent(v) + '/outcome', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            outcome,
            next_stage_key: nextStage || undefined,
            operator,
            notes
          })
        });
        state.notice = `Hasil "${outcome}" untuk ${v} berhasil disimpan.`;
        await loadTimeline(uiRole, v);
        onRedraw();
        return;
      }
      if (k === 'submit_stop') {
        const rsn = $('tl_stop_reason').value.trim();
        await apiFetch('/samples/' + encodeURIComponent(v) + '/decisions', uiRole, {
          method: 'POST',
          body: JSON.stringify({ decision: 'stop', reason: rsn })
        });
        state.notice = `Sampel ${v} dihentikan berdasarkan keputusan eksplisit.`;
        await loadTimeline(uiRole, v);
        onRedraw();
        return;
      }
      if (k === 'submit_tl_decision') {
        const dec = $('tl_dec').value;
        const tgt = $('tl_dec_target').value;
        const rsn = $('tl_dec_reason').value.trim();
        await apiFetch('/samples/' + encodeURIComponent(v) + '/decisions', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            decision: dec,
            reason: rsn,
            target_stage_key: tgt || undefined
          })
        });
        state.notice = `Keputusan "${dec.toUpperCase()}" untuk ${v} berhasil dicatat.`;
        await loadTimeline(uiRole, v);
        onRedraw();
        return;
      }
      if (k === 'edit_stage') {
        state.editingStageKey = v;
        onRedraw();
        return;
      }
      if (k === 'cancel_edit_stage') {
        state.editingStageKey = '';
        onRedraw();
        return;
      }
      if (k === 'save_stage') {
        const triggers = $('ed_st_trig').value
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean);
        await apiFetch('/stages/' + encodeURIComponent(v), uiRole, {
          method: 'PATCH',
          body: JSON.stringify({
            label: $('ed_st_label').value.trim(),
            sort_order: Number($('ed_st_order').value),
            stuck_threshold_days: Number($('ed_st_sla').value),
            decision_trigger_outcomes: triggers,
            description: $('ed_st_desc').value.trim(),
            is_active: $('ed_st_active').value === 'true'
          })
        });
        state.editingStageKey = '';
        state.notice = `Konfigurasi tahapan "${v}" diperbarui.`;
        await loadStages(uiRole);
        onRedraw();
        return;
      }
      if (k === 'add_stage') {
        const triggers = $('new_st_trig').value
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean);
        await apiFetch('/stages', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            stage_key: $('new_st_key').value.trim(),
            label: $('new_st_label').value.trim(),
            sort_order: Number($('new_st_order').value),
            stuck_threshold_days: Number($('new_st_sla').value),
            decision_trigger_outcomes: triggers,
            description: $('new_st_desc').value.trim()
          })
        });
        state.notice = 'Tahapan workflow baru berhasil ditambahkan.';
        await loadStages(uiRole);
        onRedraw();
      }
    } catch (err) {
      state.error = err.message;
      onRedraw();
    }
  }

  root.LimsWorkflowUI = {
    ROLE_MAP,
    state,
    loadBoard,
    loadQueue,
    loadTimeline,
    loadStages,
    renderBoardView,
    renderQueueView,
    renderTimelineView,
    renderStagesAdminView,
    handleAction
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
