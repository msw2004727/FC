const fs = require('fs');
const path = require('path');
const { buildPublicLists } = require('../../scripts/inject-hot-events.js');

const UID = `U${'ab12'.repeat(8)}`;

function inlineLists() {
  const html = fs.readFileSync(path.resolve(__dirname, '../../index.html'), 'utf8');
  const match = html.match(/<script id="boot-public-lists-data"[^>]*>([\s\S]*?)<\/script>/);
  return { html, lists: JSON.parse(match[1]) };
}

describe('首頁快照欄位整理', () => {
  test('產生的快照只含允許的公開欄位', () => {
    const lists = buildPublicLists({
      events: [{
        id: 'e1', title: '活動', date: '2099/01/01 10:00', location: '場地', status: 'open', creatorTeamName: '甲隊',
        creator: '某人甲', creatorUid: UID, ownerUid: UID, captainUid: UID,
        delegateUids: [UID], delegates: [{ uid: UID, name: '某人乙' }], futureField: UID,
      }],
      teams: [{ id: 't1', name: '甲隊', active: true, captain: '某人丙', leader: '某人丁', captainUid: UID, leaderUids: [UID] }],
      tournaments: [{ id: 'c1', name: '賽事', status: 'open', organizer: '某人戊', creatorUid: UID, delegates: [{ uid: UID, name: '某人己' }] }],
    });

    expect(lists.events).toEqual([{
      id: 'e1', title: '活動', date: '2099/01/01 10:00', location: '場地', status: 'open', creatorTeamName: '甲隊',
    }]);
    expect(lists.teams).toEqual([{ id: 't1', name: '甲隊', active: true }]);
    expect(lists.tournaments).toEqual([{ id: 'c1', name: '賽事', status: 'open' }]);
    expect(JSON.stringify(lists)).not.toMatch(/U[0-9a-f]{32}|某人/);
  });

  test('index.html 內的清單格式不變，也只含允許的欄位', () => {
    const { html, lists } = inlineLists();
    expect(lists).toMatchObject({ schemaVersion: 1, scope: 'public-list-snapshot' });
    const keys = ['events', 'teams', 'tournaments'].flatMap((name) => lists[name].flatMap((record) => Object.keys(record)));
    expect(keys.filter((key) => /uid|delegate|captain|leader|organizer|^creator$/i.test(key))).toEqual([]);
    expect(html).not.toMatch(/U[0-9a-f]{32}/);
  });
});
