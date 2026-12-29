/*
 * LIMS-Target Phase 9 Frontend Module:
 *   - Operational Dashboard (samples/stage, TAT, decision queue, stuck, QC failure rate, freezer capacity, inventory alerts)
 *   - In-App Notifications with per-user acknowledgement
 *   - Master Data Table with advanced search/filters, saved views, column chooser, and role-masked CSV/Excel export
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

  const E = (s) => String(s === null || s === undefined ? '' : s).replace(/[&<>"]/g, (c) => '&#' + c.charCodeAt(0) + ';');

  function apiRole(uiRole) {
    return ROLE_MAP[uiRole] || 'lab_technician';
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
    dashboard: null,
    notifications: null,
    includeAck: false,
    stages: [],
    master: null,
    savedViews: [],
    selectedViewId: '',
    filters: {
      q: '',
      stage_key: '',
      workflow_status: '',
      mtb_status: '',
      qc_status: '',
      platform_key: '',
      date_from: '',
      date_to: '',
      page: 1,
      page_size: 25
    },
    selectedColumns: null, // array of column keys
    showColumnChooser: false,
    error: '',
    notice: ''
  };

  function clearFeedback() {
    state.error = '';
    state.notice = '';
  }

  function renderBanner() {
    let out = '';
    if (state.error) out += `<section class="alert-err" role="alert"><strong>Kesalahan:</strong> ${E(state.error)}</section>`;
    if (state.notice) out += `<section class="alert-ok" role="status">${E(state.notice)}</section>`;
    return out;
  }

  async function loadDashboard(uiRole) {
    state.error = '';
    try {
      const [dash, notif] = await Promise.all([
        apiFetch('/dashboard/summary', uiRole),
        apiFetch('/notifications?include_acknowledged=' + (state.includeAck ? 'true' : 'false'), uiRole)
      ]);
      state.dashboard = dash;
      state.notifications = notif;
    } catch (err) {
      state.error = err.message;
    }
  }

  function buildQueryString(filters, extra = {}) {
    const params = new URLSearchParams();
    const merged = Object.assign({}, filters, extra);
    for (const [k, v] of Object.entries(merged)) {
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        params.set(k, String(v).trim());
      }
    }
    return params.toString();
  }

  async function loadMaster(uiRole) {
    state.error = '';
    try {
      const qs = buildQueryString(state.filters);
      const [mRes, vRes, stRes] = await Promise.all([
        apiFetch('/master/samples?' + qs, uiRole),
        apiFetch('/master/views', uiRole),
        state.stages.length ? Promise.resolve({ stages: state.stages }) : apiFetch('/stages', uiRole)
      ]);
      state.master = mRes;
      state.savedViews = vRes.views || [];
      state.stages = stRes.stages || [];

      const allowedKeys = new Set((mRes.available_columns || []).map((c) => c.key));
      if (!state.selectedColumns || !state.selectedColumns.length) {
        state.selectedColumns = (mRes.available_columns || [])
          .filter((c) => c.defaultVisible)
          .map((c) => c.key);
      } else {
        state.selectedColumns = state.selectedColumns.filter((k) => allowedKeys.has(k));
        if (!state.selectedColumns.length) {
          state.selectedColumns = (mRes.available_columns || [])
            .filter((c) => c.defaultVisible)
            .map((c) => c.key);
        }
      }
    } catch (err) {
      state.error = err.message;
    }
  }

  function renderDashboardView(uiRole) {
    const d = state.dashboard;
    const n = state.notifications;

    const header = `<div class="head">
      <div>
        <h2>Dasbor Operasional & Notifikasi</h2>
        <p class="sub">Ringkasan langsung sampel per tahap, TAT, antrean keputusan, gagal QC, kapasitas freezer, dan peringatan inventaris</p>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn" data-an="refresh-dash">Muat Ulang</button>
      </div>
    </div>`;

    if (!d) {
      return header + renderBanner() + '<section class="card"><p class="sub">Memuat data dasbor operasional...</p></section>';
    }

    const t = d.totals;
    const kpis = `<section style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-bottom:16px">
      <div class="card" style="margin:0"><div class="sub">Total Sampel</div><div style="font-size:26px;font-weight:700">${t.total_samples}</div><div class="sub">Aktif: ${t.active_samples} · Selesai: ${t.completed_samples}</div></div>
      <div class="card" style="margin:0"><div class="sub">Antrean Keputusan</div><div style="font-size:26px;font-weight:700;color:${t.decision_queue_count ? '#8f1d23' : '#07504f'}">${t.decision_queue_count}</div><div class="sub">Butuh aksi lanjut/henti</div></div>
      <div class="card" style="margin:0"><div class="sub">Sampel Tertahan</div><div style="font-size:26px;font-weight:700;color:${t.stuck_samples_count ? '#9a6700' : '#07504f'}">${t.stuck_samples_count}</div><div class="sub">Melewati SLA tahap</div></div>
      <div class="card" style="margin:0"><div class="sub">Rasio Gagal QC</div><div style="font-size:26px;font-weight:700;color:${d.qc.failure_rate_pct > 0 ? '#8f1d23' : '#07504f'}">${d.qc.failure_rate_pct}%</div><div class="sub">${d.qc.fail_count}/${d.qc.total_evaluations} eval · ${d.qc.flagged_control_batches} batch kontrol gagal</div></div>
      <div class="card" style="margin:0"><div class="sub">Kapasitas Freezer</div><div style="font-size:26px;font-weight:700;color:${d.freezer_capacity.occupancy_pct >= 80 ? '#9a6700' : '#07504f'}">${d.freezer_capacity.occupancy_pct}%</div><div class="sub">${d.freezer_capacity.occupied_slots}/${d.freezer_capacity.total_slots} slot terisi</div></div>
      <div class="card" style="margin:0"><div class="sub">Peringatan Reagen/Alat</div><div style="font-size:26px;font-weight:700;color:${d.inventory_and_equipment.total_warnings ? '#8f1d23' : '#07504f'}">${d.inventory_and_equipment.total_warnings}</div><div class="sub">Kedaluwarsa: ${d.inventory_and_equipment.expired_reagents} · Kalibrasi: ${d.inventory_and_equipment.calibration_overdue_equipment}</div></div>
    </section>`;

    const maxStageCount = Math.max(1, ...d.samples_per_stage.map((s) => s.sample_count));
    const stageBars = d.samples_per_stage
      .map((s) => {
        const pct = Math.round((s.sample_count / maxStageCount) * 100);
        return `<div style="display:grid;grid-template-columns:160px 1fr 48px;align-items:center;gap:8px;margin-bottom:6px">
          <span style="font-size:13px">${E(s.label)}</span>
          <div style="background:#e9f1f0;border-radius:4px;height:14px;overflow:hidden">
            <div style="background:${s.is_terminal ? '#3a6ea5' : '#0d7a77'};height:100%;width:${pct}%"></div>
          </div>
          <strong style="text-align:right;font-size:13px">${s.sample_count}</strong>
        </div>`;
      })
      .join('');

    const freezerBars = (d.freezer_capacity.freezers || [])
      .map((f) => {
        const color = f.occupancy_pct >= 80 ? '#c0392b' : f.occupancy_pct >= 60 ? '#d99a00' : '#0d7a77';
        return `<div style="margin-bottom:10px">
          <div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:3px">
            <strong>${E(f.freezer_code)} — ${E(f.freezer_name)} (${f.temperature_c}°C)</strong>
            <span>${f.occupied_slots}/${f.total_slots} (${f.occupancy_pct}%)</span>
          </div>
          <div style="background:#e9f1f0;border-radius:4px;height:12px;overflow:hidden">
            <div style="background:${color};height:100%;width:${Math.min(100, f.occupancy_pct)}%"></div>
          </div>
        </div>`;
      })
      .join('');

    const tatRows = (d.turnaround_times.per_stage || [])
      .map(
        (row) => `<tr>
          <td>${E(row.label || row.stage_key)}</td>
          <td>${row.completed_entries ?? 0}</td>
          <td>${row.avg_hours !== null && row.avg_hours !== undefined ? row.avg_hours + ' jam (' + row.avg_days + ' hari)' : '—'}</td>
          <td>${row.stuck_samples ?? 0}</td>
        </tr>`
      )
      .join('');

    const notifItems = (n && n.items) || [];
    const notifRows = notifItems.length
      ? notifItems
          .map((item) => {
            const bg = item.severity === 'error' ? '#fde2e2' : '#ffe8ad';
            const fg = item.severity === 'error' ? '#8f1d23' : '#4d3800';
            return `<div style="display:flex;justify-content:space-between;align-items:center;gap:12px;padding:8px 10px;border-bottom:1px solid #eef2f3;${item.acknowledged ? 'opacity:0.6' : ''}">
              <div>
                <span class="pill" style="background:${bg};color:${fg};margin-right:6px">${E(item.category)}</span>
                <strong>${E(item.title)}</strong>
                <div class="sub">${E(item.message)}</div>
              </div>
              <div>
                ${
                  item.acknowledged
                    ? '<span class="sub">✓ Dibaca</span>'
                    : `<button class="btn" data-an="ack-notif:${E(item.notif_key)}">Tandai Dibaca</button>`
                }
              </div>
            </div>`;
          })
          .join('')
      : '<p class="sub" style="margin:8px 0">Tidak ada notifikasi aktif yang belum dibaca.</p>';

    return (
      header +
      renderBanner() +
      kpis +
      `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px;margin-bottom:16px">
        <section class="card" style="margin:0">
          <h3>Sampel per Tahap Workflow</h3>
          ${stageBars}
        </section>
        <section class="card" style="margin:0">
          <h3>Kapasitas Freezer & Penyimpanan</h3>
          ${freezerBars || '<p class="sub">Belum ada freezer terkonfigurasi.</p>'}
          ${
            d.freezer_capacity.near_full_boxes.length
              ? `<div class="alert-err" style="margin-top:8px"><strong>Kotak Hampir Penuh (≥80%):</strong> ${d.freezer_capacity.near_full_boxes
                  .map((b) => `${E(b.box_code)} (${b.occupancy_pct}%)`)
                  .join(', ')}</div>`
              : ''
          }
        </section>
      </div>` +
      `<section class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">
          <h3 style="margin:0">Notifikasi In-App (${n ? n.unread_count : 0} belum dibaca dari ${n ? n.total : 0})</h3>
          <button class="btn" data-an="toggle-ack">${state.includeAck ? 'Sembunyikan yg Dibaca' : 'Tampilkan Semua'}</button>
        </div>
        <div style="max-height:320px;overflow-y:auto">${notifRows}</div>
      </section>` +
      `<section class="card">
        <h3>Turnaround Time (TAT) per Tahap</h3>
        <p class="sub">Rata-rata End-to-End (sampel selesai): <strong>${
          d.turnaround_times.end_to_end && d.turnaround_times.end_to_end.avg_hours !== null
            ? d.turnaround_times.end_to_end.avg_hours + ' jam'
            : '—'
        }</strong> (${d.turnaround_times.end_to_end ? d.turnaround_times.end_to_end.completed_samples : 0} sampel selesai)</p>
        <div style="overflow-x:auto">
          <table>
            <thead><tr><th>Tahap</th><th>Selesai</th><th>Rata-rata TAT</th><th>Sampel Tertahan</th></tr></thead>
            <tbody>${tatRows || '<tr><td colspan="4" class="sub">Belum ada data TAT.</td></tr>'}</tbody>
          </table>
        </div>
      </section>`
    );
  }

  function renderMasterView(uiRole) {
    const m = state.master;
    const header = `<div class="head">
      <div>
        <h2>Tabel Master Sampel & Ekspor</h2>
        <p class="sub">Pencarian lanjutan, filter tersimpan, pemilih kolom, dan ekspor CSV/Excel dengan penyamaran berbasis peran (UU PDP)</p>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn" data-an="toggle-cols">${state.showColumnChooser ? 'Tutup Kolom' : 'Pilih Kolom'}</button>
        <button class="btn primary" data-an="export:csv">Ekspor CSV</button>
        <button class="btn primary" data-an="export:excel">Ekspor Excel (.xls)</button>
      </div>
    </div>`;

    if (!m) {
      return header + renderBanner() + '<section class="card"><p class="sub">Memuat tabel master sampel...</p></section>';
    }

    const f = state.filters;
    const stageOptions = state.stages
      .map((s) => `<option value="${E(s.stage_key)}" ${f.stage_key === s.stage_key ? 'selected' : ''}>${E(s.label)}</option>`)
      .join('');

    const viewOptions = state.savedViews
      .map((v) => `<option value="${v.view_id}" ${String(state.selectedViewId) === String(v.view_id) ? 'selected' : ''}>${E(v.name)}${v.is_shared ? ' (Bersama)' : ''}</option>`)
      .join('');

    const savedViewsBar = `<section class="card" style="padding:12px 16px">
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <strong style="font-size:13px">Tampilan Tersimpan:</strong>
        <select id="an_saved_view" style="max-width:220px">
          <option value="">-- Pilih Tampilan --</option>
          ${viewOptions}
        </select>
        <button class="btn" data-an="apply-view">Muat</button>
        <button class="btn" data-an="delete-view">Hapus</button>
        <span style="margin-left:auto;display:flex;gap:6px;align-items:center;flex-wrap:wrap">
          <input id="an_new_view_name" placeholder="Nama tampilan baru..." style="max-width:190px" />
          <button class="btn" data-an="save-view">Simpan Tampilan Ini</button>
        </span>
      </div>
    </section>`;

    const filterBar = `<section class="card">
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px">
        <div><label>Kata Kunci</label><input id="an_f_q" value="${E(f.q)}" placeholder="${m.masked ? 'RES-0001 / spesimen...' : 'ID Sampel / rujukan / nama...'}" /></div>
        <div><label>Tahap</label><select id="an_f_stage"><option value="">Semua Tahap</option>${stageOptions}</select></div>
        <div><label>Status Workflow</label><select id="an_f_status">
          <option value="">Semua</option>
          <option value="in_progress" ${f.workflow_status === 'in_progress' ? 'selected' : ''}>Berjalan (In Progress)</option>
          <option value="decision_needed" ${f.workflow_status === 'decision_needed' ? 'selected' : ''}>Butuh Keputusan</option>
          <option value="completed" ${f.workflow_status === 'completed' ? 'selected' : ''}>Selesai</option>
          <option value="stopped" ${f.workflow_status === 'stopped' ? 'selected' : ''}>Dihentikan</option>
        </select></div>
        <div><label>Status MTB</label><select id="an_f_mtb">
          <option value="">Semua</option>
          <option value="detected" ${f.mtb_status === 'detected' ? 'selected' : ''}>Detected</option>
          <option value="not_detected" ${f.mtb_status === 'not_detected' ? 'selected' : ''}>Not Detected</option>
          <option value="pending" ${f.mtb_status === 'pending' ? 'selected' : ''}>Pending</option>
          <option value="error" ${f.mtb_status === 'error' ? 'selected' : ''}>Error</option>
          <option value="indeterminate" ${f.mtb_status === 'indeterminate' ? 'selected' : ''}>Indeterminate</option>
        </select></div>
        <div><label>QC Terakhir</label><select id="an_f_qc">
          <option value="">Semua</option>
          <option value="PASS" ${f.qc_status === 'PASS' ? 'selected' : ''}>PASS</option>
          <option value="WARN" ${f.qc_status === 'WARN' ? 'selected' : ''}>WARN</option>
          <option value="FAIL" ${f.qc_status === 'FAIL' ? 'selected' : ''}>FAIL</option>
        </select></div>
        <div><label>Platform</label><select id="an_f_plat">
          <option value="">Semua</option>
          <option value="illumina" ${f.platform_key === 'illumina' ? 'selected' : ''}>Illumina</option>
          <option value="nanopore" ${f.platform_key === 'nanopore' ? 'selected' : ''}>Nanopore</option>
          <option value="genemind" ${f.platform_key === 'genemind' ? 'selected' : ''}>GeneMind</option>
          <option value="hugo" ${f.platform_key === 'hugo' ? 'selected' : ''}>HUGO</option>
        </select></div>
      </div>
      <div style="margin-top:10px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <button class="btn primary" data-an="apply-filters">Terapkan Filter</button>
        <button class="btn" data-an="reset-filters">Reset</button>
        <span class="sub" style="margin-left:auto">Menampilkan <strong>${m.rows.length}</strong> dari <strong>${m.total}</strong> sampel (Halaman ${m.page}/${m.total_pages})${m.masked ? ' · Mode Penyamaran Peneliti Aktif' : ''}</span>
      </div>
    </section>`;

    let colChooserHtml = '';
    if (state.showColumnChooser) {
      const checks = (m.available_columns || [])
        .map((c) => {
          const checked = (state.selectedColumns || []).includes(c.key) ? 'checked' : '';
          return `<label style="display:inline-flex;align-items:center;gap:6px;margin:4px 12px 4px 0;font-weight:400">
            <input type="checkbox" data-an-col="${E(c.key)}" ${checked} /> ${E(c.label)}
          </label>`;
        })
        .join('');
      colChooserHtml = `<section class="card" style="background:#f8fbfb">
        <h4 style="margin-top:0">Pemilih Kolom (Tabel & Ekspor)</h4>
        <div>${checks}</div>
      </section>`;
    }

    const activeCols = (m.available_columns || []).filter((c) => (state.selectedColumns || []).includes(c.key));
    const thead = activeCols.map((c) => `<th>${E(c.label)}</th>`).join('');
    const tbody = m.rows.length
      ? m.rows
          .map(
            (row) =>
              `<tr>${activeCols
                .map((c) => {
                  const val = row[c.key];
                  if (c.key === 'received_at' || c.key === 'completed_at') {
                    return `<td>${fmtDate(val)}</td>`;
                  }
                  if (c.key === 'sample_id') {
                    return `<td><strong>${E(val)}</strong></td>`;
                  }
                  return `<td>${E(val === null || val === undefined || val === '' ? '—' : val)}</td>`;
                })
                .join('')}</tr>`
          )
          .join('')
      : `<tr><td colspan="${Math.max(1, activeCols.length)}" class="sub">Tidak ada sampel yang cocok dengan filter.</td></tr>`;

    const pager = `<div style="display:flex;justify-content:space-between;align-items:center;margin-top:12px">
      <button class="btn" data-an="page:prev" ${m.page <= 1 ? 'disabled' : ''}>← Sebelumnya</button>
      <span class="sub">Halaman ${m.page} dari ${m.total_pages}</span>
      <button class="btn" data-an="page:next" ${m.page >= m.total_pages ? 'disabled' : ''}>Berikutnya →</button>
    </div>`;

    return (
      header +
      renderBanner() +
      savedViewsBar +
      filterBar +
      colChooserHtml +
      `<section class="card">
        <div style="overflow-x:auto">
          <table>
            <thead><tr>${thead}</tr></thead>
            <tbody>${tbody}</tbody>
          </table>
        </div>
        ${pager}
      </section>`
    );
  }

  function readFiltersFromDom() {
    const val = (id) => (document.getElementById(id) ? document.getElementById(id).value : '');
    state.filters.q = val('an_f_q');
    state.filters.stage_key = val('an_f_stage');
    state.filters.workflow_status = val('an_f_status');
    state.filters.mtb_status = val('an_f_mtb');
    state.filters.qc_status = val('an_f_qc');
    state.filters.platform_key = val('an_f_plat');
  }

  async function triggerExport(format, uiRole) {
    readFiltersFromDom();
    const qs = buildQueryString(state.filters, {
      format,
      columns: (state.selectedColumns || []).join(',')
    });
    const roleCode = apiRole(uiRole);
    const resp = await fetch('/api/v1/master/export?' + qs, {
      headers: {
        'x-lims-role': roleCode,
        'x-lims-user': uiRole || roleCode
      }
    });
    if (!resp.ok) {
      const errData = await resp.json().catch(() => ({}));
      throw new Error(errData.error || `HTTP ${resp.status}`);
    }
    const blob = await resp.blob();
    const disp = resp.headers.get('Content-Disposition') || '';
    const match = /filename="([^"]+)"/.exec(disp);
    const filename = match ? match[1] : `lims_master.${format === 'excel' ? 'xls' : 'csv'}`;
    const rowCount = resp.headers.get('X-Lims-Export-Rows') || '?';

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);

    state.notice = `Ekspor ${format.toUpperCase()} berhasil (${rowCount} baris -> ${filename}) dan dicatat ke log audit.`;
  }

  async function handleAction(actionStr, uiRole, onDraw) {
    clearFeedback();
    const parts = String(actionStr || '').split(':');
    const cmd = parts[0];
    const arg = parts.slice(1).join(':');

    try {
      if (cmd === 'refresh-dash') {
        await loadDashboard(uiRole);
      } else if (cmd === 'toggle-ack') {
        state.includeAck = !state.includeAck;
        await loadDashboard(uiRole);
      } else if (cmd === 'ack-notif') {
        await apiFetch('/notifications/ack', uiRole, {
          method: 'POST',
          body: JSON.stringify({ notif_key: arg })
        });
        state.notice = 'Notifikasi ditandai sudah dibaca.';
        await loadDashboard(uiRole);
      } else if (cmd === 'toggle-cols') {
        state.showColumnChooser = !state.showColumnChooser;
      } else if (cmd === 'apply-filters') {
        readFiltersFromDom();
        state.filters.page = 1;
        await loadMaster(uiRole);
      } else if (cmd === 'reset-filters') {
        state.filters = {
          q: '',
          stage_key: '',
          workflow_status: '',
          mtb_status: '',
          qc_status: '',
          platform_key: '',
          date_from: '',
          date_to: '',
          page: 1,
          page_size: 25
        };
        state.selectedViewId = '';
        await loadMaster(uiRole);
      } else if (cmd === 'page') {
        if (arg === 'prev' && state.filters.page > 1) state.filters.page -= 1;
        if (arg === 'next' && state.master && state.filters.page < state.master.total_pages) state.filters.page += 1;
        await loadMaster(uiRole);
      } else if (cmd === 'save-view') {
        readFiltersFromDom();
        const nameEl = document.getElementById('an_new_view_name');
        const name = nameEl ? nameEl.value.trim() : '';
        const res = await apiFetch('/master/views', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            name,
            filters: state.filters,
            columns: state.selectedColumns || [],
            is_shared: false
          })
        });
        state.selectedViewId = String(res.view.view_id);
        state.notice = `Tampilan "${res.view.name}" berhasil disimpan.`;
        await loadMaster(uiRole);
      } else if (cmd === 'apply-view') {
        const selEl = document.getElementById('an_saved_view');
        const id = selEl ? selEl.value : '';
        const found = state.savedViews.find((v) => String(v.view_id) === String(id));
        if (found) {
          state.selectedViewId = String(found.view_id);
          state.filters = Object.assign({}, state.filters, found.filters_jsonb || {}, { page: 1 });
          if (Array.isArray(found.columns_jsonb) && found.columns_jsonb.length) {
            state.selectedColumns = found.columns_jsonb.slice();
          }
          state.notice = `Tampilan "${found.name}" dimuat.`;
          await loadMaster(uiRole);
        }
      } else if (cmd === 'delete-view') {
        const selEl = document.getElementById('an_saved_view');
        const id = selEl ? selEl.value : '';
        if (id) {
          await apiFetch('/master/views/' + encodeURIComponent(id), uiRole, { method: 'DELETE' });
          state.selectedViewId = '';
          state.notice = 'Tampilan tersimpan dihapus.';
          await loadMaster(uiRole);
        }
      } else if (cmd === 'export') {
        await triggerExport(arg, uiRole);
      }
    } catch (err) {
      state.error = err.message;
    }

    if (typeof onDraw === 'function') onDraw();
  }

  function handleColumnToggle(colKey, checked, onDraw) {
    const cur = new Set(state.selectedColumns || []);
    if (checked) cur.add(colKey);
    else cur.delete(colKey);
    if (cur.size > 0) {
      state.selectedColumns = Array.from(cur);
    }
    if (typeof onDraw === 'function') onDraw();
  }

  root.LimsAnalyticsUI = {
    loadDashboard,
    loadMaster,
    renderDashboardView,
    renderMasterView,
    handleAction,
    handleColumnToggle
  };
})(window);
