// Vercel serverless function: GET /api/menu-status
//
// Returns the ids of drinks currently marked Out of Stock so the Mini App can
// grey them out. The owner changes the list with /soldout and /restock in
// the bot (see api/telegram-webhook.js). Public and read-only.
import getClient from './_redis.js';
import { getSoldOut } from './_menu.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }
  res.setHeader('Cache-Control', 'no-store');
  try {
    const client = await getClient();
    const soldOut = await getSoldOut(client);
    return res.status(200).json({ ok: true, soldOut });
  } catch (err) {
    console.error('menu-status failed', err);
    return res.status(500).json({ ok: false, error: 'Internal error' });
  }
}
