'use strict';
/**
 * GET /login without a token, /signup, and /register redirect to the home forms.
 * GET /login?token= keeps the magic-link page. GET /health matches /api/health.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const dbFile = path.join(os.tmpdir(), `wic-auth-redirects-${process.pid}.db`);
for (const extra of [dbFile, dbFile + '-wal', dbFile + '-shm']) {
  try { fs.unlinkSync(extra); } catch (e) {}
}

process.env.NODE_ENV = 'test';
process.env.WIC_DB_PATH = dbFile;
process.env.JWT_SECRET = 'unit-test-jwt-secret-at-least-32-chars';
process.env.ADMIN_PASSWORD = 'unit-test-admin-password';
process.env.WHOP_CHECKOUT_URL_MONTHLY = '';
process.env.WHOP_CHECKOUT_URL_YEARLY = '';
process.env.STRIPE_SECRET_KEY = '';
process.env.STRIPE_PRICE_ID = '';

const { app, db } = require('../server');

function listen() {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

function request(port, urlPath, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method: 'GET',
      path: urlPath,
      headers: headers || {},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          raw: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function assertLocalRedirect(res, location, label) {
  assert.strictEqual(res.status, 302, label + ' status');
  assert.strictEqual(res.headers.location, location, label + ' Location');
  assert.ok(!/^https?:/i.test(String(res.headers.location || '')), label + ' Location stays on this origin');
  assert.ok(!String(res.headers.location || '').includes('//'), label + ' Location is not protocol-relative');
}

async function main() {
  const landingSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'landing.html'), 'utf8');
  assert.ok(landingSrc.includes("new URLSearchParams(location.search).get('auth')"), 'home reads the auth query');
  assert.ok(landingSrc.includes("authIntent === 'login'"), 'home opens login for auth=login');
  assert.ok(landingSrc.includes('showLoginModal()'), 'home login path calls showLoginModal');
  assert.ok(landingSrc.includes("authIntent === 'signup'"), 'home opens signup for auth=signup');
  assert.ok(landingSrc.includes("document.getElementById('trial-email')"), 'home signup path focuses the trial email');
  assert.ok(landingSrc.includes('id="trial-form"'), 'home still has the trial form');
  assert.ok(landingSrc.includes('id="modal-login-form"'), 'home still has the login modal form');
  assert.ok(landingSrc.includes('id="tester-signup-form"'), 'home still has the invite tester form');

  const loginSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'login-verify.js'), 'utf8');
  assert.match(loginSrc, /new URLSearchParams\(location\.search\)\.get\('token'\)/);
  assert.match(loginSrc, /fetch\('\/api\/verify-magic\?token=' \+ encodeURIComponent\(token\)\)/);

  const { server, port } = await listen();
  try {
    const loginBare = await request(port, '/login');
    assertLocalRedirect(loginBare, '/?auth=login', 'GET /login');

    const loginEmpty = await request(port, '/login?token=');
    assertLocalRedirect(loginEmpty, '/?auth=login', 'GET /login?token=');

    const loginOpen = await request(port, '/login?next=' + encodeURIComponent('https://evil.example/phish'));
    assertLocalRedirect(loginOpen, '/?auth=login', 'GET /login?next= ignores the foreign target');

    const loginToken = await request(port, '/login?token=magic-link-fixture');
    assert.strictEqual(loginToken.status, 200, 'GET /login?token= stays on the verify page');
    assert.ok(loginToken.raw.includes('src="/login-verify.js"'), 'token login still loads login-verify.js');
    assert.ok(loginToken.raw.includes('Verifying your login link...'), 'token login still shows the verify copy');
    assert.ok(!loginToken.headers.location, 'token login does not redirect');

    const signup = await request(port, '/signup');
    assertLocalRedirect(signup, '/?auth=signup', 'GET /signup');

    const register = await request(port, '/register');
    assertLocalRedirect(register, '/?auth=signup', 'GET /register');

    const signupOpen = await request(port, '/signup?redirect=' + encodeURIComponent('https://evil.example'));
    assertLocalRedirect(signupOpen, '/?auth=signup', 'GET /signup?redirect= ignores the foreign target');

    const registerOpen = await request(port, '/register?next=' + encodeURIComponent('//evil.example'));
    assertLocalRedirect(registerOpen, '/?auth=signup', 'GET /register?next= ignores the foreign target');

    const homeLogin = await request(port, '/?auth=login');
    assert.strictEqual(homeLogin.status, 200, 'GET /?auth=login serves home');
    assert.ok(homeLogin.raw.includes('id="modal-login-form"'), 'home login landing includes the login modal form');
    assert.ok(homeLogin.raw.includes("authIntent === 'login'"), 'home login landing includes the auth script');

    const homeSignup = await request(port, '/?auth=signup');
    assert.strictEqual(homeSignup.status, 200, 'GET /?auth=signup serves home');
    assert.ok(homeSignup.raw.includes('id="trial-form"'), 'home signup landing includes the trial form');
    assert.ok(homeSignup.raw.includes("getElementById('trial-email')"), 'home signup landing focuses the trial email');

    const apiHealth = await request(port, '/api/health');
    const health = await request(port, '/health');
    assert.strictEqual(apiHealth.status, 200, 'GET /api/health status');
    assert.strictEqual(health.status, 200, 'GET /health status');
    assert.strictEqual(health.raw, apiHealth.raw, 'GET /health body matches /api/health');
    assert.deepStrictEqual(JSON.parse(health.raw), { ok: true });
    assert.ok(/json/i.test(String(health.headers['content-type'] || '')), 'GET /health is json');

    const healthQuery = await request(port, '/health?ping=1');
    assert.strictEqual(healthQuery.status, 200, 'GET /health?ping=1 status');
    assert.strictEqual(healthQuery.raw, apiHealth.raw, 'GET /health?ping=1 body matches /api/health');

    const healthHost = await request(port, '/health', { Host: 'www.thewordincontext.org' });
    assert.strictEqual(healthHost.status, 200, 'GET /health with the public Host still reaches the handler');
    assert.strictEqual(healthHost.raw, apiHealth.raw, 'GET /health with the public Host matches /api/health');

    console.log('lib/auth-redirects.test.js passed');
  } finally {
    server.close();
    try { db.close(); } catch (e) {}
    for (const extra of [dbFile, dbFile + '-wal', dbFile + '-shm']) {
      try { fs.unlinkSync(extra); } catch (e) {}
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
