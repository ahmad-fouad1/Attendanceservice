/**
 * Converts values written before AttendanceStatus/PunchType became Prisma enums.
 * This is intentionally limited to the development database migration path.
 */
import Database from 'better-sqlite3';
import { resolve } from 'node:path';

const databaseUrl = process.env.DATABASE_URL ?? '';
if (!databaseUrl.startsWith('file:')) throw new Error('DATABASE_URL must be a SQLite file: URL.');

const databaseFile = databaseUrl.startsWith('file:/')
  ? new URL(databaseUrl).pathname
  : resolve(process.cwd(), databaseUrl.slice('file:'.length));
const db = new Database(databaseFile);

function localMinute(value) {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/.exec(value);
  if (!match) throw new Error(`Invalid local attendance timestamp: ${value}`);
  return Date.parse(`${match[1]}T${match[2]}:${match[3]}:00Z`) / 60_000;
}

try {
  const normalize = db.transaction(() => {
    db.prepare("UPDATE DailyAttendance SET attStatus = 'COMPLETE_SHIFT' WHERE attStatus = 'complete_shift'").run();
    db.prepare("UPDATE DailyAttendance SET attStatus = 'NOT_COMPLETE_SHIFT' WHERE attStatus = 'not_complete_shift'").run();
    db.prepare("UPDATE DailyAttendance SET attStatus = 'COMPLETE_SHIFT' WHERE attStatus = 'Over_Time'").run();

    db.prepare("UPDATE AttendanceRecord SET punch = 'CLOCK_IN' WHERE CAST(punch AS TEXT) = '0'").run();
    db.prepare("UPDATE AttendanceRecord SET punch = 'CLOCK_OUT' WHERE CAST(punch AS TEXT) IN ('1', '4')").run();

    db.prepare('UPDATE DailyAttendance SET attTimeMinutes = NULL WHERE clockIn IS NULL OR clockOut IS NULL').run();
    const rows = db.prepare(
      'SELECT id, clockIn, clockOut FROM DailyAttendance WHERE clockIn IS NOT NULL AND clockOut IS NOT NULL',
    ).all();
    const updateAttTime = db.prepare('UPDATE DailyAttendance SET attTimeMinutes = ? WHERE id = ?');
    for (const row of rows) updateAttTime.run(Math.max(0, localMinute(row.clockOut) - localMinute(row.clockIn)), row.id);

    const invalidStatuses = db.prepare(
      "SELECT attStatus, COUNT(*) AS count FROM DailyAttendance WHERE attStatus IS NOT NULL AND attStatus NOT IN ('ABSENT', 'OUT_OF_SHIFT', 'NOT_COMPLETE_SHIFT', 'COMPLETE_SHIFT') GROUP BY attStatus",
    ).all();
    const invalidPunches = db.prepare(
      "SELECT CAST(punch AS TEXT) AS punch, COUNT(*) AS count FROM AttendanceRecord WHERE CAST(punch AS TEXT) NOT IN ('CLOCK_IN', 'CLOCK_OUT') GROUP BY CAST(punch AS TEXT)",
    ).all();
    if (invalidStatuses.length || invalidPunches.length) {
      throw new Error(`Unrecognized legacy enum values: ${JSON.stringify({ invalidStatuses, invalidPunches })}`);
    }
  });
  normalize();
  console.log('Legacy attendance enum values normalized.');
} finally {
  db.close();
}
