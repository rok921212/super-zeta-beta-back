const mongoose = require('mongoose');
const Schema = mongoose.Schema; // ✅ add this

const tournamentSchema = new mongoose.Schema({
  tournamentName: { type: String, required: true },
  torLogo: { type: String },
  day: { type: String },
  primaryColor: { type: String },
  secondaryColor: { type: String },
  overlayBg: { type: String },
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true }, // Assuming userId is required
  // Event codes: one per team of this tournament, given to that team so it
  // can send changes from the public team page (publicTeams.controller.js).
  // Hidden from every normal read; only the owner sees them (copy button in
  // the Groups page).
  teamEditCodes: {
    type: [{ _id: false, team: { type: Schema.Types.ObjectId, ref: 'Team' }, code: String }],
    select: false,
    default: undefined,
  },

});

// The per-user list, newest first (getTournaments).
tournamentSchema.index({ userId: 1, _id: -1 });
tournamentSchema.index({ 'teamEditCodes.code': 1 }, { sparse: true });

module.exports = mongoose.model('Tournament', tournamentSchema);
