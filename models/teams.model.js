// models/teams.model.js
const mongoose = require('mongoose');
const { Schema } = mongoose;

const PlayerSchema = new Schema({
  playerName: { type: String, required: true },
  playerId: { type: String },
  photo: { type: String },
  hiddenBy: [{ type: Schema.Types.ObjectId, ref: 'User' }],
});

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
}, { timestamps: true });

TeamSchema.index({ teamFullName: 1 });
TeamSchema.index({ hiddenBy: 1 });
TeamSchema.index({ createdAt: -1 });

// Team edits change roster names/photos the live tick reads via populated groups.
const { attachWriteEpochHooks, rosterEpoch } = require("../utils/writeEpoch");
attachWriteEpochHooks(TeamSchema, rosterEpoch, "tournamentId");

module.exports = mongoose.model('Team', TeamSchema);