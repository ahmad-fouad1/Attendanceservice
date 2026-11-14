/**
 * Runtime validation for the wire contract shared with windows-service/agent.py.
 * Keep field names and record-key canonicalization compatible with the Python producer.
 */
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { RequestError } from '../errors.js';

export interface AttendanceInput {
  recordKey: string;
  branchId: string;
  deviceId: string;
  deviceRecordUid: number;
  employeeId: string;
  occurredAtUtc: string;
  status: number;
  punch: number;
  occurredAtLocal: string;
  timeZone: string;
}

export interface IngestPayload {
  schemaVersion: 1;
  branchId: string;
  deviceId: string;
  deviceIp: string;
  deviceModel: string;
  sentAtUtc: string;
  records: AttendanceInput[];
}

function invalid(message: string): never {
  throw new RequestError(400, 'INVALID_PAYLOAD', message);
}

function fields<const Keys extends readonly string[]>(value: unknown, expected: Keys, label: string): asserts value is Record<Keys[number], unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalid(`${label} must be an object.`);
  }
  if (expected.some((key) => !Object.hasOwn(value, key)) || Object.keys(value).some((key) => !expected.includes(key))) {
    invalid(`${label} contains missing or unknown fields.`);
  }
}

function text(value: unknown, limit: number, label: string): asserts value is string {
  if (typeof value !== 'string' || !value.isWellFormed() || value.trim().length === 0 || value.length > limit) {
    invalid(`${label} must be a nonempty Unicode string of at most ${limit} characters.`);
  }
}

function timestamp(value: unknown, label: string, local = false): asserts value is string {
  if (typeof value !== 'string') invalid(`${label} must be an ISO timestamp.`);
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})?$/.exec(value);
  if (!match || (!local && match[3] !== 'Z') || Number(value.slice(0, 4)) === 0) {
    invalid(`${label} must be a valid ${local ? 'local ISO' : 'UTC ISO'} timestamp.`);
  }
  const wallTime = new Date(`${match[1]}.${(match[2] ?? '').padEnd(3, '0')}Z`);
  if (!Number.isFinite(wallTime.getTime()) || wallTime.toISOString().slice(0, 19) !== match[1]) {
    invalid(`${label} contains an invalid calendar date or time.`);
  }
  if (match[3] && match[3] !== 'Z' && (Number(match[3].slice(1, 3)) > 23 || Number(match[3].slice(4)) > 59)) {
    invalid(`${label} contains an invalid UTC offset.`);
  }
}

function integer(value: unknown, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 2147483647) {
    invalid(`${label} must be a nonnegative 32-bit integer.`);
  }
}

function recordKey(record: AttendanceInput): string {
  const keys: (keyof AttendanceInput)[] = ['branchId', 'deviceId', 'deviceRecordUid', 'employeeId', 'occurredAtUtc', 'status', 'punch'];
  const material = Object.fromEntries(keys.sort().map((key) => [key, record[key]]));
  // Python json.dumps defaults to ensure_ascii=True, including DEL and UTF-16 surrogate pairs.
  const canonical = JSON.stringify(material).replace(/[\u007f-\uffff]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function validatePayload(body: unknown): IngestPayload {
  fields(body, ['schemaVersion', 'branchId', 'deviceId', 'deviceIp', 'deviceModel', 'sentAtUtc', 'records'], 'body');
  if (body.schemaVersion !== 1) invalid('schemaVersion must be 1.');
  text(body.branchId, 128, 'branchId');
  text(body.deviceId, 128, 'deviceId');
  text(body.deviceModel, 128, 'deviceModel');
  if (typeof body.deviceIp !== 'string' || !isIP(body.deviceIp)) invalid('deviceIp must be an IPv4 or IPv6 address.');
  timestamp(body.sentAtUtc, 'sentAtUtc');
  if (!Array.isArray(body.records) || body.records.length < 1 || body.records.length > 500) {
    invalid('records must contain between 1 and 500 records.');
  }

  const inputRecords: unknown[] = body.records;
  const records: AttendanceInput[] = [];
  const checkedZones = new Set<string>();
  for (const [index, record] of inputRecords.entries()) {
    const label = `records[${index}]`;
    fields(record, ['recordKey', 'branchId', 'deviceId', 'deviceRecordUid', 'employeeId', 'occurredAtUtc', 'status', 'punch', 'occurredAtLocal', 'timeZone'], label);
    text(record.branchId, 128, `${label}.branchId`);
    text(record.deviceId, 128, `${label}.deviceId`);
    if (record.branchId !== body.branchId || record.deviceId !== body.deviceId) {
      throw new RequestError(403, 'UNAUTHORIZED_DEVICE', 'Record branch/device identifiers must match the request.');
    }
    text(record.employeeId, 128, `${label}.employeeId`);
    integer(record.deviceRecordUid, `${label}.deviceRecordUid`);
    integer(record.status, `${label}.status`);
    integer(record.punch, `${label}.punch`);
    timestamp(record.occurredAtUtc, `${label}.occurredAtUtc`);
    timestamp(record.occurredAtLocal, `${label}.occurredAtLocal`, true);
    text(record.timeZone, 64, `${label}.timeZone`);
    if (!checkedZones.has(record.timeZone)) {
      if (!/^[A-Za-z][A-Za-z0-9_+./-]*$/.test(record.timeZone)) invalid(`${label}.timeZone must be an IANA timezone.`);
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: record.timeZone });
      } catch {
        invalid(`${label}.timeZone must be an IANA timezone.`);
      }
      checkedZones.add(record.timeZone);
    }
    if (typeof record.recordKey !== 'string' || !/^[a-f0-9]{64}$/.test(record.recordKey)) {
      invalid(`${label}.recordKey does not match the attendance data.`);
    }
    const validated: AttendanceInput = {
      recordKey: record.recordKey,
      branchId: record.branchId,
      deviceId: record.deviceId,
      deviceRecordUid: record.deviceRecordUid,
      employeeId: record.employeeId,
      occurredAtUtc: record.occurredAtUtc,
      status: record.status,
      punch: record.punch,
      occurredAtLocal: record.occurredAtLocal,
      timeZone: record.timeZone,
    };
    if (validated.recordKey !== recordKey(validated)) {
      invalid(`${label}.recordKey does not match the attendance data.`);
    }
    records.push(validated);
  }
  return {
    schemaVersion: body.schemaVersion,
    branchId: body.branchId,
    deviceId: body.deviceId,
    deviceIp: body.deviceIp,
    deviceModel: body.deviceModel,
    sentAtUtc: body.sentAtUtc,
    records,
  };
}
