#!/usr/bin/env node
/**
 * EcoTrash end-to-end demo seed (development only).
 *
 * WHAT IT DOES
 * ------------
 * Populates a local EcoTrash environment with a realistic, demo-ready data set
 * for a professor/reviewer walkthrough:
 *   - 6 waste categories (5 active, "Organic Waste" inactive);
 *   - 1 ADMIN, 3 OPERATORS (Downtown / North / South Dhaka) and 6 CUSTOMERS;
 *   - one pickup request per customer covering every request stage up to
 *     AWAITING_PAYMENT: REQUESTED, APPROVED, SCHEDULED, COLLECTED,
 *     AWAITING_PAYMENT (x2, in two different service areas);
 *   - one REJECTED and one CANCELLED request so every badge, filter tab,
 *     notification and history table has content.
 *
 * It NEVER finalizes a request as PAID or COMPLETED. The two payable requests
 * are left ready for the user to complete the SSLCommerz sandbox checkout by
 * hand in the UI.
 *
 * SAFETY
 * ------
 * - Runs strictly against the LOCAL API (http://localhost:5000) and the local
 *   Next.js client (http://localhost:3000). It never deploys anything and never
 *   touches Vercel settings, CORS, auth or security configuration.
 * - Every record it creates is identifiable: test accounts use
 *   `@ecotrash.local` emails and every request carries an `[E2E v1]` marker in
 *   `instructions`.
 * - Re-runs clean up only their own previous E2E records first, so the script
 *   is idempotent and never deletes real data.
 * - Two steps cannot be done through the public API and are written directly to
 *   MongoDB, exactly like `bootstrap:admin` does:
 *     1. promoting `test.admin@ecotrash.local` to the ADMIN role (Better Auth
 *        owns identities, the profile owns the role);
 *     2. parking one demo request at the COLLECTED stage. The operator capture
 *        endpoint intentionally jumps from APPROVED/SCHEDULED straight to
 *        AWAITING_PAYMENT, so the intermediate COLLECTED state is written
 *        directly for badge/filter coverage. Its weight and final fee still
 *        come from the real collection endpoint.
 *   Everything else goes through the real HTTP API.
 *
 * USAGE
 * -----
 *   node --env-file=.env dev/scripts/e2e-workflow-seed.mjs
 *   (or `npm run dev:e2e` from EcoTrash-Server)
 *
 * The script exits with code 1 when any assertion fails.
 */
