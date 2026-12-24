/**
 * Collection stories (video + text section on the product page).
 *   GET /       public: active stories, read by the product page
 *   GET /admin  dashboard: all stories
 *   PUT /admin  dashboard: replace the list
 * Like /api/express-delivery/admin, the admin routes need the dashboard's sign-in token once the
 * backend's admin login is set up (DASHBOARD_USERS + ADMIN_TOKEN_SECRET); until then they are open.
 */

const { requireDashboardRole, isConfigured } = require('../lib/adminAuth');
const { cleanStories, readStories, getActiveStories, saveStories } = require('../lib/collectionStories');
const { shopifyAdminFetch } = require('../lib/shopify');

/** Handles that Shopify says do not exist. A typo would otherwise just never show. */
async function findUnknownHandles(handles) {
  if (!handles.length) return [];
  const params = handles.map((_, i) => `$h${i}: String!`).join(', ');
  const fields = handles.map((_, i) => `c${i}: collectionByHandle(handle: $h${i}) { id }`).join(' ');
  const data = await shopifyAdminFetch(`query (${params}) { ${fields} }`, Object.fromEntries(handles.map((h, i) => [`h${i}`, h])));
  return handles.filter((_, i) => data?.[`c${i}`] === null);
}

async function routes(fastify) {
  const db = fastify.mongo.db;

  fastify.get('/', async () => ({ success: true, stories: await getActiveStories(db) }));

  fastify.register(async (admin) => {
    const requireEditor = requireDashboardRole(['admin', 'marketing']);
    admin.addHook('onRequest', async (request, reply) => {
      if (isConfigured()) return requireEditor(request, reply);
      request.adminUser = { username: 'dashboard' };
    });

    admin.get('/', async () => ({ success: true, stories: await readStories(db) }));

    admin.put('/', async (request, reply) => {
      const { stories, error } = cleanStories(request.body?.stories);
      if (error) return reply.code(400).send({ error });

      const unknown = await findUnknownHandles(stories.map((s) => s.collectionHandle)).catch((err) => {
        // Shopify being down must not block an edit.
        request.log.warn(err, '[collectionStories] could not check the collections');
        return [];
      });
      if (unknown.length) return reply.code(400).send({ error: `No Shopify collection found for: ${unknown.join(', ')}` });

      return { success: true, stories: await saveStories(db, stories, request.adminUser.username) };
    });
  }, { prefix: '/admin' });
}

module.exports = routes;
