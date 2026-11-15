// controllers/teams.controller.js
const Team = require('../models/teams.model.js');
const User = require('../models/User.model.js');
const Group = require('../models/group.model.js');
const { syncMatchDataTeamsForGroup } = require('./matchData.controller.js');
const mongoose = require('mongoose');
// Default assets — built-in unless an admin set their own (admin panel).
const { getTeamDefaults } = require('../services/teamDefaults.js');
const { planRow, candidatesFor } = require('../utils/teamBulkImport.js');

// Only while the old unique teamTag index is still on the cluster.
const DUPLICATE_TAG_INDEX_MSG = 'The database still has the old unique-tag rule; run scripts/drop-teamtag-unique.js';

const MAX_PLAYERS = 100; // sanity cap — adjust to your real roster limit

// ─── Shared helpers ──────────────────────────────────────────────────────
// Strips hiddenBy off the team and every player, and replaces it with a
// simple isHidden boolean scoped to the requesting user. Keeps every
// endpoint's response shape consistent instead of only getTeamById doing it.
function sanitizeTeam(team, userId) {
  if (!team) return team;
  const isHidden = !!(userId && team.hiddenBy?.some(id => String(id) === String(userId)));
  const { hiddenBy, players, ...rest } = team;
  return {
    ...rest,
    isHidden,
    players: (players || []).map(({ hiddenBy: playerHiddenBy, ...p }) => ({
      ...p,
      isHidden: !!(userId && playerHiddenBy?.some(id => String(id) === String(userId))),
    })),
  };
}

// A team is mutable by its creator, or by anyone if it's legacy/unclaimed
// (createdBy is null — predates per-user team ownership), or by an admin.
async function canMutateTeam(req, createdBy) {
  if (!createdBy || String(createdBy) === String(req.session.userId)) return true;
  const requester = await User.findById(req.session.userId).select('isAdmin').lean();
  return !!requester?.isAdmin;
}

// Deleting a team is narrower than editing it: admins, sub-admins, official
// accounts and the team's own creator only. A legacy team (no createdBy) is
// no longer deletable by every signed-in user, and public editors (event
// codes, publicTeams.controller.js) can never delete anything.
async function canDeleteTeam(req, createdBy) {
  if (!req.session?.userId) return false;
  if (createdBy && String(createdBy) === String(req.session.userId)) return true;
  const u = await User.findById(req.session.userId).select('isAdmin isSubAdmin isOfficial').lean();
  return !!(u?.isAdmin || u?.isSubAdmin || u?.isOfficial);
}

async function isRequesterAdmin(req) {
  if (!req.session?.userId) return false;
  const requester = await User.findById(req.session.userId).select('isAdmin').lean();
  return !!requester?.isAdmin;
}

// Same rule as canMutateTeam, but for reads: a team is visible to its
// creator, to anyone if it's legacy/unclaimed (no createdBy), or to an admin.
// Teams used to be a fully shared catalog — every user could browse every
// other user's rosters — this locks reads down to match the write-side rule.
function canViewTeam(userId, isAdmin, createdBy) {
  return isAdmin || !createdBy || String(createdBy) === String(userId);
}

// Shared by getAllTeams and bulkSearchTeams — same ownership/hiddenBy
// rule, single source of truth so a visibility-rule change can't apply
// to one read path and not the other.
function buildVisibilityConditions(userId, isAdmin) {
  const conditions = [];
  if (userId) conditions.push({ hiddenBy: { $ne: userId } });
  if (!isAdmin) {
    conditions.push({
      $or: [
        { createdBy: { $exists: false } },
        { createdBy: null },
        ...(userId ? [{ createdBy: new mongoose.Types.ObjectId(userId) }] : []),
      ],
    });
  }
  return conditions;
}

const hasText = (v) => typeof v === 'string' && !!v.trim();

function normalizePlayers(players, defaultPhoto) {
  if (!Array.isArray(players)) return [];
  return players
    .slice(0, MAX_PLAYERS)
    .filter(p => p && typeof p.playerName === 'string' && p.playerName.trim())
    .map(p => {
      const photo = hasText(p.photo) ? p.photo : defaultPhoto;
      const photos = cleanPhotos(p.photos, photo);
      return { playerName: p.playerName, playerId: p.playerId, photo, ...(photos.length ? { photos } : {}) };
    });
}

