import { sourceKind } from './sources';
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
// Dec 8 (catch audit, fix3 + F2 train runs, 20 catches): weak catches turned honest TRUE reels PARTIALLY_TRUE.
// (1) quotes from pages that are not the product's own: a forum about another SMS service, an Italian LinkedIn
// post ("ancora in beta"), a repo mirror, a how-to blog; (2) ordinary setup: "Requires Node 18+", "porting needs
// Rust (rustup)", "requires MinerU >=3", "require separate service keys". Hardware ("NVIDIA GPU required")
// and paid tiers ("requires Promptfoo Enterprise", "free for a limited time") still count.
// Offline on saved catches (fix3, F2 r1, F2b): fixed 7 honest reels, broke 2 (MinerU >=3, a blog quote). Tried and dropped: ignoring "the only X"
// (1 right, 1 wrong: "the only module that opens a network connection" does narrow "fully offline").
const SETUP = /\b(?:node(?:\.?js)?|python|rust(?:up)?|cargo|npm|pip|docker|java|jdk|ffmpeg|homebrew|brew|cmake|toolchain|sdk|librar(?:y|ies)|packages?|dependenc\w*|install\w*|version|account|sign[- ]?in|log[- ]?in|api keys?|service keys?|tokens?)\b|>=|\d+(?:\.\d+)*\+/i;
const PAID = /\b(?:paid|enterprise|pro plan|premium|subscription|credits?|billing|pricing|purchase|license fee)\b|[$€£₹]\s?\d/i;
// Dec 10 (catch hand check): 8 of 12 shown catches were not real and each turned an honest TRUE into PARTIALLY_TRUE;
// 6 were technical detail read as a limit on the person ("This repository contains the LoRA adapter only", "loads
// only data: resources", "32-second preview" = a video, "may not change a license key, a usage limit").
// A catch must now NAME a user-facing limit: money/paid plan, access (waitlist, beta, unavailable), country/age,
// platform or hardware, cloud-only or retired, a capped free plan, a payout condition, a non-commercial license.
// On all 21 catches ever shown: drops 9, all 9 wrong; keeps 12 (4 real seen in hand check + Ollie, Useme invoice...,
// 3 still wrong). Labelled exam (75): real kept 15/19.
// Tried and dropped: asking the confirm question as a kind (user_limit/technical/setup...) - 15/19 real but 34/56
// bad kept, same as now; quote must share a word with the promise - kept only 4-5/19 real.
const USER_LIMIT = [
  /[$€£₹]\s?\d|\b\d+\s?(?:usd|eur|inr)\b|\bpaid (?:plans?|tiers?|subscriptions?|users?|version|accounts?)\b|\bsubscriptions?\b|\bcredits?\b|\bpro plan\b|\benterprise\b|\bpremium\b|\bfees?\b|\bdeposit\b|\bbilled?\b|\bbills\b|\/mo\b|per month/i,
  /\bwaitlist|invite[- ]only|by invitation|early access|\b(?:in|public|research|private|limited) (?:preview|beta)\b|\bstill in beta\b|\bin beta\b|ancora in beta|not (?:yet )?available|unavailable/i,
  /\bcountr(?:y|ies)\b|\bregions?\b|\bresidents?\b|\b(?:18|21)\+|\b(?:aged?|ages) \d/i,
  /\bonly\b[^.]{0,60}\b(?:windows|mac ?os|macos|linux|ios|android|iphone|apple silicon|chrome)\b|\b(?:windows|macos|linux|ios|android)\b[^.]{0,20}\bonly\b|\bGPU\b|\bVRAM\b|\b\d+\s?GB\b|\bmacOS \d+\+|\biOS \d+\+/i,
  /\bonly (?:available )?(?:on|in) (?:the )?cloud|\bcloud[- ]only\b|\bcloud version\b|\bretired\b|\bdeprecated\b|\bdiscontinued\b|\bno longer\b|\bshut(?:ting)? down\b|\bsunset\b/i,
  /\bfree (?:plan|tier|version)\b[^.]{0,50}\b(?:limit\w*|only|\d+)|\blimited (?:number|usage|to \d)|\b\d+ (?:calls|requests|messages|minutes|credits)\b[^.]{0,20}\b(?:a|per) (?:day|month)\b|limited per ip/i,
  /\bnon-?commercial\b|\bincurs? (?:\w+ )?costs?\b|\bonly (?:a )?\d+\s?%|\bshare of the\b|\binvoice\b|\bminimum payout\b|\bpayout threshold\b/i,
];
export const userLimit = (q) => USER_LIMIT.some((r) => r.test(String(q || '')));
export const weakQuote = (q) => {
  const t = String(q || '');
  if (/\b(?:requires?|required|needs?|must)\b/i.test(t) && SETUP.test(t) && !PAID.test(t) && !/\b(?:GPU|VRAM|RAM|GB)\b/.test(t)) return 'setup';
  return '';
};
// The product's own page: fix 2's source kind, or a GitHub / Hugging Face repo path carrying its name.
// Dec 22: the REPO (or its owner) must be the product, not a path that merely contains its name. A list repo,
// awesome-llm-speech-to-speech, passed for "speech-to-speech" and its line about another tool ("Linux only")
// was shown as the catch of an honest reel.
const repoIs = (url, name) => {
  const m = String(url || '').toLowerCase().match(/^https?:\/\/(?:www\.)?(?:github\.com|huggingface\.co)\/(?:(?:spaces|datasets|models)\/)?([^/?#]+)\/([^/?#]+)/);
  const k = key(name);
  if (!m || k.length < 4) return false;
  const owner = key(m[1]), repo = key(m[2]);
  return owner === k || repo === k || (repo.startsWith(k) && repo.length <= k.length + 8);
};
const siteIs = (url, name) => {
  const label = key(host(url).replace(/^www\./i, '').split('.')[0]), k = key(name);
  return k.length >= 4 && label.length >= 4 && (label === k || label.startsWith(k) || k.startsWith(label));
};
export const ownPage = (url, official, names, item = '') => {
  const about = (n) => repoIs(url, n) || siteIs(url, n);
  // A list post: another listed tool's page says nothing about this one (Freefall's README, "Windows and
  // Linux are in preview", was shown as OpenSky's catch).
  if (item && !about(item) && (names || []).some((n) => key(n) !== key(item) && about(n))) return false;
  if (official && sourceKind(url, official) === 'official') return true;
  return (names || []).some((n) => repoIs(url, n));
};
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
    // Dec 8 (fix B2): sentences of an "Official limit lines" block (limitLines.js) already passed a
    // stricter limit filter on the product's own page; CATCH misses some ("supports OpenCode and Codex executors").
    const limitEnd = /^Official limit lines:/.test(text) ? text.indexOf(' || ') : -1;
    for (const m of text.matchAll(/[^.!?]{20,300}[.!?]?/g)) {
      const s = m[0].trim();
      const inLimit = /^Official limit lines:/.test(text) && (limitEnd < 0 || m.index < limitEnd);
      if ((!inLimit && !CATCH.test(s)) || RATE_ONLY.test(s)) continue;
      const near = key(text.slice(Math.max(0, m.index - 300), m.index + s.length + 300));
      if (!ownRow && !nameKeys.some((k) => near.includes(k))) continue;
      const score = words(s).filter((w) => pw.has(w)).length;
      // Limit lines rank first: every sentence naming the product shares a promise word, so without a
      // bonus they lost their seat (replay: Opik's "Ollie ... only on the cloud version" was not in the 14).
      if (score) out.push({ url: r.url, s, score: score + (inLimit ? 5 : 0), text, limit: inLimit });
    }
  }
  const seen = new Set();
  return out.sort((a, b) => b.score - a.score).filter((p) => (seen.has(norm(p.s)) ? false : seen.add(norm(p.s)))).slice(0, max);
};

export const findCatches = async ({ card, checks, rows, names, ask, official }) => {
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
      if (!p || !src || q.length < 8 || !norm(src.s).includes(q) || (!src.limit && !STRONG.test(String(c.quote))) || RATE_ONLY.test(String(c.quote))) continue;
      if (weakQuote(c.quote) || !userLimit(c.quote) || !ownPage(src.url, official, names, p.item)) continue;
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
