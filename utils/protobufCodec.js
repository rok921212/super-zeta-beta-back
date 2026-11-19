// Protobuf encoder for the public-overlay broadcasts (liveMatchUpdate /
// overallDataUpdate on round:${tid}:${rid}:* rooms). Generated from
// proto/overlay.proto via `npm run proto:gen` (pbjs + pbts) — see that file
// for the schema and the reasoning behind each field.
//
// Unlike msgpackCodec.js's encodeMsgpack, this is NOT a generic "encode
// whatever object you hand it" function — protobuf requires the input to
// already match the message definition (right field names, right types,
// `id` normalized from teamId ?? _id, etc.), same allowlisting
// Bulkpublic.controller.js's slimMatchDataForList already does for a
// different tier. That's what the toProto* mappers below do.
const proto = require('../proto/overlay.pb.js').overlay;
const { normalizeWireValue } = require('./wireNormalize');

// int32 proto fields require an exact integer; upstream data (game telemetry,
// summed aggregates) isn't guaranteed to be — truncate at the wire boundary
// so a stray float never breaks encoding regardless of which layer let it through.
const toInt32 = (v) => Math.trunc(Number(v)) || 0;

// Player-level delta (matchTeamDiff.js's computeChangedPlayers /
// computeChangedPlayerFields) may hand this mapper a PARTIAL player object —
// only the identity fields plus whatever else actually changed since the
// last tick. The fields below are declared `optional` in overlay.proto
// specifically so an absent one costs 0 wire bytes instead of falsely
// encoding "changed to 0/false" — so each is only set on the output when
// the source object actually has it, never defaulted. Only reachable on a
// genuinely-new player (no `previous` in computeChangedPlayerFields, so the
// FULL object is handed through) does every field end up present anyway.
const OPTIONAL_INT_FIELDS = [
  'health', 'healthMax', 'liveState', 'killNum', 'killNumBeforeDie',
  'gotAirDropNum', 'maxKillDistance', 'damage', 'killNumInVehicle',
  'killNumByGrenade', 'rank', 'headShotNum', 'survivalTime', 'driveDistance',
  'marchDistance', 'assists', 'knockouts', 'rescueTimes',
  'useSmokeGrenadeNum', 'useFragGrenadeNum', 'useBurnGrenadeNum',
  'useFlashGrenadeNum', 'contribution', 'heal', 'recallsUsed',
];
const OPTIONAL_BOOL_FIELDS = ['isFiring', 'bHasDied', 'isOutsideBlueCircle'];
// Display strings — `optional` in overlay.proto. matchTeamDiff.js only puts
// one on a delta player when it actually changed (or the player is brand
// new), so set it here only when the source object carries it; an absent one
// is 0 wire bytes and the client keeps its last-known value.
const OPTIONAL_STRING_FIELDS = [
  'playerName', 'playerOpenId', 'picUrl', 'showPicUrl', 'character', 'teamName',
];

function toProtoPlayer(p) {
  if (!p) return null;
  const out = {
    uId: String(p.uId ?? ''),
    teamIdfromApi: toInt32(p.teamIdfromApi),
    teamId: toInt32(p.teamId),
    // p._id is a Mongoose ObjectId instance here (pre-normalization) or
    // already a hex string if this player object was itself already
    // normalized upstream — String() handles both.
    docId: String(p._id ?? ''),
    // AIKillNum / BossKillNum / inDamage / outsideBlueCircleTime /
    // PoisonTotalDamage / UseSelfRescueTime / UseEmergencyCallTime are
    // `reserved` in overlay.proto — confirmed dead weight (no view reads
    // any of them), so they're simply not on the wire any more.
  };

  for (const key of OPTIONAL_STRING_FIELDS) {
    if (p[key] !== undefined) out[key] = String(p[key] ?? '');
  }
  if (p.location !== undefined) {
    const loc = p.location || {};
    out.location = { x: Number(loc.x) || 0, y: Number(loc.y) || 0, z: Number(loc.z) || 0 };
  }
  for (const key of OPTIONAL_INT_FIELDS) {
    if (p[key] !== undefined) out[key] = toInt32(p[key]);
  }
  for (const key of OPTIONAL_BOOL_FIELDS) {
    if (p[key] !== undefined) out[key] = !!p[key];
  }

  return out;
}

