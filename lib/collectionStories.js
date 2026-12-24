/**
 * Collection stories: the "video + text" section on the product page, shown for every
 * product of a Shopify collection in place of "Story Behind The Product".
 *
 * Stored in one document, settings { key: 'collection_stories' }, edited in
 * Dashboard → Collection Story. Until it is saved there for the first time,
 * DEFAULT_STORIES is used.
 */

const { getServerCache, invalidateCache } = require('./cache');

const SETTINGS_KEY = 'collection_stories';
const CACHE_KEY = 'collection-stories';
const CACHE_TTL_MS = 60 * 1000;
const LIMITS = { stories: 50, eyebrow: 60, heading: 120, body: 1500 };

const DEFAULT_STORIES = [
  {
    collectionHandle: 'hexa-moving-diamond',
    active: true,
    video: 'https://cdn.shopify.com/videos/c/vp/4e26a6aa6a954ccc8362f0a26ba6afcb/4e26a6aa6a954ccc8362f0a26ba6afcb.HD-720p-4.5Mbps-106350702.mp4',
    eyebrow: 'Hexa Moving Diamonds',
    heading: 'An Affair with Movement',
    body: [
      'She moves to many rhythms. The quiet flow of yoga, the energy of a workout, the exhilaration of a dance.',
      'Inspired by her ever-moving spirit, Hexa Moving Diamonds are crafted to move with her. With every gesture, the diamonds dance, transforming movement into light.',
      'This season, celebrate the joy of moving to your own rhythm.',
    ].join('\n\n'),
  },
];

const text = (value) => (typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : '');

/** Accepts a handle or a pasted collection link. */
function toHandle(value) {
  const raw = text(value).toLowerCase();
  const fromLink = raw.match(/\/collections\/([^/?#\s]+)/);
  return fromLink ? fromLink[1] : raw;
}

function isShopifyVideo(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'cdn.shopify.com' && /\.(mp4|webm|mov)$/i.test(url.pathname);
  } catch {
    return false;
  }
}

/** Returns { stories } ready to save, or { error } naming the story to fix. */
function cleanStories(input) {
  if (!Array.isArray(input)) return { error: 'A list of stories is required.' };
  if (input.length > LIMITS.stories) return { error: `At most ${LIMITS.stories} stories are allowed.` };

  const seen = new Set();
  const stories = [];
  for (const [index, item] of input.entries()) {
    const story = {
      collectionHandle: toHandle(item?.collectionHandle),
      active: item?.active !== false,
      video: text(item?.video),
      eyebrow: text(item?.eyebrow),
      heading: text(item?.heading),
      body: text(item?.body),
    };
    const bad = (message) => ({ error: `Story ${index + 1}: ${message}` });
    if (!/^[\p{L}\p{N}_-]+$/u.test(story.collectionHandle)) return bad('enter the collection handle or link.');
    if (seen.has(story.collectionHandle)) return bad(`"${story.collectionHandle}" already has a story.`);
    if (!isShopifyVideo(story.video)) return bad('enter a Shopify video link (https://cdn.shopify.com/… ending in .mp4).');
    if (!story.heading) return bad('enter a heading.');
    if (!story.body) return bad('enter the text.');
    for (const field of ['eyebrow', 'heading', 'body']) {
      if (story[field].length > LIMITS[field]) return bad(`the ${field === 'eyebrow' ? 'small title' : field === 'body' ? 'text' : field} is longer than ${LIMITS[field]} characters.`);
    }
    seen.add(story.collectionHandle);
    stories.push(story);
  }
  return { stories };
}

async function readStories(db) {
  const saved = await db.collection('settings').findOne({ key: SETTINGS_KEY });
  return Array.isArray(saved?.stories) ? saved.stories : DEFAULT_STORIES;
}

const getActiveStories = (db) =>
  getServerCache(CACHE_KEY, async () => (await readStories(db)).filter((s) => s.active), { ttlMs: CACHE_TTL_MS });

async function saveStories(db, stories, username) {
  await db.collection('settings').updateOne(
    { key: SETTINGS_KEY },
    { $set: { stories, updatedAt: new Date(), updatedBy: username } },
    { upsert: true }
  );
  invalidateCache(CACHE_KEY); // other server instances follow within a minute
  return stories;
}

module.exports = { DEFAULT_STORIES, cleanStories, readStories, getActiveStories, saveStories };
