// controller/publicTeams.controller.js
//
// Event codes + public team edits.
//
// Every team placed in a tournament's groups gets an event code: 10 random
// letters, digits and symbols, made the first time the tournament owner opens
// the codes (Groups page copy button). The owner hands each team its own code.
//
// With that code, anyone (no login) can open their team on the public team
// page and send changes: name, tag, logo, flag, players and photos. They must
// also say which team is sending the change. Nothing changes right away: the
// change waits on the team (Team.pendingEdits) and shows in the tournament
// owner's notification bell, with slot, team name, tag, code and a field by
// field before → after. Approve writes it through the same path as a normal
// team edit (teams.controller.js writeTeamChanges, MatchData re-synced);
// Reject drops it. Public editors can never delete anything.
//
// Storage: codes on Tournament.teamEditCodes, requests on Team.pendingEdits,
// both select:false. No new collections (the main cluster is at its cap).

const crypto = require('crypto');
const mongoose = require('mongoose');
const Team = require('../models/teams.model.js');
const Group = require('../models/group.model.js');
const Tournament = require('../models/tournament.model.js');
const { normalizePlayers, validatePlayerIds, writeTeamChanges } = require('./teams.controller.js');
const { getTeamDefaults } = require('../services/teamDefaults.js');
const { invalidateKeysByPrefix } = require('../middleware/cache.js');
const { createFailureLimiter } = require('../utils/rateLimit.js');
const { getSocket } = require('../socket.js');

