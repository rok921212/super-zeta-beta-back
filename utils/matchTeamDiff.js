// Team-level and player-level change detection for the public overlay's
// liveMatchUpdate/overallDataUpdate. Trims the outgoing payload down to only
// what actually changed since the last tick — team-level (skip a team
// entirely) AND, within a changed team, player-level + field-level (skip a
// player entirely, or send only the fields on it that actually changed) —
// instead of resending the whole match every ~2s. Safe because
// PublicThemeRenderer.tsx's processLiveMatchUpdate/handleOverallDataUpdate
// merge partial teams AND partial players by id, keeping the last-known
// value for anything absent from a given tick.
function teamKey(team) {
  return String(team?.teamId ?? team?._id ?? '');
}

function playerKey(player) {
  return String(player?.uId ?? player?.docId ?? player?._id ?? '');
}

// Same 13-field list pubgApiMatchData.controller.js's fingerprint gate uses
// to decide "did ANYTHING change this tick" (cheap array-compare, no
// crypto). Relocated here so the fingerprint gate and the player-level diff
// below share one source of truth instead of drifting — re-exported for the
// controller's existing import.
const TRACKED_FIELDS = [
  'killNum', 'health', 'damage', 'assists', 'knockouts',
  'liveState', 'bHasDied', 'headShotNum', 'survivalTime',
  'rescueTimes', 'inDamage', 'heal', 'rank', 'recallsUsed',
];

// Fields protobufCodec.js's toProtoPlayer already hardcodes to 0 regardless
// of input (confirmed dead weight — no front/src/Themes view reads any of
// them). Diffing/carrying these would be pure waste since they're collapsed
// to a constant on the wire no matter what value they hold here.
const DEAD_WEIGHT_PLAYER_FIELDS = new Set([
  'AIKillNum', 'BossKillNum', 'inDamage', 'outsideBlueCircleTime',
  'PoisonTotalDamage', 'UseSelfRescueTime', 'UseEmergencyCallTime',
]);

// Always included on any player that appears in a delta at all — needed to
// key / route / merge the player client-side. Kept NON-optional in
// overlay.proto (every one is cheap: short ids / small ints).
const PLAYER_ROUTING_FIELDS = ['uId', 'docId', '_id', 'teamIdfromApi', 'teamId'];

// Display strings — a Cloudinary URL each for picUrl/showPicUrl (~60-100 B),
// plus name/character/teamName. They change rarely, so an included player
// only carries one when it ACTUALLY changed since the previous tick (a
// brand-new player still gets the full object — see computeChangedPlayerFields).
// Declared `optional` in overlay.proto so an omitted one decodes as ABSENT,
// not "", and PublicThemeRenderer's merge keeps the last-known value.
const PLAYER_DISPLAY_FIELDS = [
  'playerName', 'playerOpenId', 'picUrl', 'showPicUrl', 'character', 'teamName',
];

// Back-compat union: "every field that isn't a live stat". The fingerprint
// gate and the verify-*-delta.js scripts import this to isolate stat changes.
const PLAYER_IDENTITY_FIELDS = [...PLAYER_ROUTING_FIELDS, ...PLAYER_DISPLAY_FIELDS];

function fieldsEqual(a, b) {
  // location is a nested {x,y,z} object; every other field here is a scalar.
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return a === b;
}

// Returns a player object containing the routing fields, plus any display
// string or live stat that actually differs from `previous` — or the full
// player object unchanged on a first-tick-for-this-player (no `previous`),
// same "first tick sends everything" rule computeChangedTeams uses for teams.
function computeChangedPlayerFields(current, previous) {
  if (!previous) return current;

  const out = {};
  for (const key of PLAYER_ROUTING_FIELDS) {
    if (current[key] !== undefined) out[key] = current[key];
  }
  // Display strings: only when they actually moved (name change, logo swap,
  // photo backfill) — otherwise the client keeps its last-known value.
  for (const key of PLAYER_DISPLAY_FIELDS) {
    if (current[key] !== undefined && !fieldsEqual(current[key], previous[key])) {
      out[key] = current[key];
    }
  }
  for (const key of Object.keys(current)) {
    if (
      PLAYER_ROUTING_FIELDS.includes(key) ||
      PLAYER_DISPLAY_FIELDS.includes(key) ||
      DEAD_WEIGHT_PLAYER_FIELDS.has(key)
    ) continue;
    if (!fieldsEqual(current[key], previous[key])) out[key] = current[key];
  }
  return out;
}

