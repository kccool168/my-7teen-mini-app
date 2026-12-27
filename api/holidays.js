// Vercel serverless function: GET /api/holidays
//
// Returns the Cambodian public holidays that do not count toward a
// subscription, as { 'YYYY-MM-DD': 'Name' }. The Mini App reads this so the
// date picker greys those days out. Edit the list in api/_holidays.js.
import { HOLIDAYS } from './_holidays.js';

export default function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }
  res.setHeader('Cache-Control', 'public, max-age=300');
  return res.status(200).json({ ok: true, holidays: HOLIDAYS });
}