import mongoose from 'mongoose';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const API_BASE = (process.env.E2E_API_URL ?? 'http://localhost:5000').replace(/\/+$/, '');
const CLIENT_URL = (process.env.E2E_CLIENT_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
const MONGODB_URI = process.env.MONGODB_URI;
const PASSWORD = process.env.E2E_PASSWORD ?? 'EcoTrash#2026';

const MARKER_PREFIX = '[E2E v1]';
const INACTIVE_CATEGORY = 'Organic Waste';
const SEED_CATEGORY_NAMES = [
  'Plastic',
  'Paper & Cardboard',
  'Glass',
  'Metal',
  'E-Waste',
  'Organic Waste',
];

// Canonical catalogue values (same as src/scripts/seed.ts) used only when a
// category is missing from the database.
const CATEGORY_DEFAULTS = {
  Plastic: { pricePerKg: 0.5, image: '/images/categories/plastic.png', description: 'Bottles, containers and plastic packaging' },
  'Paper & Cardboard': { pricePerKg: 0.2, image: '/images/categories/paper-cardboard.png', description: 'Newspapers, office paper and cardboard boxes' },
  Glass: { pricePerKg: 0.15, image: '/images/categories/glass.png', description: 'Glass bottles and jars' },
  Metal: { pricePerKg: 1.2, image: '/images/categories/metal.png', description: 'Aluminium cans, tins and scrap metal' },
  'E-Waste': { pricePerKg: 2.5, image: '/images/categories/e-waste.png', description: 'Small electronics and electronic components' },
  'Organic Waste': { pricePerKg: 0.05, image: '/images/categories/organic.png', description: 'Food scraps and compostable material' },
};

const ACCOUNTS = {
  admin: { email: 'test.admin@ecotrash.local', name: 'Ayesha Siddika', phone: '+8801733000001' },
  operator1: {
    email: 'test.operator1@ecotrash.local',
    name: 'Arif Hossain',
    phone: '+8801722000001',
    areaCode: 'DOWNTOWN',
  },
  operator2: {
    email: 'test.operator2@ecotrash.local',
    name: 'Mehedi Karim',
    phone: '+8801722000002',
    areaCode: 'NORTH',
  },
  operator3: {
    email: 'test.operator3@ecotrash.local',
    name: 'Shirin Sultana',
    phone: '+8801722000003',
    areaCode: 'SOUTH',
  },
  customer1: { email: 'test.customer1@ecotrash.local', name: 'Nusrat Jahan', phone: '+8801711000001' },
  customer2: { email: 'test.customer2@ecotrash.local', name: 'Tanvir Ahmed', phone: '+8801711000002' },
  customer3: { email: 'test.customer3@ecotrash.local', name: 'Sabrina Rahman', phone: '+8801711000003' },
  customer4: { email: 'test.customer4@ecotrash.local', name: 'Mahmud Hasan', phone: '+8801711000004' },
  customer5: { email: 'test.customer5@ecotrash.local', name: 'Farhana Akter', phone: '+8801711000005' },
  customer6: { email: 'test.customer6@ecotrash.local', name: 'Rafiq Chowdhury', phone: '+8801711000006' },
};
const CUSTOMER_KEYS = ['customer1', 'customer2', 'customer3', 'customer4', 'customer5', 'customer6'];
const OPERATOR_KEYS = ['operator1', 'operator2', 'operator3'];

// One primary request per customer, covering the whole pre-payment lifecycle.
const SCENARIOS = [
  {
    key: 'customer1',
    category: 'Plastic',
    areaCode: 'DOWNTOWN',
    estimatedWeightKg: 8,
    stage: 'REQUESTED',
  },
  {
    key: 'customer2',
    category: 'Paper & Cardboard',
    areaCode: 'DOWNTOWN',
    estimatedWeightKg: 12,
    stage: 'APPROVED',
    operatorKey: 'operator1',
  },
  {
    key: 'customer3',
    category: 'Glass',
    areaCode: 'NORTH',
    estimatedWeightKg: 9,
    stage: 'SCHEDULED',
    operatorKey: 'operator2',
  },
  {
    key: 'customer4',
    category: 'Metal',
    areaCode: 'SOUTH',
    estimatedWeightKg: 14,
    stage: 'COLLECTED',
    operatorKey: 'operator3',
    actualWeightKg: 15.5,
  },
  {
    key: 'customer5',
    category: 'E-Waste',
    areaCode: 'DOWNTOWN',
    estimatedWeightKg: 6,
    stage: 'AWAITING_PAYMENT',
    operatorKey: 'operator1',
    actualWeightKg: 5,
  },
  {
    key: 'customer6',
    category: 'Metal',
    areaCode: 'SOUTH',
    estimatedWeightKg: 20,
    stage: 'AWAITING_PAYMENT',
    operatorKey: 'operator3',
    actualWeightKg: 18,
  },
];

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const oid = (value) => new mongoose.Types.ObjectId(String(value));

function addDays(date, days) {
  return new Date(date.getTime() + days * 86_400_000);
}

function dhakaDateString(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Dhaka',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function readJwtExpiry(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

function errCode(response) {
  return response?.body?.error?.code ?? (typeof response?.body === 'object' ? '' : String(response?.body ?? ''));
}

function roundMoney(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

// ---------------------------------------------------------------------------
// Check framework
// ---------------------------------------------------------------------------
const checks = [];
let currentSection = '';

function section(title) {
  currentSection = title;
  console.log(`\n=== ${title} ===`);
}

function ok(name, detail = '') {
  checks.push({ status: 'PASS', section: currentSection, name, detail });
  console.log(`  PASS  ${name}${detail ? `  (${detail})` : ''}`);
}

function bad(name, detail = '') {
  checks.push({ status: 'FAIL', section: currentSection, name, detail });
  console.log(`  FAIL  ${name}${detail ? `  (${detail})` : ''}`);
}

function assert(name, condition, detail = '') {
  if (condition) ok(name, detail);
  else bad(name, detail);
  return Boolean(condition);
}

function expectError(name, response, status, code) {
  return assert(
    `${name} -> ${status} ${code}`,
    response?.status === status && response?.body?.error?.code === code,
    `got HTTP ${response?.status} ${errCode(response) || ''}`,
  );
}

// ---------------------------------------------------------------------------
// Sessions, cookies and auth
// ---------------------------------------------------------------------------
function newSession(account) {
  return {
    email: account.email,
    name: account.name,
    cookies: new Map(),
    token: null,
    tokenExp: 0,
    authUserId: null,
    profile: null,
  };
}

function cookieHeader(session) {
  return [...session.cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

function updateCookies(session, response) {
  const setCookies =
    typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  for (const raw of setCookies) {
    const [pair, ...attributes] = raw.split(';');
    const eq = pair.indexOf('=');
    if (eq === -1) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const expired = value === '' || attributes.some((attribute) => /max-age=0/i.test(attribute.trim()));
    if (expired) session.cookies.delete(name);
    else session.cookies.set(name, value);
  }
}

async function parseResponse(response) {
  const text = await response.text();
  let body = null;
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: response.status, body, headers: response.headers };
}

/** Auth calls retry once per rate-limit window (Better Auth: 5 sign-ups/min). */
async function authRequest(session, path, { method = 'GET', body } = {}) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const response = await fetch(`${API_BASE}${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        Origin: CLIENT_URL,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(session.cookies.size > 0 ? { Cookie: cookieHeader(session) } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(120_000),
    });
    updateCookies(session, response);
    if (response.status === 429) {
      const retryAfter = Number(
        response.headers.get('x-retry-after') ?? response.headers.get('retry-after') ?? 61,
      );
      const waitMs = (Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 61) * 1000 + 1500;
      console.log(`    ... rate limited on ${path}; waiting ${Math.round(waitMs / 1000)}s`);
      await response.text();
      await sleep(waitMs);
      continue;
    }
    return parseResponse(response);
  }
  throw new Error(`Auth endpoint ${path} kept returning 429`);
}

async function ensureAuthUser(account) {
  const existing = await C.users.findOne({ email: account.email });
  const session = newSession(account);

  if (existing) {
    const signedIn = await authRequest(session, '/api/auth/sign-in/email', {
      method: 'POST',
      body: { email: account.email, password: PASSWORD },
    });
    if (signedIn.status !== 200) {
      throw new Error(
        `Sign-in failed for ${account.email} (HTTP ${signedIn.status}). ` +
          'The account exists with a different password; delete it or reset the password.',
      );
    }
    session.authUserId = String(existing._id);
  } else {
    const signedUp = await authRequest(session, '/api/auth/sign-up/email', {
      method: 'POST',
      body: { name: account.name, email: account.email, password: PASSWORD },
    });
    if (signedUp.status !== 200 && signedUp.status !== 201) {
      throw new Error(
        `Sign-up failed for ${account.email} (HTTP ${signedUp.status}): ${JSON.stringify(signedUp.body)}`,
      );
    }
    const created = await C.users.findOne({ email: account.email });
    if (!created) throw new Error(`Better Auth did not persist ${account.email}`);
    session.authUserId = String(created._id);
  }

  session.profile = await C.profiles.findOne({ authUserId: session.authUserId });
  if (!session.profile) throw new Error(`No UserProfile for ${account.email}`);
  return session;
}

async function sessionToken(session) {
  if (session.token && session.tokenExp - 60_000 > Date.now()) return session.token;
  const minted = await authRequest(session, '/api/auth/token');
  if (minted.status !== 200 || typeof minted.body?.token !== 'string') {
    throw new Error(`Could not mint a JWT for ${session.email}: HTTP ${minted.status}`);
  }
  session.token = minted.body.token;
  session.tokenExp = readJwtExpiry(session.token) ?? Date.now() + 5 * 60_000;
  return session.token;
}

/** Authenticated API call with a single token refresh retry on 401. */
async function api(session, path, { method = 'GET', body, headers = {} } = {}) {
  let last = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await sessionToken(session);
    const response = await fetch(`${API_BASE}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(120_000),
    });
    last = await parseResponse(response);
    if (last.status === 401 && attempt === 0) {
      session.token = null;
      continue;
    }
    return last;
  }
  return last;
}

/** Unauthenticated API call (public catalogue). */
async function publicRequest(path, { method = 'GET', body, headers = {} } = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(120_000),
  });
  return parseResponse(response);
}

