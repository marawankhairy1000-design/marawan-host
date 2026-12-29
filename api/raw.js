import { list } from '@vercel/blob';

export default async function handler(req, res) {
  const id = String(req.query.id || req.query.file || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!id) {
    return res.status(400).send('-- Invalid ID');
  }

  try {
    const { blobs } = await list({ prefix: id, limit: 1 });
    if (!blobs.length) {
      return res.status(404).send('-- Script not found');
    }

    const blob = blobs[0];
    const blobUrl = blob.url;

    // لو الملف أكبر من 4MB نعمل Redirect مباشر على Blob (نص عادي برضه)
    if (blob.size > 4 * 1024 * 1024) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return res.redirect(302, blobUrl);
    }

    // للملفات العادية: نجيب النص ونرجعه text/plain عشان المتصفح يعرض السورس و HttpGet يستقبله 200 مباشرة
    const response = await fetch(blobUrl);
    const text = await response.text();

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return res.status(200).send(text);
  } catch (err) {
    return res.status(500).send('-- Server error: ' + err.message);
  }
}
