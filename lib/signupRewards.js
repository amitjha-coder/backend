/**
 * Signup reward (spin-the-wheel / scratch-card) helpers.
 *
 * The prize lives on the customer as a human-readable label in
 * custom.win_prize_spin_the_sheel — the label format is what the frontend's
 * /api/customer/spin-prize and /api/customer/reward-coupon routes read and
 * write, so it must stay "₹1,500 OFF"-style. Older rows written by /register
 * carry the raw value ("1500_off"); both forms are understood here.
 */

const { shopifyAdminFetch } = require('./shopify');

const { LEGACY_PRIZES, getConfig } = require('./scratchCardConfig');

// Default prize table (same odds as the wheel). The live table is edited in
// the dashboard (Scratch Card Studio → Rewards) and read via getRewardConfig().
const PRIZES = LEGACY_PRIZES;

// Display-only window: the GRAND codes are shared and always valid in Shopify.
// Within this many days of signup the reward is "active" (reveal), after it
// is "expired" (the popup offers to "reactivate", which is purely cosmetic).
const REWARD_WINDOW_DAYS = 7;

const METAFIELD_NAMESPACE = 'custom';
// NOTE: "sheel" is the real key of the existing definition — do not fix.
const METAFIELD_KEY = 'win_prize_spin_the_sheel';

/** Live prize table + window from the dashboard config (cached 60s). */
async function getRewardConfig(db) {
  if (!db) return { prizes: PRIZES, windowDays: REWARD_WINDOW_DAYS };
  const config = await getConfig(db);
  return {
    prizes: config.rewards?.prizes?.length ? config.rewards.prizes : PRIZES,
    windowDays: config.rewards?.windowDays || REWARD_WINDOW_DAYS,
  };
}

function drawPrize(prizes = PRIZES) {
  const pool = prizes.filter((p) => p.enabled !== false && p.chance > 0);
  const list = pool.length ? pool : PRIZES;
  const total = list.reduce((sum, p) => sum + p.chance, 0);
  let r = Math.random() * total;
  for (const prize of list) {
    if (r < prize.chance) return prize;
    r -= prize.chance;
  }
  return list[0];
}

// Matches the configured table first, then the legacy one, so customers who
// won a prize that has since been removed from the table still resolve.
function findPrize(stored, prizes = PRIZES) {
  if (!stored) return null;
  const s = String(stored).trim();
  return (
    prizes.find((p) => p.label === s || p.value === s) ||
    LEGACY_PRIZES.find((p) => p.label === s || p.value === s) ||
    null
  );
}

function rewardStatus(createdAt, windowDays = REWARD_WINDOW_DAYS) {
  const created = createdAt ? new Date(createdAt) : null;
  const days = created ? (Date.now() - created.getTime()) / 86400000 : 0;
  return days > windowDays ? 'expired' : 'active';
}

function expiresAtFrom(date, windowDays = REWARD_WINDOW_DAYS) {
  return new Date(date.getTime() + windowDays * 86400000).toISOString();
}

// Customer + stored prize by phone. `formattedMobile` is formatMobile() output.
async function findCustomerReward(formattedMobile, prizes = PRIZES) {
  const data = await shopifyAdminFetch(`
    query SignupRewardLookup($q: String!) {
      customers(first: 1, query: $q) {
        edges { node {
          id firstName createdAt
          metafield(namespace: "${METAFIELD_NAMESPACE}", key: "${METAFIELD_KEY}") { value }
        } }
      }
    }
  `, { q: `phone:${formattedMobile}` });
  const node = data?.customers?.edges?.[0]?.node;
  if (!node) return null;
  return {
    id: node.id,
    firstName: node.firstName || '',
    createdAt: node.createdAt,
    prize: findPrize(node.metafield?.value, prizes),
  };
}

async function saveCustomerPrize(customerGid, prize) {
  const data = await shopifyAdminFetch(`
    mutation SetSignupPrize($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) { userErrors { field message } }
    }
  `, {
    metafields: [{
      ownerId: customerGid,
      namespace: METAFIELD_NAMESPACE,
      key: METAFIELD_KEY,
      type: 'single_line_text_field',
      value: prize.label,
    }],
  });
  const errors = data?.metafieldsSet?.userErrors || [];
  if (errors.length) throw new Error(errors.map((e) => e.message).join(', '));
}

// Public shape sent to the browser. `code` is only included after OTP.
function toRewardPayload(prize, { createdAt, withCode, fresh = false, windowDays = REWARD_WINDOW_DAYS }) {
  if (!prize) return null;
  const status = fresh ? 'active' : rewardStatus(createdAt, windowDays);
  return {
    value: prize.value,
    label: prize.label,
    amount: prize.amount,
    status,
    fresh,
    ...(withCode
      ? {
          code: prize.code,
          // An expired reward is "reactivated" for another window from now.
          expiresAt: expiresAtFrom(status === 'expired' || !createdAt ? new Date() : new Date(createdAt), windowDays),
          windowDays,
        }
      : {}),
  };
}

module.exports = {
  PRIZES,
  REWARD_WINDOW_DAYS,
  getRewardConfig,
  drawPrize,
  findPrize,
  findCustomerReward,
  saveCustomerPrize,
  toRewardPayload,
};
