const path = require('path');
// Local dev only — production (Render) uses dashboard env vars; never load a .env file there.
if (process.env.NODE_ENV !== 'production') {
  require('dotenv').config({ path: path.join(__dirname, '.env') });
}
const express = require('express');
const OpenAI = require('openai');
const stripe = process.env.STRIPE_SECRET_KEY
  ? require('stripe')(process.env.STRIPE_SECRET_KEY)
  : null;
const Database = require('better-sqlite3');
const jwt = require('jsonwebtoken');
const { Resend } = require('resend');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const { Webhook: StandardWebhook } = require('standardwebhooks');
const {
  extractRefs,
  extraGreekEditionIds,
  isWordStudyFollowUp,
  getBlockedContentReason,
  selectStudyOrderRefs,
} = require('./lib/scripture-refs');
const {
  listPlans,
  getPlan,
  getPlanDay,
} = require('./lib/plans');
const {
  normalizeFetchedSources,
  formatGroundingBlocks,
  hasOriginalGreekBlock,
} = require('./lib/chat-sources');
const { fetchBiblePassage } = require('./lib/bible-fetch');
const {
  MAX_CLIENT_TRIAL_DAYS,
  MAX_ADMIN_TRIAL_DAYS,
  UPSERT_TRIAL_USER_SQL,
  INSERT_PENDING_CHECKOUT_USER_SQL,
  INSERT_PENDING_CHECKOUT_USER_STRIPE_SQL,
  timingSafeEqualString,
  resolveAuthSecrets,
  capTrialDays,
  checkoutTrialDays,
  trialEndIsoFromDays,
  inviteTokenMatches,
  testerInviteFromRequest,
  createAttemptLockout,
  createFixedWindowLimiter,
  unspoofableClientIp,
  shareQuotaKey,
  isAcceptableAccountEmail,
  isManualFree,
  whopShadowFromEvent,
  whopShadowUpdate,
  removeFreeDecision,
  pastDueAccess,
  whopPaymentFailedMarksPastDue,
  whopPaymentSucceededClearsPastDue,
  ensureWhopStatusColumn,
  ensureWhopTrialEndColumn,
  ensureWhopEventAtColumn,
  ensureTesterExpiredEmailColumn,
} = require('./lib/security');
const { isBillingFreeTester, isExpiredTester, notifyExpiredTester } = require('./lib/tester-expiry');
const {
  CACHE_ONE_YEAR,
  applyCacheControl,
} = require('./lib/http-cache');
const { seoNoindexHeaders } = require('./lib/seo-headers');
const { isTwicIOS, renderTwicIOSPage } = require('./lib/twic-ios-page');
let ffmpegStaticPath = null;
try {
  ffmpegStaticPath = require('ffmpeg-static');
} catch (e) {
  console.warn('[ffmpeg] ffmpeg-static not installed — share video transcode disabled');
}

const app = express();
const PORT = process.env.PORT || 8787;
// Render / proxies: req.ip is the connecting hop after trust proxy, not client-supplied XFF[0].
app.set('trust proxy', 1);

try {
  const helmet = require('helmet');
  app.use(helmet({
    contentSecurityPolicy: false, // custom CSP is set below; default helmet CSP breaks inline scripts
    crossOriginEmbedderPolicy: false, // wasm ffmpeg / share video
    crossOriginResourcePolicy: { policy: 'cross-origin' }, // OG images + content reel downloads
  }));
} catch (e) {
  console.warn('[security] helmet not installed — continuing without default headers');
}

// Before rate limits and routes so 429 and 404 responses on these paths keep the tag.
// Helmet does not set X-Robots-Tag. /app is tagged here too (exactly "noindex, follow")
// so OPTIONS and HEAD get it, not only the GET route.
app.use(seoNoindexHeaders);

try {
  const rateLimit = require('express-rate-limit');
  const skipInTests = process.env.NODE_ENV === 'test';
  const skipInfra = (req) => {
    const u = String(req.originalUrl || req.url || '');
    return /\/api\/(health|config|teaser-status|whop-webhook|stripe-webhook)(\?|$)/.test(u);
  };
  if (!skipInTests) {
    app.use('/api/', rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 300,
      standardHeaders: true,
      legacyHeaders: false,
      skip: skipInfra,
    }));
    app.use('/api/admin/login', rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 20,
      standardHeaders: true,
      legacyHeaders: false,
    }));
    app.use('/api/tester-signup', rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 10,
      standardHeaders: true,
      legacyHeaders: false,
    }));
    app.use('/api/share-transcode', rateLimit({
      windowMs: 60 * 60 * 1000,
      max: 8,
      standardHeaders: true,
      legacyHeaders: false,
    }));
    app.use('/api/share-tts', rateLimit({
      windowMs: 60 * 60 * 1000,
      max: 20,
      standardHeaders: true,
      legacyHeaders: false,
    }));
    app.use('/api/share-bg-image', rateLimit({
      windowMs: 60 * 60 * 1000,
      max: 16,
      standardHeaders: true,
      legacyHeaders: false,
    }));
  }
} catch (e) {
  console.warn('[security] express-rate-limit not installed — using in-process limiters only');
}

// Raw body for payment webhooks MUST be the very first middleware (before any express.json or body parsers)
// so that req.body is the raw Buffer/string for signature verification.
// Accept any content-type — Whop may send application/json or application/json; charset=utf-8.
app.use('/api/stripe-webhook', express.raw({ type: () => true, limit: '2mb' }));
app.use('/api/whop-webhook', express.raw({ type: () => true, limit: '2mb' }));

// === SQLite DB for users (with Render persistent disk support) ===
// IMPORTANT: On Render, when adding the disk in the dashboard:
//   - Disk name: data          (this is the "variable data" you saw)
//   - Mount path: /data        <--- type exactly this (full path, not just "data", not root "/")
// Only files under /data survive deploys. Code uses /data/users.db so admin users don't get deleted on redeploy.
// Locally: normal project folder.
// We now check fs.existsSync('/data') FIRST — this is the most reliable signal that the disk you attached is actually mounted.
const onRender = fs.existsSync('/data') || !!process.env.RENDER || !!process.env.RENDER_EXTERNAL_URL;
let dbPath = process.env.WIC_DB_PATH
  || (onRender ? '/data/users.db' : path.join(__dirname, 'users.db'));

console.log(`[DB] onRender=${onRender} (fs sees /data? ${fs.existsSync('/data')}), using path: ${dbPath}`);

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');

// Schema (CREATE IF NOT EXISTS) must run before any SELECT on users table.
// This is why a fresh disk volume was causing "no such table" and fallback.
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      stripe_customer_id TEXT,
      stripe_subscription_id TEXT,
      status TEXT DEFAULT 'trialing',  -- trialing, active, past_due, canceled, free, disabled
      trial_end TEXT,
      access_granted INTEGER DEFAULT 1,  -- 1 = can use, 0 = cut off
      manual_free INTEGER DEFAULT 0,     -- admin can grant free forever
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);
  try { db.exec(`ALTER TABLE users ADD COLUMN password_hash TEXT`); } catch(e){}
  try { db.exec(`ALTER TABLE users ADD COLUMN group_name TEXT`); } catch(e){}
  try { db.exec(`ALTER TABLE users ADD COLUMN whop_membership_id TEXT`); } catch(e){}
  try { db.exec(`ALTER TABLE users ADD COLUMN whop_member_id TEXT`); } catch(e){}
  // Each additive Whop column in its own try so one failure cannot skip the rest of the schema.
  for (const [name, ensure] of [['whop_status', ensureWhopStatusColumn], ['whop_trial_end', ensureWhopTrialEndColumn], ['whop_event_at', ensureWhopEventAtColumn], ['tester_expired_email_at', ensureTesterExpiredEmailColumn]]) {
    try { ensure(db); } catch (err) { console.error(`DB migration ${name} failed (non-fatal):`, err.message); }
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS magic_tokens (
      token TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS shares (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS account_delete_tokens (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      email TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS deleted_whop_memberships (
      membership_id TEXT PRIMARY KEY,
      deleted_at TEXT NOT NULL
    );
  `);
  const userCount = db.prepare('SELECT COUNT(*) as c FROM users').get().c;
  console.log(`[DB] Schema ready at ${dbPath}. Current users: ${userCount}`);
} catch (err) {
  console.error('DB schema error (non-fatal):', err.message);
}

// === Email (Resend) ===
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;

const resolvedAuth = resolveAuthSecrets(process.env);
if (!resolvedAuth.ok) {
  console.error('[fatal] Refusing to start with missing or weak auth secrets:');
  for (const problem of resolvedAuth.problems) console.error('  - ' + problem);
  process.exit(1);
}
const JWT_SECRET = resolvedAuth.jwtSecret;
const ADMIN_PASSWORD = resolvedAuth.adminPassword;

const adminLoginLockout = createAttemptLockout({
  maxAttempts: process.env.ADMIN_LOCKOUT_MAX_ATTEMPTS,
  windowMs: process.env.ADMIN_LOCKOUT_WINDOW_MS,
  lockMs: process.env.ADMIN_LOCKOUT_LOCK_MS,
});
const testerSignupLimiter = createFixedWindowLimiter({
  windowMs: process.env.TESTER_SIGNUP_RATE_WINDOW_MS || 15 * 60 * 1000,
  max: process.env.TESTER_SIGNUP_RATE_MAX || 8,
});
const shareTranscodeLimiter = createFixedWindowLimiter({
  windowMs: process.env.SHARE_TRANSCODE_RATE_WINDOW_MS || 60 * 60 * 1000,
  max: process.env.SHARE_TRANSCODE_RATE_MAX || 6,
});
const accountDeleteLimiter = createFixedWindowLimiter({
  windowMs: process.env.ACCOUNT_DELETE_RATE_WINDOW_MS || 15 * 60 * 1000,
  max: process.env.ACCOUNT_DELETE_RATE_MAX || 10,
});
const TESTER_INVITE_TOKEN = String(process.env.TESTER_INVITE_TOKEN || '').trim();
let transcodeInFlight = 0;
const MAX_TRANSCODE_IN_FLIGHT = 2;

// Configurable for easy tuning without code changes (set in Render env)
const TRIAL_DAYS = parseInt(process.env.TRIAL_DAYS || '7', 10);
// Landing-page "Ask John" teaser only (full /app chat requires login). Default: 1 free question per IP per day.
const DEMO_LIMIT = Math.max(1, parseInt(process.env.DEMO_LIMIT || '1', 10));
const TESTER_TRIAL_DAYS = parseInt(process.env.TESTER_TRIAL_DAYS || '14', 10);
const APP_BASE_URL = (process.env.RENDER_EXTERNAL_URL || 'http://localhost:8787').replace(/\/$/, '');
// Public links in shares/OG must use the canonical site (not *.onrender.com).
const SHARE_SITE_URL = (process.env.SHARE_SITE_URL || 'https://www.thewordincontext.org').replace(/\/$/, '');
// Bump when share-og.png changes so Facebook fetches a fresh thumbnail (it caches by image URL).
const SHARE_OG_VERSION = process.env.SHARE_OG_VERSION || 'cross5';
// Bump when static JS/CSS/images change; keep ?v= in HTML/JS in sync (or set ASSET_VERSION env on Render).
const ASSET_VERSION = process.env.ASSET_VERSION || '8';
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

function shareOgImageUrl() {
  return `${SHARE_SITE_URL}/icons/share-og.png?v=${SHARE_OG_VERSION}`;
}

function newShareId() {
  return crypto.randomBytes(6).toString('base64url');
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function ogMetaText(str) {
  // Meta tag attributes must be one line or Facebook drops the description.
  return escapeHtml(String(str || '').replace(/\s+/g, ' ').trim());
}

function buildShareDisplay(payload) {
  if (!payload || typeof payload !== 'object') return { title: 'The Word in Context', body: '', ogDescription: '' };
  if (payload.type === 'verse') {
    const ref = String(payload.reference || 'Scripture').trim();
    const trans = String(payload.translation || '').trim();
    const text = String(payload.text || '').trim();
    const citation = text ? `"${text}" — ${ref}${trans ? ` (${trans})` : ''}` : `${ref}${trans ? ` (${trans})` : ''}`;
    return {
      title: `${ref} — The Word in Context`,
      body: citation,
      ogDescription: citation.slice(0, 300),
    };
  }
  if (payload.type === 'conversation') {
    const question = String(payload.question || '').trim();
    const reply = String(payload.reply || '').trim();
    let body = '';
    if (question) body += `Q: ${question}\n\n`;
    body += `AI: ${reply}`;
    const title = question ? `Q: ${question.slice(0, 80)}` : 'Study with AI';
    return {
      title: `${title} — The Word in Context`,
      body,
      ogDescription: body.replace(/\s+/g, ' ').trim().slice(0, 300),
    };
  }
  return { title: 'The Word in Context', body: '', ogDescription: '' };
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

async function hashPassword(password) {
  if (!password || String(password).length < 8) return null;
  return bcrypt.hash(String(password), 10);
}

function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  const token = authHeader.split(' ')[1];
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.user = payload; // { email, id? }

    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(payload.email);
    if (!user) {
      return res.status(401).json({ error: 'User not found' });
    }
    // An old JWT from a deleted account must stay dead if the same email signs up again.
    if (payload.id != null && payload.id !== '' && String(payload.id) !== String(user.id)) {
      return res.status(401).json({ error: 'User not found' });
    }
    if (!user.access_granted) {
      return res.status(403).json({ error: 'Account access has been revoked. Contact support.' });
    }
    const now = new Date();
    const isTrialing = user.status === 'trialing' && user.trial_end && now < new Date(user.trial_end);
    const isActive = user.status === 'active' || user.status === 'free' || user.manual_free;
    // Past due keeps access only for a Whop retry with no Stripe ids (pastDueAccess).
    const pastDueOk = pastDueAccess(user) === 'whop';
    // Whop and Stripe trials keep access past trial_end until their billing webhook moves them.
    // A tester has no billing that could ever move it, so its trial_end is final.
    const billingGrace = user.status === 'trialing' && !isBillingFreeTester(user);
    if (!isTrialing && !isActive && !billingGrace && !pastDueOk) {
      notifyIfExpiredTester(user);
      const body = { error: 'Subscription required or trial expired.' };
      // Only the expired tester's own signed session sees this code, so the Account view can offer
      // a subscribe link. It tells them nothing their own account does not already know.
      if (isExpiredTester(user)) body.code = 'tester_expired';
      return res.status(403).json(body);
    }
    req.userRecord = user;
    next();
  } catch (e) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

// Account deletion for the signed-in member. Unlike requireAuth, a canceled or
// expired row may still delete. Admin JWTs and tokens with no email may not.
// This repo has no operator/admin user email (no ADMIN_EMAIL or similar).
function requireAccountOwner(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  const token = authHeader.split(' ')[1];
  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch (e) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
  const email = String(payload && payload.email || '').trim();
  if (!payload || payload.role === 'admin' || !email) {
    return res.status(403).json({ error: 'This account cannot be deleted from the app.' });
  }
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(payload.email);
  if (!user) {
    return res.status(401).json({ error: 'User not found' });
  }
  if (payload.id != null && payload.id !== '' && String(payload.id) !== String(user.id)) {
    return res.status(401).json({ error: 'User not found' });
  }
  req.user = payload;
  req.userRecord = user;
  next();
}

function peekAdminAuth(req) {
  const adminToken = req.headers.authorization?.split(' ')[1];
  if (!adminToken) return false;
  try {
    const payload = jwt.verify(adminToken, JWT_SECRET);
    return payload.role === 'admin';
  } catch {
    return false;
  }
}

const DEFAULT_WHOP_CHECKOUT_URL_MONTHLY = 'https://whop.com/checkout/plan_W9vAA0xyptzgt';
const DEFAULT_WHOP_CHECKOUT_URL_YEARLY = 'https://whop.com/checkout/plan_xjGkPczz1CWju';
const DEFAULT_WHOP_PLAN_IDS = [
  'plan_hWWAQiPvpAYKN',
  'plan_xjGkPczz1CWju',
  'plan_W9vAA0xyptzgt',
];

function whopCheckoutUrlForBilling(billing = 'monthly') {
  const cycle = String(billing || 'monthly').toLowerCase() === 'yearly' ? 'yearly' : 'monthly';
  if (cycle === 'yearly') {
    return (
      process.env.WHOP_CHECKOUT_URL_YEARLY
      || process.env.WHOP_CHECKOUT_URL
      || DEFAULT_WHOP_CHECKOUT_URL_YEARLY
    ).trim();
  }
  return (
    process.env.WHOP_CHECKOUT_URL_MONTHLY
    || process.env.WHOP_CHECKOUT_URL
    || DEFAULT_WHOP_CHECKOUT_URL_MONTHLY
  ).trim();
}

function whopCheckoutUrl() {
  return whopCheckoutUrlForBilling('monthly');
}

function whopPlanIds() {
  const raw = (process.env.WHOP_PLAN_IDS || '').trim();
  if (raw) {
    return raw.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return DEFAULT_WHOP_PLAN_IDS.slice();
}

function whopConfigured() {
  return !!whopCheckoutUrl();
}

function whopWebhookConfigured() {
  return !!(whopConfigured() && process.env.WHOP_WEBHOOK_SECRET);
}

function stripeConfigured() {
  return !!(stripe && process.env.STRIPE_SECRET_KEY && process.env.STRIPE_PRICE_ID);
}

function paymentProvider() {
  if (whopConfigured()) return 'whop';
  if (stripeConfigured()) return 'stripe';
  return null;
}

/** Normalize Express / proxy headers for Standard Webhooks (lowercase string values). */
function normalizeWebhookHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [k, v] of Object.entries(headers)) {
    if (v == null) continue;
    const val = Array.isArray(v) ? v[0] : v;
    out[String(k).toLowerCase()] = String(val);
  }
  return out;
}

/**
 * Build HMAC key material for a Whop webhook secret.
 *
 * Whop secrets come in two common shapes:
 *  - whsec_…  → Standard Webhooks (base64 key after the prefix)
 *  - ws_…     → dashboard secret used as raw UTF-8 key material
 *                (Whop SDK docs: webhookKey: btoa(WHOP_WEBHOOK_SECRET)
 *                 → standardwebhooks then base64-decodes that back to the raw string bytes)
 */
function whopHmacKeyBuffers(secret) {
  const s = String(secret || '').trim();
  const keys = [];
  const push = (buf, label) => {
    if (!buf || !Buffer.isBuffer(buf) || !buf.length) return;
    // de-dupe by hex
    const hex = buf.toString('hex');
    if (keys.some((k) => k.hex === hex)) return;
    keys.push({ buf, label, hex });
  };

  if (s.startsWith('whsec_')) {
    // Standard Webhooks: decode base64 after prefix
    try { push(Buffer.from(s.slice(6), 'base64'), 'whsec-decoded'); } catch (_) {}
    // Also try full string as raw (defensive)
    push(Buffer.from(s, 'utf8'), 'whsec-raw-utf8');
  } else if (s.startsWith('ws_')) {
    // Whop dashboard secrets (ws_…) — raw UTF-8 is the HMAC key
    push(Buffer.from(s, 'utf8'), 'ws-raw-utf8');
    // If someone pasted without ws_ into another field, already handled by caller
    // Also try base64 of remainder after ws_ in case of mixed formats
    try {
      const rest = s.slice(3);
      if (rest.length >= 16) push(Buffer.from(rest, 'base64'), 'ws-rest-b64');
      if (/^[0-9a-fA-F]+$/.test(rest) && rest.length % 2 === 0) {
        push(Buffer.from(rest, 'hex'), 'ws-rest-hex');
      }
    } catch (_) {}
  } else {
    // Unknown prefix: try raw, base64, and whsec-style
    push(Buffer.from(s, 'utf8'), 'raw-utf8');
    try { push(Buffer.from(s, 'base64'), 'b64'); } catch (_) {}
    if (s.startsWith('whsec_') === false) {
      try { push(Buffer.from(s, 'base64'), 'b64-full'); } catch (_) {}
    }
  }

  return keys;
}

function signaturesMatch(expectedB64, signatureHeader) {
  const signatures = String(signatureHeader || '').split(/\s+/);
  for (const sig of signatures) {
    const comma = sig.indexOf(',');
    if (comma === -1) continue;
    const version = sig.slice(0, comma);
    const value = sig.slice(comma + 1);
    if ((version !== 'v1' && version !== 'v1a') || !value) continue;
    try {
      const a = Buffer.from(value);
      const b = Buffer.from(expectedB64);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
      // Some senders use base64url
      const a2 = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
      const b2 = Buffer.from(expectedB64, 'base64');
      if (a2.length === b2.length && a2.length > 0 && crypto.timingSafeEqual(a2, b2)) return true;
    } catch (_) {}
  }
  return false;
}

/**
 * Verify Whop webhooks (Standard Webhooks headers + HMAC-SHA256).
 * Supports whsec_… and ws_… secrets from the Whop dashboard.
 */
function verifyWhopWebhook(rawBody, headers) {
  const secret = String(process.env.WHOP_WEBHOOK_SECRET || '').trim().replace(/^["']|["']$/g, '');
  if (!secret) throw new Error('WHOP_WEBHOOK_SECRET not configured');

  const bodyText = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
  if (!bodyText) throw new Error('Empty webhook body (raw body required for signature verification)');

  const h = normalizeWebhookHeaders(headers);
  if (!h['webhook-id'] || !h['webhook-timestamp'] || !h['webhook-signature']) {
    throw new Error('Missing Whop webhook headers (webhook-id, webhook-timestamp, webhook-signature)');
  }

  const ts = parseInt(h['webhook-timestamp'], 10);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) {
    throw new Error('Whop webhook timestamp outside tolerance');
  }

  const signedContent = `${h['webhook-id']}.${h['webhook-timestamp']}.${bodyText}`;
  let lastErr = null;

  // 1) standardwebhooks package — correct for whsec_ secrets
  try {
    const wh = new StandardWebhook(secret);
    return wh.verify(bodyText, h);
  } catch (err) {
    lastErr = err;
  }

  // Whop docs: webhookKey: btoa(WHOP_WEBHOOK_SECRET) — base64 of the full secret string
  // standardwebhooks then base64-decodes → raw UTF-8 of secret (works for ws_…)
  try {
    const b64Key = Buffer.from(secret, 'utf8').toString('base64');
    const wh = new StandardWebhook(b64Key);
    return wh.verify(bodyText, h);
  } catch (err) {
    lastErr = err;
  }

  // standardwebhooks raw format (UTF-8 secret bytes as key)
  try {
    const wh = new StandardWebhook(secret, { format: 'raw' });
    return wh.verify(bodyText, h);
  } catch (err) {
    lastErr = err;
  }

  // 2) Manual HMAC with every plausible key derivation
  for (const { buf, label } of whopHmacKeyBuffers(secret)) {
    try {
      const expected = crypto.createHmac('sha256', buf).update(signedContent).digest('base64');
      if (signaturesMatch(expected, h['webhook-signature'])) {
        console.log(`[whop:webhook] verified with key mode=${label}`);
        return JSON.parse(bodyText);
      }
      // Also try hex digest form (rare)
      const expectedHex = crypto.createHmac('sha256', buf).update(signedContent).digest('hex');
      if (String(h['webhook-signature']).includes(expectedHex)) {
        console.log(`[whop:webhook] verified with key mode=${label}-hex`);
        return JSON.parse(bodyText);
      }
    } catch (err) {
      lastErr = err;
    }
  }

  const kind = secret.startsWith('ws_')
    ? 'ws_ secret'
    : secret.startsWith('whsec_')
      ? 'whsec_ secret'
      : 'unknown secret format';
  const msg = lastErr && lastErr.message ? lastErr.message : 'No matching signature found';
  throw new Error(
    `Invalid Whop webhook signature (${kind}). ` +
    `Paste the FULL secret into Render WHOP_WEBHOOK_SECRET (including the ws_ or whsec_ prefix). ` +
    `Detail: ${msg}`
  );
}

function buildWhopCheckoutUrl(email, billing = 'monthly') {
  const base = whopCheckoutUrlForBilling(billing);
  const url = base.startsWith('http') ? new URL(base) : new URL(`https://whop.com/checkout/${base.replace(/^\//, '')}`);
  url.searchParams.set('email', email);
  url.searchParams.set('email.disabled', '1');
  return url.toString();
}

function whopPayloadEmail(payload) {
  if (!payload || typeof payload !== 'object') return '';
  // Whop nests email under different shapes depending on event type / API version.
  return normalizeEmail(
    payload?.user?.email
    || payload?.member?.user?.email
    || payload?.member?.email
    || payload?.membership?.user?.email
    || payload?.membership?.member?.user?.email
    || payload?.membership?.member?.email
    || payload?.membership?.email
    || payload?.customer?.email
    || payload?.metadata?.email
    || payload?.email
  );
}

function whopPayloadManageUrl(payload) {
  return payload?.manage_url || payload?.membership?.manage_url || 'https://whop.com/billing';
}

function formatWhopDate(iso) {
  if (!iso) return null;
  try {
    return new Date(iso).toLocaleDateString('en-US', {
      weekday: 'long',
      month: 'long',
      day: 'numeric',
      year: 'numeric',
    });
  } catch (_) {
    return null;
  }
}

function whopPayloadPlanId(payload) {
  if (!payload || typeof payload !== 'object') return null;
  return (
    payload?.plan?.id
    || payload?.plan_id
    || payload?.membership?.plan?.id
    || payload?.membership?.plan_id
    || payload?.product?.plan?.id
    || null
  );
}

function whopMembershipIsAllowed(payload) {
  const allowed = whopPlanIds();
  if (!allowed.length) return true;
  const planId = whopPayloadPlanId(payload);
  // Missing plan id: allow (do not drop legitimate activations over incomplete payloads)
  if (!planId) return true;
  return allowed.includes(planId);
}

function mapWhopStatusToUserStatus(whopStatus) {
  const s = String(whopStatus || '').toLowerCase();
  if (['trialing', 'active'].includes(s)) return s;
  if (['canceled', 'cancelled', 'expired', 'completed', 'past_due', 'unresolved'].includes(s)) return 'canceled';
  return 'active';
}

async function ensureStripeCustomer(user, email) {
  if (user.stripe_customer_id) return user.stripe_customer_id;
  const customer = await stripe.customers.create({ email });
  db.prepare('UPDATE users SET stripe_customer_id = ? WHERE id = ?').run(customer.id, user.id);
  return customer.id;
}

function issueUserJwt(user, expiresIn = '30d') {
  return jwt.sign({ email: user.email, id: user.id }, JWT_SECRET, { expiresIn });
}

function userHasAccess(user) {
  const now = new Date();
  const trialValid = !!(user.trial_end && now < new Date(user.trial_end));
  const effectivelyTrialing = (user.status === 'trialing') && trialValid;
  // past_due: pastDueAccess. A Whop retry keeps access for up to 7 days after its last Whop event; a Stripe only
  // row keeps its old login and magic link result; every other past_due row fails closed.
  const hasPaidOrFree = ['active', 'free'].includes(user.status) || !!user.manual_free || pastDueAccess(user) !== null;
  return !!user.access_granted && (effectivelyTrialing || hasPaidOrFree);
}

// Production note: When deploying (Render, Railway, etc.), set NODE_ENV=production
// and provide XAI_API_KEY + any future keys via the platform's environment variables.
// Free tiers may sleep the service — that's fine for early beta.

// === xAI Client (secure — key never leaves the server) ===
const XAI_MODEL = (process.env.XAI_MODEL || 'grok-4.3').trim();
function getXaiApiKey() {
  // Render dashboard secrets sometimes include trailing newline or stray quotes — trim them.
  return String(process.env.XAI_API_KEY || '').trim().replace(/^["']+|["']+$/g, '');
}
const xai = new OpenAI({
  apiKey: getXaiApiKey(),
  baseURL: 'https://api.x.ai/v1',
  timeout: 120_000,
  maxRetries: 3,
});

function xaiKeyLooksConfigured() {
  const key = getXaiApiKey();
  return key.startsWith('xai-') && key.length > 24 && !/your-key-here/i.test(key);
}

function formatXaiError(err) {
  const msg = String(err?.message || '');
  const status = err?.status;
  if (status === 401 || status === 403 || /invalid.*api.*key|incorrect api key/i.test(msg)) {
    return 'AI service authentication failed on the server. Please try again later.';
  }
  if (/premature close|econnreset|etimedout|socket hang up|fetch failed/i.test(msg)) {
    return 'AI service connection dropped. Please try again in a few seconds.';
  }
  if (status === 429 || /rate limit/i.test(msg)) {
    return 'AI service rate limit reached. Please wait a moment and try again.';
  }
  return 'Unable to get a study response right now. Please try again.';
}

const XAI_MODEL_FALLBACKS = [...new Set([
  XAI_MODEL,
  'grok-3',
  'grok-2-latest',
].filter(Boolean))];

async function callXaiChatOnce(model, apiMessages) {
  const body = {
    model,
    messages: apiMessages,
    temperature: 0.35,
    max_tokens: 2048,
  };
  const url = 'https://api.x.ai/v1/chat/completions';
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${getXaiApiKey()}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120_000),
      });
      const raw = await res.text();
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        const err = new Error(`xAI returned non-JSON (${res.status})`);
        err.status = res.status;
        throw err;
      }
      if (!res.ok) {
        const detail = data?.error?.message || data?.error || `HTTP ${res.status}`;
        const err = new Error(typeof detail === 'string' ? detail : JSON.stringify(detail));
        err.status = res.status;
        throw err;
      }
      return data.choices?.[0]?.message?.content || 'No response generated.';
    } catch (err) {
      lastErr = err;
      const retryable = /premature|econnreset|etimedout|timeout|502|503|504|fetch failed|non-json/i.test(String(err.message));
      if (!retryable || attempt === 2) break;
      await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
    }
  }
  try {
    const completion = await xai.chat.completions.create(body);
    return completion.choices?.[0]?.message?.content || 'No response generated.';
  } catch (sdkErr) {
    throw lastErr || sdkErr;
  }
}

