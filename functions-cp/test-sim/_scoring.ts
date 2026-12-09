/**
 * 記分端（用戶端直寫）包裝：用真的 Firestore 用戶端 SDK＋asia-main Rules 寫 timeline 與場次。
 * Rules 用模擬器真實時鐘（request.time），這一層不能快轉；每一筆都是「現在」寫入。
 * 事件形狀照 firestore.asia-main.rules 的 evShapeOk／effectOk／pkUpdateOk。
 */
import { doc, getDoc, serverTimestamp, setDoc, writeBatch, type Firestore } from 'firebase/firestore';
import { clientDb } from '../test-rules/_harness.js';
import type { World, Who } from './_world.js';

type Ev = Record<string, unknown>;

export class ScorerPad {
  private db: Firestore;
  private rev = 0;
  private opSeq = 0;
  readonly sid: string;
  constructor(private w: World, private who: Who, readonly mtId: string, sidSuffix = 'pad1') {
    this.db = clientDb(who);
    this.sid = `sim-${sidSuffix}-device-01`.slice(0, 32).padEnd(16, 'x');
  }
  private get base() { return `competitions/${this.w.cid}/matches/${this.mtId}`; }

  /** 接手：寫 control/scorer（本場指派者才過 Rules） */
  async takeover(): Promise<void> {
    await setDoc(doc(this.db, `${this.base}/control/scorer`), { uid: this.who.uid, takenAt: serverTimestamp(), sid: this.sid });
    const m = await getDoc(doc(this.db, this.base));
    this.rev = Number(m.get('rev'));
  }

  /** 一筆事件＋場次更新同批送出；seq＝新 rev */
  async write(ev: Ev, patch: Record<string, unknown> = {}): Promise<number> {
    const seq = this.rev + 1;
    const b = writeBatch(this.db);
    b.update(doc(this.db, this.base), { rev: seq, updatedAt: serverTimestamp(), ...patch });
    b.set(doc(this.db, `${this.base}/timeline/e${seq}`), {
      seq, matchSecond: Math.min(10800, seq * 60), createdAt: serverTimestamp(),
      sid: this.sid, op: `op-${this.mtId.slice(-6)}-${++this.opSeq}`.slice(0, 24), ...ev
    });
    await b.commit();
    this.rev = seq;
    return seq;
  }

  /** 讀目前場次文件（用戶端讀，經 Rules） */
  async read() { return (await getDoc(doc(this.db, this.base))).data() ?? {}; }

  kickoff() { return this.write({ type: 'kickoff' }, { status: 'live' }); }
  async goal(side: 'home' | 'away', plId: string, kind: 'normal' | 'penalty' | 'own' = 'normal') {
    const m = await this.read();
    const score = { ...(m.score as { home: number; away: number }) };
    score[side] += 1;
    return this.write({ type: 'goal', side, plId, goalKind: kind }, { score });
  }
  card(side: 'home' | 'away', plId: string, cardType: 'yellow' | 'red') {
    return this.write({ type: 'card', side, plId, cardType });
  }
  halftime() { return this.write({ type: 'halftime' }, { status: 'halftime' }); }
  resume() { return this.write({ type: 'resume' }, { status: 'live' }); }
  /** 點球大戰開始：正規比分必須相等；penaltyScore 0:0、時鐘 period=pk */
  pkStart() {
    return this.write({ type: 'pkStart' }, {
      penaltyScore: { home: 0, away: 0 },
      clockBase: { startedAt: null, pausedSec: 2700, running: false, period: 'pk' }
    });
  }
  async pk(side: 'home' | 'away', scored: boolean, plId?: string) {
    if (!scored) return this.write({ type: 'pk', side, scored: false, ...(plId ? { plId } : {}) });
    const m = await this.read();
    const p = { ...(m.penaltyScore as { home: number; away: number }) };
    p[side] += 1;
    return this.write({ type: 'pk', side, scored: true, ...(plId ? { plId } : {}) }, { penaltyScore: p });
  }
  /** 終場：status finished、lock、finishedAt＝request.time。已進 PK 時不改 clockBase（period 留在 pk）。 */
  fulltime() {
    return this.write({ type: 'fulltime' }, { status: 'finished', lock: { locked: true }, finishedAt: serverTimestamp() });
  }
}
