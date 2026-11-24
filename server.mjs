import { verifyRazorpaySignature, reconcileRazorpayEvent } from './razorpay-webhooks.mjs';
import { cancelTestPayment, getTestPayment, getTestRefund, testPaymentsConfigured } from './test-payments.mjs';
import { normalizePhone, sendRegistrationCode, checkRegistrationCode, clearRegistrationCode } from './registration-sms.mjs';
import { orderEmailHealthy, startOrderEmails } from './order-emails.mjs';
import { categories, itemConditions } from './public/marketplace-options.js';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

try {
  process.loadEnvFile();
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

const hostedUrl = process.env.STUBUY_PUBLIC_ORIGIN || process.env.RENDER_EXTERNAL_URL;
const hostedOrigin = hostedUrl ? new URL(hostedUrl).origin : null;
if (hostedOrigin && !hostedOrigin.startsWith('https://')) throw new Error('Hosted StuBuy requires an HTTPS origin.');
const secureCookie = hostedOrigin ? '; Secure' : '';
const cloudOnly = Boolean(hostedOrigin);
const smsRegistrationEnabled = process.env.STUBUY_REQUIRE_SMS === 'true';

function testPayoutSimulationEnabled() {
  const setting = process.env.STUBUY_SIMULATE_PAYOUTS?.trim();
  const enabled = !setting
    ? hostedOrigin === 'https://stubuy-staging.onrender.com'
    : setting === 'true';
  return enabled && testPaymentsConfigured() && Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY);
}
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_PUBLISHABLE_KEY;

const stagingDatabase = 'https://ronjqkdoaymibioiugmm.supabase.co';
const environment = process.env.STUBUY_ENVIRONMENT ?? (cloudOnly ? 'staging' : 'local');
if (!['local', 'staging', 'production'].includes(environment)) {
  throw new Error('STUBUY_ENVIRONMENT must be local, staging, or production.');
}
if (environment === 'production') {
  if (!hostedOrigin || hostedOrigin === 'https://stubuy-staging.onrender.com') {
    throw new Error('Production requires its own HTTPS origin.');
  }
  if (!supabaseUrl || !supabaseKey || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('Production requires its own Supabase URL and keys.');
  }
  const project = new URL(supabaseUrl);
  if (project.protocol !== 'https:' || project.origin === stagingDatabase) {
    throw new Error('Production requires a separate HTTPS Supabase project.');
  }
  if (process.env.STUBUY_SIMULATE_PAYOUTS === 'true' || process.env.RAZORPAY_KEY_ID
    || process.env.RAZORPAY_KEY_SECRET || process.env.RAZORPAY_WEBHOOK_SECRET) {
    throw new Error('Production payment credentials and payout simulation must stay disabled until live integration is ready.');
  }
}
const isOrderId = value => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
const adminEmail = process.env.STUBUY_ADMIN_EMAIL?.trim().toLowerCase();
const adminPassword = process.env.STUBUY_ADMIN_PASSWORD;
const adminLifetime = 15 * 60;
const sameSecret = (left, right) => timingSafeEqual(
  createHash('sha256').update(left).digest(), createHash('sha256').update(right).digest(),
);

function adminSignature(account, expiry) {
  return createHmac('sha256', adminPassword).update(account + '.' + expiry).digest('hex');
}