// Extra player photos: https links only, at most MAX_PLAYER_PHOTOS, no
// duplicates and not the main photo again.
const MAX_PLAYER_PHOTOS = 8;
function cleanPhotos(photos, main) {
  if (!Array.isArray(photos)) return [];
  const out = [];
  for (const u of photos) {
    if (typeof u !== 'string') continue;
    const url = u.trim();
    if (!/^https:\/\/[^\s"'<>]{4,1000}$/.test(url) || url === main || out.includes(url)) continue;
    out.push(url);
    if (out.length >= MAX_PLAYER_PHOTOS) break;
  }
  return out;
}

// ─── Player-identity validation ─────────────────────────────────────────
// Every roster player needs a working PUBG playerId (uId) — the live-match
// rebuild (pubgApiMatchData.controller.js) matches live API players into a
// team's roster by playerId, so a missing one means that player can never
// be found (shows up "missing" in MatchData, no photo). A playerId CAN
// legitimately be registered on more than one team (a player rostered on
// multiple teams across different tournaments, etc.) — that's allowed;
// pubgApiMatchData.controller.js's uidToTeam matching resolves which team
// a live tick's stats belong to deterministically (first team wins, with a
// warning logged) rather than rejecting the data here.
// A real PUBG UID is digits-only. Rejecting anything else here — instead of
// silently saving it — catches the actual leading cause of a roster player
// never matching a live tick: rosters are commonly prepared in a spreadsheet,
// and Excel/Sheets silently renders a large pasted number in scientific
// notation (e.g. 5584637887 -> "5.58464E+09"), which looks fine in the cell
// but will never equal what pubgApiMatchData.controller.js compares against
// apiPlayer.uId. A stray comma, space, or non-numeric ID pasted from the
// wrong source field fails the same way.
const PLAYER_ID_FORMAT = /^\d{5,20}$/;

function validatePlayerIds(players) {
  const list = Array.isArray(players) ? players : [];
  const seen = new Map(); // playerId -> first index seen, to catch dupes within this same request

  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    if (!p || typeof p.playerName !== 'string' || !p.playerName.trim()) continue; // normalizePlayers drops these anyway
    const playerId = typeof p.playerId === 'string' ? p.playerId.trim() : '';
    if (!playerId) {
      return { ok: false, error: `Player "${p.playerName}" is missing a playerId (PUBG ID) — every roster player needs one so live stats can be matched correctly.` };
    }
    if (!PLAYER_ID_FORMAT.test(playerId)) {
      return { ok: false, error: `Player "${p.playerName}"'s playerId "${playerId}" doesn't look like a real PUBG UID (digits only). This is the most common cause of a player's photo never showing up live — check for a copy-paste issue, e.g. Excel/Sheets turning a large number into scientific notation.` };
    }
    if (seen.has(playerId)) {
      return { ok: false, error: `playerId "${playerId}" is used by more than one player in this request.` };
    }
    seen.set(playerId, i);
  }

  return { ok: true };
}

// ─── Create a new team ───────────────────────────────────────────────────
const createTeam = async (req, res) => {
  try {
    const { teamFullName, teamTag, logo, teamFlag, players } = req.body;
    if (!teamFullName || !teamTag) {
      return res.status(400).json({ error: 'Team full name and tag are required' });
    }
    if (players !== undefined && !Array.isArray(players)) {
      return res.status(400).json({ error: 'players must be an array' });
    }
    if (Array.isArray(players) && players.length > MAX_PLAYERS) {
      return res.status(400).json({ error: `players cannot exceed ${MAX_PLAYERS}` });
    }

    if (Array.isArray(players) && players.length) {
      const validation = validatePlayerIds(players);
      if (!validation.ok) return res.status(400).json({ error: validation.error });
    }

    const defaults = await getTeamDefaults();
    const finalLogo = hasText(logo) ? logo : defaults.defaultTeamLogo;
    const finalFlag = hasText(teamFlag) ? teamFlag : defaults.defaultTeamFlag;
    const normalizedPlayers = normalizePlayers(players, defaults.defaultPlayerPhoto);

    const team = new Team({
      teamFullName,
      teamTag,
      logo: finalLogo,
      teamFlag: finalFlag,
      createdBy: req.session.userId,
      players: normalizedPlayers,
    });
    const savedTeam = await team.save();
    console.log(`[TEAMS] created name=${teamFullName} players=${normalizedPlayers.length}`);
    res.status(201).json(sanitizeTeam(savedTeam.toObject(), req.session?.userId));
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ error: DUPLICATE_TAG_INDEX_MSG });
    }
    console.error(`[ERROR] team=create-failed msg=${err.message}`);
    res.status(400).json({ error: err.message });
  }
};

