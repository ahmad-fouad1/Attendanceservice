import { createHash } from 'node:crypto';
import { createDatabase } from '../dist/src/database.js';
import { rebuildDailyAttendance } from '../dist/src/services/attendance-processing.service.js';

const attendanceDate = '2026-11-20';
const clockIn = `${attendanceDate}T09:00:00`;
const clockOut = `${attendanceDate}T17:00:00`;
const employeeCount = 100;
const firstEmployeeId = 1000;

function recordKey(record) {
  const fields = ['branchId', 'deviceId', 'deviceRecordUid', 'employeeId', 'occurredAtLocal', 'punch'];
  const material = Object.fromEntries(fields.sort().map((field) => [field, record[field]]));
  return createHash('sha256').update(JSON.stringify(material), 'utf8').digest('hex');
}

function branchConfig(branch) {
  return {
    id: branch.id,
    shift1OnDutyMinutes: branch.shift1OnDutyMinutes,
    shift1OffDutyMinutes: branch.shift1OffDutyMinutes,
    shift2OnDutyMinutes: branch.shift2OnDutyMinutes,
    shift2OffDutyMinutes: branch.shift2OffDutyMinutes,
    shift3OnDutyMinutes: branch.shift3OnDutyMinutes,
    shift3OffDutyMinutes: branch.shift3OffDutyMinutes,
  };
}

const database = createDatabase();
try {
  const branches = await database.branch.findMany({ orderBy: { id: 'asc' } });
  const summary = [];

  for (let branchIndex = 0; branchIndex < branches.length; branchIndex += 1) {
    const branch = branches[branchIndex];
    let device = await database.device.findFirst({
      where: { branchId: branch.id },
      orderBy: { createdAt: 'asc' },
    });

    if (!device) {
      const mockDeviceId = `MOCK-${branch.id.replace(/[^A-Za-z0-9-]/g, '-')}`.slice(0, 128);
      device = await database.device.create({
        data: {
          branchId: branch.id,
          id: mockDeviceId,
          model: 'Mock attendance device',
          ipAddress: '192.0.2.10',
        },
      });
    }

    const employeeIds = [];
    const records = [];
    for (let index = 0; index < employeeCount; index += 1) {
      const employeeId = String(firstEmployeeId + index);
      const employeeName = `Mock Employee ${employeeId}`;
      employeeIds.push(employeeId);

      for (const [punch, occurredAtLocal] of [[0, clockIn], [1, clockOut]]) {
        const baseRecord = {
          branchId: branch.id,
          deviceId: device.id,
          deviceRecordUid: 900000 + branchIndex * 1000 + index * 2 + punch,
          employeeId,
          employeeName,
          occurredAtLocal,
          punch,
        };
        records.push({
          recordKey: recordKey(baseRecord),
          ...baseRecord,
          schemaVersion: 1,
          deviceIp: device.ipAddress,
          deviceModel: device.model,
          sentAtUtc: new Date(),
        });
      }
    }

    await database.$transaction(async (transaction) => {
      for (const record of records) {
        await transaction.attendanceRecord.upsert({
          where: { recordKey: record.recordKey },
          create: record,
          update: {
            employeeName: record.employeeName,
            employeeId: record.employeeId,
            occurredAtLocal: record.occurredAtLocal,
            punch: record.punch,
            deviceRecordUid: record.deviceRecordUid,
            deviceIp: record.deviceIp,
            deviceModel: record.deviceModel,
          },
        });
      }
      await rebuildDailyAttendance(transaction, branchConfig(branch), [
        ...employeeIds,
      ], [attendanceDate]);
    }, { timeout: 30000 });

    summary.push({
      branchId: branch.id,
      deviceId: device.id,
      dailyRowsAdded: employeeCount,
      rawPunchesAdded: employeeCount * 2,
    });
  }

  console.log(JSON.stringify({ attendanceDate, rowsPerBranch: employeeCount, employeeIdRange: '1000-1099', branches: summary }));
} finally {
  await database.$disconnect();
}