function adminUnlocked(req, account) {
  const match = /(?:^|;\s*)stu_admin=(\d{10})\.([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie ?? '');
  if (!match) return false;
  const [, expiry, signature] = match;
  return Number(expiry) > Date.now() / 1000 && sameSecret(signature, adminSignature(account, expiry));
}
async function cloudListings(owner) {
  if (!supabaseUrl || !supabaseKey) return [];
  const endpoint = new URL('/rest/v1/listings', supabaseUrl);
  endpoint.search = new URLSearchParams({
    select: '*,seller_name:listing_seller_name,listing_photos(position,object_path)',
    order: 'created_at.desc,id.desc',
    limit: '100',
  });
  if (owner) {
    endpoint.searchParams.set('seller_id', 'eq.' + owner.id);
    endpoint.searchParams.set('removed_at', 'is.null');
    endpoint.searchParams.set('offset', String(owner.offset));
    endpoint.searchParams.set('limit', '25');
  }
  const response = await fetch(endpoint, {
    headers: { apikey: supabaseKey, ...(owner && { Authorization: 'Bearer ' + owner.token }) },
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error('Supabase listings returned HTTP ' + response.status);
  return (await response.json()).map(item => ({
    id: 'cloud-' + item.id,
    title: item.title,
    description: item.description,
    college: item.college,
    category: item.category,
    price: item.price_paise / 100,
    condition: item.item_condition,
    photos: item.listing_photos.sort((a, b) => a.position - b.position).map(photo => {
      const objectPath = photo.object_path.split('/').map(encodeURIComponent).join('/');
      return supabaseUrl.replace(/\/$/, '') + '/storage/v1/object/public/listing-photos/' + objectPath;
    }),
    cloud: true,
    reserved: item.reserved === true && item.sold !== true,
    sold: item.sold === true,
    seller: 'cloud-user-' + item.seller_id,
    sellerName: item.seller_name,
  }));
}

async function supabase(path, { token, body, method = 'GET', mime = 'application/json' } = {}) {
  return fetch(new URL(path, supabaseUrl), {
    method,
    headers: { apikey: supabaseKey, 'Content-Type': mime, ...(token && { Authorization: 'Bearer ' + token }) },
    body: mime === 'application/json' && body !== undefined ? JSON.stringify(body) : body,
    signal: AbortSignal.timeout(10000),
  });
}

function cloudCookie(token, seconds) {
  return 'cloud_session=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + seconds + secureCookie;
}

function cloudSessionHeaders(session) {
  return { 'Set-Cookie': [
    cloudCookie(session.access_token, session.expires_in),
    'cloud_refresh=' + session.refresh_token + '; Path=/api/cloud-auth/; HttpOnly; SameSite=Strict; Max-Age=2592000' + secureCookie,
  ] };
}

const pendingRefreshes = new Map();
async function refreshCloudSession(refreshToken) {
  if (!refreshToken) return null;
  if (!pendingRefreshes.has(refreshToken)) {
    const pending = supabase('/auth/v1/token?grant_type=refresh_token', {
      method: 'POST', body: { refresh_token: refreshToken },
    }).then(response => {
      if (response.status === 400 || response.status === 401 || response.status === 403) return null;
      if (!response.ok) throw new Error('Supabase session renewal failed');
      return response.json();
    }).finally(() => pendingRefreshes.delete(refreshToken));
    pendingRefreshes.set(refreshToken, pending);
  }
  return pendingRefreshes.get(refreshToken);
}

async function cloudAccount(token) {
  if (!token) return null;
  const response = await supabase('/auth/v1/user', { token });
  if (response.status === 401 || response.status === 403) return null;
  if (!response.ok) throw new Error('Supabase account lookup failed');
  const user = await response.json();
  return user.id && (user.email_confirmed_at || user.phone_confirmed_at) ? user : null;
}

const data = new URL('./.data/', import.meta.url);
if (!cloudOnly) mkdirSync(data, { recursive: true });
const db = cloudOnly ? null : new DatabaseSync(fileURLToPath(new URL('retrade.sqlite', data)));
db?.exec(`
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS listings (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
    title TEXT NOT NULL, description TEXT NOT NULL, price INTEGER NOT NULL, photo TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS listing_details (
    listing_id INTEGER PRIMARY KEY REFERENCES listings(id), college TEXT NOT NULL,
    category TEXT NOT NULL, photos TEXT NOT NULL
  );
`);

db?.exec(`  CREATE TABLE IF NOT EXISTS orders (
    listing_id INTEGER PRIMARY KEY REFERENCES listings(id), buyer INTEGER NOT NULL REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS chats (
    id INTEGER PRIMARY KEY, listing_id INTEGER NOT NULL REFERENCES listings(id),
    buyer INTEGER NOT NULL REFERENCES users(id), UNIQUE(listing_id, buyer)
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY, chat INTEGER NOT NULL REFERENCES chats(id), sender INTEGER NOT NULL REFERENCES users(id), text TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS alerts (
    id INTEGER PRIMARY KEY, recipient INTEGER NOT NULL REFERENCES users(id),
    kind TEXT NOT NULL, target INTEGER NOT NULL, text TEXT NOT NULL, seen INTEGER NOT NULL DEFAULT 0
  );`);

const hashPassword = promisify(scrypt);
const sessionDigest = token => createHash('sha256').update(token).digest('hex');
const authAttempts = new Map();
const attemptWindow = 15 * 60 * 1000;
const securityHeaders = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: https://*.supabase.co; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
};

function allowAuthAttempt(address) {
  const now = Date.now();
  for (const [key, attempt] of authAttempts) {
    if (attempt.expires <= now) authAttempts.delete(key);
  }
  const attempt = authAttempts.get(address) ?? { count: 0, expires: now + attemptWindow };
  if (attempt.count >= 20) return false;
  attempt.count += 1;
  authAttempts.set(address, attempt);
  return true;
}

const files = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/marketplace-options.js': ['marketplace-options.js', 'text/javascript; charset=utf-8'],
  '/campus-doodles.png': ['campus-doodles.png', 'image/png'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/dm-sans-latin.woff2': ['dm-sans-latin.woff2', 'font/woff2'],
  '/dm-sans-latin-ext.woff2': ['dm-sans-latin-ext.woff2', 'font/woff2'],
};

function reply(res, status, body, headers = {}) {
  res.writeHead(status, { ...securityHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

async function readRaw(req, limit) {
  const parts = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return null;
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

async function readJson(req, limit = 3_000_000) {
  const raw = await readRaw(req, limit);
  if (!raw) return null;
  try {
    const body = JSON.parse(raw);
    return body && typeof body === 'object' ? body : null;
  } catch {
    return null;
  }
}

let orderEmailStatus;
createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    const method = req.method;
    if (method === 'GET' && path === '/healthz') {
      return reply(res, 200, { ok: true, testPayoutSimulation: testPayoutSimulationEnabled(), orderEmail: orderEmailStatus });
    }
    if (method === 'GET' && path === '/healthz/order-email') {
      const ok = orderEmailHealthy(orderEmailStatus);
      return reply(res, ok ? 200 : 503, {
        ok, configured: Boolean(orderEmailStatus?.configured),
        queueReachable: Boolean(orderEmailStatus?.queueReachable), overdue: Boolean(orderEmailStatus?.overdue),
      });
    }
    if (method === 'POST' && path === '/api/webhooks/razorpay') {
      const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
      const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (!secret || !supabaseUrl || !serviceKey || !testPaymentsConfigured()) {
        return reply(res, 503, { error: 'Test webhook is awaiting setup.' });
      }
      const raw = await readRaw(req, 256_000);
      if (!raw) return reply(res, 413, { error: 'Webhook body is too large.' });
      if (!verifyRazorpaySignature(raw, req.headers['x-razorpay-signature'], secret)) {
        console.warn('Razorpay webhook: signature rejected.');
        return reply(res, 401, { error: 'Invalid webhook signature.' });
      }
      let event;
      try {
        event = JSON.parse(raw);
      } catch {
        return reply(res, 400, { error: 'Invalid webhook JSON.' });
      }
      try {
        await reconcileRazorpayEvent(event, supabaseUrl, serviceKey);
        if (['payment_link.paid', 'refund.processed', 'refund.failed'].includes(event?.event)) {
          console.info('Razorpay webhook accepted:', event.event);
        }
        return reply(res, 200, { received: true });
      } catch (error) {
        console.error('Razorpay webhook:', error.message);
        return reply(res, 503, { error: 'Webhook reconciliation is temporarily unavailable.' });
      }
    }
    if (method === 'POST' && (req.headers['sec-fetch-site'] === 'cross-site'
      || (req.headers.origin && req.headers.origin !== (hostedOrigin || 'http://' + req.headers.host)))) {
      return reply(res, 403, { error: 'Cross-origin request rejected.' });
    }
    const rawToken = /(?:^|;\s*)session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
    const token = rawToken && sessionDigest(rawToken);
    const user = token && db?.prepare(`SELECT users.id, email FROM sessions JOIN users ON users.id = user_id
      WHERE token = ? AND expires > ?`).get(token, Date.now());

    if (method === 'GET' && path === '/payment/return') {
      res.writeHead(303, { Location: '/?view=orders', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
      return res.end();
    }
    if (method === 'GET' && Object.hasOwn(files, path)) {
      const [file, mime] = files[path];
      res.writeHead(200, { ...securityHeaders, 'Content-Type': mime });
      const content = readFileSync(new URL('./public/' + file, import.meta.url));
      return res.end(path === '/' ? content.toString('utf8')
        .replace('<body>', '<body data-stubuy-environment="' + environment + '">') : content);
    }
    if (supabaseUrl && supabaseKey && path.startsWith('/api/cloud-auth/')) {
      if (method === 'GET' && path === '/api/cloud-auth/providers') {
        const response = await supabase('/auth/v1/settings');
        if (!response.ok) return reply(res, 503, { error: 'Sign-in options are temporarily unavailable.' });
        const settings = await response.json();
        return reply(res, 200, { google: settings.external?.google === true, apple: settings.external?.apple === true });
      }
      const oauthCookie = (value, seconds) => 'stu_oauth=' + value
        + '; Path=/api/cloud-auth/oauth; HttpOnly; SameSite=Lax; Max-Age=' + seconds + secureCookie;
      if (method === 'POST' && path === '/api/cloud-auth/oauth/start') {
        if (!allowAuthAttempt(req.socket.remoteAddress)) return reply(res, 429, { error: 'Too many attempts. Try again later.' });
        const body = await readJson(req, 8192);
        if (!['google', 'apple'].includes(body?.provider)) return reply(res, 400, { error: 'Choose Google or Apple.' });
        const settingsResponse = await supabase('/auth/v1/settings');
        if (!settingsResponse.ok) return reply(res, 503, { error: 'Sign-in options are temporarily unavailable.' });
        const settings = await settingsResponse.json();
        if (settings.external?.[body.provider] !== true) return reply(res, 400, { error: 'This sign-in option is still being configured. Use email for now.' });
        const verifier = randomBytes(32).toString('base64url');
        const state = randomBytes(24).toString('hex');
        const callback = new URL('/api/cloud-auth/oauth/callback', hostedOrigin || 'http://' + req.headers.host);
        callback.searchParams.set('state', state);
        const authorize = new URL('/auth/v1/authorize', supabaseUrl);
        authorize.searchParams.set('provider', body.provider);
        authorize.searchParams.set('redirect_to', callback.href);
        authorize.searchParams.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'));
        authorize.searchParams.set('code_challenge_method', 's256');
        return reply(res, 200, { url: authorize.href }, { 'Set-Cookie': oauthCookie(state + '.' + verifier, 600) });
      }
      if (method === 'GET' && path === '/api/cloud-auth/oauth/callback') {
        const saved = /(?:^|;\s*)stu_oauth=([a-f0-9]{48})\.([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.cookie ?? '');
        let session;
        if (saved && sameSecret(saved[1], url.searchParams.get('state') || '') && !url.searchParams.has('error')) {
          const code = url.searchParams.get('code');
          if (code && code.length <= 2048) {
            const response = await supabase('/auth/v1/token?grant_type=pkce', {
              method: 'POST', body: { auth_code: code, code_verifier: saved[2] },
            });
            if (response.ok) session = await response.json();
          }
        }
        const signedIn = Boolean(session?.access_token && session.refresh_token && session.user?.email_confirmed_at);
        res.writeHead(303, {
          Location: signedIn ? '/?view=profile' : '/?auth_error=oauth',
          'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
          'Set-Cookie': [oauthCookie('', 0), ...(signedIn ? cloudSessionHeaders(session)['Set-Cookie'] : [])],
        });
        return res.end();
      }
      let token = /(?:^|;\s*)cloud_session=([A-Za-z0-9_.-]+)(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
      const refreshToken = /(?:^|;\s*)cloud_refresh=([A-Za-z0-9_-]+)(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
      async function currentAccount() {
        const account = await cloudAccount(token);
        if (account) return account;
        const session = await refreshCloudSession(refreshToken);
        if (!session?.access_token || !session.refresh_token) return null;
        token = session.access_token;
        res.setHeader('Set-Cookie', cloudSessionHeaders(session)['Set-Cookie']);
        return cloudAccount(token);
      }
      if (method === 'GET' && path.endsWith('/account')) {
        const account = await currentAccount();
        return reply(res, 200, { id: account ? 'cloud-user-' + account.id : null });
      }
      if (method === 'POST' && path.endsWith('/logout')) {
        if (!token) token = (await refreshCloudSession(refreshToken))?.access_token;
        if (token) await supabase('/auth/v1/logout?scope=local', { token, method: 'POST' });
        return reply(res, 200, {}, { 'Set-Cookie': [
          cloudCookie('', 0), 'stu_admin=; Path=/api/cloud-auth/; HttpOnly; SameSite=Strict; Max-Age=0' + secureCookie, 'cloud_refresh=; Path=/api/cloud-auth/; HttpOnly; SameSite=Strict; Max-Age=0' + secureCookie,
        ] });
      }
      if (method === 'POST' && (path.endsWith('/send') || path.endsWith('/verify'))) {
        if (!allowAuthAttempt(req.socket.remoteAddress)) return reply(res, 429, { error: 'Too many attempts. Try again later.' });
        const body = await readJson(req, 8192);
        const input = typeof body?.identifier === 'string' ? body.identifier.trim().toLowerCase() : '';
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input) || input.length > 254) {
          return reply(res, 400, { error: 'Enter a valid email address.' });
        }
        const contact = { email: input };
        const verify = path.endsWith('/verify');
        if (verify && !/^\d{6,10}$/.test(body.code ?? '')) return reply(res, 400, { error: 'Enter your verification code.' });
        const response = await supabase(verify ? '/auth/v1/verify' : '/auth/v1/otp', {
          method: 'POST',
          body: verify ? { ...contact, token: body.code, type: 'email' } : { ...contact, create_user: true },
        });
        if (!response.ok) {
          const payload = await response.json().catch(() => ({}));
          const candidate = payload.error_code ?? payload.code;
          const code = typeof candidate === 'string' && /^[a-z_]{1,80}$/.test(candidate) ? candidate : undefined;
          const messages = {
            email_address_not_authorized: 'Supabase only allows project team email addresses with its default mail service. Check that custom SMTP is enabled and saved.',
            over_email_send_rate_limit: 'Supabase has reached its email sending limit. Check Authentication → Rate Limits.',
            over_request_rate_limit: 'Too many requests. Wait before requesting another code.',
            phone_provider_disabled: 'Phone verification is disabled in Supabase. Use email for now.',
            email_provider_disabled: 'Email sign-in is disabled in Supabase.',
            signup_disabled: 'New account signups are disabled in Supabase.',
            otp_expired: 'That code has expired. Request a new one.',
          };
          const error = (Object.hasOwn(messages, code) && messages[code])
            || (response.status >= 500 && !verify ? 'Supabase could not deliver the code. Check the Auth logs for the mail server error.'
              : verify ? 'That code is invalid or expired.' : 'Supabase could not send a code.');
          return reply(res, response.status === 429 ? 429 : response.status >= 500 ? 502 : 400, {
            error: code ? error + ' (' + code + ')' : error,
          });
        }
        if (!verify) return reply(res, 200, {});
        const session = await response.json();
        if (!session.access_token || !session.refresh_token || !(session.user?.email_confirmed_at || session.user?.phone_confirmed_at)) {
          return reply(res, 403, { error: 'Verification is required.' });
        }
        return reply(res, 200, { id: 'cloud-user-' + session.user.id }, cloudSessionHeaders(session));
      }
      if (path === '/api/cloud-auth/registration' || path === '/api/cloud-auth/registration/sms'
        || path === '/api/cloud-auth/profile') {
        const account = await currentAccount();
        if (!account?.email_confirmed_at || !account.email) {
          return reply(res, 401, { error: 'Sign in with your verified email.' });
        }
        if (method === 'GET' && path.endsWith('/registration')) {
          const response = await supabase('/rest/v1/rpc/my_registration', { token, method: 'POST', body: {} });
          if (!response.ok) return reply(res, 502, { error: 'Registration is temporarily unavailable.' });
          const profile = await response.json();
          if (profile) {
            const contact = await supabase('/rest/v1/rpc/my_profile_contact', { token, method: 'POST', body: {} });
            if (!contact.ok) return reply(res, 502, { error: 'Profile details are temporarily unavailable.' });
            Object.assign(profile, await contact.json());
          }
          return reply(res, 200, { profile, email: account.email, smsRequired: smsRegistrationEnabled });
        }
        if (method === 'POST') {
          if (!allowAuthAttempt(req.socket.remoteAddress)) return reply(res, 429, { error: 'Too many attempts. Try again later.' });
          const input = await readJson(req, 4096);
          const phone = normalizePhone(input?.phone);
          if (!/^\+[1-9]\d{9,14}$/.test(phone)) return reply(res, 400, { error: 'Enter a valid phone number.' });
          if (path.endsWith('/sms')) {
            if (!smsRegistrationEnabled) return reply(res, 404, { error: 'SMS verification is disabled.' });
            try {
              await sendRegistrationCode(account.id, phone);
            } catch (error) {
              return reply(res, 400, { error: error.message });
            }
            return reply(res, 200, {});
          }
          const name = typeof input?.name === 'string' ? input.name.trim() : '';
          const college = typeof input?.college === 'string' ? input.college.trim() : '';
          const code = typeof input?.code === 'string' ? input.code.trim() : '';
          if (!name || name.length > 100 || !college || college.length > 100) {
            return reply(res, 400, { error: 'Enter your name and college.' });
          }
          if (path.endsWith('/profile')) {
            const contact = await supabase('/rest/v1/rpc/my_profile_contact', { token, method: 'POST', body: {} });
            if (!contact.ok) return reply(res, 502, { error: 'Could not load your profile.' });
            const previous = await contact.json();
            if (!previous) return reply(res, 409, { error: 'Complete registration first.' });
            const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
            if (!serviceKey) return reply(res, 503, { error: 'Profile editing is awaiting server setup.' });
            const verifyChange = smsRegistrationEnabled && phone !== previous.phone;
            if (verifyChange) {
              try { await checkRegistrationCode(account.id, phone, code); }
              catch (error) { return reply(res, 400, { error: error.message }); }
            }
            const result = await fetch(new URL('/rest/v1/rpc/update_stu_profile', supabaseUrl), {
              method: 'POST',
              headers: { apikey: serviceKey, Authorization: 'Bearer ' + serviceKey, 'Content-Type': 'application/json' },
              body: JSON.stringify({ account_id: account.id, full_name: name, school: college,
                phone_number: phone, previous_phone: previous.phone, verified_change: verifyChange }),
              signal: AbortSignal.timeout(10000),
            });
            if (!result.ok) return reply(res, 502, { error: 'Could not update your profile.' });
            const updated = await result.json();
            if (!updated) return reply(res, 409, { error: 'Your phone number changed. Reload your profile and try again.' });
            if (verifyChange) clearRegistrationCode(account.id);
            return reply(res, 200, updated);
          }
          if (smsRegistrationEnabled && !/^\d{4,10}$/.test(code)) {
            return reply(res, 400, { error: 'Enter your SMS verification code.' });
          }
          if (!smsRegistrationEnabled) {
            const response = await supabase('/rest/v1/rpc/complete_registration', {
              method: 'POST', token, body: { full_name: name, school: college, phone_number: phone },
            });
            if (!response.ok) return reply(res, 502, { error: 'Could not save registration. Try again.' });
            return reply(res, 200, await response.json());
          }
          const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
          if (!serviceKey) return reply(res, 503, { error: 'SMS registration is awaiting server setup.' });
          try {
            await checkRegistrationCode(account.id, phone, code);
          } catch (error) {
            return reply(res, 400, { error: error.message });
          }
          const response = await fetch(new URL('/rest/v1/rpc/save_sms_verified_registration', supabaseUrl), {
            method: 'POST',
            headers: { apikey: serviceKey, Authorization: 'Bearer ' + serviceKey, 'Content-Type': 'application/json' },
            body: JSON.stringify({ account_id: account.id, full_name: name, school: college, phone_number: phone }),
            signal: AbortSignal.timeout(10000),
          });
          if (!response.ok) return reply(res, 502, { error: 'Could not save registration. Try again.' });
          clearRegistrationCode(account.id);
          return reply(res, 200, await response.json());
        }
      }

      if (method === 'POST' && path === '/api/cloud-auth/report-listing') {
        if (!await currentAccount()) return reply(res, 401, { error: 'Sign in to report a listing.' });
        const input = await readJson(req, 4096);
        const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
        if (!isOrderId(input?.id) || !reason || reason.length > 500) {
          return reply(res, 400, { error: 'Add a report reason of up to 500 characters.' });
        }
        const result = await supabase('/rest/v1/rpc/report_stu_listing', {
          token, method: 'POST', body: { listing_uuid: input.id, report_reason: reason },
        });
        if (!result.ok) return reply(res, 400, { error: 'This listing could not be reported.' });
        return reply(res, 200, {});
      }

      if (path.startsWith('/api/cloud-auth/admin/')) {
        const account = await currentAccount();
        if (!account) return reply(res, 401, { error: 'Sign in with your verified admin email.' });
        const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
        if (!adminEmail || (adminPassword?.length ?? 0) < 16 || !serviceKey
          || !account.email_confirmed_at || account.email?.toLowerCase() !== adminEmail) {
          return reply(res, 403, { error: 'Admin access is unavailable for this account.' });
        }
        if (method === 'POST' && path.endsWith('/unlock')) {
          if (!allowAuthAttempt(req.socket.remoteAddress)) return reply(res, 429, { error: 'Too many attempts.' });
          const input = await readJson(req, 4096);
          if (typeof input?.password !== 'string' || !sameSecret(input.password, adminPassword)) {
            return reply(res, 403, { error: 'Incorrect admin password.' });
          }
          const expiry = Math.floor(Date.now() / 1000) + adminLifetime;
          const cookies = res.getHeader('Set-Cookie') ?? [];
          return reply(res, 200, {}, { 'Set-Cookie': [...cookies, 'stu_admin=' + expiry + '.'
            + adminSignature(account.id, expiry) + '; Path=/api/cloud-auth/; HttpOnly; SameSite=Strict; Max-Age='
            + adminLifetime + secureCookie] });
        }
        if (!adminUnlocked(req, account.id)) return reply(res, 423, { error: 'Unlock the admin area with your password.' });
        const headers = { apikey: serviceKey, Authorization: 'Bearer ' + serviceKey, 'Content-Type': 'application/json' };
        if (method === 'GET' && path.endsWith('/dashboard')) {
          const offset = Number(url.searchParams.get('offset') ?? '0');
          if (!Number.isSafeInteger(offset) || offset < 0) return reply(res, 400, { error: 'Invalid page.' });
          const search = (url.searchParams.get('q') ?? '').trim();
          const userQuery = (url.searchParams.get('userQuery') ?? '').trim();
          if ([search, userQuery].some(value => value.length > 100 || value.includes('\0'))) {
            return reply(res, 400, { error: 'Enter a search of up to 100 characters.' });
          }
          const resources = {
            listings: '/rest/v1/listings?select=id,title,description,college,category,price_paise,hidden,reserved,sold,removed_at&order=created_at.desc,id&limit=25',
            reports: '/rest/v1/listing_reports?select=listing_id,reason,created_at,listings(title,hidden)&reviewed_at=is.null&order=created_at.desc,id&limit=25',
            profiles: '/rest/v1/stu_profiles?select=display_name,college,phone&order=display_name,user_id&limit=25',
          };
          const entries = await Promise.all(Object.entries(resources).map(async ([name, target]) => {
            const resource = new URL(target + '&offset=' + offset, supabaseUrl);
            const query = name === 'profiles' ? userQuery : name === 'listings' ? search : '';
            if (query) {
              const literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              const quoted = '"' + literal.replace(/["\\]/g, '\\$&') + '"';
              const fields = name === 'profiles' ? ['display_name'] : ['title', 'description', 'college', 'category'];
              const filters = fields.map(field => field + '.imatch.' + quoted);
              const phoneDigits = query.replace(/\D/g, '');
              if (name === 'profiles' && phoneDigits && /^\+?[\d\s()-]+$/.test(query)) {
                filters.push('phone.like.*' + phoneDigits + '*');
              }
              resource.searchParams.set('or', '(' + filters.join(',') + ')');
            }
            const result = await fetch(resource, {
              headers, signal: AbortSignal.timeout(10000),
            });
            if (!result.ok) throw new Error('Admin data could not be loaded.');
            return [name, await result.json()];
          }));
          return reply(res, 200, Object.fromEntries(entries));
        }
        if (method === 'POST' && path === '/api/cloud-auth/admin/listing') {
          const input = await readJson(req, 4096);
          if (!isOrderId(input?.id) || !['edit', 'remove'].includes(input?.action)) {
            return reply(res, 400, { error: 'Choose a valid listing action.' });
          }
          let changes = null;
          if (input.action === 'edit') {
            const fields = [
              ['title', 80], ['description', 1000], ['college', 100],
            ];
            changes = {};
            for (const [field, max] of fields) {
              const value = typeof input[field] === 'string' ? input[field].trim() : '';
              if (!value || value.length > max) return reply(res, 400, { error: 'Check the ' + field + ' field.' });
              changes[field] = value;
            }
            if (!categories.includes(input.category)
              || !Number.isSafeInteger(input.pricePaise) || input.pricePaise < 0 || input.pricePaise > 1000000000) {
              return reply(res, 400, { error: 'Choose a valid category and price.' });
            }
            changes.category = input.category;
            changes.price_paise = input.pricePaise;
          }
          const result = await fetch(new URL('/rest/v1/rpc/manage_stu_listing', supabaseUrl), {
            method: 'POST', headers, signal: AbortSignal.timeout(10000),
            body: JSON.stringify({ listing_uuid: input.id, actor: account.id, operation: input.action, changes }),
          });
          if (result.status === 404) return reply(res, 503, { error: 'Apply the admin listing migration first.' });
          if (result.status === 400 || result.status === 409) {
            return reply(res, 409, { error: 'The listing is unavailable or its price is locked by a reservation or sale.' });
          }
          if (!result.ok) return reply(res, 502, { error: 'Could not update the listing.' });
          return reply(res, 200, {});
        }
        if (method === 'POST' && path.endsWith('/moderate')) {
          const input = await readJson(req, 4096);
          if (!isOrderId(input?.id) || typeof input.hidden !== 'boolean') {
            return reply(res, 400, { error: 'Choose a valid listing action.' });
          }
          const result = await fetch(new URL('/rest/v1/rpc/moderate_stu_listing', supabaseUrl), {
            method: 'POST', headers, signal: AbortSignal.timeout(10000),
            body: JSON.stringify({ listing_uuid: input.id, actor: account.id, should_hide: input.hidden }),
          });
          if (!result.ok) return reply(res, 502, { error: 'Could not update the listing.' });
          return reply(res, 200, {});
        }
        return reply(res, 404, { error: 'Page not found.' });
      }
      if (method === 'POST' && path === '/api/cloud-auth/payout/simulate') {
        const account = await currentAccount();
        if (!account) return reply(res, 401, { error: 'Sign in as the seller.' });
        const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
        if (!testPayoutSimulationEnabled()) {
          return reply(res, 503, { error: 'Test payout simulation is disabled.' });
        }
        const orderId = (await readJson(req, 4096))?.id;
        if (typeof orderId !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(orderId)) {
          return reply(res, 400, { error: 'Choose a valid order.' });
        }
        const saved = await fetch(new URL('/rest/v1/rpc/simulate_seller_payout', supabaseUrl), {
          method: 'POST',
          headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
          body: JSON.stringify({ order_uuid: orderId, seller_uuid: account.id }),
          signal: AbortSignal.timeout(10000),
        });
        if (saved.status === 403) return reply(res, 403, { error: 'This test payout is unavailable for your account.' });
        if (saved.status === 404) return reply(res, 503, { error: 'Apply the seller test payouts migration first.' });
        if (!saved.ok) return reply(res, 502, { error: 'Could not update the test payout.' });
        return reply(res, 200, { status: 'simulated_settled' });
      }
      if (method === 'POST' && ['/api/cloud-auth/refund/start', '/api/cloud-auth/refund/check'].includes(path)) {
        if (!await currentAccount()) return reply(res, 401, { error: 'Sign in to view refunds.' });
        const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
        if (!testPaymentsConfigured() || !serviceKey) {
          return reply(res, 503, { error: 'Razorpay Test Mode is awaiting server setup.' });
        }
        const input = await readJson(req, 4096);
        const id = input?.id;
        if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) {
          return reply(res, 400, { error: 'Choose a valid order.' });
        }
        const initiate = path.endsWith('/start');
        const order = await supabase('/rest/v1/rpc/begin_test_refund', {
          token, method: 'POST', body: { order_uuid: id, initiate },
        });
        if (order.status === 404) return reply(res, 503, { error: 'Apply the test refunds migration first.' });
        if (order.status === 403) return reply(res, 403, { error: 'You do not have access to this refund action.' });
        if (order.status === 400) return reply(res, 409, { error: 'This order is not eligible for a test refund.' });
        if (!order.ok) return reply(res, 502, { error: 'Could not check refund eligibility.' });
        const { status, paymentId, amount } = await order.json();
        if (status !== 'pending') return reply(res, 200, { status });
        try {
          const refund = await getTestRefund(id, paymentId, amount, initiate);
          if (['processed', 'failed'].includes(refund.status)) {
            const saved = await fetch(new URL('/rest/v1/rpc/record_test_refund', supabaseUrl), {
              method: 'POST',
              headers: { apikey: serviceKey, Authorization: 'Bearer ' + serviceKey, 'Content-Type': 'application/json' },
              body: JSON.stringify({ order_uuid: id, payment_reference: paymentId,
                refund_reference: refund.id, amount, result: refund.status }),
              signal: AbortSignal.timeout(10000),
            });
            if (!saved.ok) throw new Error('Refund record HTTP ' + saved.status);
          }
          return reply(res, 200, { status: refund.status });
        } catch (error) {
          console.error('Test refund:', error.message);
          return reply(res, 502, { error: 'Refund could not be confirmed. The listing remains reserved. Try again from Orders.' });
        }
      }
      if (method === 'POST' && ['/api/cloud-auth/payment/start', '/api/cloud-auth/payment/check', '/api/cloud-auth/payment/cancel'].includes(path)) {
        const account = await currentAccount();
        if (!account) return reply(res, 401, { error: 'Sign in as the buyer to use checkout.' });
        const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
        if (!testPaymentsConfigured() || !serviceKey) {
          return reply(res, 503, { error: 'Razorpay Test Mode is awaiting server setup.' });
        }
        const input = await readJson(req, 4096);
        const id = input?.id;
        if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) {
          return reply(res, 400, { error: 'Choose a valid order.' });
        }
        const cancel = path.endsWith('/cancel');
        const operation = cancel ? 'get_test_payment_cancellation' : 'start_test_payment';
        const order = await supabase('/rest/v1/rpc/' + operation, {
          token, method: 'POST', body: { order_uuid: id },
        });
        if (order.status === 404) return reply(res, 503, { error: 'Checkout needs the payments migration.' });
        if (order.status === 403) return reply(res, 403, { error: 'Checkout is available to the buyer.' });
        if (order.status === 400) return reply(res, 409, { error: 'This order is not awaiting payment.' });
        if (!order.ok) return reply(res, 502, { error: 'Could not check order eligibility.' });
        const { amount, paid, cancelled } = await order.json();
        if (cancelled) return reply(res, 200, { cancelled: true });
        if (paid) return reply(res, 200, { paid: true });
        try {
          if (cancel) {
            if (!await cancelTestPayment(id, amount)) {
              return reply(res, 409, { error: 'Razorpay did not confirm closure of the unpaid link. The item remains reserved.' });
            }
            const saved = await fetch(new URL('/rest/v1/rpc/finish_test_payment_cancellation', supabaseUrl), {
              method: 'POST',
              headers: { apikey: serviceKey, Authorization: 'Bearer ' + serviceKey, 'Content-Type': 'application/json' },
              body: JSON.stringify({ order_uuid: id, buyer_uuid: account.id }),
              signal: AbortSignal.timeout(10000),
            });
            if (!saved.ok) throw new Error('Cancellation record HTTP ' + saved.status);
            return reply(res, 200, { cancelled: true });
          }
          const payment = await getTestPayment(id, amount, path.endsWith('/start'));
          if (payment.closed) return reply(res, 409, { error: 'The Razorpay payment link is closed.' });
          if (!payment.id) return reply(res, 200, { paid: false, url: payment.url });
          const saved = await fetch(new URL('/rest/v1/rpc/record_test_payment', supabaseUrl), {
            method: 'POST',
            headers: { apikey: serviceKey, Authorization: 'Bearer ' + serviceKey, 'Content-Type': 'application/json' },
            body: JSON.stringify({ order_uuid: id, payment_reference: payment.id, amount }),
            signal: AbortSignal.timeout(10000),
          });
          if (!saved.ok) throw new Error('Payment record HTTP ' + saved.status);
          return reply(res, 200, { paid: true });
        } catch (error) {
          console.error('Test checkout:', error.message);
          return reply(res, 502, { error: cancel ? 'Cancellation could not be completed. The item remains reserved. Try again from Orders.' : 'Payment could not be checked. Try again from Orders.' });
        }
      }
      const activityRoutes = {
        'GET /api/cloud-auth/activity/state': 'stu_inbox_activity',
        'GET /api/cloud-auth/activity/notifications': 'my_stu_notifications',
        'POST /api/cloud-auth/activity/close': 'close_unpaid_order',
        'POST /api/cloud-auth/activity/accept': 'accept_cloud_order_with_chat',
        'POST /api/cloud-auth/activity/confirm': 'confirm_order_receipt',
        'POST /api/cloud-auth/activity/order': 'place_cloud_order',
        'POST /api/cloud-auth/activity/chat': 'open_listing_chat',
        'POST /api/cloud-auth/activity/message': 'send_chat_message',
        'POST /api/cloud-auth/activity/seen': 'read_chat_notification',
      };
      const operation = activityRoutes[method + ' ' + path];
      if (operation) {
        if (!await currentAccount()) return reply(res, 401, { error: 'Sign in to use Inbox.' });
        const input = method === 'POST' ? await readJson(req, 8192) : {};
        const isUuid = value => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
        const message = typeof input?.text === 'string' ? input.text.trim() : '';
        let args = {};
        if (operation === 'close_unpaid_order') {
          if (!isUuid(input?.id) || !['seller_declined', 'buyer_cancelled'].includes(input?.reason)) {
            return reply(res, 400, { error: 'Choose a valid order action.' });
          }
          args = { order_uuid: input.id, reason: input.reason };
        } else if (['accept_cloud_order_with_chat', 'confirm_order_receipt'].includes(operation)) {
          if (!isUuid(input?.id)) return reply(res, 400, { error: 'Choose a valid order.' });
          args = { order_uuid: input.id };
        } else if (operation === 'place_cloud_order') {
          const ids = input?.ids;
          if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100 || !ids.every(isUuid)) {
            return reply(res, 400, { error: 'Choose valid listings.' });
          }
          if (input.method !== undefined && !['razorpay', 'cod'].includes(input.method)) {
            return reply(res, 400, { error: 'Choose a valid payment method.' });
          }
          if (environment === 'production' && input.method && input.method !== 'cod') {
            return reply(res, 400, { error: 'Production checkout currently offers Cash on Delivery.' });
          }
          const paymentMethod = environment === 'production' ? 'cod' : input.method;
          args = { listing_ids: ids, ...(paymentMethod && { method: paymentMethod }) };
        } else if (operation === 'open_listing_chat') {
          if (!isUuid(input?.id)) return reply(res, 400, { error: 'Choose a valid listing.' });
          args = { listing: input.id };
        } else if (operation === 'send_chat_message') {
          if (!isUuid(input?.id) || !message || message.length > 500) {
            return reply(res, 400, { error: 'Choose a conversation and enter a message up to 500 characters.' });
          }
          args = { chat: input.id, message_body: message };
        } else if (operation === 'read_chat_notification') {
          if (!Number.isSafeInteger(input?.id) || input.id <= 0) return reply(res, 400, { error: 'Invalid notification.' });
          args = { notification: input.id };
        }
        const response = await supabase('/rest/v1/rpc/' + operation, { method: 'POST', token, body: args });
        if (response.status === 404) return reply(res, 503, {
          error: ['place_cloud_order', 'accept_cloud_order_with_chat', 'confirm_order_receipt', 'close_unpaid_order'].includes(operation) ? 'Cloud orders need the latest migration.' : 'Cloud Inbox needs the messaging migration.',
        });
        if (response.status === 409) return reply(res, 409, { error: 'An item is already reserved or belongs to you.' });
        if (response.status === 403) return reply(res, 403, { error: 'This record is unavailable for your account.' });
        if (response.status === 400) return reply(res, 400, { error: operation === 'confirm_order_receipt' ? 'The seller must accept and any required payment must be verified before you can confirm receipt.' : ['accept_cloud_order_with_chat', 'close_unpaid_order'].includes(operation) ? 'This order is no longer eligible for that action.' : 'Check the details and try again.' });
        if (!response.ok) return reply(res, 502, { error: 'Cloud Inbox is temporarily unavailable.' });
        if (operation === 'stu_inbox_activity') {
          return reply(res, 200, { ...await response.json(),
            simulatePayouts: testPayoutSimulationEnabled() });
        }
        if (operation === 'my_stu_notifications') return reply(res, 200, await response.json());
        if (operation === 'open_listing_chat' || operation === 'accept_cloud_order_with_chat') {
          return reply(res, 200, { id: await response.json() });
        }
        return reply(res, 200, {});
      }
      if (path === '/api/cloud-auth/my-listings' && method === 'GET') {
        const account = await currentAccount();
        if (!account) return reply(res, 401, { error: 'Sign in to view your listings.' });
        const offset = Number(url.searchParams.get('offset') ?? '0');
        if (!Number.isSafeInteger(offset) || offset < 0) return reply(res, 400, { error: 'Invalid page.' });
        return reply(res, 200, await cloudListings({ id: account.id, token, offset }));
      }
      if (path === '/api/cloud-auth/my-listings/remove' && method === 'POST') {
        if (!await currentAccount()) return reply(res, 401, { error: 'Sign in to delete a listing.' });
        const input = await readJson(req, 4096);
        if (!isOrderId(input?.id)) return reply(res, 400, { error: 'Choose a valid listing.' });
        const result = await supabase('/rest/v1/rpc/remove_own_stu_listing', {
          token, method: 'POST', body: { listing_uuid: input.id },
        });
        if (!result.ok) {
          const failure = await result.json().catch(() => ({}));
          if (failure.code === '22023') return reply(res, 409, { error: 'Finish or close the active order before deleting this listing.' });
          return reply(res, 502, { error: 'Could not delete the listing.' });
        }
        if (!await result.json()) return reply(res, 404, { error: 'Listing unavailable.' });
        return reply(res, 200, {});
      }
      if (method === 'POST' && path.endsWith('/publish')) {
        const account = await currentAccount();
        if (!account) return reply(res, 401, { error: 'Verify your account before posting.' });
        const { title, description, college, category, condition, price, photos } = await readJson(req, 11_000_000) ?? {};
        const validText = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max;
        if (!validText(title, 80) || !validText(description, 1000) || !validText(college, 100)
          || !categories.includes(category)
          || (condition !== undefined && !itemConditions.includes(condition))
          || !Number.isSafeInteger(price) || price < 0 || price > 10000000
          || !Array.isArray(photos) || photos.length < 1 || photos.length > 4) {
          return reply(res, 400, { error: 'Check the listing details and select one to four photos.' });
        }
        const images = photos.map(photo => typeof photo === 'string'
          && /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(photo));
        if (images.some(image => !image || Buffer.byteLength(image[2], 'base64') > 2_000_000)) {
          return reply(res, 400, { error: 'Use JPG, PNG or WebP photos up to 2 MB each.' });
        }
        const paths = [];
        try {
          for (const [, mime, base64] of images) {
            const object = account.id + '/' + randomBytes(16).toString('hex');
            paths.push(object);
            const upload = await supabase('/storage/v1/object/listing-photos/' + object, {
              method: 'POST', token, mime, body: Buffer.from(base64, 'base64'),
            });
            if (!upload.ok) throw new Error('Photo upload returned HTTP ' + upload.status);
          }
          const operation = condition === undefined ? 'publish_listing' : 'publish_listing_with_condition';
          const published = await supabase('/rest/v1/rpc/' + operation, {
            method: 'POST', token, body: { listing_title: title.trim(), listing_description: description.trim(),
              listing_college: college.trim(), listing_category: category, listing_price: price * 100,
              photo_paths: paths, ...(condition !== undefined && { listing_condition: condition }) },
          });
          if (!published.ok) throw new Error('Listing publish returned HTTP ' + published.status);
          return reply(res, 201, { id: await published.json() });
        } catch (error) {
          console.error(error.message);
          if (paths.length) await supabase('/storage/v1/object/listing-photos', {
            method: 'DELETE', token, body: { prefixes: paths },
          }).catch(() => {});
          return reply(res, 502, { error: 'Cloud publishing failed. Try again later.' });
        }
      }
    }
    if (method === 'GET' && path === '/api/account') return reply(res, 200, { id: user ? "user-" + user.id : null, email: user?.email ?? null });
    if (method === 'GET' && path === '/api/cloud-listings') {
      try {
        return reply(res, 200, await cloudListings());
      } catch (error) {
        console.error(error.message);
        return reply(res, 502, { error: 'Cloud listings are temporarily unavailable.' });
      }
    }
    if (cloudOnly) {
      if (method === 'GET' && path === '/api/listings') return reply(res, 200, []);
      return reply(res, 404, { error: 'Page not found.' });
    }
    if (method === 'GET' && path === '/api/listings') {
      const listings = db.prepare(`SELECT listings.*, college, category, photos, orders.listing_id IS NOT NULL AS sold FROM listings LEFT JOIN orders ON orders.listing_id = listings.id
        LEFT JOIN listing_details ON listing_details.listing_id = listings.id ORDER BY listings.id DESC`).all();
      return reply(res, 200, listings.map(({ user_id, photos, ...item }) => ({
        ...item, seller: 'user-' + user_id, category: item.category ?? 'Other',
        photos: photos ? JSON.parse(photos) : [item.photo],
      })));
    }
    if (method === 'POST' && path === '/api/logout') {
      if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
      return reply(res, 200, {}, { 'Set-Cookie': 'session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' });
    }
    if (method === 'POST' && ['/api/signup', '/api/login'].includes(path)) {
      if (!allowAuthAttempt(req.socket.remoteAddress)) {
        return reply(res, 429, { error: 'Too many sign-in attempts. Try again later.' }, { 'Retry-After': '900' });
      }
      const body = await readJson(req, 8192);
      const identifier = body?.identifier ?? body?.email;
      const input = typeof identifier === 'string' ? identifier.trim().toLowerCase() : '';
      const phone = input.replace(/[()\s-]/g, '').replace(/^\+91(?=\d{10}$)/, '');
      const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input) && input.length <= 254
        ? input : /^\+?\d{10,15}$/.test(phone) ? phone : '';
      const password = body?.password;
      if (!email || typeof password !== 'string' || password.length < 8 || password.length > 128) {
        return reply(res, 400, { error: 'Enter an email or phone number and a password of 8 to 128 characters.' });
      }
      const existing = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      let id;
      if (path === '/api/signup') {

        const salt = randomBytes(16).toString('hex');
        const hash = (await hashPassword(password, salt, 64)).toString('hex');
        const result = db.prepare('INSERT INTO users (email, salt, hash) VALUES (?, ?, ?) ON CONFLICT(email) DO NOTHING').run(email, salt, hash);
        if (!result.changes) return reply(res, 409, { error: 'An account already exists for that email or phone number.' });
        id = result.lastInsertRowid;
      } else {
        const hash = await hashPassword(password, existing?.salt ?? 'retrade-missing-account', 64);
        if (!existing || !timingSafeEqual(hash, Buffer.from(existing.hash, 'hex'))) {
          return reply(res, 401, { error: 'Sign-in details are incorrect.' });
        }
        id = existing.id;
      }
      const session = randomBytes(32).toString('hex');
      db.prepare('DELETE FROM sessions WHERE expires <= ? OR token = ?').run(Date.now(), token ?? '');
      db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(sessionDigest(session), id, Date.now() + 86400000);
      return reply(res, 200, { id: "user-" + id, email }, { 'Set-Cookie': `session=${session}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400` });
    }
    if (method === 'POST' && path === '/api/listings') {
      if (!user) return reply(res, 401, { error: 'Sign in to post a listing.' });
      const { title, description, price, photo, photos, college, category } = await readJson(req, 11_000_000) ?? {};
      const images = photos ?? [photo];
      const validPhoto = image => typeof image === 'string'
        && /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(image)
        && Buffer.byteLength(image.slice(image.indexOf(',') + 1), 'base64') <= 2_000_000;
      const validText = (value, length) => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= length;
      if (!validText(title, 80) || !validText(description, 1000) || !validText(college, 100)
        || !categories.includes(category)
        || !Number.isSafeInteger(price) || price < 0 || price > 10000000
        || !Array.isArray(images) || images.length < 1 || images.length > 4 || !images.every(validPhoto)) {
        return reply(res, 400, { error: 'Check the college, category, listing details and photos (up to 4, 2 MB each).' });
      }
      db.exec('BEGIN');
      let id;
      try {
        id = db.prepare('INSERT INTO listings (user_id, title, description, price, photo) VALUES (?, ?, ?, ?, ?)')
          .run(user.id, title.trim(), description.trim(), price, images[0]).lastInsertRowid;
        db.prepare('INSERT INTO listing_details VALUES (?, ?, ?, ?)').run(id, college.trim(), category, JSON.stringify(images));
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return reply(res, 201, { id });
    }
    if (path.startsWith('/api/activity/')) {
      if (!user) return reply(res, 401, { error: 'Sign in to continue.' });
      const action = path.slice('/api/activity/'.length);
      if (method === 'GET' && action === 'state') {
        const orders = db.prepare(`SELECT listings.id, title, price, buyer, user_id AS seller
          FROM orders JOIN listings ON listings.id = listing_id WHERE buyer = ? OR user_id = ? ORDER BY orders.rowid DESC`).all(user.id, user.id);
        const chats = db.prepare(`SELECT chats.id, title, buyer, user_id AS seller FROM chats JOIN listings
          ON listings.id = listing_id WHERE buyer = ? OR user_id = ? ORDER BY chats.id DESC`).all(user.id, user.id);
        const messages = db.prepare('SELECT sender, text FROM messages WHERE chat = ? ORDER BY id');
        const alerts = db.prepare('SELECT id, kind, target, text FROM alerts WHERE recipient = ? AND seen = 0 ORDER BY id').all(user.id);
        return reply(res, 200, { orders, chats: chats.map(chat => ({ ...chat, messages: messages.all(chat.id) })), alerts });
      }
      if (method === 'POST') {
        const body = await readJson(req, 16_000) ?? {};
        const listing = db.prepare('SELECT id, user_id, title FROM listings WHERE id = ?');
        const alert = db.prepare('INSERT INTO alerts (recipient, kind, target, text) VALUES (?, ?, ?, ?)');
        if (action === 'seen') {
          db.prepare('UPDATE alerts SET seen = 1 WHERE id = ? AND recipient = ?').run(Number(body.id), user.id);
          return reply(res, 200, {});
        }
        if (action === 'order') {
          const ids = body.ids;
          if (!Array.isArray(ids) || !ids.length || ids.length > 100 || !ids.every(Number.isSafeInteger) || new Set(ids).size !== ids.length) {
            return reply(res, 400, { error: 'Select valid listings.' });
          }
          db.exec('BEGIN IMMEDIATE');
          try {
            const items = ids.map(id => listing.get(id));
            const sold = db.prepare('SELECT 1 FROM orders WHERE listing_id = ?');
            if (items.some(item => !item || item.user_id === user.id || sold.get(item.id))) {
              db.exec('ROLLBACK');
              return reply(res, 409, { error: 'An item is unavailable or belongs to you.' });
            }
            const insert = db.prepare('INSERT INTO orders VALUES (?, ?)');
            for (const item of items) {
              insert.run(item.id, user.id);
              alert.run(item.user_id, 'order', item.id, 'New order for ' + item.title);
            }
            db.exec('COMMIT');
          } catch (error) {
            db.exec('ROLLBACK');
            throw error;
          }
          return reply(res, 201, {});
        }
        if (action === 'chat') {
          const item = listing.get(Number(body.id));
          if (!item || item.user_id === user.id) return reply(res, 400, { error: 'Choose another seller’s listing.' });
          db.prepare('INSERT OR IGNORE INTO chats (listing_id, buyer) VALUES (?, ?)').run(item.id, user.id);
          const chat = db.prepare('SELECT id FROM chats WHERE listing_id = ? AND buyer = ?').get(item.id, user.id);
          return reply(res, 200, chat);
        }
        if (action === 'message') {
          const chat = db.prepare(`SELECT chats.id, buyer, user_id AS seller, title FROM chats JOIN listings ON listings.id = listing_id
            WHERE chats.id = ? AND (buyer = ? OR user_id = ?)`).get(Number(body.id), user.id, user.id);
          if (!chat) return reply(res, 404, { error: 'Conversation unavailable.' });
          const text = typeof body.text === 'string' ? body.text.trim() : '';
          if (!text || text.length > 500) return reply(res, 400, { error: 'Enter a message up to 500 characters.' });
          db.exec('BEGIN');
          try {
            db.prepare('INSERT INTO messages (chat, sender, text) VALUES (?, ?, ?)').run(chat.id, user.id, text);
            alert.run(user.id === chat.buyer ? chat.seller : chat.buyer, 'message', chat.id, 'New message about ' + chat.title);
            db.exec('COMMIT');
          } catch (error) {
            db.exec('ROLLBACK');
            throw error;
          }
          return reply(res, 201, {});
        }
      }
    }
    reply(res, 404, { error: 'Page not found.' });
  } catch (error) {
    console.error(error);
    if (!res.headersSent) reply(res, 500, { error: 'Something went wrong. Try again.' });
    else res.end();
  }
}).listen(Number(process.env.PORT ?? process.env.RETRADE_PORT ?? 3000), cloudOnly ? '0.0.0.0' : '127.0.0.1', function () {
  console.log(`StuBuy is running at http://127.0.0.1:${this.address().port}`);
  orderEmailStatus = startOrderEmails(supabaseUrl);
});
