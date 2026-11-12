import { createApp } from './app.js';
import { ConfigError, loadConfig } from './config.js';
import { createDatabase } from './database.js';
import { discoverOidc } from './services/oidc.service.js';

// Only classified, deliberately selected fields go to the logs; never provider errors or request queries.
const write = (stream: NodeJS.WriteStream, level: string) => (entry: unknown) => {
  const fields = typeof entry === 'object' && entry !== null ? entry : { message: String(entry) };
  stream.write(`${JSON.stringify({ time: new Date().toISOString(), level, ...fields })}\n`);
};
const logger = {
  info: write(process.stdout, 'info'),
  warn: write(process.stderr, 'warn'),
  error: write(process.stderr, 'error'),
};

async function main(): Promise<void> {
  const config = loadConfig();
  const oidc = await discoverOidc(config);
  const db = createDatabase(config.databaseUrl);
  try { await db.$connect(); }
  catch (error) { await db.$disconnect().catch(() => {}); throw error; }
  const server = createApp({ db, config, oidc, logger }).listen(config.port, config.host, () => {
    logger.info({ event: 'server_listening', host: config.host, port: config.port });
  });
  server.on('error', async (error: NodeJS.ErrnoException) => {
    logger.error({ event: 'server_listen_failed', code: error.code ?? 'UNKNOWN' });
    await db.$disconnect().catch(() => {});
    process.exitCode = 1;
  });
  let stopping = false;
  function stop(): void {
    if (stopping) return;
    stopping = true;
    server.close(async () => { await db.$disconnect().catch(() => {}); });
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

try { await main(); }
catch (error) {
  logger.error({ event: 'startup_failed', code: error instanceof ConfigError ? 'INVALID_CONFIG' : 'STARTUP_UNAVAILABLE',
    ...(error instanceof ConfigError ? { message: error.message } : {}) });
  process.exitCode = 1;
}
