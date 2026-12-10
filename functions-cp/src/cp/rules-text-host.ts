/**
 * cpHost.setRulesText：寫入賽事補充規則（texts/rules）。
 * 與 FC-B 富文字規則同一套；前端送來的俱樂部名稱一律不採用，改寫鏡像名稱。
 * 讀取次數：閘門外，交易內＝賽事 1（hostComp 內含主辦判斷的讀取）＋texts 1＋俱樂部 ≤20。
 */
import { bad, pre } from './errors.js';
import {
  CID_RE,
  FieldValue,
  readClubMirror,
  readDoc,
  requireId,
  writeAudit,
  type Caller,
  type CpDeps,
  type GateResult
} from './context.js';
import { assertNotEnded, hostComp } from './match-host.js';
import { findBannedWord } from './text.js';
import { onlyKeys } from './validate.js';
import {
  checkRichDoc,
  cleanRichText,
  codePoints,
  RICH_LIMITS,
  type RichBlock,
  type RichDoc,
  type RichSpan
} from './rich-text.js';

export async function setRulesText(
  deps: CpDeps,
  caller: Caller,
  gate: GateResult,
  input: Record<string, unknown>
) {
  onlyKeys(input, ['action', 'cid', 'doc', 'expectedRev']);
  const cid = requireId(input.cid, CID_RE, 'cid');
  const expectedRev = input.expectedRev;
  if (typeof expectedRev !== 'number' || !Number.isSafeInteger(expectedRev) || expectedRev < 0) {
    throw bad('FIELD_TYPE', { field: 'expectedRev' });
  }
  const rawDoc = input.doc;

  return deps.db.runTransaction(async (tx) => {
    const comp = await hostComp(deps, tx, caller, gate, cid);
    if (comp.status === 'cancelled') throw pre('COMPETITION_CLOSED');
    assertNotEnded(deps, comp, caller);

    const ref = deps.db.doc(`competitions/${cid}/texts/rules`);
    const compRef = deps.db.doc(`competitions/${cid}`);
    const snap = await readDoc(deps, tx, ref);
    const rawRev = snap.exists ? snap.get('rev') : 0;
    const currentRev = typeof rawRev === 'number' && Number.isSafeInteger(rawRev) && rawRev >= 0 ? rawRev : 0;
    if (expectedRev !== currentRev) throw pre('REV_CONFLICT', { rev: currentRev });

    if (rawDoc === null) {
      if (!snap.exists) return { rev: 0 };
      const files = snap.get('files');
      if (Array.isArray(files) && files.length > 0) {
        tx.set(ref, { files, rev: currentRev + 1, updatedAt: FieldValue.serverTimestamp() });
        tx.update(compRef, { rulesTextAt: FieldValue.serverTimestamp() });
        writeAudit(deps, tx, cid, caller, 'setRulesText', { len: 0, links: 0, images: 0, clubs: 0 });
        return { rev: currentRev + 1 };
      }
      tx.delete(ref);
      tx.update(compRef, { rulesTextAt: FieldValue.delete() });
      writeAudit(deps, tx, cid, caller, 'setRulesText', { len: 0, links: 0, images: 0, clubs: 0 });
      return { rev: 0 };
    }

    const check = checkRichDoc(rawDoc);
    if (!check.ok) {
      const issue = check.issue;
      throw bad(issue.reason, { field: issue.field, ...(issue.kind ? { kind: issue.kind } : {}) });
    }
    const cleanedDoc = check.doc;
    const chars = check.chars;

    const clubIds = new Set<string>();
    let links = 0;
    let images = 0;
    let clubs = 0;
    const textParts: string[] = [];
    for (const block of cleanedDoc.blocks) {
      for (const span of block.s) {
        if ('club' in span) {
          clubIds.add(span.club);
          clubs += 1;
        } else if ('img' in span) {
          images += 1;
        } else if ('t' in span) {
          textParts.push(span.t);
          if (span.href !== undefined) links += 1;
        }
      }
    }

    const mirrorNames = new Map<string, string>();
    for (const id of clubIds) {
      const mirror = await readClubMirror(deps, tx, id);
      const cleaned = mirror.exists && mirror.name !== null ? (cleanRichText(mirror.name) ?? '').trim() : '';
      if (!cleaned) throw bad('CLUB_NOT_FOUND', { field: 'doc' });
      const name = codePoints(cleaned) > RICH_LIMITS.clubNameChars
        ? Array.from(cleaned).slice(0, RICH_LIMITS.clubNameChars).join('')
        : cleaned;
      mirrorNames.set(id, name);
    }

    const finalBlocks: RichBlock[] = cleanedDoc.blocks.map((block) => ({
      k: block.k,
      s: block.s.map((span): RichSpan => {
        if ('club' in span) {
          return { club: span.club, name: mirrorNames.get(span.club)! };
        }
        return span;
      })
    }));
    const finalDoc: RichDoc = { v: 1, blocks: finalBlocks };

    if (findBannedWord(textParts.join('\n'), gate.bannedWords)) throw bad('BANNED_WORD', { field: 'doc' });

    const files = snap.exists ? snap.get('files') : undefined;
    tx.set(ref, {
      doc: finalDoc,
      rev: currentRev + 1,
      updatedAt: FieldValue.serverTimestamp(),
      ...(Array.isArray(files) ? { files } : {})
    });
    tx.update(compRef, { rulesTextAt: FieldValue.serverTimestamp() });
    writeAudit(deps, tx, cid, caller, 'setRulesText', { len: chars, links, images, clubs });
    return { rev: currentRev + 1 };
  });
}