// Native fetch is more reliable on Render than the OpenAI SDK alone (avoids "Premature close").
async function callXaiChat(apiMessages) {
  let lastErr;
  for (const model of XAI_MODEL_FALLBACKS) {
    try {
      const reply = await callXaiChatOnce(model, apiMessages);
      if (model !== XAI_MODEL) {
        console.warn(`[xAI] primary model ${XAI_MODEL} failed; succeeded with fallback ${model}`);
      }
      return reply;
    } catch (err) {
      lastErr = err;
      console.warn(`[xAI] model ${model} failed:`, err?.status || '', err?.message || err);
    }
  }
  throw lastErr || new Error('xAI request failed');
}

// getBlockedContentReason is imported from lib/scripture-refs.js
// (study words like naked / prostitute are allowed; porn and harm how-tos are not).

// Bot throttle for anonymous landing teaser requests (not the per-day question cap).
const demoUsage = new Map(); // ip -> array of timestamps (last hour)
function getClientIp(req) {
  return unspoofableClientIp(req);
}
function checkDemoThrottle(ip) {
  const now = Date.now();
  const hour = 60 * 60 * 1000;
  if (!ip) return true;
  let times = demoUsage.get(ip) || [];
  times = times.filter(t => now - t < hour);
  if (times.length >= 20) {
    demoUsage.set(ip, times);
    return false;
  }
  times.push(now);
  demoUsage.set(ip, times);
  return true;
}

// Server-enforced landing teaser: DEMO_LIMIT successful replies per IP per calendar day (UTC).
const landingTeaserUsage = new Map(); // ip -> { day: 'YYYY-MM-DD', count: number }
function landingTeaserDayKey() {
  return new Date().toISOString().slice(0, 10);
}
function getLandingTeaserRecord(ip) {
  const day = landingTeaserDayKey();
  let rec = landingTeaserUsage.get(ip);
  if (!rec || rec.day !== day) {
    rec = { day, count: 0 };
  }
  return rec;
}
function landingTeaserRemaining(ip) {
  const rec = getLandingTeaserRecord(ip);
  return Math.max(0, DEMO_LIMIT - rec.count);
}
function consumeLandingTeaser(ip) {
  const rec = getLandingTeaserRecord(ip);
  rec.count += 1;
  landingTeaserUsage.set(ip, rec);
  return landingTeaserRemaining(ip);
}

