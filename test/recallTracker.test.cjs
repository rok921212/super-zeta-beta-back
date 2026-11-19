const test = require('node:test');
const assert = require('node:assert/strict');
const { nextRecallsUsed, _resetAll } = require('../utils/recallTracker');

// liveState: 0 foot, 1 plane, 2 parachute, 3 vehicle, 4 knocked, 5 dead.
const p = (liveState, health, extra = {}) => ({ liveState, health, bHasDied: liveState === 5, ...extra });
const E1 = { boot: 'a1', n: 1 };

/** Feeds the ticks for one player, returns the count after each. */
function run(ticks, { key = 'u:m', epoch = E1, uid = '1', stored } = {}) {
  let prev = stored;
  return ticks.map((t) => {
    const cur = Array.isArray(t) ? p(...t) : t;
    const used = nextRecallsUsed(key, epoch, uid, prev, cur);
    prev = { ...cur, recallsUsed: used };
    return used;
  });
}

test.beforeEach(() => _resetAll());

test('game start is never a recall: health 0 → 100 in lobby, plane, parachute', () => {
  assert.deepEqual(run([[0, 0], [0, 100], [1, 100], [2, 100], [0, 100]]), [0, 0, 0, 0, 0]);
});

test('dead with health 0, then alive with health = one recall', () => {
  assert.deepEqual(run([[0, 100], [0, 40], [5, 0], [5, 0], [2, 100], [0, 100]]), [0, 0, 0, 0, 1, 1]);
});

test('two deaths and two recalls = 2', () => {
  assert.deepEqual(run([[0, 100], [5, 0], [0, 100], [5, 0], [0, 100]]).at(-1), 2);
});

test('died and still dead = still has the recall', () => {
  assert.deepEqual(run([[0, 100], [4, 30], [5, 0], [5, 0]]), [0, 0, 0, 0]);
});

test('knocked then revived by a teammate is not a recall', () => {
  assert.deepEqual(run([[0, 100], [4, 10], [0, 60]]), [0, 0, 0]);
});

test('dead before ever being in play (left over / lobby) never counts', () => {
  assert.deepEqual(run([[5, 0], [0, 100], [1, 100], [0, 100]]), [0, 0, 0, 0]);
});

test('a new game (same desktop run, next game number) starts everyone at 0', () => {
  run([[0, 100], [5, 0], [0, 100]]);
  const stored = { ...p(5, 0), recallsUsed: 1 }; // left dead at the end of game 1
  const used = run([[0, 100], [1, 100], [0, 100]], { epoch: { boot: 'a1', n: 2 }, stored });
  assert.deepEqual(used, [0, 0, 0]);
});

test('desktop restart (new boot) keeps the count', () => {
  run([[0, 100], [5, 0], [0, 100]]);
  assert.deepEqual(run([[0, 100]], { epoch: { boot: 'b2', n: 1 } }), [1]);
});

test('server restart: the stored count and dead state carry on', () => {
  const stored = { ...p(5, 0), recallsUsed: 1 };
  assert.deepEqual(run([[5, 0], [0, 100]], { stored }), [1, 2]);
});

test('matches are tracked apart', () => {
  run([[0, 100], [5, 0], [0, 100]], { key: 'u:m1' });
  assert.deepEqual(run([[0, 100]], { key: 'u:m2' }), [0]);
});

// ── Real game: Rondo, 2026-11-18 22:31 (desktop .ssr recording) ────────────
// Every frame of the recording is fed as one server tick. 45 recalls happened
// (44 players, one recalled twice), each dead/0 hp → plane/100 hp.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

function replaySsr(file, onTick) {
  const b = zlib.gunzipSync(fs.readFileSync(file).subarray(4));
  let i = 0;
  let t = 0;
  const vi = () => { let r = 0, s = 0, x; do { x = b[i++]; r += (x & 127) * 2 ** s; s += 7; } while (x & 128); return r; };
  const str = () => { const n = vi(); const s = b.toString('utf8', i, i + n); i += n; return s; };
  const players = {};
  while (i < b.length) {
    const tag = b[i++];
    t += vi();
    if (tag === 1 || tag === 5) { const n = vi(); i += n; }
    else if (tag === 2) { const idx = vi(); players[idx] = { uId: str(), playerName: str(), team: vi(), teamName: str(), health: 0, liveState: 1 }; }
    else if (tag === 3) {
      const c = vi();
      for (let k = 0; k < c; k++) {
        const p = players[vi()];
        const fl = b[i++];
        if (fl & 1) { vi(); vi(); }
        if (fl & 2) p.health = b[i++];
        if (fl & 4) p.liveState = b[i++];
        if (fl & 8) vi();
      }
      onTick(t, Object.values(players));
    }
    else if (tag === 4) { vi(); vi(); vi(); vi(); }
    else if (tag === 6) { str(); str(); i++; vi(); vi(); vi(); }
  }
}

test('real Rondo game: nobody charged at game start, every recall counted', () => {
  const stored = {};
  let chargedEarly = 0;
  replaySsr(path.join(__dirname, 'fixtures', 'rondo-20261118.ssr'), (t, players) => {
    for (const p of players) {
      const live = { ...p, bHasDied: p.liveState === 5 };
      const used = nextRecallsUsed('u:real', E1, p.uId, stored[p.uId], live);
      stored[p.uId] = { ...live, recallsUsed: used };
      if (t < 120000 && used > 0) chargedEarly++;
    }
  });
  const recalled = Object.values(stored).filter((s) => s.recallsUsed > 0);
  assert.equal(chargedEarly, 0);
  assert.equal(recalled.length, 44);
  assert.equal(recalled.reduce((a, s) => a + s.recallsUsed, 0), 45);
});
