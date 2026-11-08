const test = require('node:test');
const assert = require('node:assert/strict');
const { planRow, candidatesFor, NEEDS_DECISION } = require('../utils/teamBulkImport');

const ME = 'u1';
const mine = { _id: 't1', teamTag: 'ALP', createdBy: ME };
const legacy = { _id: 't2', teamTag: 'ALP', createdBy: null };
const theirs = { _id: 't3', teamTag: 'BRV', createdBy: 'u2' };
const hidden = { _id: 't4', teamTag: 'HID', createdBy: ME, hiddenBy: [ME] };

const ctx = (isAdmin = false) => ({
  byTag: new Map([['ALP', [mine, legacy]], ['BRV', [theirs]], ['HID', [hidden]]]),
  byId: new Map([mine, legacy, theirs, hidden].map(t => [t._id, t])),
  userId: ME,
  isAdmin,
});

test('no action + a tag the user can change → needs a decision, nothing written', () => {
  assert.deepEqual(planRow({ teamTag: 'ALP' }, ctx()), { kind: 'fail', reason: NEEDS_DECISION });
});

test('no action + new tag → created directly', () => {
  assert.deepEqual(planRow({ teamTag: 'NEW' }, ctx()), { kind: 'create' });
});

test("no action + tag only another account uses → created (that team isn't the user's)", () => {
  assert.deepEqual(planRow({ teamTag: 'BRV' }, ctx()), { kind: 'create' });
});

test('hidden teams are not offered as update targets', () => {
  assert.deepEqual(planRow({ teamTag: 'HID' }, ctx()), { kind: 'create' });
});

test('create with an existing tag → a second team', () => {
  assert.deepEqual(planRow({ teamTag: 'ALP', action: 'create' }, ctx()), { kind: 'create' });
});

test('update picks the exact target', () => {
  assert.equal(planRow({ teamTag: 'ALP', action: 'update', targetId: 't2' }, ctx()).team, legacy);
});

test("update on another account's team is refused unless admin", () => {
  assert.equal(planRow({ teamTag: 'BRV', action: 'update', targetId: 't3' }, ctx()).kind, 'fail');
  assert.equal(planRow({ teamTag: 'BRV', action: 'update', targetId: 't3' }, ctx(true)).kind, 'update');
});

test('update with a missing target or bad action fails', () => {
  assert.equal(planRow({ teamTag: 'ALP', action: 'update', targetId: 'gone' }, ctx()).kind, 'fail');
  assert.equal(planRow({ teamTag: 'ALP', action: 'merge' }, ctx()).kind, 'fail');
});

test('candidatesFor lists mine + legacy, not others', () => {
  assert.deepEqual(candidatesFor([mine, legacy, theirs], ME, false).map(t => t._id), ['t1', 't2']);
});
