// Run: node --test test/collectionStories.test.js   (no database or network)
const test = require('node:test');
const assert = require('node:assert/strict');
const { clearAllCache } = require('../lib/cache');
const { DEFAULT_STORIES, cleanStories, readStories, getActiveStories, saveStories } = require('../lib/collectionStories');

const [HEXA] = DEFAULT_STORIES;
function fakeDb(doc = null) {
  const state = { doc };
  return {
    state,
    collection: () => ({
      findOne: async () => state.doc,
      updateOne: async (filter, { $set }) => { state.doc = { ...filter, ...$set }; },
    }),
  };
}

test('the built-in Hexa story passes its own checks and shows until something is saved', async () => {
  assert.deepEqual(cleanStories(DEFAULT_STORIES), { stories: DEFAULT_STORIES });
  assert.deepEqual(await readStories(fakeDb()), DEFAULT_STORIES);
});
test('an empty saved list stays empty', async () => {
  assert.deepEqual(await readStories(fakeDb({ stories: [] })), []);
});
test('the website gets active stories only, and a save shows at once', async () => {
  clearAllCache();
  const db = fakeDb();
  assert.equal((await getActiveStories(db)).length, 1);
  await saveStories(db, [{ ...HEXA, active: false }], 'tester');
  assert.deepEqual(await getActiveStories(db), []);
  assert.equal((await readStories(db)).length, 1);
});
test('a pasted collection link becomes the handle', () => {
  const link = 'https://www.lucirajewelry.com/collections/Hexa-Moving-Diamond?sort=new';
  assert.equal(cleanStories([{ ...HEXA, collectionHandle: link }]).stories[0].collectionHandle, 'hexa-moving-diamond');
});
test('incomplete, duplicate or unsafe entries are refused', () => {
  const refused = [
    [{ ...HEXA, collectionHandle: '' }],
    [{ ...HEXA, collectionHandle: 'two words' }],
    [HEXA, HEXA],
    [{ ...HEXA, video: 'https://example.com/a.mp4' }],
    [{ ...HEXA, video: 'https://cdn.shopify.com/s/files/photo.jpg' }],
    [{ ...HEXA, video: 'javascript:alert(1)' }],
    [{ ...HEXA, heading: ' ' }],
    [{ ...HEXA, body: '' }],
    [{ ...HEXA, body: 'x'.repeat(1501) }],
    [null],
    'nope',
  ];
  for (const input of refused) assert.ok(cleanStories(input).error, JSON.stringify(input).slice(0, 80));
});
