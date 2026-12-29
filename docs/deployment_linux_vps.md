# LIMS-Target — Linux VPS (Docker) Deployment, Upgrade & Rollback Runbook

> **Important:** This runbook documents how to deploy, upgrade, and roll back **LIMS-Target** on a Linux VPS. No deployment has been executed automatically.

---

## 1. Prerequisites (Ubuntu 24.04 LTS VPS)

- Docker Engine + Docker Compose plugin
- Node.js 22 LTS (or containerized Node 22 service)
- Nginx or Caddy reverse proxy with Let's Encrypt TLS certificate
- Firewall (`ufw`) allowing only ports `22`, `80`, and `443` — **never expose `3000` or `5432` publicly**

---

## 2. Initial Production Setup (Linux VPS)

### Step 1: Provision Master PII Encryption Key (Outside Repo & DB)
```bash
sudo install -d -m 700 /etc/lims-target
openssl rand -hex 32 | sudo tee /etc/lims-target/pii.key >/dev/null
sudo chmod 600 /etc/lims-target/pii.key
```
> **Back up `/etc/lims-target/pii.key` in an offline encrypted password manager/vault** separate from database backups.

### Step 2: Configure Production `.env`
```bash
cp .env.example .env
chmod 600 .env
```
Set these production values in `.env`:
- `NODE_ENV=production` (enables HSTS, `Secure` session cookies, and **disables dev header auth**)
- `ALLOW_HEADER_AUTH=false`
- `HOST=127.0.0.1`
- `PORT=3000`
- `LIMS_PII_MASTER_KEY_FILE=/etc/lims-target/pii.key` (unset `LIMS_PII_MASTER_KEY`)
- Strong unique `PGPASSWORD` and matching `DATABASE_URL`

### Step 3: Start PostgreSQL & Apply Migrations
```bash
docker compose up -d
npm ci --omit=dev
npm run migrate:up
npm run migrate:status
```
Do **not** run `npm run seed` in production (synthetic data only). Bootstrap the first real `admin` account via a controlled one-time script or `psql`, then immediately enroll **TOTP MFA**.

### Step 4: Reverse Proxy (TLS 1.2/1.3 via Nginx Example)
```nginx
server {
    listen 443 ssl http2;
    server_name lims.your-lab.example;

    ssl_certificate /etc/letsencrypt/live/lims.your-lab.example/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/lims.your-lab.example/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

### Step 5: Scheduled Daily Backups
```cron
# /etc/cron.d/lims-target-backup (02:00 WIB / 19:00 UTC daily)
0 19 * * * root cd /opt/lims-target && ./scripts/backup_db.sh /var/backups/lims-target >> /var/log/lims-backup.log 2>&1
```
Replicate `/var/backups/lims-target` off-site (encrypted) using `rclone` or `rsync` over SSH, and test `./scripts/restore_db.sh` monthly on a staging database.

---

## 3. Upgrade Procedure

1. **Take a verified pre-upgrade backup:**
   ```bash
   ./scripts/backup_db.sh /var/backups/lims-target
   ```
2. **Pull approved release tag/branch** and install dependencies:
   ```bash
   git fetch --tags && git checkout <approved-release-tag>
   npm ci --omit=dev
   ```
3. **Run pending migrations & verify status:**
   ```bash
   npm run migrate:up && npm run migrate:status
   ```
4. **Restart the app service** (`systemctl restart lims-target`) and verify health:
   ```bash
   curl -fsS http://127.0.0.1:3000/api/v1/health
   ```

---

## 4. Rollback Procedure

If an upgrade fails verification:
1. Stop the app service (`systemctl stop lims-target`).
2. Either revert the single newly applied migration:
   ```bash
   npm run migrate:down
   ```
   **OR** perform a full point-in-time restore from the pre-upgrade dump:
   ```bash
   ./scripts/restore_db.sh /var/backups/lims-target/<pre_upgrade>.dump lims_target
   ```
3. Check out the previous known-good Git tag, run `npm ci --omit=dev`, restart `lims-target`, and verify `/api/v1/health`.
