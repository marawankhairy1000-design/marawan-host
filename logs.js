export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const backend = process.env.BOT_BACKEND_URL;
  const key = process.env.BOT_API_KEY;

  if (!backend) {
    return res.status(200).json({
      logs: [],
      total: 0,
      reason: 'BOT_BACKEND_URL not set'
    });
  }

  try {
    const r = await fetch(
      backend.replace(/\/$/, '') + '/logs?since=' + (req.query.since || 0),
      {
        headers: key ? { 'X-API-Key': key } : {},
        signal: AbortSignal.timeout(5000)
      }
    );

    return res.status(200).json(await r.json());
  } catch (e) {
    return res.status(200).json({
      logs: [],
      total: 0,
      reason: e.message
    });
  }
}
