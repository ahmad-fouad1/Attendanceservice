/**
 * One-time branch/device provisioning.
 * This script initializes the Windows service's config.json token and stores only its
 * hash in the API database; it deliberately does not reactivate an existing device.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { open, readFile, rename, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { PrismaClient } from '#prisma-client';
import { createDatabase } from '../src/database.js';

// Compiled scripts live in api/dist/scripts; the agent configuration is a sibling at the repository root.
const configPath = fileURLToPath(new URL('../../../../agents/attendance-agent/config.json', import.meta.url));
const branchPlaceholder = 'REPLACE_WITH_BRANCH_ID';
const tokenPlaceholder = 'REPLACE_WITH_BRANCH_SPECIFIC_LONG_RANDOM_TOKEN';

type TokenConfig =
  | { initializeToken: true; token: undefined }
  | { initializeToken: false; token: string };

type ValidatedConfig = TokenConfig & {
  branchId: string;
  initializeBranch: boolean;
  deviceId: string;
  deviceModel: string;
  deviceIp: string;
};

class ProvisionError extends Error {}

function assertConfigObject(config: unknown): asserts config is Record<string, unknown> {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new ProvisionError('config.json must contain a JSON object.');
  }
}

function requiredString(config: Record<string, unknown>, key: string, limit: number = 128): string {
  const value = config[key];
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > limit ||
    value !== value.trim() ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new ProvisionError(`config.json ${key} must be a nonempty string of at most ${limit} characters without surrounding whitespace or control characters.`);
  }
  if (/^REPLACE(?:_|$)/iu.test(value)) {
    throw new ProvisionError(`config.json ${key} contains an unrecognized or unresolved placeholder.`);
  }
  return value;
}

function validateConfig(config: Record<string, unknown>): ValidatedConfig {
  const initializeBranch = config.branch_id === branchPlaceholder;
  const initializeToken = !Object.hasOwn(config, 'api_token') || config.api_token === tokenPlaceholder;
  const branchId = initializeBranch ? 'branch-local' : requiredString(config, 'branch_id');
  const credentials: TokenConfig = initializeToken
    ? { initializeToken, token: undefined }
    : { initializeToken, token: requiredString(config, 'api_token', 512) };
  const { token } = credentials;

  if (token !== undefined && /\s/u.test(token)) {
    throw new ProvisionError('config.json api_token must not contain whitespace.');
  }
  if (initializeBranch && !initializeToken) {
    throw new ProvisionError('config.json has a configured api_token but no explicit branch identity. Set its intended branch_id before provisioning.');
  }

  const deviceId = requiredString(config, 'device_id');
  const deviceModel = requiredString(config, 'device_model');
  const deviceIp = requiredString(config, 'device_ip');
  if (isIP(deviceIp) === 0) {
    throw new ProvisionError('config.json device_ip must be a valid IP address.');
  }

  return { branchId, ...credentials, initializeBranch, deviceId, deviceModel, deviceIp };
}

async function persistConfig(originalText: string, config: Record<string, unknown>): Promise<void> {
  const temporaryPath = `${configPath}.${process.pid}.${randomUUID()}.tmp`;
  let handle: FileHandle | undefined;
  let temporaryCreated = false;

  try {
    handle = await open(temporaryPath, 'wx');
    temporaryCreated = true;
    await handle.writeFile(`${JSON.stringify(config, null, 2)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;

    if (await readFile(configPath, 'utf8') !== originalText) {
      throw new ProvisionError('config.json changed during provisioning; its current contents were not overwritten. Review it and retry.');
    }
    await rename(temporaryPath, configPath);
    temporaryCreated = false;
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
    }
    if (temporaryCreated) {
      try {
        await unlink(temporaryPath);
      } catch (error: unknown) {
        if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'ENOENT') {
          console.error(`Could not remove temporary configuration file ${JSON.stringify(temporaryPath)}. Delete it before retrying.`);
        }
      }
    }
  }
}

async function provision(): Promise<void> {
  let database: PrismaClient | undefined;
  let configPersisted = false;
  let step = 'reading config.json';

  try {
    const originalText = await readFile(configPath, 'utf8');
    let config: unknown;
    try {
      config = JSON.parse(originalText);
    } catch {
      throw new ProvisionError('config.json is not valid JSON.');
    }

    assertConfigObject(config);
    const { branchId, token, initializeBranch, initializeToken, deviceId, deviceModel, deviceIp } = validateConfig(config);
    step = 'opening the database';
    database = await createDatabase();

    step = 'checking database credentials';
    await database.$transaction(async (transaction) => {
      const branch = await transaction.branch.findUnique({
        where: { id: branchId },
        select: { id: true, apiTokenHash: true },
      });

      if (branch && initializeToken) {
        throw new ProvisionError(`Branch ${JSON.stringify(branchId)} already exists, but config.json api_token is missing or a placeholder. Restore its matching token; existing database credentials will not be rotated.`);
      }

      const apiToken = initializeToken ? randomBytes(32).toString('base64url') : token;
      const apiTokenHash = createHash('sha256').update(apiToken, 'utf8').digest('hex');
      if (branch && branch.apiTokenHash !== apiTokenHash) {
        throw new ProvisionError(`Branch ${JSON.stringify(branchId)} has credentials that disagree with config.json api_token. Neither was changed. Restore the matching configuration before retrying.`);
      }

      const tokenOwner = await transaction.branch.findUnique({
        where: { apiTokenHash },
        select: { id: true },
      });
      if (tokenOwner && tokenOwner.id !== branchId) {
        throw new ProvisionError(`The configured credentials belong to another database branch, not ${JSON.stringify(branchId)}. Neither database credentials nor config.json were changed.`);
      }

      if (initializeBranch || initializeToken) {
        step = 'saving config.json';
        await persistConfig(originalText, { ...config, branch_id: branchId, api_token: apiToken });
        configPersisted = true;
      }

      step = 'writing the branch and device transaction';
      if (!branch) {
        await transaction.branch.create({
          data: { id: branchId, name: 'Local branch', apiTokenHash },
        });
      }
      const now = new Date();
      await transaction.branchAttendanceStatistics.upsert({
        where: { branchId },
        create: { branchId, periodYear: now.getUTCFullYear(), periodMonth: now.getUTCMonth() + 1 },
        update: {},
      });
      const existingDevice = await transaction.device.findUnique({
        where: { branchId },
        select: { id: true },
      });
      if (existingDevice && existingDevice.id !== deviceId) {
        throw new ProvisionError(`Branch ${JSON.stringify(branchId)} already has device ${JSON.stringify(existingDevice.id)}; one branch cannot have multiple devices.`);
      }
      await transaction.device.upsert({
        where: { branchId },
        create: { branchId, id: deviceId, model: deviceModel, ipAddress: deviceIp },
        update: { model: deviceModel, ipAddress: deviceIp },
      });
      step = 'committing the database transaction';
    }, { timeout: 15000 });

    console.log(`Provisioned branch ${JSON.stringify(branchId)} and device ${JSON.stringify(deviceId)}.`);
  } catch (error: unknown) {
    const message = error instanceof ProvisionError
      ? error.message
      : `Failed while ${step}. Check config.json access and that the database is migrated, available, and writable.`;
    console.error(`Provisioning failed: ${message}`);
    if (configPersisted) {
      console.error('config.json retains the chosen credentials. Resolve the failure and rerun without resetting branch_id or api_token.');
    }
    process.exitCode = 1;
  } finally {
    if (database) {
      try {
        await database.$disconnect();
      } catch {
        console.error('Failed to close the database connection.');
        process.exitCode = 1;
      }
    }
  }
}

await provision();
