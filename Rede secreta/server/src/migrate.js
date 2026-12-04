import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, tx } from './db.js';
import { encryptProfileData, profileLookupHash } from './utils/profile-data.js';

async function backfillPrivateProfileData() {
  await tx(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(13371337)');
    const { rowCount: alreadyDone } = await c.query(
      "SELECT 1 FROM schema_migrations WHERE name = 'backfill_013_private_profile_data'",
    );
    if (alreadyDone) return;

    const { rows: profiles } = await c.query(
      `SELECT user_id, phone_e164, phone_e164_enc, phone_lookup_hash,
              email, email_enc, email_lookup_hash
         FROM user_profiles
        WHERE phone_e164 IS NOT NULL OR email IS NOT NULL
        FOR UPDATE`,
    );
    for (const profile of profiles) {
      await c.query(
        `UPDATE user_profiles
            SET phone_e164_enc = COALESCE(phone_e164_enc, $2),
                phone_lookup_hash = COALESCE(phone_lookup_hash, $3),
                phone_e164 = NULL,
                email_enc = COALESCE(email_enc, $4),
                email_lookup_hash = COALESCE(email_lookup_hash, $5),
                email = NULL
          WHERE user_id = $1`,
        [
          profile.user_id,
          encryptProfileData(profile.phone_e164),
          profileLookupHash('phone', profile.phone_e164),
          encryptProfileData(profile.email),
          profileLookupHash('email', profile.email),
        ],
      );
    }

    const { rows: applications } = await c.query(
      `SELECT id, phone_e164, phone_e164_enc, phone_lookup_hash
         FROM applications WHERE phone_e164 IS NOT NULL FOR UPDATE`,
    );
    for (const application of applications) {
      await c.query(
        `UPDATE applications
            SET phone_e164_enc = COALESCE(phone_e164_enc, $2),
                phone_lookup_hash = COALESCE(phone_lookup_hash, $3), phone_e164 = NULL
          WHERE id = $1`,
        [application.id, encryptProfileData(application.phone_e164), profileLookupHash('phone', application.phone_e164)],
      );
    }

    const { rows: invitations } = await c.query(
      `SELECT id, phone_e164, phone_e164_enc, phone_lookup_hash
         FROM invitations WHERE phone_e164 IS NOT NULL FOR UPDATE`,
    );
    for (const invitation of invitations) {
      await c.query(
        `UPDATE invitations
            SET phone_e164_enc = COALESCE(phone_e164_enc, $2),
                phone_lookup_hash = COALESCE(phone_lookup_hash, $3), phone_e164 = NULL
          WHERE id = $1`,
        [invitation.id, encryptProfileData(invitation.phone_e164), profileLookupHash('phone', invitation.phone_e164)],
      );
    }

    const { rows: verifications } = await c.query(
      `SELECT id, email, email_lookup_hash FROM email_verification_tokens
        WHERE email IS NOT NULL FOR UPDATE`,
    );
    for (const verification of verifications) {
      await c.query(
        `UPDATE email_verification_tokens SET email_lookup_hash = COALESCE(email_lookup_hash, $2), email = NULL WHERE id = $1`,
        [verification.id, profileLookupHash('email', verification.email)],
      );
    }
    await c.query("INSERT INTO schema_migrations(name) VALUES('backfill_013_private_profile_data') ON CONFLICT DO NOTHING");
  });
}

export async function migrate() {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../migrations');
  await pool.query('CREATE TABLE IF NOT EXISTS schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const done = new Set((await pool.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    if (done.has(f)) continue;
    await tx(async (c) => {
      await c.query(fs.readFileSync(path.join(dir, f), 'utf8'));
      await c.query('INSERT INTO schema_migrations(name) VALUES($1)', [f]);
    });
    console.log('migration aplicada:', f);
  }
  await backfillPrivateProfileData();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) { await migrate(); await pool.end(); }
