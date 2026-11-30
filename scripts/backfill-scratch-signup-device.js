// One-time backfill: desktop / mobile on past scratch-card signups.
//
// New user_tracking rows get `device` from the shopper's User-Agent
// (lib/device.js). Rows written before that have none. But every scratch-card
// signup since 13 Nov 2026 created its Shopify customer with the popup layout
// as a tag — signup_popup_desktop or signup_popup_mobile (lucira-frontend
// ScratchCardAuth.jsx) — so that layout can be copied onto the REGISTER row.
// Logins and popup views carry no such tag and stay without a device. (The
// spin-the-wheel popup uses the same two tags, but only scratch-card REGISTER
// rows are touched here.)
//
// Rows are matched to customers on phone (last 10 digits), then email, and get
//   device: 'desktop' | 'mobile', deviceSource: 'shopify_signup_tag'
// Only rows with no `device` are touched, so re-running it is harmless.
//
//   node scripts/backfill-scratch-signup-device.js          # dry run, writes nothing
//   node scripts/backfill-scratch-signup-device.js --write  # updates the rows

require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });
const { MongoClient } = require("mongodb");
const { shopifyAdminFetch } = require("../lib/shopify");

const WRITE = process.argv.includes("--write");
const TAGS = { signup_popup_desktop: "desktop", signup_popup_mobile: "mobile" };

const lastTen = (phone) => String(phone || "").replace(/\D/g, "").slice(-10);
const emailKey = (email) => {
  const e = String(email || "").trim().toLowerCase();
  return e && e !== "unknown" ? e : "";
};

const CUSTOMERS = `
  query Tagged($q: String!, $cursor: String) {
    customers(first: 250, query: $q, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes { phone email }
    }
  }
`;

async function adminQuery(query, variables) {
  for (let attempt = 0; ; attempt++) {
    try {
      const data = await shopifyAdminFetch(query, variables);
      return data?.customers ? data : data?.data;
    } catch (err) {
      if (attempt >= 5 || !/THROTTLED|throttl|429/i.test(err.message)) throw err;
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
}

// phone / email -> 'desktop' | 'mobile' for every customer carrying a layout tag.
async function layoutByCustomer() {
  const byPhone = new Map();
  const byEmail = new Map();
  let conflicts = 0;
  const put = (map, key, device) => {
    if (!key) return;
    if (map.has(key) && map.get(key) !== device) {
      map.set(key, null); // both tags: ambiguous, leave the row alone
      conflicts++;
    } else if (!map.has(key)) {
      map.set(key, device);
    }
  };
  for (const [tag, device] of Object.entries(TAGS)) {
    let cursor = null;
    let count = 0;
    do {
      const { customers } = await adminQuery(CUSTOMERS, { q: `tag:${tag}`, cursor });
      for (const c of customers.nodes) {
        put(byPhone, lastTen(c.phone), device);
        put(byEmail, emailKey(c.email), device);
      }
      count += customers.nodes.length;
      cursor = customers.pageInfo.hasNextPage ? customers.pageInfo.endCursor : null;
    } while (cursor);
    console.log(`Shopify customers tagged ${tag}: ${count}`);
  }
  return { byPhone, byEmail, conflicts };
}

async function main() {
  const uri = process.env.NODE_ENV === "development"
    ? (process.env.LOCAL_MONGODB_URI || process.env.MONGODB_URI)
    : process.env.MONGODB_URI;
  const client = await MongoClient.connect(uri);
  try {
    const col = client.db().collection("user_tracking");
    const rows = await col
      .find(
        { type: "REGISTER", rewardSource: "scratch_card", device: { $exists: false } },
        { projection: { phone: 1, email: 1, timestamp: 1 } }
      )
      .toArray();
    console.log(`Scratch-card signups without a device: ${rows.length}`);
    if (!rows.length) return;

    const { byPhone, byEmail, conflicts } = await layoutByCustomer();
    if (conflicts) console.log(`Customers with both layout tags (skipped): ${conflicts}`);

    const ops = [];
    const tally = { desktop: 0, mobile: 0, unmatched: 0 };
    const byDay = {};
    let oldestUnmatched = null;
    for (const row of rows) {
      const device = byPhone.get(lastTen(row.phone)) || byEmail.get(emailKey(row.email)) || null;
      const day = new Date(row.timestamp.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10); // IST
      byDay[day] = byDay[day] || { desktop: 0, mobile: 0, unmatched: 0 };
      if (!device) {
        tally.unmatched++;
        byDay[day].unmatched++;
        if (!oldestUnmatched || row.timestamp < oldestUnmatched) oldestUnmatched = row.timestamp;
        continue;
      }
      tally[device]++;
      byDay[day][device]++;
      ops.push({
        updateOne: {
          filter: { _id: row._id, device: { $exists: false } },
          update: { $set: { device, deviceSource: "shopify_signup_tag" } },
        },
      });
    }

    console.log("\nIST day      desktop  mobile  unmatched");
    for (const day of Object.keys(byDay).sort().slice(-21)) {
      const d = byDay[day];
      console.log(`${day}  ${String(d.desktop).padStart(7)}  ${String(d.mobile).padStart(6)}  ${String(d.unmatched).padStart(9)}`);
    }
    console.log(`\nMatched: desktop ${tally.desktop}, mobile ${tally.mobile}. Unmatched: ${tally.unmatched}` +
      (tally.unmatched ? ` (no tagged Shopify customer with that phone / email — left as "Not recorded"; oldest ${oldestUnmatched.toISOString().slice(0, 10)})` : ""));

    if (!WRITE) {
      console.log(`\nDry run — nothing written. Re-run with --write to update ${ops.length} rows.`);
      return;
    }
    let modified = 0;
    for (let i = 0; i < ops.length; i += 500) {
      const res = await col.bulkWrite(ops.slice(i, i + 500), { ordered: false });
      modified += res.modifiedCount;
    }
    console.log(`\nUpdated ${modified} rows.`);
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
