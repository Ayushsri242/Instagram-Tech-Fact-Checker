// Dec 5 (catch question): the catch is usually already in a page the app read (15 of 16 missed
// catches were fetched, ~12 reached a model prompt), but no step asked "does this narrow what the
// post promised?". One question over the read pages, quotes checked by code, then confirmed once.
const CATCH = /\b(?:only|requires?|required|must|limit(?:s|ed)?|quota|caps?|credits?|paid|premium|subscription|upgrade|preview|beta|waitlist|invite|not (?:available|supported|included)|unavailable|exclud\w*|except|retired|deprecated|discontinued|decommissioned|replaced|no longer|sunset|fees?|exam|costs?|GB|VRAM|GPU|regions?|countr(?:y|ies)|age|cloud|self-hosted)\b|\$\d/i;
// The quote must say the promise is blocked or narrowed, not only that a paid option exists (targeted
// replay: "Free tier plus a paid hosted plan", "Fleetbase Cloud costs $29 per month" turned 6 of 15
// honest TRUE reels PARTIALLY_TRUE; with this rule 0, catch-missed reels fixed 15 -> 24 of 37 exact).
const STRONG = /\b(?:only|requires?|required|needs?|must|limit(?:ed|s)?|quota|not (?:available|supported|included)|unavailable|exclud\w*|retired|deprecated|discontinued|decommissioned|replaced|no longer|sunset|waitlist|invite|preview|beta|age|over)\b|\d+\+/i;
const RATE_ONLY = /per (?:minute|second|hour)|\/\s?(?:min|sec)\b|concurrent|rate[- ]limit/i;
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9$]+/g, ' ').trim();
const key = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const host = (u) => (String(u || '').match(/^https?:\/\/([^/]+)/i) || [])[1] || '';
const words = (s) => norm(s).split(' ').filter((w) => w.length >= 4);

// The post's promises: card slots first, then the main claims the judge called supported.
export const catchPromises = (card, checks) => {
  const out = [];
  for (const it of (card && card.items) || []) {
    for (const [slot, v] of Object.entries(it.promises || {})) {
      if (v && typeof v !== 'object') out.push({ item: it.name, text: `${it.name} - ${slot}: ${String(v).slice(0, 120)}` });
    }
  }
  for (const c of checks || []) if (c.main && c.status === 'supported') out.push({ item: '', text: String(c.claim).slice(0, 140) });
  const seen = new Set();
  return out.filter((p) => (seen.has(norm(p.text)) ? false : seen.add(norm(p.text)))).slice(0, 10);
};

// Sentences with a catch word, about a named item, that share words with a promise.
export const catchPassages = (rows, names, promises, max = 14) => {
  const nameKeys = names.map(key).filter((k) => k.length >= 3);
  const pw = new Set(promises.flatMap((p) => words(p.text)));
  const out = [];
  for (const r of rows || []) {
    const text = String(r.pagePreview || r.text || r.snippet || '').replace(/\s+/g, ' ');
    if (!text) continue;
    const ownRow = nameKeys.some((k) => key(host(r.url)).includes(k) || /github\.com|huggingface\.co/.test(r.url));
    for (const m of text.matchAll(/[^.!?]{20,300}[.!?]?/g)) {
      const s = m[0].trim();
      if (!CATCH.test(s) || RATE_ONLY.test(s)) continue;
      const near = key(text.slice(Math.max(0, m.index - 300), m.index + s.length + 300));
      if (!ownRow && !nameKeys.some((k) => near.includes(k))) continue;
      const score = words(s).filter((w) => pw.has(w)).length;
      if (score) out.push({ url: r.url, s, score, text });
    }
  }
  const seen = new Set();
  return out.sort((a, b) => b.score - a.score).filter((p) => (seen.has(norm(p.s)) ? false : seen.add(norm(p.s)))).slice(0, max);
};

export const findCatches = async ({ card, checks, rows, names, ask }) => {
  const promises = catchPromises(card, checks);
  if (!promises.length || !ask) return { catches: [], calls: 0 };
  const pass = catchPassages(rows, names, promises);
  if (!pass.length) return { catches: [], calls: 0 };
  const prompt = [
    'A post makes these promises:', ...promises.map((p, i) => `P${i + 1}: ${p.text}`), '',
    'Passages from pages about the same products:', ...pass.map((p, i) => `[${i + 1}] ${p.s}`), '',
    'Which passages show that a promise is NARROWER than the post says, in a way that would stop or surprise a normal person who believed it?',
    'Count: needs a paid plan, paid key or credits; a usage limit that blocks free users; only in preview, beta, waitlist or invite; not for their country or age; retired, discontinued or replaced; needs hardware most people lack; works with different tools than the post names; a fee the post hides.',
    'Do NOT count: per-minute or concurrency rate limits, ordinary setup steps, marketing words, a limit the post itself mentions, or a passage about a different product.',
    'At most 3. Empty list if none.',
    'Respond ONLY with JSON: {"catches":[{"p":1,"passage":2,"catch":"under 12 words","quote":"exact words copied from that passage"}]}',
  ].join('\n');
  let calls = 0;
  let found = [];
  try {
    const a = await ask([{ role: 'system', content: 'You compare promises with documentation precisely. Output strictly valid JSON.' }, { role: 'user', content: prompt }],
      (d) => d && Array.isArray(d.catches));
    calls++;
    for (const c of (a.catches || []).slice(0, 3)) {
      const p = promises[Number(c.p) - 1];
      const src = pass[Number(c.passage) - 1];
      const q = norm(c.quote);
      if (!p || !src || q.length < 8 || !norm(src.s).includes(q) || !STRONG.test(String(c.quote)) || RATE_ONLY.test(String(c.quote))) continue;
      found.push({ promise: p.text, catch: String(c.catch || '').slice(0, 100), quote: String(c.quote), url: src.url });
    }
  } catch (e) {
    return { catches: [], calls, error: String(e.message || e).slice(0, 200) };
  }
  if (!found.length) return { catches: [], calls };
  // Bad news asked again as yes/no; anything not a clear "yes" is dropped.
  const q2 = ['Answer each question ONLY from the quote. "yes", "no" or "unclear".', '',
    ...found.map((f, i) => `q${i + 1}: The post says "${f.promise}". A page says "${f.quote}". Does this mean a normal person who believed the post would NOT get what was promised (blocked, charged, excluded, or the thing is gone)?`), '',
    'Respond ONLY with JSON: {"answers":[{"id":"q1","answer":"yes"}]}'].join('\n');
  try {
    const a2 = await ask([{ role: 'system', content: 'You compare promises with documentation precisely. Output strictly valid JSON.' }, { role: 'user', content: q2 }],
      (d) => d && Array.isArray(d.answers));
    calls++;
    const by = Object.fromEntries((a2.answers || []).map((x) => [String(x.id), String(x.answer || '').toLowerCase()]));
    found = found.filter((f, i) => by[`q${i + 1}`] === 'yes');
  } catch (e) {
    found = [];
  }
  return { catches: found, calls };
};
