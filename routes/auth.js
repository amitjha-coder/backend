/**
 * Authentication Routes (Fastify)
 * Handles OTP sending, verification, and customer registration
 */

const crypto = require('crypto');
const { shopifyAdminFetch, shopifyStorefrontFetch, shopifyAdminRestFetch } = require('../lib/shopify');
const { getRewardConfig, drawPrize, findPrize, findCustomerReward, saveCustomerPrize, toRewardPayload } = require('../lib/signupRewards');
const { saveOptiPhoenix } = require('../lib/optiphoenix');
const { deviceFields } = require('../lib/device');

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
      { $set: { otp, expiresAt, createdAt: new Date() } },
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

  // POST /api/auth/verify-otp
  fastify.post('/verify-otp', async (request, reply) => {
    const { mobile, otp, sessionId, rewardSource } = request.body;
    if (!mobile || !otp) return reply.code(400).send({ error: 'Mobile and OTP required' });

    const formatted = formatMobile(mobile);
    const record = await otpCollection.findOne({ mobile: formatted });

    if (!record || record.otp !== otp || record.expiresAt < new Date()) {
      return reply.code(400).send({ error: 'Invalid or expired OTP' });
    }

    // OTP verified, clear it
    await otpCollection.deleteOne({ _id: record._id });

    // Check if customer exists in Shopify
    const query = `{ customers(first: 1, query: "phone:${formatted}") { edges { node { id firstName lastName email phone createdAt metafield(namespace: "custom", key: "win_prize_spin_the_sheel") { value } } } } }`;
    const data = await shopifyAdminFetch(query);
    const customer = data?.customers?.edges?.[0]?.node;

    if (customer) {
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
      let savedCustomer = await customerCollection.findOne({ mobile: formatted });
      let passwordToUse = savedCustomer?.password;
      let storefrontToken = null;
      let passwordUpdatedInShopify = false;

      // Helper to generate a new password, update Shopify, and save to DB
      const resetAndSavePassword = async () => {
        const newPassword = crypto.randomBytes(16).toString("hex");
        await shopifyAdminRestFetch(`customers/${numericCustomerId}.json`, {}, {
          method: "PUT",
          body: JSON.stringify({
            customer: {
              id: numericCustomerId,
              password: newPassword,
              password_confirmation: newPassword
            }
          })
        });
        
        await customerCollection.updateOne(
          { mobile: formatted },
          { $set: { password: newPassword, updatedAt: new Date() } },
          { upsert: true }
        );
        return newPassword;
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
            break;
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
    }

    const canonicalFormatted = formatted.startsWith('+') ? formatted : `+${formatted}`;
    return { status: 'REGISTER_REQUIRED', mobile: canonicalFormatted };
  });

  // POST /api/auth/register
  fastify.post('/register', async (request, reply) => {
    const { firstName, lastName, email, mobile, sessionId, tags, rewardSource } = request.body;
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

      // Save the generated password to MongoDB so it can be reused in future logins
      await customerCollection.updateOne(
        { mobile: formattedMobile },
        { $set: { password: randomPassword, updatedAt: new Date() } },
        { upsert: true }
      );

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
      return reply.code(500).send({ error: e.message });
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
