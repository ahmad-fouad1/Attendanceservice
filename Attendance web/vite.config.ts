import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import { readEnvironment } from './config/environment.ts';

const root = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig(({ mode, command }) => {
  const env = loadEnv(mode, root, 'VITE_');
  // كل عمليات البناء تستخدم قواعد الإنتاج، حتى عند اختيار وضع مخصص.
  const config = readEnvironment(env, command === 'build' || mode === 'production', command === 'serve');
  return {
    root,
    server: { host: config.host, port: config.port, strictPort: true },
    build: { target: 'es2022', sourcemap: false },
  };
});