// ---------------------------------------------------------------------------
// Database (verification + the two documented direct writes)
// ---------------------------------------------------------------------------
let C;

async function connectDb() {
  if (!MONGODB_URI) throw new Error('MONGODB_URI is required (run with --env-file=.env)');
  await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 20_000 });
  const db = mongoose.connection.db;
  C = {
    users: db.collection('user'),
    profiles: db.collection('user_profiles'),
    requests: db.collection('collection_requests'),
    payments: db.collection('payments'),
    notifications: db.collection('notifications'),
    uploadIntents: db.collection('upload_intents'),
    categories: db.collection('waste_categories'),
    areas: db.collection('service_areas'),
    centers: db.collection('recycling_centers'),
  };
}

// ---------------------------------------------------------------------------
// Shared state
// ---------------------------------------------------------------------------
const state = {
  sessions: {},
  areaIds: {},
  centerIds: {},
  categories: new Map(),
  requests: {},
  cleaned: [],
};

function operatorEmailById(id) {
  for (const key of OPERATOR_KEYS) {
    if (state.sessions[key]?.profile && String(state.sessions[key].profile._id) === String(id)) {
      return ACCOUNTS[key].email;
    }
  }
  return id ? String(id) : '-';
}

// ---------------------------------------------------------------------------
// Seeding helpers
// ---------------------------------------------------------------------------
async function ensureOperator(adminSession, key, account) {
  const existing = await C.users.findOne({ email: account.email });
  if (!existing) {
    const created = await api(adminSession, '/api/admin/operators', {
      method: 'POST',
      body: {
        name: account.name,
        email: account.email,
        password: PASSWORD,
        phone: account.phone,
        serviceAreaId: state.areaIds[account.areaCode],
      },
    });
    if (created.status !== 201) {
      throw new Error(
        `Operator creation failed for ${account.email}: HTTP ${created.status} ${errCode(created)}`,
      );
    }
  }

  const session = await ensureAuthUser(account);
  if (session.profile.role !== 'OPERATOR') {
    throw new Error(`${account.email} exists but its profile role is ${session.profile.role}`);
  }

  const areaId = state.areaIds[account.areaCode];
  if (
    String(session.profile.serviceAreaId) !== areaId ||
    !session.profile.isActive ||
    String(session.profile.phone ?? '') !== account.phone
  ) {
    const patched = await api(adminSession, `/api/admin/operators/${session.profile._id}`, {
      method: 'PATCH',
      body: { serviceAreaId: areaId, isActive: true, phone: account.phone },
    });
    if (patched.status !== 200) throw new Error(`Could not normalize operator ${account.email}`);
    session.profile = await C.profiles.findOne({ _id: session.profile._id });
  }

  state.sessions[key] = session;
  return session;
}

async function ensurePhone(session, phone) {
  if (String(session.profile.phone ?? '') === phone) return;
  const updated = await api(session, '/api/me', { method: 'PATCH', body: { phone } });
  if (updated.status !== 200) {
    throw new Error(`Could not set the phone for ${session.email}: HTTP ${updated.status}`);
  }
  session.profile = await C.profiles.findOne({ _id: session.profile._id });
}

