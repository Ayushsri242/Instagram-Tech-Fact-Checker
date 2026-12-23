// Tool card fields (Nov 28, CARD_DESIGN.md 4.1 and 11 B). Not wired into the app yet.
//
// Code fills every field it can (link, alive, maker, license, activity, what it
// does, safety flags) from fixed sources: the GitHub API and the tool's own site.
// One model call reads cost and needs for ALL items from passages code picked
// from those same sources; every answer carries a quote that code checks.
// Bad news (paid, needs a paid key, heavy needs) is asked a second time in a
// different way; if the two answers disagree the field is not_found.
import { githubLookup, githubSearch, hfLookup, hfById, readPage } from './verifiers';
import { backsValue } from './valueEvidence';

const NF = 'not_found';
const MIN_STARS = 100;
const key = (s) => String(s || '').toLowerCase().replace(/^\s*\d{1,3}\s*[.):-]\s*/, '').replace(/[^a-z0-9]/g, '');
const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9$₹]+/g, ' ').trim();
const SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const host = (u) => (String(u || '').match(/^(?:https?:\/\/)?([^/?#\s]+)/i) || [])[1] || '';

// Hosts that are platforms, never a tool's own site (a bare "github.com" or "huggingface.co" on screen).
const PLATFORM_HOST = /^(?:www\.)?(?:github\.com|github\.io|huggingface\.co|hf\.co|gitlab\.com|pypi\.org|npmjs\.com|youtube\.com|instagram\.com|google\.com|linktr\.ee|bit\.ly|x\.com|twitter\.com|medium\.com|t\.me|discord\.gg|colab\.research\.google\.com)$/i;
// A documented free local option turns "needs a paid key" into free (CrewAI, Promptfoo, OpenMAIC).
const LOCAL_OK = /\bollama\b|lm studio|llama\.cpp|\bvllm\b|local (?:llms?|models?)|run(?:s)? (?:it )?locally|self-hosted models?|open-weight models?/i;
const COST_WORDS = /no api key|without an api key|ollama|lm studio|local model|runs locally|free|\$|₹|€|price|pricing|plan|subscription|credit|api key|api_key|token|paid|pay|cost|licen[cs]e|open[- ]?source|trial|billing|account/i;
// A free way to use the product (a plan, tier, credits, $0), not a time-limited trial.
const FREE_TIER = /\bfree (?:plan|tier|version|account|forever|credits?|usage|hours?|gpu)\b|(?:get|getting) started (?:for )?free|start (?:for )?free|sign up (?:for )?free|\bfree to (?:start|use|get started)\b|\$0(?:\.00)?(?![.\d])|\$\s?\d+\s*(?:\/|per)\s*month (?:of )?free|\bfree\s*[-–—:]\s*\$?0\b|try (?:it )?for free|use (?:it )?for free|\bfree\b(?! trial)[^.]{0,15}\bcredits?\b/i;
const NO_FREE = /\bno free\b|\bnot free\b|isn'?t free|subscription (?:is )?required|requires? (?:a |an )?(?:paid|subscription|plan|purchase|license)|paid (?:plan|subscription|account|license) (?:is )?required|plans? start(?:s|ing)? at|starting at \$|from \$\s?\d|\$\s?\d+(?:\.\d+)?\s*(?:\/|per)\s*(?:mo\b|month|year|yr\b|user|seat)|billed (?:monthly|annually|yearly)|one-time (?:payment|purchase)|purchase (?:a )?licen[cs]e|paid only/i;
const PLAN_NAME =/\b(?:pro|max|plus|premium|ultra|business|team|enterprise)\b|\+/i;
// The promised thing itself is paid-only or stops at a limit (Dec 4, step 2 part 1). A catch needs a
// quote with one of these; "pro" plans, prices and "upgrade" alone are not enough.
export const PAID_ONLY = /only (?:available )?(?:on|with|in|for) (?:the |our )?(?:paid|pro|plus|premium|team|business|enterprise|max)\b|(?:requires?|needs?) (?:a |an )?(?:paid|pro|premium|subscription|active subscription|paid (?:plan|account|subscription))|not (?:available|included) (?:on|in|with) (?:the )?free|free (?:plan|tier|users?|accounts?) (?:does(?:n't| not) include|excludes?|(?:are|is) (?:blocked|limited|not))|(?:blocked|stops?|paused) (?:after|once|when) (?:reaching |you reach |hitting )?(?:the |your )?(?:monthly |daily )?(?:limit|quota|cap)|(?:api|usage) costs? (?:apply|will apply)|subscription (?:is )?required|must have (?:access|a paid|an active)|included (?:only )?in (?:all )?paid plans|paid plans? only/i;
// A limit counts only when it blocks what the post shows (user decision Dec 4): the promised
// thing uses credits or stops after a cap. A rate limit ("1 request per minute", "3 concurrent
// jobs") is a normal free plan, not a catch.
export const LIMIT_BLOCK = /\b(?:consumes?|consumed|uses?|costs?|deducts?|requires?|spends?|charges?)\b[^.]{0,40}\bcredits?\b|\bcredits?\b[^.]{0,30}\b(?:are |is )?(?:consumed|deducted|charged|required)\b|(?:blocked|stops?|paused|cut off|disabled) (?:after|once|when)[^.]{0,40}\b(?:limit|quota|cap|credits?)\b/i;
const RATE_ONLY = /per (?:minute|second|hour)|\/\s?(?:min|sec)\b|concurrent|rate[- ]limit/i;
const STOP = new Set('with your from that this into more than just free what when will have them they best each every them about real'.split(' '));
// The quote must be about the promised thing: one of its words (or its stem) is in the quote.
const aboutPromise = (promise, quote) => {
  const q = norm(quote);
  return norm(promise).split(' ').filter((w) => w.length >= 4 && !STOP.has(w)).some((w) => q.includes(w.slice(0, 5)));
};
const NEEDS_WORDS = /gpu|vram|\bram\b|\d\s?gb|cpu|cuda|nvidia|apple silicon|windows|mac|linux|android|ios|docker|python|node|requir|install|key|account|browser|chrome/i;

// Safety flags a source shows (decision 10.4: never guessed).
const SAFETY_TERMS = [
  // Only when the sentence is about THIS project (not forks, copies, tokens or other listings).
  [/\bunofficial\b|not affiliated|not endorsed|not associated/i, 'the README says it is unofficial / not affiliated',
    (s) => /\b(?:this|our) (?:is |project|repo\w*|tool|app\w*|extension|client|library|plugin|skill|software|package|bot|api|wrapper|site|service)|\b(?:we|i) (?:am|are) not\b|^\s*(?:[A-Z][\w.-]*\s){0,3}is (?:an? )?(?:unofficial|not (?:affiliated|endorsed|associated))/i.test(s)
      && !/\b(?:forks?|copies|copy|tokens?|coins?|listings?|rewrites?|redistributions?|imperson|scam)/i.test(s)],
  // A warning, not a FAQ question ("Will it get me banned? No.") or a feature ("detect bans").
  [/(?:get|be|result in|risk(?:s)?(?: of)?)[^.]{0,30}\bban(?:ned)?\b|account[^.]{0,30}(?:suspend|restrict|ban)/i, 'the README warns of account bans or restrictions',
    (s) => !/\?/.test(s) && !/\b(?:detect|prevent|avoid|protect|reduc|without|never)\w*/i.test(s)],
  [/against[^.]{0,25}terms of service|violat[^.]{0,25}terms|\bToS\b/i, 'the README mentions terms-of-service risk', () => true],
];
// License file text -> an id (GitHub says NOASSERTION for these).
const OSI = /^(MIT|Apache-2\.0|BSD-[23]-Clause|ISC|MPL-2\.0|GPL-[23]\.0|LGPL-[23]\.[01]|AGPL-3\.0|Unlicense|0BSD|other_osi)/;
export const licenseFromText = (t) => {
  const s = String(t || '');
  // The file's own heading wins: an MIT file that mentions data terms further down is still MIT.
  const head = s.slice(0, 300);
  if (/^\s*MIT License/i.test(head) || /permission is hereby granted, free of charge/i.test(head)) return 'MIT';
  if (/^\s*Apache License/i.test(head)) return 'Apache-2.0';
  if (/functional source license|business source license|sustainable use license|elastic license|commons clause|server side public license|non-?commercial|fair source|polyform/i.test(s)) return 'source_available';
  if (/gnu affero general public license/i.test(s)) return 'AGPL-3.0';
  if (/gnu lesser general public license/i.test(s)) return 'LGPL';
  if (/gnu general public license/i.test(s)) return 'GPL';
  if (/apache license[\s,]+version 2\.0/i.test(s)) return 'Apache-2.0';
  if (/permission is hereby granted, free of charge/i.test(s)) return 'MIT';
  if (/redistribution and use in source and binary forms/i.test(s)) return 'BSD';
  return 'other';
};
const sentenceAround = (text, idx) => {
  const start = Math.max(0, text.lastIndexOf('.', idx) + 1);
  const end = text.indexOf('.', idx);
  return text.slice(start, end === -1 ? idx + 160 : end + 1).trim().slice(0, 240);
};
const safetyFlags = (gh, readme) => {
  const out = [];
  const d = gh && gh.data;
  if (d && d.fork) out.push({ flag: `fork of ${(d.parent && d.parent.full_name) || 'another repo'}`, source: d.html_url });
  if (d && d.archived) out.push({ flag: 'archived (read-only)', source: d.html_url });
  if (d && !d.license) out.push({ flag: 'no license file', source: d.html_url });
  const text = String(readme || '').replace(/\s+/g, ' ');
  if (/\.apk\b/i.test(text)) out.push({ flag: 'installs an APK outside the Play Store', source: d && d.html_url, quote: sentenceAround(text, text.search(/\.apk\b/i)) });
  for (const [re, flag, aboutThis] of SAFETY_TERMS) {
    const g = new RegExp(re.source, 'gi');
    let m;
    while ((m = g.exec(text))) {
      const quote = sentenceAround(text, m.index);
      if (aboutThis(quote)) { out.push({ flag, source: d && d.html_url, quote }); break; }
    }
  }
  return out;
};

// Passages for one field: the source split into ~450-char chunks, best few by keyword hits.
const passages = (text, re, k = 3) => {
  const t = String(text || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const chunks = [];
  for (let i = 0; i < t.length && chunks.length < 60; i += 400) chunks.push(t.slice(i, i + 450));
  const g = new RegExp(re.source, 'gi');
  return chunks.map((c, i) => ({ c, i, n: (c.match(g) || []).length }))
    .filter((x) => x.n > 0).sort((a, b) => b.n - a.n || a.i - b.i).slice(0, k)
    .sort((a, b) => a.i - b.i).map((x) => x.c);
};

// The reader sometimes writes the word "null" instead of leaving a slot empty (Nov 30 gate: NVIDIA
// Auto Ontology got domain "null", which blocked every search).
export const cleanSlot = (v) => (v == null || /^(?:null|none|n\/?a|undefined|not[_ ]found|unknown)$/i.test(String(v).trim()) ? null : v);

// Find the product a post shows but never names (Nov 30 gate: Fliki, Genspark, OpenTrain, Playlist
// Push were only on screen as their app's UI). One search with the post's own screen phrases; a
// result counts only when its page repeats 3+ of those phrases word for word, so a look-alike site
// is never taken. The card says the product was identified from the screen, not named.
const DESC_WORDS = new Set('ai free tool tools app apps platform platforms website site generator video videos image images story stories voice text chat chatbot bot agent agents assistant model models frontier premium pro online web creator maker editor builder writer finder scanner planner tracker translator converter course courses tutorial guide prompt prompts plan job jobs search engine extension plugin the a an for of to and with your my best new top unidentified unknown on device clipping'.split(' '));
const COMMON = new Set('the and for you your with this that from have will are was all can get just like more what when how use any now new free best top not but our out one two app apps tool tools here link comment follow save share video videos post reel'.split(' '));
const screenPhrases = (ocr) => {
  const segs = String(ocr || '').split(/[|\n•·]+/).map((s) => s.trim().replace(/\s+/g, ' ')).filter(Boolean);
  const out = [];
  for (const s of segs) {
    const w = s.split(' ');
    if (w.length < 2 || w.length > 5 || !/^[A-Za-z0-9 $₹€&'.,:/+-]+$/.test(s)) continue;
    const real = w.filter((x) => /^[A-Za-z]{3,}$/.test(x) && !COMMON.has(x.toLowerCase()));
    if (real.length < 2) continue;
    const k = norm(s);
    if (!out.includes(k)) out.push(k);
  }
  return out;
};
export const findByClues = async (item, ocr, search, names = []) => {
  // Phrases that are the names of the post's other items (the models a platform offers) are not
  // clues: many sites list them (Nov 30: Genspark's "Claude Fable 5.2" found artificialanalysis.ai).
  const others = names.map(norm).filter((n) => n.length >= 3);
  const phrases = screenPhrases(ocr).filter((p) => !others.some((n) => p.includes(n) || n.includes(p)));
  if (phrases.length < 3 || !search) return null;
  const what = (item.promises && item.promises.what_it_does) || '';
  const q = [item.name, what, ...phrases.slice(0, 6)].join(' ').slice(0, 300);
  const rows = await search([q]).catch(() => []);
  let best = null;
  for (const r of rows || []) {
    if (/reddit|youtube|medium\.com|linkedin|instagram|twitter|x\.com|facebook|tiktok|wikipedia/i.test(r.url || '')) continue;
    const hay = norm([r.title, r.url, r.snippet, r.pagePreview].filter(Boolean).join(' '));
    const hits = phrases.filter((p) => hay.includes(p));
    if (hits.length >= 3 && (!best || hits.length > best.hits.length)) best = { url: r.url, host: host(r.url).replace(/^www\./, ''), hits };
  }
  return best;
};

// Topic words of an item: the post's own description of it, minus its name and generic words.
const topicWords = (item) => {
  const nameW = new Set(norm(item.name).split(' '));
  const what = String((item.promises && item.promises.what_it_does) || '');
  return [...new Set(norm(what).split(' '))].filter((w) => w.length >= 4 && /^[a-z]+$/.test(w) && !nameW.has(w) && !DESC_WORDS.has(w) && !COMMON.has(w));
};
// Printed in the post, or on topic (5-letter stems, so "notebooks" matches "notebook").
// No description to compare: kept as before.
// The domain IS the brand: a label equals the name or starts it (kaggle.com for "Kaggle Notebooks",
// lightning.ai for "Lightning AI Studio", colab.research.google.com for "Google Colab"). A label that
// only CONTAINS a name word is not (tiber.ai for "Intel Tiber AI Cloud", tryshed.com for "Shed").
export const ownBrand = (dom, name) => {
  const k = key(name);
  const labels = String(dom || '').toLowerCase().replace(/^www\./, '').split('.').slice(0, -1).map((l) => l.replace(/[^a-z0-9]/g, ''));
  return k.length >= 3 && labels.some((l) => l === k || (l.length >= 4 && k.startsWith(l)));
};
export const guessedOk = (dom, page, item, postText) => {
  if (String(postText || '').toLowerCase().includes(String(dom).toLowerCase().replace(/^www\./, ''))) return true;
  if (ownBrand(dom, item.name)) return true;
  // Only the same-name pattern is checked: a domain sharing no name word is the maker the reader
  // named (anthropic.com for "Claude Fable 5.2"), not a look-alike.
  if (!brandOk(dom, item.name)) return true;
  const words = topicWords(item);
  if (!words.length) return true;
  const t = norm(page);
  // One word can match by chance (tiber.ai: "compliant hardware commerce"), so 3+ words need 2.
  const need = words.length >= 3 ? 2 : 1;
  return words.filter((w) => t.includes(w.slice(0, 5))).length >= need;
};
// A maker's own homepage names its product in full (anthropic.com: "Claude Fable 5.2"); a profile or
// course site whose search title repeats the name does not (tracxn.com, learn.deeplearning.ai).
export const nameOnPage = (page, name) => key(name).length >= 4 && key(page).includes(key(name));
// A site found by NAME search must carry the brand in its domain: a profile or course site whose
// title repeats the name is someone else's page (Dec 1 backlog: "MBA Chai Wala" -> tracxn.com, a
// VC database; "NVIDIA Deep Learning Institute" -> learn.deeplearning.ai, a different company).
export const brandOk = (dom, name, extraGeneric = new Set()) => {
  const h = String(dom || '').toLowerCase().replace(/[^a-z0-9.]/g, '');
  const hk = h.replace(/\./g, '');
  const words = norm(name).split(' ').filter((w) => w.length >= 3 && !DESC_WORDS.has(w) && !COMMON.has(w) && !extraGeneric.has(w));
  if (!words.length) return hk.includes(key(name)) || key(name).includes(h.split('.').slice(-2, -1)[0] || '#');
  return words.some((w) => hk.includes(w)) || hk.includes(key(name));
};

// The item's page from what the main check already read (Dec 23, 158 saved tool reels, trace/pg_*.py). The card used
// to search on its own with less, so it missed pages the main check had, or took a same-name repo of someone else.
//  1. REUSE: a fetched GitHub / Hugging Face page whose name is the item's name AND whose owner the post names.
//     Fills a missing link; replaces only a repo the post does not back. The owner check is what keeps re-uploads
//     and look-alikes out (without it 14 reels change, several to the wrong page; with it 7, all right).
//  2. LICENCE of a product with its own site: from the main check's repo, only when repo and site link each other.
//     The site stays the official link.
//  3. LOOK-ALIKE: the post names the owner and a name search finds the same name under another owner -> not used,
//     unless the main check read that repo too (the reader's owner is sometimes a guess: Xiaomi / XiaomiMiMo).
const editDistance = (a, b) => {
  const m = a.length, n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
};
export const sameOwner = (a, b) => {
  const x = key(a), y = key(b);
  return x === y || (Math.min(x.length, y.length) >= 6 && (x.includes(y) || y.includes(x) || editDistance(x, y) <= 2));
};
export const repoMatchesName = (repo, name) => Boolean(key(repo) && key(name) && (key(repo).includes(key(name)) || key(name).includes(key(repo))));
// An owner the post itself names. The item's own name does not count ("obscura/obscura" for Obscura is a guess).
export const namedOwner = (owner, name, postKey) => { const o = key(owner); return o.length >= 4 && !key(name).includes(o) && String(postKey || '').includes(o); };
// The subject repo and the site the post printed belong together: one of them links the other.
export const repoLinksSite = (gh, siteHost, siteText) => {
  const root = String(siteHost || '').toLowerCase().replace(/^www\./, '').split('.').slice(-2).join('.');
  const d = (gh && gh.data) || {};
  if (!root || !d.full_name) return false;
  return host(d.homepage).toLowerCase().endsWith(root) || String(gh.readme || '').toLowerCase().includes(root)
    || String(siteText || '').toLowerCase().includes('github.com/' + String(d.full_name).toLowerCase());
};
// 2 = the repo is the item's name (a maker word in front may be missing: "IBM Granite Guardian"), 1 = only a number
// differs ("OCRia Nano One" / OCRia-nano), 0 = another name.
const NUMBER_WORD = /^(?:v?\d+|one|two|three|four|five)$/;
export const nameFit = (repo, name) => {
  const r = key(repo);
  const rest = key(String(name || '').trim().split(/\s+/).slice(1).join(''));
  const names = [key(name), ...(rest.length >= 6 ? [rest] : [])];
  if (!r) return 0;
  if (names.includes(r)) return 2;
  return names.some((n) => { const [a, b] = n.length < r.length ? [n, r] : [r, n]; return a.length >= 6 && b.startsWith(a) && NUMBER_WORD.test(b.slice(a.length)); }) ? 1 : 0;
};
// Screen text mixes up 1/l/i and 0/o ("tt-ali" for tt-a1i).
const ocrKey = (s) => key(s).replace(/[1i]/g, 'l').replace(/0/g, 'o');
const HOST_PAGE = /^https?:\/\/(?:www\.)?(github\.com|huggingface\.co)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i;
const codePage = (r) => {
  const m = String((r && r.url) || '').match(HOST_PAGE);
  if (!m || /NOT FOUND/.test(String((r && r.title) || '')) || /^(?:models|datasets|spaces|papers|search|blog|docs|orgs|topics|collections|stars)$/i.test(m[2])) return null;
  return { kind: /github/i.test(m[1]) ? 'gh' : 'hf', owner: m[2], repo: m[3].replace(/\.git$/i, ''), slug: m[2] + '/' + m[3].replace(/\.git$/i, '') };
};
// Pages the main check fetched that are this item's own, best first: [{ kind: 'gh' | 'hf', slug, fit }].
export const fetchedSlugs = (rows, name, postKey, readerSlug = '') => {
  const out = [];
  const readerOwner = SLUG.test(String(readerSlug || '')) ? String(readerSlug).split('/')[0] : '';
  for (const r of rows || []) {
    const p = codePage(r);
    const fit = p ? nameFit(p.repo, name) : 0;
    if (!fit) continue;
    const o = key(p.owner);
    if (o.length < 4 || o === key(name)) continue;
    if (!String(postKey || '').includes(o) && !(key(readerOwner).length >= 4 && ocrKey(readerOwner) === ocrKey(o))) continue;
    if (!out.some((x) => x.kind === p.kind && x.slug.toLowerCase() === p.slug.toLowerCase())) out.push({ kind: p.kind, slug: p.slug, fit });
  }
  return out.sort((a, b) => b.fit - a.fit || (a.kind === b.kind ? 0 : a.kind === 'gh' ? -1 : 1));
};
// A repo the post does not back: its address is not printed, and it has another name or an owner the post never names.
export const unbackedRepo = (slug, name, postText, postKey) => {
  const [owner, repo] = String(slug || '').split('/');
  if (String(postText || '').toLowerCase().includes(String(slug).toLowerCase())) return false;
  const named = nameFit(repo, name) || repoMatchesName(repo, name) || key(owner + repo).includes(key(name));
  return !named || !String(postKey || '').includes(key(owner));
};

// ---- link + code fields --------------------------------------------------------
const resolveItem = async (item, ctx) => {
  const out = { name: item.name, official_link: NF, alive: NF, maker: NF, license: NF, activity: null, what_it_does: NF, safety: [] };
  let gh = null;
  item = { ...item, github_repo: cleanSlot(item.github_repo), domain: cleanSlot(item.domain) };
  let itemHost = PLATFORM_HOST.test(host(item.domain)) ? '' : host(item.domain);
  // A printed domain that does not load (free.theresanaiforthat.com behind a bot check): try the
  // site's root, then fall back to the name search below.
  if (itemHost) {
    const root = itemHost.split('.').slice(-2).join('.');
    // Dec 8 (fix B): the whole page is read once; the card still uses the first 6,000 chars, the
    // rest only feeds the catch step's limit lines (api.js, limitLines.js).
    const whole = await readPage('https://' + itemHost, 80000);
    let page = whole.slice(0, 6000);
    if ((!page || /Target URL returned error \d+/i.test(page)) && root !== itemHost && root.split('.')[0] === key(item.name)) { page = await readPage('https://' + root, 6000); if (page && !/Target URL returned error \d+/i.test(page)) itemHost = root; else page = ''; }
    // Still dead: the card says not found. No name search instead: the reader's name for a site it
    // printed may be wrong (Nov 30: "Ideogram Video Generator" on free.theresanaiforthat.com found ideogram.ai).
    if (!page || /Target URL returned error \d+/i.test(page)) { itemHost = ''; item.deadSite = true; }
    // A domain the reader GUESSED (not in the post) must be about what the post says the item does:
    // a same-name company never is (Dec 1: "Intel Tiber AI Cloud" -> tiber.ai, a compliance firm,
    // for "Free Jupyter notebooks on Intel AI hardware"). Name words do not count. Off topic: the
    // site is dropped and the name search runs instead.
    else if (!guessedOk(itemHost, page, item, ctx.postText)) itemHost = '';
    else ctx.home = { dom: itemHost, text: page, whole: page === whole.slice(0, 6000) ? whole : page };
  }
  const tries = [];
  if (item.github_repo && SLUG.test(item.github_repo)) tries.push(item.github_repo);
  for (const s of ctx.printedRepos || []) {
    const repo = s.split('/')[1];
    if (key(repo) && (key(repo).includes(key(item.name)) || key(item.name).includes(key(repo))) && !tries.includes(s)) tries.push(s);
  }
  let via = '';
  for (const slug of tries) { gh = await githubLookup(slug); if (gh) { via = slug; break; } }
  // Rule 3: the owner the post names (the reader's slug owner, found in the post text; "yourorg" is a placeholder).
  const readerOwner = item.github_repo && SLUG.test(item.github_repo) ? item.github_repo.split('/')[0] : '';
  const wantOwner = readerOwner && !/^your|^(?:owner|user|username|org)$/i.test(readerOwner) && namedOwner(readerOwner, item.name, ctx.postKey) ? readerOwner : '';
  const readByMain = (full) => (ctx.fetched || []).some((r) => { const p = codePage(r); return p && p.kind === 'gh' && p.slug.toLowerCase() === String(full).toLowerCase(); });
  const ownerOk = (full) => { const ok = !wantOwner || sameOwner(String(full).split('/')[0], wantOwner) || readByMain(full); if (!ok) out.lookalike_rejected = String(full); return ok; };
  // A repo found by NAME (not printed) must be one people use: a post promoting a tool means the
  // popular one, not a same-name tutorial or class project (Dec 1 fresh: InfinityFree hosting became
  // a personal setup-notes repo, BulkOpen and Fireliker got 0-8 star repos; real tools had 5,000+).
  let ghRejected = false;
  const popular = (g) => { if (g && (g.data.stargazers_count || 0) >= MIN_STARS) return g; if (g) ghRejected = true; return null; };
  // GitHub search only for posts that talk about GitHub / open source, and only on an exact name match.
  // A site the post printed is the product: never swap it for a same-name repo (Nov 30 gate:
  // roboapply.ai became github.com/kenny9911/RoboApply). "NVIDIA Auto Ontology" matches the repo
  // NVIDIA/auto-ontology through owner + name.
  if (!gh && !itemHost && ctx.githubPost && key(item.name).length >= 4 && !/huggingface/i.test(String(item.domain || ''))) {
    const hit = (await githubSearch(item.name)).find((r) => key(r.name) === key(item.name) || key(r.full_name) === key(item.name));
    if (hit && ownerOk(hit.full_name)) gh = popular(await githubLookup(hit.full_name));
  }
  // Fixed search when the reader gave no link: "<name> github" on GitHub posts, else "<name> official site".
  // A result counts only if every word of the name is in its title or address.
  let searchedSite = '';
  // A Hugging Face model (the post shows huggingface.co): its own page and license, not a GitHub copy.
  let hf = null;
  if (!gh && (/huggingface/i.test(ctx.postText || '') || /huggingface|hf\.co/i.test(String(item.domain || '')))) hf = await hfLookup(item.name);
  // A description instead of a name ("AI Story Video Generator") or the creator's own handle is
  // never searched by name (Nov 30: aistory.video, nitter for @omarontape).
  const descriptive = norm(item.name).split(' ').every((w) => DESC_WORDS.has(w) || /^\d+$/.test(w));
  const creator = key((String(ctx.postText || '').match(/^\W*([A-Za-z0-9_.]{3,30})\s/) || [])[1]);
  const isCreator = creator && key(item.name) === creator;
  if (isCreator) {
    // The post may simply start with the tool's name ("Archify is a free ..."): no name search, but a page of an owner
    // the post names (rule 1 below) still counts.
    if (!fetchedSlugs(ctx.fetched, item.name, ctx.postKey, item.github_repo).length) return { out, sources: [] };
    gh = null; hf = null; itemHost = ''; item.deadSite = true;
  }
  // A rejected repo means the product is probably a website: the second search asks for its site.
  for (const suffix of ctx.githubPost ? [' github', ' official site'] : [' official site']) {
    if (gh || hf || itemHost || searchedSite || item.deadSite || item.name_unverified || descriptive || !ctx.search || ctx.searches >= ctx.maxSearches) break;
    if (suffix === ' official site' && ctx.githubPost && !ghRejected) break;
    ctx.searches++;
    const words = norm(item.name).split(' ').filter((w) => w.length >= 3);
    const rows = await ctx.search([item.name + suffix]).catch(() => []);
    const hitRow = (rows || []).find((r) => {
      const hay = norm((r.title || '') + ' ' + (r.url || ''));
      return words.length && words.every((w) => hay.includes(w)) && !/reddit|youtube|medium\.com|linkedin|instagram|twitter|x\.com/i.test(r.url || '')
        && !(suffix === ' official site' && /github\.com/i.test(r.url || ''));
    });
    if (hitRow) {
      const m = String(hitRow.url).match(/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/);
      if (m) { if (ownerOk(m[1])) gh = popular(await githubLookup(m[1])); }
      else searchedSite = host(hitRow.url);
    }
  }
  // Not named in the post (or the name found nothing): identify it from the screen.
  if (!gh && !hf && !itemHost && !searchedSite && !item.deadSite && (item.name_unverified || descriptive) && ctx.search && ctx.searches < ctx.maxSearches) {
    ctx.searches++;
    const f = await findByClues(item, ctx.ocr, ctx.search, ctx.itemNames);
    if (f) { searchedSite = f.host; out.identified_from_screen = f.hits.slice(0, 4); }
  }
  let siteText = '';
  const dom = itemHost || searchedSite;
  if (!gh && !hf && dom && dom.includes('.')) {
    siteText = ctx.home && ctx.home.dom === dom ? ctx.home.text : await readPage('https://' + dom, 6000);
    // A name-search hit must carry the brand and be on topic (Dec 1 backlog: "Shed" -> tryshed.com,
    // a weight-loss clinic, for "Talk to your agents from your phone"). Screen-clue hits already
    // matched 3+ exact phrases, so only the name-search ones are checked.
    if (dom === searchedSite && !out.identified_from_screen && siteText
      && !(brandOk(dom, item.name) ? guessedOk(dom, siteText, item, '') : nameOnPage(siteText, item.name))) siteText = '';
    if (/Target URL returned error \d+/i.test(siteText)) siteText = '';
  }
  // Rule 1: the page the main check already read. Never instead of a site the post printed.
  const known = fetchedSlugs(ctx.fetched, item.name, ctx.postKey, item.github_repo);
  const shown = gh ? gh.data.full_name : hf ? String((hf.info && hf.info.id) || '') : '';
  const open = shown ? [shown, via].filter(Boolean).every((s) => unbackedRepo(s, item.name, ctx.postText, ctx.postKey)) : !siteText || (!itemHost && Boolean(out.lookalike_rejected));
  for (const f of open ? known.filter((k) => !shown || k.fit === 2).slice(0, 2) : []) {
    if (shown && key(f.slug.split('/')[0]) === key(shown.split('/')[0])) break;
    const g = f.kind === 'gh' ? await githubLookup(f.slug) : null;
    const h = f.kind === 'hf' ? await hfById(f.slug) : null;
    if (!g && !h) continue;
    if (g && g.data.full_name === shown) break;
    gh = g; hf = h; siteText = '';
    out.link_from = 'main flow';
    if (shown) out.link_replaced = shown;
    break;
  }
  if (gh) {
    const d = gh.data;
    out.official_link = d.html_url;
    out.alive = d.archived ? 'archived' : 'live';
    out.maker = (d.owner && d.owner.login) || NF;
    const lic = d.license && d.license.spdx_id;
    out.license = !d.license ? 'none' : lic === 'NOASSERTION' ? licenseFromText(gh.licenseText) : lic;
    out.activity = { stars: d.stargazers_count, last_push: String(d.pushed_at || '').slice(0, 10),
      last_release: gh.release ? `${gh.release.tag_name} (${String(gh.release.published_at || '').slice(0, 10)})` : null };
    if (d.description) out.what_it_does = { value: d.description, source: d.html_url };
    out.safety = safetyFlags(gh, gh.readme);
  } else if (hf) {
    const i = hf.info || {};
    out.official_link = 'https://huggingface.co/' + i.id;
    out.alive = 'live';
    out.maker = i.author || String(i.id || '').split('/')[0] || NF;
    const lic = (i.cardData && i.cardData.license) || ((i.tags || []).find((t) => /^license:/.test(t)) || '').replace('license:', '');
    out.license = lic ? (/^apache-2\.0$/i.test(lic) ? 'Apache-2.0' : /^mit$/i.test(lic) ? 'MIT' : /openrail|cc-by-nc|non-commercial|llama|gemma/i.test(lic) ? 'source_available' : lic) : 'none';
    out.activity = { likes: i.likes, downloads: i.downloads, last_push: String(i.lastModified || '').slice(0, 10), last_release: null };
  } else if (siteText) {
    out.official_link = 'https://' + dom + '/';
    out.alive = 'live';
    const title = (siteText.match(/^Title:\s*(.{3,120}?)\s+URL Source:/) || [])[1];
    if (title) out.what_it_does = { value: title, source: out.official_link };
  }
  // Rule 2: the site's own repo answers the licence the post promises.
  let siteRepo = null;
  if (siteText && item.promises && item.promises.license) {
    const flow = ctx.subjectSlug && SLUG.test(ctx.subjectSlug) && repoMatchesName(ctx.subjectSlug.split('/')[1], item.name) ? [ctx.subjectSlug] : [];
    const cands = [...known.filter((f) => f.kind === 'gh').map((f) => f.slug), ...flow].filter((x, i, a) => a.findIndex((y) => y.toLowerCase() === x.toLowerCase()) === i);
    for (const slug of cands.slice(0, 2)) {
      const g = await githubLookup(slug);
      if (!g || !repoLinksSite(g, host(out.official_link), siteText)) continue;
      const d = g.data;
      const lic = d.license && d.license.spdx_id;
      out.license = !d.license ? 'none' : lic === 'NOASSERTION' ? licenseFromText(g.licenseText) : lic;
      out.maker = (d.owner && d.owner.login) || out.maker;
      out.activity = { stars: d.stargazers_count, last_push: String(d.pushed_at || '').slice(0, 10),
        last_release: g.release ? `${g.release.tag_name} (${String(g.release.published_at || '').slice(0, 10)})` : null };
      out.repo = d.html_url;
      out.link_from = 'main flow';
      siteRepo = g;
      break;
    }
  }
  // Sources the model may read, all the item's own.
  const sources = [];
  if (gh) {
    const d = gh.data;
    sources.push({ url: d.html_url, text: `GitHub facts: license ${out.license}; ${d.description || ''}` });
    if (gh.readme) sources.push({ url: d.html_url + '#readme', text: gh.readme.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') });
    if (d.homepage && /^https?:/.test(d.homepage) && !/github\.com/.test(d.homepage)) {
      const t = await readPage(d.homepage, 5000);
      if (t) sources.push({ url: d.homepage, text: t });
    }
  }
  if (hf) {
    sources.push({ url: out.official_link, text: `Hugging Face facts: license ${out.license}` });
    if (hf.readme) sources.push({ url: out.official_link + '#readme', text: hf.readme.replace(/\s+/g, ' ') });
  }
  if (siteRepo) {
    const d = siteRepo.data;
    sources.push({ url: d.html_url, text: `GitHub facts: license ${out.license}; ${d.description || ''}` });
    if (siteRepo.readme) sources.push({ url: d.html_url + '#readme', text: siteRepo.readme.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') });
  }
  if (siteText) {
    sources.push({ url: out.official_link, text: siteText });
    // The whole pricing page: the free plan is often below the paid ones (Dec 1: Modal's
    // "$30 / month free credits" was past the first 5,000 characters).
    const p = await readPage(out.official_link + 'pricing', 25000);
    if (p && !/Target URL returned error \d+/i.test(p) && /pric|plan|free|\$/i.test(p)) sources.push({ url: out.official_link + 'pricing', text: p });
    // A web app's own subdomain (app.ashna.ai) is a login screen; the product's plans are on the
    // main site (Dec 1: ashna.ai says "Get started for free", app.ashna.ai never does).
    const sub = String(out.official_link).match(/^https:\/\/(?:app|my|dashboard|console|studio|platform|chat)\.([^/]+)\//);
    if (sub) {
      const main = await readPage('https://' + sub[1], 8000);
      if (main && !/Target URL returned error \d+/i.test(main)) sources.push({ url: 'https://' + sub[1] + '/', text: main });
    }
  }
  // Dec 4 (step 2 part 1): the catch is often about the exact thing the post promises, not the tool
  // in general (Mobbin's free plan has no MCP, Context7 blocks free users after a monthly limit, a
  // shown demo needs a paid key). One search for that promise on the item's own site or repo.
  const promise = String((item.promises && (item.promises.what_it_does || item.promises.cost)) || '').slice(0, 90);
  if (promise && sources.length && ctx.search && ctx.featureSearches < ctx.items) {
    const repo = (String(out.official_link).match(/^https:\/\/github\.com\/([^/#?]+\/[^/#?]+)/i) || [])[1];
    const dom = repo ? 'github.com' : host(out.official_link).replace(/^www\./, '');
    if (dom && !/huggingface/.test(dom)) {
      ctx.featureSearches++;
      const rows = await ctx.search([`${item.name} ${promise} free plan limits ||exa:domains=${dom}`]).catch(() => []);
      const own = (rows || []).filter((r) => (repo
        ? String(r.url || '').toLowerCase().startsWith(('https://github.com/' + repo).toLowerCase())
        : host(r.url).replace(/^www\./, '').endsWith(dom)) && !sources.some((s) => s.url === r.url)).slice(0, 2);
      for (const r of own) {
        const text = r.pagePreview && r.pagePreview.length > 400 ? r.pagePreview : await readPage(r.url, 8000);
        if (text) sources.push({ url: r.url, text, feature: true });
      }
    }
  }
  // Dec 8 (fix B): the item's own pages in full, only for the catch step's limit lines.
  const ownPages = [];
  if (itemHost && ctx.home && ctx.home.dom === itemHost && ctx.home.whole) ownPages.push({ url: 'https://' + itemHost + '/', text: ctx.home.whole });
  if (gh && gh.readme && gh.data && gh.data.html_url) ownPages.push({ url: gh.data.html_url, text: gh.readme });
  return { out, sources, promise, ownPages };
};

// ---- model fields ----------------------------------------------------------------
const buildPack = (items) => items.map((it, n) => {
  // Dec 5: pages from the promise search feed only the promise question; cost and needs read the
  // same pages as before (m1 replay: a providers page saying "local model discovery" turned
  // OpenMausBot's "bring your own paid key" into free, and a SKILL.md license line made a skill free).
  const take = (re, all, k = 4) => it.sources.filter((s) => all || !s.feature).flatMap((s) => passages(s.text, re, 2).map((c) => ({ url: s.url, c }))).slice(0, k);
  // At most 2 promise passages, only for items with a promise (m1: 13- and 10-item lists hit Groq 413).
  const lines = [...take(COST_WORDS), ...take(NEEDS_WORDS), ...(it.promise ? take(PAID_ONLY, true, 2) : [])];
  const seen = new Set();
  const uniq = lines.filter((l) => (seen.has(l.c) ? false : seen.add(l.c)));
  const promise = it.promise ? `Post promises: ${it.promise}\n` : '';
  return `### Item ${n + 1}: ${it.out.name}\n` + promise + (uniq.length ? uniq.map((l) => `[${l.url}] ${l.c}`).join('\n') : '(no source text found)');
}).join('\n\n');

const checkQuote = (item, quote, re, all = false) => {
  const q = norm(quote);
  if (q.length < 4 || !re.test(String(quote))) return null;
  const src = item.sources.find((s) => (all || !s.feature) && norm(s.text).includes(q));
  if (!src) return null;
  // Rule 11 B3(c): on a site not named after the item (claude.com for "Claude Code"), the passage
  // around the quote must name the item, or the fact may be about another product.
  const own = /github\.com|huggingface\.co/.test(src.url) || key(host(src.url)).includes(key(item.out.name));
  if (!own) {
    const t = norm(src.text);
    const at = t.indexOf(q);
    if (!t.slice(Math.max(0, at - 400), at + q.length + 400).includes(norm(item.out.name))) return null;
  }
  return src.url;
};

export const fillToolCard = async (card, { ask, search, printedRepos = [], postText = '', fetched = [], subjectSlug = '' } = {}) => {
  const items = (card && card.items) || [];
  const githubPost = /github|open[- ]?source|repo\b/i.test(postText) || printedRepos.length > 0;
  const resolved = [];
  const ctx = { printedRepos, githubPost, search, searches: 0, postText, fetched, subjectSlug, postKey: String(postText || '').toLowerCase().replace(/[^a-z0-9]/g, ''), ocr: postText, itemNames: items.map((x) => x.name), maxSearches: Math.max(3, items.length * 2), featureSearches: 0, items: items.length };
  for (const it of items) resolved.push(await resolveItem(it, ctx));
  const stats = { calls: 0 };
  const withText = resolved.filter((r) => r.sources.length);
  for (const r of resolved) { r.out.cost = { value: NF }; r.out.needs = { value: NF, heavy: null }; r.out.promise_catch = { value: NF }; }
  if (withText.length && ask) {
    // Every item is checked: big lists go in batches of 6 items per call (the model and the
    // per-minute limits wait as needed).
    // Dec 5: a batch Groq calls too large (413, 13-item list in m1) is split in half and retried.
    const parts = [];
    for (let c = 0; c < withText.length; c += 6) parts.push(withText.slice(c, c + 6));
    while (parts.length) {
    const part = parts.shift();
    const prompt = [
      'For each software tool below, read ONLY the passages given for it (from its own repo, README or site) and answer three questions.',
      'cost.value: "free" (fully free to use, no paid key needed) | "free_tier" (free with limits; paid plans exist) | "paid" (no free use) | "needs_paid_key" (the tool is free but needs a paid API key or paid account to work; a free or local option documented = "free") | "not_found".',
      'needs.value: what a normal person must have to run it (GPU/VRAM, OS, phone version, Docker, an account, an API key), under 15 words, or "not_found". needs.heavy: true only if it would stop a normal laptop user (big GPU, one OS only, paid account); ordinary installs are not heavy.',
      'promise_catch.value: only for an item with "Post promises": "paid_only" (the passages say that exact promised thing needs a paid plan, paid account or paid API key) | "limited" (they say the promised thing uses credits or stops after a limit or quota; a per-minute rate limit or a concurrency limit is NOT a catch, answer "none") | "none" (they say it is free) | "not_found" (they do not say). Judge the promised thing, not the tool in general. "what": the catch in under 12 words.',
      'Every answer needs "quote": exact words copied from that item\'s passages that show it. No quote, no answer: use "not_found".',
      '',
      buildPack(part),
      '',
      'Respond ONLY with JSON: {"items":[{"n":1,"cost":{"value":"free","detail":"the catch in under 12 words, or empty","quote":"exact words"},"needs":{"value":"short","heavy":false,"quote":"exact words"},"promise_catch":{"value":"not_found","what":"","quote":""}}]}',
    ].join('\n');
    try {
      const ans = await ask([{ role: 'system', content: 'You read software documentation precisely. Output strictly valid JSON.' }, { role: 'user', content: prompt }],
        (d) => d && Array.isArray(d.items));
      stats.calls++;
      for (const a of ans.items || []) {
        const r = part[Number(a.n) - 1];
        if (!r) continue;
        const c = a.cost || {};
        // Dec 9: the quote must carry the VALUE too ("free" needs free/no cost words, not a licence line or the
        // post's own promise; valueEvidence.js). A licence-only tool still gets "free" from the licence rule below.
        const cs = c.value && c.value !== NF && backsValue('cost', c.value, c.quote, r.promise) ? checkQuote(r, c.quote, COST_WORDS) : null;
        if (cs) r.out.cost = { value: c.value, detail: c.detail || '', source: cs, quote: c.quote };
        const nd = a.needs || {};
        const ns = nd.value && nd.value !== NF ? checkQuote(r, nd.quote, NEEDS_WORDS) : null;
        if (ns) r.out.needs = { value: nd.value, heavy: Boolean(nd.heavy), source: ns, quote: nd.quote };
        // A catch on the promised thing counts only with a paid-only / limit quote found on the page.
        const pc = a.promise_catch || {};
        const ps = !r.promise ? null
          : pc.value === 'paid_only' ? checkQuote(r, pc.quote, PAID_ONLY, true)
          : pc.value !== 'limited' || RATE_ONLY.test(String(pc.quote)) ? null
          // A cap on the whole tool ("free users are blocked after the monthly limit") blocks the promise too;
          // credits used by one feature count only for the promised feature.
          : PAID_ONLY.test(String(pc.quote)) ? checkQuote(r, pc.quote, PAID_ONLY, true)
          : aboutPromise(r.promise, pc.quote) ? checkQuote(r, pc.quote, LIMIT_BLOCK, true) : null;
        if (ps) r.out.promise_catch = { value: pc.value, what: String(pc.what || '').slice(0, 100), source: ps, quote: pc.quote };
      }
    } catch (e) {
      if (/413|too large/i.test(String(e.message)) && part.length > 1) { const h = Math.ceil(part.length / 2); parts.unshift(part.slice(0, h), part.slice(h)); continue; }
      stats.error = e.message;
    }
    }

    for (const r of withText) {
      if (r.out.cost.value === 'needs_paid_key') {
        const doc = r.sources.find((x) => !x.feature && LOCAL_OK.test(x.text));
        if (doc) {
          const m = doc.text.match(LOCAL_OK);
          const at = doc.text.indexOf(m[0]);
          r.out.cost = { value: 'free', detail: 'your own API key, or a free local model', source: doc.url, quote: doc.text.slice(Math.max(0, at - 80), at + 80).trim(), basis: 'code' };
        }
      }
    }

    // Bad news asked again, as a yes/no question (rule 11 B4).
    const doubt = withText.filter((r) => ['paid', 'needs_paid_key'].includes(r.out.cost.value) || r.out.needs.heavy || r.out.promise_catch.value !== NF);
    if (doubt.length) {
      const qs = doubt.map((r, i) => {
        const qList = [];
        if (['paid', 'needs_paid_key'].includes(r.out.cost.value)) qList.push(`q${i + 1}a: Can a normal person use ${r.out.name} without paying anything (no paid plan, no paid API key, no paid account)?`);
        if (r.out.needs.heavy) qList.push(`q${i + 1}b: Can ${r.out.name} run on an ordinary laptop (no large GPU, any common OS)?`);
        if (r.out.promise_catch.value !== NF) qList.push(`q${i + 1}c: Can a normal person get this from ${r.out.name} for free, with no limit that stops them: "${r.promise}"?`);
        return qList.join('\n');
      }).join('\n');
      const prompt2 = ['Answer each question ONLY from the passages. Answer "yes", "no" or "unclear", with an exact quote.', '',
        buildPack(doubt), '', qs, '', 'Respond ONLY with JSON: {"answers":[{"id":"q1a","answer":"no","quote":"exact words"}]}'].join('\n');
      try {
        const ans2 = await ask([{ role: 'system', content: 'You read software documentation precisely. Output strictly valid JSON.' }, { role: 'user', content: prompt2 }],
          (d) => d && Array.isArray(d.answers));
        stats.calls++;
        const by = Object.fromEntries((ans2.answers || []).map((a) => [String(a.id), String(a.answer || '').toLowerCase()]));
        doubt.forEach((r, i) => {
          if (['paid', 'needs_paid_key'].includes(r.out.cost.value) && by[`q${i + 1}a`] !== 'no') r.out.cost = { value: NF, disagreed: r.out.cost.value };
          if (r.out.needs.heavy && by[`q${i + 1}b`] !== 'no') r.out.needs = { ...r.out.needs, heavy: null, disagreed: true };
          if (r.out.promise_catch.value !== NF && by[`q${i + 1}c`] !== 'no') r.out.promise_catch = { value: NF, disagreed: r.out.promise_catch.value };
        });
      } catch (e) {
        // Could not confirm: never keep unconfirmed bad news.
        doubt.forEach((r) => {
          if (['paid', 'needs_paid_key'].includes(r.out.cost.value)) r.out.cost = { value: NF, disagreed: 'unconfirmed' };
          if (r.out.needs.heavy) r.out.needs = { ...r.out.needs, heavy: null };
          if (r.out.promise_catch.value !== NF) r.out.promise_catch = { value: NF, disagreed: 'unconfirmed' };
        });
      }
    }
  }
  // "paid" means "no free use", a negative fact, so it needs ALL the item's pages to agree. The model
  // only saw a few passages; a free plan or free credits anywhere on its own pages make it free_tier
  // (Dec 1: Ashna "Get started for free", Modal "$30 / month free credits", Claude's Free plan were all
  // called paid from a "pay for compute" or credit-pack line).
  for (const r of resolved) {
    // An item that IS a paid plan ("Claude Pro+Max", "Grok Premium") stays paid: the product's free
    // plan is not that plan.
    if (r.out.cost.value !== 'paid' || PLAN_NAME.test(r.out.name)) continue;
    for (const s of r.sources.filter((x) => !x.feature)) {
      const text = String(s.text || '').replace(/\s+/g, ' ');
      const m = text.match(FREE_TIER);
      if (m) { r.out.cost = { value: 'free_tier', detail: 'free plan or free credits; paid plans exist', source: s.url, quote: sentenceAround(text, m.index), basis: 'code', model_said: 'paid' }; break; }
    }
    // Still "paid": its quote must SAY there is no free use (a price per month, "subscription
    // required"). "Pay only for what you use" or a credit pack only shows a paid option exists
    // (Dec 1: all 3 "paid" answers on gate + fresh were such quotes, and all 3 were wrong).
    if (r.out.cost.value === 'paid' && !NO_FREE.test(String(r.out.cost.quote || ''))) r.out.cost = { value: NF, disagreed: 'paid without a no-free quote', model_quote: r.out.cost.quote };
  }
  // An OSI open-source license shows the SOFTWARE is free when the docs name no paid plan or paid key.
  // Dec 9 (user's rule): shown as its own value "open_source", not "free": using it may still need a paid
  // API key or a strong computer (grounding audit: 9/9 licence-based "free" values were graded unproven).
  for (const r of resolved) {
    if (r.out.cost.value === NF && !r.out.cost.disagreed && OSI.test(String(r.out.license))) {
      r.out.cost = { value: 'open_source', detail: `free, open-source software (${r.out.license}); running it may need a paid API key or your own model - not found which`, source: r.out.repo || r.out.official_link, quote: 'license ' + r.out.license, basis: 'license' };
    }
  }
  stats.searches = ctx.searches;
  return { items: resolved.map((r) => r.out), stats, ownPages: resolved.flatMap((r) => r.ownPages || []) };
};
