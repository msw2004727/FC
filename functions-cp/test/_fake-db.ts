/**
 * 單元測試用的記憶體 Firestore（不需模擬器）。只支援賽事動作用得到的讀寫：
 * 交易內「寫入後再讀」會丟 READ_AFTER_WRITE；交易丟錯時一筆都不寫；唯讀交易寫入會丟錯。
 */
import { FieldValue, Timestamp } from 'firebase-admin/firestore';

export type Data = Record<string, unknown>;
type Filter = { field: string; op: string; value: unknown };
type Ref = { path: string; id: string; collection(name: string): any; get(): Promise<any> };

const isMap = (v: unknown): v is Data => !!v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;

function clone<T>(v: T): T {
  if (Array.isArray(v)) return v.map(clone) as T;
  if (isMap(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)])) as T;
  return v;
}

function pathGet(d: Data | undefined, field: string): unknown {
  return field.split('.').reduce<unknown>((cur, k) => (cur && typeof cur === 'object' ? (cur as Data)[k] : undefined), d);
}

const cmp = (v: unknown): unknown => (v instanceof Timestamp ? v.toMillis() : v);

export class FakeDb {
  docs = new Map<string, Data>();
  /** 已提交的寫入 */
  writes: Array<{ op: 'set' | 'update' | 'create' | 'delete'; path: string }> = [];
  /** 每筆有寫入的交易提交後呼叫（模擬並發：在兩筆交易之間改資料） */
  onCommit: ((paths: string[]) => void) | null = null;
  private seq = 0;

  constructor(private nowMs: () => number) {}

  seed(path: string, data: Data): void { this.docs.set(path, clone(data)); }
  at(path: string): Data | undefined { return this.docs.get(path); }
  list(coll: string): Array<{ id: string } & Data> {
    return [...this.docs].filter(([p]) => p.startsWith(`${coll}/`) && !p.slice(coll.length + 1).includes('/'))
      .map(([p, d]) => ({ id: p.slice(coll.length + 1), ...d }));
  }

  private snap(path: string) {
    const d = this.docs.has(path) ? clone(this.docs.get(path)!) : undefined;
    return { id: path.split('/').pop()!, ref: this.doc(path), exists: d !== undefined, get: (f: string) => pathGet(d, f), data: () => d };
  }

  doc(path: string): Ref {
    return { path, id: path.split('/').pop()!, collection: (name: string) => this.collection(`${path}/${name}`), get: async () => this.snap(path) };
  }

  collection(path: string, filters: Filter[] = [], max = Infinity): any {
    const run = () => {
      const docs = this.list(path).filter(d => filters.every(f => {
        const v = cmp(pathGet(d, f.field));
        const w = cmp(f.value);
        if (f.op === '==') return v === w;
        if (f.op === 'not-in') return v != null && !(w as unknown[]).includes(v);
        if (typeof v !== typeof w) return false;
        if (f.op === '>') return (v as number) > (w as number);
        if (f.op === '>=') return (v as number) >= (w as number);
        if (f.op === '<') return (v as number) < (w as number);
        throw new Error(`fake db: ${f.op}`);
      })).slice(0, max).map(d => this.snap(`${path}/${d.id}`));
      return { docs, size: docs.length, empty: docs.length === 0 };
    };
    return {
      where: (field: string, op: string, value: unknown) => this.collection(path, [...filters, { field, op, value }], max),
      limit: (n: number) => this.collection(path, filters, n),
      select: () => this.collection(path, filters, max),
      count: () => ({ get: async () => ({ data: () => ({ count: run().size }) }) }),
      doc: (id?: string) => this.doc(`${path}/${id ?? `auto${++this.seq}`}`),
      get: async () => run()
    };
  }

  private put(cur: Data, key: string[], raw: unknown): void {
    const [k, ...rest] = key as [string, ...string[]];
    if (rest.length > 0) {
      const child = isMap(cur[k]) ? { ...(cur[k] as Data) } : {};
      cur[k] = child;
      this.put(child, rest, raw);
      return;
    }
    if (raw instanceof FieldValue) {
      const fv = raw as unknown as { methodName: string; operand: number };
      if (fv.methodName === 'FieldValue.delete') delete cur[k];
      else if (fv.methodName === 'FieldValue.increment') cur[k] = (typeof cur[k] === 'number' ? cur[k] as number : 0) + fv.operand;
      else if (fv.methodName === 'FieldValue.serverTimestamp') cur[k] = Timestamp.fromMillis(this.nowMs());
      else throw new Error(`fake db: ${fv.methodName}`);
      return;
    }
    if (isMap(raw)) {
      const out: Data = {};
      for (const [x, v] of Object.entries(raw)) this.put(out, [x], v);
      cur[k] = out;
      return;
    }
    cur[k] = clone(raw);
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>, opts: { readOnly?: boolean } = {}): Promise<T> {
    const pending: Array<() => void> = [];
    const paths: string[] = [];
    const queue = (op: 'set' | 'update' | 'create' | 'delete', ref: Ref, run: () => void) => {
      if (opts.readOnly) throw new Error('WRITE_IN_READ_ONLY');
      paths.push(ref.path);
      pending.push(() => { run(); this.writes.push({ op, path: ref.path }); });
    };
    const write = (path: string, base: Data, data: Data, dotted: boolean) => {
      const next = { ...base };
      for (const [k, v] of Object.entries(data)) this.put(next, dotted ? k.split('.') : [k], v);
      this.docs.set(path, next);
    };
    const tx = {
      get: async (target: { get(): Promise<unknown> }) => {
        if (pending.length > 0) throw new Error('READ_AFTER_WRITE');
        return target.get();
      },
      set: (ref: Ref, data: Data, o?: { merge?: boolean }) =>
        queue('set', ref, () => write(ref.path, o?.merge ? this.docs.get(ref.path) ?? {} : {}, data, false)),
      update: (ref: Ref, data: Data) => queue('update', ref, () => {
        if (!this.docs.has(ref.path)) throw new Error(`NOT_FOUND ${ref.path}`);
        write(ref.path, this.docs.get(ref.path)!, data, true);
      }),
      create: (ref: Ref, data: Data) => queue('create', ref, () => write(ref.path, {}, data, false)),
      delete: (ref: Ref) => queue('delete', ref, () => { this.docs.delete(ref.path); })
    };
    const out = await fn(tx);
    for (const p of pending) p();
    if (paths.length > 0) this.onCommit?.(paths);
    return out;
  }
}
