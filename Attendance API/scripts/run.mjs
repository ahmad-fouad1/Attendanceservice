import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const [action, requestedEnvironment] = process.argv.slice(2);
const environment = requestedEnvironment ?? process.env.NODE_ENV ?? 'development';
if (!['development', 'production'].includes(environment)) {
  console.error('NODE_ENV must be development or production.');
  process.exit(1);
}
const envFile = fileURLToPath(new URL(`../.env.${environment}`, import.meta.url));
let fileEnvironment;
try {
  fileEnvironment = parseEnv(readFileSync(envFile, 'utf8'));
  if (fileEnvironment.NODE_ENV !== environment) throw new Error();
} catch {
  console.error(`.env.${environment} must exist and declare the matching NODE_ENV.`);
  process.exit(1);
}
const prisma = fileURLToPath(new URL('../node_modules/prisma/build/index.js', import.meta.url));
const tsc = fileURLToPath(new URL('../node_modules/typescript/lib/tsc.js', import.meta.url));
const server = fileURLToPath(new URL('../dist/src/server.js', import.meta.url));
const provision = fileURLToPath(new URL('../dist/scripts/provision.js', import.meta.url));
const createAdmin = fileURLToPath(new URL('../dist/scripts/create-admin.js', import.meta.url));
const normalizeLegacyEnums = fileURLToPath(new URL('../scripts/normalize-legacy-enums.mjs', import.meta.url));
// Prisma Studio 7 rejects the relative `file:./...` form, so pass it an absolute file:/// URL.
const databaseUrl = fileEnvironment.DATABASE_URL ?? '';
if (action === 'studio' && !databaseUrl.startsWith('file:')) {
  console.error('db:studio requires a SQLite DATABASE_URL (file:...).');
  process.exit(1);
}
const studioUrl = `file:///${resolve(root, databaseUrl.replace(/^file:/, '')).replace(/\\/g, '/')}`;
const studioProxy = fileURLToPath(new URL('./studio-proxy.mjs', import.meta.url));
const node = (...args) => [process.execPath, args];
const docker = (...args) => ['docker', args];
const commands = {
  generate: [node(prisma, 'generate')],
  build: [node(prisma, 'generate'), node(tsc)],
  typecheck: [node(prisma, 'generate'), node(tsc, '--noEmit')],
  migrate: [
    node(prisma, 'db', 'push', ...(environment === 'development' ? ['--accept-data-loss'] : [])),
    ...(environment === 'development' ? [node(normalizeLegacyEnums)] : []),
  ],
  provision: [node(prisma, 'generate'), node(tsc), node(provision)],
  'create-admin': [node(prisma, 'generate'), node(tsc), node(createAdmin)],
  studio: [node(prisma, 'studio', '--port', '5555')],
  // Prisma Studio binds loopback inside its container, so the proxy republishes it on 5556
  // while keeping Studio's own port (the one it validates Origin against) as 5556.
  'studio:docker': [docker(
    'run', '--rm', '--name', 'attendance-studio',
    '-e', 'DATABASE_URL=file:///data/attendance.db',
    '-e', 'STUDIO_PORT=5556', '-e', 'STUDIO_PROXY_PORT=5555',
    '-v', 'attendance-dev-data:/data',
    '-v', `${studioProxy}:/app/scripts/studio-proxy.mjs:ro`,
    '-p', '127.0.0.1:5556:5555',
    'attendance-api-jobs:dev',
    'sh', '-c', 'node_modules/.bin/prisma studio --port 5556 --browser none & node scripts/studio-proxy.mjs',
  )],
  start: [node(prisma, 'generate'), node(tsc), node(server)],
  dev: [node(prisma, 'generate'), node(tsc), node('--watch', server)],
};
const commandEnvironment = { ...process.env, ...fileEnvironment, NODE_ENV: environment };
if (action === 'studio') commandEnvironment.DATABASE_URL = studioUrl;
if (!Object.hasOwn(commands, action)) {
  console.error('Unknown backend script action.');
  process.exit(1);
}
for (const [file, args] of commands[action]) {
  const child = spawn(file, file === process.execPath ? [`--env-file=${envFile}`, ...args] : args, {
    cwd: root, stdio: 'inherit', env: commandEnvironment,
  });
  const stop = (signal) => child.kill(signal);
  const interrupt = () => stop('SIGINT');
  const terminate = () => stop('SIGTERM');
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  const code = await new Promise((resolve) => {
    child.once('error', () => resolve(1));
    child.once('exit', (status) => resolve(status ?? 1));
  });
  process.removeListener('SIGINT', interrupt);
  process.removeListener('SIGTERM', terminate);
  if (code) process.exit(code);
}
