/**
 * Authentication Routes (Fastify)
 * Handles OTP sending, verification, and customer registration
 */

const crypto = require('crypto');
const { shopifyAdminFetch, shopifyStorefrontFetch, shopifyAdminRestFetch } = require('../lib/shopify');
const { getRewardConfig, drawPrize, findPrize, findCustomerReward, saveCustomerPrize, toRewardPayload } = require('../lib/signupRewards');
const { saveOptiPhoenix } = require('../lib/optiphoenix');
const { deviceFields } = require('../lib/device');
const { saveVerifiedPhone, MAX_TRUSTED_ATTEMPTS } = require('../lib/verifiedPhones');

function formatMobile(raw) {
  if (!raw) return "";
  let str = String(raw).trim();
  // Remove all non-digits
  let cleaned = str.replace(/\D/g, "");
  
  // If starts with 91 and has 12 digits (e.g. 919876543210)
  if (cleaned.length === 12 && cleaned.startsWith("91")) {
    cleaned = cleaned.substring(2);
  }

  // Remove leading zeros
  while (cleaned.startsWith("0")) {
    cleaned = cleaned.substring(1);
  }

  // If it's 10 digits, assume India (91 prefix for MSG91 and query)
  if (cleaned.length === 10) return "91" + cleaned;

  return cleaned;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PROFILE_TOKEN_TTL_MS = 15 * 60 * 1000;
// How long a new customer has, after the OTP, to send their name and email.
const SIGNUP_VERIFIED_TTL_MS = 30 * 60 * 1000;
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

// Shopify's REST errors arrive as raw JSON text. Customers must never see that,
// so turn the ones they can act on into plain words (null = nothing they can fix).
function customerFacingShopifyError(message = '') {
  const m = String(message).toLowerCase();
  if (m.includes('"email"') && m.includes('taken')) {
    return 'This email is already linked to another account. Please use a different email.';
  }
  if (m.includes('"email"')) return 'Please enter a valid email address.';
  if (m.includes('phone') && m.includes('taken')) {
    return 'This mobile number is already registered. Please log in instead.';
  }
  return null;
}

async function routes(fastify, options) {
  const db = fastify.mongo.db;
  const otpCollection = db.collection('otps');
  const customerCollection = db.collection('customers');

  // Helper for tracking - DEFINED AT TOP TO BE ACCESSIBLE BY ALL ROUTES
  // `extra` is merged into the stored record (e.g. { rewardSource, reward }).
  const trackUserEvent = async (type, user, request, extra = {}) => {
    // Perform tracking in background to avoid blocking response and affecting page load
    setImmediate(async () => {
      try {
        const trackingCollection = db.collection('user_tracking');
        const sessionIdentities = db.collection('session_identities');
        const sourcePage = request.body?.sourcePage || request.headers['referer'] || 'unknown';
        const sessionId = request.body?.sessionId || null;
        
        let duration = null;
        
        // If this is a logout, calculate time spent since the first event today
        if (type === 'LOGOUT' && (user?.email || user?.emailToUse)) {
           const firstEvent = await trackingCollection.findOne(
             { 
               email: user?.email || user?.emailToUse,
               timestamp: { $gte: new Date(new Date().setHours(0,0,0,0)) }
             },
             { sort: { timestamp: 1 } }
           );
           
           if (firstEvent) {
             duration = Math.floor((Date.now() - firstEvent.timestamp.getTime()) / 1000);
           }
        }

        const identifiedCustomer = {
          firstName: user?.first_name || user?.firstName || '',
          lastName: user?.last_name || user?.lastName || '',
          email: user?.email || user?.emailToUse || 'unknown',
          phone: user?.mobile || user?.phone || 'unknown'
        };

        const record = {
          type, // 'LOGIN', 'REGISTER', 'LOGOUT'
          ...identifiedCustomer,
          sessionId: extra.sessionId || sessionId || null,
          rewardSource: extra.rewardSource || request.body?.rewardSource || (type === 'REGISTER' || type === 'LOGIN' ? 'direct_login' : null),
          sourcePage,
          duration, // in seconds
          timestamp: new Date(),
          ip: request.ip,
          ...deviceFields(request), // device: desktop / mobile / tablet / app
          ...extra
        };

        await trackingCollection.insertOne(record);

        // 🔥 Dual-write to Postgres via Internal Sync API
        const syncServer = process.env.EXPO_PUBLIC_API_BASE_URL || 'http://127.0.0.1:5000';
        fetch(`${syncServer}/api/internal/sync/activity`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            event: type,
            page: sourcePage,
            sessionId: sessionId || 'unknown',
            anonymousId: sessionId || 'unknown',
            customerId: user?.id ? String(user.id) : null,
            productId: null,
            variantId: null,
            productTitle: null,
            price: 0,
            quantity: 0,
            metadata: { 
              source: 'website', 
              ip: request.ip,
              email: identifiedCustomer.email,
              phone: identifiedCustomer.phone,
              duration
            }
          })
        }).catch(e => console.error("[Sync Postgres] Failed auth tracking sync:", e.message));

        // Update Session Identity if sessionId is present
        if (sessionId && user?.id) {
           await sessionIdentities.updateOne(
             { sessionId },
             { $set: { userId: String(user.id), customer: identifiedCustomer, updatedAt: new Date() } },
             { upsert: true }
           );
           console.log(`[Auth] Linked SID ${sessionId} to User ${user.id}`);
        }
      } catch (err) {
        console.error(`[Tracking Error] Failed to track ${type}:`, err.message);
      }
    });
  };

  // POST /api/auth/check-customer
  fastify.post('/check-customer', async (request, reply) => {
    const { mobile } = request.body;
    if (!mobile) return reply.code(400).send({ error: 'Mobile required' });

    const formatted = formatMobile(mobile);
    const query = `{ customers(first: 1, query: "phone:${formatted}") { edges { node { id firstName lastName } } } }`;
    const data = await shopifyAdminFetch(query);
    const customer = data?.customers?.edges?.[0]?.node;

    if (customer) {
      return { exists: true, firstName: customer.firstName, lastName: customer.lastName };
    }
    return { exists: false };
  });

  // POST /api/auth/reward-lookup
  // Scratch-card popup, before OTP: new vs existing customer and the prize
  // they already hold (label + active/expired only — never the code).
  fastify.post('/reward-lookup', async (request, reply) => {
    const { mobile } = request.body || {};
    if (!mobile) return reply.code(400).send({ error: 'Mobile required' });

    const { prizes, windowDays } = await getRewardConfig(fastify.mongo.db);
    const found = await findCustomerReward(formatMobile(mobile), prizes);
    if (!found) return { exists: false, reward: null };
    return {
      exists: true,
      firstName: found.firstName,
      reward: toRewardPayload(found.prize, { createdAt: found.createdAt, withCode: false, windowDays }),
    };
  });

  // POST /api/auth/send-otp
  fastify.post('/send-otp', async (request, reply) => {
    const { mobile } = request.body;
    if (!mobile) return reply.code(400).send({ error: 'Mobile required' });

    const formatted = formatMobile(mobile);
    const otp = Math.floor(1000 + Math.random() * 9000).toString(); // 4-digit OTP
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 mins

    await otpCollection.updateOne(
      { mobile: formatted },
      {
        $set: { otp, expiresAt, attempts: 0, createdAt: new Date() },
        $unset: { signupVerifiedUntil: '', phoneTokenHash: '', phoneTokenExpiresAt: '' }
      },
      { upsert: true }
    );

    // Send SMS via MSG91
    try {
      const authKey = process.env.MSG91_AUTH_KEY;
      const templateId = process.env.MSG91_TEMPLATE_ID;

      if (authKey && templateId) {
        const msg91Url = `https://control.msg91.com/api/v5/otp?template_id=${templateId}&mobile=${formatted}&authkey=${authKey}&otp=${otp}`;
        const response = await fetch(msg91Url, { method: 'POST' });
        const textResponse = await response.text(); let result; try { result = JSON.parse(textResponse); } catch(e) { result = { type: 'error', message: textResponse }; }
        
        if (result.type !== "success") {
          console.error("[MSG91 Error]", result);
        } else {
          console.log(`[OTP] MSG91 Sent ${otp} to ${formatted}`);
        }
      } else {
        console.warn("[OTP] MSG91 credentials missing, logging to console only.");
        console.log(`[OTP] Sent ${otp} to ${formatted}`);
      }
    } catch (err) {
      console.error("[OTP SMS Error]", err);
    }
    
    return { success: true, message: 'OTP sent successfully' };
  });

  // Turns on a Shopify account that is still disabled after its password was set
  // and returns its access token (null when Shopify refuses, e.g. already active).
  const activateAccount = async (customerId, password) => {
    const link = await shopifyAdminFetch(
      `mutation activationUrl($customerId: ID!) {
        customerGenerateAccountActivationUrl(customerId: $customerId) {
          accountActivationUrl
          userErrors { field message }
        }
      }`,
      { customerId }
    );
    const activationUrl = link?.customerGenerateAccountActivationUrl?.accountActivationUrl;
    if (!activationUrl) return null;
    const data = await shopifyStorefrontFetch(
      `mutation activate($activationUrl: URL!, $password: String!) {
        customerActivateByUrl(activationUrl: $activationUrl, password: $password) {
          customerAccessToken { accessToken expiresAt }
          customerUserErrors { code message }
        }
      }`,
      { activationUrl, password }
    );
    return data?.customerActivateByUrl?.customerAccessToken?.accessToken || null;
  };

  // Logs in a customer whose phone was proved by OTP.
  // `phoneTrusted`: the OTP was confirmed in a few tries (lib/verifiedPhones.js).
  const completeLogin = async (customer, formatted, request, phoneTrusted) => {
    const { sessionId, rewardSource } = request.body || {};
    if (phoneTrusted) await saveVerifiedPhone(db, customer.id, formatted);
    // Convert experiment log → custom.optiphoenix. Not awaited: it must
    // never slow down or fail the login.
    saveOptiPhoenix(customer.id, request.body?.conv_exp_log);

    // Scratch-card popup: the code is only released here, after the OTP
    // proved the phone. A customer with no stored prize (e.g. signed up at
    // checkout) gets a fresh draw they can scratch.
    let reward = null;
    if (rewardSource === 'scratch_card') {
      try {
        const { prizes, windowDays } = await getRewardConfig(fastify.mongo.db);
        const stored = findPrize(customer.metafield?.value, prizes);
        if (stored) {
          reward = toRewardPayload(stored, { createdAt: customer.createdAt, withCode: true, windowDays });
        } else {
          const prize = drawPrize(prizes);
          await saveCustomerPrize(customer.id, prize);
          reward = toRewardPayload(prize, { createdAt: null, withCode: true, fresh: true, windowDays });
        }
      } catch (err) {
        console.error('[verify-otp] Scratch reward failed:', err.message);
      }
    }

    const emailToUse = customer.email || `${formatted}@lucirajewelry.com`;
    const numericCustomerId = customer.id.split('/').pop();

    // 1. Look up existing password from MongoDB to prevent invalidating other active device sessions
    let passwordToUse = (await customerCollection.findOne({ mobile: formatted }))?.password;
    let storefrontToken = null;
    let passwordUpdatedInShopify = false;

    // Helper to generate a new password, update Shopify, and save to DB
    const resetAndSavePassword = async () => {
      const freshPassword = crypto.randomBytes(16).toString("hex");
      await shopifyAdminRestFetch(`customers/${numericCustomerId}.json`, {}, {
        method: "PUT",
        body: JSON.stringify({
          customer: {
            id: numericCustomerId,
            password: freshPassword,
            password_confirmation: freshPassword
          }
        })
      });
      
      await customerCollection.updateOne(
        { mobile: formatted },
        { $set: { password: freshPassword, updatedAt: new Date() } },
        { upsert: true }
      );
      return freshPassword;
    };

    // 2. If no password exists in DB (legacy user), reset it once and save it
    if (!passwordToUse) {
      passwordToUse = await resetAndSavePassword();
      passwordUpdatedInShopify = true;
    }

    // 3. Create Storefront Customer Access Token using the persistent password
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const tokenData = await shopifyStorefrontFetch(`
          mutation customerAccessTokenCreate($input: CustomerAccessTokenCreateInput!) {
            customerAccessTokenCreate(input: $input) {
              customerAccessToken { accessToken expiresAt }
              userErrors { field message }
            }
          }
        `, {
          input: {
            email: emailToUse,
            password: passwordToUse
          }
        });
        
        const userErrors = tokenData?.customerAccessTokenCreate?.userErrors || [];
        
        // 4. Fallback: If password was somehow out of sync (e.g. manual reset), fix it
        if (userErrors.length > 0) {
          const hasAuthError = userErrors.some(e => e.message.toLowerCase().includes("unidentified"));
          if (hasAuthError && !passwordUpdatedInShopify) {
            console.log(`[verify-otp] Password mismatch for ${formatted}, resetting and syncing...`);
            passwordToUse = await resetAndSavePassword();
            passwordUpdatedInShopify = true;
            continue; // Retry with new synced password
          }
          console.error(`[verify-otp] Storefront token error:`, userErrors);
          if (!hasAuthError) break;
          // Right password but still refused: the account was never activated.
          storefrontToken = await activateAccount(customer.id, passwordToUse);
          if (storefrontToken) break;
        }

        if (tokenData?.customerAccessTokenCreate?.customerAccessToken?.accessToken) {
          storefrontToken = tokenData.customerAccessTokenCreate.customerAccessToken.accessToken;
          break;
        }
      } catch (err) {
        console.error(`[verify-otp] Failed to create storefront token (Attempt ${attempt}):`, err.message);
      }
      
      if (!storefrontToken && attempt < 3) {
        await new Promise(res => setTimeout(res, 1500));
      }
    }

    const finalToken = storefrontToken || ("simulated_token_" + crypto.randomBytes(16).toString('hex'));

    const canonicalPhone = customer.phone || (formatted.startsWith('+') ? formatted : `+${formatted}`);
    const userData = {
      id: customer.id,
      first_name: customer.firstName,
      last_name: customer.lastName,
      email: customer.email || emailToUse,
      mobile: canonicalPhone
    };

    // TRACK LOGIN with sessionId
    await trackUserEvent('LOGIN', userData, request, {
      rewardSource: rewardSource || (reward?.label ? 'spin_wheel' : 'direct_login'),
      sessionId,
      reward: reward?.label || null
    });

    return {
      status: 'LOGIN',
      user: userData,
      accessToken: finalToken,
      ...(reward ? { reward } : {})
    };
  };

  // POST /api/auth/verify-otp
  fastify.post('/verify-otp', async (request, reply) => {
    const { mobile, otp, canCompleteProfile } = request.body;
    if (!mobile || !otp) return reply.code(400).send({ error: 'Mobile and OTP required' });

    const formatted = formatMobile(mobile);
    // Counted before the OTP is read, so parallel guesses can't slip under the limit.
    await otpCollection.updateOne({ mobile: formatted }, { $inc: { attempts: 1 } });
    const record = await otpCollection.findOne({ mobile: formatted });

    if (!record || record.otp !== otp || record.expiresAt < new Date()) {
      return reply.code(400).send({ error: 'Invalid or expired OTP' });
    }

    const phoneTrusted = record.attempts <= MAX_TRUSTED_ATTEMPTS;

    // Check if customer exists in Shopify
    const query = `{ customers(first: 1, query: "phone:${formatted}") { edges { node { id firstName lastName email phone createdAt metafield(namespace: "custom", key: "win_prize_spin_the_sheel") { value } } } } }`;
    const data = await shopifyAdminFetch(query);
    const customer = data?.customers?.edges?.[0]?.node;

    if (customer && !customer.email) {
      // Accounts made at a store (OrnaVerse) can have a phone but no email, and
      // Shopify refuses to set a password on those. The OTP proved the phone, so
      // hand out a short-lived token that lets this customer add their email.
      const missing = ['email', ...(customer.firstName ? [] : ['firstName'])];
      const profileToken = crypto.randomBytes(32).toString('hex');
      await otpCollection.updateOne(
        { _id: record._id },
        {
          $unset: { otp: '' },
          $set: {
            profileTokenHash: sha256(profileToken),
            profileCustomerId: customer.id,
            phoneTrusted,
            profileExpiresAt: new Date(Date.now() + PROFILE_TOKEN_TTL_MS)
          }
        }
      );
      if (!canCompleteProfile) {
        // A page opened before this step existed can't show the email form.
        return reply.code(409).send({ error: 'Your account needs an email address. Please refresh the page and log in again.' });
      }
      return { status: 'PROFILE_REQUIRED', missing, firstName: customer.firstName || '', profileToken };
    }

    // OTP verified, clear it. A new customer still has to send their name and
    // email, so remember the number was proved: /register only accepts those.
    if (customer) {
      await otpCollection.deleteOne({ _id: record._id });
    } else {
      const until = new Date(Date.now() + SIGNUP_VERIFIED_TTL_MS);
      await otpCollection.updateOne(
        { _id: record._id },
        { $unset: { otp: '' }, $set: { signupVerifiedUntil: until, expiresAt: until } }
      );
    }

    if (customer) {
      try {
        return await completeLogin(customer, formatted, request, phoneTrusted);
      } catch (err) {
        console.error('[verify-otp] Login failed:', err.message);
        return reply.code(502).send({ error: 'We could not log you in right now. Please request a new OTP and try again.' });
      }
    }

    const canonicalFormatted = formatted.startsWith('+') ? formatted : `+${formatted}`;
    if (!phoneTrusted) return { status: 'REGISTER_REQUIRED', mobile: canonicalFormatted };
    // /register does not check an OTP itself. This token lets it know that the number was proved here.
    const phoneToken = crypto.randomBytes(32).toString('hex');
    await otpCollection.updateOne(
      { mobile: formatted },
      { $set: { phoneTokenHash: sha256(phoneToken), phoneTokenExpiresAt: new Date(Date.now() + PROFILE_TOKEN_TTL_MS) } },
      { upsert: true }
    );
    return { status: 'REGISTER_REQUIRED', mobile: canonicalFormatted, phoneToken };
  });

  // POST /api/auth/complete-profile
  // Second half of a login that verify-otp answered with PROFILE_REQUIRED: saves
  // the missing email on the customer's existing account, then logs them in.
  fastify.post('/complete-profile', async (request, reply) => {
    const { mobile, profileToken } = request.body || {};
    const email = String(request.body?.email || '').trim().toLowerCase();
    const firstName = String(request.body?.firstName || '').trim();
    const lastName = String(request.body?.lastName || '').trim();
    if (!mobile || !profileToken) return reply.code(400).send({ error: 'Please log in again.' });
    if (!EMAIL_RE.test(email)) return reply.code(400).send({ error: 'Please enter a valid email address.' });

    const formatted = formatMobile(mobile);
    const record = await otpCollection.findOne({ mobile: formatted });
    if (
      !record?.profileTokenHash ||
      record.profileTokenHash !== sha256(String(profileToken)) ||
      !(record.profileExpiresAt > new Date())
    ) {
      return reply.code(400).send({ error: 'This took too long. Please request a new OTP and try again.' });
    }

    try {
      const data = await shopifyAdminFetch(
        `query customerForProfile($id: ID!) { customer(id: $id) { id firstName lastName email phone createdAt metafield(namespace: "custom", key: "win_prize_spin_the_sheel") { value } } }`,
        { id: record.profileCustomerId }
      );
      const customer = data?.customer;
      if (!customer) throw new Error(`Customer ${record.profileCustomerId} not found`);

      // An email may have been added meanwhile (store team): never overwrite it.
      if (!customer.email) {
        const numericId = customer.id.split('/').pop();
        const addName = !customer.firstName && firstName;
        // Email only. completeLogin sets the password in its own request: sent
        // together, Shopify saves both but leaves the account disabled.
        await shopifyAdminRestFetch(`customers/${numericId}.json`, {}, {
          method: 'PUT',
          body: JSON.stringify({
            customer: {
              id: numericId,
              email,
              ...(addName ? { first_name: firstName, last_name: customer.lastName || lastName } : {})
            }
          })
        });
        customer.email = email;
        if (addName) {
          customer.firstName = firstName;
          customer.lastName = customer.lastName || lastName;
        }
      }

      const result = await completeLogin(customer, formatted, request, record.phoneTrusted === true);
      await otpCollection.deleteOne({ _id: record._id });
      return result;
    } catch (err) {
      console.error('[complete-profile] Failed:', err.message);
      const friendly = customerFacingShopifyError(err.message);
      return reply
        .code(friendly ? 409 : 502)
        .send({ error: friendly || 'We could not save your email right now. Please try again.' });
    }
  });

  // POST /api/auth/register
  fastify.post('/register', async (request, reply) => {
    const { firstName, lastName, email, mobile, sessionId, tags, rewardSource, phoneToken } = request.body;
    let { wonPrize, prizeLabel } = request.body;

    // Scratch card: the prize is drawn here, never trusted from the browser,
    // and stored as the label format the reward-coupon route reads.
    const rewardConfig = rewardSource === 'scratch_card' ? await getRewardConfig(fastify.mongo.db) : null;
    const scratchPrize = rewardConfig ? drawPrize(rewardConfig.prizes) : null;
    if (scratchPrize) {
      wonPrize = scratchPrize.label;
      prizeLabel = scratchPrize.label;
    }

    const randomPassword = crypto.randomBytes(16).toString('hex');
    try {
      const formattedMobile = formatMobile(mobile);
      if (!formattedMobile || formattedMobile.length < 10) {
        throw new Error("Invalid mobile number format");
      }

      // Basic validation for Indian numbers if they are 12 digits (91XXXXXXXXXX)
      if (formattedMobile.length === 12 && formattedMobile.startsWith("91")) {
        const localPart = formattedMobile.substring(2);
        if (!/^[6-9]/.test(localPart)) {
           // We'll still try, but log a warning
           console.warn(`[Register] Phone ${formattedMobile} does not start with 6,7,8,9. Shopify might reject it.`);
        }
      }

      // Only a number proved by OTP (verify-otp) can open an account.
      const proof = await otpCollection.findOne({ mobile: formattedMobile });
      if (!(proof?.signupVerifiedUntil > new Date())) {
        return reply.code(403).send({ error: 'Please verify your mobile number with an OTP to continue.', code: 'OTP_REQUIRED' });
      }

      const phoneString = formattedMobile.startsWith('+') ? formattedMobile : `+${formattedMobile}`;
      const defaultPhoneName = (mobile || formattedMobile || "").toString().replace(/^\+91/, "").replace(/^91(?=\d{10})/, "").trim() || phoneString;

      const restData = await shopifyAdminRestFetch('customers.json', {}, {
        method: "POST",
        body: JSON.stringify({
          customer: {
            first_name: (firstName || "").trim() || defaultPhoneName,
            last_name: (lastName || "").trim(),
            email: (email || "").trim() || `${formattedMobile}@lucirajewelry.com`,
            phone: phoneString,
            password: randomPassword,
            password_confirmation: randomPassword,
            verified_email: true,
            email_marketing_consent: {
              state: "subscribed",
              opt_in_level: "single_opt_in"
            },
            ...(tags ? { tags } : {})
          }
        })
      });

      if (restData.errors) {
        // Check for specific phone errors
        if (restData.errors.phone) {
           throw new Error(`Shopify rejected phone number: ${restData.errors.phone.join(", ")}`);
        }
        throw new Error(JSON.stringify(restData.errors));
      }

      const customer = restData?.data?.customer;
      if (!customer) {
        throw new Error("Failed to create customer in Shopify");
      }
      // Used once. A rejected attempt (e.g. email already taken) can retry without a new OTP.
      const consumed = await otpCollection.findOneAndDelete({
        _id: proof._id,
        signupVerifiedUntil: proof.signupVerifiedUntil
      });
      // The driver returns the document itself, or { value } in older versions.
      const consumedDoc = consumed?.value ?? consumed;

      // Save the generated password to MongoDB so it can be reused in future logins
      await customerCollection.updateOne(
        { mobile: formattedMobile },
        { $set: { password: randomPassword, updatedAt: new Date() } },
        { upsert: true }
      );

      // Only a number proved by OTP is remembered as verified. Best effort.
      if (phoneToken) {
        try {
          const validPhoneToken =
            consumedDoc?.phoneTokenHash &&
            consumedDoc.phoneTokenHash === sha256(String(phoneToken)) &&
            consumedDoc.phoneTokenExpiresAt > new Date();
          if (validPhoneToken) {
            await saveVerifiedPhone(db, `gid://shopify/Customer/${customer.id}`, formattedMobile);
          }
        } catch (err) {
          console.error('[register] Phone proof failed:', err.message);
        }
      }

      // Save the spin-the-wheel prize on the customer metafield so it stays
      // readable from the Shopify admin / segments. Best-effort: a failure here
      // must never block a successful registration.
      if (wonPrize) {
        try {
          const mfData = await shopifyAdminFetch(`
            mutation setSpinPrize($metafields: [MetafieldsSetInput!]!) {
              metafieldsSet(metafields: $metafields) {
                metafields { id key value }
                userErrors { field message }
              }
            }
          `, {
            metafields: [{
              ownerId: `gid://shopify/Customer/${customer.id}`,
              namespace: "custom",
              // NOTE: "sheel" is the actual key of the existing metafield
              // definition in Shopify ("Win Prize Spin the Wheel") - do not fix
              // the typo here or the write lands on a different field.
              key: "win_prize_spin_the_sheel",
              type: "single_line_text_field",
              value: String(wonPrize)
            }]
          });

          const mfErrors = mfData?.metafieldsSet?.userErrors || [];
          if (mfErrors.length) {
            console.error("[register] Spin prize metafield rejected:", mfErrors);
          }
        } catch (err) {
          console.error("[register] Failed to save spin prize metafield:", err.message, { wonPrize, prizeLabel });
        }
      }

      // Convert experiment log → custom.optiphoenix (best-effort, not awaited).
      saveOptiPhoenix(customer.id, request.body?.conv_exp_log);

      // Create Storefront Customer Access Token
      let storefrontToken = null;
      try {
        const tokenData = await shopifyStorefrontFetch(`
          mutation customerAccessTokenCreate($input: CustomerAccessTokenCreateInput!) {
            customerAccessTokenCreate(input: $input) {
              customerAccessToken { accessToken expiresAt }
              userErrors { field message }
            }
          }
        `, {
          input: {
            email: customer.email,
            password: randomPassword
          }
        });
        storefrontToken = tokenData?.customerAccessTokenCreate?.customerAccessToken?.accessToken;
      } catch (err) {
        console.error("[register] Failed to create storefront token:", err);
      }

      const finalToken = storefrontToken || ("simulated_token_" + crypto.randomBytes(16).toString('hex'));

      const userData = {
        id: `gid://shopify/Customer/${customer.id}`,
        first_name: customer.first_name || "",
        last_name: customer.last_name || "",
        email: customer.email || "",
        mobile: customer.phone || ""
      };

      // TRACK REGISTER with sessionId
      await trackUserEvent('REGISTER', userData, request, {
        rewardSource: scratchPrize
          ? 'scratch_card'
          : (rewardSource || (tags?.includes('pdp-offers-lead') ? 'unlock_coupon' : ((wonPrize || prizeLabel) ? 'spin_wheel' : 'direct_login'))),
        sessionId,
        reward: scratchPrize?.label || prizeLabel || wonPrize || null
      });

      return {
        status: 'REGISTER_SUCCESS',
        user: userData,
        accessToken: finalToken,
        ...(scratchPrize
          ? { reward: toRewardPayload(scratchPrize, { createdAt: null, withCode: true, fresh: true, windowDays: rewardConfig.windowDays }) }
          : {})
      };
    } catch (e) {
      console.error('[register] Failed:', e.message);
      return reply.code(500).send({ error: customerFacingShopifyError(e.message) || 'We could not create your account right now. Please try again.' });
    }
  });

  // POST /api/auth/logout
  fastify.post('/logout', async (request, reply) => {
    const { email, mobile, firstName, lastName } = request.body || {};
    
    // Track logout with the user data provided by the frontend
    await trackUserEvent('LOGOUT', { 
      email: email || 'active_session',
      mobile: mobile || 'unknown',
      first_name: firstName || '',
      last_name: lastName || ''
    }, request);

    return { success: true };
  });

  // GET /api/auth/admin-login
  fastify.get('/admin-login', async (request, reply) => {
      return { authenticated: false };
  });
}

module.exports = routes;