// Applies one CSV team onto a team that already exists (same tag). The CSV
// only adds and edits — it never removes:
//   - team name replaced when different; logo/flag replaced only when the
//     CSV gives one (a blank cell keeps the current image)
//   - a player whose playerId (UID) is already on the roster gets the CSV
//     name, and the CSV photo when given; a new UID is added
//   - roster players not in the CSV are left alone
// Mutates the hydrated doc in place so player _id / hiddenBy survive.
// Returns whether anything changed; throws if the roster would overflow.
function applyCsvUpdate(team, raw, defaults) {
  const { teamFullName, logo, teamFlag, players } = raw;
  let changed = false;

  if (team.teamFullName !== teamFullName) { team.teamFullName = teamFullName; changed = true; }
  if (hasText(logo) && team.logo !== logo) { team.logo = logo; changed = true; }
  if (hasText(teamFlag) && team.teamFlag !== teamFlag) { team.teamFlag = teamFlag; changed = true; }

  const byUid = new Map();
  for (const p of team.players) {
    const uid = typeof p.playerId === 'string' ? p.playerId.trim() : '';
    if (uid && !byUid.has(uid)) byUid.set(uid, p);
  }

  for (const p of normalizePlayers(players, '')) {
    const uid = p.playerId.trim();
    const current = byUid.get(uid);
    if (current) {
      if (current.playerName !== p.playerName) { current.playerName = p.playerName; changed = true; }
      if (p.photo && current.photo !== p.photo) { current.photo = p.photo; changed = true; }
    } else {
      if (team.players.length >= MAX_PLAYERS) throw new Error(`players cannot exceed ${MAX_PLAYERS}`);
      team.players.push({ playerName: p.playerName, playerId: uid, photo: p.photo || defaults.defaultPlayerPhoto });
      byUid.set(uid, team.players[team.players.length - 1]);
      changed = true;
    }
  }

  return changed;
}

// ─── Bulk-create / update teams (CSV import) ────────────────────────────
// Same per-team rules as createTeam, run in a loop so one bad row (a malformed
// player UID, a missing target) can't sink the rest of a 100+-team import.
// Tags are NOT unique any more: each row says whether it creates a new team
// or updates a picked one (action / targetId, see utils/teamBulkImport.js).
// A row with no action whose tag the user already has fails 'needs-decision'
// and nothing is written, so an existing team is never updated silently.
// Sequential, not Promise.all: keeps errors attributable to the exact team
// and avoids hammering the connection pool with a huge batch of writes.
const MAX_BULK_TEAMS = 1000;

