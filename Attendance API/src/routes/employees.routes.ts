/**
 * Employee display names for device employee ids.
 * Names are company-wide and independent from attendance rows: unknown ids keep
 * ingesting, and assigning or removing a name never touches attendance history.
 */
import express from 'express';
import type { RequestHandler, Router } from 'express';
import type { Employee, PrismaClient } from '#prisma-client';
import { RequestError } from '../errors.js';
import { authenticateAdmin } from '../services/admin-auth.service.js';
import { strictQuery } from './records.routes.js';

interface EmployeeNameView {
  employeeId: string;
  name: string;
  department: string | null;
  createdAt: string;
  updatedAt: string;
}

interface EmployeeView extends EmployeeNameView {
  recordCount: number;
  lastRecordLocal: string | null;
}

interface UnassignedEmployeeView {
  employeeId: string;
  recordCount: number;
  lastRecordLocal: string | null;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

function objectBody(value: unknown, allowed: readonly string[], required: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new RequestError(400, 'INVALID_PAYLOAD', 'The request body must be a JSON object.');
  }
  const body = value as Record<string, unknown>;
  if (required.some((key) => !Object.hasOwn(body, key)) || Object.keys(body).some((key) => !allowed.includes(key))) {
    throw new RequestError(400, 'INVALID_PAYLOAD', 'The request body contains missing or unknown fields.');
  }
  return body;
}

function text(value: unknown, label: string, limit: number): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value !== value.trim()
    || value.length > limit || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new RequestError(400, 'INVALID_PAYLOAD', `${label} must be a nonempty trimmed string of at most ${limit} characters without control characters.`);
  }
  return value;
}

function nameView(employee: Employee): EmployeeNameView {
  return {
    employeeId: employee.id,
    name: employee.name,
    department: employee.department,
    createdAt: employee.createdAt.toISOString(),
    updatedAt: employee.updatedAt.toISOString(),
  };
}

function lastLocal(value: string | null | undefined): string | null {
  return value ? value.slice(0, 10) : null;
}

export function createEmployeesRouter({ db }: { db: PrismaClient }): Router {
  const router = express.Router();
  const admin: RequestHandler = authenticateAdmin(db);
  const json = express.json({ limit: '16kb', strict: true });

  router.get('/employees', admin, async (_req, res) => {
    const [employees, stats] = await Promise.all([
      db.employee.findMany({
        orderBy: { createdAt: 'asc' },
        select: { id: true, name: true, department: true, createdAt: true, updatedAt: true },
      }),
      db.attendanceRecord.groupBy({
        by: ['employeeId'],
        _count: { _all: true },
        _max: { occurredAtLocal: true },
      }),
    ]);
    const statsById = new Map(stats.map((row) => [row.employeeId, row]));
    const views: EmployeeView[] = employees.map((employee) => {
      const stat = statsById.get(employee.id);
      return {
        ...nameView(employee),
        recordCount: stat?._count._all ?? 0,
        lastRecordLocal: lastLocal(stat?._max.occurredAtLocal),
      };
    });
    res.json({ ok: true, employees: views });
  });

  // Employee ids are free text, so "unassigned" is discovered from attendance rows
  // rather than requiring a separate registration step.
  router.get('/employees/unassigned', admin, async (_req, res) => {
    const [stats, named] = await Promise.all([
      db.attendanceRecord.groupBy({
        by: ['employeeId'],
        _count: { _all: true },
        _max: { occurredAtLocal: true },
      }),
      db.employee.findMany({ select: { id: true } }),
    ]);
    const namedIds = new Set(named.map((employee) => employee.id));
    const views: UnassignedEmployeeView[] = stats
      .filter((row) => !namedIds.has(row.employeeId))
      .map((row) => ({
        employeeId: row.employeeId,
        recordCount: row._count._all,
        lastRecordLocal: lastLocal(row._max.occurredAtLocal),
      }))
      .sort((a, b) => (b.lastRecordLocal ?? '').localeCompare(a.lastRecordLocal ?? '')
        || a.employeeId.localeCompare(b.employeeId));
    res.json({ ok: true, employees: views });
  });

  router.put('/employees', admin, json, async (req, res) => {
    const body = objectBody(req.body, ['employeeId', 'name', 'department'], ['employeeId', 'name']);
    const employeeId = text(body.employeeId, 'employeeId', 128);
    const name = text(body.name, 'name', 128);
    const hasDepartment = Object.hasOwn(body, 'department');
    const department = hasDepartment
      ? body.department === null ? null : text(body.department, 'department', 128)
      : undefined;
    const employeeData = hasDepartment ? { name, department: department ?? null } : { name };
    const existing = await db.employee.findUnique({ where: { id: employeeId }, select: { id: true } });
    let employee: Employee;
    if (existing) {
      employee = await db.employee.update({ where: { id: employeeId }, data: employeeData });
    } else {
      try {
        employee = await db.employee.create({ data: { id: employeeId, name, department: department ?? null } });
      } catch (error) {
        if (errorCode(error) !== 'P2002') throw error;
        employee = await db.employee.update({ where: { id: employeeId }, data: employeeData });
      }
    }
    res.status(existing ? 200 : 201).json({ ok: true, employee: nameView(employee) });
  });

  router.delete('/employees', admin, async (req, res) => {
    const query = strictQuery(req.originalUrl, ['employeeId']);
    const employeeId = text(query.get('employeeId'), 'employeeId', 128);
    try {
      await db.employee.delete({ where: { id: employeeId } });
    } catch (error) {
      if (errorCode(error) === 'P2025') {
        throw new RequestError(404, 'EMPLOYEE_NOT_FOUND', 'No name is assigned to this employee id.');
      }
      throw error;
    }
    res.json({ ok: true });
  });

  return router;
}
