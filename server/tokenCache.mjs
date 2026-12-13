// Share metadata between search results and mint lookups. A search miss can
// postpone a retry, but only a returned mint can refresh its USD quote.
const QUOTE_TTL = 60000;
const UNLISTED_TTL = 600000;

export function createTokenCache(lookup, now = Date.now) {
  const entries = new Map();

  function store(mint, info, checkedAt, quotedAt) {
    if (entries.get(mint)?.checkedAt > checkedAt) return;
    entries.delete(mint);
    entries.set(mint, { info, checkedAt, quotedAt });
    if (entries.size > 20000) entries.delete(entries.keys().next().value);
  }

  function remember(info, at = now()) {
    store(info.mint, info, at, at);
  }

  async function tokenInfo(mints, visitor = true) {
    const start = now();
    const want = [...new Set(mints)].filter(m => {
      const c = entries.get(m);
      return !c || start - c.checkedAt >= (c.info ? QUOTE_TTL : UNLISTED_TTL);
    });
    for (let i = 0; i < want.length; i += 100) {
      const part = want.slice(i, i + 100), at = now();
      try {
        const found = new Map((await lookup(part, visitor)).map(t => [t.mint, t]));
        for (const mint of part) {
          if (found.has(mint)) remember(found.get(mint), at);
          else store(mint, entries.get(mint)?.info || null, at, null);
        }
      } catch (e) {
        if (e.visitor) throw e; // Return a 503 when the visitor budget is spent.
      }
    }
    const end = now();
    return Object.fromEntries(mints.map(m => {
      const c = entries.get(m);
      if (!c?.info) return [m, null];
      const fresh = c.quotedAt !== null && end >= c.quotedAt && end - c.quotedAt < QUOTE_TTL;
      return [m, fresh ? c.info : { ...c.info, usd:null }];
    }));
  }

  return { remember, tokenInfo };
}
