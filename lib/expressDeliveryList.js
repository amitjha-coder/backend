/**
 * 6-hour delivery list, as the dashboard manages it: file parsing, import plan, coverage and
 * settings checks. Pure functions, no database (routes/expressDelivery.js reads and writes).
 */

const { DEFAULT_SETTINGS, distanceKm, validPoint, isStoreAllowed, storeRadiusKm } = require('./expressDelivery');

const COLUMNS = {
  pincode: ["pincode", "pin code", "pin"],
  city: ["city"],
  state: ["state"],
  zone: ["zone"],
  valueCapex: ["value capex", "value cap", "value limit"],
  delivery: ["delivery"],
  reversePickup: ["reverse pick-up", "reverse pickup", "reverse pick up"],
  sixHoursTat: ["6 hours tat", "6 hour tat", "6 hrs tat"],
  active: ["active"],
};
// Without these the file is some other sheet (for example the courier serviceability master).
const REQUIRED = { pincode: "PINCODE", delivery: "DELIVERY", sixHoursTat: "6 HOURS TAT", active: "ACTIVE" };
const YES_NO = { yes: true, y: true, true: true, 1: true, no: false, n: false, false: false, 0: false };
const COMPARED = ["city", "state", "zone", "valueCapex", "delivery", "reversePickup", "sixHoursTat", "active"];

const text = (v) => String(v ?? "").trim();
const headerKey = (h) => text(h).replace(/^\uFEFF/, "").toLowerCase().replace(/\s+/g, " ");

/** CSV text to rows keyed by heading. Handles quoted values ("Koramangala V, Vii Block"). */
function parseCsv(input) {
  const table = [[]];
  let value = "";
  let quoted = false;
  const endValue = () => {
    table[table.length - 1].push(value);
    value = "";
  };
  const src = String(input).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') {
        value += '"';
        i += 1;
      } else if (c === '"') quoted = false;
      else value += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") endValue();
    else if (c === "\n") {
      endValue();
      table.push([]);
    } else value += c;
  }
  endValue();
  const [headings, ...lines] = table;
  return lines
    .map((cells, i) => ({ line: i + 2, cells }))
    .filter(({ cells }) => cells.some((c) => c.trim()))
    .map(({ line, cells }) => ({ line, values: Object.fromEntries(headings.map((h, i) => [h, cells[i] ?? ""])) }));
}

/**
 * Rows from parseCsv to clean records.
 * @returns {{ error?: string, records: object[], problems: { row: number, pincode: string, message: string }[] }}
 */
function parseRows(rows) {
  if (!rows?.length) return { error: "The file has no rows.", records: [], problems: [] };
  const headings = [...new Set(rows.flatMap((r) => Object.keys(r.values)))];
  const columnOf = {};
  for (const [field, names] of Object.entries(COLUMNS)) columnOf[field] = headings.find((h) => names.includes(headerKey(h)));
  const missing = Object.keys(REQUIRED).filter((f) => !columnOf[f]).map((f) => REQUIRED[f]);
  if (missing.length) return { error: `This is not a 6-hour delivery file. Missing column: ${missing.join(", ")}.`, records: [], problems: [] };

  const problems = [];
  const byPincode = new Map();
  const conflicted = new Set();
  rows.forEach(({ line: row, values: raw }) => {
    const get = (f) => (columnOf[f] ? text(raw[columnOf[f]]) : "");
    const pincode = get("pincode").replace(/\s+/g, "");
    const fail = (message) => problems.push({ row, pincode, message });
    if (!/^[1-9]\d{5}$/.test(pincode)) return fail("Pincode must be 6 digits");

    const record = { pincode, city: get("city"), state: get("state").toUpperCase(), zone: get("zone").toUpperCase() };
    for (const f of ["delivery", "sixHoursTat", "active", "reversePickup"]) {
      if (f === "reversePickup" && !get(f)) {
        record[f] = false;
        continue;
      }
      const value = YES_NO[get(f).toLowerCase()];
      if (value === undefined) return fail(`${REQUIRED[f] || "REVERSE PICK-UP"} must be YES or NO`);
      record[f] = value;
    }
    const limit = get("valueCapex").replace(/[₹,\s]/g, "");
    if (limit && !/^\d+(\.\d+)?$/.test(limit)) return fail("VALUE CAPEX must be a number");
    record.valueCapex = limit ? Number(limit) : 0;

    const seen = byPincode.get(pincode);
    if (seen && COMPARED.some((f) => seen[f] !== record[f])) {
      conflicted.add(pincode);
      return fail("Listed twice with different values");
    }
    byPincode.set(pincode, record);
  });
  for (const p of conflicted) byPincode.delete(p);
  return { records: [...byPincode.values()], problems };
}

