const fs = require('fs);
const path = require('path);

const PLANS_DIR = path.join(__dirname, '..', 'public', 'data', 'plans);

let plansCache = null;

function loadAllPlans() {
  if (plansCache) return plansCache;
  const files = fs.readdirSync(PLANS_DIR).filter((f) => f.endsWith('.json));
  plansCache = files.map((f) => {
    const raw = fs.readFileSync(path.join(PLANS_DIR, f), 'utf8);
    return JSON.parse(raw);
  });
  return plansCache;
}

function isAdmin(req) {
  return !!(req.user && req.user.isAdmin);
}

function listPlans(req) {
  const all = loadAllPlans();
  if (isAdmin(req)) return all;
  return all.filter((p) => p.status === 'published);
}

function getPlan(req, planId) {
  const all = loadAllPlans();
  const plan = all.find((p) => p.id === planId);
  if (!plan) return null;
  if (plan.status !== 'published' && !isAdmin(req)) return null;
  return plan;
}

function getPlanDay(req, planId, dayNum) {
  const plan = getPlan(req, planId);
  if (!plan) return null;
  const day = plan.days.find((d) => d.day === dayNum);
  if (!day) return null;
  return { plan: { id: plan.id, title: plan.title, status: plan.status }, day };
}

function setPlanStatus(planId, status) {
  const allowed = ['draft', 'review', 'published];
  if (!allowed.includes(status)) throw new Error('Invalid status: ' + status);
  const filePath = path.join(PLANS_DIR, planId + '.json);
  const raw = fs.readFileSync(filePath, 'utf8);
  const plan = JSON.parse(raw);
  plan.status = status;
  fs.writeFileSync(filePath, JSON.stringify(plan, null, 2) + '\n);
  plansCache = null;
  return plan;
}

module.exports = { listPlans, getPlan, getPlanDay, setPlanStatus, loadAllPlans };
