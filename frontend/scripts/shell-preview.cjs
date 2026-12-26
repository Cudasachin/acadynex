/**
 * shell-preview.js — render the authed dashboard shell locally with mocked API,
 * screenshot it, and dump layout facts (sidebar item count, stray overlays).
 *
 *   npm run build && node scripts/shell-preview.js
 *
 * Needs a static server on :4173 (`npx vite preview --port 4173`).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { chromium } = require('C:/Users/HP/Desktop/edusuite/load/meet-ladder/node_modules/playwright');

const BASE = process.env.PREVIEW_URL || 'http://localhost:4173';

const ADMIN = {
  id: 1, name: 'Super Administrator', email: 'admin@acadynex.com', role: 'admin',
  tenant_id: 1, is_active: true, permissions: null,
};
const USERS = Array.from({ length: 8 }, (_, i) => ({
  id: i + 1, name: ['Aarav Sharma', 'Ananya Deshmukh', 'Arjun Nair', 'Diya Patel', 'Kavya Iyer', 'Riya Singh', 'Rohan Verma', 'Sara Khan'][i],
  email: `student${i + 1}@acadynex.com`, role: 'student', phone: '9876543210',
  batch_count: 1, attendance_percent: 0, outstanding: 24000,
}));

const FIXTURES = [
  [/\/api\/auth\/me/, () => ({ user: ADMIN })],
  [/\/api\/auth\/sessions/, () => []],
  [/\/api\/i18n\/locales/, () => ({ locales: [{ code: 'en', name: 'English' }, { code: 'es', name: 'Español' }] })],
  [/\/api\/i18n\/en/, () => ({ strings: { nav: { users: 'Users' }, common: { language: 'Language' } } })],
  [/\/api\/admin\/users\/\d+\/peek/, () => ({ user: USERS[3], batches: [], assessments: [], activity: [] })],
  [/\/api\/admin\/users/, () => ({ users: USERS, pagination: { page: 1, limit: 25, total: 8 } })],
  [/\/api\/branches/, () => ({ branches: [{ id: 1, name: 'Consolidated' }] })],
  [/\/api\//, () => ({})],
];

(async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE:', m.text().slice(0, 200)); });
  page.on('pageerror', (e) => console.log('PAGEERROR:', String(e).slice(0, 300)));

  await page.route('**/api/**', async (route) => {
    const url = route.request().url();
    const hit = FIXTURES.find(([re]) => re.test(url));
    const body = hit ? hit[1]() : {};
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.route('**/socket.io/**', (route) => route.abort());

  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
  await page.evaluate((admin) => {
    localStorage.setItem('token', 'preview-token');
    localStorage.setItem('auth-storage', JSON.stringify({ state: { user: admin, token: 'preview-token', isAuthenticated: true }, version: 0 }));
  }, ADMIN);

  await page.goto(`${BASE}${process.env.PREVIEW_PATH || '/dashboard/users?role=student&page=1'}`, { waitUntil: 'networkidle' }).catch(() => {});
  await page.waitForTimeout(1500);

  const facts = await page.evaluate(() => {
    const navLinks = [...document.querySelectorAll('aside a, nav a')].map((a) => a.textContent.trim()).filter(Boolean);
    const groups = [...document.querySelectorAll('nav > div > div:first-child')].map((d) => d.textContent.trim());
    const scroller = document.querySelector('aside .overflow-y-auto, aside [class*="overflow-y-auto"]');
    const band = [...document.querySelectorAll('body *')].filter((el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return r.height > 20 && r.height < 60 && r.width > 900 && r.top > 300 && r.top < 500
        && cs.position === 'fixed' || (r.width > 900 && r.height < 60 && r.top > 300 && r.top < 500 && cs.backgroundColor !== 'rgba(0, 0, 0, 0)');
    }).slice(0, 4).map((el) => `${el.tagName}.${String(el.className).slice(0, 70)} top=${Math.round(el.getBoundingClientRect().top)}`);
    return {
      navCount: navLinks.length,
      navLinks: navLinks.slice(0, 30),
      groups,
      scrollH: scroller ? `${scroller.scrollHeight}/${scroller.clientHeight}` : 'none',
      suspicious: band,
    };
  });
  console.log(JSON.stringify(facts, null, 1));

  // open the peek drawer on Diya Patel
  page.on('request', (r) => { if (r.url().includes('/peek')) console.log('PEEK-REQ', r.url().slice(-40)); });
  const row = page.locator('tbody tr').nth(3);
  if (await row.count()) { await row.click(); }
  await page.waitForTimeout(1200);
  const dlg = await page.locator('[role=dialog]').count();
  console.log('dialogs open:', dlg);
  const probe = await page.evaluate(() => {
    const pts = [[700, 60], [700, 410], [1300, 120], [1400, 700]];
    return pts.map(([x, y]) => {
      const el = document.elementFromPoint(x, y);
      if (!el) return [x, y, 'none'];
      const cs = getComputedStyle(el);
      return [x, y, el.tagName + '.' + String(el.className).slice(0, 60), 'z=' + cs.zIndex, 'bg=' + cs.backgroundColor];
    });
  });
  console.log('PROBE', JSON.stringify(probe, null, 1));
  await page.screenshot({ path: 'shell-drawer.png' });
  await page.screenshot({ path: 'shell-desktop.png' });
  await page.evaluate(() => {
    const scroller = document.querySelector('aside [class*="overflow-y-auto"]');
    if (scroller) scroller.scrollTop = 9999;
  });
  await page.waitForTimeout(400);
  await page.screenshot({ path: 'shell-desktop-scrolled.png' });
  await browser.close();
  console.log('shots: shell-desktop.png, shell-desktop-scrolled.png');
})().catch((e) => { console.error('preview failed:', e.message); process.exit(2); });

// ── pass 2: open the peek drawer and probe the "band" ───────────────────────
(async () => {
  if (process.env.PASS !== '2') return;
})().catch(() => {});