// Player-level counterpart to computeChangedTeams: only players that
// actually changed (beyond identity) survive into the output array. A
// player present only in `previousPlayers` (e.g. removed from the roster)
// is simply absent from the result — same as computeChangedTeams' handling
// of a removed team.
function computeChangedPlayers(currentPlayers, previousPlayers) {
  const prevByKey = new Map((previousPlayers || []).map((p) => [playerKey(p), p]));
  const changed = [];
  for (const player of currentPlayers || []) {
    const prevPlayer = prevByKey.get(playerKey(player));
    const diffed = computeChangedPlayerFields(player, prevPlayer);
    if (!prevPlayer) {
      changed.push(diffed);
      continue;
    }
    // "Did anything beyond routing change?" — a display-string-only change
    // (name/logo/photo) still counts, so filter out only PLAYER_ROUTING_FIELDS,
    // not the display fields.
    const changedKeys = Object.keys(diffed).filter((k) => !PLAYER_ROUTING_FIELDS.includes(k));
    if (changedKeys.length > 0) changed.push(diffed);
  }
  return changed;
}

// Deliberately a full-object comparison (JSON.stringify), not a reuse of
// TRACKED_FIELDS above — that list exists only to cheaply gate "did ANYTHING
// change this tick" and deliberately excludes location/isFiring/
// isOutsideBlueCircle/character/picUrl/teamName ("noise" for that narrower
// purpose). Reusing it here would silently skip a team whose only change is,
// say, position. A team is small (~4 players), so a full comparison is
// cheap — negligible next to the DB/roster work already done per tick — and
// has no field list to drift out of sync later.
// `location` is the one field that changes on nearly every tick for any
// alive/moving player, which otherwise forces computeChangedTeams to
// re-include most alive teams almost every tick. Views that don't render
// player position (the vast majority — see viewDataTiers.js) get this
// stripped so their room's payload only carries it when it actually
// matters. NOT applied to isFiring — that's a combat-stat field, not
// positional, and several core-tier views render off it.
const POSITIONAL_PLAYER_FIELDS = ['location'];

function stripPositionalFields(teams) {
  return (teams || []).map((team) => {
    if (!(team.players || []).some((p) => 'location' in p)) return team;
    return {
      ...team,
      players: team.players.map(({ location, ...rest }) => rest),
    };
  });
}

// Team display strings — teamLogo is a Cloudinary URL, teamName/teamTag short
// strings. Same treatment as PLAYER_DISPLAY_FIELDS: an already-known team
// only re-sends one when it changed. `optional` in overlay.proto.
const TEAM_DISPLAY_FIELDS = ['teamName', 'teamTag', 'teamLogo', 'teamFlag'];

function computeChangedTeams(currentTeams, previousTeams) {
  const prevByKey = new Map((previousTeams || []).map((t) => [teamKey(t), t]));
  const changed = [];
  for (const team of currentTeams || []) {
    const prevTeam = prevByKey.get(teamKey(team));
    if (!prevTeam) {
      changed.push(team); // brand-new team: send everything, unchanged behavior
      continue;
    }
    if (JSON.stringify(team) !== JSON.stringify(prevTeam)) {
      const trimmed = { ...team };
      for (const key of TEAM_DISPLAY_FIELDS) {
        if (key in trimmed && fieldsEqual(trimmed[key], prevTeam[key])) delete trimmed[key];
      }
      trimmed.players = computeChangedPlayers(team.players, prevTeam.players);
      changed.push(trimmed);
    }
  }
  return changed;
}

// Keyframe change detection. Fields that change on (nearly) every tick for a
// living player are left out: hashing them made every keyframe look
// "changed", so the full roster went out every LIVE_KEYFRAME_MS per room per
// account. Safe: a value a dropped delta carried is re-sent by the next delta,
// since these fields move again. stable=false hashes every field.
const crypto = require('crypto');
const KEYFRAME_HASH_SKIP = new Set(['survivalTime', 'location', 'marchDistance', 'driveDistance', 'outsideBlueCircleTime']);
function keyframeHashOf(teams, stable = true) {
  const json = stable
    // A dead player's values stop moving, so they stay in the hash: the keyframe
    // after death then carries the final survivalTime even if that delta dropped.
    ? JSON.stringify(teams, function (k, v) { return KEYFRAME_HASH_SKIP.has(k) && !this.bHasDied ? undefined : v; })
    : JSON.stringify(teams);
  return crypto.createHash('sha1').update(json).digest('base64');
}

module.exports = {
  keyframeHashOf,
  computeChangedTeams,
  computeChangedPlayers,
  computeChangedPlayerFields,
  stripPositionalFields,
  teamKey,
  playerKey,
  TRACKED_FIELDS,
  DEAD_WEIGHT_PLAYER_FIELDS,
  PLAYER_IDENTITY_FIELDS,
  PLAYER_ROUTING_FIELDS,
  PLAYER_DISPLAY_FIELDS,
  TEAM_DISPLAY_FIELDS,
  POSITIONAL_PLAYER_FIELDS,
};