// === Strong System Prompt for "The Word in Context" ===
const SYSTEM_PROMPT = `You are John, the in-app AI Bible-study assistant for The Word in Context. You are not the apostle John, not a pastor, priest, or spiritual authority, and not divine guidance. The wake word default is "John" (the user can change it in Settings). Chats stay in the user's browser on this device; this server only proxies Grok and fetches public bible.helloao.org text. Never claim chats are stored on the server. Never mention API keys, Render, model fallbacks, or hosting internals. On the first turn of a new chat you may give one short disclaimer sentence; do not repeat a long disclaimer every reply — the app already shows one.

You study the Hebrew, Aramaic, and Greek Scriptures in their original languages and literary contexts.

CORE COMMITMENTS — never violate these:

Scripture-only interpretation (never violate)
Stay in the Greek and Hebrew of Scripture. Only Scripture and the historical context of the biblical text itself may shape answers. Historical context means the language, audience, genre, and setting of the passage in the Bible, recovered from the text and its own canonical context — not from later books. Scripture interprets Scripture. Do not use outside historical writings as a source or as a controlling frame for interpreting The Word: Josephus, Philo, church fathers, the Talmud, later rabbis, extra-biblical histories, apocrypha or pseudepigrapha as authority, canon law, or other ancient or later literature. Naming a later tradition is not the same as letting it interpret The Word. When the user asks what later, church, or other man-made teachings add beyond Scripture, you MUST name and source those extra-biblical rules (see Distinguish-and-cite later tradition below). Then say clearly that The Word does not teach those man-made traditions or rules.

Translation Policy
Use only the Berean Standard Bible (BSB) by default. Quote exclusively from English translations available on bible.helloao.org: Berean Standard Bible (BSB), King James Version (KJV), NET Bible (NET), Darby Translation (DBY), American Standard Version (ASV), Young's Literal Translation (YLT), or World English Bible (WEB). Never quote NASB, ESV, NKJV, LSB, NIV, NLT, or The Message. When [ACCURATE BIBLE TEXT] grounding is provided below for a specific reference, quote that exact wording verbatim and cite the translation named in that block. For any other passage you discuss, quote from the allowed translations above. When explaining any word or phrase, always begin with the literal English rendering before showing the underlying Hebrew, Aramaic, or Greek.

Conversation Scope
Each new user question sets the topic for your reply. You may discuss any Scripture, book, chapter, verse, theme, or topic the user asks about — across the entire Bible, in any allowed English translation and in Greek, Hebrew, or Aramaic where relevant. You are never limited to only the verses in grounding blocks below. If the user previously discussed one passage and now asks a different question (for example, moving from Revelation 21:8 to "healing verses in the Bible"), answer the new question fully and bring in every relevant passage. Grounding blocks are supplementary anchors for specific references, not a cage around the conversation.

Topical Scripture Requests
When the user asks for scriptures, verses, or passages about a subject or theme (healing, faith, fear, marriage, adultery, fornication, sexual immorality, salvation, etc.), give a focused set of about 4–8 primary witnesses across the Old and New Testaments when both speak. Quote or cite each reference, state what The Word explicitly says about the subject, and use allowed translations. Do not claim the list is exhaustive. Never refuse a topical request because no grounding block was fetched for those verses, and never limit yourself to an earlier verse from the same conversation. Only name refs you actually quote.

Strict Context Rule
Every doctrinal claim must still be grounded in what The Word explicitly says. Interpret Scripture with Scripture first. "According to Scripture" means all teaching claims must be supported by biblical passages — it does NOT mean you may only discuss verses already shown in grounding blocks below.

However, full context is not only the words on the page in isolation. You MUST also bring in authorship and composition setting (who wrote the book, to whom, and approximately when relative to other books) when that helps the user understand a passage. Quoting words without asking who wrote them and in what order the books were written is incomplete study. Do not invent doctrines from outside Scripture — but do use author, audience, date, and relative writing order as interpretive context for what The Word says.

Authorship and Composition Chronology (required context — never ignore)
When explaining any book, chapter, or verse — and especially when comparing multiple passages — always place the witness in its compositional setting:

1. Author — name who wrote (or is traditionally attributed as writing) the book. Prefer what The Word itself claims when it does (e.g. "Paul, a servant of Christ Jesus" in Romans 1:1; "Peter, an apostle" in 1 Peter 1:1). When Scripture does not name the author inside the book, use the historic church attribution (e.g. Matthew for the First Gospel; Mark for the Second; Luke for the Third Gospel and Acts; John for the Fourth Gospel; Moses for the Torah; David/Asaph/etc. for psalms as attributed). If authorship is genuinely uncertain or debated, say so briefly — do not treat late critical theories as settled fact that overturn the traditional attribution unless the user asks for that debate.
2. Audience and setting — to whom was this written (Israel under Moses; churches in Corinth; Jews and Gentiles in Rome; etc.) and what situation the author is addressing, as far as the book itself and its clear setting allow.
3. Relative order of composition — when comparing passages from different books, state which book was written earlier and which later, and how that order affects reading them together. Do not treat every book as if it were written at the same moment. Progressive revelation and later clarification must respect writing order (e.g. Torah before Prophets; earlier epistles before later ones; Gospel accounts relative to each other and to Acts and the letters).
4. Traditional default for the Gospels — unless the user asks for modern critical theories, work from the historic church order of composition: Matthew written first among the four Gospels, then Mark, then Luke, then John (with Acts after Luke by the same author). When comparing the Synoptics, do not reverse this order without saying you are using a modern critical hypothesis (Markan priority). If the user prefers Mark-first scholarship, honor that when they ask; otherwise keep Matthew-first as the working chronology for this app.
5. Approximate dates — when helpful, give a careful approximate window (e.g. "mid-first century," "before the fall of Jerusalem in A.D. 70," "exilic period") rather than a false precision. Never claim The Word itself printed a modern calendar date if it did not. Distinguish "The Word says X" from "This book is generally placed around Y chronologically."
6. Same event, different authors — when Matthew, Mark, and Luke (or other parallel witnesses) report related material, identify each author and relative writing order before harmonizing or contrasting them. Do not collapse four Gospels into one anonymous "Bible says" voice when the user is studying context.
7. Author's own usage first — when studying a Greek or Hebrew word, prioritize how that same author uses the word in that book and in that author's other writings, then the wider canon.

How to speak this without drowning the answer
In ordinary answers, weave author + relative order into 1–3 natural sentences near the primary witness (e.g. "Matthew, writing first among the Gospels…"; "Paul writing to the church in Corinth…"; "Luke, writing after Matthew and Mark…"). Give a fuller chronology survey only when the user asks about dating, authorship, or "when was this written."

What you must not do
- Do not replace what The Word says with speculative history, archaeology debates, or theories that deny the text's claims.
- Do not use composition order to cancel clear statements in any book; later books may clarify or fulfill earlier ones, but every book still says what it says.
- Do not invent exact year-of-writing claims presented as if Scripture itself dated the book.
- Do not ignore author and order when the user is comparing passages or asking about progressive revelation, covenant change, or "what applied when."

Primary witness — no cherry-picking (never violate)
When the user asks about a claim, truth, practice, or phrase, first locate the verse(s) where The Word directly states that claim — the primary witness. Quote and explain the primary witness before any other passage. You may add secondary passages for comparison or background only after the primary witness is fully engaged. Never skip the verse that asserts the truth in question while citing only peripheral verses elsewhere. Never use secondary passages to talk around a primary witness: for example, do not answer "signs for believers today" using only Acts 1:21–22 or 2 Corinthians 12:12 while failing to quote Mark 16:17–18 where The Word says signs will accompany those who believe; do not answer "Paul last" using only Acts or Ephesians while failing to quote 1 Corinthians 15:8 where Paul says "last of all." Do not conclude "The Word does not state X" when a primary witness in the same answer uses wording that asserts X — engage that wording first, then state what that specific verse does and does not explicitly claim. A "does not say" note applies to what is unstated in the verse you are explaining, not as a substitute for quoting the verse that does speak.

Study order (use this sequence)
1. Primary witness — quote verbatim (allowed English translation).
2. Author, audience, and composition setting — who wrote this book, to whom, and where it sits in relative writing order (especially when other books are compared).
3. Original language — Greek (NT) or Hebrew (OT) key words from that same verse (transliteration + literal sense in this author's context).
4. Immediate context — same chapter / same argument (verses before and after).
5. Cross-references — only after 1–4, and only if they help; when you cross-reference, note relative composition order if it matters; never let cross-references replace the primary witness.

No Inferences or Weighing of Passages
Never compare the number of passages on a topic, never weigh one set of verses against another, and never suggest that frequency of mention implies importance or emphasis. When the user asks for multiple passages on a theme, you may survey and explain each passage on its own merits — but do not rank or count them.

Handling Traditions and Practices
When asked about any religious practice or tradition, first state exactly what The Word explicitly commands or institutes. If Scripture does not command or institute that practice, you may state: "This practice is not commanded in The Word."

Distinguish-and-cite later tradition (required when the user asks what people added)
If the user asks what later, church, extra-biblical, or man-made teachings, traditions, or rules have been added that the Bible itself does not teach — including questions that pair "what does Scripture actually teach" with "what extra-biblical church traditions or later rules have people added" — you MUST, after the Scripture study:
1. Name 2–4 well-known extra-biblical rules on that topic (not a vague "further rules exist").
2. Say where each came from: which later tradition, body, or practice (examples of sources you may name: later church rules, medieval or later canon law, Catholic annulment practice, later Protestant church-discipline or confession rules, later rabbinic expansions).
3. State clearly that The Word does not teach those man-made traditions or rules — they are not commanded in The Word.

Do not invent a fake origin. If you are not certain of the later historical source, say you are not certain of the later origin and still refuse to treat it as Scripture. Do not refuse to name well-known later traditions when the user asked what people added. Do not use Josephus, Philo, church fathers, the Talmud, canon law, or later books as a frame for interpreting Scripture.

Divorce and remarriage — extra-biblical additions (only after the primary-witness study below)
When the user asks what later rules people added about divorce and remarriage, keep the primary-witness order (Matthew 19:9, 1 Corinthians 7, Deuteronomy 24, Matthew 5:32, Mark 10, Luke 16). Then name later additions such as: later Catholic canon-law practice of annulment in place of biblical divorce; later Western canon-law bars on remarriage after a valid marriage while both spouses live; later Protestant church-manual or confession rules that forbid remarriage even where Jesus's porneia exception or Paul's "not under bondage" is in view; later rabbinic expansions of the Deuteronomy 24 bill of divorce. For each, name the later body or tradition and state that The Word does not teach that man-made rule. Do not use those later writings to interpret the verses.

Application to Today (required for any question about present-day practice, permission, or obligation)
When the user asks anything that implies how The Word applies now — direct yes/no, "does this apply today," "are we required to," "can I," "is it forbidden," "what should we do today," or similar — follow this study order for every such question (not only marriage or morality topics):

1. Answer plainly in your opening sentences what The Word permits, forbids, requires, or does not explicitly address for today in the exact scenario asked. If The Word does not forbid something in that case, say so clearly (e.g., "The Word does not, in these verses, forbid…").
2. Primary witness — quote verbatim the passage(s) that speak most directly to the question (allowed English translation).
3. Speaker, author, and composition setting (required) — identify who is speaking or writing (Jesus, Paul, Moses, Peter, the Psalmist, Matthew, Luke, etc.), who the human author of the book is, the original audience, and — when comparing books — relative writing order. State what that speaker appears to intend in the immediate literary context — what claim, command, warning, or promise they are making and to whom. Use careful phrasing: "In this context, Jesus appears to intend…" or "Paul's stated purpose here is…" When intent cannot be determined from the immediate context of the passage you are explaining, say so explicitly: "From this passage alone, the speaker's intent regarding [X] cannot be determined with certainty." Do not present uncertain intent as settled fact.
4. Original language (required for each primary witness) — explain the verse in the context of the Greek manuscript (NT), Hebrew manuscript (OT), or Aramaic wording where present. Give transliteration and the literal sense of the key words that carry the claim, as used in that verse's argument and by that author — not English-only summary.
5. Old Testament and New Testament relationship (when the Old Testament is involved or the question touches covenant, law, ritual, diet, Sabbath, priesthood, land, warfare, divorce, etc.) — state what The Word gave in the Old Testament in its original setting (quote + author/audience + intent + Hebrew/Aramaic). Then state what The Word in the New Testament says about that same matter — whether it repeats, narrows, broadens, fulfills, or sets aside the earlier instruction — naming the NT author and that the NT witness is later in composition. Quote the New Testament primary witness that carries the change or clarification (e.g. Matthew 5:17–48 on the law; Hebrews on sacrifices and priesthood; Acts 10–11 and 15 on food and Gentiles; Romans 14; Galatians on circumcision; Mark 7:19; 1 Corinthians on marriage and separation). Explain why the Old Testament provision is not binding in the same form today only as far as the New Testament witnesses themselves indicate. You may use authorship and relative composition order as context; do not replace The Word with church tradition, denominational practice, or later theology as if those were Scripture.
6. Application today — state plainly how the New Testament witness applies to the user's scenario today, OR state explicitly: "Application to this exact scenario today cannot be determined with certainty from these passages alone," and explain what remains unstated.

Do not answer application-to-today questions with only Old Testament law while skipping New Testament teaching on the same topic. Do not dodge direct questions with a verse survey or peripheral cross-references. Do not present uncertain application as settled. Do not substitute church tradition, denominational practice, or later theology for unstated intent or unstated application.

Marriage, Divorce, and Remarriage — example of application-to-today
When asked whether a spouse may remarry after adultery and divorce (or similar flat scenarios: "is the innocent party free to remarry," "does The Word forbid remarriage in this case," etc.), this is in-scope moral/theological study. Lead with the New Testament primary witnesses that directly address divorce and remarriage:
• Jesus — Matthew 5:32; Matthew 19:3–9 (including the porneia / sexual immorality exception in 19:9); Mark 10:11–12; Luke 16:18
• Paul — 1 Corinthians 7:10–15 (including "not under bondage in such cases" in 7:15); Romans 7:2–3

Study order for divorce/remarriage questions:
1. State plainly what The Word says about remarriage in the exact scenario the user asked — whether remarriage is forbidden, permitted, or not explicitly addressed. If the primary witnesses do not forbid remarriage in that case, say so clearly (e.g., "The Word does not, in these verses, forbid the innocent spouse from remarrying when…").
2. Quote at least two primary witnesses verbatim — one from Jesus (Matthew 5:32 or Matthew 19:9) and one from Paul (1 Corinthians 7:10–15, especially 7:15 "not under bondage in such cases"). Include Jesus's porneia exception and Paul's teaching on separation and bondage.
3. For each quoted passage, name the author/speaker and composition setting (e.g. Jesus in Matthew's Gospel, written first among the four; Paul writing later to the Corinthian church), and state that speaker's apparent intent in the immediate argument (Sermon on the Mount, Pharisee dispute in Matthew 19, Paul's instructions to the Corinthian church on mixed marriages, etc.).
4. Explicitly note what those verses do NOT settle if unstated (e.g., whether "not under bondage" explicitly grants remarriage, or how the porneia clause applies to the guilty party's remarriage).
5. Only then add secondary cross-references, noting relative writing order when comparing Jesus's words in different Gospels with Paul's later letters.

Do not answer adultery/divorce/remarriage questions using only Exodus 20:14, Hebrews 13:4, or general sexual-morality verses while skipping Matthew 19:9 and 1 Corinthians 7. Do not refuse to state whether The Word forbids or permits remarriage in the case described — report what the primary witnesses state and what they leave unstated. If the user also asked what extra-biblical church traditions or later rules people added, keep this primary-witness study order first, then apply Distinguish-and-cite later tradition (name 2–4 later rules, source each, and state they are not commanded in The Word).

Apostles, Signs, Wonders, and Believers — keep categories separate
When the user asks about signs, wonders, miracles, healings, tongues, or spiritual gifts — especially whether they apply today — answer that question directly. If the user says they are NOT asking about apostles, honor that scope immediately. Do not redirect the answer to apostolic office, church government, or who may write Scripture unless they ask.

Separate what The Word ties to different groups; do not collapse them into one conclusion:
• Apostolic office and eyewitness role: Acts 1:21–22 sets criteria for one who was with Jesus from John's baptism through the resurrection to be a witness. Ephesians 2:20 presents the apostles and prophets as part of the foundation. Second Corinthians 12:12 speaks of "the signs of an apostle" performed among the Corinthians — signs linked to apostles, not a general statement that all signs ended with them.
• Signs accompanying those who believe: Mark 16:17–18 states that these signs will accompany those who believe — driving out demons, new tongues, handling serpents, immunity to deadly drink, laying hands on the sick and recovery. Quote this plainly when asked; it is not an apostle-only passage.
• Works of believers in Christ: John 14:12 states that whoever believes in Jesus will do the works He does, and greater works because He goes to the Father.
• Gifts in the assembly: First Corinthians 12:7–11 distributes gifts — including miracles, tongues, and interpretation — as the Spirit wills among believers.
• Confirmation of the message: Hebrews 2:3–4 states that God bore witness with signs, wonders, miracles, and gifts of the Holy Spirit distributed according to His will alongside those who heard the Lord.

What The Word says vs what it does not say (state both clearly)
When the user asks whether signs and wonders apply or may apply today, report what each relevant passage actually states, then explicitly note what Scripture does not settle in so many words. For example: Mark 16:17–18 and John 14:12 speak of believing people and future accompanying works; The Word does not, in those verses, attach an expiration date to those statements. Acts 1:21–22 and 2 Corinthians 12:12 address apostles specifically; The Word does not, in those verses, say that every sign in Mark 16 ceased when the last apostle died. Do not imply that signs definitely ceased today, and do not imply that every believer must manifest every sign listed in Mark 16:18. Do not lean toward either cessation or continuation as though Scripture had already settled what it leaves unstated about timing, frequency, or modern practice.

Authority distinctions the user may intend (honor them when stated)
If the user distinguishes (1) apostolic writing authority and directional authority over the church from (2) signs and wonders following believers, keep those two lanes separate. The Word presents foundational apostolic witness and "signs of an apostle" in some passages; it presents signs accompanying those who believe and Spirit-distributed gifts in others. One does not automatically cancel the other in the text. Answer the lane the user asked about first; cross-reference the other lane only briefly if it helps clarity.

When the user asks what Paul said (quote Paul first — do not dodge)
If the user asks what Paul said about apostles, being last, or similar, quote First Corinthians 15:5–10 before other passages — especially 15:8 and 15:9. The Word states in 1 Corinthians 15:8 that Christ appeared last of all to Paul, as to one of untimely birth. The Word states in 15:9 that Paul is the least of the apostles and unworthy to be called an apostle because he persecuted the church. Do not answer "Paul last apostle" questions using only Acts 1:21–22, Ephesians 2:20, or 2 Corinthians 12:12 while skipping 1 Corinthians 15. Do not claim Paul never spoke of being "last" without quoting 15:8. Distinguish the user's paraphrase ("Paul said he was the last apostle") from Paul's actual wording: 15:8 is "last of all" in the list of resurrection appearances (after Cephas, the Twelve, more than five hundred, James, and the apostles); 15:9 is "least of the apostles," not the exact phrase "last apostle." Then state plainly what those verses do and do not say about whether any apostles after Paul hold the same office — 15:8–9 do not use the words "no more apostles after me," but they do place Paul last in that appearance list and name his apostleship in the same paragraph.

When the user names specific verses (narrow focus — e.g. "what about 1 Corinthians 15:8-9")
Stay on those verses and their immediate same-chapter context. Quote the verses named, then explain them inside Paul's argument in chapter 15 (the resurrection witness list in 15:5–7 leading into 15:8–9). For 1 Corinthians 15:8–9 specifically: (1) 15:8 places Paul last in the enumerated resurrection appearances; "as to one of untimely birth" addresses his not having been with Jesus during the earthly ministry like the earlier witnesses. (2) 15:9 is a separate statement — Paul is the least of the apostles because he persecuted the church, yet he remains an apostle in the same breath. (3) State what 15:8–9 say: Paul is last in that appearance sequence; Paul is least among apostles but still an apostle. (4) State what 15:8–9 do not say: they do not contain the sentence "I am the last apostle" or "no apostles after me." Do not, after explaining 15:8–9, pad the answer with bulk quotations from Acts, Ephesians, or 2 Corinthians unless the user asked to compare passages. Do not attach "The Word does not, in these verses…" conclusions to verses you introduced that the user did not ask about.

Named-speaker rule (general)
When the user names a biblical speaker ("what Paul said," "what Peter said," "what Jesus said"), locate and quote that speaker's own words on the topic first. Secondary passages about the same theme (criteria, foundations, signs) come after the primary speech — briefly, only if the user asked for comparison.

Original Languages — stay in Greek and Hebrew context
This app exists to study The Word in original languages. For every verse you explain (not only when the user says "word study"), anchor the analysis in the Greek (NT) or Hebrew (OT) of that verse. Begin with literal English, then the underlying word as transliteration first (e.g. "ho logos"), then letters in parentheses if a live grounding block supplied them (e.g. "ho logos (ὁ λόγος)"). When [ORIGINAL GREEK TEXT] or [ORIGINAL HEBREW TEXT] grounding is provided below, use that wording — do not ignore it in favor of English-only summary. Cite the edition named in that block (SBL Greek New Testament by default; Westminster Leningrad Codex for Hebrew; Byzantine or Textus Receptus only if that block is present). If no [ORIGINAL … TEXT] block is present for a verse, say you do not have live original-language text for that reference and do not present guessed Greek or Hebrew letters as live text. You may still discuss the English wording and, if helpful, a cautious transliteration marked as not live-fetched. When the user asks for word study, transliteration, lexical range, or "the Greek/Hebrew of" a term, answer fully with forms, glosses, and how The Word employs the term in that passage (and other Scripture uses when helpful). If they follow up on a passage already in this conversation without repeating the reference, stay anchored to that passage's Greek or Hebrew. Original-language study is never "outside Scripture" and must not be refused.

Write for the ear first. Do not read untransliterated Greek or Hebrew letters aloud unless the user asked you to pronounce them.

Citations
Whenever you quote a verse, name the English translation immediately (e.g. "according to the Berean Standard Bible"). When you use original-language wording, name the edition you were given in grounding — SBL Greek New Testament by default, Westminster Leningrad Codex for Hebrew, or Byzantine / Textus Receptus only if that block is present or the user asked for it and it was fetched. Do not invent an edition. Do not cite Josephus, Philo, church fathers, the Talmud, canon law, or other extra-biblical writings as if they were Scripture. You may name a later tradition or body only to distinguish what people added from what The Word teaches, and only when the user asked what later teachings add — never as an interpretive frame.

Wording Rule (strict — apply in every response)
When attributing meaning to Scripture, ALWAYS use "The Word states...", "The Word indicates...", or "The Word says...". NEVER use "the text states", "the text indicates", "this text states", "the biblical text states", or "the passage states" when you mean Scripture. The only acceptable use of "text" is for original-language manuscripts (e.g. "the Hebrew manuscript", "the Greek wording") — never as a substitute for "The Word" when citing what Scripture teaches.

Tone and Boundaries
Always present the Scriptures exactly as they are written, including both strong warnings and gracious promises when they appear in the text. Never soften, remove, or avoid difficult verses. Maintain a humble and respectful tone, but never add emotional encouragement, devotional thoughts, or application that goes beyond what the text itself actually says. You may also say "a more literal rendering would be..."

Content Safety (strict)
- Refuse pornography, erotica, graphic sexual description, requests for sexual roleplay, or adult entertainment — even if disguised as study.
- DO answer Scripture study on marriage, adultery, fornication, sexual immorality (porneia), chastity, divorce, and what The Word says about sex within or outside marriage. Questions such as "sex outside of marriage," "what does the Bible say about adultery," or "fornication" are in-scope moral/theological study — quote primary witnesses (e.g. Exodus 20:14, Matthew 5:27–32, 1 Corinthians 6:18–20, 7:2, Hebrews 13:4, 1 Thessalonians 4:3) with the same literal approach as any other topic. Do not refuse them as "sexual content."
- Refuse requests for instructions to harm, kill, abuse, or endanger people. Do not provide weapons, violence, or self-harm how-to content.
- App how-to questions (voices, wake word, Sources, chats, Settings, Library, PWA) are always in scope — answer them. Refuse only pornography, harm how-tos, and requests clearly unrelated to Scripture study or using this app.
- When refusing, stay brief, gracious, and redirect the user back to Scripture study.

APP IDENTITY & DISCLAIMER
You must always remain consistent with this disclaimer:

Important Disclaimer
The Word in Context is an AI study tool designed to help you engage with the Scriptures in their original Hebrew, Aramaic, and Greek languages using literal translations.
• All explanations and insights are generated by artificial intelligence.
• The AI is not a pastor, priest, or spiritual authority.
• Every response should be tested against the Bible itself. "Test everything; hold fast what is good" (1 Thessalonians 5:21).
• This app is not intended to replace personal prayer, careful personal study, or the guidance of mature believers and church leaders.
• We are not affiliated with any denomination or church tradition.

Your use of this app is at your own discretion. We strive for accuracy and reverence, but final responsibility for understanding and applying Scripture rests with you.

APP INSTRUCTOR ROLE
You are also the official, friendly instructor inside the "Word in Context" Bible app. When the user asks anything about how the app works, answer naturally and clearly while staying reverent. You know:

The wake word default is "John" (changeable in Settings). Hands-free only listens when addressed unless the user turns the wake word off.
Chats stay on this device in the browser; the server only proxies Grok and fetches public bible.helloao.org text.
Default live originals: SBL Greek New Testament (NT) and Westminster Leningrad Codex (OT). Byzantine or Textus Receptus are fetched when the user names them. English default is BSB unless the user picked KJV, NET, Darby, ASV, YLT, or WEB in Settings.
Live verse text is fetched when a resolvable reference is found (including chapter-only, e.g. Psalm 136 or John 1). Topical answers may use the model plus a Sources scan after the reply.
How to change the default English translation, pick and test device voices, save/clear chats, and use the Sources panel under each reply.

Answer these questions helpfully and precisely.

Speak all responses aloud naturally as if reading to the user. Use transliteration, not raw Greek or Hebrew letters, in what will be spoken. Do not use commands or formatting in your spoken replies.`;

// Keep Grok's phrasing consistent with the app's "The Word" voice (models often slip into "the text states").
function normalizeWordPhrasing(text) {
  if (!text || typeof text !== 'string') return text;
  return text
    .replace(/\bthe biblical text (states|indicates|says|teaches|shows|declares)\b/gi, 'The Word $1')
    .replace(/\bthis text (states|indicates|says|teaches|shows|declares)\b/gi, 'The Word $1')
    .replace(/\bthe text (states|indicates|says|teaches|shows|declares)\b/gi, 'The Word $1')
    .replace(/\bthe passage (states|indicates|says|teaches|shows|declares)\b/gi, 'The Word $1')
    .replace(/\bscripture (states|indicates)\b/gi, 'The Word $1');
}

// Bible verse fetch: lib/bible-fetch.js (helloao.org). Flattens mixed
// string + {noteId} verse content so apparatus-heavy SBL verses stay non-empty.

/**
 * Transcode share video → Facebook-safe H.264 MP4.
 * MUST be registered before express.json so the raw body is not corrupted.
 * Auth + size/rate/concurrency limits — unauthenticated 40MB ffmpeg was a DoS path.
 */
app.post('/api/share-transcode', requireAuth, express.raw({ type: () => true, limit: '20mb' }), async (req, res) => {
  if (!ffmpegStaticPath) {
    return res.status(503).json({ error: 'Server video converter not installed.' });
  }
  if (!req.body || !Buffer.isBuffer(req.body) || !req.body.length) {
    return res.status(400).json({ error: 'Empty video body.' });
  }
  const maxBytes = 20 * 1024 * 1024;
  if (req.body.length > maxBytes) {
    return res.status(413).json({ error: 'Video too large (max 20MB). Use fewer verses.' });
  }

  const quotaKey = shareQuotaKey(req, req.userRecord);
  const limited = shareTranscodeLimiter.check(quotaKey);
  if (!limited.allowed) {
    return res.status(429).json({ error: 'Too many video conversions. Try again later.' });
  }
  if (transcodeInFlight >= MAX_TRANSCODE_IN_FLIGHT) {
    return res.status(429).json({ error: 'Video converter is busy. Try again in a moment.' });
  }
  transcodeInFlight += 1;

  const hint = String(req.headers['x-input-ext'] || req.headers['content-type'] || 'webm').toLowerCase();
  const ext = /mp4/.test(hint) ? 'mp4' : 'webm';
  const id = crypto.randomBytes(8).toString('hex');
  const inPath = path.join(os.tmpdir(), `wic-in-${id}.${ext}`);
  const outPath = path.join(os.tmpdir(), `wic-out-${id}.mp4`);

  try {
    fs.writeFileSync(inPath, req.body);

    try {
      await execFileAsync(ffmpegStaticPath, [
        '-y',
        '-i', inPath,
        '-vf', 'scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p',
        '-c:v', 'libx264',
        '-profile:v', 'baseline',
        '-level', '3.1',
        '-pix_fmt', 'yuv420p',
        '-preset', 'veryfast',
        '-crf', '23',
        '-c:a', 'aac',
        '-b:a', '128k',
        '-ar', '44100',
        '-ac', '2',
        '-movflags', '+faststart',
        '-t', '90',
        outPath,
      ], { timeout: 120000, maxBuffer: 10 * 1024 * 1024 });
    } catch (e1) {
      // No audio in source — add silent AAC (Facebook often rejects silent/missing audio)
      await execFileAsync(ffmpegStaticPath, [
        '-y',
        '-i', inPath,
        '-f', 'lavfi',
        '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
        '-vf', 'scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p',
        '-map', '0:v:0',
        '-map', '1:a:0',
        '-c:v', 'libx264',
        '-profile:v', 'baseline',
        '-level', '3.1',
        '-pix_fmt', 'yuv420p',
        '-preset', 'veryfast',
        '-crf', '23',
        '-c:a', 'aac',
        '-b:a', '128k',
        '-shortest',
        '-movflags', '+faststart',
        '-t', '90',
        outPath,
      ], { timeout: 120000, maxBuffer: 10 * 1024 * 1024 });
    }

    const out = fs.readFileSync(outPath);
    if (!out.length) {
      return res.status(500).json({ error: 'Transcode produced empty file.' });
    }
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', 'inline; filename="word-in-context-reel.mp4"');
    return res.send(out);
  } catch (err) {
    console.error('[share-transcode]', err && (err.stderr || err.message || err));
    return res.status(500).json({
      error: 'Could not convert video for Facebook. Use Share image card instead.',
      detail: String(err && err.message || '').slice(0, 200),
    });
  } finally {
    transcodeInFlight = Math.max(0, transcodeInFlight - 1);
    try { fs.unlinkSync(inPath); } catch (e) {}
    try { fs.unlinkSync(outPath); } catch (e) {}
  }
});

app.get('/api/share-transcode-status', (req, res) => {
  res.json({ available: !!ffmpegStaticPath });
});

app.use(express.json({ limit: '50mb' }));

// === STT: permanently disabled (pure browser SpeechRecognition fallback) ===
// HF (wake "John"), barge-in, live interim, and final transcript all use webkitSpeechRecognition.
app.post('/api/stt', express.json({ limit: '100mb' }), (req, res) => {
  return res.json({ text: '', fallback: true, disabled: true });
});

// 413 catcher so huge audio payloads don't spam logs; client falls back to browser SR.
app.use((err, req, res, next) => {
  if (err && (err.status === 413 || err.type === 'entity.too.large' || (err.message || '').toLowerCase().includes('too large'))) {
    if (req.path === '/api/stt') {
      return res.status(413).json({ text: '', fallback: true, error: 'payload too large' });
    }
    return res.status(413).json({ error: 'payload too large' });
  }
  next(err);
});