const bulkImportTeams = async (req, res) => {
  try {
    const { teams } = req.body;
    if (!Array.isArray(teams) || teams.length === 0) {
      return res.status(400).json({ error: 'teams must be a non-empty array' });
    }
    if (teams.length > MAX_BULK_TEAMS) {
      return res.status(400).json({ error: `Cannot import more than ${MAX_BULK_TEAMS} teams in one request` });
    }

    const created = [];
    const updated = [];
    const failed = [];
    let unchangedCount = 0;
    const tagsInThisBatch = new Set();
    const defaults = await getTeamDefaults();

    // One read for the whole batch: every team with one of these tags, plus
    // every picked update target (a target can carry a different tag).
    const tags = [...new Set(teams.map(t => t?.teamTag).filter(t => typeof t === 'string' && t))];
    const targetIds = [...new Set(teams.map(t => t?.targetId).filter(id => typeof id === 'string' && mongoose.Types.ObjectId.isValid(id)))];
    const existing = await Team.find({ $or: [{ teamTag: { $in: tags } }, { _id: { $in: targetIds } }] });
    const byTag = new Map();
    const byId = new Map();
    for (const t of existing) {
      byId.set(String(t._id), t);
      if (!byTag.has(t.teamTag)) byTag.set(t.teamTag, []);
      byTag.get(t.teamTag).push(t);
    }
    const userId = req.session.userId;
    const isAdmin = existing.length ? await isRequesterAdmin(req) : false;
    const ctx = { byTag, byId, userId, isAdmin };
    const changedTeamIds = [];
    const updatedIds = new Set();

    for (const raw of teams) {
      const { teamFullName, teamTag, logo, teamFlag, players } = raw || {};
      const label = teamFullName || teamTag || '(unnamed)';
      try {
        if (!teamFullName || !teamTag) {
          throw new Error('Team full name and tag are required');
        }
        if (tagsInThisBatch.has(teamTag)) {
          throw new Error(`Duplicate tag "${teamTag}" within this import`);
        }
        if (players !== undefined && !Array.isArray(players)) {
          throw new Error('players must be an array');
        }
        if (Array.isArray(players) && players.length > MAX_PLAYERS) {
          throw new Error(`players cannot exceed ${MAX_PLAYERS}`);
        }
        if (Array.isArray(players) && players.length) {
          const validation = validatePlayerIds(players);
          if (!validation.ok) throw new Error(validation.error);
        }

        const plan = planRow(raw, ctx);
        if (plan.kind === 'fail') throw new Error(plan.reason);

        if (plan.kind === 'update') {
          const target = plan.team;
          if (updatedIds.has(String(target._id))) {
            throw new Error('That team is already updated by another row of this import');
          }
          updatedIds.add(String(target._id));
          tagsInThisBatch.add(teamTag);
          const changed = applyCsvUpdate(target, raw, defaults);
          if (!changed) { unchangedCount++; continue; }
          const savedTeam = await target.save();
          changedTeamIds.push(savedTeam._id);
          updated.push(sanitizeTeam(savedTeam.toObject(), userId));
          continue;
        }

        const finalLogo = hasText(logo) ? logo : defaults.defaultTeamLogo;
        const finalFlag = hasText(teamFlag) ? teamFlag : defaults.defaultTeamFlag;
        const normalizedPlayers = normalizePlayers(players, defaults.defaultPlayerPhoto);

        const team = new Team({
          teamFullName,
          teamTag,
          logo: finalLogo,
          teamFlag: finalFlag,
          createdBy: userId,
          players: normalizedPlayers,
        });
        const savedTeam = await team.save();
        tagsInThisBatch.add(teamTag);
        created.push(sanitizeTeam(savedTeam.toObject(), userId));
      } catch (err) {
        // 11000 only while the old unique teamTag index is still on the
        // cluster (scripts/drop-teamtag-unique.js removes it).
        const reason = err.code === 11000 ? DUPLICATE_TAG_INDEX_MSG : err.message;
        failed.push({ teamFullName: label, teamTag, reason });
      }
    }

    // Already-created matches snapshot team/player display fields into
    // MatchData — same reconciliation updateTeam triggers after an edit.
    if (changedTeamIds.length) {
      Group.find({ 'slots.team': { $in: changedTeamIds } }).select('_id').lean()
        .then(async (groups) => { for (const g of groups) await syncMatchDataTeamsForGroup(g._id); })
        .catch(err => console.error('[TEAMS] Failed to sync MatchData after bulk-import update:', err.message));
    }

    console.log(`[TEAMS] bulk-import created=${created.length} updated=${updated.length} unchanged=${unchangedCount} failed=${failed.length}`);
    const anyOk = created.length || updated.length || unchangedCount;
    res.status(created.length ? 201 : anyOk ? 200 : 400).json({
      createdCount: created.length,
      updatedCount: updated.length,
      unchangedCount,
      failedCount: failed.length,
      created,
      updated,
      failed,
    });
  } catch (err) {
    console.error(`[ERROR] team=bulk-import-failed msg=${err.message}`);
    res.status(400).json({ error: err.message });
  }
};

