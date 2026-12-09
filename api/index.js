'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const cheerio = require('cheerio');
const JSZip = require('jszip');
const { chromium: playwright } = require('playwright-core');
const chromium = require('@sparticuz/chromium');
const prettier = require('prettier');

const MAX_BODY = 4 * 1024 * 1024;
const MAX_TOTAL = 50 * 1024 * 1024;
const MAX_PAGES = 10;
const TIMEOUT = 20000;
const SNAP_DIR = path.join('/tmp', 'lrz-snapshots');
const VERSION = '14.0.0';

// -- BLACKLIST --
// ضيف الروابط اللي عايز تمنعها هنا (من غير https://)
const BLACKLIST = ['localhost', '127.0.0.1']; 

const rate = new Map();
function rateLimit(req, res, max = 20) {
  const ip = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  const now = Date.now();
  const e = rate.get(ip) || { start: now, count: 0 };
  if (now - e.start > 60000) { e.start = now; e.count = 0; }
  e.count++; rate.set(ip, e);
  if (e.count > max) { send(res, 429, { error: 'Rate limit reached. Please wait.' }); return true; }
  return false;
}

function send(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

async function readBody(req) {
  let chunks = [], size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new Error('Body too large');
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

async function getBrowser() {
  return await playwright.launch({
    args: chromium.args,
    executablePath: await chromium.executablePath(),
    headless: chromium.headless,
  });
}

async function renderPage(url) {
  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    await page.goto(url, { waitUntil: 'networkidle', timeout: TIMEOUT });
    await page.evaluate(async () => {
      await new Promise((resolve) => {
        let totalHeight = 0;
        const timer = setInterval(() => {
          window.scrollBy(0, 300);
          totalHeight += 300;
          if (totalHeight >= document.body.scrollHeight) { clearInterval(timer); resolve(); }
        }, 100);
      });
    });
    await page.waitForTimeout(1500);
    return { text: await page.content(), url: page.url() };
  } finally {
    await browser.close();
  }
}

async function buildSnapshot(raw) {
  const start = new URL(raw);
  const queue = [start.href], seen = new Set(), pages = [], files = new Map(), errors = [];
  let total = 0;

  while (queue.length && pages.length < MAX_PAGES) {
    const pUrl = queue.shift();
    if (seen.has(pUrl)) continue;
    seen.add(pUrl);
    try {
      const r = await renderPage(pUrl);
      pages.push({ url: r.url, html: r.text });
      total += Buffer.byteLength(r.text);
    } catch (e) { errors.push({ url: pUrl, error: e.message }); }
  }

  const pageMap = new Map();
  pages.forEach((p, i) => {
    const fileName = i === 0 ? 'index.html' : `page-${i}.html`;
    pageMap.set(p.url, fileName);
    files.set(fileName, Buffer.from(p.html));
  });

  return { pages, files, errors, totalBytes: total };
}

async function saveSnapshot(snap) {
  await fs.mkdir(SNAP_DIR, { recursive: true });
  const id = crypto.randomBytes(16).toString('hex');
  const dir = path.join(SNAP_DIR, id);
  await fs.mkdir(dir, { recursive: true });
  for (const [name, buf] of snap.files) {
    await fs.writeFile(path.join(dir, name), buf);
  }
  await fs.writeFile(path.join(dir, 'meta.json'), JSON.stringify({ pages: snap.pages.length, errors: snap.errors }));
  return id;
}

async function loadSnapshot(id) {
  const dir = path.join(SNAP_DIR, id);
  try {
    const files = new Map();
    const items = await fs.readdir(dir);
    for (const item of items) {
      if (item !== 'meta.json') files.set(item, await fs.readFile(path.join(dir, item)));
    }
    return { files };
  } catch { return null; }
}

module.exports = async function handler(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return send(res, 200, { ok: true, version: VERSION });
    }

    if (req.method === 'POST' && url.pathname === '/api/scan') {
      if (rateLimit(req, res)) return;
      const body = await readBody(req);
      const target = new URL(body.url.includes('://') ? body.url : 'https://' + body.url);
      
      if (BLACKLIST.includes(target.hostname.toLowerCase())) {
        return send(res, 403, { error: 'BLACKLISTED TARGET' });
      }

      const snap = await buildSnapshot(target.href);
      const snapshotId = await saveSnapshot(snap);
      return send(res, 200, { ok: true, snapshotId, pages: snap.pages.length, bytes: snap.totalBytes, errors: snap.errors });
    }

    if (req.method === 'POST' && url.pathname === '/api/export') {
      const body = await readBody(req);
      const snap = await loadSnapshot(body.snapshotId);
      if (!snap) return send(res, 404, { error: 'Snapshot expired' });

      const zip = new JSZip();
      for (const [name, data] of snap.files) zip.file(name, data);
      
      const buffer = await zip.generateAsync({ type: 'nodebuffer' });
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="site.zip"' });
      return res.end(buffer);
    }

    if (req.method === 'POST' && url.pathname === '/api/analyze') {
      const body = await readBody(req);
      let code = body.source;
      
      try { code = code.replace(/\\u([\da-f]{4})/gi, (_,h) => String.fromCharCode(parseInt(h, 16))); } catch {}
      try { code = code.replace(/\\x([\da-f]{2})/gi, (_,h) => String.fromCharCode(parseInt(h, 16))); } catch {}
      
      let formatted = code;
      try {
        formatted = await prettier.format(code, { parser: 'babel' });
      } catch {}

      return send(res, 200, { formatted, decoded: code });
    }

    return send(res, 404, { error: 'Not found' });
  } catch (e) {
    return send(res, 500, { error: e.message });
  }
};
