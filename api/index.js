'use strict';

const { put } = require('@vercel/blob');

const MAX_BODY = 4 * 1024 * 1024; // 4MB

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
  return Buffer.concat(chunks);
}

async function parseMultipart(req) {
  const buffer = await readBody(req);
  const contentType = req.headers['content-type'] || '';

  const boundaryMatch = contentType.match(/boundary=(.+)$/);
  if (!boundaryMatch) throw new Error('No boundary found');
  const boundary = '--' + boundaryMatch[1];

  const parts = [];
  const boundaryBuffer = Buffer.from(boundary);
  let start = buffer.indexOf(boundaryBuffer) + boundaryBuffer.length;

  while (start < buffer.length) {
    const next = buffer.indexOf(boundaryBuffer, start);
    if (next === -1) break;

    const part = buffer.slice(start, next);
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd !== -1) {
      const headers = part.slice(0, headerEnd).toString();
      const body = part.slice(headerEnd + 4, part.length - 2);

      const nameMatch = headers.match(/name="([^"]+)"/);
      const filenameMatch = headers.match(/filename="([^"]+)"/);
      const typeMatch = headers.match(/Content-Type:\s*([^\r\n]+)/i);

      if (nameMatch) {
        parts.push({
          name: nameMatch[1],
          filename: filenameMatch ? filenameMatch[1] : null,
          type: typeMatch ? typeMatch[1].trim() : 'application/octet-stream',
          data: body,
        });
      }
    }
    start = next + boundaryBuffer.length;
  }

  return parts;
}

module.exports = async function handler(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);

  try {
    if (req.method === 'POST' && url.pathname === '/api/upload') {
      const parts = await parseMultipart(req);
      const filePart = parts.find(p => p.name === 'file' && p.filename);

      if (!filePart) {
        return send(res, 400, { error: 'No file provided' });
      }

      if (filePart.data.length > MAX_BODY) {
        return send(res, 413, { error: 'File too large (max 4MB)' });
      }

      // المفتاح: access يجب أن يكون 'public' ليتوافق مع متجر Public
      const blob = await put(filePart.filename, filePart.data, {
        access: 'public',
        addRandomSuffix: true,
        contentType: filePart.type,
      });

      return send(res, 200, { url: blob.url, name: blob.pathname, size: filePart.data.length });
    }

    return send(res, 404, { error: 'Not found' });
  } catch (e) {
    console.error('UPLOAD ERROR:', e);
    return send(res, 500, { error: e.message });
  }
};
