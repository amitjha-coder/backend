/**
 * Signup scratch-card popup (mobile) — dashboard-driven configuration.
 *
 * One `settings` doc ({ key: 'signup_scratch_card' }) holds:
 *   - enabled          kill switch (false → mobile falls back to the spin wheel)
 *   - activeThemeId    the theme shown when no scheduled theme is live
 *   - themes[]         festival themes: badge, cover, ticket, colours, effects,
 *                      scratch behaviour and every line of copy. A theme can carry
 *                      a startAt/endAt window and then wins over activeThemeId
 *                      while that window is open (e.g. Diwali → Christmas).
 *   - rewards          prize table + odds + display window (days)
 *   - trigger          auto-popup delays (mobile) / excluded paths (both)
 *   - desktop          desktop popup: on/off (off → desktop keeps the spin
 *                      wheel), frame width, timing and frequency.
 *   - theme.desktop    per-theme desktop styling: a partial theme (any of
 *                      badge, cover, ticket, backdrop, sheet, effects, scratch,
 *                      copy) laid over the theme on desktop. Fields it doesn't
 *                      set follow the mobile design.
 *
 * Every save is sanitised against DEFAULT_THEME (unknown keys dropped, types
 * coerced, numbers clamped, colours validated), so a bad payload can never
 * break the storefront popup. The previous version is kept in
 * `settings_history` for one-click rollback.
 *
 * DEFAULT_THEME reproduces the Diwali card that was hard-coded in the
 * storefront, so until the doc is saved once nothing changes for shoppers.
 */

const SETTINGS_KEY = 'signup_scratch_card';
const HISTORY_COLLECTION = 'settings_history';
const HISTORY_LIMIT = 25;

const CDN = 'https://cdn.shopify.com/s/files/1/0739/8516/3482/files';

const DEFAULT_THEME = {
  id: 'diwali',
  name: 'Diwali',
  enabled: true,
  startAt: null,
  endAt: null,
  badge: {
    mode: 'image', // image | text | none
    image: `${CDN}/Group_1400004297.png?v=1793791532`,
    alt: 'Happy Diwali – Scratch & Win',
    widthPct: 70, // of card width
    overlapPct: 12, // of badge height that overlaps the card
    text: 'Happy Diwali',
    subtext: 'SCRATCH & WIN',
    textColor: '#5a413f',
    bgColor: '#ffffff',
    font: 'script', // script | serif | sans
    style: 'pill', // pill | ribbon | plain (text badge shape)
    icon: '', // optional emoji / symbol above the text badge
    // Desktop only: where the badge sits in the space above the form.
    deskAlign: 'center', // top | center | bottom
    deskSpaceTop: 0, // px
    deskSpaceBottom: 0, // px
  },
  cover: {
    image: `${CDN}/Frame_1437258093.png?v=1793776116`,
    fillColor: '#5a413f',
    borderColor: '#ffffff',
    borderWidth: 3,
    radius: 12,
  },
  ticket: {
    topColor: '#5a413f',
    bottomColor: '#ffffff',
    textColor: '#5a413f',
    subTextColor: '#5B5B5B',
    perforationColor: '#3a2826',
    logo: `${CDN}/logo.svg`,
    logoWhite: true,
  },
  backdrop: {
    color: '#1f1f1f',
    opacity: 92, // %
    image: '',
  },
  sheet: {
    primaryColor: '#5a413f',
    primaryTextColor: '#ffffff',
    buttonRadius: 4,
  },
  effects: {
    ambient: {
      type: 'fireworks', // fireworks | snow | hearts | petals | sparkles | confetti | none
      colors: ['#f5c76a', '#ffe2a8', '#f0a868'],
      density: 6,
      speed: 1,
    },
    glow: { enabled: true, color: '#f5c76a', intensity: 1 },
    float: { enabled: true },
    shimmer: { enabled: true },
    entrance: 'spring', // spring | fade | zoom | drop | flip
    confetti: {
      enabled: true,
      colors: ['#5a413f', '#e6b85c', '#f3d9b1', '#b77766', '#ffffff', '#d4a373'],
      count: 44,
    },
    sparks: { enabled: true, colors: ['#f3d9b1', '#e6b85c', '#ffffff', '#d4a373'] },
    haptics: { enabled: true },
  },
  scratch: {
    brushSize: 22,
    threshold: 50, // % of card to clear before auto-reveal
    tapRevealAfterSecs: 6,
    hintText: 'Scratch here to reveal',
    lockedText: 'Verify to scratch',
    tapRevealText: 'Tap to reveal instead',
  },
  copy: {
    phoneTitle: 'Scratch & Win Assured Rewards',
    phoneSubtitle: 'Verify your number to unlock your Lucira scratch card',
    continueCta: 'Continue',
    otpWelcomeNew: 'Welcome to Lucira Jewelry',
    otpWelcomeExisting: 'Welcome back to Lucira Jewelry',
    verifyCta: 'Verify',
    revealCta: 'Reveal My Code',
    reactivateCta: 'Reactivate My Code',
    detailsTitle: 'Welcome to Lucira Jewelry',
    detailsSubtitle: 'Enter your details to create your account',
    createAccountCta: 'Create Account',
    verifiedTitle: 'Verified Successfully',
    verifiedNewSubtitle: 'Your Account has been created Successfully',
    verifiedExistingSubtitle: 'Welcome back! Your scratch card is ready',
    scratchCta: 'Scratch The Card',
    wonTitle: 'You Won ₹{amount} OFF',
    validityText: 'Coupon Valid For Next {days} Day{s} at Checkout',
    wonFootnote: 'Your Reward is Ready to use at Checkout. *T&C Applicable',
    continueShoppingCta: 'Continue Shopping',
    ticketWonTitle: 'You Won',
    ticketWonSubtitle: 'on Your Next Purchase',
    ticketAlreadyTitle: 'You Have Already Won',
    ticketRevealSubtitle: 'Enter OTP to Reveal your Code',
    ticketReactivateSubtitle: 'Enter OTP to Reactivate your Code',
  },
};

