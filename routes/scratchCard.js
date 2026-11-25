/**
 * Signup scratch-card config (dashboard "Scratch Card Studio").
 * Mounted at /api/settings/signup-scratch-card — see lib/scratchCardConfig.js.
 *
 *   GET  /                      storefront payload (no coupon codes)
 *   GET  /admin                 full config for the dashboard
 *   POST /admin                 save { config, note?, updatedBy? }
 *   GET  /defaults              built-in default theme + config
 *   GET  /history               saved versions (newest first)
 *   POST /history/:id/restore   roll back to a saved version
 *   POST /reward-code           { label } → coupon code (account page fallback)
 */

const { ObjectId } = require('mongodb');
const {
  SETTINGS_KEY,
  HISTORY_COLLECTION,
  DEFAULT_THEME,
  DEFAULT_CONFIG,
  DEFAULT_DESKTOP_OVERRIDES,
  LEGACY_PRIZES,
  getConfig,
  saveConfig,
  toPublic,
  sanitizeConfig,
} = require('../lib/scratchCardConfig');

async function routes(fastify) {
  const db = fastify.mongo.db;

  fastify.get('/', async (request, reply) => {
    const config = await getConfig(db);
    // Short shared cache: edits show up within a minute, the popup never waits on Mongo.
    reply.header('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    return toPublic(config);
  });

  fastify.get('/admin', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const config = await getConfig(db, { fresh: true });
    return { config, publicPreview: toPublic(config) };
  });

  // theme.desktop carries the starting desktop overrides, so new themes get them too.
  fastify.get('/defaults', async () => ({
    theme: { ...DEFAULT_THEME, desktop: DEFAULT_DESKTOP_OVERRIDES },
    config: DEFAULT_CONFIG,
  }));

  fastify.post('/admin', async (request, reply) => {
    const body = request.body || {};
    const input = body.config || body;
    if (!input || !Array.isArray(input.themes) || !input.themes.length) {
      return reply.code(400).send({ error: 'At least one theme is required' });
    }
    const totalChance = (input.rewards?.prizes || [])
      .filter((p) => p && p.enabled !== false)
      .reduce((s, p) => s + (Number(p.chance) || 0), 0);
    if (input.rewards?.prizes && totalChance <= 0) {
      return reply.code(400).send({ error: 'At least one enabled prize needs a chance above 0%' });
    }
    const saved = await saveConfig(db, input, { note: body.note, updatedBy: body.updatedBy });
    fastify.log.info(`[ScratchCard] Config saved (${saved.themes.length} themes, active=${saved.activeThemeId})`);
    return { success: true, config: { ...saved, updatedAt: new Date() } };
  });

  fastify.get('/history', async () => {
    const rows = await db
      .collection(HISTORY_COLLECTION)
      .find({ key: SETTINGS_KEY })
      .sort({ savedAt: -1 })
      .limit(25)
      .toArray();
    return {
      history: rows.map((r) => ({
        id: String(r._id),
        savedAt: r.savedAt,
        note: r.note || '',
        updatedBy: r.snapshot?.updatedBy || '',
        versionDate: r.snapshot?.updatedAt || null,
        activeThemeId: r.snapshot?.activeThemeId || null,
        themes: (r.snapshot?.themes || []).map((t) => t.name || t.id),
      })),
    };
  });

  fastify.post('/history/:id/restore', async (request, reply) => {
    let _id;
    try {
      _id = new ObjectId(request.params.id);
    } catch {
      return reply.code(400).send({ error: 'Invalid version id' });
    }
    const row = await db.collection(HISTORY_COLLECTION).findOne({ _id, key: SETTINGS_KEY });
    if (!row) return reply.code(404).send({ error: 'Version not found' });
    const restored = await saveConfig(db, sanitizeConfig(row.snapshot), {
      note: `Restored version from ${new Date(row.savedAt).toISOString()}`,
      updatedBy: request.body?.updatedBy,
    });
    return { success: true, config: restored };
  });

  fastify.post('/reward-code', async (request, reply) => {
    const label = String(request.body?.label || '').trim();
    if (!label) return reply.code(400).send({ error: 'label required' });
    const config = await getConfig(db);
    const prize =
      config.rewards.prizes.find((p) => p.label === label || p.value === label) ||
      LEGACY_PRIZES.find((p) => p.label === label || p.value === label);
    return { code: prize?.code || null, windowDays: config.rewards.windowDays };
  });
}

module.exports = routes;
