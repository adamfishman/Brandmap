import Database from 'better-sqlite3';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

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

  async batch<T>(statements: MockD1Statement[]): Promise<any[]> {
    return Promise.all(statements.map(s => s.all<T>()));
  }

  async dump(): Promise<ArrayBuffer> {
    throw new Error('dump() not supported in mock');
  }

  async exec(query: string): Promise<{ count: number; duration: number }> {
    this.db.exec(query);
    return { count: 1, duration: 0 };
  }
}

const DEFAULT_SCHEMA = fileURLToPath(new URL('../../schema.sql', import.meta.url));

// Parsing the schema per test adds up; build each schema once and clone its serialized image
const templates = new Map<string, Buffer>();

function template(schemaPath: string): Buffer {
  let image = templates.get(schemaPath);
  if (!image) {
    const db = new Database(':memory:');
    db.exec(readFileSync(schemaPath, 'utf-8'));
    image = db.serialize();
    db.close();
    templates.set(schemaPath, image);
  }
  return image;
}

export function makeD1(schemaPath = DEFAULT_SCHEMA): D1Database {
  const db = new Database(template(schemaPath));
  db.pragma('foreign_keys = ON');
  return new MockD1Database(db) as unknown as D1Database;
}