// ─── Which CSV tags the user already has (before a bulk import) ─────────
// The importer asks the user, per clashing tag, whether to update one of
// these teams or create a new one. Only teams the user may change and has
// not hidden are listed; anything else is simply created anew.
const checkBulkImportTags = async (req, res) => {
  try {
    const { tags } = req.body || {};
    if (!Array.isArray(tags) || tags.length === 0) {
      return res.status(400).json({ error: 'tags must be a non-empty array' });
    }
    if (tags.length > MAX_BULK_TEAMS) {
      return res.status(400).json({ error: `Cannot check more than ${MAX_BULK_TEAMS} tags in one request` });
    }
    const wanted = [...new Set(tags.filter(t => typeof t === 'string' && t))];
    const teams = await Team.find({ teamTag: { $in: wanted } })
      .select('teamFullName teamTag logo teamFlag createdBy hiddenBy players.playerId')
      .sort({ updatedAt: -1 })
      .lean();
    const userId = req.session.userId;
    const isAdmin = teams.length ? await isRequesterAdmin(req) : false;
    const matches = {};
    for (const t of candidatesFor(teams, userId, isAdmin)) {
      if (!matches[t.teamTag]) matches[t.teamTag] = [];
      matches[t.teamTag].push({
        _id: t._id,
        teamFullName: t.teamFullName,
        teamTag: t.teamTag,
        logo: t.logo,
        teamFlag: t.teamFlag,
        playersCount: t.players?.length || 0,
        playerIds: (t.players || []).map(p => p.playerId).filter(Boolean),
      });
    }
    res.json({ matches });
  } catch (err) {
    console.error(`[ERROR] team=bulk-import-check-failed msg=${err.message}`);
    res.status(500).json({ error: err.message });
  }
};

// ─── Get team by ID ──────────────────────────────────────────────────────
const getTeamById = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid team id' });
    }
    const userId = req.session?.userId;
    const team = await Team.findById(req.params.id).lean();
    if (!team) return res.status(404).json({ error: 'Team not found' });

    const isAdmin = userId ? await isRequesterAdmin(req) : false;
    if (!canViewTeam(userId, isAdmin, team.createdBy)) {
      return res.status(404).json({ error: 'Team not found' });
    }

    const sanitized = sanitizeTeam(team, userId);
    // detail view: only drop players the requesting user has hidden
    sanitized.players = sanitized.players.filter(p => !p.isHidden);

    res.json(sanitized);
  } catch (err) {
    console.error(`[ERROR] team=getById-failed msg=${err.message}`);
    res.status(500).json({ error: err.message });
  }
};

// ─── Get all teams (paginated, filtered, list-projected) ───────────────
const getAllTeams = async (req, res) => {
  try {
    const userId = req.session?.userId;
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(parseInt(req.query.limit) || 20, 100);
    const search = req.query.search?.trim();
    const isAdmin = userId ? await isRequesterAdmin(req) : false;

    const conditions = buildVisibilityConditions(userId, isAdmin);
    if (search) {
      conditions.push({
        $or: [
          { teamFullName: { $regex: search, $options: 'i' } },
          { teamTag: { $regex: search, $options: 'i' } },
        ],
      });
    }
    const filter = conditions.length ? { $and: conditions } : {};

    const [teams, total] = await Promise.all([
      Team.aggregate([
        { $match: filter },
        { $sort: { _id: -1 } },
        { $skip: (page - 1) * limit },
        { $limit: limit },
        {
          $project: {
            teamFullName: 1,
            teamTag: 1,
            logo: 1,
            teamFlag: 1,
            createdBy: 1,
            playersCount: { $size: '$players' },
          },
        },
      ]),
      Team.countDocuments(filter),
    ]);

    console.log(`[TEAMS] fetched page=${page} limit=${limit} total=${total}`);
    res.json({ teams, total, page, pages: Math.ceil(total / limit) });
  } catch (err) {
    console.error(`[ERROR] team=getAll-failed msg=${err.message}`);
    res.status(500).json({ error: err.message });
  }
};