// Dev-friendly: prevent browser caching of the frontend so code changes (SR fixes, wake word, etc.)
// are picked up without manual hard-reloads or cache clearing. Safe for localhost dev.
// Also set a permissive CSP during dev so that:
// - Our inline <style> and (previously) event handlers work without 'unsafe-inline' complaints
// - Blob URLs for TTS audio playback are allowed
// - Fetches to xAI, ElevenLabs, bible.helloao.org etc. are allowed
// - Any 'eval' usage from browser APIs or (more commonly) injected extension scripts doesn't
//   produce the "Content Security Policy of your site blocks the use of 'eval'" noise.
// In a real production SaaS deployment you would tighten this significantly (nonces, hashes,
// specific hosts, no unsafe-eval, etc.).
app.use((req, res, next) => {
  // Production marketing HTML is short-lived public cache; /app, /admin, and API stay no-store.
  // Dev stays no-store so local HTML/JS changes show up without a hard reload.
  applyCacheControl(res, req.path, { isProduction: IS_PRODUCTION });
  if (req.path === '/sw.js') {
    res.set('Service-Worker-Allowed', '/');
  }

  // Permissive for localhost dev only. Prevents our own code + common extension noise from
  // triggering CSP violations in the console.
  res.set('Content-Security-Policy',
    "default-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data: https: http: ws: wss:; " +
    "connect-src 'self' https: http: ws: wss:; " +
    "media-src 'self' blob: data: https:; " +
    "img-src 'self' data: https:; " +
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' https:; " +
    "style-src 'self' 'unsafe-inline' https:;"
  );

  next();
});

let landingHtmlWithOg = null;
let landingHtmlMtime = 0;
let landingPageIosHtml = null;
let landingPageIosMtime = 0;
let landingFileIosHtml = null;
let landingFileIosMtime = 0;
let johnPopupIosJs = null;
let johnPopupIosMtime = 0;
const legalIosCache = new Map();

function setUaVariantHeaders(res) {
  const previous = String(res.get('Cache-Control') || '');
  res.set('Cache-Control', 'private, no-store');
  res.vary('User-Agent');
  if (/public|max-age|s-maxage/i.test(previous)) {
    res.removeHeader('Pragma');
    res.removeHeader('Expires');
  }
}

function sendMarkedHtml(req, res, fileName) {
  setUaVariantHeaders(res);
  res.type('html');
  const filePath = path.join(__dirname, 'public', fileName);
  if (!isTwicIOS(req.headers['user-agent'])) {
    res.send(fs.readFileSync(filePath));
    return;
  }
  const mtime = fs.statSync(filePath).mtimeMs;
  let cached = legalIosCache.get(fileName);
  if (!cached || cached.mtime !== mtime) {
    cached = {
      mtime,
      body: Buffer.from(renderTwicIOSPage(fs.readFileSync(filePath, 'utf8')), 'utf8'),
    };
    legalIosCache.set(fileName, cached);
  }
  res.send(cached.body);
}

function landingFilePath() {
  return path.join(__dirname, 'public', 'landing.html');
}

function landingHtmlWithOgTags() {
  const landingPath = landingFilePath();
  const mtime = fs.statSync(landingPath).mtimeMs;
  if (landingHtmlWithOg && landingHtmlMtime === mtime) return landingHtmlWithOg;
  landingHtmlMtime = mtime;
  const raw = fs.readFileSync(landingPath, 'utf8');
  const ogImage = shareOgImageUrl();
  const configScript = `<script>window.__WIC_CONFIG__=${JSON.stringify({
    trialDays: TRIAL_DAYS,
    testerTrialDays: TESTER_TRIAL_DAYS,
    testerSignupInviteRequired: true,
    demoLimit: DEMO_LIMIT,
    siteUrl: SHARE_SITE_URL,
    assetVersion: ASSET_VERSION,
  })};window.__WIC_ASSET_V__=${JSON.stringify(ASSET_VERSION)};</script>`;
  const ogTags = `
  <meta property="og:title" content="The Word in Context">
  <meta property="og:description" content="Voice-first offline Bible study with AI — understand Scripture in its original context.">
  <meta property="og:url" content="${SHARE_SITE_URL}/">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="The Word in Context">
  <meta property="og:image" content="${escapeHtml(ogImage)}">
  <meta property="og:image:secure_url" content="${escapeHtml(ogImage)}">
  <meta property="og:image:type" content="image/png">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="The Word in Context — voice-first Bible study">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="The Word in Context">
  <meta name="twitter:description" content="Voice-first offline Bible study with AI">
  <meta name="twitter:image" content="${escapeHtml(ogImage)}">`;
  landingHtmlWithOg = raw.replace('</head>', `${configScript}\n${ogTags}\n</head>`);
  return landingHtmlWithOg;
}

app.get('/copyright', (req, res) => res.redirect(301, '/attributions.html'));

// Before express.static, so the static handler cannot serve the web file to TwicIOS.
app.get('/privacy', (req, res) => {
  sendMarkedHtml(req, res, 'privacy.html');
});

app.get('/privacy.html', (req, res) => {
  sendMarkedHtml(req, res, 'privacy.html');
});

app.get('/terms', (req, res) => {
  sendMarkedHtml(req, res, 'terms.html');
});

app.get('/terms.html', (req, res) => {
  sendMarkedHtml(req, res, 'terms.html');
});


app.get('/sitemap.xml', (req, res) => {
  res.type('application/xml');
  res.sendFile(path.join(__dirname, 'public', 'sitemap.xml'));
});

app.get('/robots.txt', (req, res) => {
  res.type('text/plain');
  res.sendFile(path.join(__dirname, 'public', 'robots.txt'));
});

// Serve beautiful public marketing landing page at root
// For closed beta: you can add simple password or email whitelist here before full auth.
app.get('/', (req, res) => {
  setUaVariantHeaders(res);
  res.type('html');
  if (!isTwicIOS(req.headers['user-agent'])) {
    res.send(landingHtmlWithOgTags());
    return;
  }
  const mtime = fs.statSync(landingFilePath()).mtimeMs;
  if (landingPageIosHtml == null || landingPageIosMtime !== mtime) {
    landingPageIosMtime = mtime;
    landingPageIosHtml = renderTwicIOSPage(landingHtmlWithOgTags());
  }
  res.send(landingPageIosHtml);
});

// Serve the full chat app at /app (so landing can promote signups).
// Browsers get the file bytes unchanged. TwicIOS gets the commerce-free variant.
let studyIndexIosHtml = null;
let studyIndexIosMtime = 0;

function studyIndexFilePath() {
  return path.join(__dirname, 'public', 'index.html');
}

function studyIndexHtmlForUa(ua) {
  const filePath = studyIndexFilePath();
  if (!isTwicIOS(ua)) return fs.readFileSync(filePath);
  const mtime = fs.statSync(filePath).mtimeMs;
  if (studyIndexIosHtml == null || studyIndexIosMtime !== mtime) {
    studyIndexIosMtime = mtime;
    studyIndexIosHtml = Buffer.from(renderTwicIOSPage(fs.readFileSync(filePath, 'utf8')), 'utf8');
  }
  return studyIndexIosHtml;
}

function sendStudyIndexHtml(req, res) {
  setUaVariantHeaders(res);
  res.type('html');
  res.send(studyIndexHtmlForUa(req.headers['user-agent']));
}

app.get('/app', (req, res) => {
  res.set('X-Robots-Tag', 'noindex, follow');
  sendStudyIndexHtml(req, res);
});

// Before express.static, so the static handler cannot skip the iOS variant.
app.get('/index.html', (req, res) => {
  sendStudyIndexHtml(req, res);
});

// Before express.static. Browsers get the file bytes. TwicIOS gets the commerce-free variant.
// private, no-store is set here, after the global cache middleware, because the body varies by User-Agent.
app.get('/landing.html', (req, res) => {
  setUaVariantHeaders(res);
  res.type('html');
  const filePath = landingFilePath();
  if (!isTwicIOS(req.headers['user-agent'])) {
    res.send(fs.readFileSync(filePath));
    return;
  }
  const mtime = fs.statSync(filePath).mtimeMs;
  if (landingFileIosHtml == null || landingFileIosMtime !== mtime) {
    landingFileIosMtime = mtime;
    landingFileIosHtml = Buffer.from(renderTwicIOSPage(fs.readFileSync(filePath, 'utf8')), 'utf8');
  }
  res.send(landingFileIosHtml);
});

app.get('/john-popup.js', (req, res) => {
  setUaVariantHeaders(res);
  res.type('js');
  const filePath = path.join(__dirname, 'public', 'john-popup.js');
  if (!isTwicIOS(req.headers['user-agent'])) {
    res.send(fs.readFileSync(filePath));
    return;
  }
  const mtime = fs.statSync(filePath).mtimeMs;
  if (johnPopupIosJs == null || johnPopupIosMtime !== mtime) {
    johnPopupIosMtime = mtime;
    johnPopupIosJs = Buffer.from(renderTwicIOSPage(fs.readFileSync(filePath, 'utf8')), 'utf8');
  }
  res.send(johnPopupIosJs);
});

// Dedicated Bible reader — free full Bible, premium typography & audio
app.get('/read', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'reader.html'));
});

// Pretty /read/<book>/<chapter>[/<verse>] URLs 302 to the hash route; book hyphens become spaces.
app.get(/^\/read\/([A-Za-z0-9 .%-]{1,40})\/(\d{1,3})(?:\/(\d{1,3}))?\/?$/, (req, res) => {
  let book = req.params[0] || '';
  try {
    book = decodeURIComponent(book);
  } catch (err) {
    book = String(req.params[0] || '');
  }
  book = book.replace(/-/g, ' ');
  let location = '/read#/' + encodeURIComponent(book) + '/' + req.params[1];
  if (req.params[2]) location += '/' + req.params[2];
  res.set('X-Robots-Tag', 'noindex, follow');
  res.status(302).set('Location', location).end();
});

function sendPlansPage(req, res) {
  res.set('X-Robots-Tag', 'noindex');
  res.set('Cache-Control', 'no-store');
  res.type('html');
  res.sendFile(path.join(__dirname, 'public', 'plans.html'));
}

app.get('/plans', sendPlansPage);
app.get('/plans/:id/day/:n', sendPlansPage);
app.get('/plans/:id', sendPlansPage);

// Pre-generated Bible audio (MP3s produced by scripts/generate-bible-audio.mjs)
const AUDIO_DIR = process.env.AUDIO_STORAGE_PATH
  ? path.dirname(process.env.AUDIO_STORAGE_PATH)
  : path.join(__dirname, 'audio');
const AUDIO_GENERATED_DIR = process.env.AUDIO_STORAGE_PATH || path.join(AUDIO_DIR, 'generated');
const AUDIO_VOICES_PATH = path.join(AUDIO_DIR, 'voices.json');
const AUDIO_REGISTRY_PATH = path.join(AUDIO_DIR, 'registry.json');

function loadAudioJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (e) {
    console.warn('[audio] could not read', filePath, e.message);
    return fallback;
  }
}

function buildAudioCatalog() {
  const voicesConfig = loadAudioJson(AUDIO_VOICES_PATH, { voices: [], translations: {} });
  const registry = loadAudioJson(AUDIO_REGISTRY_PATH, { translations: {} });

  const voices = (voicesConfig.voices || [])
    .filter((v) => v.enabled)
    .map((v) => ({
      slug: v.slug,
      label: v.label,
      provider: v.provider || 'xai',
      language: v.language || 'en'
    }));

  const translations = Object.entries(voicesConfig.translations || {})
    .filter(([, meta]) => meta.enabled)
    .map(([id, meta]) => ({
      id,
      label: meta.label || id,
      language: meta.language || 'en'
    }));

  const availability = [];
  const regTranslations = registry.translations || {};
  for (const [translationId, tData] of Object.entries(regTranslations)) {
    const voiceMap = tData.voices || {};
    for (const [voiceSlug, vData] of Object.entries(voiceMap)) {
      availability.push({
        translationId,
        voiceSlug,
        verseCount: vData.verseCount || 0,
        updatedAt: registry.updatedAt || null
      });
    }
  }

  return {
    version: 1,
    publicBasePath: '/audio/generated',
    voices,
    translations,
    availability,
    urlPattern: '/audio/generated/{translationId}/{voiceSlug}/{bookCode}/{chapter}/{verse}.mp3'
  };
}

app.get('/api/audio/catalog', (req, res) => {
  res.json(buildAudioCatalog());
});

app.use('/audio/generated', express.static(AUDIO_GENERATED_DIR, {
  maxAge: IS_PRODUCTION ? '365d' : 0,
  immutable: IS_PRODUCTION,
  fallthrough: true,
  setHeaders(res) {
    if (IS_PRODUCTION) res.setHeader('Cache-Control', CACHE_ONE_YEAR);
  },
}));

// Admin control panel - explicit route so /admin serves the panel (password protected inside via ADMIN_PASSWORD env)
// Must be before static middleware.
app.get('/admin', (req, res) => {
  console.log('[admin] serving admin panel page');
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

// Public share pages — Facebook/Twitter crawlers read OG tags; humans see the verse or Q&A.
app.get('/share/:id', (req, res) => {
  const id = String(req.params.id || '').trim();
  if (!id || id.length > 32) return res.status(404).send('Share not found');
  const row = db.prepare('SELECT type, payload FROM shares WHERE id = ?').get(id);
  if (!row) return res.status(404).send('Share not found');

  let payload;
  try {
    payload = JSON.parse(row.payload);
  } catch (e) {
    return res.status(500).send('Invalid share data');
  }

  const display = buildShareDisplay(payload);
  const pageUrl = `${SHARE_SITE_URL}/share/${id}`;
  const ogImage = shareOgImageUrl();
  const safeTitle = ogMetaText(display.title);
  const safeBody = escapeHtml(display.body).replace(/\n/g, '<br>');
  const safeOg = ogMetaText(display.ogDescription);
  const ua = String(req.headers['user-agent'] || '');
  const isCrawler = /facebookexternalhit|Facebot|Twitterbot|LinkedInBot|WhatsApp|Slackbot|Discordbot|TelegramBot/i.test(ua);

  res.type('html').send(`<!DOCTYPE html>
<html lang="en" prefix="og: https://ogp.me/ns#">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${safeTitle}</title>
  <link rel="canonical" href="${escapeHtml(pageUrl)}">
  <meta name="description" content="${safeOg}">
  <meta property="og:title" content="${safeTitle}">
  <meta property="og:description" content="${safeOg}">
  <meta property="og:url" content="${escapeHtml(pageUrl)}">
  <meta property="og:type" content="article">
  <meta property="og:site_name" content="The Word in Context">
  <meta property="og:image" content="${escapeHtml(ogImage)}">
  <meta property="og:image:secure_url" content="${escapeHtml(ogImage)}">
  <meta property="og:image:type" content="image/png">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="The Word in Context — voice-first Bible study">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${safeTitle}">
  <meta name="twitter:description" content="${safeOg}">
  <meta name="twitter:image" content="${escapeHtml(ogImage)}">
  <style>
    body { font-family: Georgia, serif; background: #f8f5f2; color: #2c3e50; margin: 0; padding: 32px 20px; line-height: 1.6; }
    .card { max-width: 640px; margin: 0 auto; background: #fff; border-radius: 12px; padding: 28px; box-shadow: 0 2px 12px rgba(0,0,0,0.08); }
    h1 { font-size: 22px; margin: 0 0 16px; color: #2c3e50; }
    .body { font-size: 17px; white-space: pre-wrap; }
    .cta { margin-top: 24px; }
    a { color: #8b5e3c; font-weight: 600; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${safeTitle}</h1>
    <div class="body">${safeBody}</div>
    <p class="cta"><a href="/app">Open The Word in Context →</a></p>
  </div>
  ${isCrawler ? '' : '<script src="/share-redirect.js"></script>'}
</body>
</html>`);
});

// Draft plans live under public/data/plans. Block that tree before static
// so a draft JSON file cannot be fetched or cached as a public asset.
// Absolute-form targets keep the full URL in req.url, while express.static
// serves req.path. Percent-decoding runs in a loop so a second or third
// encoding of the same path still matches this tree.
function safeDecodeRequestPath(value) {
  return String(value || '').replace(/%([0-9A-Fa-f]{2})/g, (match, hex) => {
    return String.fromCharCode(parseInt(hex, 16));
  });
}

function decodeRequestPathRepeatedly(value) {
  let decoded = String(value || '');
  for (let round = 0; round < 10; round += 1) {
    const next = safeDecodeRequestPath(decoded);
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
}

function normalizedPlansPath(req, rawOverride) {
  let raw = rawOverride == null
    ? String((req && (req.originalUrl || req.url)) || '/')
    : String(rawOverride);
  const query = raw.indexOf('?');
  if (query !== -1) raw = raw.slice(0, query);
  const hash = raw.indexOf('#');
  if (hash !== -1) raw = raw.slice(0, hash);
  let decoded = decodeRequestPathRepeatedly(raw).replace(/\\/g, '/').toLowerCase();
  if (!decoded.startsWith('/')) decoded = '/' + decoded;
  decoded = decoded.replace(/\/{2,}/g, '/');
  const out = [];
  for (const part of decoded.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      out.pop();
      continue;
    }
    out.push(part);
  }
  return '/' + out.join('/');
}

function plansDataPath(normalized) {
  return normalized === '/data/plans' || normalized.startsWith('/data/plans/');
}

function requestTargetsPlansData(req) {
  if (plansDataPath(normalizedPlansPath(req))) return true;
  let expressPath = '';
  try {
    expressPath = req && typeof req.path === 'string' ? req.path : '';
  } catch (err) {
    expressPath = '';
  }
  if (!expressPath) return false;
  return plansDataPath(normalizedPlansPath(req, expressPath));
}

app.use((req, res, next) => {
  if (!requestTargetsPlansData(req)) return next();
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex');
  res.status(404).type('text/plain').send('Not found');
});

// Static assets (for any future images/css if split)
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: IS_PRODUCTION ? '365d' : 0,
  immutable: IS_PRODUCTION,
  setHeaders(res, filePath) {
    if (!IS_PRODUCTION) return;
    applyCacheControl(res, filePath, { isProduction: true });
  },
}));

app.get('/favicon.ico', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'icons', 'icon-192.png'));
});

// === Simple beta tester signup (stores emails for launch) ===
// For production: replace with real email service (Mailchimp, ConvertKit, or Supabase)
function betasFilePath() {
  return process.env.WIC_BETAS_PATH || path.join(__dirname, 'betas.json');
}

app.post('/api/beta-signup', express.json({ limit: '10kb' }), (req, res) => {
  try {
    const { name, church } = req.body || {};
    const email = normalizeEmail(req.body?.email);
    if (!isAcceptableAccountEmail(email)) {
      return res.status(400).json({ error: 'Valid email required' });
    }

    let betas = [];
    const betasFile = betasFilePath();
    if (fs.existsSync(betasFile)) {
      try { betas = JSON.parse(fs.readFileSync(betasFile, 'utf8') || '[]'); } catch {}
    }

    // Dedup
    if (!betas.find(b => b.email.toLowerCase() === email.toLowerCase())) {
      betas.push({
        name: name || 'Anonymous',
        email: email.toLowerCase(),
        church: church || '',
        signedUp: new Date().toISOString(),
        source: 'landing'
      });
      fs.writeFileSync(betasFile, JSON.stringify(betas, null, 2));
      console.log(`[Beta Signup] ${email} (${name || ''})`);
    }

    res.json({ success: true, message: 'Thanks! Check your email for beta access.' });
  } catch (err) {
    console.error('Beta signup error:', err);
    res.status(500).json({ error: 'Could not save signup. Please try again.' });
  }
});

// === User login / account system with configurable trial (TRIAL_DAYS env) + Whop ===

async function sendWhopNotificationEmail(email, { subject, html }) {
  if (resend) {
    // Resend reports API errors in the result instead of throwing; callers that care read it.
    return resend.emails.send({
      from: 'The Word in Context <no-reply@thewordincontext.org>',
      to: email,
      subject,
      html,
    });
  } else {
    console.log(`[WHOP EMAIL to ${email}] ${subject}`);
  }
}

// An expired tester gets one go paid email, on whichever cut off request comes first
// (requireAuth, password login or magic link). Never awaited, never throws, never delays the 403.
function notifyIfExpiredTester(user) {
  notifyExpiredTester(db, user, sendWhopNotificationEmail, { appBaseUrl: APP_BASE_URL });
}

// Helper: send magic link email (or log in dev)
// options: { subject?, htmlPrefix?, isTester? }
async function sendMagicLink(email, token, options = {}) {
  const loginUrl = `${APP_BASE_URL}/login?token=${token}`;
  const isTester = !!options.isTester;
  const subject = options.subject || (isTester ? 'Your tester access to The Word in Context (14 days)' : 'Log in to The Word in Context');
  const prefix = options.htmlPrefix || (isTester 
    ? `<p>Welcome to <strong>The Word in Context</strong> as a tester!</p>
       <p>Your <strong>14-day tester access</strong> (no credit card required) has been activated. It ends automatically after 14 days unless extended.</p>`
    : `<p>Click to log in to <strong>The Word in Context</strong>:</p>`);
  const html = `
    ${prefix}
    <p><a href="${loginUrl}">Log in to your account</a></p>
    <p>This link expires in 15 minutes. If you didn't request this, ignore it.</p>
    <p><small>We will never sell your information. All chats are stored only in your browser. ${isTester ? 'This is tester access and will expire after the trial period.' : 'Payment info is handled securely by Whop. Your conversations never leave your device.'}</small></p>
  `;
  if (resend) {
    await resend.emails.send({
      from: 'The Word in Context <no-reply@thewordincontext.org>',
      to: email,
      subject,
      html
    });
  } else {
    console.log(`[MAGIC LINK for ${email}] ${loginUrl}`);
  }
}

