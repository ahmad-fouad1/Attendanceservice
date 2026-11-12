import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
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
const commands = {
  generate: [[prisma, 'generate']],
  build: [[prisma, 'generate'], [tsc]],
  typecheck: [[prisma, 'generate'], [tsc, '--noEmit']],
  migrate: [[prisma, 'migrate', 'deploy']],
  provision: [[prisma, 'generate'], [tsc], [provision]],
  start: [[prisma, 'generate'], [tsc], [server]],
  dev: [[prisma, 'generate'], [tsc], ['--watch', server]],
};
if (!Object.hasOwn(commands, action)) {
  console.error('Unknown backend script action.');
  process.exit(1);
}
for (const args of commands[action]) {
  const child = spawn(process.execPath, [`--env-file=${envFile}`, ...args], {
    cwd: root, stdio: 'inherit', env: { ...process.env, ...fileEnvironment, NODE_ENV: environment },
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