// ─── Bulk-search teams by (teamName, teamTag) pairs ─────────────────────
// For reconciling an externally-prepared CSV roster/invite list against
// the team catalog. Deliberately NOT paginated — every row needs every
// match in one round trip. Fetches the full visible catalog once (same
// cost getAllTeams already pays via countDocuments) and matches each row
// in memory — avoids an unbounded regex $or (a non-anchored regex can't
// use the teamFullName index anyway, so one collection scan is cheaper
// than a giant multi-clause $or) and needs no regex-escaping since
// String#includes() takes a literal.
const MAX_BULK_SEARCH_ROWS = 1000;
const MAX_MATCHES_PER_ROW = 50; // defensive cap — a 1-2 char query could otherwise return hundreds of teams for one row

// Aggressive match key: lowercase and strip ALL whitespace (not just the
// edges), so "CYBER HERO" / "CYBERHERO" / " Cyber  Hero " all collapse to
// the same key. CSV rosters and the DB catalog are prepared by different
// people at different times — inconsistent spacing shouldn't cause a
// team that's clearly the same to be reported as unmatched.
const normalizeForMatch = (s) => (s || '').toLowerCase().replace(/\s+/g, '');

const bulkSearchTeams = async (req, res) => {
  try {
    const { queries } = req.body;
    if (!Array.isArray(queries) || queries.length === 0) {
      return res.status(400).json({ error: 'queries must be a non-empty array' });
    }
    if (queries.length > MAX_BULK_SEARCH_ROWS) {
      return res.status(400).json({ error: `Cannot search more than ${MAX_BULK_SEARCH_ROWS} rows in one request` });
    }

    const rows = queries.map(q => ({
      teamName: typeof q?.teamName === 'string' ? q.teamName.trim() : '',
      teamTag: typeof q?.teamTag === 'string' ? q.teamTag.trim() : '',
    }));
    if (!rows.some(r => r.teamName || r.teamTag)) {
      return res.status(400).json({ error: 'Every row is empty — need at least a team name or tag per row' });
    }

    const userId = req.session?.userId;
    const isAdmin = userId ? await isRequesterAdmin(req) : false;
    const conditions = buildVisibilityConditions(userId, isAdmin);
    const filter = conditions.length ? { $and: conditions } : {};

    const allVisibleTeams = await Team.aggregate([
      { $match: filter },
      { $sort: { teamFullName: 1 } },
      { $project: { teamFullName: 1, teamTag: 1, logo: 1, teamFlag: 1, playersCount: { $size: '$players' } } },
    ]);

    const haystack = allVisibleTeams.map(t => ({
      team: t,
      name: normalizeForMatch(t.teamFullName),
      tag: normalizeForMatch(t.teamTag),
    }));

    const matchedTeamIds = new Set();
    const results = rows.map(row => {
      const nameQ = normalizeForMatch(row.teamName);
      const tagQ = normalizeForMatch(row.teamTag);
      const allMatches = haystack.filter(h => (nameQ && h.name.includes(nameQ)) || (tagQ && h.tag.includes(tagQ)));
      allMatches.forEach(h => matchedTeamIds.add(String(h.team._id)));
      return {
        teamName: row.teamName,
        teamTag: row.teamTag,
        matches: allMatches.slice(0, MAX_MATCHES_PER_ROW).map(h => h.team),
        truncated: allMatches.length > MAX_MATCHES_PER_ROW,
      };
    });

    const matchedRows = results.filter(r => r.matches.length > 0).length;
    console.log(`[TEAMS] bulk-search rows=${rows.length} matchedRows=${matchedRows} teamsFound=${matchedTeamIds.size}`);
    res.json({
      results,
      matchedRows,
      unmatchedRows: rows.length - matchedRows,
      totalTeamsFound: matchedTeamIds.size,
    });
  } catch (err) {
    console.error(`[ERROR] team=bulk-search-failed msg=${err.message}`);
    res.status(500).json({ error: err.message });
  }
};

