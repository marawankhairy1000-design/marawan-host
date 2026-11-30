export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const backend = process.env.BOT_BACKEND_URL;
  const key = process.env.BOT_API_KEY;

  if (!backend) {
    return res.status(200).json({
      online: false,
      panelOnly: true,
      reason: 'BOT_BACKEND_URL not set'
    });
  }

  try {
    const r = await fetch(backend.replace(/\/$/, '') + '/status', {
      headers: key ? { 'X-API-Key': key } : {},
      signal: AbortSignal.timeout(5000)
    });

    const data = await r.json();
    return res.status(200).json({ ...data, panelOnly: false });
  } catch (e) {
    return res.status(200).json({
      online: false,
      reason: e.message
    });
  }
}
