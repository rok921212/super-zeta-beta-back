// routes/match.routes.js
const express = require('express');
const router = express.Router();
const matchController = require('../controller/match.controller.js');
const requireAuth = require('../authMiddleware.js'); // ✅ import middleware
const { cacheMiddleware, invalidateCacheMiddleware } = require('../middleware/cache.js');

// Snapshot the current in-memory live match state to MongoDB (operator
// "SAVE DATA" button). Idempotent overwrite of the one MatchData doc — does
// NOT finalize the match or touch the socket/relay/polling. Resolves the
// current match from the round's isSelected MatchSelection when no matchId is
// given. No cache middleware here: the public bulk/overall caches use the
// `round:<tid>:<rid>` resource scope, which the controller busts directly.
router.post(
  '/match/save-current',
  requireAuth,
  matchController.saveCurrentMatchData
);

// HTTP RECOVER (desktop app button): same as save-current, but the body also
// carries `snapshot`, the game's full player list the desktop read over HTTP
// from ob.exe (:10086) because its socket dropped. Applied to the live state,
// then saved to MongoDB in the same request. The body may arrive gzip-encoded
// (express.json inflates it).
router.post(
  '/match/http-recover',
  requireAuth,
  matchController.saveCurrentMatchData
);

// Create a match inside specific tournament and round
router.post(
  '/tournaments/:tournamentId/rounds/:roundId/matches',
  requireAuth,
  invalidateCacheMiddleware((req) => [
    `cache:/api/tournaments/${req.params.tournamentId}/matches`,
    `cache:/api/rounds/${req.params.roundId}/matches`,
    `cache:/api/tournaments/${req.params.tournamentId}/rounds/${req.params.roundId}/matches`,
  ]),
  matchController.createMatchInRoundInTournament
);

// Caller's match count vs. their maxMatches cap (for the dashboard limit banner).
// Declared BEFORE '/matches/:id' so "usage" isn't captured as an :id.
router.get(
  '/matches/usage',
  requireAuth,
  matchController.getMatchUsage
);

// Get match by ID
router.get(
  '/matches/:id',
  requireAuth,
  cacheMiddleware(),
  matchController.getMatchById
);

// Get all matches in a tournament
router.get(
  '/tournaments/:tournamentId/matches',
  requireAuth,
  cacheMiddleware(),
  matchController.getMatchesByTournamentId
);

// Get all matches in a round
router.get(
  '/rounds/:roundId/matches',
  requireAuth,
  cacheMiddleware(),
  matchController.getMatchesByRoundId
);

// Get matches by tournament AND round
router.get(
  '/tournaments/:tournamentId/rounds/:roundId/matches',
  requireAuth,
  cacheMiddleware(),
  matchController.getMatchesByTournamentAndRound
);

// Repair: re-add group teams missing from the round's MatchData docs.
router.post(
  '/tournaments/:tournamentId/rounds/:roundId/matches/resync-teams',
  requireAuth,
  invalidateCacheMiddleware((req) => [
    `cache:/api/tournaments/${req.params.tournamentId}/matches`,
    `cache:/api/rounds/${req.params.roundId}/matches`,
    `cache:/api/tournaments/${req.params.tournamentId}/rounds/${req.params.roundId}/matches`,
  ]),
  matchController.resyncRoundMatchTeams
);

// Update a match
router.put(
  '/tournaments/:tournamentId/rounds/:roundId/matches/:id',
  requireAuth,
  invalidateCacheMiddleware((req) => [
    `cache:/api/matches/${req.params.id}`,
    `cache:/api/tournaments/${req.params.tournamentId}/matches`,
    `cache:/api/rounds/${req.params.roundId}/matches`,
    `cache:/api/tournaments/${req.params.tournamentId}/rounds/${req.params.roundId}/matches`,
  ]),
  matchController.updateMatch
);

// Delete a match
router.delete(
  '/tournaments/:tournamentId/rounds/:roundId/matches/:id',
  requireAuth,
  invalidateCacheMiddleware((req) => [
    `cache:/api/matches/${req.params.id}`,
    `cache:/api/tournaments/${req.params.tournamentId}/matches`,
    `cache:/api/rounds/${req.params.roundId}/matches`,
    `cache:/api/tournaments/${req.params.tournamentId}/rounds/${req.params.roundId}/matches`,
  ]),
  matchController.deleteMatch
);

module.exports = router;