async function findCategoryByName(adminSession, name) {
  const list = await api(adminSession, '/api/admin/categories?limit=100');
  return (list.body?.categories ?? []).find((category) => category.name === name) ?? null;
}

async function createPickup(session, category, { marker, estimatedWeightKg, areaId }) {
  return api(session, '/api/collection-requests', {
    method: 'POST',
    body: {
      items: [
        {
          categoryId: category.id,
          estimatedWeightKg,
          description: `${MARKER_PREFIX} ${marker}`,
        },
      ],
      serviceAreaId: areaId,
      pickupAddress: `House 12, Road 5, Demo Area, Dhaka (${marker})`,
      ...(session.profile?.phone ? { contactPhone: session.profile.phone } : {}),
      preferredDate: dhakaDateString(addDays(new Date(), 1)),
      preferredTimeSlot: '09:00-12:00',
      instructions: `${MARKER_PREFIX} ${marker}`,
    },
  });
}

async function cleanupPreviousRun(testProfileIds) {
  const oldRequests = await C.requests
    .find({ instructions: { $regex: `^\\${MARKER_PREFIX}` } })
    .project({ _id: 1, requestNumber: 1 })
    .toArray();

  if (oldRequests.length > 0) {
    const ids = oldRequests.map((request) => request._id);
    const payments = await C.payments.deleteMany({ collectionRequestId: { $in: ids } });
    // Also remove orphaned notifications of test accounts (e.g. from requests
    // that were deleted through the admin API in a previous run).
    const notifications = await C.notifications.deleteMany({
      $or: [{ collectionRequestId: { $in: ids } }, { userId: { $in: testProfileIds } }],
    });
    await C.requests.deleteMany({ _id: { $in: ids } });
    state.cleaned.push(
      `${oldRequests.length} previous E2E request(s), ${payments.deletedCount} payment(s), ${notifications.deletedCount} notification(s)`,
    );
  }

  const intents = await C.uploadIntents.deleteMany({ ownerId: { $in: testProfileIds } });
  if (intents.deletedCount > 0) state.cleaned.push(`${intents.deletedCount} upload intent(s)`);

  if (state.cleaned.length === 0) state.cleaned.push('nothing to clean (first run)');
}

// ---------------------------------------------------------------------------
// Scenario seeding
// ---------------------------------------------------------------------------
async function seedScenario(admin, scenario) {
  const session = state.sessions[scenario.key];
  const category = state.categories.get(scenario.category);
  const operatorSession = scenario.operatorKey ? state.sessions[scenario.operatorKey] : null;

  const created = await createPickup(session, category, {
    marker: `scenario=${scenario.key}-${scenario.stage.toLowerCase()}`,
    estimatedWeightKg: scenario.estimatedWeightKg,
    areaId: state.areaIds[scenario.areaCode],
  });
  assert(
    `${scenario.key} submits a ${scenario.category} pickup request`,
    created.status === 201,
    `HTTP ${created.status} ${errCode(created)}`,
  );
  const request = created.body?.request;
  if (!request?.id) throw new Error(`No request returned for ${scenario.key}`);

  state.requests[scenario.key] = {
    id: request.id,
    requestNumber: request.requestNumber,
    category: scenario.category,
    customerKey: scenario.key,
    areaCode: scenario.areaCode,
    expectedStage: scenario.stage,
  };

  assert(`the request starts as REQUESTED (UNPAID)`, request.status === 'REQUESTED' && request.paymentStatus === 'UNPAID');
  assert(`the request starts unassigned`, request.operator === null || request.operator === undefined);

  if (scenario.stage === 'REQUESTED') return request;

  const approved = await api(admin, `/api/admin/collection-requests/${request.id}/approve`, {
    method: 'POST',
    body: { operatorId: String(operatorSession.profile._id) },
  });
  assert(
    `admin approves it and assigns ${scenario.operatorKey}`,
    approved.status === 200 && approved.body?.request?.status === 'APPROVED',
    `HTTP ${approved.status} ${errCode(approved)}`,
  );

  if (scenario.stage === 'APPROVED') return approved.body.request;

  const scheduled = await api(
    operatorSession,
    `/api/operator/collection-requests/${request.id}/schedule`,
    {
      method: 'POST',
      body: { scheduledDate: dhakaDateString(addDays(new Date(), 2)), scheduledTime: '10:30' },
    },
  );
  assert(
    `${scenario.operatorKey} schedules the pickup`,
    scheduled.status === 200 &&
      scheduled.body?.request?.status === 'SCHEDULED' &&
      Boolean(scheduled.body.request.scheduledAt),
    `HTTP ${scheduled.status} ${errCode(scheduled)}`,
  );

  if (scenario.stage === 'SCHEDULED') return scheduled.body.request;

  const collected = await api(
    operatorSession,
    `/api/operator/collection-requests/${request.id}/collect`,
    {
      method: 'POST',
      body: {
        items: [{ categoryId: category.id, actualWeightKg: scenario.actualWeightKg }],
        collectionNotes: `${MARKER_PREFIX} collected ${scenario.actualWeightKg} kg`,
      },
    },
  );
  assert(
    `${scenario.operatorKey} collects and weighs ${scenario.actualWeightKg} kg`,
    collected.status === 200 && collected.body?.request?.status === 'AWAITING_PAYMENT',
    `HTTP ${collected.status} ${errCode(collected)}`,
  );
  assert(
    'the final fee is actual kg x the saved per-kg snapshot',
    Math.abs(
      (collected.body?.request?.finalAmount ?? -1) - roundMoney(scenario.actualWeightKg * category.pricePerKg),
    ) < 0.01,
    `finalAmount=${collected.body?.request?.finalAmount}`,
  );
  assert(
    'the request is still UNPAID (no payment was taken)',
    collected.body?.request?.paymentStatus === 'UNPAID',
  );

  if (scenario.stage === 'AWAITING_PAYMENT') return collected.body.request;

  // COLLECTED is deliberately transient in the API (collect jumps straight to
  // AWAITING_PAYMENT), so park this demo request at COLLECTED directly. The
  // weight, final fee and COLLECTED timeline entry above are all real.
  const parked = await C.requests.updateOne(
    { _id: oid(request.id), status: 'AWAITING_PAYMENT' },
    {
      $set: { status: 'COLLECTED' },
      $pull: { statusHistory: { status: 'AWAITING_PAYMENT' } },
    },
  );
  assert(
    'the COLLECTED demo stage is parked directly in MongoDB (documented)',
    parked.modifiedCount === 1,
    `matched=${parked.matchedCount}`,
  );

  const parkedDetail = await api(admin, `/api/admin/collection-requests/${request.id}`);
  assert(
    'the parked request reads back as COLLECTED with an operator and a captured weight',
    parkedDetail.body?.request?.status === 'COLLECTED' &&
      Boolean(parkedDetail.body.request.operator) &&
      parkedDetail.body.request.items?.[0]?.actualWeightKg === scenario.actualWeightKg,
  );
  return parkedDetail.body.request;
}

