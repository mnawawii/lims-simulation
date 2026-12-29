/*
 * LIMS-Target Phase 7 Frontend Module:
 *   - Generic SOP Library & Immutable Version History
 *   - Interactive Step Checklist Execution UI (tick steps, notes, deviations, sign-off)
 *   - Stage-to-SOP suggestions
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
    in_progress: ['#dfe8f8', '#163c7c', '▶ Berjalan'],
    completed: ['#d9efec', '#07504f', '✓ Selesai (Signed-Off)'],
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
      throw new Error(data.error || `HTTP ${resp.status}`);
    }
    return data;
  }

  const state = {
    subTab: 'library', // 'library' | 'executions'
    sops: [],
    selectedSopDetail: null,
    executions: [],
    selectedExecution: null,
    showNewSopForm: false,
    showNewVersionForm: false,
    error: '',
    notice: ''
  };

  function clearFeedback() {
    state.error = '';
    state.notice = '';
  }

  function renderBanner() {
    let out = '';
    if (state.error) out += `<section class="alert-err" role="alert"><strong>Kesalahan SOP:</strong> ${E(state.error)}</section>`;
    if (state.notice) out += `<section class="alert-ok" role="status">${E(state.notice)}</section>`;
    return out;
  }

  async function loadAll(uiRole, focusSopCode) {
    state.error = '';
    try {
      const [sRes, eRes] = await Promise.all([
        apiFetch('/sops', uiRole),
        apiFetch('/sop-executions', uiRole)
      ]);
      state.sops = sRes.sops || [];
      state.executions = eRes.executions || [];

      const targetSop = focusSopCode || (state.selectedSopDetail && state.selectedSopDetail.sop.sop_code) || (state.sops[0] && state.sops[0].sop_code);
      if (targetSop) {
        state.selectedSopDetail = await apiFetch('/sops/' + encodeURIComponent(targetSop), uiRole);
      }
      if (!state.selectedExecution && state.executions.length > 0) {
        state.selectedExecution = state.executions[0];
      } else if (state.selectedExecution) {
        const refreshed = state.executions.find((e) => e.execution_id === state.selectedExecution.execution_id);
        if (refreshed) state.selectedExecution = refreshed;
      }
    } catch (err) {
      state.error = err.message;
    }
  }

  function parseStepsTextarea(text) {
    return String(text || '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const parts = line.split('|').map((p) => p.trim());
        return {
          title: parts[0] || '',
          instructions: parts[1] || '',
          duration_min: parts[2] ? Number(parts[2]) : null,
          temperature_c: parts[3] ? Number(parts[3]) : null,
          reagent: parts[4] || '',
          checkpoint: parts[5] === 'checkpoint'
        };
      });
  }

  function renderLibrarySubView(uiRole) {
    const rCode = apiRole(uiRole);
    const canWrite = ['admin', 'lab_supervisor', 'lab_technician'].includes(rCode);

    const sopRows = state.sops.map((s) => `<tr>
      <td><button type="button" data-sop="open_sop:${E(s.sop_code)}" class="mono">${E(s.sop_code)}</button></td>
      <td><strong>${E(s.title)}</strong><br><span class="m" style="font-size:12px">${E(s.purpose)}</span></td>
      <td>${s.linked_stage_label ? `<span class="pill" style="background:#eef4f5;color:#10272f">${E(s.linked_stage_label)}</span>` : '<span class="m">Umum</span>'}</td>
      <td class="mono"><strong>v${s.current_version_no}</strong> (${s.version_count} versi)</td>
      <td>${s.step_count} langkah · ${s.execution_count} eksekusi</td>
      <td>${canWrite ? `<button type="button" class="p sm" data-sop="start_exec:${E(s.sop_code)}">Jalankan (v${s.current_version_no})</button>` : '—'}</td>
    </tr>`).join('') || '<tr><td colspan="6" class="m">Belum ada SOP terdaftar.</td></tr>';

    const newSopCard = canWrite && state.showNewSopForm
      ? `<section>
          <h2>+ Buat SOP Generik Baru (v1)</h2>
          <div class="f" style="--n:3">
            <label>Kode SOP<input id="sop_new_code" placeholder="SOP-SYN-003"></label>
            <label>Judul SOP<input id="sop_new_title" placeholder="Prosedur PCR Generik [SINTETIS]"></label>
            <label>Tahapan Terkait (opsional)
              <select id="sop_new_stage">
                <option value="">Umum (tidak terikat tahap)</option>
                <option value="received">received</option>
                <option value="decontamination">decontamination</option>
                <option value="xpert">xpert</option>
                <option value="extraction">extraction</option>
                <option value="pcr">pcr</option>
                <option value="library_prep">library_prep</option>
                <option value="sequencing">sequencing</option>
              </select>
            </label>
            <label>Pemilik (Owner)<input id="sop_new_owner" value="${E(uiRole)}"></label>
            <label>Approver<input id="sop_new_app" value="${E(uiRole)}"></label>
            <label>Tujuan<input id="sop_new_purp" placeholder="Tujuan prosedur"></label>
          </div>
          <label>Langkah-langkah (1 baris per langkah: <code>Judul | Instruksi | Durasi(mnt) | Suhu(C) | Reagen | checkpoint</code>)
            <textarea id="sop_new_steps">Persiapan Master Mix | Siapkan reagen di es | 10 | 4 | Master Mix Sintetis | checkpoint
Amplifikasi Thermal Cycler | Jalankan program PCR | 90 | 95 | - |</textarea>
          </label>
          <div class="bar" style="margin-top:10px">
            <button type="button" class="p sm" data-sop="create_sop">Simpan SOP v1</button>
            <button type="button" class="sm" data-sop="toggle_new_sop">Batal</button>
          </div>
        </section>`
      : '';

    let detailCard = '';
    if (state.selectedSopDetail) {
      const det = state.selectedSopDetail;
      const s = det.sop;
      const versionBlocks = det.versions.map((v) => {
        const stepsList = (v.steps || []).map((st) => `<li>
          <strong>${E(st.title)}</strong>${st.checkpoint ? ' <span class="pill" style="background:#ffe8ad;color:#4d3800">Checkpoint</span>' : ''}
          ${st.instructions ? ` — ${E(st.instructions)}` : ''}
          <span class="m" style="font-size:12px">
            ${st.duration_min ? ` · ${st.duration_min} mnt` : ''}${st.temperature_c !== null && st.temperature_c !== undefined ? ` · ${st.temperature_c} °C` : ''}${st.reagent ? ` · Reagen: ${E(st.reagent)}` : ''}
          </span>
        </li>`).join('');
        return `<div style="border:1px solid ${v.is_current ? '#0b6464' : '#dbe5e7'};border-radius:10px;padding:12px;margin-bottom:10px;background:${v.is_current ? '#f4fbfa' : '#fff'}">
          <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:6px">
            <strong>Versi v${v.version_no} ${v.is_current ? '<span class="pill" style="background:#d9efec;color:#07504f">Versi Aktif</span>' : '<span class="pill" style="background:#e8eced;color:#33474e">Arsip Imutabel</span>'}</strong>
            <span class="m">Approver: ${E(v.approver)} · ${fmtDate(v.approved_at)}</span>
          </div>
          <p class="m" style="margin:6px 0"><strong>Catatan Perubahan:</strong> ${E(v.change_note)}</p>
          <ol style="margin:6px 0 0;padding-left:20px">${stepsList}</ol>
        </div>`;
      }).join('');

      const newVerForm = canWrite && state.showNewVersionForm
        ? `<div style="margin-top:12px;padding-top:12px;border-top:1px solid #dbe5e7">
            <h3>+ Terbitkan Versi Baru untuk <span class="mono">${E(s.sop_code)}</span> (Tidak Menimpa Versi Lama)</h3>
            <div class="f" style="--n:2">
              <label>Catatan Perubahan (wajib)<input id="sop_nv_note" placeholder="Contoh: Tambah langkah kalibrasi pipet"></label>
              <label>Approver (wajib)<input id="sop_nv_app" value="${E(uiRole)}"></label>
            </div>
            <label>Langkah Baru (1 baris per langkah: <code>Judul | Instruksi | Durasi | Suhu | Reagen | checkpoint</code>)
              <textarea id="sop_nv_steps">${E(((det.versions[0] && det.versions[0].steps) || []).map((st) => `${st.title} | ${st.instructions} | ${st.duration_min ?? ''} | ${st.temperature_c ?? ''} | ${st.reagent || ''} | ${st.checkpoint ? 'checkpoint' : ''}`).join('\n'))}</textarea>
            </label>
            <div class="bar" style="margin-top:10px">
              <button type="button" class="p sm" data-sop="publish_version:${E(s.sop_code)}">Terbitkan Versi Baru</button>
              <button type="button" class="sm" data-sop="toggle_new_ver">Batal</button>
            </div>
          </div>`
        : '';

      detailCard = `<section>
        <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:10px">
          <div>
            <h2 style="margin:0">${E(s.sop_code)} — ${E(s.title)}</h2>
            <span class="m">Owner: ${E(s.owner)} · ${E(s.purpose)}</span>
          </div>
          ${canWrite ? `<div class="bar">
            <button type="button" class="p sm" data-sop="start_exec:${E(s.sop_code)}">Mulai Eksekusi Baru</button>
            <button type="button" class="sm" data-sop="toggle_new_ver">+ Terbitkan Versi Baru</button>
          </div>` : ''}
        </div>
        ${versionBlocks}
        ${newVerForm}
      </section>`;
    }

    return `<div class="bar">${canWrite ? `<button type="button" class="p" data-sop="toggle_new_sop">+ Buat SOP Baru</button>` : ''}</div>` +
      newSopCard +
      `<section><h2>Daftar SOP Generik (${state.sops.length})</h2>
        <table><thead><tr><th>Kode</th><th>Judul & Tujuan</th><th>Tahap Disarankan</th><th>Versi</th><th>Ringkasan</th><th>Aksi</th></tr></thead><tbody>${sopRows}</tbody></table>
      </section>` +
      detailCard;
  }

  function renderExecutionsSubView(uiRole) {
    const rCode = apiRole(uiRole);
    const canWrite = ['admin', 'lab_supervisor', 'lab_technician'].includes(rCode);

    const execRows = state.executions.map((ex) => `<tr>
      <td><button type="button" data-sop="open_exec:${ex.execution_id}" class="mono">#${ex.execution_id}</button></td>
      <td><strong class="mono">${E(ex.sop_code)}</strong> · ${E(ex.sop_title)}</td>
      <td><span class="mono"><strong>v${ex.version_no}</strong></span> ${ex.version_is_current ? '' : '<span class="pill" style="background:#e8eced;color:#33474e">Versi Lama</span>'}</td>
      <td class="mono">${E((ex.linked_sample_ids || []).join(', ') || '—')}</td>
      <td>${(ex.deviations || []).length} deviasi</td>
      <td>${pill(ex.status)}</td>
      <td>${E(ex.executed_by)} · ${fmtDate(ex.started_at)}</td>
    </tr>`).join('') || '<tr><td colspan="7" class="m">Belum ada catatan eksekusi SOP.</td></tr>';

    let checklistCard = '';
    if (state.selectedExecution) {
      const ex = state.selectedExecution;
      const locked = ex.status !== 'in_progress' || !canWrite;
      const compMap = new Map((ex.step_completions || []).map((c) => [Number(c.step_no), c]));

      const stepRows = (ex.version_steps || []).map((st) => {
        const comp = compMap.get(Number(st.step_no)) || { completed: false, note: '' };
        return `<tr>
          <td><input type="checkbox" data-sop-step-chk="${st.step_no}"${comp.completed ? ' checked' : ''}${locked ? ' disabled' : ''}></td>
          <td><strong>#${st.step_no} ${E(st.title)}</strong>${st.checkpoint ? ' <span class="pill" style="background:#ffe8ad;color:#4d3800">Checkpoint</span>' : ''}<br><span class="m" style="font-size:12px">${E(st.instructions)}</span></td>
          <td class="m" style="font-size:12px">${st.duration_min ? `${st.duration_min} mnt` : '—'}${st.temperature_c !== null && st.temperature_c !== undefined ? ` / ${st.temperature_c}°C` : ''}${st.reagent ? `<br>${E(st.reagent)}` : ''}</td>
          <td><input data-sop-step-note="${st.step_no}" value="${E(comp.note || '')}" placeholder="Catatan langkah"${locked ? ' disabled' : ''} style="min-height:34px;width:100%"></td>
        </tr>`;
      }).join('');

      const devRows = (ex.deviations || []).map((d) => `<tr>
        <td>Langkah #${d.step_no}</td>
        <td><span class="pill" style="background:#fde2e2;color:#8f1d23">${E(d.severity)}</span></td>
        <td>${E(d.description)}</td>
        <td>${E(d.recorded_by)} · ${fmtDate(d.recorded_at)}</td>
      </tr>`).join('') || '<tr><td colspan="4" class="m">Tidak ada deviasi tercatat.</td></tr>';

      const controlsHtml = !locked
        ? `<div class="bar" style="margin-top:12px">
            <button type="button" class="p sm" data-sop="save_checklist:${ex.execution_id}">Simpan Kemajuan Checklist</button>
            <button type="button" class="sm" data-sop="signoff_exec:${ex.execution_id}">Sign-Off & Selesaikan Eksekusi</button>
          </div>
          <div style="margin-top:14px;padding-top:12px;border-top:1px solid #dbe5e7">
            <h3>Catat Deviasi Prosedur</h3>
            <div class="f" style="--n:3">
              <label>Nomor Langkah<input id="sop_dev_step" type="number" value="1" min="1"></label>
              <label>Tingkat Deviasi<select id="sop_dev_sev"><option value="minor">minor</option><option value="major">major</option><option value="critical">critical</option></select></label>
              <label>Deskripsi Deviasi<input id="sop_dev_desc" placeholder="Jelaskan deviasi yang terjadi"></label>
            </div>
            <button type="button" class="d sm" data-sop="add_deviation:${ex.execution_id}">Tandai Deviasi</button>
          </div>`
        : `<p class="m" style="margin-top:10px"><strong>Sign-Off:</strong> ${E(ex.signed_off_by || '—')} · ${fmtDate(ex.signed_off_at)}</p>`;

      checklistCard = `<section>
        <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:10px">
          <div>
            <h2 style="margin:0">Checklist Eksekusi #${ex.execution_id}: <span class="mono">${E(ex.sop_code)} v${ex.version_no}</span></h2>
            <span class="m">Sampel: ${E((ex.linked_sample_ids || []).join(', ') || '—')} · Batch: ${E(ex.linked_batch_id || '—')} · Pelaksana: ${E(ex.executed_by)}</span>
          </div>
          ${pill(ex.status)}
        </div>
        <table><thead><tr><th>Selesai</th><th>Langkah (Versi v${ex.version_no})</th><th>Parameter</th><th>Catatan</th></tr></thead><tbody>${stepRows}</tbody></table>
        ${controlsHtml}
        <h3>Catatan Deviasi (${(ex.deviations || []).length})</h3>
        <table><thead><tr><th>Langkah</th><th>Tingkat</th><th>Deskripsi</th><th>Dicatat</th></tr></thead><tbody>${devRows}</tbody></table>
      </section>`;
    }

    return `<section><h2>Riwayat Eksekusi SOP (${state.executions.length})</h2>
        <table><thead><tr><th>ID</th><th>SOP</th><th>Versi Digunakan</th><th>Sampel Terkait</th><th>Deviasi</th><th>Status</th><th>Pelaksana</th></tr></thead><tbody>${execRows}</tbody></table>
      </section>` + checklistCard;
  }

  function renderSopView(uiRole) {
    const navBar = `<div class="bar">
      <button type="button" class="${state.subTab === 'library' ? 'p' : ''}" data-sop="tab:library">1. Perpustakaan SOP & Versi (${state.sops.length})</button>
      <button type="button" class="${state.subTab === 'executions' ? 'p' : ''}" data-sop="tab:executions">2. Eksekusi & Checklist (${state.executions.length})</button>
    </div>`;

    const body = state.subTab === 'executions'
      ? renderExecutionsSubView(uiRole)
      : renderLibrarySubView(uiRole);

    return `<div><h1>SOP Generik, Versi Imutabel, & Checklist Eksekusi</h1><span class="m">Versi SOP tidak pernah ditimpa; setiap eksekusi selalu mengunci versi SOP yang digunakan saat pelaksanaan.</span></div>` +
      renderBanner() +
      navBar +
      body;
  }

  function collectStepCompletions() {
    const out = [];
    document.querySelectorAll('[data-sop-step-chk]').forEach((chk) => {
      const stepNo = Number(chk.dataset.sopStepChk);
      const noteEl = document.querySelector(`[data-sop-step-note="${stepNo}"]`);
      out.push({
        step_no: stepNo,
        completed: chk.checked,
        note: noteEl ? noteEl.value.trim() : '',
        completed_at: chk.checked ? new Date().toISOString() : null
      });
    });
    return out;
  }

  async function handleAction(actionStr, uiRole, onRedraw, onNavigate) {
    const parts = actionStr.split(':');
    const k = parts[0];
    const v1 = parts[1] || '';
    const $ = (id) => document.getElementById(id);

    clearFeedback();
    try {
      if (k === 'tab') {
        state.subTab = v1;
        onRedraw();
        return;
      }
      if (k === 'open_sop') {
        state.selectedSopDetail = await apiFetch('/sops/' + encodeURIComponent(v1), uiRole);
        state.showNewVersionForm = false;
        onRedraw();
        return;
      }
      if (k === 'open_from_stage') {
        state.subTab = 'library';
        if (onNavigate) onNavigate('SOP & Checklist');
        await loadAll(uiRole, v1);
        onRedraw();
        return;
      }
      if (k === 'toggle_new_sop') {
        state.showNewSopForm = !state.showNewSopForm;
        onRedraw();
        return;
      }
      if (k === 'toggle_new_ver') {
        state.showNewVersionForm = !state.showNewVersionForm;
        onRedraw();
        return;
      }
      if (k === 'create_sop') {
        const res = await apiFetch('/sops', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            sop_code: $('sop_new_code').value.trim(),
            title: $('sop_new_title').value.trim(),
            linked_stage_key: $('sop_new_stage').value || null,
            owner: $('sop_new_owner').value.trim(),
            approver: $('sop_new_app').value.trim(),
            purpose: $('sop_new_purp').value.trim(),
            steps: parseStepsTextarea($('sop_new_steps').value)
          })
        });
        state.showNewSopForm = false;
        state.notice = `SOP ${res.sop.sop_code} v1 berhasil dibuat.`;
        await loadAll(uiRole, res.sop.sop_code);
        onRedraw();
        return;
      }
      if (k === 'publish_version') {
        const res = await apiFetch('/sops/' + encodeURIComponent(v1) + '/versions', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            change_note: $('sop_nv_note').value.trim(),
            approver: $('sop_nv_app').value.trim(),
            steps: parseStepsTextarea($('sop_nv_steps').value)
          })
        });
        state.showNewVersionForm = false;
        state.notice = `Versi baru v${res.version.version_no} untuk ${v1} diterbitkan (versi lama tetap utuh).`;
        await loadAll(uiRole, v1);
        onRedraw();
        return;
      }
      if (k === 'start_exec') {
        const res = await apiFetch('/sop-executions', uiRole, {
          method: 'POST',
          body: JSON.stringify({ sop_code: v1, notes: `Eksekusi ${v1}` })
        });
        state.selectedExecution = res.execution;
        state.subTab = 'executions';
        state.notice = `Eksekusi #${res.execution.execution_id} dimulai pada ${v1} v${res.execution.version_no}.`;
        await loadAll(uiRole);
        state.selectedExecution = res.execution;
        onRedraw();
        return;
      }
      if (k === 'open_exec') {
        const res = await apiFetch('/sop-executions/' + encodeURIComponent(v1), uiRole);
        state.selectedExecution = res.execution;
        onRedraw();
        return;
      }
      if (k === 'save_checklist') {
        const res = await apiFetch('/sop-executions/' + encodeURIComponent(v1), uiRole, {
          method: 'PATCH',
          body: JSON.stringify({ step_completions: collectStepCompletions() })
        });
        state.selectedExecution = res.execution;
        state.notice = `Kemajuan checklist eksekusi #${v1} tersimpan.`;
        await loadAll(uiRole);
        onRedraw();
        return;
      }
      if (k === 'add_deviation') {
        const res = await apiFetch('/sop-executions/' + encodeURIComponent(v1), uiRole, {
          method: 'PATCH',
          body: JSON.stringify({
            step_completions: collectStepCompletions(),
            add_deviation: {
              step_no: Number($('sop_dev_step').value),
              severity: $('sop_dev_sev').value,
              description: $('sop_dev_desc').value.trim()
            }
          })
        });
        state.selectedExecution = res.execution;
        state.notice = `Deviasi dicatat pada eksekusi #${v1}.`;
        await loadAll(uiRole);
        onRedraw();
        return;
      }
      if (k === 'signoff_exec') {
        const res = await apiFetch('/sop-executions/' + encodeURIComponent(v1), uiRole, {
          method: 'PATCH',
          body: JSON.stringify({
            step_completions: collectStepCompletions(),
            sign_off: true
          })
        });
        state.selectedExecution = res.execution;
        state.notice = `Eksekusi #${v1} selesai dan ditandatangani (sign-off).`;
        await loadAll(uiRole);
        onRedraw();
      }
    } catch (err) {
      state.error = err.message;
      onRedraw();
    }
  }

  root.LimsSopUI = {
    state,
    loadAll,
    renderSopView,
    handleAction
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
