// 卡 C1：統計佇列處理器「行為快照」測試（卡 C 改動前基準）。
const fs = require('fs');
const path = require('path');
const {
  MAX_RETRY_EVENT_AGE_MS,
  createUserAttendanceStatsExports,
  enqueueUserAttendanceStats,
} = require('../../functions/user-attendance-stats');

const UID = 'U1234567890abcdef';
const NOW = Date.parse('2026-11-12T10:00:00Z');
const BASELINE_PATH = path.join(
  __dirname,
  'fixtures',
  'user-attendance-stats-queue-baseline.json',
);
const FieldValue = { increment: (n) => ({ inc: n }), serverTimestamp: () => 'ts' };
const Timestamp = { now: () => 'now-ts' };

function matches(row, filter) {
  const value = row[filter.field];
  if (filter.op === '==') return value === filter.value;
  if (filter.op === 'in') return filter.value.includes(value);
  throw new Error(`unsupported op ${filter.op}`);
}

function createFakeDb({
  queue = {},
  queueInTx,
  events = [],
  registrations = [],
  activityRecords = [],
  attendanceRecords = [],
} = {}) {
  const state = { queue: { ...queue }, summaries: {} };
  const calls = {
    queueReads: 0,
    collectionGroup: 0,
    txSets: [],
    txDeletes: [],
    batches: [],
  };
  const groups = { registrations, activityRecords, attendanceRecords };

  function makeQuery(rowsFn, onGet) {
    const filters = [];
    const query = {
      where(field, op, value) {
        filters.push({ field, op, value });
        return query;
      },
      select() { return query; },
      async get() {
        if (onGet) onGet();
        const rows = rowsFn().filter((row) => filters.every((f) => matches(row.data, f)));
        return {
          docs: rows.map((row) => ({
            id: row.id,
            ref: { parent: { parent: {} } },
            data: () => row.data,
          })),
        };
      },
    };
    return query;
  }

  function queueRef(id) {
    return {
      kind: 'queue',
      collection: 'userAttendanceStatsQueue',
      id,
      async get() {
        calls.queueReads += 1;
        const data = state.queue[id];
        return { exists: !!data, data: () => data };
      },
    };
  }

  function summaryRef(id) {
    return {
      kind: 'summary',
      collection: 'userAttendanceStats',
      id,
    };
  }

  function readQueueForTx(id) {
    calls.queueReads += 1;
    const source = queueInTx !== undefined ? queueInTx : state.queue;
    const data = source[id];
    return { exists: !!data, data: () => data };
  }

  const db = {
    collection(name) {
      if (name === 'userAttendanceStatsQueue') return { doc: queueRef };
      if (name === 'userAttendanceStats') return { doc: summaryRef };
      if (name === 'events') {
        return makeQuery(() => events.map((data, index) => ({
          id: data._docId || `doc-${index}`,
          data,
        })));
      }
      if (name === 'eventAttendanceFlags') return makeQuery(() => []);
      throw new Error(`unexpected collection ${name}`);
    },
    collectionGroup(name) {
      return makeQuery(
        () => (groups[name] || []).map((data, index) => ({ id: `${name}-${index}`, data })),
        () => { calls.collectionGroup += 1; },
      );
    },
    async runTransaction(fn) {
      const pending = [];
      await fn({
        get: (ref) => {
          if (ref?.kind === 'queue') return readQueueForTx(ref.id);
          return ref.get();
        },
        set: (ref, data) => {
          calls.txSets.push({ collection: ref.collection, id: ref.id, data });
          pending.push(() => { state.summaries[ref.id] = data; });
        },
        delete: (ref) => {
          calls.txDeletes.push({ collection: ref.collection, id: ref.id });
          pending.push(() => {
            if (ref.kind === 'queue') delete state.queue[ref.id];
          });
        },
      });
      pending.forEach((apply) => apply());
    },
    batch() {
      const ops = [];
      return {
        set: (ref, data, options) => {
          ops.push({ collection: ref.collection, id: ref.id, data, options });
        },
        commit: async () => { calls.batches.push(ops); },
      };
    },
  };

  return { db, state, calls };
}

function build(db) {
  return createUserAttendanceStatsExports({
    db,
    FieldValue,
    Timestamp,
    onDocumentWritten: jest.fn((options, handler) => ({ options, handler })),
    onSchedule: jest.fn((options, handler) => ({ options, handler })),
  });
}

const isoAgo = (ms) => new Date(NOW - ms).toISOString();

function makeQueueEvent({ time, data }) {
  return {
    time,
    params: { uid: UID },
    data: { after: { exists: true, data: () => data } },
  };
}

const fixture = () => ({
  events: [
    { id: 'e1', _docId: 'doc-e1', status: 'ended' },
    { id: 'e2', _docId: 'doc-e2', status: 'ended' },
    { id: 'e3', _docId: 'doc-e3', status: 'ended' },
  ],
  registrations: ['e1', 'e2', 'e3'].map((eventId) => ({
    userId: UID,
    eventId,
    status: 'confirmed',
    participantType: 'self',
  })),
  activityRecords: [],
  attendanceRecords: ['e1', 'e2'].map((eventId) => ({
    uid: UID,
    eventId,
    type: 'checkin',
    status: 'active',
  })),
});

