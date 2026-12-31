/**
 * Cart Routes (Fastify)
 */

const { shopifyAdminFetch, shopifyStorefrontFetch } = require('../lib/shopify');
const { repriceItems, calculateCartTotal, calculateCartQuantity } = require('../lib/cartPricing');
const { reconcileCartStock } = require('../lib/cartStock');
const { withoutAppRemoved, clearAppRemoved, toIsoOrNull } = require('../lib/appCartRemovals');
const { deviceFields } = require('../lib/device');

async function routes(fastify, options) {
  const collection = fastify.mongo.db.collection('carts');

  // Cart totals and the Razorpay amount are both derived from the price engine,
  // so the stored line prices have to track the live metal rates. Without this,
  // a rate update between add-to-cart and pay-now shows one total on screen and
  // charges another. Failures here are non-fatal: we serve the stored prices,
  // and the checkout still re-prices before it bills anything.
  async function repriceCart(cart, { persist = true, freshStock = false } = {}) {
    if (!cart?.items?.length) return { cart, pricesChanged: false, stockChanged: false, flippedToMto: [] };

    try {
      const { items: repricedItems, changed, activeDiscounts } = await repriceItems(cart.items, {
        db: fastify.mongo.db,
        claimedDiscountIds: Array.isArray(cart.claimedDiscountIds) ? cart.claimedDiscountIds : [],
      });
      const stockCheck = await reconcileCartStock(repricedItems, {
        db: fastify.mongo.db,
        fresh: freshStock,
      });
      const items = stockCheck.items;
      cart.items = items;
      cart.totalAmount = calculateCartTotal(items);
      cart.totalQuantity = calculateCartQuantity(items);
      cart.activeDiscounts = activeDiscounts;

      if ((changed || stockCheck.changed) && persist && cart._id) {
        await collection.updateOne(
          { _id: cart._id },
          {
            $set: {
              items: cart.items,
              totalAmount: cart.totalAmount,
              totalQuantity: cart.totalQuantity,
              repricedAt: new Date(),
            },
          }
        );
      }

      return {
        cart,
        pricesChanged: changed,
        stockChanged: stockCheck.changed,
        flippedToMto: stockCheck.flippedToMto || [],
      };
    } catch (err) {
      console.error('[cart] Repricing failed, serving stored prices:', err.message);
      return { cart, pricesChanged: false, stockChanged: false, flippedToMto: [] };
    }
  }

  // Helper to build robust format-agnostic cart lookup query
  function buildCartQuery(userId, sessionId, context = 'storefront') {
    const conditions = [];
    const contextCondition = { $in: [context, 'localhost', 'storefront', null, ""] };
    if (userId) {
      const rawId = String(userId).trim();
      const userConditions = [
        { userId: rawId, context: contextCondition },
        { userId: `gid://shopify/Customer/${rawId.replace("gid://shopify/Customer/", "")}`, context: contextCondition },
        { userId: rawId.replace("gid://shopify/Customer/", ""), context: contextCondition }
      ];
      conditions.push({ $or: userConditions });
    }
    if (sessionId) {
      conditions.push({ sessionId, context: contextCondition });
    }
    return conditions.length === 1 ? conditions[0] : { $or: conditions };
  }

  // Helper for tracking events to user_tracking collection
  const trackCartEvent = async (type, payload, request) => {
    try {
      const trackingCollection = fastify.mongo.db.collection('user_tracking');
      const sourcePage = request.headers['referer'] || 'unknown';
      
      await trackingCollection.insertOne({
        type, // 'ADD_TO_CART', 'REMOVE_FROM_CART'
        userId: payload.userId || 'guest',
        sessionId: payload.sessionId || 'unknown',
        context: payload.context || 'storefront',
        email: payload.email || 'unknown',
        phone: payload.phone || 'unknown',
        product: payload.product?.title || 'unknown',
        variantId: payload.product?.variantId || 'unknown',
        sourcePage,
        timestamp: new Date(),
        ip: request.ip,
        ...deviceFields(request)
      });

      // 🔥 Dual-write to Postgres via Internal Sync API
      const syncServer = process.env.EXPO_PUBLIC_API_BASE_URL || 'http://127.0.0.1:5000';
      fetch(`${syncServer}/api/internal/sync/activity`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          event: type,
          page: sourcePage,
          sessionId: payload.sessionId || 'unknown',
          anonymousId: payload.sessionId || 'unknown',
          customerId: payload.userId !== 'guest' ? String(payload.userId) : null,
          productId: payload.product?.title || 'unknown',
          variantId: payload.product?.variantId || 'unknown',
          metadata: { ip: request.ip, source: 'website' }
        })
      }).catch(e => console.error("[Sync Postgres] Failed activity sync:", e.message));

      console.log(`[Tracking] ${type} tracked for ${payload.userId || payload.sessionId} in context ${payload.context || 'storefront'}`);
    } catch (err) {
      console.error(`[Tracking Error] Failed to track ${type}:`, err.message);
    }
  };

  // Helper for tracking abandoned carts specifically for the dashboard
  const updateAbandonedCart = async (payload) => {
    // Use setImmediate to avoid blocking the main request cycle (Vercel Edge / Function safe)
    setImmediate(async () => {
      try {
        const abandonedCollection = fastify.mongo.db.collection('abandoned_carts');
        const sessionIdentities = fastify.mongo.db.collection('session_identities');
        let { sessionId, userId, items, totalAmount, totalQuantity, context = 'storefront' } = payload;
        
        if (!sessionId && !userId) return;

        // 1. Identify the Customer
        let identifiedCustomer = payload.customer || null;

        // If we have a userId, we MUST get the details
        if (userId && !identifiedCustomer) {
           // A. Check persistent mapping first (fastest)
           const linkedIdentity = await sessionIdentities.findOne({ userId: String(userId) });
           if (linkedIdentity) {
             identifiedCustomer = linkedIdentity.customer;
           } else {
             // B. Check MongoDB orders (cached data)
             const ordersCol = fastify.mongo.db.collection('orders');
             const prevOrder = await ordersCol.findOne(
               { $or: [{ "shopifyPayload.customer.id": Number(userId) }, { "shopifyPayload.customer.id": String(userId) }] },
               { projection: { "shopifyPayload.customer": 1 }, sort: { createdAt: -1 } }
             );
             if (prevOrder?.shopifyPayload?.customer) {
               identifiedCustomer = {
                 firstName: prevOrder.shopifyPayload.customer.first_name,
                 lastName: prevOrder.shopifyPayload.customer.last_name,
                 email: prevOrder.shopifyPayload.customer.email,
                 phone: prevOrder.shopifyPayload.customer.phone
               };
             } else {
               // C. Fetch directly from Shopify (source of truth for new users)
               const gid = String(userId).startsWith("gid://") ? userId : `gid://shopify/Customer/${userId}`;
               const shopifyData = await shopifyAdminFetch(`
                 query getCustomer($id: ID!) {
                   customer(id: $id) {
                     firstName lastName email phone
                   }
                 }
               `, { id: gid });
               
               if (shopifyData?.customer) {
                 identifiedCustomer = {
                   firstName: shopifyData.customer.firstName || "",
                   lastName: shopifyData.customer.lastName || "",
                   email: shopifyData.customer.email || "",
                   phone: shopifyData.customer.phone || ""
                 };
               }
             }
           }
        }

        // If we have an identity and a sessionId, store/refresh the link
        if (identifiedCustomer && sessionId) {
           await sessionIdentities.updateOne(
             { sessionId },
             { $set: { userId: String(userId), customer: identifiedCustomer, updatedAt: new Date() } },
             { upsert: true }
           );
        }

        // If we DON'T have a userId but HAVE a sessionId, check for recognized session (Logout recognition)
        if (!userId && sessionId && !identifiedCustomer) {
          const linkedIdentity = await sessionIdentities.findOne({ sessionId });
          if (linkedIdentity) {
            identifiedCustomer = linkedIdentity.customer;
            userId = linkedIdentity.userId;
          }
        }

        // Check Nitro S2S API if still unidentified but we have a nitroId
        if (!identifiedCustomer && payload.nitroId) {
          try {
            console.log(`[Nitro S2S] Fetching contact details for nitro_id: ${payload.nitroId}`);
            const response = await fastify.inject({
              method: 'GET',
              url: `/api/nitro/contact-details?nitroId=${encodeURIComponent(payload.nitroId)}&parentId=default`
            });
            const nitroData = JSON.parse(response.payload);
            console.log(`[Nitro S2S Response]`, nitroData);
            
            if (nitroData && (nitroData.email || nitroData.phone)) {
              identifiedCustomer = {
                firstName: nitroData.firstname || "Nitro",
                lastName: nitroData.lastname || "User",
                email: nitroData.email || "",
                phone: nitroData.phone || "",
                pincode: nitroData.pincode || "",
                isNitroIdentified: true
              };
            }
          } catch (e) {
            console.error(`[Nitro S2S Error]`, e.message);
          }
        }

        // 2. Build Persistence Query
        const query = sessionId ? { sessionId, context } : { userId: String(userId), context };

        // 3. Find existing record to preserve context
        const existing = await abandonedCollection.findOne(query);

        // 4. Prepare Update Document
        const updateDoc = {
          items: items || [],
          totalAmount: totalAmount || 0,
          totalQuantity: totalQuantity || 0,
          updatedAt: new Date(),
          context
        };

        if (payload.ip) updateDoc.ip = payload.ip;
        if (sessionId) updateDoc.sessionId = sessionId;
        if (userId) updateDoc.userId = String(userId);
        
        if (identifiedCustomer) {
           updateDoc.customer = identifiedCustomer;
        } else if (existing?.customer) {
           updateDoc.customer = existing.customer;
        }

        // 5. Upsert the abandoned cart record
        await abandonedCollection.updateOne(query, { $set: updateDoc }, { upsert: true });
        
        // 6. Retroactive Linking: If this session just became identified, update all previous guest records
        if (sessionId && identifiedCustomer && userId) {
           await abandonedCollection.updateMany(
             { sessionId, context, customer: { $exists: false } },
             { $set: { userId: String(userId), customer: identifiedCustomer } }
           );
        }

        // 🔥 Dual-write to Postgres via Internal Sync API
        const syncServer = process.env.EXPO_PUBLIC_API_BASE_URL || 'http://127.0.0.1:5000';
        fetch(`${syncServer}/api/internal/sync/cart`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            userId: userId ? String(userId) : null,
            sessionId: sessionId || null,
            context,
            source: 'website',
            items: items || [],
            totalAmount: totalAmount || 0,
            totalQuantity: totalQuantity || 0,
            // When this cart state was written in Mongo. This push runs after customer
            // lookups, so the app uses it to ignore a snapshot older than its own latest change.
            cartUpdatedAt: toIsoOrNull(payload.cartUpdatedAt),
            metadata: { ip: payload.ip, customer: updateDoc.customer }
          })
        }).catch(e => console.error("[Sync Postgres] Failed cart sync:", e.message));

      } catch (err) {
        console.error("[AbandonedCart Error] Failed to update:", err.message);
      }
    });
  };

  // Canonical E.164 phone normalizer (+91XXXXXXXXXX)
  const normalizePhone = (value = "") => {
    if (!value) return "";
    const str = String(value).trim();
    if (!str) return "";

    // If international non-Indian number starting with '+'
    if (str.startsWith("+") && !str.startsWith("+91") && !str.startsWith("+0")) {
      const clean = str.replace(/[^\d]/g, "");
      if (clean.length >= 8 && clean.length <= 15) return `+${clean}`;
    }

    let digits = str.replace(/\D/g, "");
    if (digits.length === 12 && digits.startsWith("91")) {
      digits = digits.slice(2);
    }
    while (digits.startsWith("0")) {
      digits = digits.slice(1);
    }
    if (digits.length > 10 && digits.startsWith("91")) {
      digits = digits.slice(2);
      while (digits.startsWith("0")) {
        digits = digits.slice(1);
      }
    }
    if (/^[6-9]\d{9}$/.test(digits)) {
      return `+91${digits}`;
    }
    if (str.startsWith("+")) return str;
    if (digits.length === 10) return `+91${digits}`;
    return digits ? `+${digits}` : str;
  };

  // Helper to check if item is an excluded free product (Insurance / Gold coin / free gifts)
  const isExcludedFromWebhook = (item) => {
    if (!item) return true;
    const EXCLUDED_SKUS = ['LJ-INS-09RGLGD', 'LJ-GC100-995YGPG'];
    const EXCLUDED_VARIANT_IDS = ['47709366026458', '47661824082138'];

    const sku = String(item.sku || item.product_sku || item.variantSku || item.variant?.sku || '').trim().toUpperCase();
    if (EXCLUDED_SKUS.includes(sku)) return true;

    const vid = String(item.variantId || item.id || '').replace(/\D/g, '');
    if (EXCLUDED_VARIANT_IDS.includes(vid)) return true;

    if (item.isFreeGift) return true;
    return false;
  };

  // Helper to trigger ATC Webhook for real users or identified guests (100% non-blocking via setImmediate)
  const triggerAtcWebhook = (userId, items, request, sessionId, nitroId, explicitCustomer) => {
    setImmediate(async () => {
      try {
        if (!userId && !sessionId && !nitroId) return; 

        // Filter out excluded free products (Insurance / Gold coin / free gifts)
        const validItems = (Array.isArray(items) ? items : []).filter(item => !isExcludedFromWebhook(item));
        if (validItems.length === 0) return;

        // 1. Get Customer Details
        const sessionIdentities = fastify.mongo.db.collection('session_identities');
        let customer = explicitCustomer || null;

        if (!customer && userId) {
          const cleanUserId = String(userId).trim();
          const numericUserId = cleanUserId.replace(/.*Customer\//i, '');

          let linkedIdentity = await sessionIdentities.findOne({
            $or: [
              { userId: cleanUserId },
              { userId: numericUserId },
              { userId: `gid://shopify/Customer/${numericUserId}` }
            ]
          });

          if (!linkedIdentity && sessionId) {
            linkedIdentity = await sessionIdentities.findOne({ sessionId });
          }

          if (linkedIdentity && linkedIdentity.customer && (linkedIdentity.customer.email || linkedIdentity.customer.phone || linkedIdentity.customer.mobile)) {
            customer = linkedIdentity.customer;
          } else {
            // B. Check MongoDB orders (cached customer data)
            const ordersCol = fastify.mongo.db.collection('orders');
            const numId = Number(numericUserId);
            const prevOrder = (!isNaN(numId) && numId > 0) ? await ordersCol.findOne(
              { $or: [{ "shopifyPayload.customer.id": numId }, { "shopifyPayload.customer.id": String(numId) }] },
              { projection: { "shopifyPayload.customer": 1 }, sort: { createdAt: -1 } }
            ) : null;

            if (prevOrder?.shopifyPayload?.customer) {
              customer = {
                firstName: prevOrder.shopifyPayload.customer.first_name || "",
                lastName: prevOrder.shopifyPayload.customer.last_name || "",
                email: prevOrder.shopifyPayload.customer.email || "",
                phone: prevOrder.shopifyPayload.customer.phone || ""
              };
            } else {
              // C. Fallback to Shopify Admin API directly
              const gid = cleanUserId.startsWith("gid://") ? cleanUserId : `gid://shopify/Customer/${cleanUserId}`;
              const shopifyData = await shopifyAdminFetch(`
                query getCustomer($id: ID!) {
                  customer(id: $id) {
                    firstName lastName email phone
                  }
                }
              `, { id: gid }).catch(() => null);
              
              if (shopifyData?.customer) {
                customer = {
                  firstName: shopifyData.customer.firstName || "",
                  lastName: shopifyData.customer.lastName || "",
                  email: shopifyData.customer.email || "",
                  phone: shopifyData.customer.phone || ""
                };
              }
            }
          }
        } else if (!customer && sessionId) {
          const linkedIdentity = await sessionIdentities.findOne({ sessionId });
          if (linkedIdentity && linkedIdentity.customer && (linkedIdentity.customer.email || linkedIdentity.customer.phone || linkedIdentity.customer.mobile)) {
            customer = linkedIdentity.customer;
          }
        }

        if (!customer && nitroId) {
          try {
            const response = await fastify.inject({
              method: 'GET',
              url: `/api/nitro/contact-details?nitroId=${encodeURIComponent(nitroId)}&parentId=default`
            });
            const nitroData = JSON.parse(response.payload);
            if (nitroData && (nitroData.email || nitroData.phone)) {
              customer = {
                firstName: nitroData.firstname || "Nitro",
                lastName: nitroData.lastname || "User",
                email: nitroData.email || "",
                phone: nitroData.phone || "",
                pincode: nitroData.pincode || ""
              };
            }
          } catch(e) { }
        }

        if (!customer || (!customer.email && !customer.phone && !customer.mobile)) {
          return; // If still not identified, abort webhook
        }

        // Cache the identified customer in sessionIdentities for fast future lookups
        if (sessionId || userId) {
          sessionIdentities.updateOne(
            sessionId ? { sessionId } : { userId: String(userId) },
            { $set: { userId: String(userId), customer, updatedAt: new Date() } },
            { upsert: true }
          ).catch(() => {});
        }

        // Extract UTMs from cookie
        let utms = {};
        if (request && request.headers && request.headers.cookie) {
          const cookieStr = request.headers.cookie;
          const match = cookieStr.match(/lucira_utms=([^;]+)/);
          if (match && match[1]) {
            try {
              utms = JSON.parse(decodeURIComponent(match[1]));
            } catch(e) {}
          }
        }

        const rawPhone = customer?.mobile || customer?.phone || "";
        const normalizedMobile = normalizePhone(rawPhone);

        const leaddetails = {
          First_Name: customer?.firstName || (customer?.name ? customer.name.split(' ')[0] : "") || "Unknown",
          Last_Name: customer?.lastName || (customer?.name ? customer.name.split(' ').slice(1).join(' ') : "") || "Unknown",
          Mobile: normalizedMobile || rawPhone,
          Email: customer?.email || "",
          Pincode: customer?.pincode || "",
          Lead_Source: "Website",
          Allocation_Type: "Auto",
          UTM_Source: utms.utm_source || "",
          UTM_Medium: utms.utm_medium || "",
          UTM_Campaign: utms.utm_campaign || "",
          Deal_Trigger_Event: "ATC",
          Record_Type: "Sales"
        };

        const webhookUrl = "https://atc-headless-webhook-385594025448.asia-south1.run.app/webhookbe2p6x9n4r8";

        // Map all valid items into the products array for a single batch webhook
        const products = validItems.map((product) => {
          const itemAddedAt = product.addedAt ? new Date(product.addedAt).toISOString() : new Date().toISOString();
          const priceVal = Number(product.price || product.offerPrice || product.finalPrice || 0);
          const quantityVal = Number(product.quantity || 1);

          return {
            product_name: product.productName || product.title || "",
            price: Number.isFinite(priceVal) ? priceVal : 0,
            sku: product.sku || "",
            product_sku: product.sku || "",
            product_url: product.productUrl || (product.handle ? `https://www.lucirajewelry.com/products/${product.handle}` : ""),
            quantity: Number.isFinite(quantityVal) ? quantityVal : 1,
            product_type: product.productType || product.type || "",
            category: product.category || product.type || "",
            product_id: String(product.productId || product.id || product.shopifyId || ""),
            added_at: itemAddedAt
          };
        });

        // Compute total order value across all valid products
        const totalOrderVal = validItems.reduce((sum, product) => {
          const itemVal = Number(product.offerPrice || product.finalPrice || product.price || 0);
          const qty = Number(product.quantity || 1);
          return sum + (Number.isFinite(itemVal) ? itemVal * qty : 0);
        }, 0);

        // Find most recent added_at timestamp
        const latestAddedAt = validItems.reduce((latest, product) => {
          if (!product.addedAt) return latest;
          const dt = new Date(product.addedAt).toISOString();
          return dt > latest ? dt : latest;
        }, new Date().toISOString());

        const customerevent = {
          Event_Type: "ATC",
          Channel: "website",
          Order_Value: Math.round(totalOrderVal),
          Currency: "INR",
          Item_Added_At: latestAddedAt
        };

        const payload = { leaddetails, customerevent, products, order: {} };
        const customerName = `${leaddetails.First_Name || ''} ${leaddetails.Last_Name || ''}`.trim() || customer?.name || customer?.email || normalizedMobile || 'Unknown';
        const productSummary = products.length === 1 ? products[0].product_name : `${products.length} items (${products.map(p => p.product_name).join(', ')})`;

        const response = await fetch(webhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        }).catch(err => {
          console.error(`❌ [GCP ATC Network Error]:`, err.message);
          return null;
        });

        const productNames = products.map(p => `"${p.product_name}"`).join(', ');

        if (!response || !response.ok) {
          const errText = response ? await response.text().catch(() => '') : 'No response from GCP';
          console.error(`❌ [GCP ATC Error] Customer: "${customerName}", Products (${products.length}): [${productNames}], Status: ${response?.status || 'None'}: ${errText}`);
        } else {
          console.log(`✅ [GCP ATC Webhook] Customer: "${customerName}", Products (${products.length}): [${productNames}], Total: ₹${Math.round(totalOrderVal)}`);
        }

        // Update lastAtcWebhookSentAt on cart to track cooldown
        if (userId || sessionId) {
          const cartQuery = buildCartQuery(userId, sessionId, 'storefront');
          collection.updateOne(cartQuery, { $set: { lastAtcWebhookSentAt: new Date(), lastAtcWebhookItemsCount: validItems.length } }).catch(() => {});
        }
      } catch (err) {
        console.error(`[ATC Webhook Error]:`, err.message);
      }
    });
  };

  // GET /api/cart/get
  fastify.get('/get', async (request, reply) => {
    reply.header('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const { userId, sessionId, context = 'storefront' } = request.query;
    if (!userId && !sessionId) return reply.code(400).send({ error: 'Identity required' });

    const query = buildCartQuery(userId, sessionId, context);
    const cart = await collection.findOne(query);

    const result = cart || { items: [], totalAmount: 0, totalQuantity: 0, context };

    // Re-price and revalidate live store stock before anything reads these numbers —
    // this response is what the storefront renders as the cart total & dispatch status.
    const freshStock = request.query.freshStock === '1' || request.query.freshStock === 'true';
    const { pricesChanged, stockChanged, flippedToMto } = await repriceCart(result, { freshStock });
    result.pricesChanged = pricesChanged;
    result.stockChanged = stockChanged;
    if (flippedToMto?.length) result.flippedToMto = flippedToMto;

    // SECURITY: Minimize disclosure in the cart items if needed, but usually frontend needs variantId
    // For now, ensure no sensitive MongoDB internal fields are leaked.
    if (result._id) delete result._id;

    // Sync to abandoned carts on read as well to ensure dashboard is fresh
    if (result.items?.length > 0) {
      updateAbandonedCart({ 
        sessionId, 
        userId, 
        items: result.items, 
        totalAmount: result.totalAmount, 
        totalQuantity: result.totalQuantity, 
        context,
        cartUpdatedAt: result.updatedAt
      });
    }

    return result;
  });

  // POST /api/cart/add
  fastify.post('/add', async (request, reply) => {
    const { userId, sessionId, product, context = 'storefront', nitroId } = request.body;
    if (!userId && !sessionId) return reply.code(400).send({ error: 'Identity required' });

    const lookupQuery = buildCartQuery(userId, sessionId, context);
    const cart = await collection.findOne(lookupQuery) || { items: [], totalAmount: 0, totalQuantity: 0, context };

    const normalizeVid = (id) => String(id || '').replace(/.*ProductVariant\//i, '').trim();
    const targetVid = normalizeVid(product.variantId);
    
    // Check if item is a free gift from dashboard Free Gift Tiers
    const { getFreeGiftOffer } = require('../lib/cartPricing');
    const freeGiftOffer = await getFreeGiftOffer(fastify.mongo.db);
    const cleanId = (id) => String(id || '').replace(/.*ProductVariant\//i, '').trim().toLowerCase();
    const isTierGift = freeGiftOffer.enabled && freeGiftOffer.tiers.some(t => cleanId(t.giftVariantId) === targetVid.toLowerCase());

    if (isTierGift || product.isFreeGift) {
      product.isFreeGift = true;
      product.price = 0;
      product.finalPrice = 0;
    }

    // SECURITY: Prevent unauthorized ₹0 Gold Coin from entering the DB (legacy offer check)
    const GOLD_COIN_ID = "47661824082138";
    if (targetVid === GOLD_COIN_ID && !isTierGift && (Number(product.price) === 0 || product.isFreeGift)) {
      const db = fastify.mongo.db;
      const settings = await db.collection('settings').findOne({ key: 'gold_coin_offer' });
      const isEnabled = settings?.enabled ?? false;
      const threshold = Number(settings?.threshold) || 20000;
      
      const currentSubtotal = cart.items.reduce((acc, item) => {
        if (normalizeVid(item.variantId) === GOLD_COIN_ID) return acc;
        return acc + (Number(item.price || item.finalPrice || 0) * Number(item.quantity || 1));
      }, 0);

      if (!isEnabled || currentSubtotal < threshold) {
        console.warn(`[Security] Blocked attempt to add free Gold Coin. Enabled: ${isEnabled}, Subtotal: ${currentSubtotal}`);
        return reply.code(400).send({ error: "Promotion not available or threshold not met" });
      }
    }

    const existingIndex = cart.items.findIndex(i => normalizeVid(i.variantId) === targetVid);
    const incomingQty = Math.max(1, Number(product.quantity || 1));
    
    if (existingIndex > -1) {
      if (isTierGift || product.isFreeGift) {
        cart.items[existingIndex].quantity = incomingQty;
        cart.items[existingIndex].price = 0;
        cart.items[existingIndex].finalPrice = 0;
        cart.items[existingIndex].isFreeGift = true;
      } else {
        cart.items[existingIndex].quantity += incomingQty;
      }
      cart.items[existingIndex].updatedAt = new Date();
    } else {
      cart.items.unshift({ ...product, quantity: incomingQty, addedAt: new Date() });
    }

    // Added again on the website after being removed in the app: let it back in.
    clearAppRemoved(cart, [
      product.variantId,
      ...(Array.isArray(request.body.products) ? request.body.products.map((p) => p?.variantId) : []),
    ]);

    // The incoming price came from whichever page the customer had open, so
    // re-price before it becomes the cart's stored price. The updateOne below
    // persists the result.
    await repriceCart(cart, { persist: false });

    // Recalculate totals
    cart.totalAmount = cart.items.reduce((sum, item) => sum + (Number(item.finalPrice || item.price || 0) * Number(item.quantity || 1)), 0);
    cart.totalQuantity = cart.items.reduce((sum, item) => sum + item.quantity, 0);
    cart.updatedAt = new Date();
    cart.context = context;

    const targetQuery = cart._id ? { _id: cart._id } : (userId ? { userId: String(userId), context } : { sessionId, context });
    await collection.updateOne(targetQuery, { $set: cart }, { upsert: true });

    // TRACK ABANDONED CART
    updateAbandonedCart({ 
      sessionId, 
      userId, 
      items: cart.items, 
      totalAmount: cart.totalAmount, 
      totalQuantity: cart.totalQuantity, 
      context,
      nitroId,
      ip: request.ip,
      cartUpdatedAt: cart.updatedAt
    });

    // TRACK ADD TO CART EVENT
    await trackCartEvent('ADD_TO_CART', {
      userId,
      sessionId,
      context,
      product,
      email: request.body.email || cart.customer?.email,
      phone: request.body.phone || cart.customer?.phone
    }, request);

    // TRIGGER ATC WEBHOOK (for logged in users OR Nitro/Session identified guests with all cart items)
    triggerAtcWebhook(userId, cart.items, request, sessionId, nitroId);

    return cart;
  });

  // POST /api/cart/remove
  fastify.post('/remove', async (request, reply) => {
    const { userId, sessionId, variantId, context = 'storefront' } = request.body;
    const lookupQuery = buildCartQuery(userId, sessionId, context);
    const cart = await collection.findOne(lookupQuery);

    if (cart) {
      const normalizeVid = (id) => String(id || '').replace(/.*ProductVariant\//i, '').trim();
      const targetVid = normalizeVid(variantId);
      cart.items = cart.items.filter(i => normalizeVid(i.variantId) !== targetVid);
      cart.totalAmount = cart.items.reduce((sum, item) => sum + (Number(item.finalPrice || item.price || 0) * Number(item.quantity || 1)), 0);
      cart.totalQuantity = cart.items.reduce((sum, item) => sum + item.quantity, 0);
      cart.updatedAt = new Date();
      await collection.updateOne({ _id: cart._id }, { $set: cart });

      // TRACK ABANDONED CART UPDATE
      updateAbandonedCart({ 
        sessionId, 
        userId, 
        items: cart.items, 
        totalAmount: cart.totalAmount, 
        totalQuantity: cart.totalQuantity, 
        context,
        ip: request.ip,
        cartUpdatedAt: cart.updatedAt
      });
    }

    return cart || { items: [], totalAmount: 0, totalQuantity: 0, context };
  });

  // POST /api/cart/update
  fastify.post('/update', async (request, reply) => {
    const { userId, sessionId, currentVariantId, nextVariantId, quantity, size, price, finalPrice, variantTitle, inStock, sku, goldWeight, diamondTotalPcs, diamondCarat, leadTime, estDelivery, context = 'storefront' } = request.body;
    const lookupQuery = buildCartQuery(userId, sessionId, context);
    const cart = await collection.findOne(lookupQuery);

    if (cart) {
      const normalizeVid = (id) => String(id || '').replace(/.*ProductVariant\//i, '').trim();
      const targetVid = normalizeVid(currentVariantId);
      const itemIndex = cart.items.findIndex(i => normalizeVid(i.variantId) === targetVid);
      if (itemIndex > -1) {
        let fNextVid = nextVariantId;
        let fSize = size;
        let fPrice = price;
        let fVTitle = variantTitle;
        let fInStock = inStock;
        let fSku = sku;
        let fGWeight = goldWeight;
        let fDPcs = diamondTotalPcs;
        let fDCarat = diamondCarat;

        // Auto-find nextVariantId if missing but size is provided
        if (!fNextVid && size && cart.items[itemIndex].variantOptions) {
          const opt = cart.items[itemIndex].variantOptions.find(v => String(v.size) === String(size));
          if (opt) {
            fNextVid = opt.variantId;
            fSize = opt.size;
            fPrice = opt.price;
            fVTitle = opt.variantTitle;
            fInStock = opt.inStock;
            fSku = opt.sku;
            if (opt.goldWeight) fGWeight = opt.goldWeight;
            if (opt.diamondTotalPcs) fDPcs = opt.diamondTotalPcs;
            if (opt.diamondCarat) fDCarat = opt.diamondCarat;
          }
        }

        if (fNextVid) {
          clearAppRemoved(cart, [fNextVid]);
          cart.items[itemIndex].variantId = fNextVid;
          cart.items[itemIndex].size = fSize;
          cart.items[itemIndex].price = fPrice;
          if (finalPrice !== undefined) cart.items[itemIndex].finalPrice = finalPrice;
          else if (fPrice !== undefined) cart.items[itemIndex].finalPrice = fPrice;
          cart.items[itemIndex].variantTitle = fVTitle;
          cart.items[itemIndex].inStock = fInStock;
          cart.items[itemIndex].sku = fSku;
          
          if (fGWeight !== undefined) cart.items[itemIndex].goldWeight = fGWeight;
          if (fDPcs !== undefined) cart.items[itemIndex].diamondTotalPcs = fDPcs;
          if (fDCarat !== undefined) cart.items[itemIndex].diamondCarat = fDCarat;
          if (leadTime !== undefined) cart.items[itemIndex].leadTime = leadTime;
          if (estDelivery !== undefined) cart.items[itemIndex].estDelivery = estDelivery;
        }
        if (quantity !== undefined) {
          cart.items[itemIndex].quantity = Math.max(1, Number(quantity || 1));
        }
      }

      // A size swap carries the price from the client's variantOptions list, so
      // re-price it the same way every other write path does.
      await repriceCart(cart, { persist: false });

      cart.totalAmount = cart.items.reduce((sum, item) => sum + (Number(item.finalPrice || item.price || 0) * Number(item.quantity || 1)), 0);
      cart.totalQuantity = cart.items.reduce((sum, item) => sum + item.quantity, 0);
      cart.updatedAt = new Date();
      await collection.updateOne({ _id: cart._id }, { $set: cart });

      // TRACK ABANDONED CART UPDATE
      updateAbandonedCart({ 
        sessionId, 
        userId, 
        items: cart.items, 
        totalAmount: cart.totalAmount, 
        totalQuantity: cart.totalQuantity, 
        context,
        ip: request.ip,
        cartUpdatedAt: cart.updatedAt
      });
    }

    return cart || { items: [], totalAmount: 0, totalQuantity: 0, context };
  });

  // POST /api/cart/merge
  fastify.post('/merge', async (request, reply) => {
    const { userId, sessionId, context = 'storefront', customer: explicitCustomer } = request.body || {};
    if (!userId || !sessionId) return reply.code(400).send({ error: 'Identity required' });

    // Normalize variantId to numeric string for comparison (strips GID prefix)
    const normalizeVid = (id) => String(id || '').replace(/.*ProductVariant\//i, '').trim();

    const guestCart = await collection.findOne({ sessionId, context });
    const lookupQuery = buildCartQuery(userId, null, context);
    const userCart = await collection.findOne(lookupQuery) || { items: [], totalAmount: 0, totalQuantity: 0, context };

    if (guestCart && guestCart.items.length > 0) {
      // The guest added these on the website after logging out, so they are wanted.
      clearAppRemoved(userCart, guestCart.items.map((gItem) => gItem.variantId));
      guestCart.items.forEach(gItem => {
        const gVid = normalizeVid(gItem.variantId);
        const existing = userCart.items.find(uItem => normalizeVid(uItem.variantId) === gVid);
        if (existing) {
          existing.quantity += gItem.quantity;
          // If existing item has no price but guest item does, update it
          if (!Number(existing.price) && Number(gItem.price)) {
            existing.price = gItem.price;
            existing.finalPrice = gItem.finalPrice || gItem.price;
          }
          // Preserve the earlier addedAt timestamp if available
          if (!existing.addedAt && gItem.addedAt) {
            existing.addedAt = gItem.addedAt;
          }
        } else {
          userCart.items.unshift(gItem);
        }
      });

      // Merged guest lines carry whatever price the guest session stored, which
      // can be days old. The updateOne below persists the re-priced result.
      await repriceCart(userCart, { persist: false });

      userCart.totalAmount = userCart.items.reduce((sum, item) => sum + (Number(item.finalPrice || item.price || 0) * Number(item.quantity || 1)), 0);
      userCart.totalQuantity = userCart.items.reduce((sum, item) => sum + Number(item.quantity || 1), 0);
      userCart.updatedAt = new Date();
      userCart.context = context;

      const targetQuery = userCart._id ? { _id: userCart._id } : { userId: String(userId), context };
      await collection.updateOne(targetQuery, { $set: userCart }, { upsert: true });
      await collection.deleteOne({ sessionId, context });

      // TRACK ABANDONED CART MERGE (CONVERT GUEST TO REAL USER)
      updateAbandonedCart({ 
        sessionId, 
        userId, 
        items: userCart.items, 
        totalAmount: userCart.totalAmount, 
        totalQuantity: userCart.totalQuantity, 
        context,
        customer: explicitCustomer,
        cartUpdatedAt: userCart.updatedAt
      });

      // TRIGGER ATC WEBHOOK FOR ALL ITEMS IN MERGED CART (both older restored items & newly added items)
      if (userId && userCart.items.length > 0) {
        // Run asynchronously
        triggerAtcWebhook(userId, userCart.items, request, sessionId, null, explicitCustomer);
      }
    }

    return userCart;
  });

  // POST /api/cart/checkout
  fastify.post('/checkout', async (request, reply) => {
    const { userId, sessionId, context = 'storefront' } = request.body;
    const lookupQuery = buildCartQuery(userId, sessionId, context);
    const cart = await collection.findOne(lookupQuery);

    if (!cart) return { items: [], totalAmount: 0, totalQuantity: 0, pricesChanged: false, context };

    // Entering the checkout flow is the last cheap moment to re-price and re-check
    // live store stock before a draft order exists, so the customer sees any rate
    // or availability move here rather than on the payment sheet.
    const { pricesChanged, stockChanged, flippedToMto } = await repriceCart(cart, { freshStock: true });

    // On checkout start, ensure abandoned cart is fully synced with latest info
    updateAbandonedCart({
      sessionId,
      userId,
      items: cart.items,
      totalAmount: cart.totalAmount,
      totalQuantity: cart.totalQuantity,
      context,
      cartUpdatedAt: cart.updatedAt
    });

    if (cart._id) delete cart._id;
    cart.pricesChanged = pricesChanged;
    cart.stockChanged = stockChanged;
    if (flippedToMto?.length) cart.flippedToMto = flippedToMto;

    return cart;
  });

  // POST /api/cart/track-visit
  // Fired when user visits/lands on cart page (direct link via SMS/WhatsApp or header cart icon click)
  fastify.post('/track-visit', async (request, reply) => {
    const { userId, sessionId, context = 'storefront', nitroId, items: clientItems } = request.body || {};
    if (!userId && !sessionId) return reply.code(200).send({ success: false, message: 'Identity required' });

    // Respond immediately to the frontend so there is zero page lag
    reply.send({ success: true });

    setImmediate(async () => {
      try {
        const lookupQuery = buildCartQuery(userId, sessionId, context);
        const cart = await collection.findOne(lookupQuery);
        const sourceItems = (Array.isArray(cart?.items) && cart.items.length > 0) ? cart.items : (Array.isArray(clientItems) ? clientItems : []);
        if (sourceItems.length === 0) return;

        // Filter out excluded free products
        const validItems = sourceItems.filter(item => !isExcludedFromWebhook(item));
        if (validItems.length === 0) return;

        // Check 30-minute cooldown in database: allow through if cart items changed
        const now = new Date();
        const lastSent = cart?.lastAtcWebhookSentAt ? new Date(cart.lastAtcWebhookSentAt).getTime() : 0;
        const lastItemsCount = cart?.lastAtcWebhookItemsCount || 0;
        const COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes

        const itemsChanged = validItems.length !== lastItemsCount;

        if (!itemsChanged && lastSent && (now.getTime() - lastSent < COOLDOWN_MS)) {
          return;
        }

        // Update lastAtcWebhookSentAt in MongoDB
        if (cart?._id) {
          await collection.updateOne(
            { _id: cart._id },
            { $set: { lastAtcWebhookSentAt: now, lastAtcWebhookItemsCount: validItems.length } }
          ).catch(() => {});
        }

        // Fire webhook for valid items in a single batch request
        triggerAtcWebhook(userId, validItems, request, sessionId, nitroId);
      } catch (err) {
        console.error('[Cart Track-Visit Error]:', err.message);
      }
    });
  });

  // POST /api/cart/sync
  fastify.post('/sync', async (request, reply) => {
    const { userId, sessionId, items, context = 'storefront' } = request.body || {};
    if (!userId && !sessionId) return reply.code(400).send({ error: 'Identity required' });
    if (!Array.isArray(items)) return reply.code(400).send({ error: 'Items array is required' });

    const lookupQuery = buildCartQuery(userId, sessionId, context);
    let cart = await collection.findOne(lookupQuery);

    if (!cart) {
      cart = {
        userId: userId ? String(userId) : undefined,
        sessionId: sessionId || undefined,
        context,
        items: [],
        totalAmount: 0,
        totalQuantity: 0,
        createdAt: new Date()
      };
    }

    // /sync is how the storefront copies its Shopify cart lines in (fetchCart auto-heal, login
    // merge). Lines the shopper removed in the app are stale there, so never copy them back.
    const allowedItems = withoutAppRemoved(cart, items);

    const incomingItemsMapped = allowedItems.map(incomingItem => {
      const existing = cart.items?.find(i => {
        if (!i.variantId || !incomingItem.variantId) return false;
        return String(i.variantId).toLowerCase() === String(incomingItem.variantId).toLowerCase();
      });
      return {
        // preserve existing custom fields if they exist
        ...(existing || {}),
        variantId: incomingItem.variantId,
        productId: incomingItem.productId || incomingItem.id,
        quantity: Math.max(1, Number(incomingItem.quantity || 1)),
        price: Number(incomingItem.price || incomingItem.finalPrice || 0),
        variantTitle: incomingItem.variantTitle || "",
        title: incomingItem.title || "",
        sku: incomingItem.sku || "",
        image: incomingItem.image || "",
        handle: incomingItem.handle || "",
        
        // sync incoming dynamic technical fields if provided
        goldWeight: incomingItem.goldWeight || existing?.goldWeight || 0,
        goldPrice: incomingItem.goldPrice || existing?.goldPrice || 0,
        goldPricePerGram: incomingItem.goldPricePerGram || existing?.goldPricePerGram || 0,
        makingCharges: incomingItem.makingCharges || existing?.makingCharges || 0,
        diamondCharges: incomingItem.diamondCharges || existing?.diamondCharges || 0,
        gst: incomingItem.gst || existing?.gst || 0,
        finalPrice: incomingItem.finalPrice || existing?.finalPrice || 0,
        diamondTotalPcs: incomingItem.diamondTotalPcs || existing?.diamondTotalPcs || 0,
        diamondCarat: incomingItem.diamondCarat || existing?.diamondCarat || 0,
        engraving: incomingItem.engraving || existing?.engraving || "",
        engravingText: incomingItem.engravingText || existing?.engravingText || "",
        engravingFont: incomingItem.engravingFont || existing?.engravingFont || "",
        giftText: incomingItem.giftText || existing?.giftText || "",
        variantOptions: incomingItem.variantOptions || existing?.variantOptions || [],
        availableSizes: incomingItem.availableSizes || existing?.availableSizes || [],
        inStock: incomingItem.inStock !== undefined ? incomingItem.inStock : existing?.inStock,
        leadTime: incomingItem.leadTime || existing?.leadTime || 12,
        estDelivery: incomingItem.estDelivery || existing?.estDelivery || "",
      };
    });

    const existingItemsToKeep = (cart.items || []).filter(existing => {
      return !allowedItems.some(inc => {
        if (!inc.variantId || !existing.variantId) return false;
        return String(inc.variantId).toLowerCase() === String(existing.variantId).toLowerCase();
      });
    });

    cart.items = [...incomingItemsMapped, ...existingItemsToKeep];

    // /sync writes client-supplied prices, which are as old as the tab that sent
    // them. Re-price before they land in Mongo. The updateOne below persists.
    await repriceCart(cart, { persist: false });

    cart.totalAmount = cart.items.reduce((sum, item) => sum + (Number(item.price || 0) * Number(item.quantity || 1)), 0);
    cart.totalQuantity = cart.items.reduce((sum, item) => sum + Number(item.quantity || 0), 0);
    cart.updatedAt = new Date();
    cart.context = context;

    const targetQuery = cart._id ? { _id: cart._id } : (userId ? { userId: String(userId), context } : { sessionId, context });
    await collection.updateOne(targetQuery, { $set: cart }, { upsert: true });

    // TRACK ABANDONED CART SYNC
    updateAbandonedCart({ 
      sessionId, 
      userId, 
      items: cart.items, 
      totalAmount: cart.totalAmount, 
      totalQuantity: cart.totalQuantity, 
      context,
      ip: request.ip,
      cartUpdatedAt: cart.updatedAt
    });

    return cart;
  });

  // GET /api/cart/test-coupon
  fastify.get('/test-coupon', async (request, reply) => {
    const { code, id } = request.query;
    try {
      const discountData = await shopifyAdminFetch(`
        query getDiscount($code: String!) {
          codeDiscountNodeByCode(code: $code) {
            id
            codeDiscount {
              ... on DiscountCodeBasic {
                __typename
                title
                status
                summary
                customerGets {
                  items {
                    ... on AllDiscountItems { allItems }
                    ... on DiscountProducts { products(first: 100) { nodes { id } } }
                    ... on DiscountCollections { collections(first: 100) { nodes { id } } }
                  }
                }
              }
            }
          }
        }
      `, { code });

      const productsData = await shopifyStorefrontFetch(`
        query getCartProducts($ids: [ID!]!) {
          nodes(ids: $ids) {
            ... on Product {
              id
              collections(first: 100) {
                nodes { id handle }
              }
            }
          }
        }
      `, { ids: [id] });

      return { discount: discountData, product: productsData };
    } catch (e) {
      return { error: e.message };
    }
  });

  // GET /api/cart/coupons/active
  // Powers the storefront's "Saving Zone" drawer. Sourced from the dashboard's
  // Product Discounts list (settings.product_discounts_rules) rather than
  // querying Shopify live — an admin explicitly opts a rule into the drawer
  // via its "Show in Saving Zone" toggle, so this is never a surprise list.
  fastify.get('/coupons/active', async (request, reply) => {
    try {
      const settingsCollection = fastify.mongo.db.collection('settings');
      const settings = await settingsCollection.findOne({ key: 'product_discounts_rules' });
      const now = Date.now();

      const isMobileClient =
        request.query?.platform === 'mobile' ||
        request.headers['x-platform'] === 'mobile';

      const rules = (settings?.discounts || []).filter((d) =>
        (d.showInDrawer === true || d.isFeatured === true) &&
        (!d.mobileAppOnly || isMobileClient) &&
        // Birthday/anniversary coupons are personal — this list is public and
        // has no customer context, so showing one here would advertise a code
        // to every shopper. They are surfaced on the customer's own account
        // overview instead (GET /api/customer/occasion-coupons).
        !d.occasion &&
        d.active !== false &&
        (!d.startsAt || new Date(d.startsAt).getTime() <= now) &&
        (!d.endsAt || new Date(d.endsAt).getTime() >= now)
      );

      const coupons = rules.map((d) => {
        const valueLabel =
          d.discountType === 'percentage' ? `${d.discountValue}% off*` : `Flat ₹${d.discountValue} off*`;

        let condition = 'No minimum purchase required';
        let minAmount = 0;
        let maxAmount = d.maxRequirementValue || null;
        if (d.minRequirement === 'amount') {
          if (d.minRequirementValue > 0 && d.maxRequirementValue > 0) {
            minAmount = d.minRequirementValue;
            condition = `On Purchase between ₹${d.minRequirementValue.toLocaleString('en-IN')} – ₹${d.maxRequirementValue.toLocaleString('en-IN')}`;
          } else if (d.minRequirementValue > 0) {
            minAmount = d.minRequirementValue;
            condition = `On Purchase above ₹${d.minRequirementValue.toLocaleString('en-IN')}/-`;
          } else if (d.maxRequirementValue > 0) {
            condition = `On Purchase up to ₹${d.maxRequirementValue.toLocaleString('en-IN')}/-`;
          }
        } else if (d.minRequirement === 'quantity' && d.minRequirementValue > 0) {
          condition = `Minimum ${d.minRequirementValue} item${d.minRequirementValue > 1 ? 's' : ''} in cart`;
        }

        return {
          id: d.id,
          // "automatic" rules have no real Shopify code — they're claim-gated
          // (see /discount/claim) — so the frontend must branch on this
          // instead of always submitting `code` through coupon/validate.
          method: d.method,
          code: d.title,
          title: valueLabel,
          condition,
          minAmount,
          maxAmount,
          discountType: d.discountType,
          discountValue: d.discountValue,
          isFeatured: d.isFeatured === true,
          // Which label the drawer/banner ticket's spine shows for this rule.
          offerLabel: d.offerLabel === 'discount' ? 'discount' : 'bank_offer',
          // The frontend infers a rule's metal category (diamond/gold/all) from
          // text in code/title/condition — a code like "GRAND750" carries no
          // such keyword even when it's genuinely scoped to a Diamond Jewelry
          // collection here, so it was silently falling back to "all products"
          // and getting excluded from ever combining with another rule.
          // Forwarding the actual applied-to collection/product titles lets
          // the frontend classify by what the rule really applies to.
          collectionTitles: (d.selectedCollections || []).map((c) => c.title).filter(Boolean),
          productTitles: (d.selectedProducts || []).map((p) => p.title).filter(Boolean),
          // Carve-outs from the above (dashboard: "Exclusions"). Kept out of
          // `condition` on purpose — the frontend classifies a rule's metal
          // category from that string, so "Excluding Gold Coins" on a diamond
          // rule would flip it to gold. Enforcement is in /coupon/validate.
          excludedCollectionTitles: (d.excludedCollections || []).map((c) => c.title).filter(Boolean),
          // Stacking rules the cart needs in order to decide whether to
          // strip redeemed coins / block a second coupon.
          coinsApplicable: d.coinsApplicable === true,
          combineCoupons: d.combineCoupons === true,
          // A featured-only rule (isFeatured but not showInDrawer) belongs in
          // the "Featured Offer" banner only, not the Saving Zone drawer list
          // — the frontend filters this same combined list two different
          // ways for the two surfaces, so this flag has to ride along.
          showInDrawer: d.showInDrawer === true,
          showInMobileApp: d.showInMobileApp === true || d.mobileAppOnly === true,
          mobileAppOnly: d.mobileAppOnly === true,
        };
      });

      return reply.send({ success: true, coupons });
    } catch (error) {
      console.error("FETCH COUPONS ERROR:", error);
      return reply.code(500).send({ error: "Failed to fetch active coupons", message: error.message });
    }
  });

  // POST /api/cart/discount/claim
  // Claim-gated automatic discounts (Product Discounts rules with "Show in
  // Saving Zone drawer" on) don't add a line item like a free gift does —
  // there's nothing to detect "is this claimed" from the cart's items, so the
  // claim itself is stored as a flag on the cart doc. repriceCart (called
  // below) re-evaluates pricing immediately so the response reflects the
  // discount as applied.
  fastify.post('/discount/claim', async (request, reply) => {
    const { userId, sessionId, discountId, context = 'storefront', platform } = request.body || {};
    if (!discountId) return reply.code(400).send({ error: 'discountId is required' });

    const isMobileClientClaim =
      platform === 'mobile' ||
      request.body?.platform === 'mobile' ||
      request.headers['x-platform'] === 'mobile' ||
      /MobileApp|Expo|ReactNative/i.test(request.headers['user-agent'] || '');

    const settingsDoc = await collection.findOne({ key: 'product_discounts_rules' });
    const matchingRule = (settingsDoc?.discounts || []).find((d) => d.id === discountId);
    if (matchingRule?.mobileAppOnly && !isMobileClientClaim) {
      return reply.code(400).send({ error: 'This offer is exclusively applicable on the Lucira Mobile App.' });
    }

    const lookupQuery = buildCartQuery(userId, sessionId, context);
    const cart = await collection.findOne(lookupQuery);
    if (!cart) return reply.code(404).send({ error: 'Cart not found' });

    // Replace the claimed array entirely so only one discount can be active at a time
    cart.claimedDiscountIds = [discountId];
    cart.updatedAt = new Date();

    const { pricesChanged } = await repriceCart(cart, { persist: false });
    await collection.updateOne(
      { _id: cart._id },
      { $set: { claimedDiscountIds: cart.claimedDiscountIds, items: cart.items, totalAmount: cart.totalAmount, totalQuantity: cart.totalQuantity, updatedAt: cart.updatedAt } }
    );
    if (cart._id) delete cart._id;
    return cart;
  });

  // POST /api/cart/discount/unclaim
  fastify.post('/discount/unclaim', async (request, reply) => {
    const { userId, sessionId, discountId, context = 'storefront' } = request.body || {};
    if (!discountId) return reply.code(400).send({ error: 'discountId is required' });

    const lookupQuery = buildCartQuery(userId, sessionId, context);
    const cart = await collection.findOne(lookupQuery);
    if (!cart) return reply.code(404).send({ error: 'Cart not found' });

    const claimedDiscountIds = (Array.isArray(cart.claimedDiscountIds) ? cart.claimedDiscountIds : []).filter((id) => id !== discountId);
    cart.claimedDiscountIds = claimedDiscountIds;
    cart.updatedAt = new Date();

    const { pricesChanged } = await repriceCart(cart, { persist: false });
    await collection.updateOne(
      { _id: cart._id },
      { $set: { claimedDiscountIds, items: cart.items, totalAmount: cart.totalAmount, totalQuantity: cart.totalQuantity, updatedAt: cart.updatedAt } }
    );
    if (cart._id) delete cart._id;
    return cart;
  });

  // POST /api/cart/coupon/validate
  fastify.post('/coupon/validate', async (request, reply) => {
    try {
      const { items, couponCode, customerEmail, platform } = request.body || {};

      if (!couponCode) {
        return reply.code(400).send({ error: "Coupon code is required" });
      }

      const isMobileValidate =
        platform === 'mobile' ||
        request.body?.platform === 'mobile' ||
        request.headers['x-platform'] === 'mobile' ||
        /MobileApp|Expo|ReactNative/i.test(request.headers['user-agent'] || '');

      // Mobile App Only restriction check
      const settingsCollection = fastify.mongo.db.collection('settings');
      const discountSettings = await settingsCollection.findOne({ key: 'product_discounts_rules' });
      const wantedCode = String(couponCode).trim().toUpperCase();
      const matchingDiscountRule = (discountSettings?.discounts || []).find(
        (d) => String(d.title || '').trim().toUpperCase() === wantedCode
      );

      if (matchingDiscountRule?.mobileAppOnly && !isMobileValidate) {
        return reply.code(400).send({
          error: "This coupon is exclusively applicable on the Lucira Mobile App. Download our app to redeem this offer!"
        });
      }

      // Query ALL 3 discount types: Basic, BuyXGetY, FreeShipping
      // Previously only DiscountCodeBasic was queried → BuyXGetY / FreeShipping silently failed
      const discountData = await shopifyAdminFetch(`
        query getDiscount($code: String!) {
          codeDiscountNodeByCode(code: $code) {
            id
            codeDiscount {
              ... on DiscountCodeBasic {
                __typename
                title
                status
                summary
                shortSummary
                minimumRequirement {
                  ... on DiscountMinimumQuantity { greaterThanOrEqualToQuantity }
                  ... on DiscountMinimumSubtotal { greaterThanOrEqualToSubtotal { amount } }
                }
                customerGets {
                  value {
                    ... on DiscountAmount {
                      amount { amount }
                    }
                    ... on DiscountPercentage {
                      percentage
                    }
                  }
                  items {
                    ... on AllDiscountItems { allItems }
                    ... on DiscountProducts {
                      products(first: 100) { nodes { id } }
                    }
                    ... on DiscountCollections {
                      collections(first: 100) { nodes { id } }
                    }
                  }
                }
              }
              ... on DiscountCodeBxgy {
                __typename
                title
                status
                summary
              }
              ... on DiscountCodeFreeShipping {
                __typename
                title
                status
                summary
                minimumRequirement {
                  ... on DiscountMinimumQuantity { greaterThanOrEqualToQuantity }
                  ... on DiscountMinimumSubtotal { greaterThanOrEqualToSubtotal { amount } }
                }
              }
            }
          }
        }
      `, { code: couponCode });

      const discountNode = discountData?.codeDiscountNodeByCode;
      const discountInfo = discountNode?.codeDiscount;

      // Check discount exists and is active
      if (!discountNode || !discountInfo || discountInfo.status !== "ACTIVE") {
        return reply.code(400).send({ error: "Invalid or expired coupon code" });
      }

      // A birthday/anniversary coupon is ONE shared code whose entitlement
      // lives in Shopify's customer selection — which the query above says
      // nothing about, so nothing here would otherwise stop a leaked code from
      // working for every shopper. The identity comes from the customer's own
      // access token, never from the client-supplied email.
      const occasionBlock = await require('../lib/occasionCoupons').entitlementError(
        fastify.mongo.db,
        couponCode,
        async () => {
          const auth = request.headers.authorization || '';
          const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
          if (!token || token.startsWith('simulated_')) return null;
          try {
            const data = await shopifyStorefrontFetch(
              `query($customerAccessToken: String!) { customer(customerAccessToken: $customerAccessToken) { id } }`,
              { customerAccessToken: token }
            );
            return data?.customer?.id || null;
          } catch (err) {
            return null;
          }
        }
      );
      if (occasionBlock) {
        return reply.code(400).send({ error: occasionBlock });
      }

      const discountType = discountInfo.__typename;

      let value = 0;
      let valueType = "FIXED_AMOUNT";
      let summary = discountInfo.summary || discountInfo.shortSummary || "Coupon applied successfully";

      if (discountType === "DiscountCodeBasic") {
        if (discountInfo.customerGets?.value?.amount) {
          value = Number(discountInfo.customerGets.value.amount.amount);
          valueType = "FIXED_AMOUNT";
        } else if (discountInfo.customerGets?.value?.percentage !== undefined) {
          // Shopify returns 0.1 for 10% — convert to actual percentage number
          value = Number(discountInfo.customerGets.value.percentage) * 100;
          valueType = "PERCENTAGE";
        }

        // Check minimum purchase requirement
        const minRequirement = discountInfo.minimumRequirement;
        if (minRequirement?.greaterThanOrEqualToSubtotal) {
          const minAmount = Number(minRequirement.greaterThanOrEqualToSubtotal.amount);
          const cartSubtotal = (items || []).reduce((sum, item) => sum + (Number(item.price || 0) * Number(item.quantity || 1)), 0);
          if (cartSubtotal < minAmount) {
            return reply.code(400).send({
              error: `Minimum purchase of ₹${minAmount.toLocaleString('en-IN')} required to use this coupon. Your cart total is ₹${cartSubtotal.toLocaleString('en-IN')}.`
            });
          }
        }

        // --- Product/Collection eligibility check ---
        const entitledItems = discountInfo.customerGets?.items;

        if (entitledItems && !entitledItems.allItems) {
          const entitledProductIds = entitledItems.products?.nodes?.map(p => p.id) || [];
          const entitledCollectionIds = entitledItems.collections?.nodes?.map(c => c.id) || [];

          console.log("DEBUG: Entitled Products:", entitledProductIds);
          console.log("DEBUG: Entitled Collection IDs:", entitledCollectionIds);

          const cartProductIds = (items || []).map(item => {
            const id = item.shopifyId || item.productId || item.id;
            return (id && id.toString().includes("gid://")) ? id : `gid://shopify/Product/${id}`;
          }).filter(Boolean);

          console.log("DEBUG: Cart Product GIDs:", cartProductIds);

          // 1. Fetch real-time collection memberships for the cart products from Shopify
          let shopifyProducts = [];
          if (cartProductIds.length > 0) {
            try {
              // Using Storefront API instead of Admin API because Admin API sometimes returns null for nodes
              const productsData = await shopifyStorefrontFetch(`
                query getCartProducts($ids: [ID!]!) {
                  nodes(ids: $ids) {
                    ... on Product {
                      id
                      tags
                      collections(first: 100) {
                        nodes { id handle }
                      }
                    }
                  }
                }
              `, { ids: cartProductIds });
              shopifyProducts = productsData?.nodes?.filter(Boolean) || [];
            } catch (shopifyErr) {
              console.error("ERROR fetching cart products from Shopify Storefront API:", shopifyErr);
            }
          }

          console.log("DEBUG: Shopify Products found:", JSON.stringify(shopifyProducts));

          // 2. Fetch from MongoDB next_local_db.products for fallback/tag-matching
          let dbProducts = [];
          try {
            const db = fastify.mongo.client.db("next_local_db");
            const productsCollection = db.collection("products");
            dbProducts = await productsCollection.find({ 
              shopifyId: { $in: cartProductIds } 
            }).project({ shopifyId: 1, collectionHandles: 1, tags: 1 }).toArray();
          } catch (dbErr) {
            console.error("ERROR querying products from DB:", dbErr);
          }

          console.log("DEBUG: DB Products found:", dbProducts.map(p => ({ id: p.shopifyId, collections: p.collectionHandles, tags: p.tags })));

          let entitledCollectionHandles = [];
          if (entitledCollectionIds.length > 0) {
            // Fetch handles for the entitled collection IDs with chunking
            const uniqueCollIds = [...new Set(entitledCollectionIds)];
            const CHUNK_SIZE = 100;
            const collNodes = [];

            const chunkPromises = [];

            for (let i = 0; i < uniqueCollIds.length; i += CHUNK_SIZE) {
              const chunk = uniqueCollIds.slice(i, i + CHUNK_SIZE);
              chunkPromises.push(
                shopifyAdminFetch(`
                  query getCollections($ids: [ID!]!) {
                    nodes(ids: $ids) {
                      ... on Collection {
                        id
                        handle
                      }
                    }
                  }
                `, { ids: chunk }).catch(collErr => {
                  console.error("ERROR fetching collection handles:", collErr);
                  return null;
                })
              );
            }

            const chunkResults = await Promise.all(chunkPromises);
            chunkResults.forEach((collectionsData) => {
              if (collectionsData?.nodes) {
                collNodes.push(...collectionsData.nodes);
              }
            });
            
            entitledCollectionHandles = collNodes.map(n => n.handle).filter(Boolean) || [];
            console.log("DEBUG: Entitled Collection Handles:", entitledCollectionHandles);
          }

          const applicableItems = (items || []).filter(item => {
            // Normalize Product GID for comparison
            const rawId = item.shopifyId || item.productId || item.id;
            let productGid = (rawId && rawId.toString().includes("gid://")) ? rawId : `gid://shopify/Product/${rawId}`;

            // 1. Check if product is explicitly entitled
            let isProductEntitled = entitledProductIds.includes(productGid);
            
            // 2. Check if any of product's collections are entitled (via Shopify Real-time API)
            const shopifyProduct = shopifyProducts.find(p => p.id === productGid);
            const productCollectionIds = shopifyProduct?.collections?.nodes?.map(c => c.id) || [];
            const productCollectionHandles = shopifyProduct?.collections?.nodes?.map(c => c.handle) || [];
            
            let isCollectionEntitled = entitledCollectionIds.some(cid => productCollectionIds.includes(cid)) ||
                                       entitledCollectionHandles.some(ch => productCollectionHandles.includes(ch));

            // 3. Fallback: Check MongoDB collections/tags matching
            if (!isCollectionEntitled) {
              const dbProduct = dbProducts.find(p => p.shopifyId === productGid);
              if (dbProduct) {
                // 3a. Check collectionHandles in DB (if any exist)
                if (dbProduct.collectionHandles && entitledCollectionHandles.length > 0) {
                  isCollectionEntitled = dbProduct.collectionHandles.some(h => entitledCollectionHandles.includes(h));
                }
                // 3b. Check tags converted to handles/slugs matching entitled collection handles
                if (!isCollectionEntitled && dbProduct.tags && entitledCollectionHandles.length > 0) {
                  const tagSlugs = dbProduct.tags.map(tag => tag.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, ''));
                  isCollectionEntitled = tagSlugs.some(slug => entitledCollectionHandles.includes(slug));
                }
              }
              
              // 3c. FINAL FALLBACK: Check if the product handle or title contains the collection handle words
              if (!isCollectionEntitled && entitledCollectionHandles.length > 0) {
                const lowerHandle = (item.handle || "").toLowerCase();
                const lowerTitle = (item.title || "").toLowerCase();
                const lowerType = (item.type || item.category || "").toLowerCase();
                
                // Helper to normalize strings (remove punctuation, apostrophes, and 's' at the end of words)
                const normalize = (str) => {
                  return str.replace(/['’]s/g, '') // remove 's and ’s
                            .replace(/[^a-z0-9\s-]/g, ' ') // remove other punctuation
                            .replace(/-/g, ' ') // dashes to spaces
                            .split(/\s+/)
                            .map(w => w.endsWith('s') && w.length > 3 ? w.slice(0, -1) : w) // simple depluralize
                            .filter(Boolean)
                            .join(' ');
                };

                const normTitle = normalize(lowerTitle);
                const normHandle = normalize(lowerHandle);
                const normType = normalize(lowerType);

                isCollectionEntitled = entitledCollectionHandles.some(ch => {
                   const normColl = normalize(ch);
                   // If the normalized collection string is entirely contained in the normalized title/handle/type
                   if (normHandle.includes(normColl) || normTitle.includes(normColl) || normType.includes(normColl)) {
                     return true;
                   }
                   
                   // Or if all significant words of the collection handle exist in the title/handle
                   const collWords = normColl.split(' ').filter(w => w.length > 2 && w !== 'all' && w !== 'collection');
                   if (collWords.length > 0) {
                     return collWords.every(w => normHandle.includes(w) || normTitle.includes(w) || normType.includes(w));
                   }
                   return false;
                });
                
                // Extra Smart Fallback: If the coupon is for 'diamond-jewelry', and the cart item actually has diamonds,
                // allow it even if the product was accidentally missed from the Shopify collection.
                if (!isCollectionEntitled && entitledCollectionHandles.includes('diamond-jewelry')) {
                  if (item.diamondTotalPcs > 0 || (item.diamondCharges && item.diamondCharges > 0)) {
                    isCollectionEntitled = true;
                  }
                }
              }
            }

            console.log(`DEBUG: Item ${rawId} - Product Entitled: ${isProductEntitled}, Collection Entitled: ${isCollectionEntitled}`);
            return isProductEntitled || isCollectionEntitled;
          });

          console.log("DEBUG: Applicable items count:", applicableItems.length);

          if (applicableItems.length === 0) {
            return reply.code(400).send({
              error: "This coupon is not applicable to the items in your cart."
            });
          }

          var applicableItemIds = applicableItems.map(item => {
            const rawId = item.shopifyId || item.productId || item.id;
            return (rawId && rawId.toString().includes("gid://")) ? rawId : `gid://shopify/Product/${rawId}`;
          });
        }

        // --- Dashboard "Exclusions" carve-out ---
        // Shopify's discount model can only say what a code applies TO, so a
        // rule's excluded collections live in our own settings doc and have to
        // be subtracted here — this endpoint's applicableItemIds is what the
        // storefront prices the coupon against (see lib/coupons.js).
        // Runs for an all-items code too: an unscoped coupon with exclusions
        // becomes a restricted one covering everything but the carve-outs.
        try {
          const settings = await fastify.mongo.db.collection('settings').findOne({ key: 'product_discounts_rules' });
          const wanted = String(couponCode).trim().toUpperCase();
          const rule = (settings?.discounts || []).find(
            (d) => String(d.title || '').trim().toUpperCase() === wanted
          );

          if (rule?.maxRequirementValue) {
            const currentSubtotal = (items || []).reduce((sum, item) => sum + (Number(item.price || 0) * Number(item.quantity || 1)), 0);
            if (currentSubtotal > Number(rule.maxRequirementValue)) {
              return reply.code(400).send({
                error: `Maximum purchase limit of ₹${Number(rule.maxRequirementValue).toLocaleString('en-IN')} exceeded for this coupon. Your cart total is ₹${currentSubtotal.toLocaleString('en-IN')}.`
              });
            }
          }
          // Matched on the numeric tail so a bare id and a GID compare equal —
          // a silent miss here would hand out an excluded discount.
          const idKey = (id) => String(id || '').split('/').pop();
          const excludedCollectionKeys = (rule?.excludedCollections || []).map((c) => idKey(c.id)).filter(Boolean);

          if (excludedCollectionKeys.length > 0) {
            const cartProductGids = (items || []).map(item => {
              const rawId = item.shopifyId || item.productId || item.id;
              return (rawId && rawId.toString().includes("gid://")) ? rawId : `gid://shopify/Product/${rawId}`;
            }).filter(Boolean);

            // Own membership fetch rather than reusing the block above — that
            // one only runs for a scoped code, and this path has to cover the
            // all-items case as well.
            //
            // Admin API, not Storefront: the Storefront API only reports the
            // collections PUBLISHED to its sales channel, and the carve-out
            // collections staff pick here ("Plain Gold Coins", "10 Gram Gold
            // Coins…") are merchandising groups that mostly are not — the 1gm
            // gold coin comes back with 42 collections over Storefront and 56
            // over Admin, missing exactly the excluded one. That made every
            // exclusion a silent no-op and handed the coin the discount anyway.
            // lib/cartPricing.js reads the same membership over Admin for the
            // same reason, which is why that file's excludedFromRuleIds tag was
            // right while this carve-out was not.
            let membership = [];
            if (cartProductGids.length > 0) {
              try {
                const membershipData = await shopifyAdminFetch(`
                  query getCartProductCollections($ids: [ID!]!) {
                    nodes(ids: $ids) {
                      ... on Product { id collections(first: 250) { nodes { id } } }
                    }
                  }
                `, { ids: cartProductGids });
                membership = membershipData?.nodes?.filter(Boolean) || [];
              } catch (membershipErr) {
                console.error("ERROR fetching collections for coupon exclusions:", membershipErr);
              }
            }

            const excludedProductKeys = membership
              .filter((p) => (p.collections?.nodes || []).some((c) => excludedCollectionKeys.includes(idKey(c.id))))
              .map((p) => idKey(p.id));

            if (excludedProductKeys.length > 0) {
              // A scoped code already has its list; an all-items code starts
              // from the whole cart.
              const startingIds = typeof applicableItemIds !== 'undefined' ? applicableItemIds : cartProductGids;
              applicableItemIds = startingIds.filter((id) => !excludedProductKeys.includes(idKey(id)));

              console.log(`DEBUG: Exclusions for ${wanted} removed ${startingIds.length - applicableItemIds.length} item(s)`);

              if (applicableItemIds.length === 0) {
                return reply.code(400).send({
                  error: "This coupon is not applicable to the items in your cart."
                });
              }
            }
          }
        } catch (exclusionErr) {
          // A failed exclusion lookup must not block a legitimate coupon —
          // log and fall through to the un-carved result.
          console.error("COUPON EXCLUSION CHECK FAILED:", exclusionErr);
        }

      } else if (discountType === "DiscountCodeFreeShipping") {
        // Free shipping coupon — value is 0 but mark shipping as free
        value = 0;
        valueType = "FREE_SHIPPING";

        const minRequirement = discountInfo.minimumRequirement;
        if (minRequirement?.greaterThanOrEqualToSubtotal) {
          const minAmount = Number(minRequirement.greaterThanOrEqualToSubtotal.amount);
          const cartSubtotal = (items || []).reduce((sum, item) => sum + (Number(item.price || 0) * Number(item.quantity || 1)), 0);
          if (cartSubtotal < minAmount) {
            return reply.code(400).send({
              error: `Minimum purchase of ₹${minAmount.toLocaleString('en-IN')} required for free shipping. Your cart total is ₹${cartSubtotal.toLocaleString('en-IN')}.`
            });
          }
        }

      } else if (discountType === "DiscountCodeBxgy") {
        // Buy X Get Y coupon — applied automatically at Shopify checkout
        // We accept it here but note it applies at checkout, not in our cart UI
        value = 0;
        valueType = "BXGY";
        summary = discountInfo.summary || "Buy X Get Y offer — discount will apply at checkout";
      }

      return {
        success: true,
        code: couponCode.trim().toUpperCase(),
        summary,
        value,
        valueType,
        applicableItemIds: typeof applicableItemIds !== 'undefined' ? applicableItemIds : [],
        // Stated rather than left for the storefront to infer from the list
        // being non-empty (src/lib/coupons.js has that fallback for entries
        // persisted before this field existed). A list means the coupon is
        // scoped and/or carved by exclusions, and prices only those lines;
        // no list means it applies to the whole cart.
        restricted: typeof applicableItemIds !== 'undefined' && applicableItemIds.length > 0
      };
    } catch (error) {
      console.error("COUPON VALIDATION ERROR:", error);
      return reply.code(500).send({ error: "Failed to validate coupon", message: error.message });
    }
  });
}

module.exports = routes;

