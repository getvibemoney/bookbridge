// Platform-agnostic SQL DbAdapter port & Cloudflare D1 implementation.
// Allows swapping D1 <-> Node.js SQLite / Postgres without touching business routes.

export interface DbRunResult {
  meta?: {
    changes?: number;
    last_row_id?: number;
  };
}

export interface DbQueryResult<T = Record<string, unknown>> {
  results?: T[];
}

export interface DbPreparedStatement {
  bind(...values: unknown[]): DbPreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<DbQueryResult<T>>;
  run(): Promise<DbRunResult>;
}

export interface DbAdapter {
  prepare(query: string): DbPreparedStatement;
  batch<T = unknown>(statements: DbPreparedStatement[]): Promise<T[]>;
}

export function createD1Adapter(d1: D1Database): DbAdapter {
  const rawStmtMap = new WeakMap<DbPreparedStatement, D1PreparedStatement>();
  const wrap = (stmt: D1PreparedStatement): DbPreparedStatement => {
    const wrapped: DbPreparedStatement = {
      bind(...values: unknown[]) {
        return wrap(stmt.bind(...values));
      },
      first<T = Record<string, unknown>>(colName?: string) {
        return colName ? stmt.first<T>(colName) : stmt.first<T>();
      },
      all<T = Record<string, unknown>>() {
        return stmt.all<T>();
      },
      run() {
        return stmt.run();
      },
    };
    rawStmtMap.set(wrapped, stmt);
    return wrapped;
  };
  return {
    prepare(query: string): DbPreparedStatement {
      return wrap(d1.prepare(query));
    },
    batch<T = unknown>(statements: DbPreparedStatement[]): Promise<T[]> {
      return d1.batch(
        statements.map((s) => rawStmtMap.get(s) ?? (s as unknown as D1PreparedStatement)),
      ) as unknown as Promise<T[]>;
    },
  };
}