describe('統計佇列處理器行為快照（卡 C 改動前基準）', () => {
  let warnSpy;

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  async function captureQueueScenario({ queue, queueInTx, event }) {
    const { db, state, calls } = createFakeDb({
      queue,
      queueInTx,
      ...fixture(),
    });
    const exportsMap = build(db);
    warnSpy.mockClear();
    const returned = await exportsMap.rebuildUserAttendanceStatsFromQueue.handler(event);
    return {
      returned: returned === undefined ? 'undefined' : returned,
      summaries: state.summaries,
      queue: state.queue,
      calls: {
        queueReads: calls.queueReads,
        collectionGroup: calls.collectionGroup,
        txSets: calls.txSets,
        txDeletes: calls.txDeletes,
        batches: calls.batches,
      },
      warnCount: warnSpy.mock.calls.length,
    };
  }

  async function captureEnqueueScenario() {
    const { db, state, calls } = createFakeDb();
    warnSpy.mockClear();
    const returned = await enqueueUserAttendanceStats({
      db,
      FieldValue,
      uids: [UID, 'anon_0123', '', UID, 'U2abcdef'],
      reason: 'registration_write',
    });
    return {
      returned: returned === undefined ? 'undefined' : returned,
      summaries: state.summaries,
      queue: state.queue,
      calls: {
        queueReads: calls.queueReads,
        collectionGroup: calls.collectionGroup,
        txSets: calls.txSets,
        txDeletes: calls.txDeletes,
        batches: calls.batches,
      },
      warnCount: warnSpy.mock.calls.length,
    };
  }

  async function buildTraces() {
    const freshTime = isoAgo(5 * 60 * 1000);
    const staleTime = isoAgo(MAX_RETRY_EVENT_AGE_MS + 60 * 1000);

    return {
      after_missing: await captureQueueScenario({
        queue: {},
        event: {
          time: freshTime,
          params: { uid: UID },
          data: { after: { exists: false } },
        },
      }),
      stale_event: await captureQueueScenario({
        queue: { [UID]: { generation: 1 } },
        event: makeQueueEvent({
          time: staleTime,
          data: { generation: 1 },
        }),
      }),
      no_generation: await captureQueueScenario({
        queue: {},
        event: makeQueueEvent({
          time: freshTime,
          data: {},
        }),
      }),
      current_generation: await captureQueueScenario({
        queue: {
          [UID]: {
            generation: 2,
            lastReason: 'registration_write',
            requestedAt: 'ts',
          },
        },
        event: makeQueueEvent({
          time: freshTime,
          data: { generation: 2 },
        }),
      }),
      superseded_generation: await captureQueueScenario({
        queue: { [UID]: { generation: 3 } },
        event: makeQueueEvent({
          time: freshTime,
          data: { generation: 2 },
        }),
      }),
      already_processed: await captureQueueScenario({
        queue: {},
        event: makeQueueEvent({
          time: freshTime,
          data: { generation: 1 },
        }),
      }),
      tx_race_newer_generation: await captureQueueScenario({
        queue: { [UID]: { generation: 2 } },
        queueInTx: { [UID]: { generation: 3 } },
        event: makeQueueEvent({
          time: freshTime,
          data: { generation: 2 },
        }),
      }),
      queue_doc_with_extra_fields: await captureQueueScenario({
        queue: {
          [UID]: {
            generation: 2,
            lastReason: 'x',
            requestedAt: 'ts',
            note: 'other',
          },
        },
        event: makeQueueEvent({
          time: freshTime,
          data: {
            generation: 2,
            lastReason: 'x',
            requestedAt: 'ts',
            note: 'other',
          },
        }),
      }),
      enqueue_shape: await captureEnqueueScenario(),
    };
  }

  test('記錄並比對所有情境的行為快照', async () => {
    const traces = await buildTraces();

    if (process.env.UPDATE_STATS_QUEUE_BASELINE === '1') {
      fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
      fs.writeFileSync(
        BASELINE_PATH,
        `${JSON.stringify(traces, null, 2)}\n`,
        'utf8',
      );
      return;
    }

    if (!fs.existsSync(BASELINE_PATH)) {
      throw new Error(
        `快照檔不存在，請先用 UPDATE_STATS_QUEUE_BASELINE=1 產生：${BASELINE_PATH}`,
      );
    }

    const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
    expect(traces).toEqual(baseline);
  });

  test('enqueue_shape 的每個 batch data 只含 generation、lastReason、requestedAt 三個鍵', async () => {
    const trace = await captureEnqueueScenario();
    const batches = trace.calls.batches;
    expect(batches.length).toBeGreaterThan(0);
    batches.forEach((batch) => {
      batch.forEach((op) => {
        expect(Object.keys(op.data).sort()).toEqual([
          'generation',
          'lastReason',
          'requestedAt',
        ]);
      });
    });
  });
});
