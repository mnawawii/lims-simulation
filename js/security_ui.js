/*
 * LIMS-Target Phase 10 Frontend Module:
 *   - Real Session Login / Logout & RFC 6238 TOTP MFA Enrollment
 *   - Admin PII Access Review Report & PII_READ Audit Log
 *   - Consent, Retention & Two-Person Anonymization Queue (UU PDP)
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
    const resp = await fetch('/api/v1' + path, Object.assign({ credentials: 'same-origin' }, options, { headers }));
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.error || `HTTP ${resp.status}`);
    }
    return data;
  }

  const state = {
    subTab: 'auth', // 'auth' | 'access_review' | 'consent_del'
    actor: null,
    mfaSetup: null,
    mfaChallengeUser: '',
    accessReview: null,
    patients: [],
    deletionRequests: [],
    error: '',
    notice: ''
  };

  function clearFeedback() {
    state.error = '';
    state.notice = '';
  }

  function renderBanner() {
    let out = '';
    if (state.error) out += `<section class="alert-err" role="alert"><strong>Keamanan & Kepatuhan:</strong> ${E(state.error)}</section>`;
    if (state.notice) out += `<section class="alert-ok" role="status">${E(state.notice)}</section>`;
    return out;
  }

  async function loadAll(uiRole) {
    state.error = '';
    try {
      const meRes = await apiFetch('/auth/me', uiRole);
      state.actor = meRes.actor || null;

      if (state.subTab === 'access_review') {
        state.accessReview = await apiFetch('/compliance/access-review', uiRole);
      } else if (state.subTab === 'consent_del') {
        const [pRes, dRes] = await Promise.all([
          apiFetch('/compliance/patients?limit=40', uiRole),
          apiFetch('/compliance/deletion-requests', uiRole)
        ]);
        state.patients = pRes.patients || [];
        state.deletionRequests = dRes.requests || [];
      }
    } catch (err) {
      state.error = err.message;
    }
  }

  function renderAuthTab() {
    const a = state.actor;
    const isSession = a && a.auth_mode === 'session';
    const sessionCard = `<section class="card">
      <h3>Status Autentikasi Saat Ini</h3>
      <p>
        Mode: <strong>${isSession ? 'Sesi Cookie Terautentikasi (Produksi)' : 'Mode Dev Header (Non-Produksi)'}</strong><br>
        Pengguna: <strong>${E(a ? (a.display_name || a.id) : '—')}</strong> (${E(a ? a.role : '—')})
        ${isSession ? ` · MFA TOTP: <strong>${a.mfa_enabled ? '✓ Aktif' : 'Belum Aktif'}</strong>` : ''}
      </p>
      ${isSession ? '<button class="btn" data-sec="logout">Keluar (Revoke Sesi)</button>' : ''}
    </section>`;

    const loginCard = `<section class="card">
      <h3>Login Akun (Password Policy + TOTP MFA)</h3>
      <p class="sub">Akun sintetis dev: <code>admin_syn</code> / <code>SynAdmin#2026!</code>, <code>clin_syn</code> / <code>SynClinic#2026!</code>, <code>res_syn</code> / <code>SynResearch#2026!</code></p>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px">
        <div><label>Username</label><input id="sec_u" value="${E(state.mfaChallengeUser || 'admin_syn')}" /></div>
        <div><label>Kata Sandi</label><input id="sec_p" type="password" placeholder="Min. 12 karakter" /></div>
        <div><label>Kode TOTP 6 Digit (jika MFA aktif)</label><input id="sec_totp" placeholder="123456" maxlength="6" /></div>
      </div>
      <div style="margin-top:10px">
        <button class="btn primary" data-sec="login">Masuk dengan Sesi</button>
      </div>
    </section>`;

    let mfaCard = '';
    if (isSession) {
      let qrHtml = '';
      if (state.mfaSetup) {
        qrHtml = `<div style="margin-top:12px;padding:12px;background:#f8fbfb;border-radius:8px">
          <p><strong>Pindai QR di Google Authenticator / Authy:</strong></p>
          <img src="${state.mfaSetup.qr_data_url}" alt="QR TOTP MFA" style="width:180px;height:180px;border:1px solid #d7e2e4;border-radius:6px" />
          <p class="sub">Secret Base32: <code>${E(state.mfaSetup.secret_base32)}</code></p>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <input id="sec_mfa_verify" placeholder="Masukkan kode 6 digit..." maxlength="6" style="max-width:180px" />
            <button class="btn primary" data-sec="mfa-verify">Verifikasi & Aktifkan MFA</button>
          </div>
        </div>`;
      }
      mfaCard = `<section class="card">
        <h3>Autentikasi Multi-Faktor (TOTP RFC 6238)</h3>
        <p class="sub">Lindungi akun dengan kode sekali pakai berbasis waktu (30 detik) tanpa ketergantungan SMS eksternal.</p>
        <button class="btn" data-sec="mfa-setup">Buat Kunci & QR TOTP Baru</button>
        ${qrHtml}
      </section>`;
    }

    return sessionCard + loginCard + mfaCard;
  }

  function renderAccessReviewTab() {
    const r = state.accessReview;
    if (!r) {
      return '<section class="card"><p class="sub">Laporan Tinjauan Akses PII hanya tersedia untuk peran Administrator.</p></section>';
    }
    const enc = r.encryption_coverage || {};
    const userRows = (r.users_with_pii_access || [])
      .map(
        (u) => `<tr>
          <td><strong>${E(u.username)}</strong></td>
          <td>${E(u.display_name)}</td>
          <td>${E(u.role)}</td>
          <td>${u.mfa_enabled ? '<span class="pill" style="background:#d9efec;color:#07504f">✓ Aktif</span>' : '<span class="pill" style="background:#ffe8ad;color:#4d3800">Belum</span>'}</td>
          <td>${u.is_active ? 'Aktif' : 'Non-Aktif'}</td>
        </tr>`
      )
      .join('');

    const readRows = (r.recent_pii_reads || [])
      .slice(0, 20)
      .map(
        (ev) => `<tr>
          <td>${fmtDate(ev.occurred_at_utc)}</td>
          <td><strong>${E(ev.actor_id)}</strong> (${E(ev.actor_role)})</td>
          <td>${E(ev.entity_id)}</td>
          <td>${E(ev.after_json && ev.after_json.endpoint ? ev.after_json.endpoint : '—')} (${ev.after_json && ev.after_json.count ? ev.after_json.count : 1} baris)</td>
        </tr>`
      )
      .join('');

    return `<section style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin-bottom:16px">
      <div class="card" style="margin:0"><div class="sub">Total Pasien PII</div><div style="font-size:24px;font-weight:700">${enc.total_patients ?? 0}</div></div>
      <div class="card" style="margin:0"><div class="sub">Terenkripsi AES-256-GCM</div><div style="font-size:24px;font-weight:700;color:#07504f">${enc.encrypted_patients ?? 0}</div><div class="sub">Versi Kunci: ${E(enc.active_key_version || 'v1')}</div></div>
      <div class="card" style="margin:0"><div class="sub">Dianonimisasi</div><div style="font-size:24px;font-weight:700">${enc.anonymized_patients ?? 0}</div></div>
      <div class="card" style="margin:0"><div class="sub">Akun Berakses PII</div><div style="font-size:24px;font-weight:700">${(r.users_with_pii_access || []).length}</div></div>
    </section>
    <section class="card">
      <h3>Daftar Akun dengan Akses Identitas Pasien (admin & clinical_officer)</h3>
      <div style="overflow-x:auto">
        <table>
          <thead><tr><th>Username</th><th>Nama</th><th>Peran</th><th>MFA TOTP</th><th>Status</th></tr></thead>
          <tbody>${userRows || '<tr><td colspan="5" class="sub">Belum ada akun terdaftar.</td></tr>'}</tbody>
        </table>
      </div>
    </section>
    <section class="card">
      <h3>Log Audit Pembacaan PII Terbaru (PII_READ)</h3>
      <div style="overflow-x:auto">
        <table>
          <thead><tr><th>Waktu (UTC)</th><th>Aktor</th><th>Entitas</th><th>Endpoint & Jumlah</th></tr></thead>
          <tbody>${readRows || '<tr><td colspan="4" class="sub">Belum ada pembacaan PII tercatat.</td></tr>'}</tbody>
        </table>
      </div>
    </section>`;
  }

  function renderConsentDelTab() {
    const reqRows = (state.deletionRequests || [])
      .map(
        (q) => `<tr>
          <td>#${q.request_id}</td>
          <td><code>${E(String(q.patient_uuid).slice(0, 8))}…</code></td>
          <td>${E(q.reason)}</td>
          <td>${E(q.requested_by)} (${E(q.requested_role)})</td>
          <td><strong>${E(q.status)}</strong>${q.approved_by ? `<br><span class="sub">Oleh: ${E(q.approved_by)}</span>` : ''}</td>
          <td>
            ${
              q.status === 'pending'
                ? `<button class="btn primary" data-sec="approve-del:${q.request_id}">Setujui & Anonimisasi</button>
                   <button class="btn" data-sec="reject-del:${q.request_id}">Tolak</button>`
                : '—'
            }
          </td>
        </tr>`
      )
      .join('');

    const patRows = (state.patients || [])
      .slice(0, 15)
      .map(
        (p) => `<tr>
          <td><code>${E(String(p.patient_uuid).slice(0, 8))}…</code></td>
          <td><strong>${E(p.full_name)}</strong></td>
          <td>${p.is_encrypted_at_rest ? '<span class="pill" style="background:#d9efec;color:#07504f">AES-256</span>' : (p.anonymized_at ? '<span class="pill" style="background:#eceff1;color:#455a64">Anonim</span>' : '—')}</td>
          <td>${E(p.consent_status)}<br><span class="sub">${E(p.consent_scope || '')}</span></td>
          <td>${E(p.retention_until || '—')}</td>
          <td>
            ${
              p.anonymized_at
                ? '<span class="sub">Sudah dianonimisasi</span>'
                : `<button class="btn" data-sec="req-del:${E(p.patient_uuid)}">Ajukan Anonimisasi</button>`
            }
          </td>
        </tr>`
      )
      .join('');

    return `<section class="card">
      <h3>Antrean Persetujuan Dua Orang (Anonimisasi / Penghapusan PII)</h3>
      <p class="sub">Sesuai prinsip UU PDP & kontrol empat mata: pemohon <strong>tidak dapat</strong> menyetujui permintaannya sendiri (diblokir di server & database).</p>
      <div style="overflow-x:auto">
        <table>
          <thead><tr><th>ID</th><th>Pasien UUID</th><th>Alasan</th><th>Pemohon</th><th>Status</th><th>Aksi (Orang Ke-2)</th></tr></thead>
          <tbody>${reqRows || '<tr><td colspan="6" class="sub">Belum ada permintaan anonimisasi.</td></tr>'}</tbody>
        </table>
      </div>
    </section>
    <section class="card">
      <h3>Persetujuan (Consent) & Retensi Data Identitas Pasien</h3>
      <p class="sub">Setiap pembacaan halaman ini dicatat otomatis sebagai <code>PII_READ</code> di log audit.</p>
      <div style="overflow-x:auto">
        <table>
          <thead><tr><th>UUID</th><th>Nama Pasien</th><th>Enkripsi</th><th>Status Consent</th><th>Retensi Hingga</th><th>Aksi</th></tr></thead>
          <tbody>${patRows || '<tr><td colspan="6" class="sub">Tidak ada data atau peran tidak diizinkan mengakses PII.</td></tr>'}</tbody>
        </table>
      </div>
    </section>`;
  }

  function renderSecurityView(uiRole) {
    const header = `<div class="head">
      <div>
        <h2>Keamanan & Kepatuhan (UU PDP)</h2>
        <p class="sub">Autentikasi sesi, TOTP MFA, enkripsi PII AES-256-GCM, tinjauan akses PII, dan anonimisasi persetujuan dua orang</p>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn ${state.subTab === 'auth' ? 'primary' : ''}" data-sec="tab:auth">1. Sesi & MFA</button>
        <button class="btn ${state.subTab === 'access_review' ? 'primary' : ''}" data-sec="tab:access_review">2. Tinjauan Akses PII</button>
        <button class="btn ${state.subTab === 'consent_del' ? 'primary' : ''}" data-sec="tab:consent_del">3. Consent & Anonimisasi</button>
      </div>
    </div>`;

    let body = '';
    if (state.subTab === 'access_review') body = renderAccessReviewTab();
    else if (state.subTab === 'consent_del') body = renderConsentDelTab();
    else body = renderAuthTab();

    return header + renderBanner() + body;
  }

  async function handleAction(actionStr, uiRole, onDraw) {
    clearFeedback();
    const parts = String(actionStr || '').split(':');
    const cmd = parts[0];
    const arg = parts.slice(1).join(':');

    try {
      if (cmd === 'tab') {
        state.subTab = arg || 'auth';
        await loadAll(uiRole);
      } else if (cmd === 'login') {
        const val = (id) => (document.getElementById(id) ? document.getElementById(id).value : '');
        const res = await apiFetch('/auth/login', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            username: val('sec_u'),
            password: val('sec_p'),
            totp_code: val('sec_totp') || undefined
          })
        });
        if (res.mfa_required) {
          state.mfaChallengeUser = res.username;
          state.notice = res.message;
        } else {
          state.mfaChallengeUser = '';
          state.notice = `Login berhasil sebagai ${res.user.display_name} (${res.user.role}).`;
          await loadAll(uiRole);
        }
      } else if (cmd === 'logout') {
        await apiFetch('/auth/logout', uiRole, { method: 'POST' });
        state.mfaSetup = null;
        state.notice = 'Sesi telah dicabut (logout berhasil).';
        await loadAll(uiRole);
      } else if (cmd === 'mfa-setup') {
        state.mfaSetup = await apiFetch('/auth/mfa/setup', uiRole, { method: 'POST' });
        state.notice = 'QR TOTP dibuat. Pindai dan masukkan kode 6 digit untuk mengaktifkan.';
      } else if (cmd === 'mfa-verify') {
        const code = document.getElementById('sec_mfa_verify') ? document.getElementById('sec_mfa_verify').value : '';
        await apiFetch('/auth/mfa/verify', uiRole, {
          method: 'POST',
          body: JSON.stringify({ totp_code: code })
        });
        state.mfaSetup = null;
        state.notice = 'MFA TOTP berhasil diaktifkan untuk akun Anda.';
        await loadAll(uiRole);
      } else if (cmd === 'req-del') {
        await apiFetch('/compliance/deletion-requests', uiRole, {
          method: 'POST',
          body: JSON.stringify({
            patient_uuid: arg,
            reason: 'Penarikan persetujuan / permintaan anonimisasi UU PDP'
          })
        });
        state.notice = 'Permintaan anonimisasi dibuat. Menunggu persetujuan orang kedua.';
        await loadAll(uiRole);
      } else if (cmd === 'approve-del' || cmd === 'reject-del') {
        const decision = cmd === 'approve-del' ? 'approve' : 'reject';
        await apiFetch('/compliance/deletion-requests/' + encodeURIComponent(arg) + '/decide', uiRole, {
          method: 'POST',
          body: JSON.stringify({ decision, decision_note: 'Diproses melalui panel Keamanan & Kepatuhan' })
        });
        state.notice =
          decision === 'approve'
            ? `Permintaan #${arg} disetujui dan data PII telah dianonimisasi.`
            : `Permintaan #${arg} ditolak.`;
        await loadAll(uiRole);
      }
    } catch (err) {
      state.error = err.message;
    }

    if (typeof onDraw === 'function') onDraw();
  }

  root.LimsSecurityUI = {
    loadAll,
    renderSecurityView,
    handleAction
  };
})(window);
