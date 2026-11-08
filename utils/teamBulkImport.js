// Decides, per CSV team, whether bulk-import creates a new team or updates
// an existing one. Tags are not unique any more, so the caller says which:
//   action 'create'            → always a new team, even if the tag is taken
//   action 'update' + targetId → that exact team (must be one the user may change)
//   no action                  → create when no team the user may change has
//                                 this tag; otherwise 'needs-decision' (nothing
//                                 is written — the importer must ask the user)
// Pure: no DB access, so the rules are unit-tested in test/teamBulkImport.test.cjs.

const NEEDS_DECISION = 'needs-decision';

// Same rule as canMutateTeam in teams.controller.js.
function canChange(team, userId, isAdmin) {
  return isAdmin || !team.createdBy || String(team.createdBy) === String(userId);
}

function hiddenFrom(team, userId) {
  return !!(userId && team.hiddenBy?.some(id => String(id) === String(userId)));
}

// Teams the user could pick as an update target for this tag.
function candidatesFor(teamsWithTag, userId, isAdmin) {
  return (teamsWithTag || []).filter(t => canChange(t, userId, isAdmin) && !hiddenFrom(t, userId));
}

/**
 * @param raw        one CSV team from the request ({ teamTag, action?, targetId? })
 * @param ctx        { byTag: Map<tag, Team[]>, byId: Map<id, Team>, userId, isAdmin }
 * @returns { kind: 'create' } | { kind: 'update', team } | { kind: 'fail', reason }
 */
function planRow(raw, ctx) {
  const { byTag, byId, userId, isAdmin } = ctx;
  const action = raw?.action;
  if (action === 'create') return { kind: 'create' };
  if (action === 'update') {
    const team = raw.targetId ? byId.get(String(raw.targetId)) : null;
    if (!team) return { kind: 'fail', reason: 'The team picked to update no longer exists' };
    if (!canChange(team, userId, isAdmin)) return { kind: 'fail', reason: 'Not allowed to update that team' };
    return { kind: 'update', team };
  }
  if (action !== undefined && action !== null && action !== '') {
    return { kind: 'fail', reason: `Unknown action "${action}"` };
  }
  const candidates = candidatesFor(byTag.get(raw.teamTag), userId, isAdmin);
  if (candidates.length) return { kind: 'fail', reason: NEEDS_DECISION };
  return { kind: 'create' };
}

module.exports = { planRow, candidatesFor, canChange, NEEDS_DECISION };
