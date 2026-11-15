// models/teams.model.js
const mongoose = require('mongoose');
const { Schema } = mongoose;

const PlayerSchema = new Schema({
  playerName: { type: String, required: true },
  playerId: { type: String },
  photo: { type: String },
  // More poses of the same player. Overlays pick one of photo + photos at
  // random each time a player card mounts (front Themes/shared/playerPhoto.ts).
  photos: { type: [String], default: undefined },
  hiddenBy: [{ type: Schema.Types.ObjectId, ref: 'User' }],
});

// A change a public editor sent with the team's event code
// (publicTeams.controller.js). Applied only when the tournament owner
// approves it. Kept on the team (no new collection: the main cluster is at
// its collection cap), hidden from every normal read (select: false).
const PendingEditSchema = new Schema({
  code: { type: String, required: true },
  tournamentId: { type: Schema.Types.ObjectId, ref: 'Tournament', required: true },
  ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  submitterTeamName: { type: String, required: true },
  ip: { type: String },
  changes: { type: Schema.Types.Mixed, required: true },
  before: { type: Schema.Types.Mixed },
  status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
  decidedAt: { type: Date },
}, { timestamps: { createdAt: true, updatedAt: false } });

const TeamSchema = new Schema({
  teamFullName: { type: String, required: true },
  // Not unique: two teams may share a tag (the CSV import asks update-or-create).
  // The old unique index is removed by scripts/drop-teamtag-unique.js.
  teamTag: { type: String, required: true, index: true },
  logo: { type: String },
  teamFlag: { type: String },
  createdBy: { type: Schema.Types.ObjectId, ref: 'User' }, // owner; null = legacy/unclaimed team
  hiddenBy: [{ type: Schema.Types.ObjectId, ref: 'User' }],
  players: [PlayerSchema],
  pendingEdits: { type: [PendingEditSchema], select: false, default: undefined },
}, { timestamps: true });

TeamSchema.index({ teamFullName: 1 });
TeamSchema.index({ hiddenBy: 1 });
TeamSchema.index({ createdAt: -1 });
TeamSchema.index({ 'pendingEdits.ownerId': 1 }, { sparse: true });

// Team edits change roster names/photos the live tick reads via populated groups.
const { attachWriteEpochHooks, rosterEpoch } = require("../utils/writeEpoch");
attachWriteEpochHooks(TeamSchema, rosterEpoch, "tournamentId");

module.exports = mongoose.model('Team', TeamSchema);