// Writes `setOps` (already validated) and re-syncs every MatchData that
// snapshotted this team. Shared by updateTeam and the owner's approval of a
// public edit (publicTeams.controller.js). Returns the lean team or null.
async function writeTeamChanges(teamId, setOps) {
  const updatedTeam = await Team.findByIdAndUpdate(teamId, { $set: setOps }, { new: true, runValidators: true }).lean();
  if (!updatedTeam) return null;
  // Any match already created for this team snapshotted its display fields
  // into MatchData at creation time (see createMatchDataForMatchDoc) and
  // never re-reads from Team afterwards. Re-run the same reconciliation a
  // Group-slot resave already triggers so a rename/logo change here shows
  // up in already-created matches too, instead of only in future ones.
  if (setOps.teamFullName || setOps.teamTag || setOps.logo !== undefined || setOps.teamFlag !== undefined) {
    Group.find({ 'slots.team': updatedTeam._id }).select('_id').lean()
      .then(groups => Promise.all(groups.map(g => syncMatchDataTeamsForGroup(g._id))))
      .catch(err => console.error(`[TEAMS] Failed to sync MatchData after team update id=${teamId}:`, err.message));
  }
  console.log(`[TEAMS] updated id=${teamId} players=${updatedTeam.players.length}`);
  return updatedTeam;
}

// ─── Update team info (atomic — no full-doc load/save) ─────────────────
const updateTeam = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid team id' });
    }
    const { teamFullName, teamTag, logo, teamFlag, players } = req.body;

    if (players !== undefined && !Array.isArray(players)) {
      return res.status(400).json({ error: 'players must be an array' });
    }
    if (Array.isArray(players) && players.length > MAX_PLAYERS) {
      return res.status(400).json({ error: `players cannot exceed ${MAX_PLAYERS}` });
    }

    const setOps = {};
    if (teamFullName) setOps.teamFullName = teamFullName;
    if (teamTag) setOps.teamTag = teamTag;
    if (logo !== undefined) setOps.logo = logo;
    if (teamFlag !== undefined) setOps.teamFlag = teamFlag;
    if (players) setOps.players = normalizePlayers(players, (await getTeamDefaults()).defaultPlayerPhoto);

    if (Object.keys(setOps).length === 0) {
      return res.status(400).json({ error: 'No valid fields to update' });
    }

    const existing = await Team.findById(req.params.id).select('createdBy').lean();
    if (!existing) return res.status(404).json({ error: 'Team not found' });
    if (!(await canMutateTeam(req, existing.createdBy))) {
      return res.status(403).json({ error: 'Not authorized to update this team' });
    }

    if (players) {
      const validation = validatePlayerIds(players);
      if (!validation.ok) return res.status(400).json({ error: validation.error });
    }

    const updatedTeam = await writeTeamChanges(req.params.id, setOps);
    if (!updatedTeam) return res.status(404).json({ error: 'Team not found' });
    res.json(sanitizeTeam(updatedTeam, req.session?.userId));
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ error: DUPLICATE_TAG_INDEX_MSG });
    }
    console.error(`[ERROR] team=update-failed msg=${err.message}`);
    res.status(400).json({ error: err.message });
  }
};

// ─── Delete team by ID ───────────────────────────────────────────────────
const deleteTeam = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid team id' });
    }
    const existing = await Team.findById(req.params.id).select('createdBy').lean();
    if (!existing) return res.status(404).json({ error: 'Team not found' });
    if (!(await canDeleteTeam(req, existing.createdBy))) {
      return res.status(403).json({ error: "Only admins, sub-admins, official accounts and the team's creator can delete teams" });
    }

    const deleted = await Team.findByIdAndDelete(req.params.id).lean();
    if (!deleted) return res.status(404).json({ error: 'Team not found' });
    console.log(`[TEAMS] deleted id=${req.params.id}`);
    res.json({ message: 'Team deleted successfully' });
  } catch (err) {
    console.error(`[ERROR] team=delete-failed msg=${err.message}`);
    res.status(500).json({ error: err.message });
  }
};