// The legacy hard-coded prizes. Kept forever for findPrize(): customers who
// won one of these still hold its label in their metafield.
const LEGACY_PRIZES = [
  { value: '1500_off', label: '₹1,500 OFF', amount: 1500, code: 'GRAND1500', chance: 33.33, enabled: true },
  { value: '1000_off', label: '₹1,000 OFF', amount: 1000, code: 'GRAND1000', chance: 33.33, enabled: true },
  { value: '750_off', label: '₹750 OFF', amount: 750, code: 'GRAND750', chance: 33.34, enabled: true },
];

const DEFAULT_DESKTOP = {
  enabled: false, // off until switched on in the Studio: desktop keeps the spin wheel
  width: 730, // px, horizontal white frame (card left, form right)
  delaySeconds: 15,
  pdpDelaySeconds: 10,
  frequency: 'session', // session | day | week
};

const DESKTOP_FREQUENCIES = ['session', 'day', 'week'];

// theme.desktop for themes that never had desktop styling: a lighter backdrop
// (the popup sits over the page in a white frame) and a smaller badge (it sits
// at the top of the form column), the rest inherited.
const DESKTOP_SECTIONS = ['badge', 'cover', 'ticket', 'backdrop', 'sheet', 'effects', 'scratch', 'copy'];
const DEFAULT_DESKTOP_OVERRIDES = { backdrop: { opacity: 60 }, badge: { widthPct: 57 } };

const DEFAULT_CONFIG = {
  enabled: true,
  activeThemeId: 'diwali',
  themes: [DEFAULT_THEME],
  rewards: { windowDays: 7, prizes: LEGACY_PRIZES },
  trigger: { delaySeconds: 15, pdpDelaySeconds: 10, excludedPaths: [] },
  desktop: DEFAULT_DESKTOP,
};

// ---------- sanitising ----------

