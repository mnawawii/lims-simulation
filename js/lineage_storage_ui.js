/*
 * LIMS-Target Phase 3 Frontend Module:
 *   - Peta Penyimpanan (Configurable Freezer -> Shelf -> Box Map + Scanner Input)
 *   - Silsilah Sampel (Bidirectional Parent-Child Lineage Tree + Derivative Creation)
 *   - Printable Pseudonymous QR PDF Labels (38x19, 25x13, 50x25, A4)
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
    stored: ['#d9efec', '#07504f', '● Tersimpan'],
    checked_out: ['#ffe8ad', '#4d3800', '↗ Diambil'],
    consumed: ['#e8eced', '#33474e', '○ Habis'],
    discarded: ['#fde2e2', '#8f1d23', '✕ Dibuang']
  };

  const TYPE_OPTIONS = [
    ['sputum', 'Sputum Primer'],
    ['tube_a', 'Tabung Ulir A'],
    ['tube_b', 'Tabung Ulir B'],
    ['tube_c', 'Tabung Ulir C'],
    ['dna_extract', 'Ekstrak DNA'],
    ['pcr_product', 'Produk PCR'],
    ['library', 'Library Sequencing'],
    ['sequencing_input', 'Input Sequencing']
  ];

  const LABEL_PRESETS = [
    ['cryotube_38x19', 'Cryo-tube 38×19 mm (Default)'],
    ['cryotube_25x13', 'Cryo-tube Kecil 25×13 mm'],
    ['cryobox_50x25', 'Cryobox 50×25 mm'],
    ['a4_sheet', 'Lembar Stiker A4 (3×8)']
  ];

  const ROW_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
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

  function pill(key) {
    const cfg = STATUS_PILL[key];
    if (!cfg) return E(key || '—');
    return `<span class="pill" style="background:${cfg[0]};color:${cfg[1]}">${cfg[2]}</span>`;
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
    if (options.expectBlob) {
      if (!resp.ok) {
        const errData = await resp.json().catch(() => ({}));
        throw new Error(errData.error || `HTTP ${resp.status}`);
      }
      return resp.blob();
    }
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.error || `HTTP ${resp.status}`);
    }
    return data;
  }

  const state = {
    hierarchy: null,
    activeBoxCode: 'BOX-DEC-001',
    boxMap: null,
    selectedItem: null,
    selectedSampleId: 'SYN-TB-0035',
    sampleLineage: null,
    itemLineage: null,
    labelPreset: 'cryotube_38x19',
    showConfigPanel: false,
    deriveParentId: null,
    scanInput: '',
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
      out += `<section class="alert-err" role="alert"><strong>Kesalahan Penyimpanan/Silsilah:</strong> ${E(state.error)}</section>`;
    }
    if (state.notice) {
      out += `<section class="alert-ok" role="status">${E(state.notice)}</section>`;
    }
    return out;
  }

  function allBoxesFlat() {
    const out = [];
    ((state.hierarchy && state.hierarchy.freezers) || []).forEach((f) => {
      (f.shelves || []).forEach((sh) => {
        (sh.boxes || []).forEach((b) => {
          out.push({ ...b, freezer_code: f.freezer_code, shelf_code: sh.shelf_code, temperature_c: f.temperature_c });
        });
      });
    });
    return out;
  }

  async function loadStorage(uiRole, boxCode) {
    state.error = '';
    try {
      const hierarchy = await apiFetch('/storage/hierarchy', uiRole);
      state.hierarchy = hierarchy;
      const boxes = allBoxesFlat();
      const targetCode = boxCode || state.activeBoxCode || (boxes[0] && boxes[0].box_code);
      if (targetCode) {
        state.activeBoxCode = targetCode;
        state.boxMap = await apiFetch('/storage/boxes/' + encodeURIComponent(targetCode) + '/map', uiRole);
      }
    } catch (err) {
      state.error = err.message;
    }
  }

  async function loadSampleLineage(uiRole, sampleId) {
    state.error = '';
    try {
      let sid = sampleId || state.selectedSampleId;
      if (apiRole(uiRole) === 'researcher' && sid && !/^RES-\d{4}$/i.test(sid)) {
        // Default to RES-0035 for researcher view if raw SYN-TB id was still in state
        sid = 'RES-0035';
      }
      state.selectedSampleId = sid;
      const [lin, hierarchy] = await Promise.all([
        apiFetch('/samples/' + encodeURIComponent(sid) + '/lineage', uiRole),
        state.hierarchy ? Promise.resolve(state.hierarchy) : apiFetch('/storage/hierarchy', uiRole)
      ]);
      state.sampleLineage = lin;
      state.hierarchy = hierarchy;
      if (lin.items && lin.items.length > 0) {
        const focus = lin.items[lin.items.length - 1];
        state.itemLineage = await apiFetch('/items/' + encodeURIComponent(focus.item_code) + '/lineage', uiRole);
      } else {
        state.itemLineage = null;
      }
    } catch (err) {
      state.error = err.message;
    }
  }

  function renderStorageView(uiRole) {
    const rCode = apiRole(uiRole);
    const canWrite = ['admin', 'lab_supervisor', 'lab_technician'].includes(rCode);
    const freezers = (state.hierarchy && state.hierarchy.freezers) || [];
    const boxes = allBoxesFlat();
    const bm = state.boxMap;

    const scannerBar = `<section>
      <h2>Pemindai Barcode / QR (Check-in, Check-out, & Pencarian Cepat)</h2>
      <div class="bar">
        <input id="ls_scan_input" style="flex:1;min-width:240px" value="${E(state.scanInput)}" placeholder="${rCode === 'researcher' ? 'Pindai atau ketik kode samaran (mis. RES-0001-B atau BOX-DEC-001)' : 'Pindai atau ketik kode tabung/kotak (mis. SYN-TB-0010-B atau BOX-DEC-001)'}">
        <button type="button" class="p" data-ls="scan_submit">Pindai / Cari</button>
        <button type="button" data-ls="scan_camera">Pindai Kamera</button>
      </div>
    </section>`;

    const hierarchyCards = freezers.map((f) => {
      const shHtml = (f.shelves || []).map((sh) => {
        const bBtns = (sh.boxes || []).map((b) => {
          const isOn = bm && bm.box.box_code === b.box_code;
          return `<button type="button" class="${isOn ? 'p' : ''} sm" data-ls="select_box:${E(b.box_code)}">${E(b.box_code)} (${b.occupied_count}/${b.capacity})</button>`;
        }).join('') || '<span class="m">Belum ada kotak</span>';
        return `<div style="margin:6px 0"><strong>${E(sh.shelf_code)}</strong> · ${E(sh.label)}<div class="bar" style="margin-top:4px">${bBtns}</div></div>`;
      }).join('');
      return `<div style="border:1px solid #dbe5e7;border-radius:10px;padding:12px;margin-bottom:10px">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <strong>${E(f.freezer_code)} — ${E(f.name)}</strong>
          <span class="pill" style="background:#dfe8f8;color:#163c7c">${f.temperature_c} °C</span>
        </div>
        <div class="m" style="font-size:12.5px;margin-bottom:6px">${E(f.location)}</div>
        ${shHtml}
      </div>`;
    }).join('');

    const configPanel = canWrite && state.showConfigPanel
      ? `<section>
          <h2>Konfigurasi Struktur Penyimpanan (Freezer → Rak → Kotak)</h2>
          <div class="half">
            <div>
              <h3>+ Tambah Freezer / Kulkas</h3>
              <div class="f" style="--n:2">
                <label>Kode Freezer<input id="ls_new_fcode" placeholder="FRZ-80B"></label>
                <label>Suhu (°C)<input id="ls_new_ftemp" type="number" value="-80"></label>
                <label>Nama<input id="ls_new_fname" placeholder="Ultra-Low Freezer B"></label>
                <label>Lokasi<input id="ls_new_floc" placeholder="Ruang Bioarchive"></label>
              </div>
              <button type="button" class="p sm" data-ls="add_freezer">Simpan Freezer</button>
            </div>
            <div>
              <h3>+ Tambah Kotak Baru</h3>
              <div class="f" style="--n:2">
                <label>Rak Tujuan
                  <select id="ls_new_bshelf">
                    ${freezers.flatMap((f) => (f.shelves || []).map((sh) => `<option value="${sh.shelf_id}">${E(f.freezer_code)} / ${E(sh.shelf_code)} (${E(sh.label)})</option>`)).join('')}
                  </select>
                </label>
                <label>Kode Kotak<input id="ls_new_bcode" placeholder="BOX-DNA-002"></label>
                <label>Label Kotak<input id="ls_new_blabel" placeholder="Kotak DNA 002"></label>
                <label>Baris × Kolom (mis. 9 × 9)
                  <div style="display:flex;gap:6px"><input id="ls_new_brows" type="number" value="9" style="width:70px"><input id="ls_new_bcols" type="number" value="9" style="width:70px"></div>
                </label>
              </div>
              <button type="button" class="p sm" data-ls="add_box">Simpan Kotak</button>
            </div>
          </div>
        </section>`
      : '';

    let mapHtml = '<section><p class="m">Pilih kotak penyimpanan untuk melihat peta posisi.</p></section>';
    if (bm) {
      const b = bm.box;
      let cells = '';
      for (let r = 0; r < b.rows_count; r++) {
        for (let c = 1; c <= b.cols_count; c++) {
          const pos = ROW_LETTERS[r] + String(c);
          const item = bm.slots[pos];
          const cls = item ? (item.status === 'checked_out' ? 'Diambil' : 'Utuh') : '';
          cells += `<button type="button" class="${cls}" ${item ? `data-ls="pick_item:${E(item.item_code)}" title="${E(item.item_code)} (${E(item.item_type_label)})"` : ''}>${pos}${item ? ' ●' : ''}</button>`;
        }
      }
      mapHtml = `<section>
        <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:10px">
          <div>
            <h2 style="margin:0">${E(b.box_code)} — ${E(b.label)}</h2>
            <span class="m">${E(b.freezer_code)} (${b.temperature_c} °C) / ${E(b.shelf_code)} · Terisi ${b.occupied_count}/${b.capacity} (${b.free_count} kosong)</span>
          </div>
          <button type="button" class="sm" data-ls="print_box_label:${E(b.box_code)}">Cetak Label Kotak (PDF QR)</button>
        </div>
        <div class="g" style="grid-template-columns:repeat(${b.cols_count}, minmax(34px, 1fr))">${cells}</div>
      </section>`;
    }

    let detailHtml = '<section><h2>Detail Tabung / Item</h2><p class="m">Ketuk posisi terisi pada peta kotak atau pindai kode QR/barcode untuk melihat detail dan aksi.</p></section>';
    if (state.selectedItem) {
      const it = state.selectedItem;
      const moveBoxes = boxes.map((bx) => `<option value="${E(bx.box_code)}"${bx.box_code === it.box_code ? ' selected' : ''}>${E(bx.box_code)} (${bx.free_count} kosong)</option>`).join('');
      const opsHtml = canWrite && it.status !== 'consumed' && it.status !== 'discarded'
        ? (it.status === 'stored'
            ? `<div class="f" style="--n:1"><label>Alasan Check-out<input id="ls_co_reason" value="Pengambilan untuk pemrosesan lab"></label></div>
               <button type="button" class="p sm" data-ls="checkout:${E(it.item_code)}">Ambil (Check-out)</button>
               <hr style="border:0;border-top:1px solid #dbe5e7;margin:12px 0">
               <div class="f" style="--n:2">
                 <label>Pindah ke Kotak<select id="ls_mv_box">${moveBoxes}</select></label>
                 <label>Posisi (kosong = otomatis)<input id="ls_mv_pos" placeholder="B4"></label>
               </div>
               <button type="button" class="sm" data-ls="move:${E(it.item_code)}">Pindahkan Posisi</button>`
            : `<div class="f" style="--n:2">
                 <label>Volume terpakai (µL)<input id="ls_ret_vol" type="number" value="50" min="0" max="${it.volume_ul}"></label>
                 <label>Alasan Pengembalian<input id="ls_ret_reason" value="Dikembalikan setelah ekstraksi"></label>
               </div>
               <button type="button" class="p sm" data-ls="return:${E(it.item_code)}">Kembalikan (+1 Beku-Cair)</button>`)
        : '';

      detailHtml = `<section>
        <h2>${E(it.item_code)}</h2>
        <table><tbody>
          <tr><th>Sampel</th><td class="mono">${E(it.sample_id)}</td></tr>
          <tr><th>Jenis Item</th><td>${E(it.item_type_label)}</td></tr>
          <tr><th>Status</th><td>${pill(it.status)}</td></tr>
          <tr><th>Lokasi</th><td>${it.box_code ? `${E(it.freezer_code || '')} / ${E(it.shelf_code || '')} / <strong>${E(it.box_code)} · ${E(it.grid_position || '—')}</strong>` : 'Tidak ditempatkan'}</td></tr>
          <tr><th>Sisa Volume</th><td><strong>${it.volume_ul} ${E(it.unit)}</strong> (awal ${it.initial_volume_ul} ${E(it.unit)})</td></tr>
          <tr><th>Siklus Beku-Cair</th><td>${it.freeze_thaw_count} kali</td></tr>
        </tbody></table>
        <div class="bar" style="margin:10px 0">
          <button type="button" class="sm" data-ls="open_sample_lineage:${E(it.sample_id)}">Lihat Silsilah (Lineage)</button>
          <select id="ls_label_preset" style="min-height:34px">
            ${LABEL_PRESETS.map(([k, lbl]) => `<option value="${k}"${k === state.labelPreset ? ' selected' : ''}>${E(lbl)}</option>`).join('')}
          </select>
          <button type="button" class="sm" data-ls="print_item_label:${E(it.item_code)}">Cetak Label PDF (QR)</button>
        </div>
        ${opsHtml}
      </section>`;
    }

    return `<div><h1>Peta Penyimpanan & Hierarki Freezer</h1><span class="m">Freezer → Rak → Kotak → Posisi (1 item per slot, volume ≥ 0, pelacakan siklus beku-cair, label QR pseudonim).</span></div>` +
      renderBanner() +
      scannerBar +
      `<div class="bar">
        ${canWrite ? `<button type="button" data-ls="toggle_config">${state.showConfigPanel ? 'Tutup Konfigurasi' : '+ Tambah Freezer / Kotak'}</button>` : ''}
        <button type="button" data-ls="refresh_storage">Muat Ulang</button>
      </div>` +
      configPanel +
      `<section><h2>Hierarki Freezer & Kotak</h2>${hierarchyCards || '<p class="m">Memuat hierarki penyimpanan…</p>'}</section>` +
      `<div class="two">${mapHtml}${detailHtml}</div>`;
  }

  function renderTreeNode(node, depth, canWrite) {
    const indent = depth * 22;
    const loc = node.box_code ? `${node.box_code} · ${node.grid_position || '—'}` : 'Tidak di kotak';
    const splitBtn = canWrite && node.item_type === 'sputum' && (!node.children || node.children.length === 0)
      ? `<button type="button" class="sm" data-ls="split_abc:${node.item_id}">Bagi A/B/C</button>`
      : '';
    const deriveBtn = canWrite
      ? `<button type="button" class="sm" data-ls="open_derive:${node.item_id}">+ Turunan</button>`
      : '';

    let html = `<div style="margin-left:${indent}px;border-left:2px solid #0b6464;padding:8px 12px;margin-bottom:8px;background:#f9fbfb;border-radius:0 8px 8px 0">
      <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:6px;align-items:center">
        <div>
          <strong class="mono">${E(node.item_code)}</strong>
          · <span>${E(node.item_type_label)}</span>
          · ${pill(node.status)}
        </div>
        <div class="bar">
          <button type="button" class="sm" data-ls="trace_item:${E(node.item_code)}">Lacak 2 Arah</button>
          ${splitBtn}
          ${deriveBtn}
          <button type="button" class="sm" data-ls="print_item_label:${E(node.item_code)}">Label QR</button>
        </div>
      </div>
      <div class="m" style="font-size:12.5px;margin-top:4px">
        Lokasi: <strong>${E(loc)}</strong> · Volume: ${node.volume_ul} ${E(node.unit)} · Beku-cair: ${node.freeze_thaw_count}× · ${E(node.notes || '')}
      </div>
    </div>`;

    if (node.children && node.children.length > 0) {
      node.children.forEach((ch) => {
        html += renderTreeNode(ch, depth + 1, canWrite);
      });
    }
    return html;
  }

  function renderLineageView(uiRole) {
    const rCode = apiRole(uiRole);
    const canWrite = ['admin', 'lab_supervisor', 'lab_technician'].includes(rCode);
    const lin = state.sampleLineage;
    const il = state.itemLineage;
    const boxes = allBoxesFlat();

    const searchBar = `<section>
      <div class="bar">
        <label style="flex:1;min-width:220px">Kode Sampel (${rCode === 'researcher' ? 'RES-####' : 'mis. SYN-TB-0035'})
          <input id="ls_lin_sample" value="${E(state.selectedSampleId)}">
        </label>
        <label>Format Label PDF (QR Pseudonim)
          <select id="ls_label_preset">
            ${LABEL_PRESETS.map(([k, lbl]) => `<option value="${k}"${k === state.labelPreset ? ' selected' : ''}>${E(lbl)}</option>`).join('')}
          </select>
        </label>
        <button type="button" class="p" data-ls="load_lineage">Tampilkan Silsilah</button>
        ${lin && lin.items.length ? `<button type="button" data-ls="print_sample_labels">Cetak Semua Label (${lin.items.length})</button>` : ''}
      </div>
    </section>`;

    const deriveForm = canWrite && state.deriveParentId && lin
      ? `<section>
          <h2>Buat Item Turunan (Parent ID #${state.deriveParentId})</h2>
          <div class="f" style="--n:4">
            <label>Jenis Turunan
              <select id="ls_der_type">
                ${TYPE_OPTIONS.map(([k, lbl]) => `<option value="${k}">${E(lbl)}</option>`).join('')}
              </select>
            </label>
            <label>Volume (µL)<input id="ls_der_vol" type="number" value="100" min="0"></label>
            <label>Kotak Penyimpanan
              <select id="ls_der_box">
                ${boxes.map((bx) => `<option value="${E(bx.box_code)}">${E(bx.box_code)} (${bx.free_count} kosong)</option>`).join('')}
              </select>
            </label>
            <label>Catatan<input id="ls_der_notes" placeholder="Catatan turunan"></label>
          </div>
          <div class="bar">
            <button type="button" class="p sm" data-ls="submit_derive">Simpan Item Turunan</button>
            <button type="button" class="sm" data-ls="cancel_derive">Batal</button>
          </div>
        </section>`
      : '';

    const treeCard = lin
      ? `<section>
          <h2>Pohon Silsilah: <span class="mono">${E(lin.sample_id)}</span> (${lin.total_items} item fisik)</h2>
          ${lin.tree.length ? lin.tree.map((rootNode) => renderTreeNode(rootNode, 0, canWrite)).join('') : '<p class="m">Belum ada item fisik tercatat untuk sampel ini.</p>'}
        </section>`
      : '<section><p class="m">Masukkan kode sampel untuk menampilkan silsilah.</p></section>';

    let traceCard = '';
    if (il) {
      const ancList = il.ancestors.map((a) => `<span class="mono">${E(a.item_code)}</span> (${E(a.item_type_label)})`).join(' → ') || '<span class="m">Item akar (Sputum primer)</span>';
      const descList = il.descendants.map((d) => `<span class="mono">${E(d.item_code)}</span> (${E(d.item_type_label)})`).join(', ') || '<span class="m">Belum ada turunan</span>';
      const evRows = il.storage_events.map((ev) => `<tr>
        <td>${fmtDate(ev.occurred_at)}</td>
        <td><strong class="mono">${E(ev.event_type)}</strong></td>
        <td>${E(ev.from_location || '—')} → ${E(ev.to_location || '—')}</td>
        <td>${ev.volume_delta_ul} µL (FT +${ev.freeze_thaw_delta})</td>
        <td>${E(ev.operator)}</td>
        <td>${E(ev.reason)}</td>
      </tr>`).join('') || '<tr><td colspan="6" class="m">Belum ada riwayat pergerakan.</td></tr>';

      traceCard = `<section>
        <h2>Pelacakan 2 Arah: <span class="mono">${E(il.item.item_code)}</span></h2>
        <p><strong>Leluhur (Backward ke Sputum Asal):</strong> ${ancList}</p>
        <p><strong>Turunan (Forward ke Semua Derivatif):</strong> ${descList}</p>
        <h3>Riwayat Penyimpanan & Check-out/Return</h3>
        <table><thead><tr><th>Waktu</th><th>Event</th><th>Lokasi</th><th>Perubahan</th><th>Operator</th><th>Alasan</th></tr></thead><tbody>${evRows}</tbody></table>
      </section>`;
    }

    return `<div><h1>Silsilah Sampel (Parent–Child Lineage)</h1><span class="m">Lacak balik ke sputum asal dan maju ke tabung A/B/C, ekstrak DNA, produk PCR, dan library sequencing.</span></div>` +
      renderBanner() +
      searchBar +
      deriveForm +
      treeCard +
      traceCard;
  }

  async function downloadPdfLabels(uiRole, payload) {
    const presetEl = document.getElementById('ls_label_preset');
    const preset = (presetEl && presetEl.value) || state.labelPreset || 'cryotube_38x19';
    state.labelPreset = preset;
    const blob = await apiFetch('/labels/pdf', uiRole, {
      method: 'POST',
      expectBlob: true,
      body: JSON.stringify(Object.assign({ preset }, payload))
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `lims_labels_${preset}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    state.notice = `Label PDF QR (${preset}) berhasil dibuat tanpa data identitas pasien.`;
  }

  async function handleAction(actionStr, uiRole, onRedraw, onNavigate) {
    const colonIdx = actionStr.indexOf(':');
    const k = colonIdx === -1 ? actionStr : actionStr.slice(0, colonIdx);
    const v = colonIdx === -1 ? '' : actionStr.slice(colonIdx + 1);
    const $ = (id) => document.getElementById(id);

    clearFeedback();
    try {
      if (k === 'toggle_config') {
        state.showConfigPanel = !state.showConfigPanel;
        onRedraw();
        return;
      }
      if (k === 'refresh_storage') {
        await loadStorage(uiRole, state.activeBoxCode);
        onRedraw();
        return;
      }
      if (k === 'select_box') {
        state.selectedItem = null;
        await loadStorage(uiRole, v);
        onRedraw();
        return;
      }
      if (k === 'pick_item') {
        const res = await apiFetch('/items/scan/' + encodeURIComponent(v), uiRole);
        if (res.kind === 'item') state.selectedItem = res.item;
        onRedraw();
        return;
      }
      if (k === 'scan_submit') {
        const code = $('ls_scan_input') ? $('ls_scan_input').value.trim() : '';
        state.scanInput = code;
        const res = await apiFetch('/items/scan/' + encodeURIComponent(code), uiRole);
        if (res.kind === 'box') {
          state.activeBoxCode = res.box.box_code;
          state.boxMap = res;
          state.selectedItem = null;
          state.notice = `Kotak ${res.box.box_code} ditemukan dan dibuka.`;
        } else {
          state.selectedItem = res.item;
          if (res.item.box_code) {
            state.activeBoxCode = res.item.box_code;
            state.boxMap = await apiFetch('/storage/boxes/' + encodeURIComponent(res.item.box_code) + '/map', uiRole);
          }
          state.notice = `Item ${res.item.item_code} ditemukan (${res.item.box_code || 'tanpa kotak'} ${res.item.grid_position || ''}).`;
        }
        onRedraw();
        return;
      }
      if (k === 'scan_camera') {
        if (typeof window.BarcodeDetector === 'undefined') {
          state.notice = 'Browser ini tidak mendukung Web BarcodeDetector; gunakan input scanner USB/keyboard di kolom Pindai.';
        } else {
          state.notice = 'BarcodeDetector tersedia; arahkan scanner kamera atau ketik kode langsung di kolom Pindai.';
        }
        onRedraw();
        return;
      }
      if (k === 'add_freezer') {
        await apiFetch('/storage/freezers', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            freezer_code: $('ls_new_fcode').value.trim(),
            name: $('ls_new_fname').value.trim(),
            temperature_c: Number($('ls_new_ftemp').value),
            location: $('ls_new_floc').value.trim()
          })
        });
        state.notice = 'Freezer/kulkas baru berhasil ditambahkan.';
        await loadStorage(uiRole, state.activeBoxCode);
        onRedraw();
        return;
      }
      if (k === 'add_box') {
        const res = await apiFetch('/storage/boxes', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            shelf_id: Number($('ls_new_bshelf').value),
            box_code: $('ls_new_bcode').value.trim(),
            label: $('ls_new_blabel').value.trim(),
            rows_count: Number($('ls_new_brows').value),
            cols_count: Number($('ls_new_bcols').value)
          })
        });
        state.notice = `Kotak ${res.box.box_code} berhasil ditambahkan.`;
        await loadStorage(uiRole, res.box.box_code);
        onRedraw();
        return;
      }
      if (k === 'checkout') {
        const res = await apiFetch('/items/' + encodeURIComponent(v) + '/checkout', uiRole, {
          method: 'POST',
          body: JSON.stringify({ reason: $('ls_co_reason') ? $('ls_co_reason').value.trim() : 'Check-out lab' })
        });
        state.selectedItem = res.item;
        state.notice = `Item ${res.item.item_code} berhasil di-checkout.`;
        await loadStorage(uiRole, state.activeBoxCode);
        onRedraw();
        return;
      }
      if (k === 'return') {
        const res = await apiFetch('/items/' + encodeURIComponent(v) + '/return', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            volume_used_ul: Number($('ls_ret_vol').value),
            increment_freeze_thaw: true,
            reason: $('ls_ret_reason').value.trim()
          })
        });
        state.selectedItem = res.item;
        state.notice = `Item ${res.item.item_code} dikembalikan (sisa ${res.item.volume_ul} uL, beku-cair ${res.item.freeze_thaw_count}×).`;
        await loadStorage(uiRole, state.activeBoxCode);
        onRedraw();
        return;
      }
      if (k === 'move') {
        const res = await apiFetch('/items/' + encodeURIComponent(v) + '/move', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            box_code: $('ls_mv_box').value,
            grid_position: $('ls_mv_pos').value.trim() || undefined
          })
        });
        state.selectedItem = res.item;
        state.notice = `Item ${res.item.item_code} dipindahkan ke ${res.item.box_code} ${res.item.grid_position}.`;
        await loadStorage(uiRole, res.item.box_code);
        onRedraw();
        return;
      }
      if (k === 'open_sample_lineage') {
        onNavigate('Silsilah Sampel');
        await loadSampleLineage(uiRole, v);
        onRedraw();
        return;
      }
      if (k === 'load_lineage') {
        const sid = $('ls_lin_sample') ? $('ls_lin_sample').value.trim() : state.selectedSampleId;
        await loadSampleLineage(uiRole, sid);
        onRedraw();
        return;
      }
      if (k === 'trace_item') {
        state.itemLineage = await apiFetch('/items/' + encodeURIComponent(v) + '/lineage', uiRole);
        onRedraw();
        return;
      }
      if (k === 'split_abc') {
        await apiFetch('/items/' + encodeURIComponent(v) + '/split-abc', uiRole, {
          method: 'POST',
          body: JSON.stringify({ box_code: 'BOX-DEC-001', volume_ul: 500 })
        });
        state.notice = 'Sputum berhasil dibagi menjadi 3 tabung ulir (A, B, C).';
        await loadSampleLineage(uiRole, state.selectedSampleId);
        onRedraw();
        return;
      }
      if (k === 'open_derive') {
        state.deriveParentId = Number(v);
        onRedraw();
        return;
      }
      if (k === 'cancel_derive') {
        state.deriveParentId = null;
        onRedraw();
        return;
      }
      if (k === 'submit_derive') {
        await apiFetch('/items', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            sample_id: state.sampleLineage.sample_id,
            parent_item_id: state.deriveParentId,
            item_type: $('ls_der_type').value,
            volume_ul: Number($('ls_der_vol').value),
            box_code: $('ls_der_box').value,
            notes: $('ls_der_notes').value.trim()
          })
        });
        state.deriveParentId = null;
        state.notice = 'Item turunan berhasil dibuat dan ditempatkan ke kotak.';
        await loadSampleLineage(uiRole, state.selectedSampleId);
        onRedraw();
        return;
      }
      if (k === 'print_item_label') {
        await downloadPdfLabels(uiRole, { item_codes: [v] });
        onRedraw();
        return;
      }
      if (k === 'print_box_label') {
        await downloadPdfLabels(uiRole, { box_codes: [v] });
        onRedraw();
        return;
      }
      if (k === 'print_sample_labels' && state.sampleLineage) {
        const codes = state.sampleLineage.items.map((i) => i.item_code);
        await downloadPdfLabels(uiRole, { item_codes: codes });
        onRedraw();
      }
    } catch (err) {
      state.error = err.message;
      onRedraw();
    }
  }

  root.LimsLineageStorageUI = {
    state,
    loadStorage,
    loadSampleLineage,
    renderStorageView,
    renderLineageView,
    handleAction
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
