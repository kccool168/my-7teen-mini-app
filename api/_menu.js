// Shared helpers for the live "Out of Stock" list. The list of sold-out
// drink ids lives in Redis (key menu:soldout, a JSON array) so the owner can
// change it from Telegram (/soldout, /restock) without a code deploy.
// Until the owner has changed it for the first time, the defaults below apply.
export const SOLDOUT_KEY = 'menu:soldout';
export const DEFAULT_SOLDOUT = ['coconut-cafe', 'coconut-cafe-cream'];

export function slugify(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

export async function getSoldOut(client) {
  const raw = await client.get(SOLDOUT_KEY);
  if (raw == null) return DEFAULT_SOLDOUT.slice();
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.map(String) : DEFAULT_SOLDOUT.slice();
  } catch (e) {
    return DEFAULT_SOLDOUT.slice();
  }
}

export async function setSoldOut(client, ids) {
  await client.set(SOLDOUT_KEY, JSON.stringify(Array.from(new Set(ids.map(String)))));
}

// Reads the drink ids/names from the live Mini App page so the bot never
// needs its own copy of the menu.
export async function loadMenuItems() {
  const res = await fetch('https://my-7teen-mini-app.vercel.app/');
  const html = await res.text();
  const re = /\{\s*id:'([^']+)',\s*name:'([^']+)'/g;
  const items = [];
  let m;
  while ((m = re.exec(html)) !== null) items.push({ id: m[1], name: m[2] });
  return items;
}

// Exact id/name match wins; otherwise any drink whose id contains the text.
export function resolveMenuItem(menu, query) {
  const q = slugify(query);
  if (!q) return [];
  const exact = menu.filter(function (it) { return it.id === q || slugify(it.name) === q; });
  if (exact.length) return exact;
  return menu.filter(function (it) { return it.id.indexOf(q) !== -1; });
}