const ENUMS = {
  'badge.mode': ['image', 'text', 'none'],
  'badge.font': ['script', 'serif', 'sans'],
  'badge.style': ['pill', 'ribbon', 'plain'],
  'badge.deskAlign': ['top', 'center', 'bottom'],
  'effects.ambient.type': ['fireworks', 'snow', 'hearts', 'petals', 'sparkles', 'confetti', 'none'],
  'effects.entrance': ['spring', 'fade', 'zoom', 'drop', 'flip'],
};

const RANGES = {
  'badge.widthPct': [30, 100],
  'badge.overlapPct': [0, 50],
  'badge.deskSpaceTop': [0, 80],
  'badge.deskSpaceBottom': [0, 80],
  'cover.borderWidth': [0, 8],
  'cover.radius': [0, 32],
  'backdrop.opacity': [0, 100],
  'sheet.buttonRadius': [0, 24],
  'effects.ambient.density': [1, 12],
  'effects.ambient.speed': [0.5, 2],
  'effects.glow.intensity': [0, 2],
  'effects.confetti.count': [0, 120],
  'scratch.brushSize': [10, 40],
  'scratch.threshold': [20, 90],
  'scratch.tapRevealAfterSecs': [0, 30],
};

const COLOR_RE = /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\)|transparent)$/i;
const isColorKey = (k) => /color$/i.test(k);
const MAX_TEXT = 300;
const MAX_URL = 1000;

function clamp(n, [min, max]) {
  return Math.min(max, Math.max(min, n));
}

function cleanUrl(v, fallback) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  if (s.length > MAX_URL) return fallback;
  return /^https:\/\//i.test(s) || s.startsWith('/') ? s : fallback;
}

/**
 * Coerce `input` to the shape of `template`, path-aware for enums/ranges.
 * `partial`: keep only keys present in `input` (desktop overrides).
 */
const SKIP = Symbol('skip');

function sanitizeAgainst(template, input, path = '', partial = false) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const out = {};
  for (const [key, def] of Object.entries(template)) {
    const p = path ? `${path}.${key}` : key;
    const v = src[key];
    if (partial && v === undefined) continue;
    // Overrides drop invalid values instead of falling back to the default.
    const fb = partial ? SKIP : def;
    if (partial && def && typeof def === 'object' && !Array.isArray(def)) {
      const sub = sanitizeAgainst(def, v, p, true);
      if (Object.keys(sub).length) out[key] = sub;
      continue;
    }
    if (def === null) {
      // nullable date fields (startAt / endAt)
      const d = v ? new Date(v) : null;
      out[key] = d && !Number.isNaN(d.getTime()) ? d.toISOString() : null;
    } else if (Array.isArray(def)) {
      // colour lists
      const arr = Array.isArray(v) ? v.map((c) => String(c).trim()).filter((c) => COLOR_RE.test(c)).slice(0, 12) : null;
      out[key] = arr && arr.length ? arr : fb;
    } else if (typeof def === 'object') {
      out[key] = sanitizeAgainst(def, v, p);
    } else if (typeof def === 'boolean') {
      out[key] = typeof v === 'boolean' ? v : fb;
    } else if (typeof def === 'number') {
      const n = Number(v);
      out[key] = Number.isFinite(n) ? (RANGES[p] ? clamp(n, RANGES[p]) : n) : fb;
    } else {
      // string
      if (v === undefined || v === null) {
        out[key] = fb;
      } else if (ENUMS[p]) {
        out[key] = ENUMS[p].includes(v) ? v : fb;
      } else if (isColorKey(key)) {
        const s = String(v).trim();
        out[key] = COLOR_RE.test(s) ? s : fb;
      } else if (/image$|^logo$/i.test(key)) {
        out[key] = cleanUrl(v, fb);
      } else {
        out[key] = String(v).slice(0, MAX_TEXT);
      }
    }
    if (out[key] === SKIP) delete out[key];
  }
  return out;
}

function slug(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
}

