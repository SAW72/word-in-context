'use strict';

const fs = require('fs');
const path = require('path');
const { parseReference } = require('./scripture-refs');

const PLAN_ID_RE = /^[a-z0-9-]{1,40}$/;
const CHAPTER_ONLY_RE = /^(\d{1,3})(?::(\d{1,3})(?:-(\d{1,3}))?)?$/;

// bible-core findBook() names Psalms. scripture-refs displays that book as Psalm.
const READER_BOOK_NAME = {
  PSA: 'Psalms',
};

let plansCache = null;
let plansCacheDir = null;

function plansDir() {
  const override = process.env.WIC_PLANS_DIR;
  if (override && String(override).trim()) return path.resolve(String(override).trim());
  return path.join(__dirname, '..', 'public', 'data', 'plans');
}

function validPlanId(planId) {
  return typeof planId === 'string' && PLAN_ID_RE.test(planId);
}

function readerBookName(parsed) {
  if (!parsed) return '';
  if (READER_BOOK_NAME[parsed.bookCode]) return READER_BOOK_NAME[parsed.bookCode];
  return parsed.bookDisplay || parsed.bookRaw || '';
}

function linksForReference(reference) {
  const parts = String(reference || '').split(';').map((part) => part.trim()).filter(Boolean);
  const links = [];
  let bookName = '';
  for (const part of parts) {
    const inherited = CHAPTER_ONLY_RE.test(part) && bookName;
    const refText = inherited ? (bookName + ' ' + part) : part;
    const parsed = parseReference(refText);
    if (!parsed) continue;
    bookName = readerBookName(parsed);
    const segment = bookName.replace(/\s+/g, '-');
    const href = parsed.wholeChapter
      ? '/read/' + segment + '/' + parsed.chapter
      : '/read/' + segment + '/' + parsed.chapter + '/' + parsed.verseStart;
    let label = bookName + ' ' + parsed.chapter;
    if (!parsed.wholeChapter) {
      label += ':' + parsed.verseStart;
      if (Number.isFinite(parsed.verseEnd) && parsed.verseEnd !== parsed.verseStart) {
        label += '-' + parsed.verseEnd;
      }
    }
    links.push({ label, href });
  }
  return links;
}

function presentPlan(plan) {
  const days = Array.isArray(plan.days) ? plan.days : [];
  return {
    ...plan,
    days: days.map((day) => ({
      ...day,
      links: linksForReference(day && day.reference),
    })),
  };
}

function loadAllPlans() {
  const dir = plansDir();
  if (plansCache && plansCacheDir === dir) return plansCache;
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      plansCache = [];
      plansCacheDir = dir;
      return plansCache;
    }
    throw err;
  }
  const loaded = names.map((name) => {
    const raw = fs.readFileSync(path.join(dir, name), 'utf8');
    return JSON.parse(raw);
  });
  plansCache = loaded;
  plansCacheDir = dir;
  return plansCache;
}

function isAdmin(req) {
  return !!(req && req.isAdmin === true);
}

function listPlans(req) {
  const all = loadAllPlans();
  if (isAdmin(req)) return all;
  return all.filter((plan) => plan.status === 'published');
}

function getPlan(req, planId) {
  if (!validPlanId(planId)) return null;
  const plan = loadAllPlans().find((item) => item && item.id === planId);
  if (!plan) return null;
  if (plan.status !== 'published' && !isAdmin(req)) return null;
  return presentPlan(plan);
}

function getPlanDay(req, planId, dayNum) {
  if (!validPlanId(planId)) return null;
  let n = null;
  if (typeof dayNum === 'number') {
    if (Number.isInteger(dayNum) && dayNum >= 1) n = dayNum;
  } else {
    const text = String(dayNum == null ? '' : dayNum);
    if (/^[1-9]\d*$/.test(text)) n = Number(text);
  }
  if (n == null) return null;
  const plan = getPlan(req, planId);
  if (!plan) return null;
  const duration = Number(plan.duration_days);
  if (!Number.isInteger(duration) || n > duration) return null;
  const day = (plan.days || []).find((item) => item && item.day === n);
  if (!day) return null;
  return {
    plan: { id: plan.id, title: plan.title, status: plan.status },
    day,
  };
}

// Writes into the repo tree, which is not Render's persistent /data volume,
// so a live write would not survive a deploy. Status changes go through git.
function setPlanStatus(planId, status) {
  const allowed = ['draft', 'review', 'published'];
  if (!allowed.includes(status)) throw new Error('Invalid status: ' + status);
  if (!validPlanId(planId)) throw new Error('Invalid plan id');
  const filePath = path.join(plansDir(), planId + '.json');
  const plan = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  plan.status = status;
  fs.writeFileSync(filePath, JSON.stringify(plan, null, 2) + '\n');
  plansCache = null;
  plansCacheDir = null;
  return plan;
}

module.exports = {
  listPlans,
  getPlan,
  getPlanDay,
  setPlanStatus,
  loadAllPlans,
};