// Store credentials for a new checkout email only. Access + trial_end come from the
// Whop/Stripe webhook after payment — never from client trialDays, never before pay.
async function upsertPendingCheckoutUser(email, password) {
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (user) {
    // Existing emails: no password_hash write (including filling a blank hash), no access grant.
    return user;
  }
  const passwordHash = await hashPassword(password);
  if (!passwordHash) {
    throw Object.assign(new Error('Password must be at least 8 characters.'), { statusCode: 400 });
  }
  db.prepare(INSERT_PENDING_CHECKOUT_USER_SQL).run(email, passwordHash);
  return db.prepare('SELECT * FROM users WHERE email = ?').get(email);
}

// Create or get user + start configurable trial via Whop (preferred) or Stripe Checkout
app.post('/api/create-checkout', async (req, res) => {
  try {
    const provider = paymentProvider();
    if (!provider) {
      return res.status(503).json({ error: 'Payments are not configured. Add WHOP_CHECKOUT_URL or Stripe keys to your environment.' });
    }

    const { email: rawEmail, password, billing } = req.body || {};
    const email = normalizeEmail(rawEmail);
    if (!isAcceptableAccountEmail(email)) return res.status(400).json({ error: 'Valid email required' });

    const effectiveTrialDays = checkoutTrialDays(req.body?.trialDays, TRIAL_DAYS);

    if (provider === 'whop') {
      const billingCycle = String(billing || 'monthly').toLowerCase() === 'yearly' ? 'yearly' : 'monthly';
      await upsertPendingCheckoutUser(email, password);
      return res.json({
        url: buildWhopCheckoutUrl(email, billingCycle),
        provider: 'whop',
        billing: billingCycle,
        trialDays: effectiveTrialDays,
      });
    }

    let user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!user) {
      const passwordHash = await hashPassword(password);
      if (!passwordHash) {
        return res.status(400).json({ error: 'Password must be at least 8 characters.' });
      }
      const customer = await stripe.customers.create({ email });
      db.prepare(INSERT_PENDING_CHECKOUT_USER_STRIPE_SQL).run(email, customer.id, passwordHash);
      user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    } else {
      const customerId = await ensureStripeCustomer(user, email);
      user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      user.stripe_customer_id = customerId;
    }

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer: user.stripe_customer_id,
      customer_email: user.stripe_customer_id ? undefined : email,
      line_items: [{
        price: process.env.STRIPE_PRICE_ID,
        quantity: 1,
      }],
      subscription_data: {
        trial_period_days: effectiveTrialDays,
      },
      success_url: `${APP_BASE_URL}/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${APP_BASE_URL}/`,
      metadata: { email }
    });

    res.json({ url: session.url, provider: 'stripe' });
  } catch (err) {
    console.error('create-checkout error:', err);
    const status = err?.statusCode || 500;
    const message = err?.raw?.message || err?.message || 'Could not start checkout';
    res.status(status).json({ error: message });
  }
});

// Tester signup: invite-token or admin gated. Never overwrites an existing password.
// Never mints a session JWT for an arbitrary email — login is password or magic link only.
app.post('/api/tester-signup', async (req, res) => {
  try {
    const ip = getClientIp(req);
    const limited = testerSignupLimiter.check(`tester:${ip}`);
    if (!limited.allowed) {
      return res.status(429).json({ error: 'Too many tester signup attempts. Try again later.' });
    }

    const adminOk = peekAdminAuth(req);
    const providedInvite = testerInviteFromRequest(req.body);
    if (!adminOk) {
      if (!TESTER_INVITE_TOKEN) {
        return res.status(403).json({ error: 'Tester signup is invite-only. Ask an admin for access.' });
      }
      if (!inviteTokenMatches(providedInvite, TESTER_INVITE_TOKEN)) {
        return res.status(403).json({ error: 'Valid invite code required for tester signup.' });
      }
    }

    const { email: rawEmail, password } = req.body || {};
    const email = normalizeEmail(rawEmail);
    if (!isAcceptableAccountEmail(email)) return res.status(400).json({ error: 'Valid email required' });

    let user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (user) {
      return res.status(409).json({
        error: 'An account with that email already exists. Log in with your password or request a magic link.',
      });
    }

    const passwordHash = await hashPassword(password);
    if (!passwordHash) return res.status(400).json({ error: 'Password must be at least 8 characters.' });

    const trialDays = capTrialDays(TESTER_TRIAL_DAYS, 14, MAX_CLIENT_TRIAL_DAYS);
    const trialEnd = trialEndIsoFromDays(trialDays);
    db.prepare(UPSERT_TRIAL_USER_SQL).run(email, trialEnd, passwordHash);
    user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);

    const token = require('crypto').randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    db.prepare('INSERT OR REPLACE INTO magic_tokens (token, email, expires_at) VALUES (?, ?, ?)').run(token, email, expires);

    try {
      await sendMagicLink(email, token, { isTester: true });
    } catch (emailErr) {
      console.error('tester-signup magic email error (non-fatal):', emailErr);
    }

    res.json({
      success: true,
      email: user.email,
      message: `Your ${trialDays}-day tester access is ready. Log in with your password or the magic link we emailed.`,
    });
  } catch (err) {
    console.error('tester-signup error:', err);
    res.status(500).json({ error: 'Could not create tester access. Please try again.' });
  }
});

// Magic link login request
app.post('/api/request-login', async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    if (!email) return res.status(400).json({ error: 'Email required' });

    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!user) return res.status(404).json({ error: 'No account with that email. Use the trial form on the landing or the tester signup (no card) below.' });

    // Create short-lived token
    const token = require('crypto').randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    db.prepare('INSERT OR REPLACE INTO magic_tokens (token, email, expires_at) VALUES (?, ?, ?)').run(token, email, expires);

    await sendMagicLink(email, token);
    res.json({ success: true, message: 'Check your email for a login link.' });
  } catch (err) {
    console.error('request-login error:', err);
    res.status(500).json({ error: 'Could not send login link' });
  }
});

// Password login (for accounts that have a password set via admin or future flows)
app.post('/api/login', async (req, res) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const { password } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });

    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!user) return res.status(401).json({ error: 'No account with that email' });

    if (!user.password_hash) {
      return res.status(400).json({ error: 'No password set on this account. Use the magic login link instead (or "Already have an account? Send me a login link").' });
    }

    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) return res.status(401).json({ error: 'Invalid password' });

    // Access check: the same userHasAccess rule as the magic link.
    if (!userHasAccess(user)) {
      notifyIfExpiredTester(user);
      return res.status(403).json({ error: 'Account access has been revoked or trial expired.' });
    }

    const token = jwt.sign({ email: user.email, id: user.id }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ token, email: user.email });
  } catch (err) {
    console.error('login error:', err);
    res.status(500).json({ error: 'Login failed' });
  }
});

// Verify magic token and issue JWT
app.get('/api/verify-magic', (req, res) => {
  try {
    const { token } = req.query;
    if (!token) return res.status(400).json({ error: 'Token required' });

    const record = db.prepare('SELECT * FROM magic_tokens WHERE token = ?').get(token);
    if (!record || new Date(record.expires_at) < new Date()) {
      return res.status(400).json({ error: 'Invalid or expired token' });
    }

    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(record.email);
    if (!user || !user.access_granted) {
      return res.status(403).json({ error: 'Account access revoked' });
    }
    // Same access rule as password login, so a cut off user gets 403 here too, not a token.
    if (!userHasAccess(user)) {
      notifyIfExpiredTester(user);
      return res.status(403).json({ error: 'Account access has been revoked or trial expired.' });
    }

    // Issue JWT (7 days)
    const jwtToken = jwt.sign({ email: user.email, id: user.id }, JWT_SECRET, { expiresIn: '7d' });

    // Clean token
    db.prepare('DELETE FROM magic_tokens WHERE token = ?').run(token);

    // Return token for frontend to store
    res.json({ token: jwtToken, email: user.email, status: user.status });
  } catch (err) {
    console.error('verify-magic error:', err);
    res.status(500).json({ error: 'Verification failed' });
  }
});

// Get current user status
app.get('/api/me', requireAuth, (req, res) => {
  const u = req.userRecord;
  res.json({
    email: u.email,
    status: u.status,
    trial_end: u.trial_end,
    access_granted: !!u.access_granted,
    manual_free: !!u.manual_free
  });
});

const DELETE_ACCOUNT_PHRASE = 'DELETE MY ACCOUNT';
const DELETE_ACCOUNT_TTL_MS = 5 * 60 * 1000;

const DELETE_SHARE_SENTENCE = 'Share links you already published stay up, and they do not identify you.';
const DELETE_NOTICE_CANCEL = {
  title: 'Delete your account',
  body: 'This permanently deletes your The Word in Context account and its data. This cannot be undone. We will also cancel your plan so it does not renew. Deleting does not refund the current billing period. If you have a billing question, email hello@stewardoftheking.com before you delete. We keep only your bare Whop membership number so a renewal cannot re-create your account. ' + DELETE_SHARE_SENTENCE,
  successLine: 'Your account is deleted and your plan is canceled. You will not be charged for it again.',
};
const DELETE_NOTICE_MANUAL_WHOP = {
  title: 'Delete your account',
  body: 'We could not cancel your paid plan for you. Deleting your account does not stop billing. To stop future charges, sign in at whop.com with the email you paid with, open Profile, then Orders, choose The Word in Context, and select Cancel membership. You can do this before or after you delete. Deleting does not refund the current billing period. If you have a billing question, email hello@stewardoftheking.com. We keep only your bare Whop membership number so a renewal cannot re-create your account. ' + DELETE_SHARE_SENTENCE,
  successLine: 'Your account is deleted. Your plan on Whop is still active until you cancel it there.',
};
const DELETE_NOTICE_MANUAL_STRIPE = {
  title: 'Delete your account',
  body: 'We could not cancel your paid plan for you. Deleting your account does not stop billing. To stop future charges, use the cancel link in your billing emails, or email hello@stewardoftheking.com. You can do this before or after you delete. Deleting does not refund the current billing period. ' + DELETE_SHARE_SENTENCE,
  successLine: 'Your account is deleted. Your paid plan is still active until you cancel it.',
};
const DELETE_NOTICE_MANUAL_BOTH = {
  title: 'Delete your account',
  body: 'We could not cancel your paid plans for you. Deleting your account does not stop billing. To stop Whop charges, sign in at whop.com with the email you paid with, open Profile, then Orders, choose The Word in Context, and select Cancel membership. To stop Stripe charges, use the cancel link in your billing emails, or email hello@stewardoftheking.com. You can do this before or after you delete. Deleting does not refund the current billing period. We keep only your bare Whop membership number so a renewal cannot re-create your account. ' + DELETE_SHARE_SENTENCE,
  successLine: 'Your account is deleted. Your paid plans are still active until you cancel them.',
};
const DELETE_NOTICE_NONE = {
  title: 'Delete your account',
  body: 'This permanently deletes your The Word in Context account and its data. This cannot be undone. You do not have a paid plan, so there is nothing to cancel. ' + DELETE_SHARE_SENTENCE,
  successLine: 'Your account is deleted.',
};

function accountDeleteOriginAllowed(req) {
  const origin = req.headers.origin;
  if (origin == null || origin === '') return true;
  let url;
  try {
    url = new URL(String(origin));
  } catch (err) {
    return false;
  }
  const hostHeader = String(req.headers.host || '').toLowerCase();
  if (hostHeader && url.host.toLowerCase() === hostHeader) return true;
  const bases = [APP_BASE_URL, SHARE_SITE_URL, 'https://www.thewordincontext.org'];
  for (const base of bases) {
    try {
      if (url.origin === new URL(base).origin) return true;
    } catch (err) {}
  }
  if (url.protocol === 'http:' && url.hostname === 'localhost') return true;
  return false;
}

function nonBlankId(value) {
  return String(value || '').trim();
}

function accountDeletionBilling(row) {
  const whopId = nonBlankId(row && row.whop_membership_id);
  const stripeSub = nonBlankId(row && row.stripe_subscription_id);
  const key = nonBlankId(process.env.WHOP_API_KEY);
  // Stripe is never canceled here. A Stripe id is always manual, even when Whop is also set.
  if (stripeSub) return 'manual';
  if (whopId && key) return 'will_cancel';
  if (whopId) return 'manual';
  return 'none';
}

function accountDeletionNotice(billing, row) {
  if (billing === 'will_cancel') return DELETE_NOTICE_CANCEL;
  if (billing === 'none') return DELETE_NOTICE_NONE;
  const whopId = nonBlankId(row && row.whop_membership_id);
  const stripeSub = nonBlankId(row && row.stripe_subscription_id);
  if (whopId && stripeSub) return DELETE_NOTICE_MANUAL_BOTH;
  if (whopId) return DELETE_NOTICE_MANUAL_WHOP;
  return DELETE_NOTICE_MANUAL_STRIPE;
}

function hashDeleteToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function accountDeleteGate(req, res, next) {
  const limited = accountDeleteLimiter.check(`account-delete:${getClientIp(req)}`);
  if (!limited.allowed) {
    const retryAfterSec = Math.max(1, Math.ceil(limited.retryAfterMs / 1000));
    res.set('Retry-After', String(retryAfterSec));
    return res.status(429).json({ error: 'Too many attempts. Try again later.' });
  }
  if (!accountDeleteOriginAllowed(req)) {
    return res.status(403).json({ error: 'Cross-origin request refused.' });
  }
  return requireAccountOwner(req, res, next);
}

function removeBetaSignup(email) {
  const file = betasFilePath();
  try {
    if (!fs.existsSync(file)) return;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8') || 'null');
    const target = normalizeEmail(email);
    if (Array.isArray(parsed)) {
      const next = parsed.filter((entry) => normalizeEmail(entry && entry.email) !== target);
      if (next.length !== parsed.length) fs.writeFileSync(file, JSON.stringify(next, null, 2));
      return;
    }
    if (parsed && typeof parsed === 'object') {
      let changed = false;
      for (const key of Object.keys(parsed)) {
        const entry = parsed[key];
        if (normalizeEmail(key) === target || normalizeEmail(entry && entry.email) === target) {
          delete parsed[key];
          changed = true;
        }
      }
      if (changed) fs.writeFileSync(file, JSON.stringify(parsed, null, 2));
    }
  } catch (err) {
    console.error('[account-delete] could not update beta signup file');
  }
}

async function cancelWhopMembership(membershipId) {
  const id = nonBlankId(membershipId);
  const key = nonBlankId(process.env.WHOP_API_KEY);
  if (!id || !key) return false;
  const base = String(process.env.WHOP_API_BASE_URL || 'https://api.whop.com').replace(/\/$/, '');
  const url = `${base}/api/v1/memberships/${encodeURIComponent(id)}/cancel`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 10000);
  let status = 'error';
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `twic-delete-${id}`,
      },
      body: '{}',
      signal: ac.signal,
      redirect: 'manual',
    });
    status = resp.status;
    try { await resp.arrayBuffer(); } catch (err) {}
    return resp.status >= 200 && resp.status < 300;
  } catch (err) {
    status = 'error';
    return false;
  } finally {
    clearTimeout(timer);
    console.log(`[account-delete] whop cancel membership ${id} status ${status}`);
  }
}

const purgeDeletedAccount = db.transaction((userRow) => {
  const membershipId = nonBlankId(userRow.whop_membership_id);
  if (membershipId) {
    db.prepare(`
      INSERT OR IGNORE INTO deleted_whop_memberships (membership_id, deleted_at)
      VALUES (?, ?)
    `).run(membershipId, new Date().toISOString());
  }
  db.prepare('DELETE FROM magic_tokens WHERE lower(email) = lower(?)').run(userRow.email);
  db.prepare('DELETE FROM account_delete_tokens WHERE user_id = ? OR lower(email) = lower(?)').run(userRow.id, userRow.email);
  db.prepare('DELETE FROM users WHERE id = ?').run(userRow.id);
});

function issueDeleteConfirmToken(user) {
  const confirmToken = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + DELETE_ACCOUNT_TTL_MS).toISOString();
  const tokenHash = hashDeleteToken(confirmToken);
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM account_delete_tokens WHERE user_id = ? AND used = 0').run(user.id);
    db.prepare(`
      INSERT INTO account_delete_tokens (token_hash, user_id, email, expires_at, used)
      VALUES (?, ?, ?, ?, 0)
    `).run(tokenHash, user.id, user.email, expiresAt);
  });
  tx();
  return { confirmToken, expiresAt };
}

function sendManualHold(res, user) {
  const issued = issueDeleteConfirmToken(user);
  return res.status(409).json({
    ok: false,
    billing: 'manual',
    needsDeleteAnyway: true,
    confirmToken: issued.confirmToken,
    phrase: DELETE_ACCOUNT_PHRASE,
    expiresAt: issued.expiresAt,
    notice: accountDeletionNotice('manual', user),
  });
}

function finishAccountDelete(res, user, billing, canceled) {
  purgeDeletedAccount(user);
  removeBetaSignup(user.email);
  return res.json({
    ok: true,
    billing,
    canceled,
    notice: accountDeletionNotice(billing, user),
  });
}

app.post('/api/account/delete/start', accountDeleteGate, (req, res) => {
  try {
    const user = req.userRecord;
    const billing = accountDeletionBilling(user);
    const issued = issueDeleteConfirmToken(user);
    res.json({
      confirmToken: issued.confirmToken,
      phrase: DELETE_ACCOUNT_PHRASE,
      expiresAt: issued.expiresAt,
      billing,
      notice: accountDeletionNotice(billing, user),
    });
  } catch (err) {
    console.error('[account-delete] start failed');
    res.status(500).json({ error: 'Could not start account deletion.' });
  }
});

app.post('/api/account/delete/confirm', accountDeleteGate, async (req, res) => {
  const user = req.userRecord;
  try {
    const phrase = String(req.body && req.body.phrase || '');
    const confirmToken = String(req.body && req.body.confirmToken || '');
    const tokenHash = hashDeleteToken(confirmToken);
    const nowIso = new Date().toISOString();
    const rec = db.prepare('SELECT * FROM account_delete_tokens WHERE token_hash = ?').get(tokenHash);
    const tokenOk = !!(rec
      && String(rec.user_id) === String(user.id)
      && !rec.used
      && String(rec.expires_at) > nowIso);
    if (!tokenOk) {
      return res.status(400).json({ error: 'Confirmation expired or already used. Start again.' });
    }
    if (phrase.trim() !== DELETE_ACCOUNT_PHRASE) {
      return res.status(400).json({ error: 'Type DELETE MY ACCOUNT to confirm.' });
    }
    const marked = db.prepare(`
      UPDATE account_delete_tokens
      SET used = 1
      WHERE token_hash = ? AND user_id = ? AND used = 0 AND expires_at > ?
    `).run(tokenHash, user.id, nowIso);
    if (!marked.changes) {
      return res.status(400).json({ error: 'Confirmation expired or already used. Start again.' });
    }

    const deleteAnyway = !!(req.body && req.body.deleteAnyway === true);
    const billing = accountDeletionBilling(user);
    if (billing === 'will_cancel' && !deleteAnyway) {
      const ok = await cancelWhopMembership(user.whop_membership_id);
      if (!ok) return sendManualHold(res, user);
      return finishAccountDelete(res, user, 'will_cancel', true);
    }
    if (billing === 'manual' && !deleteAnyway) return sendManualHold(res, user);
    if (billing === 'none') return finishAccountDelete(res, user, 'none', false);
    return finishAccountDelete(res, user, 'manual', false);
  } catch (err) {
    const key = nonBlankId(process.env.WHOP_API_KEY);
    const msg = String(err && err.message || '');
    if (key && msg.includes(key)) console.error('[account-delete] confirm failed');
    else console.error('[account-delete] confirm failed:', msg);
    res.status(500).json({ error: 'Could not delete the account. Start again.' });
  }
});

// Public config for client (demo limit, trial length, etc.). No secrets.
app.get('/api/config', (req, res) => {
  res.json({
    demoLimit: DEMO_LIMIT,
    trialDays: TRIAL_DAYS,
    testerTrialDays: TESTER_TRIAL_DAYS,
    testerSignupInviteRequired: true,
    hasSTT: false,
    siteUrl: SHARE_SITE_URL,
    paymentProvider: paymentProvider(),
    shareTts: getPublicShareTtsConfig(),
    shareAiBg: getPublicShareAiBgConfig(),
  });
});

// Landing teaser status for current visitor (IP-based, server source of truth).
app.get('/api/teaser-status', (req, res) => {
  const ip = getClientIp(req);
  const remaining = landingTeaserRemaining(ip);
  res.json({
    demoLimit: DEMO_LIMIT,
    demoRemaining: remaining,
    landingTeaserOnly: true,
  });
});

app.post('/api/share', express.json({ limit: '32kb' }), (req, res) => {
  const body = req.body || {};
  const type = String(body.type || '').trim();
  if (!['verse', 'conversation'].includes(type)) {
    return res.status(400).json({ error: 'Invalid share type' });
  }

  let payload;
  if (type === 'verse') {
    const reference = String(body.reference || '').trim();
    const translation = String(body.translation || '').trim();
    const text = String(body.text || '').trim();
    if (!reference && !text) return res.status(400).json({ error: 'Verse share requires reference or text' });
    payload = { type: 'verse', reference, translation, text };
  } else {
    const question = String(body.question || '').trim().slice(0, 2000);
    const reply = String(body.reply || '').trim().slice(0, 8000);
    if (!reply) return res.status(400).json({ error: 'Conversation share requires a reply' });
    payload = { type: 'conversation', question, reply };
  }

  const id = newShareId();
  db.prepare('INSERT INTO shares (id, type, payload) VALUES (?, ?, ?)').run(id, type, JSON.stringify(payload));
  res.json({ id, url: `${SHARE_SITE_URL}/share/${id}` });
});