/**
 * What an import would do. "replace" also switches off pincodes that are not in the file
 * (never deletes them); pincodes on rows with a problem are left as they are.
 */
function planImport(records, problems, existing, mode) {
  const current = new Map(existing.map((d) => [d.pincode, d]));
  const added = [];
  const changed = [];
  let unchanged = 0;
  for (const r of records) {
    const old = current.get(r.pincode);
    if (!old) added.push(r);
    else if (COMPARED.some((f) => (old[f] ?? "") !== (r[f] ?? ""))) changed.push(r);
    else unchanged += 1;
  }
  const keep = new Set([...records, ...problems].map((r) => r.pincode));
  const switchedOff = mode === "replace" ? existing.filter((d) => d.active && !keep.has(d.pincode)).map((d) => d.pincode) : [];
  return { added, changed, unchanged, switchedOff };
}

const hasPoint = (d) => d?.latitude != null && d?.longitude != null && validPoint(Number(d.latitude), Number(d.longitude));

const usableStores = (stores, settings) =>
  stores
    .filter((s) => hasPoint(s) && s.status === "open" && isStoreAllowed(s, settings))
    .map((s) => ({ ...s, radiusKm: storeRadiusKm(s.code, settings) }));

/** One list row with its nearest express store and a status: ready | off | no_location | out_of_range. */
function withCoverage(docs, stores, settings) {
  const usable = usableStores(stores, settings);
  return docs.map((d) => {
    const listed = Boolean(d.active && d.delivery && d.sixHoursTat);
    const located = hasPoint(d);
    const ranked = located
      ? usable
          .map((s) => ({ code: s.code, name: s.name, radiusKm: s.radiusKm, km: distanceKm(Number(d.latitude), Number(d.longitude), Number(s.latitude), Number(s.longitude)) }))
          .sort((a, b) => a.km - b.km)
      : [];
    const nearest = ranked.find((s) => s.km <= s.radiusKm) || ranked[0] || null;
    const status = !listed ? "off" : !located ? "no_location" : nearest && nearest.km <= nearest.radiusKm ? "ready" : "out_of_range";
    return { ...d, status, nearest: nearest ? { code: nearest.code, name: nearest.name, km: Math.round(nearest.km * 10) / 10 } : null };
  });
}

/** Cleaned settings, or { error }. */
function cleanSettings(input) {
  const time = /^([01]\d|2[0-3]):[0-5]\d$/;
  const radiusOk = (n) => Number.isFinite(n) && n >= 1 && n <= 200;
  const radiusKm = Number(input?.radiusKm);
  if (!radiusOk(radiusKm)) return { error: "Radius must be between 1 and 200 km." };
  if (!time.test(input.startTime || "") || !time.test(input.endTime || "")) return { error: "Enter order hours as HH:MM." };
  if (input.startTime >= input.endTime) return { error: "Order hours must end after they start." };
  const stores = {};
  for (const [code, cfg] of Object.entries(input.stores || {})) {
    if (!/^[A-Za-z0-9 _-]{1,40}$/.test(code)) return { error: `Unknown store code: ${code}` };
    const entry = {};
    if (typeof cfg?.enabled === "boolean") entry.enabled = cfg.enabled;
    if (cfg?.radiusKm !== undefined && cfg.radiusKm !== null && cfg.radiusKm !== "") {
      if (!radiusOk(Number(cfg.radiusKm))) return { error: `Radius for ${code} must be between 1 and 200 km.` };
      entry.radiusKm = Number(cfg.radiusKm);
    }
    if (Object.keys(entry).length) stores[code] = entry;
  }
  return {
    settings: { enabled: input.enabled === true, radiusKm, startTime: input.startTime, endTime: input.endTime, excludeSundays: input.excludeSundays !== false, stores },
  };
}

module.exports = { parseCsv, parseRows, planImport, withCoverage, cleanSettings, hasPoint, DEFAULT_SETTINGS };
