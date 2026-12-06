// SYNC OVERLAY.
//
// Every overlay link bakes a tournament + round into its URL, so a new
// tournament used to mean re-pasting every OBS Browser Source. An account can
// instead point ALL of its overlay links at one "sync target" round: the
// overlay page asks GET /api/public/overlay-sync/<the tournament in its URL>,
// and if the owner of that tournament has a target set, it renders the target
// round instead (front/src/dashboard/overlaySync.ts). With no target set the
// answer is null and the link behaves exactly as before.
//
// The redirect is resolved in the overlay page — the bulk endpoint, the round
// rooms and the local relay only ever see ordinary real ids.
//
// Live push: a change is announced as `publicDataInvalidated` WITHOUT a `rev`
// and with reason 'overlaySync', into the :control room of every round the
// account owns. That event is the one JSON control event the local relay
// already forwards verbatim, so no relay change is needed; the overlay engine
// ignores a rev-less invalidation, and the relay merely re-fetches that
// round's bulk once.
//
// Permanent links: an account also has one `overlayKey`. A link built on it
// (/public/live/<key>, /o/<publicId>?k=<key>) names no tournament or round at
// all and asks GET /api/public/overlay-sync/key/<key> for the target, so it
// never has to be re-pasted. With no target set such a link renders nothing.
//
// The API round wins: while the account has a round with apiEnable on (at
// most one, see round.model.js), that round is the target. Switching the API
// on for a round moves the target there at once (followApiRound, called from
// round.controller.js), and a PUT naming another round is answered with the
// API round instead. With no API round, the target is the round DisplayHud
// picked. The match shown is the round's selected one: the links carry
// followSelected=true.

const mongoose = require('mongoose');
const User = require('../models/User.model.js');
const Tournament = require('../models/tournament.model.js');
const Round = require('../models/round.model.js');
const { getSocket } = require('../socket');
const { newPublicId } = require('./overlayLayout.controller.js');

const isId = (v) => typeof v === 'string' && mongoose.Types.ObjectId.isValid(v);
const KEY_RE = /^[A-Za-z0-9]{8,64}$/;

// The account's permanent-link key, created on first use and kept for good.
async function ensureOverlayKey(userId) {
  const user = await User.findById(userId).select('overlayKey').lean();
  if (user?.overlayKey) return user.overlayKey;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const key = newPublicId(16);
      const res = await User.updateOne({ _id: userId, overlayKey: { $exists: false } }, { $set: { overlayKey: key } });
      if (res.modifiedCount) return key;
      // Lost a race with another request: take the key that one stored.
      const again = await User.findById(userId).select('overlayKey').lean();
      if (again?.overlayKey) return again.overlayKey;
    } catch (err) {
      if (err && err.code === 11000) continue;
      throw err;
    }
  }
  throw new Error('could not allocate a unique overlayKey');
}

// What both the HTTP answers and the socket push carry.
function publicShape(sync) {
  const stamp = Number(sync?.stamp) || 0;
  if (!sync?.tournamentId || !sync?.roundId) return { target: null, stamp };
  return {
    target: {
      tournamentId: String(sync.tournamentId),
      roundId: String(sync.roundId),
      scheduleMatches: (sync.scheduleMatches || []).map(String),
    },
    stamp,
  };
}

// Every round an overlay of this account could be sitting in: rounds it created, rounds of the
// tournaments it owns (a round made by someone else, or before createdBy existed, still counts),
// and the round its links showed until now (`previous`), whoever owns it.
async function controlRoomsOf(userId, previous = null) {
  const owned = await Tournament.find({ userId }).select('_id').lean();
  const rounds = await Round.find({ $or: [{ createdBy: userId }, { tournamentId: { $in: owned.map((t) => t._id) } }] })
    .select('_id tournamentId').lean();
  const roomSet = new Set(rounds.map((r) => `round:${r.tournamentId}:${r._id}:control`));
  if (previous?.tournamentId && previous?.roundId) roomSet.add(`round:${previous.tournamentId}:${previous.roundId}:control`);
  return [...roomSet];
}