function sanitizeDesktopOverrides(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return JSON.parse(JSON.stringify(DEFAULT_DESKTOP_OVERRIDES));
  }
  const out = {};
  for (const section of DESKTOP_SECTIONS) {
    if (input[section] === undefined) continue;
    const sub = sanitizeAgainst(DEFAULT_THEME[section], input[section], section, true);
    if (Object.keys(sub).length) out[section] = sub;
  }
  return out;
}

function sanitizeTheme(input, index) {
  const theme = sanitizeAgainst(DEFAULT_THEME, input);
  theme.id = slug(input?.id) || slug(input?.name) || `theme-${index + 1}`;
  theme.name = String(input?.name || theme.id).trim().slice(0, 60) || theme.id;
  theme.desktop = sanitizeDesktopOverrides(input?.desktop);
  return theme;
}

function formatInr(amount) {
  return Number(amount).toLocaleString('en-IN');
}

function sanitizePrizes(list) {
  const seen = new Set();
  const prizes = (Array.isArray(list) ? list : [])
    .map((p) => {
      const amount = Math.round(Number(p?.amount));
      const code = String(p?.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 40);
      if (!Number.isFinite(amount) || amount <= 0 || !code) return null;
      const value = `${amount}_off`;
      if (seen.has(value)) return null; // amount identifies the prize in the metafield
      seen.add(value);
      return {
        value,
        // Label format is load-bearing: it's what the customer metafield stores
        // and what the account page maps back to a code.
        label: `₹${formatInr(amount)} OFF`,
        amount,
        code,
        chance: clamp(Number(p?.chance) || 0, [0, 100]),
        enabled: p?.enabled !== false,
      };
    })
    .filter(Boolean)
    .slice(0, 12);
  const live = prizes.filter((p) => p.enabled && p.chance > 0);
  return live.length ? prizes : LEGACY_PRIZES;
}

function sanitizeConfig(body) {
  const b = body && typeof body === 'object' ? body : {};
  let themes = (Array.isArray(b.themes) ? b.themes : []).slice(0, 30).map(sanitizeTheme);
  // Unique ids (two "Diwali" themes would otherwise collide).
  const ids = new Set();
  themes = themes.map((t) => {
    let id = t.id;
    let n = 2;
    while (ids.has(id)) id = `${t.id}-${n++}`;
    ids.add(id);
    return { ...t, id };
  });
  if (!themes.length) themes = [DEFAULT_THEME];

  const activeThemeId = themes.some((t) => t.id === b.activeThemeId) ? b.activeThemeId : themes[0].id;
  const r = b.rewards || {};
  const t = b.trigger || {};
  const d = b.desktop && typeof b.desktop === 'object' ? b.desktop : {};
  const num = (v, def, range) => {
    const n = Number(v ?? def);
    return clamp(Number.isFinite(n) ? n : def, range);
  };

  return {
    enabled: b.enabled !== false,
    activeThemeId,
    themes,
    rewards: {
      windowDays: clamp(Math.round(Number(r.windowDays) || 7), [1, 90]),
      prizes: sanitizePrizes(r.prizes),
    },
    trigger: {
      delaySeconds: clamp(Number(t.delaySeconds ?? 15) || 0, [0, 120]),
      pdpDelaySeconds: clamp(Number(t.pdpDelaySeconds ?? 10) || 0, [0, 120]),
      excludedPaths: (Array.isArray(t.excludedPaths) ? t.excludedPaths : [])
        .map((x) => String(x).trim())
        .filter((x) => x.startsWith('/'))
        .slice(0, 50),
    },
    desktop: {
      enabled: d.enabled === true,
      width: Math.round(num(d.width, DEFAULT_DESKTOP.width, [560, 900])),
      delaySeconds: num(d.delaySeconds, DEFAULT_DESKTOP.delaySeconds, [0, 120]),
      pdpDelaySeconds: num(d.pdpDelaySeconds, DEFAULT_DESKTOP.pdpDelaySeconds, [0, 120]),
      frequency: DESKTOP_FREQUENCIES.includes(d.frequency) ? d.frequency : DEFAULT_DESKTOP.frequency,
    },
  };
}

