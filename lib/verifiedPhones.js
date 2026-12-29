/**
 * Which mobile number a website customer has proved with an OTP.
 *
 * The phone on the Shopify profile is NOT proof: the customer can edit it without an OTP. Anything
 * that returns personal data for a phone number (Nitro addresses) must use this record instead.
 *
 * Collection: customer_verified_phones { _id: <Shopify customer gid>, mobile: "91XXXXXXXXXX", verifiedAt }
 */

const COLLECTION = 'customer_verified_phones';
const INDIAN_MOBILE = /^91[6-9]\d{9}$/;

// OTPs are 4 digits. A number is only trusted for personal data when it was confirmed within this many
// tries, so a guessed OTP can't be used to read a stranger's address.
const MAX_TRUSTED_ATTEMPTS = 5;

/** Best effort: must never slow down or fail a login. `mobile` is formatMobile() output. */
async function saveVerifiedPhone(db, customerId, mobile) {
  if (!customerId || !INDIAN_MOBILE.test(mobile || '')) return;
  try {
    await db.collection(COLLECTION).updateOne(
      { _id: String(customerId) },
      { $set: { mobile, verifiedAt: new Date() } },
      { upsert: true }
    );
  } catch (err) {
    console.error('[verifiedPhones] Save failed:', err.message);
  }
}

async function getVerifiedPhone(db, customerId) {
  if (!customerId) return null;
  const row = await db.collection(COLLECTION).findOne({ _id: String(customerId) });
  return INDIAN_MOBILE.test(row?.mobile || '') ? row.mobile : null;
}

module.exports = { saveVerifiedPhone, getVerifiedPhone, MAX_TRUSTED_ATTEMPTS };
