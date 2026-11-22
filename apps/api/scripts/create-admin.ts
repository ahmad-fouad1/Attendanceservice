/**
 * One-time administrator bootstrap. Creates an ACTIVE admin from supplied
 * credentials (ADMIN_NAME / ADMIN_PHONE / ADMIN_PASSWORD, optional ADMIN_EMAIL).
 * It never overwrites an existing account and never prints the password.
 */
import { randomUUID } from 'node:crypto';
import { createDatabase } from '../src/database.js';
import { hashPassword } from '../src/services/password.service.js';

class SeedError extends Error {}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value || value !== value.trim() || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new SeedError(`${name} is required and must not contain control characters or surrounding whitespace.`);
  }
  return value;
}

async function main(): Promise<void> {
  const name = requiredEnv('ADMIN_NAME');
  const phone = requiredEnv('ADMIN_PHONE');
  const password = requiredEnv('ADMIN_PASSWORD');
  if (name.length > 128) throw new SeedError('ADMIN_NAME must be at most 128 characters.');
  if (!/^0\d{10}$/.test(phone)) throw new SeedError('ADMIN_PHONE must be exactly 11 digits starting with 0.');
  if (password.length < 8 || password.length > 128) throw new SeedError('ADMIN_PASSWORD must be between 8 and 128 characters.');
  const email = process.env.ADMIN_EMAIL?.trim() ? process.env.ADMIN_EMAIL.trim() : null;

  const db = createDatabase();
  try {
    if (await db.admin.findUnique({ where: { phone } })) {
      throw new SeedError(`An admin with phone ${phone} already exists; no account was created or changed.`);
    }
    if (email && await db.admin.findUnique({ where: { email } })) {
      throw new SeedError(`An admin with email ${email} already exists; no account was created or changed.`);
    }
    const passwordHash = await hashPassword(password);
    const admin = await db.admin.create({
      data: { id: randomUUID(), name, phone, email, passwordHash, status: 'ACTIVE' },
    });
    console.log(`Created ACTIVE admin ${JSON.stringify(admin.name)} (${admin.phone}), id ${admin.id}.`);
  } finally {
    await db.$disconnect();
  }
}

try {
  await main();
} catch (error) {
  const detail = error instanceof SeedError
    ? error.message
    : `${error instanceof Error ? error.message : String(error)} (check that the database is migrated, available, and writable)`;
  console.error(`Admin seeding failed: ${detail}`);
  process.exitCode = 1;
}