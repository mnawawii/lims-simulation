#!/usr/bin/env node
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '..', 'migrations');

function listMigrationFiles(direction) {
  const suffix = `.${direction}.sql`;
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(suffix))
    .sort()
    .map((f) => ({
      id: f.slice(0, -suffix.length),
      filename: f,
      fullPath: path.join(MIGRATIONS_DIR, f)
    }));
}

async function ensureMigrationsTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      migration_id VARCHAR(128) PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

export async function runMigrations(direction = 'up', databaseUrl = process.env.DATABASE_URL) {
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required to run migrations.');
  }
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await ensureMigrationsTable(client);
    const { rows } = await client.query('SELECT migration_id, applied_at FROM schema_migrations ORDER BY migration_id');
    const applied = new Set(rows.map((r) => r.migration_id));

    if (direction === 'status') {
      return { applied: rows };
    }

    if (direction === 'up') {
      const files = listMigrationFiles('up');
      const executed = [];
      for (const m of files) {
        if (applied.has(m.id)) continue;
        const sql = fs.readFileSync(m.fullPath, 'utf8');
        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query('INSERT INTO schema_migrations (migration_id) VALUES ($1)', [m.id]);
          await client.query('COMMIT');
          executed.push(m.id);
        } catch (err) {
          await client.query('ROLLBACK');
          throw new Error(`Migration UP failed for ${m.id}: ${err.message}`);
        }
      }
      return { executed };
    }

    if (direction === 'down') {
      const files = listMigrationFiles('down').reverse();
      const reverted = [];
      for (const m of files) {
        if (!applied.has(m.id)) continue;
        const sql = fs.readFileSync(m.fullPath, 'utf8');
        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query('DELETE FROM schema_migrations WHERE migration_id = $1', [m.id]);
          await client.query('COMMIT');
          reverted.push(m.id);
        } catch (err) {
          await client.query('ROLLBACK');
          throw new Error(`Migration DOWN failed for ${m.id}: ${err.message}`);
        }
        // Revert one migration per `down` invocation unless --all is passed
        if (!process.argv.includes('--all')) break;
      }
      return { reverted };
    }

    throw new Error(`Unsupported migration command: "${direction}". Use up | down | status.`);
  } finally {
    await client.end();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2] || 'status';
  runMigrations(cmd)
    .then((res) => {
      console.log(JSON.stringify({ command: cmd, ...res }, null, 2));
    })
    .catch((err) => {
      console.error(err.message);
      process.exit(1);
    });
}
