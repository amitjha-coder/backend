/**
 * Schemes Payment Routes (Fastify)
 * Handles Razorpay subscription payments for Vault of Dreams scheme
 * Uses fetch + Basic Auth (same pattern as checkout.js)
 */

const crypto = require('crypto');
const { ornaverseFetch } = require('../lib/ornaverse');
const { requireCustomer } = require('../lib/customerAuth');
const { createSchemeInstallments, createRazorpayClient, SchemePayError, COLLECTION } = require('../lib/schemeInstallments');

function toSubunits(amount) {
  const numericAmount = Number(amount || 0);
  return Math.round(numericAmount * 100);
}

function buildFormBody(fields) {
  const params = new URLSearchParams();

  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === "") continue;
    params.append(key, String(value));
  }

  return params;
}

async function parseRazorpayResponse(response) {
  const raw = await response.text();

  if (!raw) {
    return { raw: "", data: {} };
  }

  try {
    return { raw, data: JSON.parse(raw) };
  } catch (error) {
    return { raw, data: { raw } };
  }
}

function cleanPhone(raw) {
  if (!raw) return "";
  const digits = String(raw).replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) return digits.slice(1);
  if (digits.length === 10) return digits;
  if (digits.length > 10) return digits.slice(-10);
  return digits;
}