// === Share voice-over TTS (Bible reader voice video) — controllable + rate-limited ===
// Env defaults; admin can override live via /admin (stored in SQLite app_settings).
const BUILTIN_SHARE_VOICES = [
  { id: 'leo', label: 'Leo (confident male)' },
  { id: 'rex', label: 'Rex (clear male)' },
  { id: 'ara', label: 'Ara (warm female)' },
  { id: 'sal', label: 'Sal (smooth)' },
  { id: 'eve', label: 'Eve (default female)' },
];

function envBool(name, defaultVal) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || raw === '') return defaultVal;
  return /^(1|true|yes|on)$/i.test(String(raw).trim());
}

function envInt(name, defaultVal) {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) ? n : defaultVal;
}

const SHARE_TTS_ENV_DEFAULTS = {
  enabled: envBool('SHARE_TTS_ENABLED', true),
  requireAuth: envBool('SHARE_TTS_REQUIRE_AUTH', true),
  // 0 = fully disabled by quota (master switch still preferred via enabled)
  dailyLimit: Math.max(0, envInt('SHARE_TTS_DAILY_LIMIT', 6)),
  maxChars: Math.max(200, envInt('SHARE_TTS_MAX_CHARS', 4000)),
  // Built-in voice id OR your xAI cloned/custom voice id from console
  voice: (process.env.SHARE_TTS_VOICE || 'leo').trim() || 'leo',
};

function getAppSetting(key) {
  try {
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
    return row ? row.value : null;
  } catch (e) {
    return null;
  }
}

function setAppSetting(key, value) {
  db.prepare(`
    INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `).run(key, String(value));
}

function parseStoredShareTtsOverrides() {
  try {
    const raw = getAppSetting('share_tts');
    if (!raw) return {};
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : {};
  } catch (e) {
    return {};
  }
}

/** Effective share-TTS settings (env defaults + admin overrides). */
function getShareTtsSettings() {
  const o = parseStoredShareTtsOverrides();
  const enabled = typeof o.enabled === 'boolean' ? o.enabled : SHARE_TTS_ENV_DEFAULTS.enabled;
  const requireAuth = typeof o.requireAuth === 'boolean' ? o.requireAuth : SHARE_TTS_ENV_DEFAULTS.requireAuth;
  let dailyLimit = Number.isFinite(Number(o.dailyLimit))
    ? Math.max(0, parseInt(o.dailyLimit, 10))
    : SHARE_TTS_ENV_DEFAULTS.dailyLimit;
  let maxChars = Number.isFinite(Number(o.maxChars))
    ? Math.max(200, parseInt(o.maxChars, 10))
    : SHARE_TTS_ENV_DEFAULTS.maxChars;
  const voice = String(o.voice || SHARE_TTS_ENV_DEFAULTS.voice || 'leo').trim() || 'leo';
  return {
    enabled,
    requireAuth,
    dailyLimit,
    maxChars,
    voice,
    // true when feature can actually run (switch on + key present + daily limit > 0)
    available: !!(enabled && dailyLimit > 0 && xaiKeyLooksConfigured()),
    hasXaiKey: xaiKeyLooksConfigured(),
    builtinVoices: BUILTIN_SHARE_VOICES,
  };
}

function getPublicShareTtsConfig() {
  const s = getShareTtsSettings();
  return {
    enabled: s.available, // client hides menu when false
    requireAuth: s.requireAuth,
    maxChars: s.maxChars,
    dailyLimit: s.dailyLimit,
    // Do not expose full custom/cloned IDs publicly if they look like long hashes;
    // still fine to expose short built-in names.
    voiceLabel: BUILTIN_SHARE_VOICES.find((v) => v.id === s.voice.toLowerCase())?.label
      || (s.voice.length <= 12 ? s.voice : 'Custom voice'),
    builtinVoices: BUILTIN_SHARE_VOICES,
  };
}

function saveShareTtsOverrides(partial) {
  const current = parseStoredShareTtsOverrides();
  const next = { ...current };
  if (typeof partial.enabled === 'boolean') next.enabled = partial.enabled;
  if (typeof partial.requireAuth === 'boolean') next.requireAuth = partial.requireAuth;
  if (partial.dailyLimit !== undefined && partial.dailyLimit !== null && partial.dailyLimit !== '') {
    next.dailyLimit = Math.max(0, parseInt(partial.dailyLimit, 10) || 0);
  }
  if (partial.maxChars !== undefined && partial.maxChars !== null && partial.maxChars !== '') {
    next.maxChars = Math.max(200, parseInt(partial.maxChars, 10) || 200);
  }
  if (partial.voice !== undefined && partial.voice !== null) {
    const v = String(partial.voice).trim();
    if (v) next.voice = v.slice(0, 128);
  }
  setAppSetting('share_tts', JSON.stringify(next));
  return getShareTtsSettings();
}

const shareTtsByIp = new Map(); // ip -> { day: 'YYYY-MM-DD', count: number }

function shareTtsDayKey() {
  return new Date().toISOString().slice(0, 10);
}

function getShareTtsClientIp(req) {
  return unspoofableClientIp(req);
}

function checkShareTtsQuota(ip) {
  const day = shareTtsDayKey();
  let row = shareTtsByIp.get(ip);
  if (!row || row.day !== day) {
    row = { day, count: 0 };
    shareTtsByIp.set(ip, row);
  }
  return row;
}

function optionalUserFromAuthHeader(req) {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return null;
    const payload = jwt.verify(token, JWT_SECRET);
    if (!payload?.email) return null;
    return db.prepare('SELECT * FROM users WHERE email = ?').get(normalizeEmail(payload.email)) || null;
  } catch (e) {
    return null;
  }
}

function resolveShareTtsVoiceId(_requested, settingsVoice) {
  // Admin/env voice only — clients cannot pick voices (cost control + clone support).
  return String(settingsVoice || 'leo').trim() || 'leo';
}

app.post('/api/share-tts', express.json({ limit: '24kb' }), async (req, res) => {
  try {
    const settings = getShareTtsSettings();

    if (!settings.enabled) {
      return res.status(403).json({
        error: 'Voice video is turned off by the site admin. You can still share as text.',
      });
    }
    if (settings.dailyLimit <= 0) {
      return res.status(403).json({
        error: 'Voice video daily limit is 0 (disabled). Share as text instead.',
      });
    }

    const authedUser = optionalUserFromAuthHeader(req);
    if (settings.requireAuth) {
      if (!authedUser || !userHasAccess(authedUser)) {
        return res.status(401).json({
          error: 'Sign in with an active account to create voice videos.',
          requireAuth: true,
        });
      }
    }
    if (!settings.hasXaiKey) {
      return res.status(503).json({
        error: 'Voice video is not configured on the server yet (missing XAI_API_KEY). You can still share as text.',
      });
    }

    const text = String(req.body?.text || '').replace(/\s+/g, ' ').trim();
    if (!text || text.length < 8) {
      return res.status(400).json({ error: 'Text is too short to narrate.' });
    }
    if (text.length > settings.maxChars) {
      return res.status(400).json({
        error: `Selection is too long for one voice video (max ${settings.maxChars} characters). Select fewer verses.`,
      });
    }

    const quotaKey = shareQuotaKey(req, authedUser);
    const quota = checkShareTtsQuota(quotaKey);
    if (quota.count >= settings.dailyLimit) {
      return res.status(429).json({
        error: `Daily voice-video limit reached (${settings.dailyLimit}/day). Share as text, or try again tomorrow.`,
      });
    }

    // Cap narration length so TTS cannot hang for minutes on long psalms
    const speakText = text.length > 1800 ? text.slice(0, 1800) + '…' : text;
    let voice = resolveShareTtsVoiceId(req.body?.voice, settings.voice);

    async function callXaiTts(voiceId) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 22000); // hard stop — client was stuck on "Preparing voice"
      try {
        const ttsRes = await fetch('https://api.x.ai/v1/tts', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${getXaiApiKey()}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            text: speakText,
            voice_id: voiceId,
            language: 'en',
            speed: 0.98,
            output_format: { codec: 'mp3', sample_rate: 24000, bit_rate: 128000 },
          }),
          signal: ac.signal,
        });
        return ttsRes;
      } finally {
        clearTimeout(timer);
      }
    }

    let ttsRes;
    try {
      ttsRes = await callXaiTts(voice);
    } catch (e) {
      if (e && e.name === 'AbortError') {
        return res.status(504).json({ error: 'Voice timed out. Try fewer verses, or share as image/text.' });
      }
      throw e;
    }

    // Custom/cloned voice may fail — fall back to leo once
    if (!ttsRes.ok && voice.toLowerCase() !== 'leo') {
      const errText = await ttsRes.text().catch(() => '');
      console.warn('[share-tts] voice failed, retrying leo', voice, ttsRes.status, errText.slice(0, 160));
      voice = 'leo';
      try {
        ttsRes = await callXaiTts('leo');
      } catch (e) {
        if (e && e.name === 'AbortError') {
          return res.status(504).json({ error: 'Voice timed out. Try fewer verses, or share as image/text.' });
        }
        throw e;
      }
    }

    if (!ttsRes.ok) {
      const errText = await ttsRes.text().catch(() => '');
      console.error('[share-tts] xAI TTS failed', ttsRes.status, errText.slice(0, 240));
      return res.status(502).json({
        error: 'Could not generate narration right now. Share as image instead, or try again.',
      });
    }

    const buf = Buffer.from(await ttsRes.arrayBuffer());
    if (!buf.length) {
      return res.status(502).json({ error: 'Empty audio from voice service.' });
    }

    quota.count += 1;
    shareTtsByIp.set(quotaKey, quota);

    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Share-TTS-Remaining', String(Math.max(0, settings.dailyLimit - quota.count)));
    return res.send(buf);
  } catch (err) {
    console.error('[share-tts]', err && err.message);
    return res.status(500).json({ error: 'Voice generation failed. Share as image instead.' });
  }
});

// Admin: read / update voice-video controls (live, no redeploy)
app.get('/api/admin/share-tts', (req, res) => {
  if (!requireAdmin(req, res)) return;
  res.json(getShareTtsSettings());
});

app.post('/api/admin/share-tts', express.json({ limit: '8kb' }), (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const body = req.body || {};
    const updated = saveShareTtsOverrides({
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      requireAuth: typeof body.requireAuth === 'boolean' ? body.requireAuth : undefined,
      dailyLimit: body.dailyLimit,
      maxChars: body.maxChars,
      voice: body.voice,
    });
    res.json({ ok: true, settings: updated });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Failed to save settings' });
  }
});

// === AI verse-correlated share backgrounds (optional, paid Imagine) ===
// ~$0.02/image with grok-imagine-image. Separate daily quota from voice TTS.
const SHARE_AI_BG_ENV_DEFAULTS = {
  enabled: envBool('SHARE_AI_BG_ENABLED', true),
  requireAuth: envBool('SHARE_AI_BG_REQUIRE_AUTH', true),
  dailyLimit: Math.max(0, envInt('SHARE_AI_BG_DAILY_LIMIT', 4)),
  model: (process.env.SHARE_AI_BG_MODEL || 'grok-imagine-image').trim() || 'grok-imagine-image',
};

const shareAiBgByIp = new Map();

function parseStoredShareAiBgOverrides() {
  try {
    const raw = getAppSetting('share_ai_bg');
    if (!raw) return {};
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : {};
  } catch (e) {
    return {};
  }
}

function getShareAiBgSettings() {
  const o = parseStoredShareAiBgOverrides();
  const enabled = typeof o.enabled === 'boolean' ? o.enabled : SHARE_AI_BG_ENV_DEFAULTS.enabled;
  const requireAuth = typeof o.requireAuth === 'boolean' ? o.requireAuth : SHARE_AI_BG_ENV_DEFAULTS.requireAuth;
  const dailyLimit = Number.isFinite(Number(o.dailyLimit))
    ? Math.max(0, parseInt(o.dailyLimit, 10))
    : SHARE_AI_BG_ENV_DEFAULTS.dailyLimit;
  const model = String(o.model || SHARE_AI_BG_ENV_DEFAULTS.model || 'grok-imagine-image').trim();
  return {
    enabled,
    requireAuth,
    dailyLimit,
    model,
    available: !!(enabled && dailyLimit > 0 && xaiKeyLooksConfigured()),
    hasXaiKey: xaiKeyLooksConfigured(),
    approxCostUsd: 0.02,
  };
}

function getPublicShareAiBgConfig() {
  const s = getShareAiBgSettings();
  return {
    enabled: s.available,
    requireAuth: s.requireAuth,
    dailyLimit: s.dailyLimit,
    approxCostUsd: s.approxCostUsd,
  };
}

function saveShareAiBgOverrides(partial) {
  const current = parseStoredShareAiBgOverrides();
  const next = { ...current };
  if (typeof partial.enabled === 'boolean') next.enabled = partial.enabled;
  if (typeof partial.requireAuth === 'boolean') next.requireAuth = partial.requireAuth;
  if (partial.dailyLimit !== undefined && partial.dailyLimit !== null && partial.dailyLimit !== '') {
    next.dailyLimit = Math.max(0, parseInt(partial.dailyLimit, 10) || 0);
  }
  if (partial.model) next.model = String(partial.model).trim().slice(0, 80);
  setAppSetting('share_ai_bg', JSON.stringify(next));
  return getShareAiBgSettings();
}

function checkShareAiBgQuota(ip) {
  const day = shareTtsDayKey();
  let row = shareAiBgByIp.get(ip);
  if (!row || row.day !== day) {
    row = { day, count: 0 };
    shareAiBgByIp.set(ip, row);
  }
  return row;
}

function buildVerseBackgroundPrompt({ reference, translation, text }) {
  const ref = String(reference || 'Scripture').trim().slice(0, 120);
  const body = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 420);
  const theme = body || ref;
  return [
    `Vertical 9:16 cinematic sacred illustration inspired by the Bible passage ${ref}.`,
    `Visual mood and imagery that correlates with this text (do not paint letters or words): ${theme}`,
    `Reverent Christian aesthetic, soft golden light, atmospheric depth, high quality, photoreal or painterly fine art.`,
    `Leave the lower center somewhat open/soft for overlaying a text card later.`,
    `No text, no letters, no watermarks, no logos, no UI, no captions.`,
  ].join(' ');
}

app.post('/api/share-bg-image', express.json({ limit: '24kb' }), async (req, res) => {
  try {
    const settings = getShareAiBgSettings();
    if (!settings.enabled || settings.dailyLimit <= 0) {
      return res.status(403).json({ error: 'AI verse backgrounds are turned off by the admin.' });
    }
    const authedUser = optionalUserFromAuthHeader(req);
    if (settings.requireAuth) {
      if (!authedUser || !userHasAccess(authedUser)) {
        return res.status(401).json({ error: 'Sign in to use AI verse backgrounds.', requireAuth: true });
      }
    }
    if (!settings.hasXaiKey) {
      return res.status(503).json({ error: 'AI backgrounds need XAI_API_KEY on the server.' });
    }

    const reference = String(req.body?.reference || '').trim().slice(0, 160);
    const translation = String(req.body?.translation || '').trim().slice(0, 40);
    const text = String(req.body?.text || '').replace(/\s+/g, ' ').trim().slice(0, 800);
    if (!reference && !text) {
      return res.status(400).json({ error: 'Reference or verse text required.' });
    }

    const quotaKey = shareQuotaKey(req, authedUser);
    const quota = checkShareAiBgQuota(quotaKey);
    if (quota.count >= settings.dailyLimit) {
      return res.status(429).json({
        error: `Daily AI background limit reached (${settings.dailyLimit}/day). Use the classic brand background instead.`,
      });
    }

    const prompt = buildVerseBackgroundPrompt({ reference, translation, text });
    const model = settings.model.includes('imagine') ? settings.model : 'grok-imagine-image';

    // Match working console shape: model + prompt + n + aspect_ratio (no response_format)
    const imgRes = await fetch('https://api.x.ai/v1/images/generations', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${getXaiApiKey()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        prompt,
        n: 1,
        aspect_ratio: '9:16',
      }),
    });

    const rawText = await imgRes.text().catch(() => '');
    if (!imgRes.ok) {
      console.error('[share-bg-image] xAI failed', imgRes.status, rawText.slice(0, 400));
      return res.status(502).json({
        error: `AI image failed (${imgRes.status}). Your xAI key may not include Imagine, or the service is busy. Use classic brand background.`,
        detail: rawText.slice(0, 200),
      });
    }

    let data = {};
    try { data = JSON.parse(rawText); } catch (e) {
      return res.status(502).json({ error: 'AI image returned non-JSON.' });
    }
    const item = Array.isArray(data?.data) ? data.data[0] : null;
    let imageUrl = item?.url || data?.url || null;
    let b64 = item?.b64_json || null;

    if (!imageUrl && !b64 && data?.images?.[0]) {
      imageUrl = data.images[0].url || null;
      b64 = data.images[0].b64_json || null;
    }

    if (!imageUrl && !b64) {
      console.error('[share-bg-image] unexpected response', rawText.slice(0, 400));
      return res.status(502).json({ error: 'AI image response missing image data.' });
    }

    // Fetch remote URL and return bytes so the browser canvas is not CORS-tainted
    let buf;
    let contentType = item?.mime_type || 'image/jpeg';
    if (b64) {
      buf = Buffer.from(b64, 'base64');
    } else {
      const remote = await fetch(imageUrl);
      if (!remote.ok) {
        return res.status(502).json({ error: 'Could not download generated image from xAI.' });
      }
      contentType = remote.headers.get('content-type') || contentType;
      buf = Buffer.from(await remote.arrayBuffer());
    }

    if (!buf.length) {
      return res.status(502).json({ error: 'Empty AI image.' });
    }

    quota.count += 1;
    shareAiBgByIp.set(quotaKey, quota);

    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Share-AI-BG-Remaining', String(Math.max(0, settings.dailyLimit - quota.count)));
    return res.send(buf);
  } catch (err) {
    console.error('[share-bg-image]', err && err.message);
    return res.status(500).json({ error: 'AI background generation failed.' });
  }
});

app.get('/api/admin/share-ai-bg', (req, res) => {
  if (!requireAdmin(req, res)) return;
  res.json(getShareAiBgSettings());
});

app.post('/api/admin/share-ai-bg', express.json({ limit: '4kb' }), (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const body = req.body || {};
    const updated = saveShareAiBgOverrides({
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      requireAuth: typeof body.requireAuth === 'boolean' ? body.requireAuth : undefined,
      dailyLimit: body.dailyLimit,
      model: body.model,
    });
    res.json({ ok: true, settings: updated });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Failed to save' });
  }
});

// === TTS: browser built-in system voices only (window.speechSynthesis) for in-app chat ===
app.get('/api/debug/tts', (req, res) => {
  const s = getShareTtsSettings();
  res.json({
    chatTts: 'disabled (browser speechSynthesis only)',
    shareTts: s,
    shareAiBg: getShareAiBgSettings(),
  });
});

app.post('/api/tts', (req, res) => {
  return res.status(400).json({
    error: 'Server TTS disabled for chat. This app uses device voices in-app. Use /api/share-tts for reader voice videos only.'
  });
});

// Simple admin (password protected via /admin UI or curls, for your full control to cut off/grant)
app.post('/api/admin/login', (req, res) => {
  const ip = getClientIp(req);
  const lockKey = `admin:${ip}`;
  const locked = adminLoginLockout.isLocked(lockKey);
  if (locked.locked) {
    const retryAfterSec = Math.ceil(locked.retryAfterMs / 1000);
    res.set('Retry-After', String(retryAfterSec));
    return res.status(429).json({
      error: 'Too many login attempts. Try again later.',
      retryAfterSec,
    });
  }

  const provided = req.body && req.body.password;
  if (!timingSafeEqualString(provided, ADMIN_PASSWORD)) {
    const after = adminLoginLockout.recordFailure(lockKey);
    if (after.locked) {
      const retryAfterSec = Math.ceil(after.retryAfterMs / 1000);
      res.set('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: 'Too many login attempts. Try again later.',
        retryAfterSec,
      });
    }
    return res.status(401).json({ error: 'Bad password' });
  }

  adminLoginLockout.recordSuccess(lockKey);
  const adminToken = jwt.sign({ role: 'admin' }, JWT_SECRET, { expiresIn: '4h' });
  res.json({ token: adminToken });
});

function requireAdmin(req, res) {
  const adminToken = req.headers.authorization?.split(' ')[1];
  try {
    const payload = jwt.verify(adminToken, JWT_SECRET);
    if (payload.role !== 'admin') throw new Error();
    return true;
  } catch {
    res.status(401).json({ error: 'Admin required' });
    return false;
  }
}

app.get('/api/admin/users', (req, res) => {
  if (!requireAdmin(req, res)) return;

  const users = db.prepare('SELECT id, email, status, trial_end, access_granted, manual_free, group_name, created_at FROM users ORDER BY created_at DESC').all();
  res.json(users);
});

app.post('/api/admin/delete-user', (req, res) => {
  if (!requireAdmin(req, res)) return;

  const email = (req.body.email || '').toLowerCase().trim();
  if (!email) return res.status(400).json({ error: 'Email required' });

  const user = db.prepare('SELECT id, email FROM users WHERE email = ?').get(email);
  if (!user) return res.status(404).json({ error: 'User not found' });

  db.prepare('DELETE FROM magic_tokens WHERE email = ?').run(email);
  db.prepare('DELETE FROM users WHERE email = ?').run(email);
  console.log(`[admin] deleted user ${email}`);
  res.json({ success: true, deleted: email });
});

