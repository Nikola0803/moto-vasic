// Thin compatibility layer — mirrors the supabase-js query builder interface
// but routes all calls through /api/db (Neon Postgres on Vercel)

type Filters = Record<string, unknown>;
type OrderOpt = { column: string; ascending: boolean };

class QueryBuilder {
  private _action: 'select' | 'insert' | 'update' | 'delete' = 'select';
  private _select = '*';
  private _filters: Filters = {};
  private _order?: OrderOpt;
  private _limit?: number;
  private _range?: [number, number];
  private _isSingle = false;
  private _isMaybe = false;
  private _insertData?: unknown;
  private _withCount = false;

  constructor(private _table: string) {}

  select(query = '*', opts?: { count?: string }) {
    this._select = query;
    if (opts?.count) this._withCount = true;
    return this;
  }

  eq(col: string, val: unknown)     { this._filters[col] = val; return this; }
  is(col: string, val: unknown)     { this._filters[`__is__${col}`] = val; return this; }
  neq(col: string, val: unknown)    { this._filters[`__neq__${col}`] = val; return this; }
  ilike(col: string, pat: string)   { this._filters[`__ilike__${col}`] = pat; return this; }

  order(col: string, opts?: { ascending?: boolean }) {
    this._order = { column: col, ascending: opts?.ascending ?? true };
    return this;
  }

  limit(n: number)              { this._limit = n; return this; }
  range(from: number, to: number) { this._range = [from, to]; return this; }
  single()      { this._isSingle = true; return this; }
  maybeSingle() { this._isMaybe = true; return this; }

  insert(data: unknown) {
    this._action = 'insert';
    this._insertData = data;
    return this;
  }

  // Returns a thenable so pages can await it directly
  then(onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
    return this._run().then(onFulfilled, onRejected);
  }

  catch(onRejected: (e: unknown) => unknown) {
    return this._run().catch(onRejected);
  }

  private async _run(): Promise<{ data: unknown; error: unknown; count?: number }> {
    try {
      const res = await fetch('/api/db', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: this._action,
          table: this._table,
          select: this._select,
          filters: this._filters,
          order: this._order,
          limit: this._limit,
          range: this._range,
          single: this._isSingle,
          maybeSingle: this._isMaybe,
          data: this._insertData,
          count: this._withCount,
        }),
      });
      return res.json();
    } catch (err) {
      return { data: null, error: { message: String(err) } };
    }
  }
}

export const supabase = {
  from: (table: string) => new QueryBuilder(table),
};
