# Security, Key Management, OWASP Top 10 Review & UU PDP Technical Checklist

> **Disclaimer:** The UU PDP checklist in Section 4 is a **technical engineering checklist** for LIMS-Target and does **not** constitute legal advice. Have your institution's Data Protection Officer (DPO) or legal counsel review operational procedures, consent forms, and regulatory filings before production use with real patient data.

---

## 1. Linux VPS (Docker) Key Management & Encryption Architecture

### Encryption in Transit
- Terminate **TLS 1.2 / 1.3** at a reverse proxy (Nginx or Caddy with Let's Encrypt) in front of the Node.js container (`127.0.0.1:3000`). Never expose port `3000` or PostgreSQL port `5432` to the public internet.
- Set `NODE_ENV=production` so `server/security_middleware.js` emits `Strict-Transport-Security: max-age=31536000; includeSubDomains` and `server/app.js` sets the `Secure` attribute on `lims_session` cookies.
- Enable TLS on PostgreSQL if the database runs on a separate host (`sslmode=require`).

### Encryption at Rest (PII Envelope Encryption & KMS on Linux VPS)
- `patients_pii` stores sensitive identity fields (`full_name`, `date_of_birth`, `address`) encrypted with **AES-256-GCM** (`server/crypto_pii.js`) into `pii_encrypted_payload` (`v1:<iv>:<tag>:<ciphertext>`).
- **Recommended Linux VPS KMS setup (zero cloud lock-in):**
  1. Generate a 256-bit master key on the VPS:
     ```bash
     sudo install -d -m 700 /etc/lims-target
     openssl rand -hex 32 | sudo tee /etc/lims-target/pii.key >/dev/null
     sudo chmod 600 /etc/lims-target/pii.key
     ```
  2. Mount `/etc/lims-target/pii.key` read-only into the app container (or use Docker Secrets `/run/secrets/lims_pii_key` or systemd `LoadCredential`) and set `LIMS_PII_MASTER_KEY_FILE=/run/secrets/lims_pii_key`.
  3. **Back up the master key separately** from database backups (e.g., encrypted password manager / hardware vault). Never commit `.env` or `pii.key` to Git.
  4. **Key rotation:** Bump `LIMS_PII_KEY_VERSION=v2`, rotate key offline using a controlled re-encryption script, and verify decryptability before discarding `v1`.
  5. **Full-disk encryption:** Enable LUKS disk encryption on the VPS volume hosting PostgreSQL data and backup archives.

---

## 2. Scheduled Backups & Tested Restore (Linux VPS)

- Backup script: [`scripts/backup_db.sh`](../scripts/backup_db.sh) (produces `pg_dump --format=custom`, `chmod 600`, `.sha256` checksum, and 14-day local retention pruning).
- Restore script: [`scripts/restore_db.sh`](../scripts/restore_db.sh) (verifies SHA-256, restores into target DB with `--exit-on-error`, and prints table row counts).
- Recommended Linux VPS cron entry (daily at 02:00 WIB / 19:00 UTC, then replicate encrypted backups off-site via `rclone` or `rsync` over SSH):
  ```cron
  0 19 * * * cd /opt/lims-target && ./scripts/backup_db.sh /var/backups/lims-target >> /var/log/lims-backup.log 2>&1
  ```

---

## 3. OWASP Top 10 (2021) Security Review

| Category | Finding / Risk | Status & Mitigation in LIMS-Target |
|---|---|---|
| **A01: Broken Access Control** | Dev header role switcher (`x-lims-role`) could allow spoofing if left on in production. | **Fixed:** `ALLOW_HEADER_AUTH` is automatically disabled when `NODE_ENV=production`; server-side session tokens + RBAC enforced on every endpoint; researcher PII masking enforced server-side. |
| **A02: Cryptographic Failures** | Plaintext PII in DB backups or weak password hashing. | **Mitigated:** `scrypt` per-user salted password hashing (`N=16384`), AES-256-GCM encryption for `patients_pii` & TOTP secrets, SHA-256 hashed session tokens. *Residual:* Legacy plaintext columns remain for reversible migration compatibility; strip after production cutover if desired. |
| **A03: Injection** | SQL injection in dynamic master search / filters. | **Fixed:** 100% parameterized `$1..$N` queries via `pg`; strict allowlists for sort/column keys and enums. |
| **A04: Insecure Design** | Single-admin unilateral PII deletion or silent audit modification. | **Fixed:** DB-enforced two-person approval (`CHECK (approved_by <> requested_by)`) for anonymization; DB trigger `trg_audit_events_append_only` blocks `UPDATE`/`DELETE` on `audit_events`. |
| **A05: Security Misconfiguration** | Default Express `X-Powered-By`, missing CSP/frame/sniff headers. | **Fixed:** `app.disable('x-powered-by')` + `securityHeadersMiddleware` (`CSP`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`, `HSTS` in prod). |
| **A06: Vulnerable & Outdated Components** | Supply-chain risk from heavy npm dependency trees. | **Mitigated:** Minimal dependency footprint (5 direct runtime deps: `express`, `pg`, `dotenv`, `pdfkit`, `qrcode`; zero third-party crypto/auth/export libs). Run `npm audit` on CI/release. |
| **A07: Identification & Auth Failures** | Brute-force logins, weak passwords, missing MFA. | **Fixed:** 12+ char complexity policy, 5-attempt / 15-min lockout, sliding-window rate limiter on `/api/v1/auth/login`, `HttpOnly; SameSite=Lax` sessions, and built-in RFC 6238 TOTP MFA. |
| **A08: Software & Data Integrity Failures** | Tampered imports or overwritten SOPs. | **Fixed:** SHA-256 idempotency on result imports, preview-before-commit validation, DB trigger `trg_sop_versions_immutable` on SOP versions, SHA-256 checksums on DB backups. |
| **A09: Security Logging & Monitoring Failures** | Unlogged PII access or export exfiltration. | **Fixed:** Append-only `audit_events` logs `AUTH_LOGIN_*`, `AUTH_LOCKOUT`, `AUTH_MFA_*`, `PII_READ`, `PII_CONSENT_UPDATE`, `PII_ANONYMIZED`, `MASTER_EXPORT`, `SAMPLESHEET_EXPORT`. |
| **A10: Server-Side Request Forgery (SSRF)** | Outbound URL fetches from user input. | **Mitigated:** Server performs zero user-controlled outbound HTTP requests. |

---

## 4. Technical Privacy & Data-Protection Checklist (UU PDP — UU No. 27 Tahun 2022)

> **Not Legal Advice:** Technical control mapping only.

| UU PDP Principle / Obligation | Technical Control Implemented | Status |
|---|---|---|
| **Data Minimization & Purpose Limitation** (Pasal 16) | Identity data isolated in `patients_pii`; operational & research tables link only via `patient_uuid` / `sample_id` / `research_code`. | Implemented |
| **Lawful Basis & Consent Tracking** (Pasal 20–24) | `patients_pii` records `consent_status`, `consent_scope`, and `consent_recorded_at`; changes logged (`PII_CONSENT_UPDATE`). | Implemented |
| **Access Control & Confidentiality** (Pasal 35–39) | Only `admin` and `clinical_officer` can view PII; `researcher` sees `RES-####` only across UI, API, search (PII-oracle blocked), labels, exports, and audit logs. | Implemented |
| **Security Safeguards (Encryption & Auth)** (Pasal 35) | AES-256-GCM encryption at rest (`pii_encrypted_payload`), TLS in transit (Nginx/Caddy), `scrypt` passwords, TOTP MFA, rate limiting, and secure headers. | Implemented |
| **Accountability & Auditability** (Pasal 31, 47) | Every read of identity fields logs `PII_READ` to append-only `audit_events`; Admin **Access Review Report** (`/api/v1/compliance/access-review`) lists who has PII access and read counts. | Implemented |
| **Retention & Right to Erasure / Anonymization** (Pasal 8, 42–44) | `retention_until` field tracked; controlled anonymization requires **two-person approval** (`pii_deletion_requests`), clears PII while preserving pseudonymous research lineage, and logs `PII_ANONYMIZED`. | Implemented |
| **Availability & Resilience** (Pasal 35) | Automated `pg_dump` backups with SHA-256 verification and tested restore procedure (`scripts/backup_db.sh`, `scripts/restore_db.sh`). | Implemented & Tested |