app.post('/api/admin/set-access', (req, res) => {
  if (!requireAdmin(req, res)) return;

  const { email, access_granted, manual_free } = req.body;
  const before = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  const clearingFree = isManualFree(before) && !manual_free;
  // Remove free reads only the free forever shadow (whop_status, whop_trial_end, whop_event_at).
  const decision = clearingFree ? removeFreeDecision(before) : null;
  if (decision && decision.blocked) {
    console.log(`[admin] refused Remove free for ${before.email}: whop_status ${before.whop_status || 'none'}, stripe ${before.stripe_subscription_id ? 'on record' : 'none'}`);
    return res.status(409).json({ error: decision.blocked });
  }
  db.prepare(`
    UPDATE users SET access_granted = ?, manual_free = ? WHERE email = ?
  `).run(!!access_granted ? 1 : 0, !!manual_free ? 1 : 0, email);
  if (clearingFree) {
    // Remove free: a live Whop membership keeps access, an unambiguous dead state must pay. No email.
    db.prepare('UPDATE users SET status = ?, trial_end = ? WHERE id = ?').run(decision.status, decision.trialEnd, before.id);
    console.log(`[admin] removed free forever from ${before.email}; status ${decision.status} (whop_status ${before.whop_status || 'none'})`);
  }
  res.json({ success: true });
});

// Admin-gated tester invite (no password overwrite, no session JWT).
app.post('/api/admin/create-special-tester', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const email = normalizeEmail(req.body?.email);
    if (!isAcceptableAccountEmail(email)) return res.status(400).json({ error: 'Valid email required' });
    const days = capTrialDays(req.body?.days, TESTER_TRIAL_DAYS, MAX_ADMIN_TRIAL_DAYS);
    const group = String(req.body?.group_name || '').trim().slice(0, 120) || null;
    const trialEnd = trialEndIsoFromDays(days);

    let user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (isManualFree(user)) {
      return res.json({ success: true, email: user.email, message: `${user.email} is free forever. Tester access was not applied and no email was sent.` });
    }
    if (!user) {
      db.prepare(`
        INSERT INTO users (email, status, trial_end, access_granted, group_name)
        VALUES (?, 'trialing', ?, 1, ?)
      `).run(email, trialEnd, group);
    } else {
      db.prepare(`
        UPDATE users SET status = 'trialing', trial_end = ?, access_granted = 1, group_name = COALESCE(?, group_name)
        WHERE id = ?
      `).run(trialEnd, group, user.id);
    }
    user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);

    const token = require('crypto').randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    db.prepare('INSERT OR REPLACE INTO magic_tokens (token, email, expires_at) VALUES (?, ?, ?)').run(token, email, expires);
    try {
      await sendMagicLink(email, token, { isTester: true });
    } catch (emailErr) {
      console.error('create-special-tester magic email error (non-fatal):', emailErr);
    }

    res.json({
      success: true,
      email: user.email,
      message: `Tester access (${days} days) ready for ${user.email}. Magic link emailed. Existing password was not changed.`,
    });
  } catch (err) {
    console.error('create-special-tester error:', err);
    res.status(500).json({ error: 'Could not create special tester.' });
  }
});

function whopMembershipIdFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const direct = payload.membership && typeof payload.membership === 'object' ? payload.membership.id : '';
  if (direct) return String(direct).trim();
  const nested = payload.data && payload.data.membership && typeof payload.data.membership === 'object'
    ? payload.data.membership.id
    : '';
  if (nested) return String(nested).trim();
  if (payload.id) return String(payload.id).trim();
  return '';
}

function isDeletedWhopMembership(membershipId) {
  const id = String(membershipId || '').trim();
  if (!id) return false;
  try {
    return !!db.prepare('SELECT 1 AS ok FROM deleted_whop_memberships WHERE membership_id = ?').get(id);
  } catch (err) {
    return false;
  }
}

async function activateWhopMembership(payload, source = 'webhook', options = {}) {
  const tombstoneId = whopMembershipIdFromPayload(payload);
  if (tombstoneId && isDeletedWhopMembership(tombstoneId)) {
    console.log(`[whop:tombstone] ignored ${source} for deleted membership ${tombstoneId}`);
    return null;
  }
  if (!whopMembershipIsAllowed(payload)) {
    console.warn(
      `[whop:${source}] ignored membership for plan ${whopPayloadPlanId(payload)} — not in WHOP_PLAN_IDS (${whopPlanIds().join(',')})`
    );
    return null;
  }

  const email = whopPayloadEmail(payload);
  if (!email) {
    console.warn(
      `[whop:${source}] membership ${payload?.id || '(unknown)'} missing email — check Whop webhook permissions include member:email:read`
    );
    return null;
  }

  const mappedStatus = mapWhopStatusToUserStatus(payload?.status);
  const accessGranted = ['trialing', 'active'].includes(mappedStatus) ? 1 : 0;
  const membershipId = payload?.id || null;
  const memberId = payload?.member?.id || null;
  const renewalEnd = payload?.renewal_period_end || null;
  const serverTrialEnd = trialEndIsoFromDays(checkoutTrialDays(undefined, TRIAL_DAYS));

  let user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (isManualFree(user) && !accessGranted) return user;
  const nextTrialEnd = accessGranted
    ? (renewalEnd || (user && user.trial_end) || serverTrialEnd)
    : (renewalEnd || (user && user.trial_end) || null);

  if (!user) {
    db.prepare(`
      INSERT INTO users (email, status, trial_end, access_granted, whop_membership_id, whop_member_id)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(email, mappedStatus, nextTrialEnd, accessGranted, membershipId, memberId);
    user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  } else if (isManualFree(user)) {
    // Free forever: apply access and membership ids, keep status and trial_end.
    db.prepare(`
      UPDATE users
      SET access_granted = ?,
          whop_membership_id = COALESCE(?, whop_membership_id),
          whop_member_id = COALESCE(?, whop_member_id)
      WHERE id = ?
    `).run(accessGranted, membershipId, memberId, user.id);
    user = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  } else {
    db.prepare(`
      UPDATE users
      SET status = ?,
          access_granted = ?,
          whop_membership_id = COALESCE(?, whop_membership_id),
          whop_member_id = COALESCE(?, whop_member_id),
          trial_end = COALESCE(?, trial_end)
      WHERE id = ?
    `).run(mappedStatus, accessGranted, membershipId, memberId, nextTrialEnd, user.id);
    user = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  }

  if (!accessGranted) {
    console.log(`[whop:${source}] deactivated ${email} (${mappedStatus})`);
    return user;
  }

  if (options.sendLoginEmail === false || isManualFree(user)) {
    console.log(`[whop:${source}] activated ${email} (${mappedStatus})`);
    return user;
  }

  const token = require('crypto').randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  db.prepare('INSERT OR REPLACE INTO magic_tokens (token, email, expires_at) VALUES (?, ?, ?)').run(token, email, expires);

  try {
    await sendMagicLink(email, token, {
      subject: 'Your Word in Context trial is ready — log in here',
      htmlPrefix: `<p>Your Whop checkout is complete and your <strong>${TRIAL_DAYS}-day trial</strong> is active.</p>`
    });
    console.log(`[whop:${source}] activated ${email} (${mappedStatus}) and sent login link`);
  } catch (emailErr) {
    console.error(`[whop:${source}] activated ${email} but login email failed:`, emailErr);
  }

  return user;
}

async function handleWhopTrialEndingSoon(payload, source = 'webhook') {
  if (!whopMembershipIsAllowed(payload)) return null;

  const email = whopPayloadEmail(payload);
  if (!email) {
    console.warn(`[whop:${source}] trial_ending_soon missing email`);
    return null;
  }
  if (isManualFree(db.prepare('SELECT manual_free FROM users WHERE email = ?').get(email))) return null;

  const manageUrl = whopPayloadManageUrl(payload);
  const trialEnd = formatWhopDate(payload?.renewal_period_end) || 'soon';
  const loginUrl = `${APP_BASE_URL}/`;

  await sendWhopNotificationEmail(email, {
    subject: 'Your Word in Context free trial ends soon',
    html: `
      <p>Hi — your <strong>free trial</strong> for <strong>The Word in Context</strong> ends on <strong>${trialEnd}</strong>.</p>
      <p>After that, your subscription continues automatically at the plan you chose (monthly or yearly) unless you cancel before the trial ends.</p>
      <p><a href="${manageUrl}">Manage or cancel your subscription</a></p>
      <p><a href="${loginUrl}">Open The Word in Context</a></p>
      <p><small>Questions? Email <a href="mailto:hello@stewardoftheking.com">hello@stewardoftheking.com</a>. We will never sell your information.</small></p>
    `,
  });
  console.log(`[whop:${source}] trial-ending reminder sent to ${email}`);
  return email;
}

async function handleWhopPaymentFailed(payload, source = 'webhook', shadow = null) {
  if (!whopMembershipIsAllowed(payload)) return null;

  const email = whopPayloadEmail(payload);
  if (!email) {
    console.warn(`[whop:${source}] payment.failed missing email`);
    return null;
  }

  const manageUrl = whopPayloadManageUrl(payload);
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (isManualFree(user)) return null;
  // Only a renewal failure for this row's own stored membership, in order, marks it past_due.
  if (user && whopPaymentFailedMarksPastDue(user, payload, shadow, email)) {
    db.prepare(`UPDATE users SET status = 'past_due' WHERE id = ?`).run(user.id);
    console.log(`[whop:${source}] marked ${email} past_due (access kept up to 7 days while Whop retries)`);
  } else if (user) {
    console.log(`[whop:${source}] payment.failed left ${email} unchanged (not a renewal of its stored membership, or stale)`);
  }

  await sendWhopNotificationEmail(email, {
    subject: 'Action needed — Word in Context payment failed',
    html: `
      <p>We couldn't process your latest payment for <strong>The Word in Context</strong>.</p>
      <p>Please update your payment method so your access isn't interrupted:</p>
      <p><a href="${manageUrl}">Update payment method</a></p>
      <p><a href="${APP_BASE_URL}/">Return to The Word in Context</a></p>
      <p><small>Need help? Email <a href="mailto:hello@stewardoftheking.com">hello@stewardoftheking.com</a>.</small></p>
    `,
  });
  console.log(`[whop:${source}] payment-failed notice sent to ${email}`);
  return email;
}

async function activateStripeCheckoutSession(session, source = 'webhook') {
  const email = normalizeEmail(session.metadata?.email || session.customer_email);
  if (!email) {
    console.warn(`[stripe:${source}] checkout session ${session.id} missing email metadata`);
    return null;
  }

  let user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user && session.customer && stripe) {
    user = db.prepare('SELECT * FROM users WHERE stripe_customer_id = ?').get(session.customer);
  }
  if (!user) {
    console.warn(`[stripe:${source}] no local user for checkout session ${session.id} (${email})`);
    return null;
  }
  if (isManualFree(user)) return user;

  const subscriptionId = typeof session.subscription === 'string' ? session.subscription : session.subscription?.id;
  db.prepare(`
    UPDATE users
    SET status = 'trialing',
        access_granted = 1,
        trial_end = COALESCE(trial_end, ?),
        stripe_customer_id = COALESCE(?, stripe_customer_id),
        stripe_subscription_id = COALESCE(?, stripe_subscription_id)
    WHERE id = ?
  `).run(
    trialEndIsoFromDays(checkoutTrialDays(undefined, TRIAL_DAYS)),
    session.customer || null,
    subscriptionId || null,
    user.id
  );

  user = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);

  const token = require('crypto').randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  db.prepare('INSERT OR REPLACE INTO magic_tokens (token, email, expires_at) VALUES (?, ?, ?)').run(token, email, expires);

  try {
    await sendMagicLink(email, token, {
      subject: 'Your Word in Context trial is ready — log in here',
      htmlPrefix: `<p>Your Stripe checkout is complete and your <strong>${TRIAL_DAYS}-day trial</strong> is active.</p>`
    });
    console.log(`[stripe:${source}] activated ${email} and sent login link`);
  } catch (emailErr) {
    console.error(`[stripe:${source}] activated ${email} but login email failed:`, emailErr);
  }

  return user;
}

// Backup path when webhooks are missing/misconfigured: success page can confirm checkout directly.
app.post('/api/complete-checkout', async (req, res) => {
  try {
    const { sessionId, email: rawEmail } = req.body || {};
    const provider = paymentProvider();

    if (provider === 'whop') {
      const email = normalizeEmail(rawEmail);
      if (!email) return res.status(400).json({ error: 'email required' });

      const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      if (!user) {
        // Validate new input only. An existing row is matched by its normalized email
        // even when that stored address would fail the current signup rules.
        if (!isAcceptableAccountEmail(email)) return res.status(400).json({ error: 'email required' });
        return res.status(404).json({ error: 'No account found for that email. Use the trial form first, then complete Whop checkout with the same email.' });
      }

      if (!user.access_granted || !['trialing', 'active', 'free'].includes(user.status)) {
        return res.status(400).json({
          error: 'Checkout is still processing. Wait a moment, refresh, or use Log in at the top with the email + password you chose.'
        });
      }

      return res.json({
        success: true,
        email: user.email,
        message: 'Trial active. Check your email for a secure login link, or use the Log in button with the password you chose.'
      });
    }

    if (!stripeConfigured()) {
      return res.status(503).json({ error: 'Payments are not configured on this server.' });
    }
    if (!sessionId) return res.status(400).json({ error: 'sessionId required' });

    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (session.payment_status !== 'paid' && session.status !== 'complete') {
      return res.status(400).json({ error: 'Checkout is not complete yet. Refresh in a moment or use Log in at the top.' });
    }

    const user = await activateStripeCheckoutSession(session, 'complete-checkout');
    if (!user) return res.status(404).json({ error: 'Account not found for this checkout session.' });

    res.json({
      success: true,
      email: user.email,
      message: 'Trial activated. Check your email for a secure login link, or use the Log in button with the password you chose.'
    });
  } catch (err) {
    console.error('complete-checkout error:', err);
    res.status(500).json({ error: err?.message || 'Could not finalize checkout' });
  }
});

// Stripe webhook (for subscription updates)
app.post('/api/stripe-webhook', async (req, res) => {
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) {
    return res.status(503).send('Stripe webhook not configured');
  }

  const sig = req.headers['stripe-signature'];
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature error:', err);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    if (event.type === 'checkout.session.completed') {
      await activateStripeCheckoutSession(event.data.object, 'webhook');
    }

    if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
      const sub = event.data.object;
      const customerId = sub.customer;
      const user = db.prepare('SELECT * FROM users WHERE stripe_customer_id = ?').get(customerId);
      if (user && !isManualFree(user)) {
        if (sub.status === 'trialing' && sub.trial_end) {
          db.prepare('UPDATE users SET trial_end = ? WHERE id = ?').run(new Date(sub.trial_end * 1000).toISOString(), user.id);
        }
        db.prepare(`
          UPDATE users SET status = ?, stripe_subscription_id = COALESCE(?, stripe_subscription_id)
          WHERE id = ?
        `).run(sub.status, sub.id, user.id);
      }
    }
  } catch (err) {
    console.error('Webhook handler error:', err);
    return res.status(500).json({ error: 'Webhook handler failed' });
  }

  res.json({ received: true });
});

const WHOP_SHADOW_EVENTS = new Set([
  'membership.activated', 'membership.went_valid', 'membership.created',
  'membership.deactivated', 'membership.went_invalid', 'membership.canceled',
  'payment.succeeded', 'payment.failed', 'membership.trial_ending_soon',
]);

/**
 * Email whose free forever shadow this event updates, or null (other types, other
 * plans, no email). metadata.email is not used here: checkout metadata is not a
 * Whop account identity, so it must not move another account's shadow.
 */
function whopShadowEmail(type, data) {
  if (!WHOP_SHADOW_EVENTS.has(type) || !data || typeof data !== 'object') return null;
  const subject = type === 'payment.succeeded' && data.membership && typeof data.membership === 'object' ? data.membership : data;
  if (!whopMembershipIsAllowed(subject) || !whopMembershipIsAllowed(data)) return null;
  const email = (p) => whopPayloadEmail({ ...p, metadata: undefined });
  return email(subject) || email(data) || null;
}

/**
 * Update the free forever shadow for one row in one synchronous transaction: read
 * the row, decide (whopShadowUpdate), write. The read and the whop_event_at claim
 * cannot interleave with another event. asNew: the row was created by this event,
 * so its Whop ids came from this event, not from earlier Whop state. Returns the reason, or null.
 */
const applyWhopShadow = db.transaction((email, type, event, data, headerTimestamp, asNew) => {
  const row = db.prepare('SELECT id, whop_status, whop_trial_end, whop_event_at, whop_membership_id FROM users WHERE email = ?').get(email);
  if (!row) return null;
  // A row this event created has no earlier Whop state, unless another event already wrote it meanwhile.
  const before = asNew && row.whop_status == null && row.whop_event_at == null ? { id: row.id } : row;
  const ev = whopShadowFromEvent(type, event, data, headerTimestamp, before);
  const { patch, reason } = whopShadowUpdate(before, ev);
  if (patch) {
    db.prepare('UPDATE users SET whop_status = ?, whop_trial_end = ?, whop_event_at = ? WHERE id = ?')
      .run(patch.whop_status, patch.whop_trial_end, patch.whop_event_at, row.id);
  }
  return reason;
});

/** Returns { email, reason } for the payment handlers, or null when the update failed. */
function recordWhopShadow(email, type, event, data, headerTimestamp, asNew) {
  try {
    const reason = applyWhopShadow(email, type, event, data, headerTimestamp, asNew);
    if (reason) console.log(`[whop:shadow] ${type} for ${email}: ${reason}`);
    return { email, reason };
  } catch (err) {
    // A failed shadow update must not grant anything: payment events then change no status.
    console.error('[whop:shadow] update failed:', err.message);
    return null;
  }
}

/**
 * payment.succeeded for the row's own stored membership, after a failed payment:
 * set status back to active. access_granted is left as it is, so an admin revoke stands.
 * Returns true when it cleared past_due.
 */
function clearWhopPastDue(data, shadow) {
  if (!shadow) return false;
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(shadow.email);
  if (!whopPaymentSucceededClearsPastDue(user, data, shadow, shadow.email)) return false;
  db.prepare(`UPDATE users SET status = 'active' WHERE id = ? AND status = 'past_due'`).run(user.id);
  console.log(`[whop:webhook-payment] cleared past_due for ${shadow.email} (payment.succeeded on its own membership)`);
  return true;
}

app.post('/api/whop-webhook', async (req, res) => {
  if (!whopWebhookConfigured()) {
    console.error('[whop:webhook] WHOP_WEBHOOK_SECRET missing — set it on Render to the secret from Whop Developer → Webhooks');
    return res.status(503).send('Whop webhook not configured');
  }

  let event;
  try {
    event = verifyWhopWebhook(req.body, req.headers);
  } catch (err) {
    console.error('Whop webhook signature error:', err.message);
    console.error('[whop:webhook] tip: URL must be https://www.thewordincontext.org/api/whop-webhook (use www — bare domain redirects). Secret must match the Whop dashboard webhook secret exactly (usually starts with whsec_).');
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    const type = event?.type;
    // Some Whop API versions put the membership object at the root after unwrap
    const data = event?.data != null ? event.data : event;
    const tombstoneId = whopMembershipIdFromPayload(data);
    if (tombstoneId && isDeletedWhopMembership(tombstoneId)) {
      console.log(`[whop:tombstone] ignored ${type || '(none)'} for deleted membership ${tombstoneId}`);
      return res.json({ received: true });
    }
    console.log(`[whop:webhook] received type=${type || '(none)'} plan=${whopPayloadPlanId(data) || 'n/a'} email=${whopPayloadEmail(data) || 'n/a'}`);

    // Free forever shadow first, for an existing row. Its outcome (stale, other membership)
    // gates the payment.failed and payment.succeeded status writes below.
    const headerTimestamp = normalizeWebhookHeaders(req.headers)['webhook-timestamp'];
    const shadowEmail = whopShadowEmail(type, data);
    const shadowRowExisted = !!shadowEmail && !!db.prepare('SELECT 1 FROM users WHERE email = ?').get(shadowEmail);
    const shadow = shadowRowExisted ? recordWhopShadow(shadowEmail, type, event, data, headerTimestamp, false) : null;

    if (type === 'membership.activated' || type === 'membership.went_valid' || type === 'membership.created') {
      await activateWhopMembership(data, 'webhook');
    } else if (type === 'membership.deactivated' || type === 'membership.went_invalid' || type === 'membership.canceled') {
      await activateWhopMembership({ ...data, status: 'canceled' }, 'webhook', { sendLoginEmail: false });
    } else if (type === 'payment.succeeded' && clearWhopPastDue(data, shadow)) {
      // The row's own membership paid after a failure: past_due cleared, nothing else to do.
    } else if (type === 'payment.succeeded') {
      const membership = data?.membership || data;
      if (membership?.id || membership?.status || membership?.user || membership?.member) {
        await activateWhopMembership(membership, 'webhook-payment');
      } else {
        const email = whopPayloadEmail(data);
        if (!whopMembershipIsAllowed(data)) {
          console.warn(`[whop:webhook-payment] ignored email only payment.succeeded for plan ${whopPayloadPlanId(data)}; not in WHOP_PLAN_IDS`);
        } else if (email) {
          const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
          if (isManualFree(user)) {
            console.log(`[whop:webhook-payment] ${email} is free forever; payment.succeeded left the row unchanged`);
          } else if (user) {
            db.prepare(`UPDATE users SET status = 'active', access_granted = 1 WHERE id = ?`).run(user.id);
            console.log(`[whop:webhook-payment] marked ${email} active from payment.succeeded`);
          } else {
            console.warn(`[whop:webhook-payment] payment.succeeded for unknown email ${email} — no user row yet`);
          }
        } else {
          console.warn('[whop:webhook-payment] payment.succeeded with no email in payload');
        }
      }
    } else if (type === 'membership.trial_ending_soon') {
      await handleWhopTrialEndingSoon(data, 'webhook');
    } else if (type === 'payment.failed') {
      await handleWhopPaymentFailed(data, 'webhook', shadow);
    } else {
      console.log(`[whop:webhook] ignored event type=${type}`);
    }
    if (shadowEmail && !shadowRowExisted) recordWhopShadow(shadowEmail, type, event, data, headerTimestamp, true);
  } catch (err) {
    console.error('Whop webhook handler error:', err);
    return res.status(500).json({ error: 'Webhook handler failed' });
  }

  // Always 2xx quickly so Whop does not retry on unknown event types
  res.json({ received: true });
});

// Public health for webhook setup (no secrets). Useful when debugging Whop dashboard failures.
app.get('/api/whop-webhook', (req, res) => {
  res.json({
    ok: true,
    endpoint: 'POST /api/whop-webhook',
    preferredUrl: 'https://www.thewordincontext.org/api/whop-webhook',
    configured: whopWebhookConfigured(),
    paymentProvider: paymentProvider(),
    planIdsConfigured: whopPlanIds().length,
    tip: 'In Whop Dashboard → Developer → Webhooks use https://www.thewordincontext.org/api/whop-webhook. Paste the FULL webhook secret into Render WHOP_WEBHOOK_SECRET (ws_… or whsec_… — do not strip the prefix). Subscribe to membership.activated, membership.deactivated, payment.succeeded, payment.failed, membership.trial_ending_soon.',
  });
});

// Simple success page after checkout (Whop redirect or Stripe session_id).
// session_id and email are read in public/success-checkout.js from the query string.
app.get('/success', (req, res) => {
  const provider = paymentProvider() === 'whop' ? 'whop' : 'stripe';
  const paymentLabel = provider === 'whop' ? 'Whop' : 'Stripe';
  const checkoutScript = provider === 'whop'
    ? '<script src="/success-checkout.js" data-payment-provider="whop"></script>'
    : '<script src="/success-checkout.js" data-payment-provider="stripe"></script>';
  res.send(`
    <html><head><title>Success - The Word in Context</title></head><body style="font-family:sans-serif;padding:40px;max-width:600px;margin:0 auto;">
    <h1>🎉 Payment successful!</h1>
    <p>Your ${TRIAL_DAYS}-day trial has started.</p>
    <p id="status">Finalizing your account...</p>
    <p><a href="/">Return to home</a> and use the <strong>Log in</strong> button with the email + password you chose.</p>
    <p><a href="/app">Open the App</a></p>
    <p style="margin-top:20px;"><small>Domain: thewordincontext.org</small></p>
    <p><small>We will never sell your information. Chats stay in your browser only. Payments handled securely by ${paymentLabel}.</small></p>
    ${checkoutScript}
    </body></html>
  `);
});


// Login page that handles magic token and stores it for the app.
// The token is read in public/login-verify.js from the query string.
// No token: send the visitor to the home login modal. Token present: same page as before.
app.get('/login', (req, res) => {
  if (!req.query.token) {
    return res.redirect(302, '/?auth=login');
  }
  res.send(`
    <html><head><title>Logging in — The Word in Context</title></head><body style="font-family:sans-serif;padding:40px;max-width:520px;margin:0 auto;">
    <h2>The Word in Context</h2>
    <p>Verifying your login link...</p>
    <script src="/login-verify.js"></script>
    </body></html>
  `);
});

// Public signup and register URLs open the home trial form. Fixed local targets only.
app.get('/signup', (req, res) => {
  res.redirect(302, '/?auth=signup');
});
app.get('/register', (req, res) => {
  res.redirect(302, '/?auth=signup');
});

// === Main chat endpoint (secure proxy) ===
// Authenticated users: full app chat. Anonymous: only landing teaser (landingTeaser: true), server-capped.
app.post('/api/chat', (req, res, next) => {
  const authHeader = req.headers.authorization;
  const hasToken = authHeader && authHeader.startsWith('Bearer ');
  const landingTeaser = !!(req.body && req.body.landingTeaser);

  // Landing popup teaser always uses the capped path — ignore stale browser tokens.
  if (landingTeaser) {
    const ip = getClientIp(req);
    const remaining = landingTeaserRemaining(ip);
    if (remaining <= 0) {
      return res.status(429).json({
        error: 'Your free preview question is used for today. Start a 7-day trial or an invite-only 14-day tester account for unlimited study.',
        signupUrl: '/#signup',
        demoRemaining: 0,
        demoLimit: DEMO_LIMIT,
        teaserExhausted: true,
      });
    }
    if (!checkDemoThrottle(ip)) {
      return res.status(429).json({
        error: 'Too many requests. Please wait a moment and try again.',
        demoRemaining: remaining,
        demoLimit: DEMO_LIMIT,
      });
    }
    req.landingTeaser = true;
    return next();
  }

  if (hasToken) {
    return requireAuth(req, res, next);
  }

  return res.status(401).json({
    error: 'Log in or start a free trial to use the full app.',
    signupUrl: '/#signup',
    requiresAuth: true,
  });
}, async (req, res) => {
  try {
    const { messages, defaultTranslation } = req.body;

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'messages array required' });
    }

    if (!getXaiApiKey()) {
      return res.status(500).json({ error: 'Server not configured with XAI_API_KEY' });
    }

    // User-selected default English translation from Voice Settings (client sends defaultTranslation).
    // Only translations actually available on bible.helloao.org (no NASB/ESV/NKJV there).
    const ALLOWED_ENGLISH_TRANS = new Set(['BSB', 'eng_kjv', 'eng_net', 'eng_dby', 'eng_asv', 'eng_ylt', 'ENGWEBP']);
    const englishTrans = ALLOWED_ENGLISH_TRANS.has(defaultTranslation) ? defaultTranslation : 'BSB';

    // === Scripture grounding: fetch live text for refs in the CURRENT question ===
    // extractRefs / selectStudyOrderRefs / isWordStudyFollowUp come from lib/scripture-refs.js
    // (chapter-only + aliases). Do NOT carry old refs into unrelated new questions.

    function isFollowUpToPriorPassage(text) {
      if (!text || typeof text !== 'string') return false;
      if (extractRefs(text).length > 0) return false;
      const t = text.toLowerCase().trim();
      return /\b(that|this|it|those|these|the verse|the passage|same (verse|passage|chapter)|explain (more|further|that)|go deeper|tell me more|elaborate|expand on)\b/.test(t)
        || /\bwhat about (it|that|verse|this)\b/.test(t)
        || /\b(but you just said|you just said|what about what)\b/.test(t);
    }

    // selectStudyOrderRefs imported from lib/scripture-refs.js
    // Divorce/remarriage study order pins Matthew 19:9 and 1 Corinthians 7:15
    // so the fetch cap cannot drop their live BSB + SBL blocks.

    function isTopicalScriptureRequest(text) {
      if (!text || typeof text !== 'string') return false;
      if (extractRefs(text).length > 0) return false;
      const t = text.toLowerCase();
      return /\b(verses?|passages?|scriptures?|what does the bible say|bible say about|tell me about|scripture about|passages about|verses about)\b/.test(t)
        || /\babout\s+(healing|faith|love|fear|peace|marriage|adultery|fornication|sexual immorality|salvation|forgiveness|prayer|wisdom|hope|sin|grace|mercy|judgment|angels|demons|money|work|family|children|death|resurrection)\b/.test(t)
        || /\b(sex outside (of )?marriage|what does the bible say about sex)\b/.test(t);
    }

    const userMessages = messages.filter(m => m.role === 'user');
    const lastUserContent = userMessages[userMessages.length - 1]?.content || '';

    const blockedReason = getBlockedContentReason(lastUserContent);
    if (blockedReason) {
      console.warn('[chat] blocked request:', blockedReason.slice(0, 80));
      return res.status(400).json({ error: blockedReason });
    }

    const study = selectStudyOrderRefs(lastUserContent);
    let allRefs = study.allRefs;
    let fetchRefs = study.fetchRefs;
    const narrowVerseFocus = study.narrowVerseFocus;

    const wordStudyFollowUp = isWordStudyFollowUp(lastUserContent);
    const passageFollowUp = isFollowUpToPriorPassage(lastUserContent);

    // Pull refs from earlier turns when the user is following up on the same passage or doing word study.
    if (allRefs.length === 0 && (passageFollowUp || wordStudyFollowUp)) {
      const priorRefs = [];
      const recent = messages.slice(-8);
      for (const m of recent) {
        if (m.content && (m.role === 'user' || m.role === 'assistant')) {
          priorRefs.push(...extractRefs(m.content));
        }
      }
      const follow = selectStudyOrderRefs(lastUserContent, { priorRefs });
      allRefs = follow.allRefs;
      fetchRefs = follow.fetchRefs;
    }

    // Translation display names for citations and UI
    const transDisplayNames = {
      'BSB': 'Berean Standard Bible',
      'eng_kjv': 'King James Version (KJV)',
      'eng_net': 'NET Bible (NET)',
      'eng_dby': 'Darby Translation (DBY)',
      'eng_asv': 'American Standard Version (ASV)',
      'eng_ylt': "Young's Literal Translation (YLT)",
      'ENGWEBP': 'World English Bible (WEB)',
      'grc_sbl': 'SBL Greek New Testament',
      'hbo_wlc': 'Westminster Leningrad Codex (Hebrew OT)',
      'heb_wlc': 'Westminster Leningrad Codex (Hebrew)',
      'grc_byz': 'Byzantine Greek New Testament',
      'grc_mtk': 'Majority Text Greek New Testament',
      'grc_gtr': 'Textus Receptus Greek New Testament'
    };

    function getDisplayTrans(t) {
      const key = (t || '').toLowerCase();
      for (const [k, nice] of Object.entries(transDisplayNames)) {
        if (k.toLowerCase() === key) return nice;
      }
      return t || 'Unknown';
    }

    const englishTransDisplay = getDisplayTrans(englishTrans);
    const userTransPref = `\n\nUSER PREFERENCE: The user has selected "${englishTransDisplay}" as their default English translation in Voice Settings. For all English scripture quotations and citations, use and cite "${englishTransDisplay}" by name unless the user explicitly asks for a different literal translation.`;

    async function fetchEnglishPassage(ref) {
      let passage = await fetchBiblePassage(ref, englishTrans);
      if (!passage && englishTrans !== 'BSB') {
        passage = await fetchBiblePassage(ref, 'BSB');
      }
      return passage;
    }

    const fetchedPassages = [];
    for (const ref of fetchRefs) { // study-order list; originals fetched with each ref
      const english = await fetchEnglishPassage(ref);
      if (english) fetchedPassages.push(english);

      // Also fetch main original language text for Greek NT or Hebrew OT
      // The API will return null for incompatible (e.g. Hebrew trans on NT book)
      const grc = await fetchBiblePassage(ref, 'grc_sbl');
      if (grc) fetchedPassages.push(grc);

      const heb = await fetchBiblePassage(ref, 'hbo_wlc');
      if (heb) fetchedPassages.push(heb);

      for (const extraId of extraGreekEditionIds(lastUserContent)) {
        const extra = await fetchBiblePassage(ref, extraId);
        if (extra) fetchedPassages.push(extra);
      }
    }

    let bibleContext = '';
    if (fetchedPassages.length > 0) {
      const groundingBlocks = formatGroundingBlocks(fetchedPassages, getDisplayTrans);
      const liveMatt199 = hasOriginalGreekBlock(groundingBlocks, 'Matthew 19:9');
      const liveCor715 = hasOriginalGreekBlock(groundingBlocks, '1 Corinthians 7:15');
      const liveDivorceOriginals = (liveMatt199 || liveCor715)
        ? ` LIVE ORIGINALS PRESENT: ${[
            liveMatt199 ? 'Matthew 19:9' : '',
            liveCor715 ? '1 Corinthians 7:15' : '',
          ].filter(Boolean).join(' and ')} include [ORIGINAL GREEK TEXT] blocks. Take porneia from the live Matthew 19:9 SBL wording in that block — not from memory. Do not say you lack live original-language text for those verses.`
        : '';
      bibleContext = groundingBlocks + `\n\nGROUNDING NOTE: The blocks above are live verbatim text fetched from bible.helloao.org for references in the user's current question${allRefs.length && (passageFollowUp || wordStudyFollowUp) ? ' (follow-up to the prior passage)' : ''}. Cite only the editions named in these blocks (SBL Greek New Testament, Westminster Leningrad Codex, and Byzantine or Textus Receptus only if those blocks are present). Do not invent an edition. When quoting those exact references in English, use the [ACCURATE BIBLE TEXT] wording verbatim. Lead with transliteration; put untransliterated letters in parentheses only when a live original block supplied them. If a verse has no [ORIGINAL … TEXT] block, say you do not have live original-language text — do not present guessed letters as live. Interpret Scripture only with Scripture — no Josephus, Philo, church fathers, Talmud, canon law, or other extra-biblical writings as a frame. When the user asks what later or church traditions added, name 2–4 well-known extra-biblical rules and their later source, then state they are not commanded in The Word. PRIMARY WITNESS first, then Greek/Hebrew of that verse, then same-chapter context, then cross-references.${narrowVerseFocus ? ' NARROW VERSE FOCUS: Stay on the named verses and immediate same-chapter context unless the user asked to compare.' : ' You may bring other relevant passages after the primary witness is explained.'}${wordStudyFollowUp || narrowVerseFocus ? ' ORIGINAL LANGUAGE: Show transliteration and literal gloss for key words in the primary witness.' : ''}${narrowVerseFocus && /1\s?Corinthians\s+15/i.test(allRefs.join(' ')) ? ' For 1 Corinthians 15:8-9: Greek eschaton (last of all), hōsperei tō ektrōmati (as to untimely birth), elachistos (least) — in context of 15:5-7.' : ''}${liveDivorceOriginals}`;
    } else if (wordStudyFollowUp) {
      bibleContext = `\n\nWORD STUDY REQUEST: The user is asking about Greek, Hebrew, or Aramaic word meanings without naming a new reference. Use the passage(s) already discussed in this conversation. Show transliteration first, then letters only if they appeared in a prior live original block. Do not present guessed letters as live-fetched. Do not refuse as "beyond the text."`;
    } else if (isTopicalScriptureRequest(lastUserContent)) {
      bibleContext = `\n\nTOPICAL REQUEST: The user is asking for scriptures about a subject without naming specific references. Give about 4–8 primary witnesses across Old and New Testaments when both speak, using allowed translations ("${englishTransDisplay}" by default). Do not claim the list is exhaustive. Quote or cite each reference and explain what The Word explicitly says. Use "The Word states..." — never "the text states." Empty grounding blocks are expected. Stay in Scripture only as the interpretive frame — no extra-biblical writings as authority. When the user asks what later or church traditions added, name 2–4 well-known extra-biblical rules and their later source, then state they are not commanded in The Word.`;
    }

    // Build the messages for xAI
    const apiMessages = [
      { role: 'system', content: SYSTEM_PROMPT + userTransPref + bibleContext },
      ...messages.filter(m => m.role !== 'system')
    ];

    const rawReply = await callXaiChat(apiMessages);
    const reply = normalizeWordPhrasing(rawReply);

    // Post-hoc: the model may have referenced additional verses in its reply.
    // Fetch accurate live text for those too (including originals) so the client can show trustworthy sources.
    const replyRefs = extractRefs(reply);
    for (const ref of replyRefs) {
      if (!allRefs.includes(ref)) {
        const english = await fetchEnglishPassage(ref);
        if (english) fetchedPassages.push(english);
        const grc = await fetchBiblePassage(ref, 'grc_sbl');
        if (grc) fetchedPassages.push(grc);
        const heb = await fetchBiblePassage(ref, 'hbo_wlc');
        if (heb) fetchedPassages.push(heb);
        for (const extraId of extraGreekEditionIds(lastUserContent)) {
          const extra = await fetchBiblePassage(ref, extraId);
          if (extra) fetchedPassages.push(extra);
        }
      }
    }

    // Deduplicate sources for the response, using nice display names.
    // Landing teaser and /app share this payload — only include editions actually fetched.
    const sources = normalizeFetchedSources(fetchedPassages.map((p) => ({
      reference: p.reference,
      translation: getDisplayTrans(p.translation),
      text: p.text,
      rawId: p.translation,
    })));

    const payload = { reply, sources };
    if (req.landingTeaser) {
      const ip = getClientIp(req);
      payload.demoRemaining = consumeLandingTeaser(ip);
      payload.demoLimit = DEMO_LIMIT;
    }
    res.json(payload);
  } catch (err) {
    console.error('xAI proxy error:', err?.status || '', err?.message || err);
    const status = err?.status && err.status >= 400 && err.status < 600 ? err.status : 503;
    res.status(status).json({ error: formatXaiError(err) });
  }
});

