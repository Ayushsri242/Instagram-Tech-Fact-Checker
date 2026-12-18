// Opportunity card fields (step 4: CARD_DESIGN.md 4.2 and 11 B). Not wired into the app yet.
//
// Sources are the platform's OWN pages only: its front page and one fixed search
// restricted to its domain (pay, requirements, FAQ). One model call reads every
// field of every item and must quote the page; code checks each quote (on the
// page, right kind of fact) and parses pay figures out of the quote itself.
// Bad news (closed, not open to India, not cash, a fee) is asked again as a
// yes/no question; if the answers disagree the field is not_found.
// red_flags needs strong sources (regulator, news) and is not filled yet.
import { readPage, checkTrustpilot } from './verifiers';
import { brandOk, cleanSlot, findByClues, nameOnPage } from './card';
import { backsValue } from './valueEvidence';

const NF = 'not_found';
const EARNING_TYPES = new Set(['gig', 'gig_list', 'opportunity', 'income_claim']);
const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9$₹€£]+/g, ' ').trim();
const host = (u) => ((String(u || '').match(/^(?:https?:\/\/)?([^/?#\s]+)/i) || [])[1] || '').replace(/^www\./, '');
// Dec 3: resolve a named offer by role/title, not by overlapping generic job words.
const matchesListingTitle = (listing, row) => {
  const title = norm(listing);
  const path = String(row.url || '').replace(/^https?:\/\/[^/]+/i, '').split(/[?#]/)[0];
  const titles = String(row.title || '').split(/\s+[-–—|]\s+|\|/);
  if (!title) return false;
  if ([...titles, ...path.split('/')].some((value) => norm(value) === title)) return true;
  // Dec 4: a page title that holds EVERY word of a 2+ word listing name is that listing
  // ("Fellows Program" in "Anthropic Fellows Program, The Anthropic Institute ... at Anthropic").
  // The exact-only match dropped real listing pages and their India / open-now / hours facts.
  const words = title.split(' ').filter((w) => w.length >= 4);
  const have = new Set(norm(row.title).split(' '));
  return words.length >= 2 && words.every((w) => have.has(w));
};
const editDistance = (a, b) => {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 2) return 9;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
};
const GENERIC_WORDS = new Set(['professionals', 'professional', 'experts', 'expert', 'engineers', 'engineer', 'consumers', 'leaders', 'evaluators', 'specialists', 'analysts', 'writers', 'testers', 'interview', 'interviews', 'paid', 'projects', 'project', 'smb', 'hr', 'us', 'phds', 'masters', 'master', 'chemistry', 'fashion', 'luxury', 'policy', 'finance', 'investment', 'platform', 'platforms', 'app', 'apps', 'website', 'websites', 'site', 'sites', 'tool', 'tools', 'job', 'jobs', 'work', 'remote', 'online', 'transcription', 'survey', 'surveys', 'ai', 'data', 'training', 'model', 'models', 'earning', 'money', 'side', 'hustle', 'company', 'service', 'portal', 'freelance', 'freelancing', 'voice', 'recording', 'testing', 'tester', 'review', 'reviews', 'the', 'a', 'an', 'and', 'of', 'for']);
// Dec 4: an opportunity's own page talks about what it offers in these words, not "earn"
// (Amgen Scholars stipend, Young India Fellowship, a company's job opening).
const OPP_WORDS = /\b(?:stipends?|scholarships?|fellowships?|internships?|salary|vacanc(?:y|ies)|careers?|openings?|prizes?|awards?|grants?|eligib\w*)\b/i;
const earnsFor = (type, text) => EARN_WORDS.test(text) || (type === 'opportunity' && OPP_WORDS.test(text));
// Name words that must appear in a search result: years never do ("2027"), and a word may lose
// one last letter (Indian -> IndiaAI, Scholars -> Scholar).
const nameWordIn = (hay, w) => hay.includes(w) || (w.length >= 5 && hay.includes(w.slice(0, -1)));
const NOT_OFFICIAL = /reddit|youtube|medium\.com|linkedin|instagram|facebook|twitter|x\.com|quora|glassdoor|indeed|trustpilot|wikipedia|blog/i;

const KIND = {
  open_now: /open|clos|waitlist|wait list|hiring|apply|application|position|join|ended|full|paus|accepting|available|sign ?up|get started|register|create (?:an|your) account|start earning/i,
  pay: /\d/,
  pays_in: /cash|paypal|point|gift|card|voucher|coin|reward|product|bank|payment|paid|money|usd|\$|₹|€|£/i,
  who_can_join: /countr|india|worldwide|global|anywhere|age|\b1[68]\b|years|resident|located|eligib|united states|\bus\b|\buk\b|canada|anyone|native|speak|fluent|citizen|who (?:should|can) apply|who is eligible|you must|must (?:have|be)\b|qualif|open to/i, // Dec 12 (O2): eligibility phrasings (Claude OSS "Who should apply", Fellows "you must have work authorization")
  cost_to_join: /free|fee|cost|charge|pay|₹|\$|registration|no cost/i,
  payout: /paypal|payoneer|bank|upi|wire|transfer|minimum|withdraw|payout|payment|threshold|gift card/i,
  deadline: /\d|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec/i,
};
const FIELDS = Object.keys(KIND);
const PAY_WORDS = /\bearn\w*|\bpay(?!out)\w*|\bpaid\b|incentive|reward|stipend|compensat\w*|salary|wage/i;
const LINK_TEXT = /https?:\/\/|www\.|\.(?:com|org|net|in|io|co|edu|gov)\/[\w-]/i;
// A sentence with its link text removed (URLs, "site.com/path-words").
const plainText = (s) => String(s || '').replace(/\S*(?:https?:\/\/|www\.)\S*/gi, ' ').replace(/\S*\.(?:com|org|net|in|io|co|edu|gov)\/\S*/gi, ' ');
const ELIGIBLE_WORD = /eligib|open to|\bapply\b|applicants?|applications?|countr|resid|located|citizen|national|worldwide|anywhere|international|authori[sz]ation|must|only|from any|based in|accept|welcome|living/i;
const COUNTRY_WORDS = /india|worldwide|global|any country|all countries|anywhere|countr|international|united states|\bus\b|\buk\b|canada|resident|located|work authori[sz]ation/i;
// User content (forums, community threads) is a review, never an official fact (Zazzle forum post).
const USER_PAGE = /community\.|forum|\/t\/|\/discuss|\/questions?\/|reddit\.com|quora\.com/i;
// A searched site for an earning platform must talk about earning ("Reps App" found a different app).
// Whole words only: "earn" inside "learns" and "cash flow" let a healthcare site (axora.ai) pass.
const EARN_WORDS = /\bearn\w*|\bget paid\b|\bpaid\b|\bpayouts?\b|\brewards?\b|\bcash\b(?! ?flow)|\bmoney\b|\bincome\b|\bcreators?\b|\bgigs?\b|\btasks?\b|\bprizes?\b|\bcontests?\b|\bfreelanc\w*|\bcontributors?\b|\bhiring\b|\bjobs?\b/i;
// What clients or customers pay the platform is not worker pay (Scribie, OpenTrain's contract fee).
const CLIENT_SIDE = /client|customer|for business|businesses|enterprise|hire (?:an?|top|our)|hiring cost|pricing|price per|contract initiation|you will pay|per seat|subscription|plans? start|talent fee|platform fee|median \$/i;

// Pay figures parsed by code from the quote: "$15 - $40 per hour" -> 15, 40, USD, hour.
// Only figures next to a currency sign or word: "$12 for 30 messages" is 12, not 30.
const MONEY_NUM = /(?:[$₹€£]|\b(?:usd|inr|eur|gbp|rs\.?)\s?)\s?(\d[\d,]*(?:\.\d+)?)\s*(k|lakhs?)?\b|(\d[\d,]*(?:\.\d+)?)\s*(k|lakhs?)?\s*(?:usd|inr|eur|gbp|dollars?|rupees|euros?)\b/gi;
const curOf = (s) => (/₹|\brs\.?\s?\d|\binr\b|rupee/i.test(s) ? 'INR' : /€|\beur/i.test(s) ? 'EUR' : /£|\bgbp/i.test(s) ? 'GBP' : /\$|usd|dollar/i.test(s) ? 'USD' : null);
const WORD_NUM = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
const parsePayClause = (clause) => {
  // Dec 4: a range whose top is below its bottom is an OCR cut ("$60-$1" from "$60-$180"):
  // keep the first figure only, so a garbled screen figure is never read as a pay promise.
  const q = String(clause || '').replace(/([$₹€£]\s?(\d[\d,]*(?:\.\d+)?))\s*[-–]\s*[$₹€£]?\s?(\d[\d,]*(?:\.\d+)?)(?!\s*(?:k\b|lakh|\d))/gi,
    (all, first, a, b) => (parseFloat(b.replace(/,/g, '')) < parseFloat(a.replace(/,/g, '')) ? first : all))
    // Dec 18 (DgfKPDhD8V1): "$40-120/hr" was read as $40-$40 (only figures next to a sign count), so the post's
    // "over $100" looked 2x above the official top -> honest post MISLEADING. The range's second figure takes
    // the first one's sign: "$40-$120/hr".
    .replace(/([$₹€£])(\s?\d[\d,]*(?:\.\d+)?\s*[-–]\s*)(\d[\d,]*(?:\.\d+)?)(?!\s*(?:k\b|lakh|\d|[.,]\d))/g, '$1$2$1$3');
  // Dec 12: one amount listed in several currencies ("4,615 USD / 3,440 GBP / 6,470 CAD / 4,110 EUR") was read
  // as EUR 6,470 (currency = first one found anywhere, max = biggest number). Each figure now has its own
  // currency and only figures in the first figure's currency are kept.
  const figs = [...q.matchAll(MONEY_NUM)].map((m) => {
    const v = parseFloat(String(m[1] || m[3]).replace(/,/g, ''));
    const mult = m[2] || m[4] || '';
    return { v: /lakh/i.test(mult) ? v * 100000 : /k/i.test(mult) ? v * 1000 : v, cur: curOf(m[0]) };
  }).filter((x) => x.v > 0 && x.v < 10000000);
  if (!figs.length) return null;
  const cur0 = figs[0].cur || curOf(q);
  const nums = figs.filter((x) => !x.cur || !cur0 || x.cur === cur0).map((x) => x.v);
  const adverb = (q.match(/\b(hourly|weekly|monthly|daily|yearly|annual)\b/i) || [])[1];
  const unit = (q.match(/(?:per|\/|an?|each)\s*(?:[a-z]+\s)?(hour|hr|task|study|session|survey|test|review|minute|min|day|week|month|year|project|submission|participant|audio hour)/i) || [])[1] || null;
  const fromAdverb = adverb && { hourly: 'hour', weekly: 'week', monthly: 'month', daily: 'day', yearly: 'year', annual: 'year' }[adverb.toLowerCase()];
  const out = { min: Math.min(...nums), max: Math.max(...nums), currency: cur0, unit: unit ? unit.replace(/^hr$/i, 'hour').replace(/^min$/i, 'minute').toLowerCase() : fromAdverb || null };
  // Dec 12: a total for a stated duration ("$73,000 in four months", "₹50,000 for 8 weeks") is kept as a total
  // with its length in weeks, so it can be compared with a weekly/monthly official figure.
  const dur = !out.unit && q.match(/\b(?:in|for|over)\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(weeks?|months?|years?)\b/i);
  if (dur) {
    const n = Number(dur[1]) || WORD_NUM[dur[1].toLowerCase()];
    out.unit = 'total';
    out.weeks = n * ({ w: 1, m: 52 / 12, y: 52 }[dur[2][0].toLowerCase()]);
  }
  return out;
};
// Dec 12 (fresh reel Df8MGLvpeDE): "$73,000 in four months; Weekly stipend of 4,615 USD" was read as ONE range
// $4,615-$73,000 PER WEEK (biggest figure + the only unit word) -> "more than 2x above" -> honest post MISLEADING.
// Each clause (split at ; | new line - the reader joins pay figures with "; ") is now read on its own. Clauses
// with the same unit (or none) merge as before; otherwise the first clause with a unit is the answer and every
// clause is in `parts`, so the verdict can compare the one in the official unit.
export const parsePay = (quote) => {
  const all = String(quote || '').split(/[;|\n]+/).map(parsePayClause).filter(Boolean);
  if (!all.length) return null;
  // Clauses in another currency than the first are the same pay restated ("$0.30; ...; RS 0,75" was read as
  // ₹0.10-75 for every clause); offline Dec 12: 2 of 67 saved pay texts.
  const cur0 = (all.find((p) => p.currency) || {}).currency;
  const parts = all.filter((p) => !p.currency || !cur0 || p.currency === cur0);
  const units = new Set(parts.map((p) => p.unit).filter(Boolean));
  if (units.size <= 1 && !parts.some((p) => p.unit === 'total')) {
    return { min: Math.min(...parts.map((p) => p.min)), max: Math.max(...parts.map((p) => p.max)), currency: cur0 || null, unit: [...units][0] || null };
  }
  const main = parts.find((p) => p.unit && p.unit !== 'total') || parts[0];
  return { ...main, parts };
};
// Dec 12: the post's figure in the official figure's unit, if any clause gives it (directly, or as a total
// over a stated duration converted to per week / per month). null = not comparable, nothing is decided.
export const payInUnit = (claim, unit) => {
  if (!claim || !unit) return null;
  const u = (x) => String(x || '').toLowerCase().replace(/^audio /, '').replace(/s$/, '').replace(/^hr$/, 'hour');
  const all = claim.parts || [claim];
  const same = all.filter((p) => p.unit && u(p.unit) === u(unit));
  if (same.length) return { ...same[0], max: Math.max(...same.map((p) => p.max)) };
  // Dec 16: per-minute and per-hour figures convert ("$0.80/min" vs official "$5 to $20 per audio hour" was never compared).
  const perHour = { minute: 60, hour: 1 };
  const timed = perHour[u(unit)] ? all.filter((p) => perHour[u(p.unit)]) : [];
  if (timed.length) {
    const f = (p) => perHour[u(p.unit)] / perHour[u(unit)];
    return { ...timed[0], min: Math.min(...timed.map((p) => p.min * f(p))), max: Math.max(...timed.map((p) => p.max * f(p))), unit: u(unit) };
  }
  const perWeek = { week: 1, month: 52 / 12 }[u(unit)];
  const tot = all.find((p) => p.unit === 'total' && p.weeks > 0);
  return tot && perWeek ? { ...tot, max: (tot.max / tot.weeks) * perWeek, min: (tot.min / tot.weeks) * perWeek, unit: u(unit), fromTotal: true } : null;
};

const passagesFor = (text, k = 4) => {
  const t = String(text || '').replace(/\s+/g, ' ');
  const all = new RegExp(Object.values(KIND).filter((r) => r !== KIND.pay && r !== KIND.deadline).map((r) => r.source).join('|') + '|\\$\\s?\\d|₹\\s?\\d|per hour|/hr', 'gi');
  const chunks = [];
  for (let i = 0; i < t.length && chunks.length < 60; i += 400) chunks.push(t.slice(i, i + 450));
  return chunks.map((c, i) => ({ c, i, n: (c.match(all) || []).length })).filter((x) => x.n > 1)
    .sort((a, b) => b.n - a.n || a.i - b.i).slice(0, k).sort((a, b) => a.i - b.i).map((x) => x.c);
};

// The poster's handle and a site's name match exactly (letters and digits only, as sources.js officialSpec does).
const flatName = (s) => String(s || '').toLowerCase().replace(/^@/, '').replace(/\.[a-z]{2,8}$/i, '').replace(/[^a-z0-9]/g, '');
export const posterSite = (dom, author) => {
  const who = flatName(author);
  const h = host(dom).split('.').slice(-2)[0] || '';
  return who.length >= 4 && flatName(h) === who;
};
const resolveItem = async (item, ctx) => {
  const out = { name: item.name, official_link: NF, exists: NF, red_flags: 'not_checked' };
  for (const f of FIELDS) out[f] = { value: NF };
  item = { ...item, domain: cleanSlot(item.domain), listing: cleanSlot(item.listing) };
  ctx.oppPage = null;
  let dom = host(item.domain);
  // Dec 12 (phone test): the poster's own site is never the opportunity's (sources.js officialSpec rule, Dec 9):
  // @opportunitiesradar's JSPS reel got opportunitiesradar.com as "official site found".
  if (posterSite(dom, ctx.author)) { out.poster_site = dom; dom = ''; }
  // A domain the reader made up from the name ("scnibie.com") that does not load is dropped,
  // so the name search below runs instead.
  if (dom) {
    const probe = await readPage('https://' + dom, 6000);
    // A domain the reader GUESSED (not in the post) that loads but never talks about earning is
    // another company with the same name (Dec 1 fresh: embarko.com is a freight forwarder; the
    // challenge is on embarko.ai). Dropped before the name search, so the search can find the real one.
    const guessed = !String(ctx.ocr || '').toLowerCase().includes(dom.toLowerCase().replace(/^www\./, ''));
    if (!probe || /Target URL returned error \d+/i.test(probe)) dom = '';
    else if (guessed && EARNING_TYPES.has(ctx.type) && !EARN_WORDS.test(probe)) dom = '';
    else ctx.home = { dom, text: probe };
  }
  // A generic income claim ("AI model training jobs") is not a platform, and a name the post never
  // uses is not one either: never guess a site for them (Nov 28: "Transcription Platform" found rev.com).
  const generic = norm(item.name).split(' ').every((w) => GENERIC_WORDS.has(w));
  if (!dom && ctx.search && ctx.searches < ctx.maxSearches && ctx.type !== 'income_claim' && !item.name_unverified && !generic) {
    ctx.searches++;
    const words = norm(item.name).split(' ').filter((w) => w.length >= 3 && !/^(?:19|20)\d\d$/.test(w));
    const rows = await ctx.search([item.name + ' official site']).catch(() => []);
    const hit = (rows || []).find((r) => {
      const hay = norm((r.title || '') + ' ' + (r.url || ''));
      return words.length && words.every((w) => nameWordIn(hay, w)) && !NOT_OFFICIAL.test(r.url || '');
    });
    const k =norm(item.name).replace(/ /g, '');
    // An OCR-misspelt name ("Scnibie") still finds its site: the CLOSEST domain among the result
    // hosts and the domains inside review URLs (trustpilot.com/review/scribie.com), at most 1 letter
    // off for names up to 7 letters, 2 for longer ones (Nov 28: snibe.com is 2 off and a different company).
    if (!hit && k.length >= 5) {
      // Review pages name the real domain in their address; one more fixed search for them.
      const reviews = ctx.searches < ctx.maxSearches ? (ctx.searches++, await ctx.search([item.name + ' reviews trustpilot']).catch(() => [])) : [];
      const cands = [];
      for (const r of [...(rows || []), ...(reviews || [])]) {
        const u = String(r.url || '').toLowerCase();
        if (!NOT_OFFICIAL.test(u)) cands.push(host(u));
        for (const m of u.matchAll(/\/([a-z0-9-]+\.(?:com|ai|io|co|net|org|in|app))(?=[/?#]|$)/g)) cands.push(m[1]);
      }
      const scored = [...new Set(cands)].map((d) => ({ d, e: editDistance(d.split('.')[0], k) })).sort((a, b) => a.e - b.e);
      const limit = k.length <= 7 ? 1 : 2;
      if (scored.length && scored[0].e <= limit && !(scored[1] && scored[1].e === scored[0].e && scored[1].d.split('.')[0] !== scored[0].d.split('.')[0])) dom = scored[0].d;
    } else if (hit) {
      // The brand in the domain, or a homepage that names the platform in full (soundcamps.com for
      // SoundCampaign); a course or profile site that only repeats the name in a title is dropped
      // (Dec 1 backlog: learn.deeplearning.ai for "NVIDIA Deep Learning Institute").
      const h = host(hit.url);
      // Dec 4: an opportunity's own page (embarko.ai/challenge, ashoka.edu.in/yif-admissions) is
      // read and kept: the site's homepage is often about something else.
      const own = ctx.type === 'opportunity' && hit.url.replace(/\/$/, '') !== 'https://' + h
        ? { url: hit.url, text: (await readPage(hit.url, 10000)) || hit.pagePreview || '' } : null;
      if (brandOk(h, item.name, GENERIC_WORDS)) { dom = h; ctx.oppPage = own; }
      else {
        const pg = await readPage('https://' + h, 6000);
        if (pg && nameOnPage(pg, item.name)) { dom = h; ctx.home = { dom: h, text: pg }; ctx.oppPage = own; }
        else if (own && own.text && nameOnPage(own.text, item.name)) { dom = h; ctx.oppPage = own; }
      }
    }
  }
  // Shown but never named (Nov 30 gate: "Playlist Curator Platform", "Freelancing App"): identify
  // it from the post's screen phrases; the site must still talk about earning (check below).
  if (!dom && (item.name_unverified || generic) && ctx.type !== 'income_claim' && ctx.search && ctx.searches < ctx.maxSearches) {
    ctx.searches++;
    const f = await findByClues(item, ctx.ocr, ctx.search, ctx.itemNames);
    if (f) { dom = f.host; out.identified_from_screen = f.hits.slice(0, 4); }
  }
  if (posterSite(dom, ctx.author)) { out.poster_site = dom; dom = ''; }
  const sources = [];
  const searched = dom && dom !== host(item.domain);
  if (dom && dom.includes('.')) {
    const home = ctx.home && ctx.home.dom === dom ? ctx.home.text : await readPage('https://' + dom, 6000);
    const oppText = ctx.oppPage && ctx.oppPage.text;
    if (searched && home && !earnsFor(ctx.type, home) && !(oppText && earnsFor(ctx.type, oppText)) && EARNING_TYPES.has(ctx.type)) dom = '';
  }
  if (dom && dom.includes('.')) {
    const home = ctx.home && ctx.home.dom === dom ? ctx.home.text : await readPage('https://' + dom, 6000);
    if (home && !/Target URL returned error \d+/i.test(home)) {
      out.official_link = 'https://' + dom + '/';
      out.exists = 'yes';
      sources.push({ url: out.official_link, text: home });
    }
    if (ctx.oppPage && ctx.oppPage.text && host(ctx.oppPage.url) === dom) {
      sources.push({ url: ctx.oppPage.url, text: ctx.oppPage.text });
      if (out.exists === NF) { out.exists = 'yes'; out.official_link = ctx.oppPage.url; }
    }
    // The post's specific listing first: its own page decides pay, open_now and who can join
    // (Nov 28: DataForce's generic search returned another project's $468 pay).
    if (item.listing && ctx.search && ctx.searches < ctx.maxSearches) {
      ctx.searches++;
      const rows = await ctx.search([item.listing + ' ||exa:domains=' + dom]).catch(() => []);
      const hit = (rows || []).find((x) => {
        const h = host(x.url);
        return (h === dom || h.endsWith('.' + dom)) && matchesListingTitle(item.listing, x);
      });
      if (hit) {
        // The full page: search previews stop at 2,500 characters, before the pay section.
        const full = await readPage(hit.url, 10000);
        const text = full && full.length > (hit.pagePreview || '').length ? full : hit.pagePreview;
        if (text) { sources.unshift({ url: hit.url, text, listing: true }); out.listing_page = hit.url; }
      }
    }
    // Two fixed searches on the platform's own domain (same words every run, so the cache hits;
    // the first is the old money flow's official query).
    for (const q of [' official pay rate jobs apply', ' FAQ who can join countries payment methods minimum withdrawal']) {
      if (!ctx.search || ctx.searches >= ctx.maxSearches) break;
      ctx.searches++;
      const rows = await ctx.search([item.name + q + ' ||exa:domains=' + dom]).catch(() => []);
      const own = (rows || []).filter((x) => host(x.url).endsWith(dom.split('.').slice(-2).join('.')) && !sources.some((s) => s.url === x.url));
      for (const r of own.slice(0, 3)) {
        const text = r.pagePreview && r.pagePreview.length > 400 ? r.pagePreview : await readPage(r.url, 6000);
        if (text) sources.push({ url: r.url, text });
      }
    }
    if (sources.length && out.exists === NF) { out.exists = 'yes'; out.official_link = 'https://' + dom + '/'; }
  }
  // Dec 12 (O1 b): the program's own pages the main flow already fetched come first. A site without the
  // program's name in its host (an aggregator the post printed) is not official once such a page is found.
  const prog = ctx.type === 'opportunity' ? programPages(item.name, ctx.fetched).filter((p) => !sources.some((s) => urlKey(s.url) === urlKey(p.url))) : [];
  if (prog.length) {
    const notOwn = dom && !nameInHost(dom, item.name) && !isJobBoard(dom);
    if (notOwn) sources.length = 0;
    // Dec 12 (O2): the top program page is read in full once - search rows stop at ~2,500 characters, before
    // the eligibility / location lines (Fellows "located in US, UK or Canada" at ~7,900 of 13,900).
    if (prog[0].text.length < 6000) {
      const full = await readPage(prog[0].url, 10000).catch(() => null);
      if (full && !/Target URL returned error \d+/i.test(full) && full.length > prog[0].text.length) { prog[0].text = full; out.program_read = true; }
    }
    sources.unshift(...prog.map((p) => ({ ...p, program: true })));
    out.program_pages = prog.map((p) => p.url);
    if (notOwn || out.official_link === NF || /^https?:\/\/[^/]+\/?$/.test(out.official_link)) { out.official_link = prog[0].url; out.exists = 'yes'; }
  }
  // With the post's own listing found, the site's OTHER listings (same path, another project) are dropped.
  if (out.listing_page) {
    const prefix = out.listing_page.replace(/\/[^/]*\/?$/, '/');
    for (let k = sources.length - 1; k >= 0; k--) {
      if (!sources[k].listing && sources[k].url.startsWith(prefix) && sources[k].url !== out.listing_page) sources.splice(k, 1);
    }
  }
  // Dec 4: the opportunity's own page can also be its listing (embarko.ai/challenge); read it once.
  for (let k = sources.length - 1; k >= 0; k--) {
    if (sources.findIndex((x) => x.url === sources[k].url) < k) sources.splice(k, 1);
  }
  // Pages from an older year than the newest one found (a 2024 program page next to the 2026 one)
  // and user content pages are not sources of facts.
  const yearOf = (u) => Math.max(0, ...((String(u).match(/(?:^|[^\d])(20[12]\d)(?=[^\d]|$)/g) || []).map((y) => Number(y.replace(/\D/g, '')))));
  const newest = Math.max(0, ...sources.map((x) => yearOf(x.url)));
  for (let k = sources.length - 1; k >= 0; k--) {
    const y = yearOf(sources[k].url);
    if ((y && newest && y < newest) || USER_PAGE.test(sources[k].url)) sources.splice(k, 1);
  }
  out.sources_read = sources.map((x) => x.url + ' (' + x.text.length + ')');
  // What users say (CARD_PLAN step 3): review pages, read by code. Never stated as official fact.
  out.users = await usersSay(item, dom, ctx);
  return { out, sources, listing: item.listing || null };
};

// ---- What users say -------------------------------------------------------------------------
const REVIEW_SKIP = /duckduckgo|bing\.com\/search|google\.[a-z.]+\/search|youtube\.com|instagram\.com|facebook\.com|tiktok\.com/i;
const EARN_SENT = /\b(?:earn(?:ed|ing|s)?|make|made|making|paid|get paid|got paid|cash(?:ed)? out|income|pays?|payout)\b/i;
const EXPERIENCE = /\b(?:i|i've|i'm|my|we|most|typical(?:ly)?|average(?:d|s)?|on average|realistic(?:ally)?|users? (?:report|earn|make)|members (?:earn|make)|people (?:earn|make)|expect|usually|in my experience)\b/i;
const NOT_A_REPORT = /\b(?:claims?|claimed|like some|minimum|threshold|cash ?out at|million|billion|has paid|paid out over|up to|as much as|potential(?:ly)?|could earn|can earn up)\b/i;
const PROBLEM = /\b(?:never (?:got|been|received?) paid|not (?:been )?paid|didn'?t (?:get|receive) (?:my )?pay(?:ment)?|haven'?t (?:been|got) paid|payments? (?:is |are |was |were )?(?:late|delayed|pending|missing|on hold)|withdrawal (?:problems?|issues?|pending|denied|rejected)|account (?:was |got )?(?:banned|closed|suspended|deactivated)|scam(?:med)?)\b/i;
const COMPETE = /\b(?:wait ?list(?:ed)?|no (?:tasks|surveys|work|projects|studies) (?:available|left)|few (?:tasks|surveys|projects|studies)|hard to (?:get|qualify|find work)|disqualif\w+|screened out|rarely (?:get|qualify)|dry spells?|not enough (?:work|tasks))\b/i;
const PER_DAY = { day: 1, week: 1 / 7, month: 1 / 30, year: 1 / 365 };
const sentencesOf = (t) => String(t || '').replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/).filter((x) => x.length > 15 && x.length < 400);

const usersSay = async (item, dom, ctx) => {
  const users = { trustpilot: null, pay: null, problems: null, competition: null, sources: [] };
  const generic = norm(item.name).split(' ').every((w) => GENERIC_WORDS.has(w));
  if (!ctx.search || generic || item.name_unverified) return users;
  const own = dom ? dom.split('.').slice(-2).join('.') : null;
  const rows = [];
  for (const q of [' reviews trustpilot', ' how much can you really earn reddit']) {
    if (ctx.searches >= ctx.maxSearches) break;
    ctx.searches++;
    for (const r of (await ctx.search([item.name + q]).catch(() => [])) || []) {
      if (!r || !r.url || REVIEW_SKIP.test(r.url) || (own && host(r.url).endsWith(own))) continue;
      // The page must be about THIS platform: its name (or domain) in the title or text.
      const hay = norm((r.title || '') + ' ' + (r.pagePreview || '').slice(0, 800));
      const nameK = norm(item.name).split(' ').filter((w) => w.length >= 3 && !GENERIC_WORDS.has(w));
      if (!nameK.length || !nameK.every((w) => hay.includes(w))) continue;
      if (!rows.some((x) => x.url === r.url)) rows.push(r);
    }
  }
  // The post's link vs the real site: when review results keep naming a domain 1-2 letters off the
  // printed one (inboxdollar.com -> inboxdollars.com), the post's link is probably not the real site.
  if (dom) {
    const label = dom.split('.')[0];
    const tally = {};
    for (const r of rows) {
      const u = String(r.url || '').toLowerCase();
      for (const d of [host(u), ...[...u.matchAll(/\/((?:www\.)?[a-z0-9-]+\.(?:com|ai|io|co|net|org|in|app))(?=[/?#]|$)/g)].map((m) => m[1].replace(/^www\./, ''))]) {
        const l = d.split('.')[0];
        if (l !== label && l.length >= 4 && editDistance(l, label) <= 2) tally[d] = (tally[d] || 0) + 1;
      }
    }
    const [real, n] = Object.entries(tally).sort((a, b) => b[1] - a[1])[0] || [];
    if (real && n >= 2) users.post_link = { printed: dom, likely_real: real, mentions: n };
  }
  // Trustpilot: the existing check reads score, review count and Trustpilot's own warning.
  const tp = rows.find((r) => /trustpilot\.com\/review\//i.test(r.url) && (!own || r.url.toLowerCase().includes(own)));
  if (tp) {
    const got = await checkTrustpilot(tp.url, item.name).catch(() => []);
    const s = (got[0] && got[0].snippet) || '';
    const score = (s.match(/TrustScore ([0-9.]+)/) || [])[1];
    users.trustpilot = { score: score ? Number(score) : null, reviews: (s.match(/from ([\d,.]+k?) reviews/) || [])[1] || null,
      warning: /TRUSTPILOT WARNING/.test(s), source: tp.url };
  }
  // The platform's own pages are not reviews, also when the post printed a misspelt domain
  // (inboxdollar.com printed, inboxdollars.com/blog read as a "review").
  const nameKey = norm(item.name).replace(/ /g, '').replace(/(com|ai|io|co|net|org|in)$/, '');
  const ownish = (u) => { const l = host(u).split('.').slice(-2)[0] || ''; return (dom && editDistance(l, dom.split('.')[0]) <= 2) || (nameKey.length >= 4 && editDistance(l, nameKey) <= 2); };
  const pages = rows.filter((r) => !ownish(r.url)).slice(0, 8).map((r) => ({ url: r.url, text: r.pagePreview || r.snippet || '' })).filter((p) => p.text.length > 80);
  users.sources = pages.map((p) => p.url);
  // Earnings users report: only experience sentences ("I made", "most users earn", "typically",
  // "realistically"); never questions, quoted claims, minimums, company totals or salary tables.
  // Kept only when 2+ pages roughly agree (within 3x); shown in the unit reviewers use.
  const reports = [];
  for (const p of pages) {
    if (/glassdoor|indeed|salary|payscale|ziprecruiter/i.test(p.url)) continue;
    for (const sent of sentencesOf(p.text)) {
      if (!EARN_SENT.test(sent) || !EXPERIENCE.test(sent) || NOT_A_REPORT.test(sent) || /\?\s*$/.test(sent)) continue;
      const pay = parsePay(sent);
      if (!pay || !pay.unit) continue;
      const usd = (v) => v * ({ USD: 1, INR: 1 / 85, EUR: 1.08, GBP: 1.27 }[pay.currency || 'USD'] || 1);
      const perDay = PER_DAY[pay.unit];
      reports.push({ url: p.url, quote: sent.slice(0, 220), unit: pay.unit, kind: perDay ? 'time' : pay.unit,
        low: usd(pay.min), high: usd(pay.max), perDayHigh: perDay ? usd(pay.max) * perDay : null });
    }
  }
  const byKind = {};
  for (const r of reports) (byKind[r.kind] = byKind[r.kind] || []).push(r);
  let best = null;
  for (const [kind, rs] of Object.entries(byKind)) {
    const val = (r) => (kind === 'time' ? r.perDayHigh : r.high);
    // The largest group of reports from 2+ pages whose values are within 3x of each other.
    for (const anchor of rs) {
      const group = rs.filter((r) => val(r) <= val(anchor) * 3 && val(r) >= val(anchor) / 3);
      const pagesN = new Set(group.map((r) => r.url)).size;
      // 2+ pages that agree: one page alone showed false figures (Gumroad $19-$50,000 a month).
      if (pagesN >= 2 && (!best || pagesN > best.pages || (pagesN === best.pages && group.length > best.group.length))) best = { kind, group, pages: pagesN };
    }
  }
  if (best) {
    const units = {};
    for (const r of best.group) units[r.unit] = (units[r.unit] || 0) + 1;
    const shown = Object.entries(units).sort((a, b) => b[1] - a[1])[0][0];
    const inShown = best.group.filter((r) => r.unit === shown);
    const perDays = best.group.map((r) => r.perDayHigh).filter((v) => v != null).sort((a, b) => a - b);
    users.pay = { unit: shown, low_usd: Math.min(...inShown.map((r) => r.low)), high_usd: Math.max(...inShown.map((r) => r.high)),
      per_day_usd: perDays.length ? Math.round(perDays[Math.floor(perDays.length / 2)] * 100) / 100 : null,
      median_usd: (() => { const v = best.group.map((r) => (best.kind === 'time' ? r.perDayHigh : r.high)).sort((a, b) => a - b); return Math.round(v[Math.floor(v.length / 2)] * 100) / 100; })(),
      basis: best.kind === 'time' ? 'day' : best.kind, pages: best.pages, quotes: best.group.slice(0, 3).map((x) => ({ quote: x.quote, source: x.url })) };
  }
  const count = (re) => {
    const hits = pages.flatMap((p) => sentencesOf(p.text).filter((x) => re.test(x)).map((x) => ({ quote: x.slice(0, 220), source: p.url })));
    return hits.length ? { mentions: hits.length, pages: new Set(hits.map((h) => h.source)).size, example: hits[0] } : null;
  };
  users.problems = count(PROBLEM);
  users.competition = count(COMPETE);
  return users;
};

// Backup model (Nov 29): when the card's model call fell back to qwen, only the facts code read
// itself are kept. qwen said "open" for 3 closed platforms and gave 2 more wrong pay figures on the
// unseen reels, while code-read fields were equally right on both models.
export const keepCodeFieldsOnly = (filled) => {
  for (const o of (filled && filled.items) || []) {
    for (const f of ['open_now', 'pay', 'pays_in', 'who_can_join', 'cost_to_join', 'payout', 'deadline']) {
      if (o[f] && o[f].value !== NF && o[f].basis !== 'code') o[f] = { value: NF, dropped: 'backup model' };
    }
    o.backup_model = true;
    o.should_register = registerSummary(o);
  }
  return filled;
};

// "Should I register?": a plain summary built by code from the card, every part with a source.
export const registerSummary = (o) => {
  const parts = [];
  const u = o.users || {};
  parts.push(u.post_link ? 'Check the link: the post prints ' + u.post_link.printed + ', reviews point to ' + u.post_link.likely_real : o.exists === 'yes' ? 'Official site found' : 'No official site found');
  if (u.trustpilot && u.trustpilot.score) parts.push(`Trustpilot ${u.trustpilot.score}/5${u.trustpilot.reviews ? ' from ' + u.trustpilot.reviews + ' reviews' : ''}${u.trustpilot.warning ? ' (Trustpilot warning on this company)' : ''}`);
  if (o.open_now && o.open_now.value !== NF) parts.push(`hiring: ${o.open_now.value}`);
  if (o.who_can_join && o.who_can_join.india && o.who_can_join.india !== NF) parts.push(`open to India: ${o.who_can_join.india}`);
  if (u.pay) parts.push(`users report about $${u.pay.low_usd}-$${u.pay.high_usd} per ${u.pay.unit} (${u.pay.pages} review pages)`);
  if (u.problems) parts.push(`${u.problems.pages} review pages mention payment or account problems`);
  if (u.competition) parts.push('users mention waitlists or few tasks');
  if (o.cost_to_join && o.cost_to_join.value !== NF) parts.push(`joining: ${o.cost_to_join.value}`);
  return parts.join('; ') + '.';
};

// Passage words per field: each field gets its own best chunks from ALL of an item's pages,
// so the front page cannot take every seat (Nov 28: UserTesting's payment FAQ was cut off).
const PICK = {
  pay: /\$\s?\d|₹\s?\d|€\s?\d|£\s?\d|\d+\s?(?:usd|inr|dollars?|rupees)|per (?:hour|task|test|study|minute|session)|\/\s?h(?:ou)?r|\bearn(?:s|ed|ings?)?\b|compensation|incentive|\brates?\b|stipend|salary|salaries|\bwages?\b/gi, // Dec 12 (O2): word edges ("learning", "generate" outscored the stipend line on full pages)
  who_can_join: /countr|india|eligib|located|resident|\bage\b|\b18\b|worldwide|anywhere|requirement|native|fluent|who (?:should|can) apply|who is eligible|you must|must (?:have|be)\b|qualif|open to/gi,
  payout: /paypal|payoneer|bank|withdraw|minimum|payout|threshold|transfer|\bupi\b|gift card/gi,
  pays_in: /cash|paypal|points?|gift|reward|voucher|coins?|paid in/gi,
  open_now: /hiring|apply|application|open|closed|waitlist|accepting|join now|sign up/gi,
  cost_to_join: /free|fee|charge|never ask you to pay|cost to join/gi,
  deadline: /deadline|last date|until|closes on|apply by/gi,
};
// Dec 12 (OPPORTUNITY_PLAN O1 b): the program's OWN page among rows the main flow already fetched (no new
// call). The page names the program (>= 60% of its distinctive name words, at least 2, in title + path) and
// belongs to it (a distinctive name word in the host, or a job board with a name word in the path). Category
// words (fellowship, scholar, intern...) name the KIND of program, never who runs it. Job-board listings first,
// then deeper paths. Offline (trace/o1b_offline.cjs): program page found for 15/21 opportunity items, first pick
// right on 13/15, no aggregator kept (scholarshipscorner/scholarshiptally -> amgenscholars.com).
const PROG_GENERIC = new Set('program programme the for and of in a an to with by new official india indian scheme initiative opportunity'.split(' '));
const progStem = (w) => w.replace(/ies$/, 'y').replace(/(ing|es|s)$/, '');
const PROG_CAT = new Set('scholar scholarship fellow fellowship intern internship job career recruitment research challenge student academic open source grant award contest hackathon course training school university college visa work hiring'.split(' ').map(progStem));
const JOB_BOARD = /(^|\.)(greenhouse\.io|lever\.co|ashbyhq\.com|myworkdayjobs\.com|workday\.com|smartrecruiters\.com|workable\.com|bamboohr\.com|recruitee\.com|breezy\.hr|jobvite\.com|icims\.com)$/;
const progWords = (s) => [...new Set(String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ')
  .filter((w) => w.length >= 3 && !/^(?:19|20)\d\d$/.test(w) && !PROG_GENERIC.has(w)).map(progStem))];
export const nameInHost = (h, name) => progWords(name).some((w) => w.length >= 4 && !PROG_CAT.has(w) && String(h || '').toLowerCase().replace(/[^a-z0-9]/g, '').includes(w));
export const isJobBoard = (h) => JOB_BOARD.test(host(h));
const urlKey = (u) => String(u || '').replace(/^https?:\/\/(www\.)?/, '').replace(/[#?].*$/, '').replace(/\/$/, '').toLowerCase();
export const programPages = (name, rows, k = 2) => {
  const nw = progWords(name);
  if (!nw.length) return [];
  const need = nw.length >= 2 ? Math.max(2, Math.ceil(nw.length * 0.6)) : 1;
  const byUrl = new Map();
  for (const r of rows || []) {
    if (!r || !r.url) continue;
    let u;
    try { u = new URL(String(r.url).replace(/^https:\/\/r\.jina\.ai\//, '')); } catch (e) { continue; }
    const h = u.hostname.replace(/^www\./, '');
    const text = [r.title, r.snippet, r.pagePreview].filter(Boolean).join('\n');
    const title = r.title || ((String(r.pagePreview || '').match(/^Title:\s*(.+)$/m) || [])[1]) || '';
    const tw = new Set(progWords(title + ' ' + u.pathname.replace(/[-_/]+/g, ' ')));
    if (nw.filter((w) => tw.has(w)).length < need) continue;
    const board = JOB_BOARD.test(h) && nw.some((w) => u.pathname.toLowerCase().includes(w));
    if (!board && !nameInHost(h, name)) continue;
    const key = urlKey(u.href);
    const old = byUrl.get(key);
    if (old) { if (!old.text.includes(text)) old.text += '\n' + text; continue; }
    byUrl.set(key, { url: u.href, text, rank: (board ? 100 : 0) + u.pathname.split('/').filter(Boolean).length });
  }
  return [...byUrl.values()].sort((a, b) => b.rank - a.rank).slice(0, k).map(({ url, text }) => ({ url, text }));
};

const CLIENT_PAGE = /pricing|client-help|for-business|enterprise|\/blog|\/about|careers\/?$|case-stud|\/plans?\b/i;
// Dec 2: Uber, Whop, Whatnot and Etsy job ads leaked employee schedules into gig cards.
// A career URL counts only when the reel supplied it as this item's exact listing.
const EMPLOYEE_JOB_PAGE = /\/(?:careers|career)\/(?:list|jobs?|roles?|search)(?:\/|\?|#|$)|\/(?:careers|career)\/[^/?#]+\/|\/jobs?\/(?:search|roles?|view)(?:\/|\?|#|$)/i;
const chunksOf = (text) => {
  const t = String(text || '').replace(/\s+/g, ' ');
  const out = [];
  for (let i = 0; i < t.length && out.length < 60; i += 400) out.push(t.slice(i, i + 450));
  return out;
};
const pack = (items) => items.map((it, n) => {
  const pool = it.sources.filter((s) => !CLIENT_PAGE.test(s.url)).flatMap((s) => chunksOf(s.text).map((c) => ({ url: s.url, c, listing: s.listing, own: s.listing || s.program })));
  const per = items.length > 3 ? 1 : 2;
  const chosen = [];
  for (const re of Object.values(PICK)) {
    pool.map((x) => ({ ...x, n: (x.c.match(re) || []).length + (x.own ? 2 : 0) })).filter((x) => x.n > (x.own ? 2 : 0))
      .sort((a, b) => b.n - a.n).slice(0, per + 2)
      .filter((x) => !chosen.includes(x)).slice(0, per).forEach((x) => { if (!chosen.some((y) => y.c === x.c)) chosen.push(x); });
  }
  return `### Item ${n + 1}: ${it.out.name}${it.listing ? ' - listing: ' + it.listing : ''}\n` + (chosen.length ? chosen.map((l) => `[${l.listing ? 'LISTING ' : ''}${l.url}] ${l.c}`).join('\n') : '(no source text found)');
}).join('\n\n');

// A quote may join fragments with "..." (the model does): every fragment must be on the same page.
// Dec 12 (O2): a criterion listed under an eligibility heading ("Who should apply: ... 500 or more dependent repos")
// counts for who_can_join when the heading is in the 300 characters before the quote on the same page.
const HEADING_FIELDS = new Set(['who_can_join']);
const headingBefore = new Map(); // quote -> the page text before it, when only its heading carried the topic
const quoteSource = (r, quote, re, field = null) => {
  const own = re.test(String(quote || ''));
  if (!own && !HEADING_FIELDS.has(field)) return null;
  const parts = String(quote).split(/\.{3}|…/).map(norm).filter((x) => x.length >= 4);
  if (!parts.length) return null;
  const s = r.sources.find((x) => {
    const t = norm(x.text);
    if (!parts.every((q) => t.includes(q))) return false;
    if (own) return true;
    const i = t.indexOf(parts[0]);
    return re.test(t.slice(Math.max(0, i - 300), i));
  });
  if (s && HEADING_FIELDS.has(field)) headingBefore.set(quote, (() => { const t = norm(s.text); const i = t.indexOf(parts[0]); return t.slice(Math.max(0, i - 300), i); })());
  return s ? s.url : null;
};

// ---- Fields code reads itself (rule 11 B2): same page, same answer every run ----------------
const CASH_METHODS = /\b(?:paypal|payoneer|bank transfers?|bank accounts?|wire transfers?|direct deposit|wise|upi|airtm|revolut|skrill|stripe)\b/i;
// Dec 8 audit: a method name alone (logo row, disclaimer, a blog about payment apps, a fee note) was read as
// "this platform pays you this way". The sentence must also say money goes TO the worker.
const PAYOUT_CONTEXT = /\b(?:get(?:ting)? paid|paid (?:via|through|by|with|out|to|in)|pay(?:s|ing)? (?:you|workers|contributors|members|out|via|through)|payouts?|withdraw\w*|cash(?:ing)? ?out|redeem\w*|transfer(?:red)? to your|your (?:earnings|balance|account)|receive (?:your )?(?:payment|money|earnings)|payment methods? (?:for|to) (?:workers|contributors|freelancers|you))\b/i;
// "$1 minimum" alone matched fee notes; the amount-first form now needs a payout word too.
const MIN_PAYOUT = /minimum (?:payout|withdrawal|cash ?out|balance|amount|threshold)[^.]{0,40}?(?:[$₹€£]\s?\d[\d,.]*|\d[\d,.]*\s?(?:usd|inr|dollars?|euros?))|(?:[$₹€£]\s?\d[\d,.]*)\s?minimum (?:payout|withdrawal|cash ?out|to (?:withdraw|cash out|redeem))/i;
const POINTS_EARN = /\b(?:earn|collect|get|receive|award(?:ed)?)\b[^.]{0,40}\b(?:points|coins)\b|\b(?:points|coins)\b[^.]{0,30}\b(?:per|for each|for every)\b/i;
const GIFT_ONLY = /\b(?:gift cards?|vouchers?|amazon cards?)\b/i;
const GIFT_PAYOUT = /\b(?:redeem|withdraw|cash ?out|pay(?:s|out)?|rewards?|earn)\b[^.]{0,60}\b(?:gift cards?|vouchers?|amazon cards?)\b|\b(?:gift cards?|vouchers?)\b[^.]{0,40}\b(?:redeem|withdraw|cash ?out|payout|instead of cash)\b/i;
// "Worldwide" counts as open to India only in a sentence about who can join, never in marketing
// (Nov 30 gate, 6 platforms: "Trusted by industry leaders worldwide", "Companies worldwide are
// searching for consumers like you", "offers for worldwide geos", "140+ countries" of brands).
const ELIGIBLE = /\b(?:join|sign ?up|register|apply|eligib\w*|open to|available (?:to|in)|accept\w*|welcome|participa\w*|contributors?|members?|workers?|freelancers?|testers?|panelists?|raters?|annotators?|experts? from|you can|anyone)\b/i;
const MARKETING = /\b(?:compan(?:y|ies)|brands?|customers?|clients?|trusted|industry|leaders|businesses|enterprises?|geos?|offers?|advertis\w*|partners?|demo)\b/i;
const NOT_ALL = /geographic|certain countries|select(?:ed)? countries|supported countries|eligible countries|restrict|some countries|specific countries/i;
const worldOk = (quote) => ELIGIBLE.test(String(quote)) && !MARKETING.test(String(quote)) && !NOT_ALL.test(String(quote));
const WORLDWIDE = /\b(?:worldwide|from around the world|anywhere in the world|any country|all countries|globally|across the globe|in over \d+ countries|from \d+\+? countries)\b/i;
const INDIA_OK = /\bindia\b/i;
const INDIA_NO = /(?:not (?:available|open|accepting)[^.]{0,30}\bindia\b|\bexclud\w*[^.]{0,30}\bindia\b|\bonly (?:open |available )?(?:to|for|in) (?:residents of |people in |participants in )?(?:the )?(?:us|u\.s\.|united states|usa|uk|united kingdom|canada|australia)\b|must (?:reside|live|be located|be a resident) in (?:the )?(?:us|u\.s\.|united states|usa|uk|united kingdom|canada)\b)/i;
// Dec 2: GoFractional, Rev and Userbrain read "Image 13" as age 13.
// Require a word boundary so "age" cannot match inside image/page/stage.
const MIN_AGE = /\b(?:at least|minimum age(?: of| is)?|must be(?: at least)?|aged?|over the age of)\s*(1[3-9]|2[01])\b|\b(1[3-9]|2[01])\s*(?:\+|years? (?:of age )?(?:or|and) (?:older|above|over))/i;
const PRODUCTS = /\b(?:free (?:full-size )?product samples?|product samples?|bzzkits?|free samples? (?:of|from) (?:[\w'-]+,? ){0,3}(?:brands?|products?)|keep the products? (?:you|to) (?:test|try|review))\b/i;
// Blocking requirements (labels: a catch the post leaves out that stops a normal viewer).
// Unpaid qualification tests are normal for this work and are not listed.
export const REQ_CATS = {
  device: /\biphone\s?\d{1,2}\b|\bhead[- ]?mount|\bchest[- ]?mount|\bgopro\b|\bmust (?:own|have) (?:an? )?(?:\w+ ){0,3}(?:phone|smartphone|device|camera|laptop|computer|microphone|headset)\b/i,
  hours: /\b\d{1,2}\+?\s*(?:-\s*\d{1,2}\s*)?(?:hours?|hrs?)\s*(?:per|a|\/|each)\s*week\b|\bfull[- ]time\b|\bnight shifts?\b/i,
  timezone: /\b(?:pst|pdt|est|edt|cst|us time ?zones?|(?:time ?zone|working hours?) overlap|overlap with (?:the )?(?:us|pst|est))\b/i,
  experience: /\b(?:at least|minimum(?: of)?|requires?|required|must have|need)\s+\d{1,2}\+?\s*years? (?:of )?(?:professional |relevant |work |industry )?experience\b|\b(?:bachelor'?s|master'?s|phd|degree) (?:is )?required\b|\brequires? an? (?:bachelor|master|degree)/i,
  restriction: /\bonly (?:pre-?existing|existing|previously sent)\b|\b(?:sent|recorded|created) before (?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\s+\d/i,
};
const FREE_JOIN = /\b(?:free to (?:join|sign up|register|apply)|joining is free|free registration|registration is free|sign(?:ing)? up is free|participation is free|membership[^.]{0,30}\bis free|never (?:ask you to |have to |need to )?pay(?: anything)?(?: to join)?|no (?:registration|sign-?up|joining|membership) fees?|it'?s free to)\b/i;
const FEE_JOIN = /\b(?:registration|joining|sign-?up|membership|onboarding) fee\b[^.]{0,20}?[$₹€£]\s?\d|\bpay\s?[$₹€£]\s?\d[\d,.]*\s?to (?:join|register|start)\b/i;

const sentenceAt = (text, idx) => {
  const t = String(text);
  const start = Math.max(t.lastIndexOf('. ', idx), t.lastIndexOf('? ', idx), t.lastIndexOf('\n', idx)) + 1;
  let end = t.slice(idx).search(/[.?!](?:\s|$)/);
  end = end === -1 ? Math.min(t.length, idx + 200) : idx + end + 1;
  // Dec 8 grounding audit: long "sentences" (menus, markdown) were cut at 260 chars and the matched words
  // fell outside the quote, so the user saw a value its quote does not show. Long ones: a window on the match.
  if (end - start > 260) return t.slice(Math.max(start, idx - 110), Math.min(end, idx + 150)).trim();
  return t.slice(start, end).trim();
};
// Pages about what a buyer pays (checkout, billing) name Stripe/cards too; they are not a worker payout.
const PAYER_SIDE = /\bcheckout\b|\bbilling\b|\binvoic\w*|\bcharges?\b|\bcard on file\b|\bsubscri\w*/i;
const firstHit = (sources, re) => {
  for (const s of sources) {
    const t = String(s.text).replace(/\s+/g, ' ');
    const m = t.match(re);
    if (m && !CLIENT_SIDE.test(sentenceAt(t, m.index))) return { url: s.url, quote: sentenceAt(t, m.index), m };
  }
  return null;
};
const codeFields = (r) => {
  // The listing page first, then the platform's worker pages; client pages never count.
  const src = r.sources.filter((s) => !CLIENT_PAGE.test(s.url));
  const offerSrc = r.listing ? src.filter((s) => s.listing) : src;
  const o = r.out;
  const code = (field, value, hit, extra = {}) => { o[field] = { value, source: hit.url, quote: hit.quote, basis: 'code', ...extra }; };

  // Dec 8 grounding audit (train, 73 reels): 29/45 code payout values and 17/45 pays_in values were not shown
  // by their quote: methods were gathered from ALL pages but one sentence was quoted, a buyer's Stripe checkout
  // counted as payout, "PayPal ... and gift cards" was called cash. Now every value is read from its own quote.
  const cash = firstHit(src.map((s) => ({ ...s, text: String(s.text).replace(/\s+/g, ' ').split(/[.?!]\s+/).filter((x) => PAYOUT_CONTEXT.test(x) && !PAYER_SIDE.test(x)).join('. ') })), CASH_METHODS);
  const gift = firstHit(src, GIFT_PAYOUT);
  if (cash) {
    const methods = [...new Set((cash.quote.match(new RegExp(CASH_METHODS.source, 'gi')) || []).map((x) => x.toLowerCase().replace(/s$/, '')))].slice(0, 5);
    const min = firstHit(src, MIN_PAYOUT);
    const both = min && min.quote !== cash.quote;
    code('payout', methods.join(', ') + (min ? '; minimum: ' + min.m[0].slice(-30) : ''), both ? { ...cash, quote: cash.quote + ' ... ' + min.quote } : cash);
  }
  const points = firstHit(src, POINTS_EARN);
  // Gift cards count only next to payout words (redeem, withdraw, cash out), not anywhere on a page.
  const products = firstHit(src, PRODUCTS);
  const giftInCash = cash && /\bgift ?cards?|vouchers?\b/i.test(cash.quote);
  if (products && !cash) code('pays_in', 'products', products);
  else if (points) code('pays_in', 'points', points);
  else if (giftInCash) code('pays_in', 'mixed', cash);
  else if (cash && gift) code('pays_in', 'mixed', { ...cash, quote: cash.quote + ' ... ' + gift.quote });
  else if (cash) code('pays_in', 'cash', cash);
  else if (gift) code('pays_in', 'gift_cards', gift);

  const no = firstHit(offerSrc, INDIA_NO);
  const india = firstHit(offerSrc, INDIA_OK);
  const world = firstHit(offerSrc, WORLDWIDE);
  // Dec 8 audit: the model's value was kept but the code's quote was attached ("18+" shown with a sentence about
  // focus groups). A kept model value now keeps its own quote; the code only adds the India flag.
  const keep = o.who_can_join.value !== NF;
  const setWho = (value, hit, india) => { if (keep) o.who_can_join = { ...o.who_can_join, india, india_basis: 'code', india_source: hit.url, india_quote: hit.quote }; else code('who_can_join', value, hit, { india }); };
  if (no) setWho(no.quote.slice(0, 80), no, 'no');
  else if (world && worldOk(world.quote)) setWho('worldwide', world, 'yes');
  // India named in a testimonial ('a creator in Germany India') or a country dropdown is not eligibility.
  // Dec 12 (phone test): words inside link text do not count ("...adalat-ai-joins-y-combinator), a privacy-first AI
  // system for India's courts" gave Mozilla "open to India" through "joins").
  else if (india && plainText(india.quote).match(/india/i) && /eligib|join|apply|participa|resident|located|open to|available in/i.test(plainText(india.quote)) && !MARKETING.test(india.quote) && !/select country/i.test(india.quote)) setWho('India', india, 'yes');

  // Requirements from the listing page when there is one (it describes THIS job), else worker pages.
  const reqSrc = r.listing || src.some((x) => x.listing)
    ? src.filter((x) => x.listing)
    : src.filter((x) => !EMPLOYEE_JOB_PAGE.test(x.url));
  o.requirements = [];
  for (const [cat, re] of Object.entries(REQ_CATS)) {
    const h = firstHit(reqSrc, re);
    if (h) o.requirements.push({ category: cat, what: h.m[0], source: h.url, quote: h.quote, basis: 'code' });
  }

  const age = firstHit(offerSrc, MIN_AGE);
  if (age) o.min_age = { value: Number(age.m[1] || age.m[2]), source: age.url, quote: age.quote, basis: 'code' };

  const fee = firstHit(src, FEE_JOIN);
  const free = firstHit(src, FREE_JOIN);
  if (fee) code('cost_to_join', 'fee: ' + fee.m[0], fee);
  else if (free) code('cost_to_join', 'free', free);
};

const SYS = 'You read official platform pages precisely. Output strictly valid JSON.';

export const fillOppCard = async (card, { ask, search, postText = '', fetched = [], author = '' } = {}) => {
  const items = (card && card.items) || [];
  // About 4 searches per item (site, listing, 2 official pages); no fixed cap on the list.
  const ctx = { search, fetched, author, searches: 0, type: card && card.type, ocr: postText, itemNames: items.map((x) => x.name), maxSearches: Math.max(12, items.length * 7) };
  const resolved = [];
  for (const it of items) resolved.push(await resolveItem(it, ctx));
  const stats = { calls: 0 };
  const withText = resolved.filter((r) => r.sources.length);
  if (withText.length && ask) {
    // Every item is checked: big lists go in batches of 6 items per call (the model and the
    // per-minute limits wait as needed).
    for (let c = 0; c < withText.length; c += 6) {
    const part = withText.slice(c, c + 6);
    const prompt = [
      'For each earning platform below, read ONLY the passages given for it (from its own site) and fill these fields. The reader is in INDIA and wants to WORK or take part (worker, freelancer, tester, participant).',
      'Every field is about WORKERS, never about clients or companies that hire: skip client prices, hiring fees, plans and "pricing".',
      'When an item names a specific listing, answer for THAT listing (its page is marked LISTING); other projects on the site do not count for pay or open_now.',
      'open_now: "open" | "waitlist" | "closed" (program ended or applications closed) | "not_found".',
      'pay: the worker pay the page states (NOT what clients pay), copied with its figures and unit, e.g. "$15 - $40 per hour".',
      'pays_in: "cash" (paid by PayPal, bank, Payoneer, Wise or similar) | "points" (points/coins that convert to cash) | "gift_cards" | "products" | "mixed" (cash or gift cards) | "not_found".',
      'who_can_join: eligibility in short words; "india": "yes" (India listed, or worldwide / any country / global) | "no" (India excluded, or only named other countries) | "limited" (some projects or languages only) | "not_found".',
      'cost_to_join: "free" | "fee" (then give the amount) | "not_found".',
      'payout: methods and minimum withdrawal in short words, or "not_found".',
      'deadline: a date, or "not_found".',
      'Every field needs "quote": exact words copied from that item\'s passages. No quote, no answer: {"value":"not_found"}.',
      '',
      pack(part),
      '',
      'Respond ONLY with JSON: {"items":[{"n":1,"open_now":{"value":"open","quote":"..."},"pay":{"value":"$15 - $40 per hour","quote":"..."},"pays_in":{"value":"cash","quote":"..."},"who_can_join":{"value":"worldwide, 18+","india":"yes","quote":"..."},"cost_to_join":{"value":"free","quote":"..."},"payout":{"value":"PayPal, $10 minimum","quote":"..."},"deadline":{"value":"not_found"}}]}',
    ].join('\n');
    try {
      const ans = await ask([{ role: 'system', content: SYS }, { role: 'user', content: prompt }], (d) => d && Array.isArray(d.items));
      stats.calls++;
      for (const a of ans.items || []) {
        const r = part[Number(a.n) - 1];
        if (!r) continue;
        for (const f of FIELDS) {
          const v = a[f] || {};
          if (!v.value || v.value === NF) continue;
          const needsListing = r.listing && ['pay', 'open_now', 'who_can_join', 'deadline'].includes(f);
          const evidence = needsListing ? { sources: r.sources.filter((s) => s.listing) } : r;
          const src = quoteSource(evidence, v.quote, KIND[f], f);
          if (!src) continue;
          // Dec 9: KIND only checks the topic; the quote must carry the VALUE ("open" needs a status line, not
          // "Sign up today"; "free" to join needs no-fee words; valueEvidence.js). Offline on graded model values:
          // train 59% -> 72% grounded, dev (held out) 57% -> 66%; dropped 32 wrong + 5 right (right -> not_found).
          if (!backsValue(f, String(v.value), v.quote) && !(headingBefore.has(v.quote) && backsValue(f, String(v.value), headingBefore.get(v.quote) + ' ' + v.quote))) continue;
          const field = { value: String(v.value), source: src, quote: v.quote };
          // India needs a quote about countries; "Applications are rolling" is not one (Anthropic Fellows).
          // Dec 12 (phone test): a who_can_join quote that is link text ("...ndbench.com/news/...adalat-ai-joins...")
          // is not an eligibility rule (Mozilla got "open to India" from it), and India needs an eligibility word
          // next to the country, not just a country name.
          if (f === 'who_can_join' && LINK_TEXT.test(String(v.quote))) continue;
          if (f === 'who_can_join') field.india = ['yes', 'no', 'limited'].includes(v.india) && COUNTRY_WORDS.test(String(v.quote)) && ELIGIBLE_WORD.test(String(v.quote)) ? v.india : NF;
          // A "yes" without India in the quote needs an eligibility sentence, not marketing.
          if (f === 'who_can_join' && field.india === 'yes' && !/\bindia/i.test(String(v.quote)) && !worldOk(v.quote)) field.india = NF;
          if ((f === 'pay' || f === 'cost_to_join') && CLIENT_SIDE.test(String(v.quote))) continue;
          if (f === 'pay') {
            const p = parsePay(v.quote);
            if (!p) continue; // a pay answer whose quote has no figure is not a pay answer
            // An annual salary on a gig platform is a job AT the company (Whop careers), not gig pay.
            if (['gig', 'gig_list'].includes(ctx.type) && p.max >= 20000 && (!p.unit || p.unit === 'year')) continue;
            // A figure with no unit is pay only when the quote says it is earned, and not a minimum,
            // threshold or affiliate rate (Dec 1: "$542/$4.1K" campaign budget, "$2 is the minimum
            // payout", "Payout: $0.90 / cpa", "India | $80-" were all read as pay).
            if (!p.unit && (!PAY_WORDS.test(String(v.quote)) || /minimum|threshold|\bcpa\b|\bcpc\b|payout range/i.test(String(v.quote)))) continue;
            Object.assign(field, p);
          }
          r.out[f] = field;
        }
      }
    } catch (e) { stats.error = e.message; }
    }

    // Code's own readings win over the model's for the fields code can read.
    withText.forEach(codeFields);

    // Bad news asked again as yes/no (rule 11 B4). Code readings are not re-asked.
    const qs = [];
    withText.forEach((r, i) => {
      const o = r.out;
      if (['closed', 'waitlist'].includes(o.open_now.value) && o.open_now.basis !== 'code') qs.push([i, 'open_now', `Is ${o.name} accepting new people now?`]);
      if (o.who_can_join.india === 'no' && o.who_can_join.basis !== 'code' && o.who_can_join.india_basis !== 'code') qs.push([i, 'india', `Can a person living in India join ${o.name}?`]);
      if (o.pays_in.value !== NF && o.pays_in.value !== 'cash' && o.pays_in.basis !== 'code') qs.push([i, 'pays_in', `Does ${o.name} pay workers in cash (bank, PayPal or similar)?`]);
      if (o.cost_to_join.value === 'fee' && o.cost_to_join.basis !== 'code') qs.push([i, 'cost_to_join', `Is joining ${o.name} free for workers?`]);
    });
    if (qs.length) {
      const prompt2 = ['Answer each question ONLY from the passages. Answer "yes", "no" or "unclear", with an exact quote.', '',
        pack([...new Set(qs.map((q) => q[0]))].map((i) => withText[i])), '', qs.map((q, k) => `q${k + 1}: ${q[2]}`).join('\n'), '',
        'Respond ONLY with JSON: {"answers":[{"id":"q1","answer":"no","quote":"exact words"}]}'].join('\n');
      let by = {};
      try {
        const ans2 = await ask([{ role: 'system', content: SYS }, { role: 'user', content: prompt2 }], (d) => d && Array.isArray(d.answers));
        stats.calls++;
        by = Object.fromEntries((ans2.answers || []).map((a) => [String(a.id), String(a.answer || '').toLowerCase()]));
      } catch (e) { /* unconfirmed: dropped below */ }
      qs.forEach(([i, f], k) => {
        // The bad answer stands only if the second ask also says it (answers "no" to the good question).
        if (by[`q${k + 1}`] === 'no') return;
        const o = withText[i].out;
        if (f === 'india') o.who_can_join = { ...o.who_can_join, india: NF, disagreed: true };
        else o[f] = { value: NF, disagreed: true };
      });
    }
  }
  if (!ask) withText.forEach(codeFields);
  for (const r of resolved) r.out.should_register = registerSummary(r.out);
  stats.searches = ctx.searches;
  return { items: resolved.map((r) => r.out), stats };
};
