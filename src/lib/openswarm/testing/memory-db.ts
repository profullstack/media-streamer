/**
 * An in-memory stand-in for the Supabase client, for tests of the hub.
 *
 * The hub's decisions live in service.ts and are written against the query
 * builder (`from().select().eq()...`). Faking each hub function would test the
 * fake, so this fakes the builder instead and lets the real functions run:
 * the same filters, the same unique indexes the migrations declare (they are
 * what makes a replayed webhook or a repeated proof a no-op), and the same
 * `{ data, error }` answers. Only what the hub uses is implemented.
 *
 * Used by tests; holds no secrets and touches no network.
 */

type Row = Record<string, unknown>;
type Result = { data: unknown; error: { message: string; code?: string } | null; count?: number | null };

/** The unique indexes of the tables the hub writes, partial ones included. */
const UNIQUES: Record<string, { cols: string[]; when?: (row: Row) => boolean }[]> = {
  openswarm_parties: [{ cols: ['key'] }],
  openswarm_attestations: [
    { cols: ['id'] },
    // One honoured claim per public infohash.
    { cols: ['infohash_v1'], when: (row) => row.infohash_v1 != null && row.status === 'honoured' },
  ],
  openswarm_offers: [{ cols: ['id'] }, { cols: ['payment_id'], when: (row) => row.payment_id != null }],
  openswarm_leases: [
    { cols: ['id'] },
    { cols: ['offer_id', 'seeder_key'] },
    { cols: ['offer_id', 'slot'], when: (row) => row.status !== 'abandoned' && row.status !== 'voided' },
  ],
  openswarm_proofs: [{ cols: ['id'] }, { cols: ['lease_id', 'period'] }],
  openswarm_receipts: [{ cols: ['id'] }, { cols: ['lease_id', 'period'] }],
  openswarm_notices: [{ cols: ['id'] }],
  openswarm_account_keys: [{ cols: ['account_id'] }, { cols: ['public_key'] }],
  openswarm_house_leases: [{ cols: ['lease_id'] }],
  openswarm_uploads: [{ cols: ['offer_id'] }],
};

/** Column defaults the hub relies on (NOT NULL DEFAULT ... in the migrations). */
const DEFAULTS: Record<string, Row> = {
  openswarm_parties: {
    kind: 'human',
    operator_key: null,
    label: null,
    account_id: null,
    payout_address: null,
    payout_network: null,
    balance_usd: 0,
    paid_out_usd: 0,
    proven: 0,
    failed: 0,
    abandoned: 0,
    honoured: 0,
    voided: 0,
  },
  openswarm_offers: { spent_usd: 0, fee_usd: 0, payment_id: null, paid_at: null },
  openswarm_leases: { earned_usd: 0, periods_proven: 0, periods_failed: 0, consecutive_failures: 0, last_proof_at: null },
  openswarm_house_leases: { measured_bytes: null, last_period: null, status: 'held', release_reason: null, released_at: null },
  openswarm_uploads: { host_id: null, finished_at: null },
};

/** Foreign keys a select may embed through: table -> embedded table -> join columns. */
const RELATIONS: Record<string, Record<string, { from: string; to: string }>> = {
  openswarm_offers: {
    openswarm_attestations: { from: 'attestation_id', to: 'id' },
    openswarm_parties: { from: 'requester_key', to: 'key' },
  },
};

const DUPLICATE = { message: 'duplicate key value violates unique constraint', code: '23505' };

class Query implements PromiseLike<Result> {
  private op: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select';
  private payload: Row | Row[] = {};
  private conflict: string[] = [];
  private returning = false;
  private columns = '*';
  private countOnly = false;
  private filters: ((row: Row) => boolean)[] = [];
  private embedFilters: { table: string; test: (row: Row) => boolean }[] = [];
  private sort: { column: string; ascending: boolean } | null = null;
  private max: number | null = null;
  private one: 'single' | 'maybe' | null = null;

  constructor(
    private readonly db: MemoryDb,
    private readonly table: string
  ) {}

  select(columns = '*', options: { count?: string; head?: boolean } = {}): this {
    this.returning = true;
    this.columns = columns;
    this.countOnly = options.head === true;
    return this;
  }
  insert(payload: Row | Row[]): this {
    this.op = 'insert';
    this.payload = payload;
    return this;
  }
  upsert(payload: Row, options: { onConflict?: string } = {}): this {
    this.op = 'upsert';
    this.payload = payload;
    this.conflict = (options.onConflict ?? '').split(',').map((part) => part.trim()).filter(Boolean);
    return this;
  }
  update(payload: Row): this {
    this.op = 'update';
    this.payload = payload;
    return this;
  }
  delete(): this {
    this.op = 'delete';
    return this;
  }

