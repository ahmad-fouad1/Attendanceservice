import { randomBytes } from 'node:crypto';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';

const root = new URL('../', import.meta.url);
const template = await readFile(new URL('.env.example', root), 'utf8');
const development = template
  .replace(/^OIDC_CLIENT_SECRET=$/m, `OIDC_CLIENT_SECRET=${randomBytes(32).toString('base64url')}`)
  .replace(/^SESSION_ENCRYPTION_KEY=$/m, `SESSION_ENCRYPTION_KEY=${randomBytes(32).toString('base64')}`);
try {
  await writeFile(new URL('.env.development', root), development, { flag: 'wx', mode: 0o600 });
  console.log('Created .env.development: OIDC_CLIENT_SECRET, SESSION_ENCRYPTION_KEY.');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.log('.env.development already exists; not changed.');
}
try {
  await copyFile(new URL('.env.production.example', root), new URL('.env.production', root), constants.COPYFILE_EXCL);
  console.log('Created .env.production: OIDC_ISSUER, OIDC_CLIENT_SECRET, SESSION_ENCRYPTION_KEY require configuration.');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.log('.env.production already exists; not changed.');
}