const OPTIONAL_TEAM_STRING_FIELDS = ['teamName', 'teamTag', 'teamLogo', 'teamFlag'];

function toProtoTeam(t) {
  if (!t) return null;
  const normalized = normalizeWireValue(t);
  const out = {
    teamId: String(normalized.teamId ?? ''),
    docId: String(normalized._id ?? ''),
    slot: toInt32(normalized.slot),
    placePoints: toInt32(normalized.placePoints),
    rank: toInt32(normalized.rank),
    wwcd: toInt32(normalized.wwcd),
    matchesPlayed: toInt32(normalized.matchesPlayed),
    players: (normalized.players || []).map(toProtoPlayer).filter(Boolean),
  };
  for (const key of OPTIONAL_TEAM_STRING_FIELDS) {
    if (normalized[key] !== undefined) out[key] = String(normalized[key] ?? '');
  }
  return out;
}

function toProtoMatchDataPayload(memoryMatch) {
  const out = {
    matchId: String(memoryMatch.matchId ?? ''),
    teams: (memoryMatch.teams || []).map(toProtoTeam).filter(Boolean),
  };
  // Dropped-delta gap detection — see liveSeqByUserMatch's comment in
  // pubgApiMatchData.controller.js. Optional field: undefined on any
  // caller that doesn't stamp one (there are none left, but this stays
  // additive/back-compat regardless).
  if (memoryMatch.seq !== undefined) out.seq = toInt32(memoryMatch.seq);
  return out;
}

function toProtoOverallDataPayload(overallPayload) {
  const normalized = normalizeWireValue(overallPayload);
  return {
    tournamentId: String(normalized.tournamentId ?? ''),
    roundId: String(normalized.roundId ?? ''),
    matchId: String(normalized.matchId ?? ''),
    teams: (normalized.teams || []).map(toProtoTeam).filter(Boolean),
    createdAt: normalized.createdAt || '',
  };
}

const MESSAGE_TYPES = {
  MatchDataPayload: proto.MatchDataPayload,
  OverallDataPayload: proto.OverallDataPayload,
};

// A socket can be a member of BOTH a round:...:matchData/overall room
// (protobuf, if negotiated) AND the user:${userId} dashboard room
// (msgpack, if negotiated — see pubgApiMatchData.controller.js) AT THE
// SAME TIME, e.g. an operator viewing the public overlay in the same
// logged-in browser tab. Both rooms reuse the exact same event names
// ('liveMatchUpdate'/'overallDataUpdate'), and socket.io-client's
// `socket.on(event, ...)` can't tell which room a given broadcast came
// from — so the client sees plain binary data either way and needs a way
// to tell msgpack and protobuf apart. Prefixing every protobuf payload
// with 0xC1 solves this safely: the msgpack spec formally reserves 0xC1 as
// "never used" (https://github.com/msgpack/msgpack/blob/master/spec.md),
// so no genuine msgpack stream this codebase produces can ever start with
// that byte — zero collision risk. Client: check byte 0 before decoding;
// see PublicThemeRenderer.tsx's decodeWireMessage.
const PROTOBUF_MARKER_BYTE = 0xc1;

// encodeProtobuf('MatchDataPayload', toProtoMatchDataPayload(memoryMatch))
function encodeProtobuf(messageTypeName, mappedData) {
  const MessageType = MESSAGE_TYPES[messageTypeName];
  if (!MessageType) {
    throw new Error(`[protobufCodec] unknown message type "${messageTypeName}"`);
  }
  const verifyError = MessageType.verify(mappedData);
  if (verifyError) {
    // Fail loudly rather than silently shipping a corrupt/truncated frame —
    // this is the hot per-tick emit path, so a bad mapper output here would
    // otherwise show up as a confusing client-side decode/render bug much
    // later, far from its actual cause.
    console.error(`[bw][protobuf] ${messageTypeName}.verify() failed: ${verifyError}`, mappedData);
    throw new Error(`[protobufCodec] ${messageTypeName} verify failed: ${verifyError}`);
  }
  const message = MessageType.create(mappedData);
  const body = MessageType.encode(message).finish();
  return Buffer.concat([Buffer.from([PROTOBUF_MARKER_BYTE]), Buffer.from(body)]);
}

module.exports = {
  encodeProtobuf,
  toProtoPlayer,
  toProtoTeam,
  toProtoMatchDataPayload,
  toProtoOverallDataPayload,
};
