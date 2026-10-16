import Database from 'better-sqlite3';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';

class MockD1Statement {
  private db: Database.Database;
  private sql: string;
  private _params: unknown[];

  constructor(db: Database.Database, sql: string, params: unknown[] = []) {
    this.db = db;
    this.sql = sql;
    this._params = params;
  }

  bind(...values: unknown[]): MockD1Statement {
    return new MockD1Statement(this.db, this.sql, values);
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const stmt = this.db.prepare(this.sql);
    const row = (stmt as any).get(...this._params) as T | undefined;
    if (row == null) return null;
    if (colName) return (row as any)[colName] as T;
    return row as T;
  }

  async all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: boolean; meta: any }> {
    const stmt = this.db.prepare(this.sql);
    const rows = (stmt as any).all(...this._params) as T[];
    return {
      results: rows,
      success: true,
      meta: {
        duration: 0,
        last_row_id: 0,
        changes: 0,
        rows_read: rows.length,
        rows_written: 0,
        size_after: 0,
        changed_db: false,
      },
    };
  }

  async run(): Promise<{ results: []; success: boolean; meta: any }> {
    const stmt = this.db.prepare(this.sql);
    const info = (stmt as any).run(...this._params);
    return {
      results: [],
      success: true,
      meta: {
        duration: 0,
        last_row_id: Number(info.lastInsertRowid),
        changes: info.changes,
        rows_read: 0,
        rows_written: info.changes,
        size_after: 0,
        changed_db: info.changes > 0,
      },
    };
  }

  // For batch(): synchronous so it can run inside a better-sqlite3 transaction
  runSync<T = Record<string, unknown>>(): { results: T[]; success: boolean; meta: any } {
    const stmt = this.db.prepare(this.sql);
    if (stmt.reader) {
      return { results: (stmt as any).all(...this._params) as T[], success: true, meta: { changes: 0 } };
    }
    const info = (stmt as any).run(...this._params);
    return { results: [], success: true, meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) } };
  }

  async raw<T extends unknown[] = unknown[]>(): Promise<T[]> {
    const stmt = this.db.prepare(this.sql).raw(true);
    return (stmt as any).all(...this._params) as T[];
  }
}

class MockD1Database {
  private db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
  }

  prepare(sql: string): MockD1Statement {
    return new MockD1Statement(this.db, sql);
  }

  // All or nothing, like D1. Statements that don't return rows (INSERT, UPDATE) go through run().
  async batch<T>(statements: MockD1Statement[]): Promise<any[]> {
    return this.db.transaction(() => statements.map(s => s.runSync<T>()))();
  }

  async dump(): Promise<ArrayBuffer> {
    throw new Error('dump() not supported in mock');
  }

  async exec(query: string): Promise<{ count: number; duration: number }> {
    this.db.exec(query);
    return { count: 1, duration: 0 };
  }
}

// Applies every migration in the directory in filename order, as wrangler does
export function makeD1(migrationsDir: string): D1Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
    db.exec(readFileSync(path.join(migrationsDir, file), 'utf-8'));
  }
  return new MockD1Database(db) as unknown as D1Database;
}