// ─── Add a player to a team (atomic $push) ──────────────────────────────
const addPlayerToTeam = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid team id' });
    }
    const { playerName, playerId, photo } = req.body;
    if (!playerName) return res.status(400).json({ error: 'Player name is required' });
    if (typeof playerId !== 'string' || !playerId.trim()) {
      return res.status(400).json({ error: 'playerId (PUBG ID) is required' });
    }

    const finalPhoto = hasText(photo) ? photo : (await getTeamDefaults()).defaultPlayerPhoto;

    const existing = await Team.findById(id).select('createdBy').lean();
    if (!existing) return res.status(404).json({ error: 'Team not found' });
    if (!(await canMutateTeam(req, existing.createdBy))) {
      return res.status(403).json({ error: 'Not authorized to modify this team' });
    }

    const validation = validatePlayerIds([{ playerName, playerId }]);
    if (!validation.ok) return res.status(400).json({ error: validation.error });

    // Guard the roster size cap atomically via a conditional filter —
    // avoids a separate read just to count players.
    const team = await Team.findOneAndUpdate(
      { _id: id, $expr: { $lt: [{ $size: '$players' }, MAX_PLAYERS] } },
      { $push: { players: { playerName, playerId, photo: finalPhoto } } },
      { new: true, runValidators: true }
    ).lean();

    if (!team) {
      const exists = await Team.exists({ _id: id });
      if (!exists) return res.status(404).json({ error: 'Team not found' });
      return res.status(400).json({ error: `Team already has the maximum of ${MAX_PLAYERS} players` });
    }

    console.log(`[TEAMS] player-added teamId=${id} playerName=${playerName}`);
    res.status(201).json(sanitizeTeam(team, req.session?.userId));
  } catch (err) {
    console.error(`[ERROR] team=add-player-failed msg=${err.message}`);
    res.status(400).json({ error: err.message });
  }
};

// ─── Remove a single player from a team (atomic $pull) ──────────────────
const removePlayerFromTeam = async (req, res) => {
  try {
    const { id, playerId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(playerId)) {
      return res.status(400).json({ error: 'Invalid team id or player id' });
    }

    const existing = await Team.findById(id).select('createdBy').lean();
    if (!existing) return res.status(404).json({ error: 'Team not found' });
    if (!(await canMutateTeam(req, existing.createdBy))) {
      return res.status(403).json({ error: 'Not authorized to modify this team' });
    }

    const team = await Team.findByIdAndUpdate(
      id,
      { $pull: { players: { _id: playerId } } },
      { new: true }
    ).lean();

    if (!team) return res.status(404).json({ error: 'Team not found' });

    console.log(`[TEAMS] player-removed teamId=${id} playerId=${playerId}`);
    res.json({ message: 'Player removed successfully', team: sanitizeTeam(team, req.session?.userId) });
  } catch (err) {
    console.error(`[ERROR] team=remove-player-failed msg=${err.message}`);
    res.status(500).json({ error: err.message });
  }
};

// ─── Remove multiple players from a team (atomic $pull with $in) ───────
const removeMultiplePlayersFromTeam = async (req, res) => {
  try {
    const { id } = req.params;
    const { playerIds } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid team id' });
    }
    if (!Array.isArray(playerIds) || playerIds.length === 0) {
      return res.status(400).json({ error: 'playerIds array is required' });
    }
    const invalid = playerIds.find(pid => !mongoose.Types.ObjectId.isValid(pid));
    if (invalid) {
      return res.status(400).json({ error: `Invalid player id: ${invalid}` });
    }

    const existing = await Team.findById(id).select('createdBy').lean();
    if (!existing) return res.status(404).json({ error: 'Team not found' });
    if (!(await canMutateTeam(req, existing.createdBy))) {
      return res.status(403).json({ error: 'Not authorized to modify this team' });
    }

    const team = await Team.findByIdAndUpdate(
      id,
      { $pull: { players: { _id: { $in: playerIds } } } },
      { new: true }
    ).lean();

    if (!team) return res.status(404).json({ error: 'Team not found' });

    console.log(`[TEAMS] players-removed teamId=${id} count=${playerIds.length}`);
    res.json({ message: 'Players removed successfully', team: sanitizeTeam(team, req.session?.userId) });
  } catch (err) {
    console.error(`[ERROR] team=remove-multiple-failed msg=${err.message}`);
    res.status(500).json({ error: err.message });
  }
};

module.exports = {
  // Shared with publicTeams.controller.js.
  normalizePlayers,
  validatePlayerIds,
  writeTeamChanges,
  createTeam,
  bulkImportTeams,
  checkBulkImportTags,
  bulkSearchTeams,
  getAllTeams,
  getTeamById,
  updateTeam,
  deleteTeam,
  addPlayerToTeam,
  removePlayerFromTeam,
  removeMultiplePlayersFromTeam,
};