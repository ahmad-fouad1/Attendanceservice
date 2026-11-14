/**
 * Branch-scoped authentication lookup. Raw API tokens are never stored in the database;
 * the SHA-256 digest is compared against Branch.apiTokenHash.
 */
import { createHash } from 'node:crypto';
import type { PrismaClient } from '#prisma-client';

export async function findBranchIdByToken(db: PrismaClient, token: string): Promise<string | undefined> {
  const apiTokenHash = createHash('sha256').update(token, 'utf8').digest('hex');
  const branch = await db.branch.findUnique({ where: { apiTokenHash }, select: { id: true } });
  return branch?.id;
}