async function seedRejected(admin) {
  const session = state.sessions.customer1;
  const category = state.categories.get('Plastic');
  const created = await createPickup(session, category, {
    marker: 'scenario=rejected',
    estimatedWeightKg: 4,
    areaId: state.areaIds.DOWNTOWN,
  });
  const request = created.body?.request;
  if (!request?.id) throw new Error('No request returned for the REJECTED edge case');
  const reason =
    'The waste photo does not match the declared material. Please resubmit with a clearer photo.';

  const rejected = await api(admin, `/api/admin/collection-requests/${request.id}/reject`, {
    method: 'POST',
    body: { reason },
  });
  assert(
    'admin rejects a request with a written reason',
    rejected.status === 200 &&
      rejected.body?.request?.status === 'REJECTED' &&
      rejected.body.request.rejectionReason === reason,
    `HTTP ${rejected.status} ${errCode(rejected)}`,
  );
  state.requests.rejected = {
    id: request.id,
    requestNumber: request.requestNumber,
    category: 'Plastic',
    customerKey: 'customer1',
    areaCode: 'DOWNTOWN',
    expectedStage: 'REJECTED',
  };
}

async function seedCancelled() {
  const session = state.sessions.customer2;
  const category = state.categories.get('Glass');
  const created = await createPickup(session, category, {
    marker: 'scenario=cancelled',
    estimatedWeightKg: 3,
    areaId: state.areaIds.NORTH,
  });
  const request = created.body?.request;
  if (!request?.id) throw new Error('No request returned for the CANCELLED edge case');
  const reason = 'The items were recycled locally, so the pickup is no longer needed.';

  const cancelled = await api(session, `/api/collection-requests/${request.id}/cancel`, {
    method: 'POST',
    body: { reason },
  });
  assert(
    'the customer cancels their own request with a reason',
    cancelled.status === 200 &&
      cancelled.body?.request?.status === 'CANCELLED' &&
      cancelled.body.request.cancellationReason === reason,
    `HTTP ${cancelled.status} ${errCode(cancelled)}`,
  );
  state.requests.cancelled = {
    id: request.id,
    requestNumber: request.requestNumber,
    category: 'Glass',
    customerKey: 'customer2',
    areaCode: 'NORTH',
    expectedStage: 'CANCELLED',
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  console.log(`EcoTrash demo seed - ${new Date().toISOString()}`);
  console.log(`API: ${API_BASE}   client: ${CLIENT_URL}`);
  console.log('No production system, deployment or security setting is touched.');

  // -------------------------------------------------------------------------
  section('0. Preflight');
  const health = await publicRequest('/health');
  assert('API /health responds 200', health.status === 200);
  const ready = await publicRequest('/ready');
  assert(
    'API /ready reports the database as connected',
    ready.status === 200 && ready.body?.checks?.database === 'up',
  );
  const clientProbe = await fetch(CLIENT_URL, { signal: AbortSignal.timeout(15_000) }).catch(
    () => null,
  );
  assert(
    `Next.js client responds on ${CLIENT_URL}`,
    clientProbe?.ok === true,
    clientProbe ? `HTTP ${clientProbe.status}` : 'not reachable',
  );
  await connectDb();
  ok('MongoDB connection established for seeding/verification');

  // -------------------------------------------------------------------------
  section('1. Accounts and roles');
  const admin = await ensureAuthUser(ACCOUNTS.admin);
  await C.profiles.updateOne(
    { authUserId: admin.authUserId },
    { $set: { role: 'ADMIN', isActive: true } },
  );
  admin.profile = await C.profiles.findOne({ authUserId: admin.authUserId });
  state.sessions.admin = admin;
  await ensurePhone(admin, ACCOUNTS.admin.phone);
  const meAdmin = await api(admin, '/api/me');
  assert(
    'the test admin authenticates with role ADMIN',
    meAdmin.status === 200 && meAdmin.body?.user?.role === 'ADMIN',
    `HTTP ${meAdmin.status}`,
  );

  const areas = await api(admin, '/api/admin/service-areas?limit=100');
  for (const area of areas.body?.serviceAreas ?? []) state.areaIds[area.code] = area.id;
  assert(
    'Downtown / North / South Dhaka service areas are available',
    ['DOWNTOWN', 'NORTH', 'SOUTH'].every((code) => Boolean(state.areaIds[code])),
  );
  const centers = await api(admin, '/api/admin/recycling-centers?limit=100');
  for (const center of centers.body?.recyclingCenters ?? []) state.centerIds[center.code] = center.id;

  for (const key of OPERATOR_KEYS) {
    await ensureOperator(admin, key, ACCOUNTS[key]);
    const me = await api(state.sessions[key], '/api/me');
    assert(
      `${key} (${ACCOUNTS[key].areaCode}) authenticates as OPERATOR`,
      me.status === 200 && me.body?.user?.role === 'OPERATOR',
    );
  }
  assert(
    'the three operators cover Downtown, North and South Dhaka',
    new Set(OPERATOR_KEYS.map((key) => String(state.sessions[key].profile.serviceAreaId))).size === 3,
  );

  for (const key of CUSTOMER_KEYS) {
    const session = await ensureAuthUser(ACCOUNTS[key]);
    state.sessions[key] = session;
    if (session.profile.role !== 'CUSTOMER') {
      throw new Error(`${ACCOUNTS[key].email} exists but its profile role is ${session.profile.role}`);
    }
    await ensurePhone(session, ACCOUNTS[key].phone);
  }
  ok('6 customer accounts authenticate as CUSTOMER');

  const testProfileIds = [
    admin.profile._id,
    ...OPERATOR_KEYS.map((key) => state.sessions[key].profile._id),
    ...CUSTOMER_KEYS.map((key) => state.sessions[key].profile._id),
  ];

  // -------------------------------------------------------------------------
  section('2. Idempotent cleanup of previous E2E data');
  await cleanupPreviousRun(testProfileIds);
  for (const entry of state.cleaned) ok(`cleaned: ${entry}`);

  // -------------------------------------------------------------------------
  section('3. Waste categories (6 total, 1 inactive)');
  let allCategories = (await api(admin, '/api/admin/categories?limit=100')).body?.categories ?? [];
  for (const name of SEED_CATEGORY_NAMES) {
    if (!allCategories.some((category) => category.name === name)) {
      const defaults = CATEGORY_DEFAULTS[name];
      const created = await api(admin, '/api/admin/categories', {
        method: 'POST',
        body: {
          name,
          description: defaults.description,
          pricePerKg: defaults.pricePerKg,
          image: defaults.image,
          isActive: name !== INACTIVE_CATEGORY,
        },
      });
      assert(`missing seed category "${name}" was created`, created.status === 201, `HTTP ${created.status}`);
    }
  }

  allCategories = (await api(admin, '/api/admin/categories?limit=100')).body?.categories ?? [];
  for (const category of allCategories) {
    if (SEED_CATEGORY_NAMES.includes(category.name)) state.categories.set(category.name, category);
  }

  for (const name of SEED_CATEGORY_NAMES) {
    const category = state.categories.get(name);
    const shouldBeActive = name !== INACTIVE_CATEGORY;
    if (category.isActive !== shouldBeActive) {
      await api(admin, `/api/admin/categories/${category.id}`, {
        method: 'PATCH',
        body: { isActive: shouldBeActive },
      });
    }
  }
  allCategories = (await api(admin, '/api/admin/categories?limit=100')).body?.categories ?? [];
  for (const category of allCategories) {
    if (SEED_CATEGORY_NAMES.includes(category.name)) state.categories.set(category.name, category);
  }

  assert('exactly 6 waste categories exist', allCategories.length === 6, `found ${allCategories.length}`);
  assert(
    'exactly 5 categories are active and "Organic Waste" is inactive',
    allCategories.filter((category) => category.isActive).length === 5 &&
      allCategories.filter((category) => !category.isActive).length === 1 &&
      allCategories.find((category) => !category.isActive)?.name === INACTIVE_CATEGORY,
  );

  const publicActive = await publicRequest('/api/categories/active');
  const publicActiveNames = (publicActive.body?.categories ?? []).map((category) => category.name);
  assert(
    `public /api/categories/active hides "${INACTIVE_CATEGORY}"`,
    !publicActiveNames.includes(INACTIVE_CATEGORY),
  );
  assert(
    'public /api/categories/active returns the 5 active categories',
    SEED_CATEGORY_NAMES.filter((name) => name !== INACTIVE_CATEGORY).every((name) =>
      publicActiveNames.includes(name),
    ),
  );
  const adminInactiveTab = await api(admin, '/api/admin/categories?isActive=false&limit=100');
  assert(
    'the Admin Inactive tab shows exactly the inactive category',
    adminInactiveTab.body?.categories?.length === 1 &&
      adminInactiveTab.body.categories[0].name === INACTIVE_CATEGORY,
  );

  // -------------------------------------------------------------------------
  section('4. Primary lifecycle requests (stop before payment)');
  for (const scenario of SCENARIOS) {
    await seedScenario(admin, scenario);
  }

  // -------------------------------------------------------------------------
  section('5. Edge-case requests (REJECTED + CANCELLED)');
  await seedRejected(admin);
  await seedCancelled();

  // -------------------------------------------------------------------------
  section('6. Role views, queues and analytics');
  for (const [roleKey, session] of [
    ['admin', admin],
    ['operator1', state.sessions.operator1],
    ['customer1', state.sessions.customer1],
  ]) {
    const analytics = await api(session, '/api/analytics');
    assert(
      `GET /api/analytics works for ${roleKey}`,
      analytics.status === 200 &&
        analytics.body?.analytics?.scope ===
          (roleKey === 'admin' ? 'ADMIN' : roleKey === 'operator1' ? 'OPERATOR' : 'CUSTOMER'),
    );
  }

  for (const scenario of SCENARIOS.filter((entry) => entry.operatorKey)) {
    const operatorSession = state.sessions[scenario.operatorKey];
    const queue = await api(operatorSession, '/api/operator/collection-requests?limit=100');
    assert(
      `${scenario.operatorKey}'s queue contains ${scenario.key}'s request`,
      (queue.body?.requests ?? []).some((request) => request.id === state.requests[scenario.key].id),
    );
    const summary = await api(operatorSession, '/api/operator/collection-requests/summary');
    assert(`${scenario.operatorKey} has a summary with assigned work`, summary.status === 200 && (summary.body?.summary?.totalAssigned ?? 0) >= 1);
  }

  const adminOverview = await api(admin, '/api/admin/overview');
  const dbCategories = await C.categories.countDocuments();
  assert(
    'the admin overview matches the database counts',
    adminOverview.status === 200 &&
      adminOverview.body?.summary?.categories?.total === dbCategories &&
      adminOverview.body.summary.categories.active === 5,
  );

  const awaitingQueue = await api(admin, '/api/admin/collection-requests?status=AWAITING_PAYMENT&limit=100');
  assert(
    'the admin AWAITING_PAYMENT filter shows both payable requests',
    ['customer5', 'customer6'].every((key) =>
      (awaitingQueue.body?.requests ?? []).some((request) => request.id === state.requests[key].id),
    ),
  );

  // -------------------------------------------------------------------------
  section('7. Final verification (no PAID / COMPLETED)');
  const e2eRequests = await C.requests
    .find({ instructions: { $regex: `^\\${MARKER_PREFIX}` } })
    .toArray();
  assert('exactly 8 E2E requests exist (6 lifecycle + 2 edge cases)', e2eRequests.length === 8, `found ${e2eRequests.length}`);

  const e2eIds = e2eRequests.map((request) => request._id);
  const paidOrCompleted = e2eRequests.filter((request) => ['PAID', 'COMPLETED'].includes(request.status));
  assert(
    'no E2E request is PAID or COMPLETED (0 PAID requests)',
    paidOrCompleted.length === 0,
    paidOrCompleted.map((request) => `${request.requestNumber}=${request.status}`).join(', ') || 'none',
  );
  const paidPayments = await C.payments.countDocuments({
    collectionRequestId: { $in: e2eIds },
    status: 'PAID',
  });
  assert('no E2E payment is PAID', paidPayments === 0, `${paidPayments} paid payment(s)`);
  const anyPayments = await C.payments.countDocuments({ collectionRequestId: { $in: e2eIds } });
  assert(
    'no payment record was created: the SSLCommerz checkout is left to the user',
    anyPayments === 0,
    `${anyPayments} payment(s)`,
  );

  for (const [key, tracked] of Object.entries(state.requests)) {
    const stored = e2eRequests.find((request) => String(request._id) === tracked.id);
    assert(
      `${key} rests at ${tracked.expectedStage}`,
      stored?.status === tracked.expectedStage,
      stored ? `found ${stored.status}` : 'missing',
    );
  }

  const stageCounts = e2eRequests.reduce((counts, request) => {
    counts[request.status] = (counts[request.status] ?? 0) + 1;
    return counts;
  }, {});
  const expectedStages = ['REQUESTED', 'APPROVED', 'SCHEDULED', 'COLLECTED', 'AWAITING_PAYMENT', 'REJECTED', 'CANCELLED'];
  assert(
    'every pre-payment status badge has at least one request',
    expectedStages.every((status) => (stageCounts[status] ?? 0) >= 1),
    expectedStages.map((status) => `${status}=${stageCounts[status] ?? 0}`).join(' '),
  );
  assert(
    'AWAITING_PAYMENT has two requests in two different service areas',
    (stageCounts.AWAITING_PAYMENT ?? 0) === 2 &&
      (() => {
        const payable = e2eRequests.filter((request) => request.status === 'AWAITING_PAYMENT');
        return new Set(payable.map((request) => String(request.serviceAreaId))).size === 2;
      })(),
  );

  const dbAccounts = await C.users
    .find({ email: { $in: Object.values(ACCOUNTS).map((account) => account.email) } })
    .toArray();
  assert('all 10 demo accounts exist', dbAccounts.length === 10, `found ${dbAccounts.length}`);
  const dbRoles = {};
  for (const account of Object.values(ACCOUNTS)) {
    const user = dbAccounts.find((entry) => entry.email === account.email);
    const profile = user ? await C.profiles.findOne({ authUserId: String(user._id) }) : null;
    if (profile) dbRoles[profile.role] = (dbRoles[profile.role] ?? 0) + 1;
  }
  assert(
    'roles are 1 ADMIN, 3 OPERATORS and 6 CUSTOMERS',
    dbRoles.ADMIN === 1 && dbRoles.OPERATOR === 3 && dbRoles.CUSTOMER === 6,
    JSON.stringify(dbRoles),
  );
  const assignedOperators = new Set(
    e2eRequests.map((request) => request.operatorId).filter(Boolean).map(String),
  );
  assert(
    'all three operators have assigned requests',
    OPERATOR_KEYS.every((key) => assignedOperators.has(String(state.sessions[key].profile._id))),
  );

  // -------------------------------------------------------------------------
  section('8. Summary');
  const summaryCategories = (await api(admin, '/api/admin/categories?limit=100')).body?.categories ?? [];
  const activePublic = (await publicRequest('/api/categories/active')).body?.categories ?? [];
  console.log('\nCategories');
  printTable(
    ['#', 'Category', 'BDT/kg', 'isActive', 'Public'],
    summaryCategories.map((category, index) => [
      index + 1,
      category.name,
      category.pricePerKg,
      category.isActive ? 'yes' : 'no',
      activePublic.some((entry) => entry.id === category.id) ? 'visible' : 'hidden',
    ]),
  );

  const operatorRows = OPERATOR_KEYS.map((key) => {
    const profileId = String(state.sessions[key].profile._id);
    const assigned = e2eRequests.filter((request) => String(request.operatorId ?? '') === profileId);
    return [
      ACCOUNTS[key].name,
      ACCOUNTS[key].areaCode,
      ACCOUNTS[key].email,
      assigned.length,
      assigned.map((request) => request.requestNumber).join(', ') || '-',
    ];
  });
  console.log('\nOperators (assigned demo requests)');
  printTable(['Operator', 'Area', 'Email', 'Requests', 'Request numbers'], operatorRows);

  console.log('\nRequests');
  const requestRows = [];
  for (const [key, tracked] of Object.entries(state.requests)) {
    const detail = await api(admin, `/api/admin/collection-requests/${tracked.id}`);
    const request = detail.body?.request;
    requestRows.push([
      ACCOUNTS[tracked.customerKey].email,
      tracked.category,
      request?.requestNumber ?? tracked.requestNumber ?? '-',
      request?.status ?? '-',
      request?.paymentStatus ?? '-',
      request?.serviceArea?.code ?? tracked.areaCode,
      request?.operator ? operatorEmailById(request.operator.id) : '-',
      request?.finalAmount ?? '-',
    ]);
  }
  printTable(
    ['Customer', 'Category', 'Request #', 'Stage', 'Payment', 'Area', 'Operator', 'Final BDT'],
    requestRows,
  );

  console.log('\nStage coverage');
  printTable(
    ['Stage', 'Requests', 'Finalized?'],
    ['REQUESTED', 'APPROVED', 'SCHEDULED', 'COLLECTED', 'AWAITING_PAYMENT', 'REJECTED', 'CANCELLED'].map(
      (status) => [status, stageCounts[status] ?? 0, ['PAID', 'COMPLETED'].includes(status) ? 'yes' : 'no'],
    ),
  );
  console.log(`  PAID and COMPLETED: 0 requests (left for the manual SSLCommerz sandbox checkout)`);

  const signInUrl = `${CLIENT_URL}/sign-in`;
  console.log(`\nDemo accounts (sign in at ${signInUrl}; password is shared)`);
  printTable(
    ['Role', 'Name', 'Email', 'Password', 'Area / notes'],
    [
      ['ADMIN', ACCOUNTS.admin.name, ACCOUNTS.admin.email, PASSWORD, 'Full admin console'],
      ...OPERATOR_KEYS.map((key) => [
        'OPERATOR',
        ACCOUNTS[key].name,
        ACCOUNTS[key].email,
        PASSWORD,
        ACCOUNTS[key].areaCode,
      ]),
      ...CUSTOMER_KEYS.map((key) => {
        const scenario = SCENARIOS.find((entry) => entry.key === key);
        return [
          'CUSTOMER',
          ACCOUNTS[key].name,
          ACCOUNTS[key].email,
          PASSWORD,
          scenario ? `${scenario.areaCode} · ${scenario.stage}` : 'CUSTOMER',
        ];
      }),
    ],
  );

  const passed = checks.filter((check) => check.status === 'PASS').length;
  const failed = checks.filter((check) => check.status === 'FAIL').length;
  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log('\nFailed checks:');
    for (const check of checks.filter((entry) => entry.status === 'FAIL')) {
      console.log(`  - [${check.section}] ${check.name}${check.detail ? `  (${check.detail})` : ''}`);
    }
    process.exitCode = 1;
  }
}

function printTable(headers, rows) {
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => String(row[index] ?? '').length)),
  );
  const line = (cells) =>
    `| ${cells.map((cell, index) => String(cell ?? '').padEnd(widths[index])).join(' | ')} |`;
  console.log(line(headers));
  console.log(`|${widths.map((width) => '-'.repeat(width + 2)).join('|')}|`);
  for (const row of rows) console.log(line(row));
}

main()
  .catch((error) => {
    console.error('\nE2E seed aborted:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect().catch(() => undefined);
  });