  private where(column: string, test: (value: unknown) => boolean): this {
    const dot = column.indexOf('.');
    if (dot === -1) this.filters.push((row) => test(row[column]));
    else {
      const inner = column.slice(dot + 1);
      this.embedFilters.push({ table: column.slice(0, dot), test: (row) => test(row[inner]) });
    }
    return this;
  }
  eq(column: string, value: unknown): this {
    return this.where(column, (v) => v === value);
  }
  neq(column: string, value: unknown): this {
    return this.where(column, (v) => v !== value);
  }
  in(column: string, values: unknown[]): this {
    return this.where(column, (v) => values.includes(v));
  }
  lt(column: string, value: string | number): this {
    return this.where(column, (v) => v != null && (v as string | number) < value);
  }
  gt(column: string, value: string | number): this {
    return this.where(column, (v) => v != null && (v as string | number) > value);
  }
  /** Only the one shape the hub uses: `.not('status', 'in', '("a","b")')`. */
  not(column: string, operator: string, value: string): this {
    if (operator !== 'in') throw new Error(`MemoryDb: not(${operator}) is not implemented`);
    const values = value.replace(/^\(|\)$/g, '').split(',').map((part) => part.trim().replace(/^"|"$/g, ''));
    return this.where(column, (v) => !values.includes(String(v)));
  }
  order(column: string, options: { ascending?: boolean } = {}): this {
    this.sort = { column, ascending: options.ascending !== false };
    return this;
  }
  limit(count: number): this {
    this.max = count;
    return this;
  }
  single(): this {
    this.one = 'single';
    return this;
  }
  maybeSingle(): this {
    this.one = 'maybe';
    return this;
  }

  then<A = Result, B = never>(
    resolve?: ((value: Result) => A | PromiseLike<A>) | null,
    reject?: ((reason: unknown) => B | PromiseLike<B>) | null
  ): PromiseLike<A | B> {
    return Promise.resolve()
      .then(() => this.run())
      .then(resolve, reject);
  }

  private clash(candidate: Row, self?: Row): boolean {
    return (UNIQUES[this.table] ?? []).some(
      (index) =>
        (!index.when || index.when(candidate)) &&
        this.db.rows(this.table).some(
          (row) => row !== self && (!index.when || index.when(row)) && index.cols.every((col) => row[col] === candidate[col])
        )
    );
  }

  /** The rows a select returns for one stored row: a copy, with any embedded rows attached. */
  private shaped(row: Row): Row | null {
    const out: Row = { ...row };
    for (const match of this.columns.matchAll(/(\w+)(?:!(\w+))?\(/g)) {
      const [, table, hint] = match;
      const link = RELATIONS[this.table]?.[table];
      if (!link) throw new Error(`MemoryDb: ${this.table} cannot embed ${table}`);
      const other = this.db.rows(table).find((candidate) => candidate[link.to] === row[link.from]) ?? null;
      const wanted = this.embedFilters.filter((filter) => filter.table === table);
      if (other && !wanted.every((filter) => filter.test(other))) return null;
      // An inner join, or a filter on the embedded table, drops a parent with no match.
      if (!other && (hint === 'inner' || wanted.length)) return null;
      out[table] = other ? { ...other } : null;
    }
    return out;
  }

  private run(): Result {
    const rows = this.db.rows(this.table);
    const stamp = new Date().toISOString();
    const matches = (row: Row): boolean => this.filters.every((filter) => filter(row));
    let touched: Row[] = [];

    if (this.op === 'insert' || this.op === 'upsert') {
      for (const given of Array.isArray(this.payload) ? this.payload : [this.payload]) {
        const existing =
          this.op === 'upsert' && this.conflict.length
            ? rows.find((row) => this.conflict.every((col) => row[col] === given[col]))
            : undefined;
        if (existing) {
          Object.assign(existing, given, { updated_at: stamp });
          touched.push(existing);
          continue;
        }
        const row: Row = { ...(DEFAULTS[this.table] ?? {}), created_at: stamp, updated_at: stamp, ...given };
        if (this.clash(row)) return { data: null, error: DUPLICATE };
        rows.push(row);
        touched.push(row);
      }
    } else if (this.op === 'update') {
      touched = rows.filter(matches);
      for (const row of touched) {
        if (this.clash({ ...row, ...(this.payload as Row) }, row)) return { data: null, error: DUPLICATE };
      }
      for (const row of touched) Object.assign(row, this.payload, { updated_at: stamp });
    } else if (this.op === 'delete') {
      touched = rows.filter(matches);
      this.db.tables.set(this.table, rows.filter((row) => !touched.includes(row)));
    } else {
      touched = rows.filter(matches);
    }

    if (this.op !== 'select' && !this.returning) return { data: null, error: null };

    let out = touched.map((row) => this.shaped(row)).filter((row): row is Row => row !== null);
    if (this.sort) {
      const { column, ascending } = this.sort;
      out = [...out].sort((a, b) => {
        const left = a[column] as string | number;
        const right = b[column] as string | number;
        return (left < right ? -1 : left > right ? 1 : 0) * (ascending ? 1 : -1);
      });
    }
    if (this.countOnly) return { data: null, error: null, count: out.length };
    if (this.max !== null) out = out.slice(0, this.max);

    if (this.one) {
      if (out.length > 1 || (out.length === 0 && this.one === 'single')) {
        return { data: null, error: { message: 'JSON object requested, multiple (or no) rows returned', code: 'PGRST116' } };
      }
      return { data: out[0] ?? null, error: null };
    }
    return { data: out, error: null };
  }
}

export class MemoryDb {
  readonly tables = new Map<string, Row[]>();

  rows(table: string): Row[] {
    if (!this.tables.has(table)) this.tables.set(table, []);
    return this.tables.get(table) as Row[];
  }

  from(table: string): Query {
    return new Query(this, table);
  }

  clear(): void {
    this.tables.clear();
  }
}