/** Theme live right now: a scheduled theme whose window is open, else the active one. */
function resolveTheme(config, now = Date.now()) {
  const themes = (config?.themes || []).filter((t) => t.enabled !== false);
  const scheduled = themes.find((t) => {
    if (!t.startAt && !t.endAt) return false;
    const s = t.startAt ? new Date(t.startAt).getTime() : -Infinity;
    const e = t.endAt ? new Date(t.endAt).getTime() : Infinity;
    return now >= s && now < e;
  });
  return scheduled || themes.find((t) => t.id === config?.activeThemeId) || themes[0] || DEFAULT_THEME;
}

// ---------- persistence (60s in-process cache) ----------

let cache = { at: 0, value: null };
const CACHE_MS = 60 * 1000;

function fromDoc(doc) {
  if (!doc) return DEFAULT_CONFIG;
  // Re-sanitise on read so docs written by an older schema pick up new fields.
  return sanitizeConfig(doc);
}

async function getConfig(db, { fresh = false } = {}) {
  if (!fresh && cache.value && Date.now() - cache.at < CACHE_MS) return cache.value;
  try {
    const doc = await db.collection('settings').findOne({ key: SETTINGS_KEY });
    const value = { ...fromDoc(doc), updatedAt: doc?.updatedAt || null, updatedBy: doc?.updatedBy || null };
    cache = { at: Date.now(), value };
    return value;
  } catch (err) {
    console.error('[scratchCardConfig] load failed, using defaults:', err.message);
    return cache.value || DEFAULT_CONFIG;
  }
}

async function saveConfig(db, body, { note = '', updatedBy = '' } = {}) {
  const col = db.collection('settings');
  const previous = await col.findOne({ key: SETTINGS_KEY });
  if (previous) {
    const { _id, ...snapshot } = previous;
    await db.collection(HISTORY_COLLECTION).insertOne({
      key: SETTINGS_KEY,
      savedAt: new Date(),
      note: String(note || '').slice(0, 140),
      snapshot,
    });
    // Trim to the newest HISTORY_LIMIT entries.
    const old = await db.collection(HISTORY_COLLECTION)
      .find({ key: SETTINGS_KEY }, { projection: { _id: 1 } })
      .sort({ savedAt: -1 })
      .skip(HISTORY_LIMIT)
      .toArray();
    if (old.length) await db.collection(HISTORY_COLLECTION).deleteMany({ _id: { $in: old.map((o) => o._id) } });
  }
  const value = sanitizeConfig(body);
  await col.updateOne(
    { key: SETTINGS_KEY },
    { $set: { ...value, updatedAt: new Date(), updatedBy: String(updatedBy || '').slice(0, 80) } },
    { upsert: true }
  );
  cache = { at: 0, value: null };
  return value;
}

/** Storefront payload: no coupon codes, disabled themes dropped. */
function toPublic(config) {
  return {
    enabled: config.enabled,
    activeThemeId: config.activeThemeId,
    themes: config.themes.filter((t) => t.enabled !== false),
    rewards: {
      windowDays: config.rewards.windowDays,
      prizes: config.rewards.prizes.filter((p) => p.enabled).map(({ value, label, amount }) => ({ value, label, amount })),
    },
    trigger: config.trigger,
    desktop: config.desktop,
    resolvedThemeId: resolveTheme(config).id,
    updatedAt: config.updatedAt || null,
  };
}

module.exports = {
  SETTINGS_KEY,
  HISTORY_COLLECTION,
  DEFAULT_THEME,
  DEFAULT_CONFIG,
  DEFAULT_DESKTOP,
  DEFAULT_DESKTOP_OVERRIDES,
  LEGACY_PRIZES,
  sanitizeConfig,
  resolveTheme,
  getConfig,
  saveConfig,
  toPublic,
};
