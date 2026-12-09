'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const cheerio = require('cheerio');
const JSZip = require('jszip');
const chromium = require('@sparticuz/chromium');
const puppeteer = require('puppeteer-core');
const prettier = require('prettier');

const MAX_BODY = 4 * 1024 * 1024;
const TIMEOUT = 8000; // 8 ثواني عشان نلحق وقت Vercel
const SNAP_DIR = path.join('/tmp', 'lrz-snapshots');
const VERSION = '16.0.0';
const BLACKLIST = ['localhost', '127.0.0.1'];

const rate = new Map();
function rateLimit(req, res, max = 20) {
  const ip = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  const now = Date.now();
  const e = rate.get(ip) || { start: now, count: 0 };
  if (now - e.start > 60000) { e.start = now; e.count = 0; }
  e.count++; rate.set(ip, e);
  if (e.count > max) { send(res, 429, { error: 'Rate limit reached.' }); return true; }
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

async function renderAndCapture(url) {
  const browser = await puppeteer.launch({
    args: [...chromium.args, '--hide-scrollbars', '--disable-web-security'],
    defaultViewport: chromium.defaultViewport,
    executablePath: await chromium.executablePath(),
    headless: chromium.headless,
  });

  const page = await browser.newPage();
  const assets = new Map();

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: TIMEOUT });
    await new Promise(r => setTimeout(r, 2000)); // نستنى الـ JS يشتغل

    const html = await page.content();
    const pageUrl = page.url();

    const $ = cheerio.load(html);
    const assetUrls = new Set();
    
    $('script[src], link[href], img[src], source[src]').each((_, el) => {
      const attr = $(el).attr('src') ? 'src' : 'href';
      const orig = $(el).attr(attr);
      if (!orig || orig.startsWith('data:')) return;
      try {
        const abs = new URL(orig, pageUrl).href;
        if (abs.startsWith('http')) assetUrls.add(abs);
      } catch {}
    });

    for (const assetUrl of assetUrls) {
      try {
        // بنستخدم المتصفح نفسه عشان يجيب الملفات عشان نتخطى الحماية
        const res = await page.evaluate(async (u) => {
          try {
            const r = await fetch(u);
            if (!r.ok) return null;
            const buf = await r.arrayBuffer();
            return Array.from(new Uint8Array(buf));
          } catch { return null; }
        }, assetUrl);
        
        if (res) {
          const buffer = Buffer.from(res);
          assets.set(assetUrl, { buffer });
        }
      } catch {}
    }

    return { html, pageUrl, assets };
  } finally {
    await browser.close();
  }
}

function processFiles(html, pageUrl, assets) {
  const $ = cheerio.load(html);
  const files = new Map();
  const urlToPath = new Map();

  for (const [assetUrl, data] of assets) {
    try {
      const u = new URL(assetUrl);
      let ext = path.extname(u.pathname).split('?')[0];
      if (!ext) ext = '.bin';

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