module.exports = async function (fastify) {
  // Keep raw JSON string so Razorpay webhook HMAC is verified against exact bytes.
  fastify.addContentTypeParser('application/json', { parseAs: 'string' }, function (req, body, done) {
    try {
      req.rawBody = body;
      done(null, body ? JSON.parse(body) : {});
    } catch (err) {
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  /**
   * PAY ONE INSTALLMENT (My Account → Schemes). Signed-in owner only.
   * GET  /api/schemes/installment/status?enrollment_id=
   * POST /api/schemes/installment/create-order  { enrollment_id, turn_off_autopay }
   * POST /api/schemes/installment/verify        { razorpay_order_id, razorpay_payment_id, razorpay_signature }
   */
  const razorpayKeys = {
    keyId: process.env.RAZORPAY_KEY_ID || '',
    keySecret: process.env.RAZORPAY_KEY_SECRET || '',
  };
  const razorpay = createRazorpayClient(razorpayKeys);
  const installments = createSchemeInstallments({
    ...razorpayKeys,
    getCollection: () => fastify.mongo.db.collection(COLLECTION),
    ornaverse: ornaverseFetch,
    razorpay,
    findMobileBySubscription: async (subscriptionId) => {
      const db = fastify.mongo.db;
      const rec = await db.collection('scheme_payment_records').findOne({ subscription_id: subscriptionId });
      if (rec?.mobile || rec?.customer?.mobile) return rec.mobile || rec.customer.mobile;
      const enr = await db.collection('scheme_enrollments').findOne({ 'payment.razorpay_subscription_id': subscriptionId });
      return enr?.mobile || '';
    },
    log: fastify.log,
  });
  const installmentRoute = (run) => async (request, reply) => {
    try {
      return await run(request);
    } catch (error) {
      if (error instanceof SchemePayError) {
        if (error.cause) request.log.error({ err: error.cause }, '[Schemes] installment request failed');
        return reply.code(error.status).send({ error: error.message, code: error.code });
      }
      request.log.error({ err: error }, '[Schemes] installment request failed');
      return reply.code(500).send({ error: 'Something went wrong. If money was deducted it is safe: please do not pay again and check back in a few minutes.' });
    }
  };
  fastify.get('/installment/status', { onRequest: requireCustomer },
    installmentRoute((request) => installments.status(request.customer, request.query?.enrollment_id)));
  fastify.post('/installment/create-order', { onRequest: requireCustomer },
    installmentRoute((request) => installments.createOrder(request.customer, request.body || {})));
  fastify.post('/installment/verify', { onRequest: requireCustomer },
    installmentRoute((request) => installments.verify(request.customer, request.body || {})));

  /**
   * ORNAVERSE ROUTES
   */

  // POST /api/schemes/customer/get
  fastify.post('/customer/get', async (request, reply) => {
    try {
      const { mobile } = request.body || {};
      if (!mobile) return reply.code(400).send({ error: "Mobile number is required" });

      const cleanMobile = cleanPhone(mobile);
      const data = await ornaverseFetch('/Services/POS/Customer/GetCustomer', 'POST', { mobile: cleanMobile });
      return data;
    } catch (error) {
      return reply.code(error.status || 500).send({ error: error.message, details: error.details });
    }
  });

  // POST /api/schemes/customer/update
  fastify.post('/customer/update', async (request, reply) => {
    try {
      const payload = request.body || {};
      const mobile = cleanPhone(payload.phone || payload.mobile);

      // Fetch existing customer to preserve fields not sent from frontend
      let existing = {};
      if (mobile) {
        const getResponse = await ornaverseFetch('/Services/POS/Customer/GetCustomer', 'POST', { mobile }).catch(() => ({}));
        existing = getResponse.Entity || (getResponse.Entities && getResponse.Entities[0]) || getResponse || {};
      }

      const partyId = parseInt(payload.party_id || payload.id || existing.party_id || existing.Id || 0, 10);

      // If customer does not exist in Ornaverse yet, create them via Create endpoint
      if (!partyId) {
        const partyName = `${payload.first_name || ''} ${payload.last_name || ''}`.trim() || payload.party_name || "Customer";
        const pinCode = payload.zip ? parseInt(payload.zip, 10) : (payload.pin_code ? parseInt(payload.pin_code, 10) : 400095);
        const newEntity = {
          party_name: partyName,
          party_type: 9,
          party_sub_type: 6,
          phone: mobile,
          mobile: mobile,
          country_id: 101,
          currency_id: 103,
          email: payload.email || `${mobile}@lucira.internal`,
          address: payload.address || "",
          pin_code: pinCode,
          company_id: 1,
          tax_reg_type: 4,
          is_disabled: false,
        };
        const created = await ornaverseFetch('/Services/POS/Customer/Create', 'POST', { Entity: newEntity });
        const createdPartyId = created?.EntityId;
        return {
          ...created,
          party_id: createdPartyId,
          EntityId: createdPartyId,
        };
      }

      const partyName = `${payload.first_name || ''} ${payload.last_name || ''}`.trim() || existing.party_name || existing.PartyName || "Customer";

      const entity = {
        party_name: partyName,
        phone_code: existing.phone_code || "91",
        mobile: mobile || cleanPhone(existing.mobile || existing.Mobile) || "",
        phone: mobile || cleanPhone(existing.phone || existing.Phone) || "",
        prefix: existing.prefix || "",
        email: payload.email || existing.email || existing.Email || "",
        address: payload.address || existing.address || existing.Address || "",
        address_1: payload.address1 || existing.address_1 || existing.Address1 || "",
        state_id: existing.state_id,
        city_id: existing.city_id,
        pin_code: payload.zip ? parseInt(payload.zip, 10) : (parseInt(existing.pin_code || existing.PinCode, 10) || 400095),
        gender: existing.gender || "",
        marital_status: existing.marital_status || "",
        birth_date: existing.birth_date || null,
        anniversary: existing.anniversary || null,
        religion_id: existing.religion_id || "",
        nationality_id: existing.nationality_id || "",
        passport_number: existing.passport_number || "",
        aadhaar_number: existing.aadhaar_number || "",
        dl_number: existing.dl_number || "",
        pan_no: existing.pan_no || "",
        tax_no: existing.tax_no || "",
        image: existing.image || null,
        pan_document: existing.pan_document || null,
        other_document: existing.other_document || null,
        is_disabled: existing.is_disabled || false,
        allow_credit: existing.allow_credit || false,
        credit_limit: existing.credit_limit || null,
        business_associate_id: existing.business_associate_id || "",
        coef: existing.coef || 0,
        party_contacts: existing.party_contacts || [],
        price_list_id: existing.price_list_id || "",
        stone_markup: existing.stone_markup || 0,
        labour_markup: existing.labour_markup || 0,
        external_customer_id: String(partyId),
        party_id: partyId,
      };

      const requestBody = {
        Entity: entity,
        EntityId: partyId,
      };

      fastify.log.info({ requestBody }, "Sending to POS /Customer/Update");

      const data = await ornaverseFetch('/Services/POS/Customer/Update', 'POST', requestBody);
      return {
        ...data,
        party_id: partyId,
        EntityId: partyId,
      };
    } catch (error) {
      return reply.code(error.status || 500).send({ error: error.message, details: error.details });
    }
  });

  // POST /api/schemes/customer/create
  fastify.post('/customer/create', async (request, reply) => {
    try {
      const payload = request.body || {};
      const rawMobile = payload.phone || payload.mobile;
      if (!rawMobile) return reply.code(400).send({ error: "Mobile number is required" });
      const mobile = cleanPhone(rawMobile);

      // First check if customer already exists in Ornaverse
      const getResponse = await ornaverseFetch('/Services/POS/Customer/GetCustomer', 'POST', { mobile }).catch(() => ({}));
      const existing = getResponse?.Entity || (getResponse?.Entities && getResponse.Entities[0]);

      if (existing && (existing.party_id || existing.Id)) {
        const existingPartyId = existing.party_id || existing.Id;
        return {
          EntityId: existingPartyId,
          party_id: existingPartyId,
          ...existing,
        };
      }

      const partyName = `${payload.first_name || ''} ${payload.last_name || ''}`.trim() || payload.party_name || "Customer";
      const pinCode = payload.zip ? parseInt(payload.zip, 10) : (payload.pin_code ? parseInt(payload.pin_code, 10) : 400095);

      const entity = {
        party_name: partyName,
        party_type: 9,
        party_sub_type: 6,
        phone: mobile,
        mobile: mobile,
        country_id: 101,
        currency_id: 103,
        email: payload.email || `${mobile}@lucira.internal`,
        address: payload.address || "",
        pin_code: pinCode,
        company_id: 1,
        tax_reg_type: 4,
        is_disabled: false,
      };

      const data = await ornaverseFetch('/Services/POS/Customer/Create', 'POST', { Entity: entity });
      const partyId = data?.EntityId;

      return {
        ...data,
        party_id: partyId,
        EntityId: partyId,
      };
    } catch (error) {
      return reply.code(error.status || 500).send({ error: error.message, details: error.details });
    }
  });

  // POST /api/schemes/enrollments/create
  fastify.post('/enrollments/create', async (request, reply) => {
    try {
      const body = request.body || {};
      const entity = body.Entity ? { ...body.Entity } : { ...body };
      if (entity.mobile) entity.mobile = cleanPhone(entity.mobile);
      if (entity.phone) entity.phone = cleanPhone(entity.phone);
      const data = await ornaverseFetch('/Services/POS/SchemeEnrollment/Create', 'POST', { Entity: entity });
      return data;
    } catch (error) {
      return reply.code(error.status || 500).send({ error: error.message, details: error.details });
    }
  });

  // GET /api/schemes/enrollments
  fastify.get('/enrollments', async (request, reply) => {
    try {
      const { party_id } = request.query;
      if (!party_id) return reply.code(400).send({ error: "party_id is required" });

      const data = await ornaverseFetch('/Services/POS/SchemeEnrollment/List', 'POST', {
        Take: 0,
        party_id: Number(party_id)
      });
      return data;
    } catch (error) {
      return reply.code(error.status || 500).send({ error: error.message, details: error.details });
    }
  });

  // POST /api/schemes/receipt/create
  fastify.post('/receipt/create', async (request, reply) => {
    try {
      const body = request.body || {};
      const payload = { ...body };
      if (payload.Entity) {
        payload.Entity = { ...payload.Entity };
        if (payload.Entity.mobile) payload.Entity.mobile = cleanPhone(payload.Entity.mobile);
        if (payload.Entity.phone) payload.Entity.phone = cleanPhone(payload.Entity.phone);
      } else {
        if (payload.mobile) payload.mobile = cleanPhone(payload.mobile);
        if (payload.phone) payload.phone = cleanPhone(payload.phone);
      }
      const data = await ornaverseFetch('/Services/POS/SchemeReceipt/Create', 'POST', payload);
      return data;
    } catch (error) {
      return reply.code(error.status || 500).send({ error: error.message, details: error.details });
    }
  });

  // POST /api/schemes/receipt/retrieve
  fastify.post('/receipt/retrieve', async (request, reply) => {
    try {
      const body = request.body || {};
      const data = await ornaverseFetch('/Services/POS/SchemeReceipt/Retrieve', 'POST', body);
      return data;
    } catch (error) {
      return reply.code(error.status || 500).send({ error: error.message, details: error.details });
    }
  });

  // POST /api/schemes/razorpay/plan
  fastify.post('/razorpay/plan', async (request, reply) => {
    try {
      const { amount, tenure } = request.body || {};

      // SECURITY: Validate the amount sent from frontend.
      // Must be between Rs 2,000 and Rs 19,000.
      const requestedAmount = Number(amount || 0);
      const validatedAmount = Math.max(2000, Math.min(19000, requestedAmount));

      const keyId = process.env.RAZORPAY_KEY_ID || '';
      const keySecret = process.env.RAZORPAY_KEY_SECRET || '';

      const amountInSubunits = toSubunits(validatedAmount);

      const planResponse = await fetch('https://api.razorpay.com/v1/plans', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: buildFormBody({
          period: 'monthly',
          interval: 1,
          'item[name]': `SECURED Vault Of Dreams ₹${validatedAmount}`,
          'item[amount]': amountInSubunits,
          'item[currency]': 'INR',
          'notes[tenure]': tenure,
        }),
      });

      const { data: planData } = await parseRazorpayResponse(planResponse);

      if (!planResponse.ok) {
        return reply.code(planResponse.status).send({ error: "Failed to create plan", details: planData });
      }

      return planData;
    } catch (error) {
      return reply.code(500).send({ error: error.message });
    }
  });

  /**
   * POST /api/schemes/payment-records
   * Save/Update detailed payment records in MongoDB
   */
  fastify.post('/payment-records', async (request, reply) => {
    try {
      const body = request.body || {};
      const db = fastify.mongo.db;
      const collection = db.collection('scheme_payment_records');

      const filter = {};
      if (body.receipt_entity_id) filter.receipt_entity_id = String(body.receipt_entity_id);
      else if (body.razorpay_payment?.razorpay_payment_id) filter.razorpay_payment_id = String(body.razorpay_payment.razorpay_payment_id);
      else if (body.subscription?.id) filter.subscription_id = String(body.subscription.id);
      else if (body.enrollment_result?.EntityId) filter.enrollment_entity_id = String(body.enrollment_result.EntityId);
      else if (body.customer?.mobile) filter.mobile = String(body.customer.mobile);
      else return reply.code(400).send({ error: "Unable to identify payment record" });

      const update = {
        $set: {
          mobile: body.customer?.mobile ? String(body.customer.mobile) : null,
          party_id: body.customer?.party_id ? String(body.customer.party_id) : null,
          subscription_id: body.subscription?.id ? String(body.subscription.id) : null,
          razorpay_payment_id: body.razorpay_payment?.razorpay_payment_id ? String(body.razorpay_payment.razorpay_payment_id) : null,
          enrollment_entity_id: body.enrollment_result?.EntityId ? String(body.enrollment_result.EntityId) : null,
          receipt_entity_id: body.receipt_entity_id || body.receipt_create_result?.EntityId || null,
          customer: body.customer || null,
          enrollment_draft: body.enrollment_draft || null,
          payment_context: body.payment_context || null,
          payment_status: body.payment_status || "initiated",
          payment_verified: Boolean(body.payment_verified),
          payment_failure_reason: body.payment_failure_reason || null,
          subscription: body.subscription || null,
          razorpay_payment: body.razorpay_payment || null,
          razorpay_failure: body.razorpay_failure || null,
          enrollment_payload: body.enrollment_payload || null,
          enrollment_result: body.enrollment_result || null,
          enrolled_scheme: body.enrolled_scheme || null,
          receipt_create_payload: body.receipt_create_payload || null,
          receipt_create_result: body.receipt_create_result || null,
          receipt_create_error: body.receipt_create_error || null,
          updated_at: new Date(),
        },
        $setOnInsert: {
          created_at: new Date(),
        },
      };

      const result = await collection.findOneAndUpdate(filter, update, {
        upsert: true,
        returnDocument: 'after',
      });

      return { success: true, record: result };
    } catch (error) {
      console.error('Payment record save error:', error);
      return reply.code(500).send({ error: 'Failed to save payment record', message: error.message });
    }
  });

  /**
   * RAZORPAY & MONGODB ROUTES
   */

  /**
   * POST /api/schemes/enrollment
   * Save customer enrollment details to MongoDB
   */
  fastify.post('/enrollment', async (request, reply) => {
    try {
      const body = request.body || {};
      const {
        customer_id,
        mobile,
        amount,
        nominee_name,
        nominee_age,
        nominee_relation,
        address,
        pincode,
        city,
        state,
        razorpay_subscription_id,
        razorpay_payment_id,
      } = body;

      // Validate required fields
      if (!mobile || !amount) {
        console.error('Enrollment validation failed. Missing fields:', { mobile, amount });
        return reply.code(400).send({
          error: "Missing required fields",
          details: {
            mobile: !mobile,
            amount: !amount,
          }
        });
      }

      const db = fastify.mongo.db;
      const enrollmentsCollection = db.collection('scheme_enrollments');

      // Create enrollment record
      const enrollment = {
        customer_id: customer_id || null,
        mobile: String(mobile),
        scheme_type: 'vault_of_dreams',
        amount: Number(amount),
        status: 'active',
        enrollment_date: new Date(),
        nominee: {
          name: nominee_name,
          age: Number(nominee_age),
          relation: nominee_relation || 'N/A',
        },
        address: {
          full: address || 'N/A',
          pincode: pincode || 'N/A',
          city: city || 'N/A',
          state: state || 'N/A',
        },
        payment: {
          razorpay_subscription_id: razorpay_subscription_id || null,
          razorpay_order_id: body.razorpay_order_id || null,
          razorpay_payment_id: razorpay_payment_id,
          monthly_amount: Number(amount),
          tenure_months: 9,
          total_installments: 9,
        },
        installments_paid: 1, // First payment done
        next_payment_date: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // 30 days from now
      };

      const result = await enrollmentsCollection.insertOne(enrollment);

      return reply.code(201).send({
        success: true,
        enrollment_id: result.insertedId,
        message: 'Enrollment saved successfully',
      });
    } catch (error) {
      console.error('Enrollment save error:', error);
      return reply.code(500).send({
        error: 'Failed to save enrollment',
        message: error.message,
      });
    }
  });

  /**
   * GET /api/schemes/enrollment/:mobile
   * Fetch enrollments by mobile number
   */
  fastify.get('/enrollment/:mobile', async (request, reply) => {
    try {
      const { mobile } = request.params;

      if (!mobile) {
        return reply.code(400).send({ error: 'Mobile number is required' });
      }

      const db = fastify.mongo.db;
      const enrollmentsCollection = db.collection('scheme_enrollments');

      const enrollments = await enrollmentsCollection
        .find({ mobile: String(mobile) })
        .sort({ enrollment_date: -1 })
        .toArray();

      return reply.send({
        success: true,
        count: enrollments.length,
        enrollments,
      });
    } catch (error) {
      console.error('Enrollment fetch error:', error);
      return reply.code(500).send({
        error: 'Failed to fetch enrollments',
        message: error.message,
      });
    }
  });

  /**
   * POST /api/schemes/razorpay/enrollment-order
   * First installment of a new scheme as a one-time payment (website). No autopay: the customer
   * pays each later month from My Account → Schemes.
   */
  fastify.post('/razorpay/enrollment-order', async (request, reply) => {
    try {
      const body = request.body || {};
      const amount = Number(body.amount);
      const mobile = cleanPhone(body.customer_mobile);
      if (!Number.isInteger(amount) || amount < 2000 || amount > 19000) {
        return reply.code(400).send({ error: 'Monthly amount must be between ₹2,000 and ₹19,000' });
      }
      if (mobile.length !== 10) return reply.code(400).send({ error: 'Customer mobile is required' });

      const res = await razorpay('POST', '/orders', {
        amount: toSubunits(amount),
        currency: 'INR',
        receipt: `vod_new_${mobile.slice(-4)}_${Date.now().toString(36)}`,
        notes: { type: 'scheme_enrollment', scheme_type: 'vault_of_dreams', customer_mobile: mobile },
      });
      if (!res.ok || !res.data.id) {
        request.log.error({ razorpayError: res.data }, '[Schemes] enrollment order failed');
        return reply.code(502).send({ error: res.data?.error?.description || 'Failed to create payment order' });
      }

      await fastify.mongo.db.collection('scheme_payment_records').insertOne({
        order_id: res.data.id,
        mobile,
        customer_name: body.customer_name || '',
        expected_amount: amount,
        tenure: 9,
        status: 'initiated',
        created_at: new Date(),
        updated_at: new Date(),
      });
      return { success: true, key_id: razorpayKeys.keyId, order_id: res.data.id, amount: toSubunits(amount), currency: 'INR' };
    } catch (error) {
      request.log.error({ err: error.cause || error }, '[Schemes] enrollment order failed');
      const known = error instanceof SchemePayError;
      return reply.code(known ? error.status : 500).send({ error: known ? error.message : 'Could not start the payment. Please try again.' });
    }
  });

  /**
   * POST /api/schemes/razorpay/subscription
   * (autopay; still used by the mobile app)
   * Create a Razorpay subscription for the scheme
   * Uses fetch + Basic Auth (same pattern as checkout.js)
   */
  fastify.post('/razorpay/subscription', async (request, reply) => {
    try {
      const body = request.body || {};
      const customer = body.customer || {};
      const tenure = Number(body.tenure || 9);
      const amount = body.amount;

      // SECURITY: Validate the amount sent from frontend.
      // Must be between Rs 2,000 and Rs 19,000.
      const requestedAmount = Number(amount || 0);
      const validatedAmount = Math.max(2000, Math.min(19000, requestedAmount));

      const customer_mobile = body.customer_mobile || customer.mobile || customer.phone || "";
      const customer_name = body.customer_name || customer.name || "";
      const customer_email = body.customer_email || customer.email || body.email || "";

      if (!customer_mobile) {
        return reply.code(400).send({
          error: 'Customer mobile is required',
        });
      }

      const keyId = process.env.RAZORPAY_KEY_ID || '';
      const keySecret = process.env.RAZORPAY_KEY_SECRET || '';

      if (!keyId || !keySecret) {
        return reply.code(500).send({
          error: 'Razorpay credentials not configured',
        });
      }

      const amountInSubunits = toSubunits(validatedAmount);

      // STEP 1: Create a subscription plan
      const planResponse = await fetch('https://api.razorpay.com/v1/plans', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: buildFormBody({
          period: 'monthly',
          interval: 1,
          'item[name]': `SECURED Vault of Dreams Scheme - ${customer_name || 'Customer'} (${tenure} months)`,
          'item[amount]': amountInSubunits,
          'item[currency]': 'INR',
          'item[description]': `SECURED Vault of Dreams Scheme - ${customer_name || 'Customer'} (${tenure} months)`,
          'notes[tenure]': tenure,
        }),
      });

      const { data: planData } = await parseRazorpayResponse(planResponse);

      if (!planResponse.ok || !planData.id) {
        return reply.code(500).send({ error: 'Failed to create payment plan', details: planData });
      }

      // STEP 2: Create a subscription
      const subscriptionResponse = await fetch('https://api.razorpay.com/v1/subscriptions', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: buildFormBody({
          plan_id: planData.id,
          customer_notify: 1,
          total_count: tenure,
          customer_email,
          customer_contact: customer_mobile,
          'notes[customer_mobile]': customer_mobile,
          'notes[customer_name]': customer_name || 'N/A',
          'notes[scheme_type]': 'vault_of_dreams',
        }),
      });

      const { data: subscriptionData } = await parseRazorpayResponse(subscriptionResponse);

      if (!subscriptionResponse.ok || !subscriptionData.id) {
        return reply.code(500).send({ error: 'Failed to create subscription', details: subscriptionData });
      }

      // STEP 3: Log the intent in MongoDB
      const db = fastify.mongo.db;
      await db.collection('scheme_payment_records').insertOne({
        subscription_id: subscriptionData.id,
        mobile: customer_mobile,
        customer_name,
        expected_amount: validatedAmount,
        tenure: tenure,
        status: 'initiated',
        created_at: new Date(),
        updated_at: new Date()
      });

      return reply.send({
        success: true,
        subscription_id: subscriptionData.id,
        plan_id: planData.id,
        short_url: subscriptionData.short_url,
        amount: validatedAmount,
        tenure: tenure,
        key_id: keyId,
      });
    } catch (error) {
      console.error('Subscription creation error:', error);
      return reply.code(500).send({ error: 'Failed to initiate subscription', message: error.message });
    }
  });

  /**
   * POST /api/schemes/razorpay/verify
   * Verify Razorpay payment signature AND Double-Check amount before enrolling
   */
  fastify.post('/razorpay/verify', async (request, reply) => {
    try {
      const body = request.body || {};
      const {
        razorpay_payment_id,
        razorpay_subscription_id,
        razorpay_order_id, // one-time first installment (website)
        razorpay_signature,
        enrollment_payload // Payload for Ornaverse
      } = body;

      if (!razorpay_payment_id || !razorpay_signature) {
        return reply.code(400).send({ error: 'Payment details are incomplete' });
      }

      const keyId = process.env.RAZORPAY_KEY_ID || '';
      const secret = process.env.RAZORPAY_KEY_SECRET || '';

      // 1. Verify Cryptographic Signature
      const body_str = razorpay_order_id
        ? `${razorpay_order_id}|${razorpay_payment_id}`
        : razorpay_subscription_id
          ? `${razorpay_payment_id}|${razorpay_subscription_id}`
          : razorpay_payment_id;

      const expectedSignature = crypto.createHmac('sha256', secret).update(body_str).digest('hex');

      if (expectedSignature !== razorpay_signature) {
        return reply.code(400).send({ error: 'Invalid payment signature' });
      }

      // 2. DOUBLE-CHECK: Fetch payment details from Razorpay to verify amount
      const paymentResponse = await fetch(`https://api.razorpay.com/v1/payments/${razorpay_payment_id}`, {
        headers: { Authorization: `Basic ${Buffer.from(`${keyId}:${secret}`).toString('base64')}` }
      });
      let { data: paymentData } = await parseRazorpayResponse(paymentResponse);

      // An order payment the bank only authorised is refunded unless it is captured.
      if (razorpay_order_id && paymentResponse.ok && paymentData.status === 'authorized') {
        const captured = await razorpay('POST', `/payments/${encodeURIComponent(razorpay_payment_id)}/capture`, { amount: paymentData.amount, currency: 'INR' });
        const latest = captured.ok ? captured : await razorpay('GET', `/payments/${encodeURIComponent(razorpay_payment_id)}`);
        if (latest.data?.status !== 'captured') {
          return reply.code(409).send({ error: 'Your payment is still being confirmed. Please do not pay again and contact us.' });
        }
        paymentData = latest.data;
      }

      if (!paymentResponse.ok || !['captured', 'authorized'].includes(paymentData.status)) {
        return reply.code(400).send({ error: 'Payment not captured on Razorpay', status: paymentData.status });
      }

      // 3. Validate Amount (Paid vs Expected)
      const db = fastify.mongo.db;
      const recordFilter = razorpay_order_id ? { order_id: String(razorpay_order_id) } : { subscription_id: razorpay_subscription_id };
      const record = await db.collection('scheme_payment_records').findOne(recordFilter);

      const paidAmount = paymentData.amount / 100; // Subunits to Rupees

      if (!record || paidAmount < record.expected_amount) {
        console.error('SECURITY ALERT: Price mismatch!', { paid: paidAmount, expected: record?.expected_amount });
        return reply.code(400).send({ error: 'Payment verification failed: Amount mismatch' });
      }

      // 4. CALL ORNAVERSE API (The Gatekeeper)
      let enrollmentResult = null;
      if (enrollment_payload) {
        try {
          // SECURITY FIX: Overwrite the amount in the payload with the ACTUAL amount paid.
          // This prevents a hacker from paying 2000 but enrolling for 19000.
          const securedPayload = {
            ...enrollment_payload,
            Amount: paidAmount // Force Ornaverse to use the verified amount
          };
          if (securedPayload.mobile) {
            securedPayload.mobile = cleanPhone(securedPayload.mobile);
          }
          if (securedPayload.phone) {
            securedPayload.phone = cleanPhone(securedPayload.phone);
          }

          enrollmentResult = await ornaverseFetch('/Services/POS/SchemeEnrollment/Create', 'POST', { Entity: securedPayload });
        } catch (err) {
          console.error('Ornaverse Enrollment Error:', err);
        }
      }

      // 5. Update MongoDB Record
      await db.collection('scheme_payment_records').updateOne(
        recordFilter,
        {
          $set: {
            status: 'verified',
            razorpay_payment_id,
            actual_paid: paidAmount,
            enrollment_result: enrollmentResult,
            updated_at: new Date()
          }
        }
      );

      return reply.send({
        success: true,
        message: 'Payment verified and enrollment processed',
        enrollment: enrollmentResult
      });

    } catch (error) {
      console.error('Signature verification error:', error);
      return reply.code(500).send({ error: 'Verification failed', message: error.message });
    }
  });

  /**
   * POST /api/schemes/razorpay/webhook
   * Handle Razorpay webhook events (automatically creates OrnaVerse receipts on subscription.charged)
   */
  fastify.post('/razorpay/webhook', async (request, reply) => {
    try {
      const signature = request.headers['x-razorpay-signature'];
      const rawBody = typeof request.rawBody === 'string' ? request.rawBody : JSON.stringify(request.body || {});
      const secret = process.env.RAZORPAY_WEBHOOK_SECRET || '';

      if (!secret) {
        request.log.warn('[Schemes] RAZORPAY_WEBHOOK_SECRET is not configured; refusing webhook');
        return reply.code(503).send({ error: 'Webhook secret not configured' });
      }

      const expected = Buffer.from(
        crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')
      );
      const given = Buffer.from(String(signature || ''));
      if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
        request.log.warn('[Schemes] Webhook signature verification failed');
        return reply.code(400).send({ error: 'Invalid webhook signature' });
      }

      const event = request.body || {};
      const subEntity = event.payload?.subscription?.entity || event.payload?.subscription || null;
      const payEntity = event.payload?.payment?.entity || event.payload?.payment || null;
      const subId = subEntity?.id || null;
      const enrollmentsCol = fastify.mongo?.db?.collection?.('scheme_enrollments');

      switch (event.event) {
        case 'subscription.activated':
          request.log.info({ subscription_id: subId }, '[Schemes] Subscription activated');
          if (subId && enrollmentsCol) {
            await enrollmentsCol.updateOne(
              { 'payment.razorpay_subscription_id': subId },
              { $set: { status: 'active', updated_at: new Date() } }
            ).catch(() => {});
          }
          break;

        case 'subscription.charged': {
          const result = await installments.handleSubscriptionCharged({
            subscription: subEntity,
            payment: payEntity,
          });
          if (subId && enrollmentsCol && Number(subEntity?.paid_count) > 0) {
            await enrollmentsCol.updateOne(
              { 'payment.razorpay_subscription_id': subId },
              { $set: { installments_paid: Number(subEntity.paid_count), updated_at: new Date() } }
            ).catch(() => {});
          }
          if (result.status === 'processing') {
            return reply.code(503).send({ success: false, ...result });
          }
          return reply.send({ success: true, ...result });
        }

        case 'subscription.failed':
        case 'subscription.halted':
          request.log.warn({ event: event.event, subscription_id: subId }, '[Schemes] Subscription payment failed/halted');
          if (subId && enrollmentsCol) {
            await enrollmentsCol.updateOne(
              { 'payment.razorpay_subscription_id': subId },
              { $set: { status: 'payment_failed', updated_at: new Date() } }
            ).catch(() => {});
          }
          break;

        case 'subscription.completed':
          request.log.info({ subscription_id: subId }, '[Schemes] Subscription completed');
          if (subId && enrollmentsCol) {
            await enrollmentsCol.updateOne(
              { 'payment.razorpay_subscription_id': subId },
              { $set: { status: 'completed', updated_at: new Date() } }
            ).catch(() => {});
          }
          break;

        case 'subscription.cancelled':
          request.log.info({ subscription_id: subId }, '[Schemes] Subscription cancelled');
          if (subId && enrollmentsCol) {
            await enrollmentsCol.updateOne(
              { 'payment.razorpay_subscription_id': subId },
              { $set: { status: 'autopay_cancelled', updated_at: new Date() } }
            ).catch(() => {});
          }
          break;

        default:
          request.log.info({ event: event.event }, '[Schemes] Ignored Razorpay webhook event');
      }

      return reply.send({ success: true });
    } catch (error) {
      request.log.error({ err: error }, '[Schemes] Webhook processing error');
      const status = error instanceof SchemePayError ? error.status : 500;
      return reply.code(status).send({
        error: 'Webhook processing failed',
        message: error.message,
      });
    }
  });
};
