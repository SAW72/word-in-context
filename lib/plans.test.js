'use strict';
/**
 * Covenant reading plan: loader checks, then the read-only API and the
 * static block. Run with --loader for the checks that do not boot the server.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const jwt = require('jsonwebtoken');

const loaderOnly = process.argv.includes('--loader');
const root = path.join(__dirname, '..');
const covenantPath = path.join(root, 'public', 'data', 'plans', 'covenant.json');

delete process.env.WIC_PLANS_DIR;

const plans = require('./plans');

let checks = 0;
const failures = [];

function note(fn) {
  checks += 1;
  try {
    fn();
  } catch (err) {
    failures.push(err && err.message ? err.message : String(err));
  }
}

function finish(label) {
  if (failures.length) {
    console.error(label + ' FAILED (' + failures.length + ' failures, ' + checks + ' checks)');
    for (const failure of failures) console.error('FAIL: ' + failure);
    process.exit(1);
  }
  console.log(label + ' passed (' + checks + ' checks)');
}

function readerBookNames() {
  const src = fs.readFileSync(path.join(root, 'public', 'bible-core.js'), 'utf8');
  const start = src.indexOf('const BIBLE_BOOKS');
  const end = src.indexOf('const ENGLISH_TRANS');
  const slice = src.slice(start, end);
  const names = [];
  const re = /name:\s*'([^']+)'/g;
  let match;
  while ((match = re.exec(slice))) names.push(match[1].toLowerCase());
  return new Set(names);
}

function assertDayLinks(day, bookNames) {
  const links = day.links || [];
  const expected = day.day === 8 || day.day === 15 ? 2 : 1;
  assert.strictEqual(links.length, expected, 'day ' + day.day + ' link count');
  for (const link of links) {
    assert.strictEqual(typeof link.label, 'string', 'day ' + day.day + ' label');
    assert.ok(link.label.length > 0, 'day ' + day.day + ' label empty');
    assert.match(
      link.href,
      /^\/read\/[A-Za-z0-9-]+\/\d{1,3}(?:\/\d{1,3})?$/,
      'day ' + day.day + ' href ' + link.href
    );
    const parts = link.href.split('/');
    const book = parts[2].replace(/-/g, ' ');
    assert.ok(bookNames.has(book.toLowerCase()), 'reader book list misses ' + book + ' from ' + link.href);
    if (link.href.split('/').length === 4) {
      assert.ok(!link.label.includes(':'), 'whole chapter label should not name a verse: ' + link.label);
    } else {
      const verse = Number(parts[4]);
      assert.ok(link.label.includes(':' + verse), 'label should name the first verse ' + link.label);
    }
  }
}

const bookNames = readerBookNames();
const covenantRaw = fs.readFileSync(covenantPath, 'utf8');
const covenant = JSON.parse(covenantRaw);
const adminReq = { isAdmin: true };
const publicReq = {};

note(() => assert.strictEqual(typeof plans.listPlans, 'function'));
note(() => assert.strictEqual(typeof plans.getPlan, 'function'));
note(() => assert.strictEqual(typeof plans.getPlanDay, 'function'));
note(() => assert.strictEqual(typeof plans.setPlanStatus, 'function'));
note(() => assert.strictEqual(typeof plans.loadAllPlans, 'function'));

note(() => assert.strictEqual(covenant.id, 'covenant'));
note(() => assert.strictEqual(covenant.status, 'draft'));
note(() => assert.strictEqual(covenant.duration_days, 15));
note(() => assert.strictEqual(covenant.definitions.length, 3));
note(() => {
  assert.deepStrictEqual(covenant.days.map((day) => day.day), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
});
note(() => assert.ok(!covenantRaw.includes('\u2014'), 'covenant.json has an em dash'));
note(() => assert.ok(!covenantRaw.includes('\u2013'), 'covenant.json has an en dash'));

note(() => {
  const loaded = plans.loadAllPlans();
  assert.ok(Array.isArray(loaded) && loaded.some((plan) => plan.id === 'covenant'), 'loader parses covenant.json');
});
note(() => assert.deepStrictEqual(plans.listPlans(publicReq).map((plan) => plan.id), []));
note(() => assert.ok(plans.listPlans(adminReq).some((plan) => plan.id === 'covenant' && plan.status === 'draft')));
note(() => assert.strictEqual(plans.getPlan({ user: { isAdmin: true } }, 'covenant'), null));
note(() => assert.strictEqual(plans.getPlan(publicReq, 'covenant'), null));
note(() => assert.ok(plans.getPlan(adminReq, 'covenant')));
note(() => assert.strictEqual(plans.getPlan(adminReq, '../x'), null));
note(() => assert.strictEqual(plans.getPlan(adminReq, '%2e%2e'), null));
note(() => assert.strictEqual(plans.getPlan(adminReq, 'Covenant'), null));
note(() => assert.strictEqual(plans.getPlan(adminReq, 'a'.repeat(41)), null));
note(() => assert.strictEqual(plans.getPlanDay(publicReq, 'covenant', 1), null));

note(() => {
  const plan = plans.getPlan(adminReq, 'covenant');
  assert.strictEqual(plan.days.length, 15);
  for (const day of plan.days) assertDayLinks(day, bookNames);
  const day8 = plan.days.find((day) => day.day === 8);
  assert.deepStrictEqual(day8.links, [
    { label: 'Deuteronomy 28', href: '/read/Deuteronomy/28' },
    { label: 'Deuteronomy 30:15-20', href: '/read/Deuteronomy/30/15' },
  ]);
  const day2 = plan.days.find((day) => day.day === 2);
  assert.strictEqual(day2.links[0].href, '/read/Genesis/9/8');
  const day15 = plans.getPlanDay(adminReq, 'covenant', 15);
  assert.strictEqual(day15.plan.status, 'draft');
  assert.strictEqual(day15.day.links.length, 2);
  assert.strictEqual(day15.day.links[1].href, '/read/James/5/12');
  assert.strictEqual(plans.getPlanDay(adminReq, 'covenant', 0), null);
  assert.strictEqual(plans.getPlanDay(adminReq, 'covenant', 16), null);
  assert.strictEqual(plans.getPlanDay(adminReq, 'covenant', 'abc'), null);
});

note(() => {
  assert.throws(() => plans.setPlanStatus('../x', 'published'), /Invalid plan id/);
  assert.throws(() => plans.setPlanStatus('%2e%2e', 'draft'), /Invalid plan id/);
  assert.throws(() => plans.setPlanStatus('Covenant', 'published'), /Invalid plan id/);
  assert.throws(() => plans.setPlanStatus('a'.repeat(41), 'draft'), /Invalid plan id/);
  assert.throws(() => plans.setPlanStatus('covenant', 'live'), /Invalid status/);
  assert.throws(() => plans.setPlanStatus('covenant', 'Published'), /Invalid status/);
});

note(() => {
  const pageFiles = ['public/plans.html', 'public/plans.js', 'public/plans.css']
    .map((rel) => path.join(root, rel))
    .filter((file) => fs.existsSync(file));
  assert.ok(pageFiles.some((file) => file.endsWith('plans.html')), 'plans.html exists');
  for (const file of pageFiles) {
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!text.includes('\u2014'), path.basename(file) + ' has an em dash');
    assert.ok(!text.includes('\u2013'), path.basename(file) + ' has an en dash');
  }
  const html = fs.readFileSync(path.join(root, 'public', 'plans.html'), 'utf8');
  assert.ok(html.includes('<meta name="robots" content="noindex">'), 'plans page meta robots');
  assert.ok(html.includes('No reading plans are published yet.'), 'empty state copy');
  assert.ok(html.includes('Draft preview (admin only)'), 'draft preview copy');
  assert.ok(html.includes('What the text supports'), 'in context heading');
  for (const rel of ['public/landing.html', 'public/reader.html', 'public/sitemap.xml', 'public/robots.txt', 'public/sw.js']) {
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.ok(!text.includes('/plans'), rel + ' must not link to /plans');
    assert.ok(!text.includes('plans.html'), rel + ' must not name plans.html');
  }
});

if (loaderOnly) {
  finish('plans loader tests');
} else {
  const dbFile = path.join(os.tmpdir(), 'wic-plans-' + process.pid + '.db');
  for (const extra of [dbFile, dbFile + '-wal', dbFile + '-shm']) {
    try { fs.unlinkSync(extra); } catch (err) {}
  }
  process.env.NODE_ENV = 'test';
  process.env.WIC_DB_PATH = dbFile;
  process.env.JWT_SECRET = 'unit-test-jwt-secret-at-least-32-chars';
  process.env.ADMIN_PASSWORD = 'unit-test-admin-password';
  process.env.TESTER_INVITE_TOKEN = 'unit-test-invite-token-32chars!!';
  process.env.XAI_API_KEY = 'xai-test-key-marker-0123456789abcdef';
  process.env.XAI_MODEL = 'grok-test-model-marker';
  delete process.env.WIC_PLANS_DIR;

  const { app, db } = require('../server');
  const adminToken = jwt.sign({ role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const userToken = jwt.sign({ role: 'user', email: 'reader@example.com' }, process.env.JWT_SECRET, { expiresIn: '1h' });

  function listen() {
    return new Promise((resolve) => {
      const server = http.createServer(app);
      server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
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
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = raw ? JSON.parse(raw) : null; } catch (err) {}
          resolve({ status: res.statusCode, headers: res.headers, raw, json });
        });
      });
      req.on('error', reject);
      req.end();
    });
  }

  function auth(token) {
    return { Authorization: 'Bearer ' + token };
  }

  function noStore(res, label) {
    note(() => {
      assert.ok(
        String(res.headers['cache-control'] || '').toLowerCase().includes('no-store'),
        label + ' cache-control'
      );
    });
    note(() => assert.strictEqual(res.headers['x-robots-tag'], 'noindex', label + ' robots'));
  }

  const blockedPaths = [
    '/data/plans/covenant.json',
    '/data//plans/covenant.json',
    '/%64ata/plans/covenant.json',
    '/data%2fplans/covenant.json',
    '/data%2Fplans/covenant.json',
    '/DATA/PLANS/covenant.json',
    '/foo/%2e%2e/data/plans/covenant.json',
    '/data/plans/',
    '/data/plans',
  ];

  async function serverMain() {
    const { server, port } = await listen();
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wic-plans-api-'));
    try {
      const listed = await request(port, '/api/plans');
      note(() => assert.strictEqual(listed.status, 200, 'public list status'));
      note(() => assert.deepStrictEqual(listed.json, { plans: [] }, 'public list hides the draft'));
      noStore(listed, 'GET /api/plans');

      const adminList = await request(port, '/api/plans', auth(adminToken));
      note(() => assert.strictEqual(adminList.status, 200, 'admin list status'));
      note(() => {
        assert.ok(adminList.json && Array.isArray(adminList.json.plans), 'admin list shape');
        const item = adminList.json.plans.find((plan) => plan.id === 'covenant');
        assert.ok(item, 'admin list includes covenant');
        assert.strictEqual(item.status, 'draft');
        assert.strictEqual(item.duration_days, 15);
        assert.strictEqual(item.day_count, 15);
        assert.strictEqual(item.title, covenant.title);
        assert.ok(!Object.prototype.hasOwnProperty.call(item, 'days'), 'list item omits days');
        assert.ok(!Object.prototype.hasOwnProperty.call(item, 'definitions'), 'list item omits definitions');
      });
      noStore(adminList, 'GET /api/plans admin');

      const userList = await request(port, '/api/plans', auth(userToken));
      note(() => assert.deepStrictEqual(userList.json, { plans: [] }, 'user JWT is not admin'));

      const hidden = await request(port, '/api/plans/covenant');
      note(() => assert.strictEqual(hidden.status, 404, 'public plan 404'));
      note(() => assert.ok(!hidden.raw.includes("God's Binding Word"), 'public plan body leaks the title'));
      note(() => assert.notStrictEqual(hidden.status, 401, 'draft must not be 401'));
      noStore(hidden, 'GET /api/plans/covenant public');

      const shown = await request(port, '/api/plans/covenant', auth(adminToken));
      note(() => assert.strictEqual(shown.status, 200, 'admin plan 200'));
      note(() => {
        assert.strictEqual(shown.json.status, 'draft');
        assert.strictEqual(shown.json.definitions.length, 3);
        assert.strictEqual(shown.json.days.length, 15);
        for (const day of shown.json.days) assertDayLinks(day, bookNames);
      });
      noStore(shown, 'GET /api/plans/covenant admin');

      const userPlan = await request(port, '/api/plans/covenant', auth(userToken));
      note(() => assert.strictEqual(userPlan.status, 404, 'user JWT plan 404'));

      const dayCases = [
        ['1', 200],
        ['15', 200],
        ['0', 404],
        ['16', 404],
        ['abc', 404],
      ];
      for (const [n, expect] of dayCases) {
        const adminDay = await request(port, '/api/plans/covenant/days/' + n, auth(adminToken));
        note(() => assert.strictEqual(adminDay.status, expect, 'admin day ' + n));
        noStore(adminDay, 'admin day ' + n);
        const publicDay = await request(port, '/api/plans/covenant/days/' + n);
        note(() => assert.strictEqual(publicDay.status, 404, 'public day ' + n));
        if (expect === 200) {
          note(() => {
            assert.strictEqual(adminDay.json.plan.id, 'covenant');
            assert.strictEqual(adminDay.json.plan.status, 'draft');
            assert.strictEqual(adminDay.json.day.day, Number(n));
            assertDayLinks(adminDay.json.day, bookNames);
          });
        }
      }

      const badIds = ['../x', '%2e%2e', 'Covenant', 'a'.repeat(41)];
      for (const id of badIds) {
        const bad = await request(port, '/api/plans/' + id, auth(adminToken));
        note(() => assert.strictEqual(bad.status, 404, 'bad id ' + id));
      }

      const missing = await request(port, '/api/xyz');
      note(() => assert.strictEqual(missing.status, 404, 'GET /api/xyz still 404'));

      function writeFixture(id, status) {
        const plan = {
          id,
          title: 'Fixture ' + id,
          subtitle: 'Fixture subtitle',
          status,
          duration_days: 1,
          theme: 'fixture',
          definitions: [],
          days: [{
            day: 1,
            reference: 'John 1:1',
            focus: 'Fixture focus',
            greek_hebrew: ['logos'],
            in_context: 'Fixture support',
          }],
        };
        fs.writeFileSync(path.join(fixtureDir, id + '.json'), JSON.stringify(plan, null, 2) + '\n');
      }
      writeFixture('public-plan', 'published');
      writeFixture('review-plan', 'review');
      process.env.WIC_PLANS_DIR = fixtureDir;

      const publishedList = await request(port, '/api/plans');
      note(() => {
        assert.strictEqual(publishedList.status, 200);
        const ids = publishedList.json.plans.map((plan) => plan.id);
        assert.deepStrictEqual(ids, ['public-plan']);
        assert.strictEqual(publishedList.json.plans[0].status, 'published');
      });
      const published = await request(port, '/api/plans/public-plan');
      note(() => assert.strictEqual(published.status, 200, 'published plan is public'));
      const review = await request(port, '/api/plans/review-plan');
      note(() => assert.strictEqual(review.status, 404, 'review plan is hidden'));
      const adminFixture = await request(port, '/api/plans', auth(adminToken));
      note(() => {
        const ids = adminFixture.json.plans.map((plan) => plan.id).sort();
        assert.deepStrictEqual(ids, ['public-plan', 'review-plan']);
      });

      delete process.env.WIC_PLANS_DIR;
      const back = await request(port, '/api/plans');
      note(() => assert.deepStrictEqual(back.json, { plans: [] }, 'default dir still hides the draft'));

      for (const urlPath of blockedPaths) {
        const blocked = await request(port, urlPath);
        note(() => assert.strictEqual(blocked.status, 404, urlPath));
        note(() => assert.ok(!blocked.raw.includes("God's Binding Word"), urlPath + ' leaked plan text'));
        note(() => assert.ok(!blocked.raw.includes('"duration_days"'), urlPath + ' leaked plan json'));
        noStore(blocked, urlPath);
      }

      const badEscape = await request(port, '/data/plans/%zz');
      note(() => assert.strictEqual(badEscape.status, 404, 'bad percent escape does not throw'));

      const lexicon = await request(port, '/data/study-lexicon.json');
      note(() => assert.strictEqual(lexicon.status, 200, 'study lexicon still served'));
      note(() => assert.ok(lexicon.raw.includes('"greek"'), 'study lexicon body'));

      const page = await request(port, '/plans');
      note(() => assert.strictEqual(page.status, 200, 'GET /plans'));
      note(() => assert.ok(/text\/html/i.test(String(page.headers['content-type'] || '')), 'plans html'));
      note(() => assert.ok(String(page.headers['x-robots-tag'] || '').includes('noindex'), 'plans robots header'));
      note(() => assert.ok(page.raw.includes('<meta name="robots" content="noindex">'), 'plans meta robots'));
      note(() => assert.ok(page.raw.includes('No reading plans are published yet.'), 'plans empty copy in the page'));

      const dayPage = await request(port, '/plans/covenant/day/8');
      note(() => assert.strictEqual(dayPage.status, 200, 'GET /plans/covenant/day/8'));
      note(() => assert.ok(String(dayPage.headers['x-robots-tag'] || '').includes('noindex'), 'day page robots'));
    } finally {
      delete process.env.WIC_PLANS_DIR;
      await new Promise((resolve) => server.close(resolve));
      try { db.close(); } catch (err) {}
      fs.rmSync(fixtureDir, { recursive: true, force: true });
      for (const extra of [dbFile, dbFile + '-wal', dbFile + '-shm']) {
        try { fs.unlinkSync(extra); } catch (err) {}
      }
    }
    finish('plans tests');
  }

  serverMain().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
