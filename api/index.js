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
const TIMEOUT = 30000;
const SNAP_DIR = path.join('/tmp', 'lrz-snapshots');
const VERSION = '15.0.0';
const BLACKLIST = ['localhost', '127.0.0.1'];

// -- Rate Limit --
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

// -- Browser launch --
async function getBrowser() {
  return await playwright.launch({
    args: chromium.args,
    executablePath: await chromium.executablePath(),
    headless: true, // ✅ التعديل هنا
  });
}

// -- Capture page + assets --
async function renderAndCapture(url) {
  const browser = await getBrowser();
  const page = await browser.newPage();
  const assets = new Map();

  // نعترض كل الطلبات ونحفظ الملفات (CSS, JS, Images, Fonts)
  await page.route('**/*', async (route) => {
    const req = route.request();
    const type = req.resourceType();
    const reqUrl = req.url();

    if (['stylesheet', 'script', 'image', 'font'].includes(type) && !reqUrl.startsWith('data:')) {
      try {
        const response = await route.fetch();
        if (response.ok()) {
          const buffer = await response.body();
          assets.set(reqUrl, { buffer, type: response.headers()['content-type'] || '' });
        }
      } catch (e) {}
    }
    await route.continue();
  });

  try {
    await page.goto(url, { waitUntil: 'networkidle', timeout: TIMEOUT });

    // Scroll عشان تحميل الصور اللي بتظهر متأخر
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

    await page.waitForTimeout(2000);
    const html = await page.content();
    return { html, pageUrl: page.url(), assets };
  } finally {
    await browser.close();
  }
}

// -- Fix links inside HTML so it works offline --
function processFiles(html, pageUrl, assets) {
  const $ = cheerio.load(html);
  const files = new Map();
  const urlToPath = new Map();

  for (const [assetUrl, data] of assets) {
    try {
      const u = new URL(assetUrl);
      let ext = path.extname(u.pathname).split('?')[0];
      if (!ext) ext = data.type.includes('css') ? '.css' : data.type.includes('javascript') ? '.js' : '.bin';

      const filename = (u.pathname.split('/').pop() || 'file').split('?')[0] || `file${ext}`;
      const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_') || `file${ext}`;
      const filePath = `assets/${safeName}`;

      let finalPath = filePath;
      let counter = 1;
      while (files.has(finalPath)) {
        finalPath = `assets/${path.parse(safeName).name}_${counter}${ext}`;
        counter++;
      }
      files.set(finalPath, data.buffer);
      urlToPath.set(assetUrl, finalPath);
    } catch {}
  }

  $('script[src], link[href], img[src], source[src], video[src], audio[src]').each((_, el) => {
    const attr = $(el).attr('src') ? 'src' : 'href';
    const orig = $(el).attr(attr);
    if (!orig) return;
    try {
      const absUrl = new URL(orig, pageUrl).href;
      if (urlToPath.has(absUrl)) $(el).attr(attr, urlToPath.get(absUrl));
    } catch {}
  });

  files.set('index.html', Buffer.from($.html()));
  return files;
}

async function saveSnapshot(files) {
  await fs.mkdir(SNAP_DIR, { recursive: true });
  const id = crypto.randomBytes(16).toString('hex');
  const dir = path.join(SNAP_DIR, id);
  await fs.mkdir(dir, { recursive: true });
  for (const [name, buf] of files) {
    const full = path.join(dir, name);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, buf);
  }
  return id;
}

async function loadSnapshot(id) {
  const dir = path.join(SNAP_DIR, id);
  try {
    const files = new Map();
    async function walk(base, relPath) {
      const items = await fs.readdir(base, { withFileTypes: true });
      for (const item of items) {
        const full = path.join(base, item.name);
        const relName = relPath ? relPath + '/' + item.name : item.name;
        if (item.isDirectory()) await walk(full, relName);
        else files.set(relName, await fs.readFile(full));
      }
    }
    await walk(dir, '');
    return files;
  } catch { return null; }
}

module.exports = async function handler(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (req.method === 'POST' && url.pathname === '/api/scan') {
      if (rateLimit(req, res)) return;
      const body = await readBody(req);
      const target = new URL(body.url.includes('://') ? body.url : 'https://' + body.url);

      if (BLACKLIST.includes(target.hostname.toLowerCase())) return send(res, 403, { error: 'BLACKLISTED TARGET' });

      const captured = await renderAndCapture(target.href);
      const files = processFiles(captured.html, captured.pageUrl, captured.assets);
      const snapshotId = await saveSnapshot(files);

      let bytes = 0;
      for (const buf of files.values()) bytes += buf.length;

      return send(res, 200, { ok: true, snapshotId, pages: 1, bytes, assets: files.size });
    }

    if (req.method === 'POST' && url.pathname === '/api/export') {
      const body = await readBody(req);
      const files = await loadSnapshot(body.snapshotId);
      if (!files) return send(res, 404, { error: 'Snapshot expired' });

      const zip = new JSZip();
      for (const [name, data] of files) zip.file(name, data);

      const buffer = await zip.generateAsync({ type: 'nodebuffer' });
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="lrz_site.zip"' });
      return res.end(buffer);
    }

    if (req.method === 'POST' && url.pathname === '/api/analyze') {
      const body = await readBody(req);
      let code = body.source;
      try { code = code.replace(/\\u([\da-f]{4})/gi, (_,h) => String.fromCharCode(parseInt(h, 16))); } catch {}
      try { code = code.replace(/\\x([\da-f]{2})/gi, (_,h) => String.fromCharCode(parseInt(h, 16))); } catch {}
      let formatted = code;
      try { formatted = await prettier.format(code, { parser: 'babel' }); } catch {}
      return send(res, 200, { formatted, decoded: code });
    }

    return send(res, 404, { error: 'Not found' });
  } catch (e) {
    console.error(e);
    return send(res, 500, { error: e.message });
  }
};
