// Event codes and public team edits (controller/publicTeams.controller.js).
//   router        → /api         (owner, signed in)
//   publicRouter  → /api/public  (no login; rate limited in the controller)
const express = require('express');
const requireAuth = require('../authMiddleware.js');
const c = require('../controller/publicTeams.controller.js');

const router = express.Router();
router.get('/team-edit-codes/:tournamentId', requireAuth, c.getEditCodes);
router.post('/team-edit-codes/:tournamentId/:teamId/regenerate', requireAuth, c.regenerateEditCode);
router.get('/team-edits', requireAuth, c.listEdits);
router.post('/team-edits/:teamId/:editId/approve', requireAuth, c.approveEdit);
router.post('/team-edits/:teamId/:editId/reject', requireAuth, c.rejectEdit);

const { cacheMiddleware } = require('../middleware/cache.js');

const publicRouter = express.Router();
// Extra player poses for overlays: same answer for everyone, cached 5 min.
publicRouter.get('/tournaments/:tournamentId/player-photos', cacheMiddleware(300, (req) => `photos:${req.params.tournamentId}`), c.getPlayerPhotos);
publicRouter.post('/team-edits/lookup', c.lookupByCode);
publicRouter.post('/team-edits', c.submitEdit);

module.exports = { router, publicRouter };