async function announce(userId, payload, previous = null) {
  try {
    const rooms = await controlRoomsOf(userId, previous);
    if (!rooms.length) return;
    getSocket().to(rooms).emit('publicDataInvalidated', { scope: 'round', reason: 'overlaySync', sync: payload });
    console.log(`[overlay-sync] announced to ${rooms.length} round(s) user=${userId} target=${payload.target ? payload.target.roundId : 'off'}`);
  } catch (err) {
    console.warn('[overlay-sync] announce failed:', err.message);
  }
}

// SWITCH FLAGS (DisplayHud): whether the themes alternate each team's logo
// with its flag. Unset = on, the behaviour before the switch existed.
// `seconds`: how long the logo and the flag each stay on screen (1-60, default 5).
const LOGO_FLAG_DEFAULT_SECONDS = 5;
const logoFlagSeconds = (v) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 1 && n <= 60 ? n : LOGO_FLAG_DEFAULT_SECONDS;
};
// The same stored setting carries two more DisplayHud switches, so they reach
// every overlay through the same answer and push (no relay change):
// topStats (#1 STATS on LiveStats) and highlight ('mvp' | 'stats', HighlightSchedule).
const logoFlagShape = (lf) => ({
  on: lf?.on !== false,
  seconds: logoFlagSeconds(lf?.seconds),
  topStats: lf?.topStats === true,
  highlight: lf?.highlight === 'stats' ? 'stats' : 'mvp',
  stamp: Number(lf?.stamp) || 0,
});

// Info tile (DisplayHud): the view and built-in theme the account's Info overlay link shows.
const INFO_VIEW_RE = /^[A-Za-z0-9_]{1,40}$/;
const INFO_THEME_RE = /^Theme\d{1,3}$/;
// Rotation: the Info link plays a list of views on a timer. Each overlay works
// out the current item from `stamp` + `intervalSec` on its own clock
// (front/src/dashboard/overlayInfo.ts), so a rotation costs one push when it
// is saved and nothing while it plays.
const INFO_ROTATION_MAX = 20;
const cleanRotationItem = (it) => {
  if (!it || typeof it.view !== 'string' || !INFO_VIEW_RE.test(it.view)) return null;
  const theme = it.theme ?? null;
  if (theme !== null && !(typeof theme === 'string' && INFO_THEME_RE.test(theme))) return null;
  const page = it.page ?? null;
  if (page !== null && !(Number.isInteger(page) && page >= 0 && page < 50)) return null;
  return { view: it.view, theme, page };
};
// null = invalid; a rotation needs at least two items.
const cleanRotation = (r, stamp) => {
  if (!r || !Array.isArray(r.items) || r.items.length < 2 || r.items.length > INFO_ROTATION_MAX) return null;
  const items = r.items.map(cleanRotationItem);
  if (items.some((it) => !it)) return null;
  const intervalSec = Number(r.intervalSec);
  if (!Number.isInteger(intervalSec) || intervalSec < 10 || intervalSec > 3600) return null;
  return { items, shuffle: r.shuffle === true, intervalSec, stamp };
};
const overlayInfoShape = (oi) => ({
  view: typeof oi?.view === 'string' && INFO_VIEW_RE.test(oi.view) ? oi.view : 'OverAllData',
  theme: typeof oi?.theme === 'string' && INFO_THEME_RE.test(oi.theme) ? oi.theme : null,
  stamp: Number(oi?.stamp) || 0,
  rotation: oi?.rotation ? cleanRotation(oi.rotation, Number(oi.rotation.stamp) || 0) : null,
});

// The account's API-enabled round, if it has one.
const apiRoundOf = (userId) => Round.findOne({ createdBy: userId, apiEnable: true }).select('_id tournamentId').lean();

// A round's API was just switched on: if the account's permanent links are
// on and show another round, move them to this one and tell every overlay.
// Called after the response has gone out, so it never throws.
async function followApiRound(userId, tournamentId, roundId) {
  try {
    const user = await User.findById(userId).select('overlaySync').lean();
    const cur = user?.overlaySync;
    if (!cur?.tournamentId || !cur?.roundId) return; // permanent links are off
    if (String(cur.roundId) === String(roundId)) return;
    const overlaySync = { tournamentId, roundId, scheduleMatches: [], stamp: Date.now() };
    await User.updateOne({ _id: userId }, { $set: { overlaySync } });
    await announce(userId, publicShape(overlaySync), cur);
  } catch (err) {
    console.warn('[overlay-sync] follow API round failed:', err.message);
  }
}

