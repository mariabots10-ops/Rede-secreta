import argon2 from 'argon2';
import { fileURLToPath } from 'node:url';
import { pool, tx } from './db.js';
import { audit } from './utils/audit.js';

// Cria o primeiro SUPER_ADMIN (ativo). A MFA tem de ser configurada no primeiro login.
export async function seedAdmin(username, password) {
  if (password.length < 12) throw new Error('Palavra-passe com menos de 12 caracteres');
  const hash = await argon2.hash(password, { type: argon2.argon2id });
  return tx(async (c) => {
    const { rows: [u] } = await c.query(
      "INSERT INTO users(username, password_hash, status) VALUES($1,$2,'ACTIVE') ON CONFLICT (username) DO NOTHING RETURNING id", [username, hash]);
    if (!u) return null;
    await c.query('INSERT INTO user_profiles(user_id, display_name) VALUES($1,$2)', [u.id, 'Administração']);
    await c.query("INSERT INTO user_roles(user_id, role_id) SELECT $1, id FROM roles WHERE name IN ('SUPER_ADMIN','MEMBER')", [u.id]);
    await audit(c, { actor: u.id, action: 'SEED_SUPER_ADMIN' });
    return u.id;
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { SEED_ADMIN_USERNAME: u, SEED_ADMIN_PASSWORD: p } = process.env;
  if (!u || !p) throw new Error('Defina SEED_ADMIN_USERNAME e SEED_ADMIN_PASSWORD');
  console.log((await seedAdmin(u.toLowerCase(), p)) ? 'SUPER_ADMIN criado' : 'Já existe');
  await pool.end();
}
