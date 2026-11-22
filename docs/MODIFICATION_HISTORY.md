# Modification history

## 2026-11-21 — Attendance payload, shift processing, and branch statistics

### Changes

- Updated the agent/server attendance contract to keep `employeeId` and add `employeeName`.
- Removed the raw device `status`, `timeZone`, and `occurredAtUtc` fields from attendance records.
- Kept `occurredAtLocal` as the event timestamp needed for date, shift, and punch calculations.
- Added configurable three-shift defaults to each branch: `01:00–09:00`, `09:00–17:00`, and `17:00–01:00`.
- Added nullable, editable employee-to-branch shift assignments.
- Added normalized `DailyAttendance` rows for one employee/date/shift result.
- Added per-branch attendance statistics, including late employees for this and last month, on-time employees, absent employees, incomplete-shift employees, and overtime minutes.
- Added backend normalization for repeated punches, closest shift boundaries, out-of-shift attendance, incomplete punches, and daily overtime over eight hours.

### Why

The fingerprint device provides raw punches and employee profiles, while the server must apply branch shift rules and calculate the report fields before acknowledging the packet. The normalized daily table and branch statistics make the report stable and avoid treating repeated device events as separate daily attendance results.

### Scope

This entry records the database and backend contract changes made in this workspace. Raw attendance event rows remain idempotent through `recordKey`; calculated report rows are stored separately in `DailyAttendance`.

## 2026-11-21 — Development mock attendance dataset

### Changes

- Added a repeatable development seed script that creates 100 complete daily attendance rows per existing branch.
- Used four-digit mock employee IDs from `1000` through `1099`.
- Generated two raw punches per daily row: `09:00` Clock In and `17:00` Clock Out.
- Created a mock device only for an existing branch that had no registered device, so its attendance rows satisfy the device relationship.

### Why

The development frontend needs realistic branch and employee data for report and pagination testing without depending on a live fingerprint device.

## 2026-11-21 — Frontend time presentation and export layout

### Changes

- Kept stored and backend attendance timestamps in 24-hour local format.
- Changed frontend attendance display to 12-hour times with `AM`/`PM`.
- Separated the attendance date from Clock In and Clock Out times in the frontend table.
- Changed the downloaded CSV to the requested 13-column layout: Name, Date, Timetable, On duty, Off duty, Clock In, Clock Out, Late, Early, Absent, Work Time, Department, and ATT_Time.

### Why

The administrator needs a readable 12-hour presentation in the browser while preserving the existing 24-hour data contract in storage and the backend.

## 2026-11-21 — Attendance table layout and date display

### Changes

- Reorganized attendance rows into clearly separated employee, branch, date, shift, punch, work, and status cells.
- Paired Clock In and Clock Out in distinct labeled visual blocks.
- Changed attendance dates and the latest-record date summary to numeric day/month format without the year.

### Why

The report table should be easier to scan, with the date and each attendance measure visually distinct.

## 2026-11-22 — Frontend attendance duration units

### Changes

- Replaced the Arabic minutes label with `m` in the frontend.
- Formatted durations under one hour as minutes and longer durations as hours and minutes, for example `1 h 44 m`.
- Applied the duration format to Late, Early, Work Time, ATT Time, and overtime.

### Why

Long attendance durations are easier to read when the frontend presents hours and remaining minutes together.

## 2026-11-22 — Attendance schema cleanup and enum normalization

### Changes

- Removed the unused `Session` and `AuthTransaction` tables from the Prisma schema.
- Added nullable `department` to `Employee` and stored a department snapshot on `DailyAttendance`.
- Removed the duplicate `actualShiftNumber` field.
- Added `attTimeMinutes` to store the actual Clock In-to-Clock Out duration separately from credited Work Time.
- Replaced free-text attendance statuses with the nullable `AttendanceStatus` enum.
- Added `AdminStatus` and `PunchType` enums while keeping the device wire contract `punch=0` for Clock In and `punch=1` for Clock Out.
- Renamed branch statistics counters to monthly names and added `periodYear` and `periodMonth`.
- Kept shift numbers numeric and validated by application logic as values from 1 through 3.

### Why

The database needed to match the current attendance report contract, make status values consistent, preserve department and actual-duration snapshots, and make cached branch statistics self-describing across month changes.

## 2026-11-22 — Safe statistics-period upgrade

### Changes

- Made `BranchAttendanceStatistics.periodYear` and `periodMonth` nullable during the schema upgrade.
- Kept statistics refresh and rebuild operations writing the current reporting year and month.

### Why

The development Docker volume already contained statistics rows. Required columns without defaults could not be added to those rows by SQLite without resetting data, so the fields are nullable during upgrade to preserve existing attendance history.

## 2026-11-22 — Legacy enum value normalization

### Changes

- Added a development migration step that converts old attendance statuses to the new `AttendanceStatus` values.
- Converted legacy numeric punch values to `CLOCK_IN` and `CLOCK_OUT` before Prisma reads attendance records.
- Mapped the single invalid legacy punch value `4` to `CLOCK_OUT` based on its surrounding events.

### Why

Existing Docker attendance rows were written before the Prisma enums were introduced. Prisma rejected those old text/numeric values while loading the records endpoint, causing the frontend to display a generic request error.

## 2026-11-22 — ATT time as the only work-duration value

### Changes

- Removed `workTimeMinutes` from `DailyAttendance`, the API response, the frontend table, and CSV export.
- Kept only `attTimeMinutes`, calculated as `Clock Out - Clock In`.
- Set `attTimeMinutes` to `null` when Clock In or Clock Out is missing.
- Updated completion and overtime calculations to use ATT time.
- Backfilled ATT time for existing rows from their Clock In and Clock Out values.

### Why

The report should expose one duration value for actual attendance time and avoid maintaining a second work-duration value with overlapping meaning.

## 2026-11-22 — Development mock data cleanup

### Changes

- Removed 400 seeded raw punches for `Mock Employee 1000` through `Mock Employee 1099` on `2026-11-20`.
- Removed the 200 corresponding seeded daily attendance rows.
- Removed the seed-created `MOCK-BRANCH-02` device.
- Recalculated branch statistics from the remaining attendance data.

### Why

The development database no longer needs the generated mock attendance dataset. Real/test attendance rows and registered non-mock devices were preserved.

## 2026-11-22 — Attendance metrics cell layout

### Changes

- Redesigned the frontend `العمل والتأخير` column as a compact internal table.
- Displayed `ATT Time`, `Late`, and `Early` as aligned labeled rows.

### Why

The attendance metrics are easier to scan when each value has its own consistent row instead of being displayed as mixed inline text.