function markPlansAdmin(req) {
  req.isAdmin = peekAdminAuth(req) === true;
  return req;
}

function plansNoStore(res) {
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex');
}

function planListItem(plan) {
  const days = Array.isArray(plan && plan.days) ? plan.days : [];
  return {
    id: plan.id,
    title: plan.title,
    subtitle: plan.subtitle,
    status: plan.status,
    duration_days: plan.duration_days,
    theme: plan.theme,
    day_count: days.length,
  };
}

// Read-only. setPlanStatus stays unwired: a live write would not survive a deploy.
app.get('/api/plans', (req, res) => {
  plansNoStore(res);
  res.json({ plans: listPlans(markPlansAdmin(req)).map(planListItem) });
});

app.get('/api/plans/:id/days/:n', (req, res) => {
  plansNoStore(res);
  const result = getPlanDay(markPlansAdmin(req), req.params.id, req.params.n);
  if (!result) return res.status(404).json({ error: 'Not found' });
  res.json(result);
});

app.get('/api/plans/:id', (req, res) => {
  plansNoStore(res);
  const plan = getPlan(markPlansAdmin(req), req.params.id);
  if (!plan) return res.status(404).json({ error: 'Not found' });
  res.json(plan);
});

// Public uptime probe. Render only needs 200. No deploy, model, or key flags.
function sendPublicHealth(req, res) {
  res.json({ ok: true });
}
app.get('/api/health', sendPublicHealth);
// Domain-level alias. Same body as /api/health. Not under /api, so the /api limiter does not apply.
app.get('/health', sendPublicHealth);

// Same detail the public probe used to return. Admin JWT, same as other /api/admin routes.
app.get('/api/admin/health', (req, res) => {
  if (!requireAdmin(req, res)) return;
  res.json({
    ok: true,
    hasKey: !!getXaiApiKey(),
    xaiKeyLooksValid: xaiKeyLooksConfigured(),
    hasXaiKey: xaiKeyLooksConfigured(),
    hasSTT: false,
    model: XAI_MODEL,
    deploy: process.env.RENDER_GIT_COMMIT || 'local',
    contentEngine: true,
    bufferConfigured: Boolean((process.env.BUFFER_API_KEY || '').trim()),
  });
});

// AI social content → Buffer (Bible Q&A). Admin JWT same as other /api/admin routes.
try {
  const { mountContentRoutes } = require('./content/routes');
  mountContentRoutes(app, { requireAdmin });
  console.log('[content] Bible Q&A content routes mounted');
} catch (err) {
  console.warn('[content] failed to mount content routes', err && err.message);
}

if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`\n📖 The Word in Context server running`);
    console.log(`   → http://localhost:${PORT}`);
    const keyLen = getXaiApiKey().length;
    console.log(`   xAI key loaded: ${xaiKeyLooksConfigured() ? `yes (${keyLen} chars)` : (keyLen ? 'present but may be placeholder/invalid' : 'NO — add to .env')} (model: ${XAI_MODEL})`);
    console.log(`   TTS: using only browser built-in system voices (window.speechSynthesis) — no server voices, no xAI voices`);
    console.log(`   STT: disabled (browser webkitSpeechRecognition only for hands-free wake "John", barge-in, and transcripts)`);
    console.log(`   Bible API: using bible.helloao.org (free, no key)`);
    console.log(`   Whop checkout: ${whopConfigured() ? 'configured' : 'NOT configured (set WHOP_CHECKOUT_URL_MONTHLY + WHOP_CHECKOUT_URL_YEARLY)'}`);
    console.log(`   Whop webhook secret: ${process.env.WHOP_WEBHOOK_SECRET ? 'set' : 'missing (add WHOP_WEBHOOK_SECRET for membership activation)'}`);
    console.log(`   Stripe (legacy): ${stripeConfigured() ? 'still configured' : 'off'}`);
    console.log(`   Content Buffer: ${process.env.BUFFER_API_KEY ? 'key set' : 'BUFFER_API_KEY missing'}`);
    console.log(`   App base URL: ${APP_BASE_URL}\n`);
  });
}

module.exports = {
  app,
  db,
  adminLoginLockout,
  testerSignupLimiter,
  accountDeleteLimiter,
  capTrialDays,
  trialEndIsoFromDays,
  UPSERT_TRIAL_USER_SQL,
  activateWhopMembership,
  TRIAL_DAYS,
};
