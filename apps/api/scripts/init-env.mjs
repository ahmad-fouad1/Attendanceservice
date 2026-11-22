import { copyFile } from 'node:fs/promises';
import { constants } from 'node:fs';

const root = new URL('../', import.meta.url);
try {
  await copyFile(new URL('.env.example', root), new URL('.env.development', root), constants.COPYFILE_EXCL);
  console.log('Created .env.development from .env.example.');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.log('.env.development already exists; not changed.');
}
try {
  await copyFile(new URL('.env.production.example', root), new URL('.env.production', root), constants.COPYFILE_EXCL);
  console.log('Created .env.production from .env.production.example; set the public HTTPS FRONTEND_URL and API_BASE_URL.');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.log('.env.production already exists; not changed.');
}