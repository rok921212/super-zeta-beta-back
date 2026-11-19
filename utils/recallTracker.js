// Rondo recall count per player, worked out on the server from the live feed
// (pubgApiMatchData.controller.js, updateMatchDataWithLiveStats) and stored
// on the match data player as `recallsUsed`.
//
// The game has no recall field. A recall shows only as a player who was dead
// coming back: health drops to 0 and liveState turns dead (5), later health
// is back above 0 and liveState is alive again (0 on foot, 1 plane,
// 2 parachute — the recalled player drops back in — 3 vehicle).
//
// Nothing counts before the player is actually in the game. When a game
// starts every player is unused: health jumps 0 → 100 in the lobby and on
// the plane, and a player left dead from the previous game comes back alive
// in the next one. A player is ARMED once seen in play (on foot / vehicle /
// knocked with health > 0); only an armed player who then goes DOWN (dead,
// health 0) can be recalled.
//
// The armed/down flags stay here, in memory, so they never reach payloads.
// Only the count is written on the player.

const IN_PLAY = new Set([0, 3, 4]); // on foot, vehicle, knocked — never plane/parachute
const ALIVE = new Set([0, 1, 2, 3]);
const MAX_TRACKED = 200;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);
const isDown = (p) => !!p && (num(p.liveState) === 5 || p.bHasDied === true) && num(p.health) <= 0;
const isInPlay = (p) => !!p && IN_PLAY.has(num(p.liveState)) && p.bHasDied !== true && num(p.health) > 0;
const isBackAlive = (p) => !!p && ALIVE.has(num(p.liveState)) && p.bHasDied !== true && num(p.health) > 0;

/**
 * One tracker per `${userId}:${matchId}`. `trustStored` is true until the
 * first new game: right after a server restart the stored player (count, and
 * whether they were down) is the best we know; after a new game it is the
 * previous game's and is ignored.
 */
const trackers = new Map();

function trackerFor(key, epoch) {
  let t = trackers.get(key);
  if (!t) {
    if (trackers.size >= MAX_TRACKED) trackers.delete(trackers.keys().next().value);
    t = { boot: null, n: null, trustStored: true, byUid: new Map() };
    trackers.set(key, t);
  }
  if (epoch && epoch.boot != null && epoch.n != null) {
    // Same desktop run, another game number = a new game: start everyone at 0.
    // A different boot (desktop restarted) is the same game carrying on.
    if (t.boot === epoch.boot && t.n !== epoch.n) {
      t.byUid.clear();
      t.trustStored = false;
    }
    t.boot = epoch.boot;
    t.n = epoch.n;
  }
  return t;
}

/**
 * The player's recall count after this tick.
 * @param {string} key      `${userId}:${matchId}`
 * @param {object|null} epoch  the desktop's game epoch { boot, n } (or null)
 * @param {string} uid
 * @param {object|undefined} stored  this player as the match data held it before this tick
 * @param {object} live     this player from the feed this tick
 * @returns {number} recallsUsed
 */
function nextRecallsUsed(key, epoch, uid, stored, live) {
  const t = trackerFor(key, epoch);
  let s = t.byUid.get(uid);
  if (!s) {
    const trust = t.trustStored && !!stored;
    s = {
      used: trust ? Math.max(0, num(stored.recallsUsed)) : 0,
      down: trust ? isDown(stored) : false,
      armed: trust ? (isDown(stored) || isInPlay(stored)) : false,
    };
    t.byUid.set(uid, s);
  }

  if (s.down) {
    if (isBackAlive(live)) {
      s.used += 1;
      s.down = false;
    }
  } else if (s.armed) {
    if (isDown(live)) s.down = true;
  } else if (isInPlay(live)) {
    s.armed = true;
  }
  return s.used;
}

/** Tests only. */
function _resetAll() {
  trackers.clear();
}

module.exports = { nextRecallsUsed, isDown, isInPlay, isBackAlive, _resetAll };