// 64 characters, so a random byte maps onto it without bias.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789#$%&*+=?@';
const CODE_LEN = 10;
const CODE_RE = /^[A-Za-z0-9#$%&*+=?@]{10}$/;
const MAX_PENDING_PER_TEAM = 5;
const KEEP_EDITS_PER_TEAM = 30;
const URL_RE = /^https:\/\/[^\s"'<>]{4,1000}$/;
const TEAM_CACHE_PREFIXES = ['cache:/api/teams', 'cache:/api/matches', 'cache:/api/groups', 'cache:/api/tournaments'];

// Wrong codes: 10 per IP per 15 min. Submissions: 20 per IP per hour.
const badCodeLimiter = createFailureLimiter({ max: 10, windowMs: 15 * 60 * 1000 });
const submitLimiter = createFailureLimiter({ max: 20, windowMs: 60 * 60 * 1000 });
setInterval(() => { badCodeLimiter.sweep(); submitLimiter.sweep(); }, 10 * 60 * 1000).unref();

const newCode = () => [...crypto.randomBytes(CODE_LEN)].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
const clientIp = (req) => String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
const isId = (v) => mongoose.Types.ObjectId.isValid(v);

function emitToUser(userId, event, payload) {
  try { getSocket().to(`user:${userId}`).emit(event, payload); } catch { /* socket not ready */ }
}

// Every team in the tournament's groups has a code; missing ones are made now.
async function ensureCodes(tournamentId) {
  const t = await Tournament.findById(tournamentId).select('+teamEditCodes').lean();
  const codes = Array.isArray(t?.teamEditCodes) ? t.teamEditCodes : [];
  const have = new Set(codes.map((c) => String(c.team)));
  const groups = await Group.find({ tournamentId }).select('slots.team').lean();
  const teamIds = [...new Set(groups.flatMap((g) => (g.slots || []).map((s) => String(s.team))))];
  const fresh = teamIds.filter((id) => !have.has(id)).map((id) => ({ team: id, code: newCode() }));
  if (fresh.length) {
    await Tournament.updateOne({ _id: tournamentId }, { $push: { teamEditCodes: { $each: fresh } } });
  }
  const live = new Set(teamIds);
  return [...codes, ...fresh].filter((c) => live.has(String(c.team)));
}

async function ownedTournament(req, tournamentId) {
  if (!isId(tournamentId)) return null;
  return Tournament.findOne({ _id: tournamentId, userId: req.session.userId }).select('_id userId').lean();
}

// ── Owner: codes ─────────────────────────────────────────────────────────

// GET /api/team-edit-codes/:tournamentId → { codes: [{ teamId, code }] }
const getEditCodes = async (req, res) => {
  try {
    const t = await ownedTournament(req, req.params.tournamentId);
    if (!t) return res.status(404).json({ message: 'Tournament not found' });
    const codes = await ensureCodes(t._id);
    res.set('Cache-Control', 'no-store');
    res.json({ codes: codes.map((c) => ({ teamId: String(c.team), code: c.code })) });
  } catch (err) {
    console.error('[team-codes] list failed:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

// POST /api/team-edit-codes/:tournamentId/:teamId/regenerate → { teamId, code }
// For a code that leaked: the old one stops working at once.
const regenerateEditCode = async (req, res) => {
  try {
    const { teamId } = req.params;
    const t = await ownedTournament(req, req.params.tournamentId);
    if (!t || !isId(teamId)) return res.status(404).json({ message: 'Tournament not found' });
    await ensureCodes(t._id);
    const code = newCode();
    const r = await Tournament.updateOne({ _id: t._id, 'teamEditCodes.team': teamId }, { $set: { 'teamEditCodes.$.code': code } });
    if (!r.matchedCount) return res.status(404).json({ message: 'That team is not in this tournament\'s groups' });
    res.json({ teamId, code });
  } catch (err) {
    console.error('[team-codes] regenerate failed:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

// ── Public: look up + submit ─────────────────────────────────────────────

// The team behind a code, or a { status, message } refusal.
async function resolveCode(req, code) {
  const ip = clientIp(req);
  const limit = badCodeLimiter.check(ip);
  if (limit.blocked) return { status: 429, message: `Too many wrong codes. Try again in ${Math.ceil(limit.retryAfterS / 60)} min.` };
  if (typeof code !== 'string' || !CODE_RE.test(code.trim())) {
    badCodeLimiter.fail(ip);
    return { status: 404, message: 'That event code is not valid.' };
  }
  const tournament = await Tournament.findOne({ 'teamEditCodes.code': code.trim() })
    .select('+teamEditCodes tournamentName torLogo userId').lean();
  const entry = tournament?.teamEditCodes?.find((c) => c.code === code.trim());
  if (!entry) {
    badCodeLimiter.fail(ip);
    return { status: 404, message: 'That event code is not valid.' };
  }
  const team = await Team.findById(entry.team).select('teamFullName teamTag logo teamFlag players').lean();
  if (!team) return { status: 404, message: 'This team no longer exists.' };
  const group = await Group.findOne({ tournamentId: tournament._id, 'slots.team': team._id }).select('groupName slots').lean();
  const slot = group?.slots?.find((s) => String(s.team) === String(team._id))?.slot ?? null;
  return { tournament, team, slot, groupName: group?.groupName || null };
}

const publicTeamShape = (team) => ({
  teamFullName: team.teamFullName,
  teamTag: team.teamTag,
  logo: team.logo || '',
  teamFlag: team.teamFlag || '',
  players: (team.players || []).map((p) => ({
    playerName: p.playerName, playerId: p.playerId || '', photo: p.photo || '', photos: Array.isArray(p.photos) ? p.photos : [],
  })),
});

// POST /api/public/team-edits/lookup { code }
const lookupByCode = async (req, res) => {
  try {
    const r = await resolveCode(req, req.body?.code);
    if (r.status) return res.status(r.status).json({ message: r.message });
    res.set('Cache-Control', 'no-store');
    res.json({
      tournamentName: r.tournament.tournamentName,
      tournamentLogo: r.tournament.torLogo || '',
      slot: r.slot,
      groupName: r.groupName,
      team: publicTeamShape(r.team),
    });
  } catch (err) {
    console.error('[team-edits] lookup failed:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : undefined);
const comparablePlayers = (list) => JSON.stringify((list || []).map((p) => [p.playerName, p.playerId || '', p.photo || '', (p.photos || []).join('|')]));

// POST /api/public/team-edits { code, submitterTeamName, changes }
const submitEdit = async (req, res) => {
  try {
    const ip = clientIp(req);
    const limit = submitLimiter.check(ip);
    if (limit.blocked) return res.status(429).json({ message: `Too many changes sent from here. Try again in ${Math.ceil(limit.retryAfterS / 60)} min.` });

    const r = await resolveCode(req, req.body?.code);
    if (r.status) return res.status(r.status).json({ message: r.message });

    const submitterTeamName = str(req.body?.submitterTeamName, 80);
    if (!submitterTeamName || submitterTeamName.length < 2) {
      return res.status(400).json({ message: 'Enter your own team name: who is sending this change.' });
    }

    const input = req.body?.changes || {};
    const current = publicTeamShape(r.team);
    const changes = {};
    const before = {};

    const name = str(input.teamFullName, 80);
    if (name !== undefined && name && name !== current.teamFullName) { changes.teamFullName = name; before.teamFullName = current.teamFullName; }
    const tag = str(input.teamTag, 20);
    if (tag !== undefined && tag && tag !== current.teamTag) { changes.teamTag = tag; before.teamTag = current.teamTag; }
    for (const key of ['logo', 'teamFlag']) {
      const v = str(input[key], 1000);
      if (v === undefined || v === current[key]) continue;
      if (v && !URL_RE.test(v)) return res.status(400).json({ message: `${key === 'logo' ? 'Logo' : 'Flag'} must be an https image link.` });
      changes[key] = v;
      before[key] = current[key];
    }
    if (input.players !== undefined) {
      if (!Array.isArray(input.players) || input.players.length > 100) return res.status(400).json({ message: 'players must be a list of at most 100.' });
      const v = validatePlayerIds(input.players);
      if (!v.ok) return res.status(400).json({ message: v.error });
      // Public editors never delete: every player already on the team stays.
      const sentIds = new Set(input.players.map((p) => String(p?.playerId || '').trim()));
      const dropped = current.players.filter((p) => p.playerId && !sentIds.has(String(p.playerId).trim()));
      if (dropped.length) {
        return res.status(400).json({ message: `Players can't be removed here (${dropped.map((p) => p.playerName).join(', ')}). Ask the organiser.` });
      }
      const players = normalizePlayers(input.players, '').map((p) => ({
        playerName: String(p.playerName).trim().slice(0, 60),
        playerId: String(p.playerId || '').trim(),
        photo: p.photo && URL_RE.test(p.photo) ? p.photo : '',
        photos: p.photos || [],
      }));
      if (comparablePlayers(players) !== comparablePlayers(current.players)) {
        changes.players = players;
        before.players = current.players;
      }
    }
    if (!Object.keys(changes).length) return res.status(400).json({ message: 'Nothing was changed.' });

    const team = await Team.findById(r.team._id).select('+pendingEdits').lean();
    const pending = (team?.pendingEdits || []).filter((e) => e.status === 'pending').length;
    if (pending >= MAX_PENDING_PER_TEAM) {
      return res.status(429).json({ message: 'This team already has changes waiting for approval. Wait until the organiser reviews them.' });
    }

    submitLimiter.fail(ip); // counts the submission
    const edit = {
      _id: new mongoose.Types.ObjectId(),
      code: req.body.code.trim(),
      tournamentId: r.tournament._id,
      ownerId: r.tournament.userId,
      submitterTeamName,
      ip,
      changes,
      before,
      status: 'pending',
      createdAt: new Date(),
    };
    await Team.updateOne({ _id: r.team._id }, { $push: { pendingEdits: { $each: [edit], $slice: -KEEP_EDITS_PER_TEAM } } });
    console.log(`[team-edits] submitted team=${r.team._id} fields=${Object.keys(changes).join(',')} by="${submitterTeamName}" ip=${ip}`);
    emitToUser(r.tournament.userId, 'teamEditRequested', { teamId: String(r.team._id), editId: String(edit._id), teamName: r.team.teamFullName });
    res.status(201).json({ message: 'Sent. The organiser will review your change before it goes live.' });
  } catch (err) {
    console.error('[team-edits] submit failed:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

// ── Owner: notifications ─────────────────────────────────────────────────

// GET /api/team-edits → { edits: [...] } pending first, then the last decided ones.
const listEdits = async (req, res) => {
  try {
    const ownerId = new mongoose.Types.ObjectId(String(req.session.userId));
    const teams = await Team.find({ 'pendingEdits.ownerId': ownerId })
      .select('+pendingEdits teamFullName teamTag logo').lean();
    const groups = teams.length
      ? await Group.find({ userId: ownerId, 'slots.team': { $in: teams.map((t) => t._id) } }).select('groupName tournamentId slots').lean()
      : [];
    const slotOf = (tournamentId, teamId) => {
      for (const g of groups) {
        if (String(g.tournamentId) !== String(tournamentId)) continue;
        const s = g.slots.find((x) => String(x.team) === String(teamId));
        if (s) return { slot: s.slot, groupName: g.groupName };
      }
      return { slot: null, groupName: null };
    };
    const edits = [];
    for (const t of teams) {
      for (const e of t.pendingEdits || []) {
        if (String(e.ownerId) !== String(ownerId)) continue;
        edits.push({
          id: String(e._id), teamId: String(t._id), teamName: t.teamFullName, teamTag: t.teamTag, logo: t.logo || '',
          ...slotOf(e.tournamentId, t._id),
          tournamentId: String(e.tournamentId),
          code: e.code, submitterTeamName: e.submitterTeamName, changes: e.changes, before: e.before || {},
          status: e.status, createdAt: e.createdAt, decidedAt: e.decidedAt || null,
        });
      }
    }
    edits.sort((a, b) => (a.status === 'pending') !== (b.status === 'pending')
      ? (a.status === 'pending' ? -1 : 1)
      : new Date(b.createdAt) - new Date(a.createdAt));
    const pending = edits.filter((e) => e.status === 'pending');
    res.set('Cache-Control', 'no-store');
    res.json({ pendingCount: pending.length, edits: [...pending, ...edits.filter((e) => e.status !== 'pending').slice(0, 20)] });
  } catch (err) {
    console.error('[team-edits] list failed:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

async function findOwnEdit(req) {
  const { teamId, editId } = req.params;
  if (!isId(teamId) || !isId(editId)) return { status: 404, message: 'Change not found' };
  const team = await Team.findById(teamId).select('+pendingEdits createdBy').lean();
  const edit = team?.pendingEdits?.find((e) => String(e._id) === editId);
  if (!edit || String(edit.ownerId) !== String(req.session.userId)) return { status: 404, message: 'Change not found' };
  if (edit.status !== 'pending') return { status: 409, message: `This change was already ${edit.status}.` };
  return { team, edit };
}

async function markEdit(teamId, editId, status) {
  await Team.updateOne(
    { _id: teamId, 'pendingEdits._id': editId },
    { $set: { 'pendingEdits.$.status': status, 'pendingEdits.$.decidedAt': new Date() } },
  );
}

// POST /api/team-edits/:teamId/:editId/approve
const approveEdit = async (req, res) => {
  try {
    const found = await findOwnEdit(req);
    if (found.status) return res.status(found.status).json({ message: found.message });
    const { team, edit } = found;
    const c = edit.changes || {};
    const setOps = {};
    if (c.teamFullName) setOps.teamFullName = c.teamFullName;
    if (c.teamTag) setOps.teamTag = c.teamTag;
    if (c.logo !== undefined) setOps.logo = c.logo;
    if (c.teamFlag !== undefined) setOps.teamFlag = c.teamFlag;
    if (Array.isArray(c.players)) {
      const v = validatePlayerIds(c.players);
      if (!v.ok) return res.status(400).json({ message: v.error });
      setOps.players = normalizePlayers(c.players, (await getTeamDefaults()).defaultPlayerPhoto);
    }
    if (!Object.keys(setOps).length) return res.status(400).json({ message: 'This change has nothing to apply.' });

    const updated = await writeTeamChanges(team._id, setOps);
    if (!updated) return res.status(404).json({ message: 'Team not found' });
    await markEdit(team._id, edit._id, 'approved');

    // The owner's and the team creator's cached team/group lists are stale now.
    const scopes = new Set([String(req.session.userId), team.createdBy ? String(team.createdBy) : null].filter(Boolean));
    await Promise.all([...scopes].map((s) => invalidateKeysByPrefix(s, TEAM_CACHE_PREFIXES).catch(() => {})));
    emitToUser(req.session.userId, 'teamEditDecided', { teamId: String(team._id), editId: String(edit._id), status: 'approved' });
    console.log(`[team-edits] approved team=${team._id} edit=${edit._id} by=${req.session.userId}`);
    res.json({ status: 'approved', teamId: String(team._id) });
  } catch (err) {
    console.error('[team-edits] approve failed:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

// POST /api/team-edits/:teamId/:editId/reject
const rejectEdit = async (req, res) => {
  try {
    const found = await findOwnEdit(req);
    if (found.status) return res.status(found.status).json({ message: found.message });
    await markEdit(found.team._id, found.edit._id, 'rejected');
    emitToUser(req.session.userId, 'teamEditDecided', { teamId: String(found.team._id), editId: String(found.edit._id), status: 'rejected' });
    res.json({ status: 'rejected' });
  } catch (err) {
    console.error('[team-edits] reject failed:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

// ── Public: extra player poses for overlays ──────────────────────────────

// The stable part of an image URL: a Cloudinary URL without its transform
// and version segments (the wire may rewrite those), anything else as is.
// Same rule as front Themes/shared/playerPhoto.ts photoKey.
function photoKey(url) {
  if (typeof url !== 'string' || !url) return '';
  const i = url.lastIndexOf('/upload/');
  if (i < 0) return url.split('?')[0];
  const parts = url.slice(i + 8).split('?')[0].split('/');
  while (parts.length > 1 && (/^v\d+$/.test(parts[0]) || /^[a-z]{1,3}_[^/]*$/.test(parts[0]))) parts.shift();
  return parts.join('/');
}

// GET /api/public/tournaments/:tournamentId/player-photos
// → { photos: { <main photo key>: [main, ...extra poses] } }, only players
// with extra poses. Static (cached); overlays load it once per page.
const getPlayerPhotos = async (req, res) => {
  try {
    const { tournamentId } = req.params;
    if (!isId(tournamentId)) return res.status(400).json({ message: 'Invalid tournament' });
    const groups = await Group.find({ tournamentId }).select('slots.team').lean();
    const teamIds = [...new Set(groups.flatMap((g) => (g.slots || []).map((s) => String(s.team))))];
    const defaultPhoto = (await getTeamDefaults()).defaultPlayerPhoto;
    const teams = teamIds.length
      ? await Team.find({ _id: { $in: teamIds }, 'players.photos.0': { $exists: true } }).select('players.photo players.photos').lean()
      : [];
    const photos = {};
    for (const t of teams) {
      for (const p of t.players || []) {
        if (!p.photo || p.photo === defaultPhoto || !Array.isArray(p.photos) || !p.photos.length) continue;
        photos[photoKey(p.photo)] = [p.photo, ...p.photos];
      }
    }
    res.json({ photos });
  } catch (err) {
    console.error('[player-photos] failed:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

module.exports = {
  getEditCodes, regenerateEditCode, lookupByCode, submitEdit, listEdits, approveEdit, rejectEdit, getPlayerPhotos, photoKey,
  // tests
  _newCode: newCode, CODE_ALPHABET, CODE_RE,
};
