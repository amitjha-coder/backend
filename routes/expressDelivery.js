/**
 * 6-hour delivery.
 *   GET   /check           public: the product page (rules in lib/expressDelivery.js)
 *   GET   /admin/pincodes  dashboard list with coverage, settings and stores
 *   PATCH /admin/pincodes  change one pincode
 *   PUT   /admin/settings  switch, radius, order hours, stores
 *   POST  /admin/import    CSV; a preview unless ?confirm=1
 * The dashboard has no separate login for this. When the backend's admin login is set up
 * (DASHBOARD_USERS + ADMIN_TOKEN_SECRET, lib/adminAuth.js) the /admin routes need the token the
 * dashboard's sign-in saves, with the admin role. Until then they are open, like /api/pincodes.
 */

const { requireDashboardRole, isConfigured } = require('../lib/adminAuth');
const { PINCODES_COLLECTION, checkExpressDelivery, parseVariantIds, readSettings, saveSettings, getStores } = require('../lib/expressDelivery');
const { parseCsv, parseRows, planImport, withCoverage, cleanSettings, hasPoint } = require('../lib/expressDeliveryList');

const PAGE_SIZE = 50;
const IMPORTS_COLLECTION = 'express_delivery_imports'; // who imported what, and when

async function routes(fastify) {
  const pincodes = fastify.mongo.db.collection(PINCODES_COLLECTION);
  const imports = fastify.mongo.db.collection(IMPORTS_COLLECTION);

  // GET /check?pincode=400066&variants=<id>,<id>
  // All variants of the product go in one request, so changing size or colour on
  // the page needs no new call.
  fastify.get('/check', async (request, reply) => {
    const pincode = String(request.query.pincode || '').trim();
    const variantIds = parseVariantIds(request.query.variants);
    if (!/^\d{6}$/.test(pincode)) return reply.code(400).send({ success: false, error: 'Valid 6-digit pincode required' });
    if (!variantIds.length) return reply.code(400).send({ success: false, error: 'variants required' });

    reply.header('Cache-Control', 'no-store');
    try {
      return { success: true, ...(await checkExpressDelivery(fastify.mongo.db, { pincode, variantIds })) };
    } catch (err) {
      // The page falls back to the normal dispatch message.
      request.log.error(err, '[expressDelivery] check failed');
      return { success: true, pincode, serviceable: false, reason: 'unavailable', variants: {} };
    }
  });

  fastify.register(async (admin) => {
    const requireAdmin = requireDashboardRole(['admin']);
    admin.addHook('onRequest', async (request, reply) => {
      if (isConfigured()) return requireAdmin(request, reply);
      request.adminUser = { username: 'dashboard' };
    });

    const listAll = () => pincodes.find({}, { projection: { _id: 0 } }).sort({ pincode: 1 }).toArray();

    // ?q=<pincode or city>&status=ready|out_of_range|no_location|off&page=
    admin.get('/pincodes', async (request) => {
      const q = String(request.query.q || '').trim().toLowerCase();
      const status = String(request.query.status || '');
      const [docs, settings, stores, lastImport] = await Promise.all([
        listAll(),
        readSettings(fastify.mongo.db),
        getStores().catch((err) => {
          request.log.error(err, '[expressDelivery] store list unavailable');
          return null;
        }),
        imports.findOne({}, { sort: { at: -1 }, projection: { _id: 0 } }),
      ]);

      const rows = withCoverage(docs, stores || [], settings);
      const counts = { total: rows.length, ready: 0, out_of_range: 0, no_location: 0, off: 0 };
      for (const row of rows) counts[row.status] += 1;

      const matches = rows.filter(
        (r) => (!status || r.status === status) && (!q || r.pincode.startsWith(q) || String(r.city || '').toLowerCase().includes(q))
      );
      const pages = Math.max(1, Math.ceil(matches.length / PAGE_SIZE));
      const page = Math.min(pages, Math.max(1, parseInt(request.query.page, 10) || 1));
      return {
        success: true,
        rows: matches.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
        page,
        pages,
        counts,
        settings,
        stores: stores || [],
        storesUnavailable: stores === null,
        lastImport,
      };
    });

    // { pincode, active?, valueCapex?, latitude?, longitude? }
    admin.patch('/pincodes', async (request, reply) => {
      const body = request.body || {};
      const bad = (error) => reply.code(400).send({ error });
      if (!/^[1-9]\d{5}$/.test(String(body.pincode || ''))) return bad('Pincode must be 6 digits.');

      const changes = {};
      if (body.active !== undefined) changes.active = body.active === true;
      if (body.valueCapex !== undefined) {
        const value = Number(body.valueCapex);
        if (!Number.isFinite(value) || value < 0) return bad('Value limit must be a number.');
        changes.valueCapex = value;
      }
      if (body.latitude !== undefined || body.longitude !== undefined) {
        const latitude = Number(body.latitude);
        const longitude = Number(body.longitude);
        // India's bounds, which also catches the two numbers being swapped.
        if (!(latitude >= 6 && latitude <= 38 && longitude >= 68 && longitude <= 98)) return bad('Enter a latitude and longitude inside India.');
        Object.assign(changes, { latitude, longitude });
      }
      if (!Object.keys(changes).length) return bad('Nothing to change.');

      const result = await pincodes.updateOne(
        { pincode: String(body.pincode) },
        { $set: { ...changes, updatedAt: new Date(), updatedBy: request.adminUser.username } }
      );
      if (!result.matchedCount) return reply.code(404).send({ error: 'Pincode not found.' });
      return { success: true };
    });

    admin.put('/settings', async (request, reply) => {
      const { settings, error } = cleanSettings(request.body);
      if (error) return reply.code(400).send({ error });
      return { success: true, settings: await saveSettings(fastify.mongo.db, settings, request.adminUser.username) };
    });

    // ?mode=replace|update&confirm=1  (multipart field "file")
    // The plan is rebuilt from the database here, never taken from the browser.
    admin.post('/import', async (request, reply) => {
      const mode = request.query.mode === 'update' ? 'update' : 'replace';
      const bad = (error) => reply.code(400).send({ error });

      const upload = await request.file();
      if (!upload) return bad('Choose a file.');
      const buffer = await upload.toBuffer();
      if (buffer.subarray(0, 2).toString('latin1') === 'PK') {
        return bad('This is an Excel workbook. In Excel choose File > Save As > CSV, then import the CSV.');
      }
      const { error, records, problems } = parseRows(parseCsv(buffer.toString('utf8')));
      if (error) return bad(error);
      if (!records.length) return bad('No usable rows in the file.');

      const existing = await listAll();
      const plan = planImport(records, problems, existing, mode);
      const summary = {
        rows: records.length,
        added: plan.added.length,
        changed: plan.changed.length,
        unchanged: plan.unchanged,
        switchedOff: plan.switchedOff.length,
        skipped: problems.length,
      };
      if (request.query.confirm !== '1') return { success: true, preview: { ...summary, problems: problems.slice(0, 50) } };

      // Map location: keep what the list has (it may be corrected by hand), else the pincode master.
      const located = new Set(existing.filter(hasPoint).map((d) => d.pincode));
      const missing = records.map((r) => r.pincode).filter((p) => !located.has(p));
      const master = missing.length
        ? await fastify.mongo.db
            .collection('pincodes')
            .find({ pincode: { $in: missing } }, { projection: { pincode: 1, latitude: 1, longitude: 1 } })
            .toArray()
        : [];
      const points = new Map(
        master.filter(hasPoint).map((m) => [m.pincode, { latitude: Number(m.latitude), longitude: Number(m.longitude) }])
      );

      const now = new Date();
      const username = request.adminUser.username;
      const operations = records.map((r) => ({
        updateOne: {
          filter: { pincode: r.pincode },
          update: {
            $set: { ...r, ...points.get(r.pincode), deliveryHours: 6, updatedAt: now, updatedBy: username },
            $setOnInsert: { createdAt: now },
          },
          upsert: true,
        },
      }));
      if (plan.switchedOff.length) {
        operations.push({
          updateMany: {
            filter: { pincode: { $in: plan.switchedOff } },
            update: { $set: { active: false, updatedAt: now, updatedBy: username } },
          },
        });
      }
      await pincodes.createIndex({ pincode: 1 }, { unique: true });
      await pincodes.bulkWrite(operations, { ordered: false });
      await imports.insertOne({ ...summary, mode, fileName: upload.filename, by: username, at: now });
      return { success: true, imported: summary };
    });
  }, { prefix: '/admin' });
}

module.exports = routes;
