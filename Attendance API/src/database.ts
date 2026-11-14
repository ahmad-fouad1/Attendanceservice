import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { PrismaClient } from '#prisma-client';

export function createDatabase(url: string = process.env.DATABASE_URL ?? ''): PrismaClient {
  if (!url.startsWith('file:') || url.length <= 5) throw new Error('DATABASE_URL must be a SQLite file: URL.');
  return new PrismaClient({
    adapter: new PrismaBetterSqlite3({ url, timeout: 5000 }),
  });
}