const getOverlaySync = async (req, res) => {
  try {
    const user = await User.findById(req.session.userId).select('overlaySync overlayKey logoFlag overlayInfo').lean();
    res.json({ ...publicShape(user?.overlaySync), key: user?.overlayKey || null, logoFlag: logoFlagShape(user?.logoFlag), overlayInfo: overlayInfoShape(user?.overlayInfo) });
  } catch (err) {
    console.error('[overlay-sync] get failed:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

const setOverlaySync = async (req, res) => {
  try {
    const userId = req.session.userId;
    const { tournamentId, roundId } = req.body || {};
    if (!isId(tournamentId) || !isId(roundId)) {
      return res.status(400).json({ message: 'tournamentId and roundId are required' });
    }
    const scheduleMatches = (Array.isArray(req.body.scheduleMatches) ? req.body.scheduleMatches : [])
      .filter(isId)
      .slice(0, 200);

    const [tournament, round] = await Promise.all([
      Tournament.findById(tournamentId).select('userId').lean(),
      Round.findById(roundId).select('tournamentId').lean(),
    ]);
    if (!tournament || !round || String(round.tournamentId) !== String(tournamentId)) {
      return res.status(404).json({ message: 'Tournament or round not found' });
    }
    if (String(tournament.userId) !== String(userId)) {
      return res.status(403).json({ message: 'Not your tournament' });
    }

    const key = await ensureOverlayKey(userId);
    // The API round wins over the round asked for; schedule picks belong to
    // the round they were made in.
    const apiRound = await apiRoundOf(userId);
    const overlaySync = apiRound && String(apiRound._id) !== String(roundId)
      ? { tournamentId: String(apiRound.tournamentId), roundId: String(apiRound._id), scheduleMatches: [], stamp: Date.now() }
      : { tournamentId, roundId, scheduleMatches, stamp: Date.now() };
    const before = await User.findById(userId).select('overlaySync').lean();
    await User.updateOne({ _id: userId }, { $set: { overlaySync } });
    const payload = publicShape(overlaySync);
    announce(userId, payload, before?.overlaySync);
    res.json({ ...payload, key });
  } catch (err) {
    console.error('[overlay-sync] set failed:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

const clearOverlaySync = async (req, res) => {
  try {
    const userId = req.session.userId;
    const overlaySync = { tournamentId: null, roundId: null, scheduleMatches: [], stamp: Date.now() };
    const before = await User.findById(userId).select('overlaySync').lean();
    await User.updateOne({ _id: userId }, { $set: { overlaySync } });
    const user = await User.findById(userId).select('overlayKey').lean();
    const payload = publicShape(overlaySync);
    announce(userId, payload, before?.overlaySync);
    res.json({ ...payload, key: user?.overlayKey || null });
  } catch (err) {
    console.error('[overlay-sync] clear failed:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

async function liveShape(sync) {
  const payload = publicShape(sync);
  // A target whose round was since deleted must not strand the overlays on it.
  if (payload.target && !(await Round.exists({ _id: payload.target.roundId, tournamentId: payload.target.tournamentId }))) {
    payload.target = null;
  }
  return payload;
}

// Public: which round should an overlay whose URL names :tournamentId render?
const resolveOverlaySync = async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const { tournamentId } = req.params;
    if (!isId(tournamentId)) return res.status(400).json({ error: 'Invalid tournamentId' });

    const tournament = await Tournament.findById(tournamentId).select('userId').lean();
    if (!tournament?.userId) return res.json({ target: null, stamp: 0 });

    const user = await User.findById(tournament.userId).select('overlaySync logoFlag overlayInfo').lean();
    res.json({ ...(await liveShape(user?.overlaySync)), logoFlag: logoFlagShape(user?.logoFlag), overlayInfo: overlayInfoShape(user?.overlayInfo) });
  } catch (err) {
    console.error('[overlay-sync] resolve failed:', err);
    res.status(500).json({ error: err.message });
  }
};

// Public: which round should a permanent link (one built on :key) render?
const resolveOverlaySyncByKey = async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const { key } = req.params;
    if (!KEY_RE.test(String(key))) return res.status(400).json({ error: 'Invalid key' });

    const user = await User.findOne({ overlayKey: key }).select('overlaySync logoFlag overlayInfo').lean();
    if (!user) return res.json({ target: null, stamp: 0 });
    res.json({ ...(await liveShape(user.overlaySync)), logoFlag: logoFlagShape(user.logoFlag), overlayInfo: overlayInfoShape(user.overlayInfo) });
  } catch (err) {
    console.error('[overlay-sync] resolve by key failed:', err);
    res.status(500).json({ error: err.message });
  }
};

// Ranking page switcher (DisplayHud's 1 2 3 A buttons). The Match Data and
// Overall Data overlays flip pages on a timer; this tells every open overlay
// of one round to hold a page (`page` = zero-based index) or go back to the
// timer (`page` = null). Nothing is stored: it is a live command only, riding
// the same rev-less `publicDataInvalidated` event as the sync push above
// (front/src/Themes/shared/hooks/rankingPager.ts listens for it).
const PAGE_VIEWS = new Set(['MatchData', 'OverAllData']);
const MAX_PAGE = 50;

// The control rooms a command from the panel goes to, after checking the
// tournament / round belong to the caller. Overlays on a permanent link or a
// sync redirect render (and sit in the room of) the account's sync target, not
// the round picked in the panel, so the command goes to both rooms.
// Returns { rooms } or { status, message }.
async function ownedControlRooms(userId, tournamentId, roundId) {
  if (!isId(tournamentId) || !isId(roundId)) return { status: 400, message: 'tournamentId and roundId are required' };
  const [tournament, round] = await Promise.all([
    Tournament.findById(tournamentId).select('userId').lean(),
    Round.findById(roundId).select('tournamentId').lean(),
  ]);
  if (!tournament || !round || String(round.tournamentId) !== String(tournamentId)) {
    return { status: 404, message: 'Tournament or round not found' };
  }
  if (String(tournament.userId) !== String(userId)) return { status: 403, message: 'Not your tournament' };
  const user = await User.findById(userId).select('overlaySync').lean();
  const target = user?.overlaySync;
  const rooms = new Set([`round:${tournamentId}:${roundId}:control`]);
  if (target?.tournamentId && target?.roundId) rooms.add(`round:${target.tournamentId}:${target.roundId}:control`);
  return { rooms: [...rooms] };
}

const validPage = (page) => page === null || (Number.isInteger(page) && page >= 0 && page <= MAX_PAGE);

const sendOverlayPage = async (req, res) => {
  try {
    const { tournamentId, roundId, view } = req.body || {};
    const page = req.body?.page ?? null;
    if (!isId(tournamentId) || !isId(roundId)) {
      return res.status(400).json({ message: 'tournamentId and roundId are required' });
    }
    if (!PAGE_VIEWS.has(view)) return res.status(400).json({ message: 'Unknown view' });
    if (!validPage(page)) return res.status(400).json({ message: 'page must be a page index or null' });

    const owned = await ownedControlRooms(req.session.userId, tournamentId, roundId);
    if (!owned.rooms) return res.status(owned.status).json({ message: owned.message });

    const pageCmd = { view, page, stamp: Date.now() };
    getSocket().to(owned.rooms).emit('publicDataInvalidated', {
      tournamentId, roundId, scope: 'round', reason: 'overlayPage', pageCmd,
    });
    res.json(pageCmd);
  } catch (err) {
    console.error('[overlay-sync] page command failed:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

// Info tile (DisplayHud): switches the account's single Info overlay link to
// `view` in `theme` (the theme picked on the website), and for a ranking
// also holds `page` (null = back to the timer).
// Stored, so an Info overlay opened later comes up on it (the overlay-sync
// answers carry `overlayInfo`), and pushed live. The push rides the existing
// rev-less 'overlayPage' event — the local relay already forwards that one
// without touching its caches — with `pageCmd.info` carrying the view.
// rankingPager.ts acts on `pageCmd.view` / `page` only for a ranking view, and
// ignores the 'Info' marker used for every other view.
const sendOverlayInfo = async (req, res) => {
  try {
    const { tournamentId, roundId, view } = req.body || {};
    const page = req.body?.page ?? null;
    if (typeof view !== 'string' || !INFO_VIEW_RE.test(view)) return res.status(400).json({ message: 'Unknown view' });
    const theme = req.body?.theme ?? null;
    if (theme !== null && !(typeof theme === 'string' && INFO_THEME_RE.test(theme))) return res.status(400).json({ message: 'Unknown theme' });
    if (!validPage(page)) return res.status(400).json({ message: 'page must be a page index or null' });

    const owned = await ownedControlRooms(req.session.userId, tournamentId, roundId);
    if (!owned.rooms) return res.status(owned.status).json({ message: owned.message });

    const stamp = Date.now();
    // `rotation` absent/null = a single view (and stops any rotation).
    let rotation = null;
    if (req.body?.rotation) {
      rotation = cleanRotation(req.body.rotation, stamp);
      if (!rotation) return res.status(400).json({ message: `Rotation needs 2-${INFO_ROTATION_MAX} known views and 10-3600 s per view` });
    }
    const overlayInfo = { view, theme, stamp, rotation };
    await User.updateOne({ _id: req.session.userId }, { $set: { overlayInfo } });
    // A rotation drives ranking pages on each overlay itself, so the push
    // must not hold a page in rankingPager.ts.
    const isRanking = !rotation && PAGE_VIEWS.has(view);
    const pageCmd = { view: isRanking ? view : 'Info', page: isRanking ? page : null, stamp, info: overlayInfo };
    getSocket().to(owned.rooms).emit('publicDataInvalidated', {
      tournamentId, roundId, scope: 'round', reason: 'overlayPage', pageCmd,
    });
    res.json(pageCmd);
  } catch (err) {
    console.error('[overlay-sync] info command failed:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

// SWITCH FLAGS (DisplayHud): stored, so an overlay opened later reads it from
// the resolve answers above, and pushed live to every round of the account
// as a rev-less `publicDataInvalidated` with reason 'logoFlag'
// (front/src/Themes/shared/hooks/logoFlagSwitch.ts listens for it).
const setLogoFlag = async (req, res) => {
  try {
    const userId = req.session.userId;
    // Either field may come alone: the other keeps its stored value.
    const { on, seconds, topStats, highlight } = req.body || {};
    if (on !== undefined && typeof on !== 'boolean') return res.status(400).json({ message: 'on must be true or false' });
    const secs = Math.round(Number(seconds));
    if (seconds !== undefined && !(Number.isFinite(secs) && secs >= 1 && secs <= 60)) {
      return res.status(400).json({ message: 'seconds must be between 1 and 60' });
    }
    if (topStats !== undefined && typeof topStats !== 'boolean') return res.status(400).json({ message: 'topStats must be true or false' });
    if (highlight !== undefined && highlight !== 'mvp' && highlight !== 'stats') return res.status(400).json({ message: "highlight must be 'mvp' or 'stats'" });
    if (on === undefined && seconds === undefined && topStats === undefined && highlight === undefined) return res.status(400).json({ message: 'nothing to change' });
    const before = await User.findById(userId).select('overlaySync logoFlag').lean();
    const current = logoFlagShape(before?.logoFlag);
    const logoFlag = {
      on: on === undefined ? current.on : on,
      seconds: seconds === undefined ? current.seconds : secs,
      topStats: topStats === undefined ? current.topStats : topStats,
      highlight: highlight === undefined ? current.highlight : highlight,
      stamp: Date.now(),
    };
    await User.updateOne({ _id: userId }, { $set: { logoFlag } });
    res.json(logoFlag);
    try {
      const rooms = await controlRoomsOf(userId, before?.overlaySync);
      if (rooms.length) getSocket().to(rooms).emit('publicDataInvalidated', { scope: 'round', reason: 'logoFlag', logoFlag });
    } catch (err) {
      console.warn('[overlay-sync] logo/flag announce failed:', err.message);
    }
  } catch (err) {
    console.error('[overlay-sync] logo/flag set failed:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

module.exports = { getOverlaySync, setOverlaySync, clearOverlaySync, sendOverlayPage, sendOverlayInfo, setLogoFlag, resolveOverlaySync, resolveOverlaySyncByKey, followApiRound };
