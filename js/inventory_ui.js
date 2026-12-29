/*
 * LIMS-Target Phase 8 Frontend Module:
 *   - Reagent & Consumable Inventory (lot, expiry, stock decrement, linked batch/SOP usage, warnings)
 *   - Equipment Registry (calibration/maintenance schedule, usage & calibration logs, overdue warnings)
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

  const EQ_STATUS_PILL = {
    operational: ['#d9efec', '#07504f', '● Operasional'],
    maintenance: ['#ffe8ad', '#4d3800', '◐ Perawatan'],
    out_of_service: ['#fde2e2', '#8f1d23', '✕ Non-Aktif'],
    retired: ['#eceff1', '#455a64', '■ Pensiun']
  };

  const WARN_BADGE = {
    EXPIRED_REAGENT: ['#fde2e2', '#8f1d23', 'KEDALUWARSA'],
    EXPIRING_SOON: ['#ffe8ad', '#4d3800', 'SEGERA KEDALUWARSA'],
    LOW_STOCK: ['#ffe8ad', '#4d3800', 'STOK RENDAH'],
    DEPLETED: ['#fde2e2', '#8f1d23', 'STOK HABIS'],
    STATUS_RESTRICTED: ['#fde2e2', '#8f1d23', 'DIKARANTINA'],
    CALIBRATION_OVERDUE: ['#fde2e2', '#8f1d23', 'KALIBRASI TERLAMBAT'],
    CALIBRATION_DUE_SOON: ['#ffe8ad', '#4d3800', 'KALIBRASI SEGERA'],
    MAINTENANCE_OVERDUE: ['#fde2e2', '#8f1d23', 'PERAWATAN TERLAMBAT'],
    OUT_OF_SERVICE: ['#fde2e2', '#8f1d23', 'NON-AKTIF'],
    IN_MAINTENANCE: ['#ffe8ad', '#4d3800', 'DALAM PERAWATAN']
  };

  const E = (s) => String(s === null || s === undefined ? '' : s).replace(/[&<>"]/g, (c) => '&#' + c.charCodeAt(0) + ';');

  function apiRole(uiRole) {
    return ROLE_MAP[uiRole] || 'lab_technician';
  }

  function canWrite(uiRole) {
    const r = apiRole(uiRole);
    return r === 'admin' || r === 'lab_supervisor' || r === 'lab_technician';
  }

  function eqPill(status) {
    const cfg = EQ_STATUS_PILL[status];
    if (!cfg) return E(status || '—');
    return `<span class="pill" style="background:${cfg[0]};color:${cfg[1]}">${cfg[2]}</span>`;
  }

  function warnPills(warnings) {
    if (!warnings || !warnings.length) {
      return '<span class="pill" style="background:#d9efec;color:#07504f">✓ Normal</span>';
    }
    return warnings
      .map((w) => {
        const code = typeof w === 'string' ? w : w.code;
        const cfg = WARN_BADGE[code] || ['#ffe8ad', '#4d3800', code];
        return `<span class="pill" style="background:${cfg[0]};color:${cfg[1]};margin-right:4px">${E(cfg[2])}</span>`;
      })
      .join('');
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
    subTab: 'reagents', // 'reagents' | 'equipment'
    reagents: [],
    selectedReagentDetail: null,
    equipment: [],
    selectedEquipmentDetail: null,
    warningsSummary: null,
    showNewReagentForm: false,
    showNewEquipmentForm: false,
    lastWarnings: [],
    error: '',
    notice: ''
  };

  function clearFeedback() {
    state.error = '';
    state.notice = '';
    state.lastWarnings = [];
  }

  function renderBanner() {
    let out = '';
    if (state.error) {
      out += `<section class="alert-err" role="alert"><strong>Kesalahan Inventaris:</strong> ${E(state.error)}</section>`;
    }
    if (state.notice) {
      out += `<section class="alert-ok" role="status">${E(state.notice)}</section>`;
    }
    if (state.lastWarnings && state.lastWarnings.length > 0) {
      out += `<section class="alert-err" role="alert" style="background:#fff4d6;border-color:#d99a00;color:#4d3800">
        <strong>Peringatan Operasional Tercatat:</strong>
        <ul style="margin:6px 0 0 18px">${state.lastWarnings.map((w) => `<li>${E(w.message || w.code)}</li>`).join('')}</ul>
      </section>`;
    }
    return out;
  }

  async function loadAll(uiRole, focusCode) {
    state.error = '';
    try {
      const [rRes, eRes, wRes] = await Promise.all([
        apiFetch('/inventory/reagents', uiRole),
        apiFetch('/equipment', uiRole),
        apiFetch('/inventory/warnings', uiRole)
      ]);
      state.reagents = rRes.reagents || [];
      state.equipment = eRes.equipment || [];
      state.warningsSummary = wRes.summary || null;

      const targetReagent =
        (state.subTab === 'reagents' && focusCode) ||
        (state.selectedReagentDetail && state.selectedReagentDetail.reagent.reagent_code) ||
        (state.reagents[0] && state.reagents[0].reagent_code);
      if (targetReagent) {
        state.selectedReagentDetail = await apiFetch('/inventory/reagents/' + encodeURIComponent(targetReagent), uiRole);
      }

      const targetEq =
        (state.subTab === 'equipment' && focusCode) ||
        (state.selectedEquipmentDetail && state.selectedEquipmentDetail.equipment.equipment_code) ||
        (state.equipment[0] && state.equipment[0].equipment_code);
      if (targetEq) {
        state.selectedEquipmentDetail = await apiFetch('/equipment/' + encodeURIComponent(targetEq), uiRole);
      }
    } catch (err) {
      state.error = err.message;
    }
  }

  function renderSummaryStrip() {
    const s = state.warningsSummary || {
      expired_reagents: 0,
      expiring_soon_reagents: 0,
      low_stock_reagents: 0,
      calibration_overdue_equipment: 0,
      maintenance_overdue_equipment: 0,
      total_warnings: 0
    };
    return `<section class="grid4" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin-bottom:16px">
      <div class="card" style="margin:0"><div class="sub">Total Peringatan</div><div style="font-size:24px;font-weight:700;color:${s.total_warnings ? '#8f1d23' : '#07504f'}">${s.total_warnings}</div></div>
      <div class="card" style="margin:0"><div class="sub">Reagen Kedaluwarsa</div><div style="font-size:24px;font-weight:700;color:${s.expired_reagents ? '#8f1d23' : '#07504f'}">${s.expired_reagents}</div></div>
      <div class="card" style="margin:0"><div class="sub">Stok Rendah / Habis</div><div style="font-size:24px;font-weight:700;color:${s.low_stock_reagents ? '#9a6700' : '#07504f'}">${s.low_stock_reagents}</div></div>
      <div class="card" style="margin:0"><div class="sub">Kalibrasi Terlambat</div><div style="font-size:24px;font-weight:700;color:${s.calibration_overdue_equipment ? '#8f1d23' : '#07504f'}">${s.calibration_overdue_equipment}</div></div>
    </section>`;
  }

  function renderReagentsTab(uiRole) {
    const writable = canWrite(uiRole);
    const rows = state.reagents
      .map((r) => {
        const isSel = state.selectedReagentDetail && state.selectedReagentDetail.reagent.reagent_code === r.reagent_code;
        return `<tr style="${isSel ? 'background:#eef6f5' : ''}">
          <td><strong>${E(r.reagent_code)}</strong><br><span class="sub">${E(r.category)}</span></td>
          <td>${E(r.name)}<br><span class="sub">Lot: ${E(r.lot_number)}</span></td>
          <td>${E(r.expiry_date)}</td>
          <td><strong>${r.quantity}</strong> ${E(r.unit)}<br><span class="sub">Min: ${r.min_stock}</span></td>
          <td>${E(r.storage_location || '—')}</td>
          <td>${warnPills(r.warnings)}</td>
          <td><button class="btn" data-inv="select-reagent:${E(r.reagent_code)}">Detail / Pakai</button></td>
        </tr>`;
      })
      .join('');

    let newForm = '';
    if (writable && state.showNewReagentForm) {
      newForm = `<section class="card" style="border-left:4px solid #0d7a77">
        <h3>Tambah Reagen / Bahan Habis Pakai</h3>
        <div class="grid2" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px">
          <div><label>Kode Reagen</label><input id="inv_r_code" placeholder="REG-SYN-005" /></div>
          <div><label>Nama Reagen</label><input id="inv_r_name" placeholder="Buffer Lisis Sintetis" /></div>
          <div><label>Kategori</label><select id="inv_r_cat"><option value="reagent">Reagen</option><option value="kit">Kit</option><option value="consumable">Habis Pakai</option><option value="buffer">Buffer</option><option value="primer">Primer</option></select></div>
          <div><label>Nomor Lot</label><input id="inv_r_lot" placeholder="LOT-SYN-2026X" /></div>
          <div><label>Tanggal Kedaluwarsa</label><input id="inv_r_exp" type="date" /></div>
          <div><label>Jumlah Stok</label><input id="inv_r_qty" type="number" step="0.1" min="0" value="50" /></div>
          <div><label>Satuan</label><input id="inv_r_unit" value="rxn" /></div>
          <div><label>Batas Stok Minimum</label><input id="inv_r_min" type="number" step="0.1" min="0" value="10" /></div>
          <div><label>Lokasi Penyimpanan</label><input id="inv_r_loc" placeholder="Kulkas 4°C — Rak 1" /></div>
        </div>
        <div style="margin-top:10px;display:flex;gap:8px">
          <button class="btn primary" data-inv="create-reagent">Simpan Reagen</button>
          <button class="btn" data-inv="toggle-new-reagent">Batal</button>
        </div>
      </section>`;
    }

    let detailHtml = '';
    if (state.selectedReagentDetail) {
      const r = state.selectedReagentDetail.reagent;
      const logs = state.selectedReagentDetail.usage_logs || [];
      const activeWarnBox = r.warnings.length
        ? `<div class="alert-err" style="margin-bottom:12px"><strong>Peringatan Lot Ini:</strong><ul style="margin:4px 0 0 18px">${r.warnings.map((w) => `<li>${E(w.message)}</li>`).join('')}</ul></div>`
        : '';

      const useForm = writable
        ? `<div class="card" style="background:#f8fbfb;margin-top:12px">
            <h4>Catat Pemakaian Reagen (${E(r.reagent_code)})</h4>
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px">
              <div><label>Jumlah Dipakai (${E(r.unit)})</label><input id="inv_use_qty" type="number" step="0.1" min="0.1" value="1" /></div>
              <div><label>Batch ID (Opsional)</label><input id="inv_use_batch" placeholder="BATCH-ILL-SYN-01" /></div>
              <div><label>ID Eksekusi SOP (Opsional)</label><input id="inv_use_sop" type="number" min="1" placeholder="1" /></div>
              <div><label>Catatan</label><input id="inv_use_notes" placeholder="Pemakaian rutin" /></div>
            </div>
            <div style="margin-top:10px">
              <button class="btn primary" data-inv="use-reagent:${E(r.reagent_code)}">Catat Pemakaian & Kurangi Stok</button>
            </div>
          </div>`
        : `<p class="sub">Peran ${E(uiRole)} hanya memiliki akses baca pada inventaris reagen.</p>`;

      const logRows = logs.length
        ? logs
            .map(
              (u) => `<tr>
                <td>${fmtDate(u.used_at)}</td>
                <td>${E(u.used_by)}</td>
                <td>-${u.quantity_used} ${E(r.unit)} (${u.quantity_before} → ${u.quantity_after})</td>
                <td>${E(u.linked_batch_id || (u.linked_sop_execution_id ? 'SOP Exec #' + u.linked_sop_execution_id : '—'))}</td>
                <td>${warnPills(u.warning_flags)}</td>
                <td>${E(u.notes || '—')}</td>
              </tr>`
            )
            .join('')
        : '<tr><td colspan="6" class="sub">Belum ada riwayat pemakaian tercatat.</td></tr>';

      detailHtml = `<section class="card">
        <h3>Detail Lot: ${E(r.reagent_code)} — ${E(r.name)}</h3>
        <p class="sub">Lot: <strong>${E(r.lot_number)}</strong> · Kedaluwarsa: <strong>${E(r.expiry_date)}</strong> · Sisa Stok: <strong>${r.quantity} ${E(r.unit)}</strong> (Min: ${r.min_stock}) · Lokasi: ${E(r.storage_location || '—')}</p>
        ${activeWarnBox}
        ${useForm}
        <h4 style="margin-top:14px">Riwayat Pemakaian</h4>
        <div style="overflow-x:auto">
          <table>
            <thead><tr><th>Waktu</th><th>Operator</th><th>Pengurangan Stok</th><th>Tautan Batch / SOP</th><th>Peringatan</th><th>Catatan</th></tr></thead>
            <tbody>${logRows}</tbody>
          </table>
        </div>
      </section>`;
    }

    return `${newForm}
      <section class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px;flex-wrap:wrap">
          <h3 style="margin:0">Daftar Reagen & Bahan Habis Pakai (${state.reagents.length})</h3>
          ${writable ? '<button class="btn primary" data-inv="toggle-new-reagent">+ Tambah Reagen</button>' : ''}
        </div>
        <div style="overflow-x:auto">
          <table>
            <thead><tr><th>Kode</th><th>Nama & Lot</th><th>Kedaluwarsa</th><th>Stok</th><th>Lokasi</th><th>Status Peringatan</th><th>Aksi</th></tr></thead>
            <tbody>${rows || '<tr><td colspan="7" class="sub">Belum ada data reagen.</td></tr>'}</tbody>
          </table>
        </div>
      </section>
      ${detailHtml}`;
  }

  function renderEquipmentTab(uiRole) {
    const writable = canWrite(uiRole);
    const rows = state.equipment
      .map((eq) => {
        const isSel = state.selectedEquipmentDetail && state.selectedEquipmentDetail.equipment.equipment_code === eq.equipment_code;
        return `<tr style="${isSel ? 'background:#eef6f5' : ''}">
          <td><strong>${E(eq.equipment_code)}</strong><br><span class="sub">${E(eq.equipment_type)}</span></td>
          <td>${E(eq.name)}<br><span class="sub">SN: ${E(eq.serial_number || '—')}</span></td>
          <td>${E(eq.location || '—')}</td>
          <td>${eqPill(eq.status)}</td>
          <td>${E(eq.next_calibration_date || '—')}</td>
          <td>${warnPills(eq.warnings)}</td>
          <td><button class="btn" data-inv="select-eq:${E(eq.equipment_code)}">Detail / Log</button></td>
        </tr>`;
      })
      .join('');

    let newForm = '';
    if (writable && state.showNewEquipmentForm) {
      newForm = `<section class="card" style="border-left:4px solid #0d7a77">
        <h3>Daftarkan Peralatan Lab Baru</h3>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px">
          <div><label>Kode Alat</label><input id="inv_e_code" placeholder="EQ-SYN-005" /></div>
          <div><label>Nama Alat</label><input id="inv_e_name" placeholder="Biosafety Cabinet Class II" /></div>
          <div><label>Tipe</label><input id="inv_e_type" value="instrument" /></div>
          <div><label>Nomor Seri</label><input id="inv_e_sn" placeholder="SN-BSC-005" /></div>
          <div><label>Lokasi</label><input id="inv_e_loc" placeholder="Ruang BSL-2" /></div>
          <div><label>Jadwal Kalibrasi Berikutnya</label><input id="inv_e_ncal" type="date" /></div>
          <div><label>Interval Kalibrasi (Hari)</label><input id="inv_e_cint" type="number" min="1" value="365" /></div>
        </div>
        <div style="margin-top:10px;display:flex;gap:8px">
          <button class="btn primary" data-inv="create-eq">Simpan Alat</button>
          <button class="btn" data-inv="toggle-new-eq">Batal</button>
        </div>
      </section>`;
    }

    let detailHtml = '';
    if (state.selectedEquipmentDetail) {
      const eq = state.selectedEquipmentDetail.equipment;
      const logs = state.selectedEquipmentDetail.logs || [];
      const activeWarnBox = eq.warnings.length
        ? `<div class="alert-err" style="margin-bottom:12px"><strong>Peringatan Alat Ini:</strong><ul style="margin:4px 0 0 18px">${eq.warnings.map((w) => `<li>${E(w.message)}</li>`).join('')}</ul></div>`
        : '';

      const logForm = writable
        ? `<div class="card" style="background:#f8fbfb;margin-top:12px">
            <h4>Catat Aktivitas Alat (${E(eq.equipment_code)})</h4>
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px">
              <div><label>Jenis Aktivitas</label><select id="inv_elog_type"><option value="usage">Penggunaan (Usage)</option><option value="calibration">Kalibrasi</option><option value="maintenance">Perawatan</option><option value="repair">Perbaikan</option></select></div>
              <div><label>Batch ID (Opsional)</label><input id="inv_elog_batch" placeholder="BATCH-ILL-SYN-01" /></div>
              <div><label>Jatuh Tempo Berikutnya (Untuk Kalibrasi/Perawatan)</label><input id="inv_elog_due" type="date" /></div>
              <div><label>Catatan</label><input id="inv_elog_notes" placeholder="Catatan penggunaan / hasil kalibrasi" /></div>
            </div>
            <div style="margin-top:10px">
              <button class="btn primary" data-inv="log-eq:${E(eq.equipment_code)}">Simpan Log Alat</button>
            </div>
          </div>`
        : `<p class="sub">Peran ${E(uiRole)} hanya memiliki akses baca pada registri peralatan.</p>`;

      const logRows = logs.length
        ? logs
            .map(
              (l) => `<tr>
                <td>${fmtDate(l.performed_at)}</td>
                <td><strong>${E(l.log_type)}</strong></td>
                <td>${E(l.performed_by)}</td>
                <td>${E(l.linked_batch_id || (l.linked_sop_execution_id ? 'SOP Exec #' + l.linked_sop_execution_id : '—'))}</td>
                <td>${warnPills(l.warning_flags)}</td>
                <td>${E(l.notes || '—')}</td>
              </tr>`
            )
            .join('')
        : '<tr><td colspan="6" class="sub">Belum ada riwayat penggunaan atau kalibrasi tercatat.</td></tr>';

      detailHtml = `<section class="card">
        <h3>Detail Alat: ${E(eq.equipment_code)} — ${E(eq.name)}</h3>
        <p class="sub">Status: ${eqPill(eq.status)} · SN: ${E(eq.serial_number || '—')} · Kalibrasi Terakhir: ${E(eq.last_calibration_date || '—')} · Berikutnya: <strong>${E(eq.next_calibration_date || '—')}</strong></p>
        ${activeWarnBox}
        ${logForm}
        <h4 style="margin-top:14px">Riwayat Penggunaan & Kalibrasi</h4>
        <div style="overflow-x:auto">
          <table>
            <thead><tr><th>Waktu</th><th>Jenis</th><th>Operator</th><th>Tautan Batch / SOP</th><th>Peringatan</th><th>Catatan</th></tr></thead>
            <tbody>${logRows}</tbody>
          </table>
        </div>
      </section>`;
    }

    return `${newForm}
      <section class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px;flex-wrap:wrap">
          <h3 style="margin:0">Registri Peralatan Laboratorium (${state.equipment.length})</h3>
          ${writable ? '<button class="btn primary" data-inv="toggle-new-eq">+ Daftarkan Alat</button>' : ''}
        </div>
        <div style="overflow-x:auto">
          <table>
            <thead><tr><th>Kode</th><th>Nama & SN</th><th>Lokasi</th><th>Status</th><th>Kalibrasi Berikutnya</th><th>Peringatan</th><th>Aksi</th></tr></thead>
            <tbody>${rows || '<tr><td colspan="7" class="sub">Belum ada data peralatan.</td></tr>'}</tbody>
          </table>
        </div>
      </section>
      ${detailHtml}`;
  }

  function renderInventoryView(uiRole) {
    const header = `<div class="head">
      <div>
        <h2>Inventaris & Peralatan</h2>
        <p class="sub">Pelacakan stok reagen, tanggal kedaluwarsa, kalibrasi peralatan, dan peringatan operasional</p>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn ${state.subTab === 'reagents' ? 'primary' : ''}" data-inv="tab:reagents">1. Reagen & Habis Pakai</button>
        <button class="btn ${state.subTab === 'equipment' ? 'primary' : ''}" data-inv="tab:equipment">2. Registri Peralatan</button>
        <button class="btn" data-inv="refresh">Muat Ulang</button>
      </div>
    </div>`;

    const body = state.subTab === 'equipment' ? renderEquipmentTab(uiRole) : renderReagentsTab(uiRole);
    return header + renderBanner() + renderSummaryStrip() + body;
  }

  async function handleAction(actionStr, uiRole, onDraw) {
    clearFeedback();
    const parts = String(actionStr || '').split(':');
    const cmd = parts[0];
    const arg = parts.slice(1).join(':');

    try {
      if (cmd === 'tab') {
        state.subTab = arg === 'equipment' ? 'equipment' : 'reagents';
        await loadAll(uiRole);
      } else if (cmd === 'refresh') {
        await loadAll(uiRole);
      } else if (cmd === 'toggle-new-reagent') {
        state.showNewReagentForm = !state.showNewReagentForm;
      } else if (cmd === 'toggle-new-eq') {
        state.showNewEquipmentForm = !state.showNewEquipmentForm;
      } else if (cmd === 'select-reagent') {
        state.selectedReagentDetail = await apiFetch('/inventory/reagents/' + encodeURIComponent(arg), uiRole);
      } else if (cmd === 'select-eq') {
        state.selectedEquipmentDetail = await apiFetch('/equipment/' + encodeURIComponent(arg), uiRole);
      } else if (cmd === 'create-reagent') {
        const val = (id) => (document.getElementById(id) ? document.getElementById(id).value : '');
        const res = await apiFetch('/inventory/reagents', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            reagent_code: val('inv_r_code'),
            name: val('inv_r_name'),
            category: val('inv_r_cat'),
            lot_number: val('inv_r_lot'),
            expiry_date: val('inv_r_exp'),
            quantity: Number(val('inv_r_qty')),
            unit: val('inv_r_unit'),
            min_stock: Number(val('inv_r_min')),
            storage_location: val('inv_r_loc')
          })
        });
        state.showNewReagentForm = false;
        state.notice = `Reagen ${res.reagent.reagent_code} berhasil ditambahkan.`;
        await loadAll(uiRole, res.reagent.reagent_code);
      } else if (cmd === 'use-reagent') {
        const val = (id) => (document.getElementById(id) ? document.getElementById(id).value : '');
        const res = await apiFetch('/inventory/reagents/' + encodeURIComponent(arg) + '/use', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            quantity_used: Number(val('inv_use_qty')),
            linked_batch_id: val('inv_use_batch') || undefined,
            linked_sop_execution_id: val('inv_use_sop') ? Number(val('inv_use_sop')) : undefined,
            notes: val('inv_use_notes')
          })
        });
        state.notice = `Pemakaian ${res.usage.quantity_used} ${res.reagent.unit} pada ${res.reagent.reagent_code} tercatat (sisa: ${res.reagent.quantity} ${res.reagent.unit}).`;
        state.lastWarnings = res.warnings || [];
        await loadAll(uiRole, res.reagent.reagent_code);
      } else if (cmd === 'create-eq') {
        const val = (id) => (document.getElementById(id) ? document.getElementById(id).value : '');
        const res = await apiFetch('/equipment', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            equipment_code: val('inv_e_code'),
            name: val('inv_e_name'),
            equipment_type: val('inv_e_type'),
            serial_number: val('inv_e_sn'),
            location: val('inv_e_loc'),
            next_calibration_date: val('inv_e_ncal') || undefined,
            calibration_interval_days: val('inv_e_cint') ? Number(val('inv_e_cint')) : undefined
          })
        });
        state.showNewEquipmentForm = false;
        state.notice = `Peralatan ${res.equipment.equipment_code} berhasil didaftarkan.`;
        await loadAll(uiRole, res.equipment.equipment_code);
      } else if (cmd === 'log-eq') {
        const val = (id) => (document.getElementById(id) ? document.getElementById(id).value : '');
        const res = await apiFetch('/equipment/' + encodeURIComponent(arg) + '/log', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            log_type: val('inv_elog_type'),
            linked_batch_id: val('inv_elog_batch') || undefined,
            next_due_date: val('inv_elog_due') || undefined,
            notes: val('inv_elog_notes')
          })
        });
        state.notice = `Log "${res.log.log_type}" untuk ${res.equipment.equipment_code} berhasil disimpan.`;
        state.lastWarnings = res.warnings || [];
        await loadAll(uiRole, res.equipment.equipment_code);
      }
    } catch (err) {
      state.error = err.message;
    }

    if (typeof onDraw === 'function') onDraw();
  }

  root.LimsInventoryUI = {
    loadAll,
    renderInventoryView,
    handleAction
  };
})(window);
