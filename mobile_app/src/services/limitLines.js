// Dec 8 (fix B, "Ctrl+F"): the catch is often on the product's own page but past the length we keep
// (README cut at 2,500 chars, site pages at 6,000-8,000): Opik's "Ollie ... only available on the
// cloud version" sat at char ~27,000 of opik.com, Harness 2's "OpenCode and Codex executors" just past
// the README cut. Instead of keeping more text (more noise for every step), the FULL own page is
// searched for sentences with a limit phrase AND a word of the post's own promise, and at most 4 of
// them go first as "Official limit lines: ...". Pages of products the post does not name are skipped.
// Offline on saved train pages (73 reels): lines on 7/19 bad, 4/31 partly, 2/23 honest reels.
// Tried and dropped: any "only" (lines on 10/23 honest reels: "you only pay for", "video-only format").
export const LIMIT_LINE = /\b(?:only (?:available|works?|supports?|runs?) (?:on|in|for|with)|(?:cloud|paid|enterprise|pro|premium|members?|subscribers?|invite|android|ios|windows|mac|macos|linux|desktop|mobile|english|beta)[- ]only|only for (?:paid|pro|premium|enterprise|members|[\w ]{1,40}?(?:subscribers|members|plans?|users))|available only (?:for|on|in|to)|cloud version|not (?:yet )?(?:available|supported|included)|does(?:n't| not) (?:support|work with|include)|unsupported|requires? (?:a |an )?(?:paid|subscription|api key|licen[cs]e|gpu)|paid (?:plan|tier|subscription)|enterprise (?:plan|edition|tier)|incurs? (?:\w+ )?costs?|api costs?|(?:use|uses|consume|consumes|cost|costs) (?:\w+ )?credits|credits (?:are|per|each)|waitlist|no longer (?:available|accept\w*|supported|offered|free)|discontinued|is deprecated|executors?|compatible with|daily limits?|limited to|up to \**\d[\d,]*\** \w+ ?(?:\/|per|a) ?(?:month|day))/i;
const JUNK = /`|cookie|privacy|consent|sign in|log ?in|javascript|terms of (?:service|use)|\bnpm |\bpip |--[a-z]|sponsor|contributors?|pull request|issue tracker|changelog|license (?:file|under)|careers|newsletter/i;
const STOP = new Set('the a an and or of to in on for is are was be with it this that you your can by as at from its how what all any not no but so if just get use using now new more most best one also into out up our we they them their will has have had than then there these those which who about over very only like make makes made every each own other much many even still free'.split(' '));
const words = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9+.\- ]/g, ' ').split(/\s+/)
  .map((w) => w.replace(/^[.\-]+|[.\-]+$/g, '')).filter((w) => w.length >= 4 && !STOP.has(w) && !/^\d+$/.test(w));
const flat = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// The page is the post's own product: a GitHub repo, or a site's ROOT page, whose name is in the post.
export const ownBrandPage = (url, postText) => {
  const u = String(url || '');
  const gh = u.match(/^https?:\/\/(?:github\.com|raw\.githubusercontent\.com)\/[^/]+\/([^/#?]+)/i);
  const site = gh ? null : u.match(/^https?:\/\/(?:www\.)?([^/.]+)\.[^/]+\/?$/i);
  const brand = flat(gh ? gh[1] : site ? site[1] : '');
  return brand.length >= 4 && flat(postText).includes(brand);
};

// Dec 11 (session 6, catch group 3): a "free" / open-source / "100%" promise is narrowed by a COST or
// cloud-only line even when they share no word ("free" is a stop word): Harness 2's "Model-backed runs incur
// API costs" (official repo page) never became a limit line for "completely free". Such lines pass on the
// own page when the promise text has one of these words. ASSAY_OLD_LIMITS=1 (runner only) = old behaviour.
export const FREE_PROMISE = /\bfree\b|\$0\b|\bno cost\b|open[- ]?source|100\s?%|\bcompletely\b|\bunlimited\b/i;
export const COST_LINE = /\bincurs? (?:\w+ )?costs?|\bapi costs?|\bpaid (?:plan|tier|subscription)|\brequires? (?:a |an )?(?:paid|subscription)|\b(?:use|uses|consume|consumes|cost|costs) (?:\w+ )?credits|\bcredits (?:are|per|each)|\benterprise (?:plan|edition|tier)|\bcloud versions?|\bonly available (?:on|in|for)|\bavailable only (?:on|in|for|to)|\bup to \**\d[\d,]*\** \w+ ?(?:\/|per|a) ?(?:month|day)/i;
export const oldLimits = () => typeof process !== 'undefined' && process.env && process.env.ASSAY_OLD_LIMITS === '1';
// Sentences of the full page with a limit phrase and a promise word (item names do not count).
export const limitLines = (text, promiseText, names = [], max = 4) => {
  const nameWords = new Set(names.flatMap(words));
  const pw = new Set(words(promiseText).filter((w) => !nameWords.has(w)));
  const freePromise = !oldLimits() && FREE_PROMISE.test(String(promiseText || ''));
  if (!pw.size && !freePromise) return [];
  const t = String(text || '').replace(/<[^>]+>/g, ' ').replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\]\([^)]*\)/g, ']').replace(/\s+/g, ' ');
  const out = [];
  for (const x of t.split(/(?<=[.!?])\s+|\s(?=#{1,4} )|\s\*\s/)) {
    const s = x.trim();
    if (s.length < 25 || s.length > 320 || !LIMIT_LINE.test(s) || JUNK.test(s)) continue;
    if (!(words(s).some((w) => pw.has(w)) || (freePromise && COST_LINE.test(s))) || out.includes(s)) continue;
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
};

// Dec 9: the post's OWN small print. Extraction dropped stated limits in 13/76 audited reels ("rates for
// US residents", "Results vary, this is not a guarantee", "Research preview", "within provider free
// allowances", "full-time conversion isn't guaranteed"). Code keeps those sentences word for word.
// Offline (76 graded extractions): the dropped limit came back in 8/13 reels; lines on 5/37 clean reels
// (mostly real conditions: "depending on the account's plan"). Not caught: limits only implied by a
// screenshot (paid balance next to "Free", AI-made demo footage, tier-2 referral pay).
export const POST_LIMIT = /\b(?:not guaranteed|no guarantee|not a guarantee|(?:isn'?t|is not|aren'?t|are not) guaranteed|results? (?:may )?vary|estimated|research preview|preview only|residents? (?:of|only)|(?:us|u\.s\.|uk|eu|india|international|local)[- ](?:residents|only|participants|students|citizens)|for international|if (?:you )?(?:qualify|(?:are |get )?selected|approved)|once (?:approved|selected)|depending on|depends on|varies|temporar\w+|limited[- ]time|promotional|within (?:the )?(?:provider'?s? )?free|free (?:tier|plan|allowances?|credits?|trial)|first \d+ (?:videos?|minutes?|seconds?|credits?|days?)|per approved|before tax)\b/i;
export const postLimitLines = (postText, max = 4) => {
  const out = [];
  for (const x of String(postText || '').replace(/\s+/g, ' ').replace(/([.!?])\s+/g, '$1\n').split(/\n|\s\|\s/)) {
    const s = x.trim().replace(/^[|>\s]+/, '');
    if (s.length < 15 || s.length > 320 || JUNK.test(s) || !(POST_LIMIT.test(s) || LIMIT_LINE.test(s))) continue;
    if (out.some((o) => flat(o) === flat(s))) continue;
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
};

// Dec 10: a limit printed right NEXT TO a kept card value, which extraction dropped: "Remote" beside
// "• 3 countries", "FREE FOR ANYONE" beside "PARTNERS ONLY", "Free" in "Create Free videos up to 150s",
// "Advanced users only" beside OmniRoute's line. Looked for only in the value's own screen line / sentence
// (40 chars each side) and the short lines (<= 80 chars) just before and after it.
// Offline (63 graded extractions, every hit read by hand): 14/14 lines real limits; dropped limit back in
// 4/16 reels, plus 2 real limits the grader missed (OpenHuman "currently in early beta", ChatGPT Plus
// "But Only for Researchers"). Tried and dropped: any "only", "up to", "eligible", "requires", "credit",
// "subscription" and whole captions as neighbours - 13 of 22 hits were noise ("only 1.3B parameters",
// "For educational purpose only", "Indians are eligible", "Credit: (c) NUS", a pay "Up to 1,10,000").
// Not caught: limits far from the value (other slide) - postLimitLines keeps those for the post.
const NEAR_LIMIT = /\b(?:(?:users?|members?|partners?|students?|residents?|citizens?|subscribers?|customers?|pro|premium|paid|beta|invite|enterprise|researchers?|india|us|uk|eu) only|only (?:for|to|in|on|available|works?|supports?|if|when|after)|\d+ countries|top performers?|residents? of|in (?:early )?beta|early beta|waitlist|invite[- ]only|not guaranteed|no guarantee|isn.?t guaranteed|credits|paid plan|(?:for|to) eligible \w+|eligible (?:researchers|students|users|participants|members|candidates)|limited (?:to|time|seats|spots))\b/;
const NEAR_UPTO = /\bup to \$?\d[\d,.]*\s?\w*/;
const normW = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9$₹]+/g, ' ').trim();
export const limitsNearValues = (items, caption, screenText, max = 3) => {
  const segs = [...String(caption || '').replace(/([.!?])\s+/g, '$1\n').split('\n'), ...String(screenText || '').split(/[|\n]/)]
    .map((s) => s.trim()).filter(Boolean);
  const norms = segs.map(normW);
  let n = 0;
  for (const it of items || []) {
    const lines = [];
    // Each "; " part of a value on its own ("costs depend on your setup; $10 VPS" is two places in the post).
    for (const v of Object.values((it && it.promises) || {}).flatMap((x) => (typeof x === 'string' ? x.split(/;\s*/) : []))) {
      const nv = normW(v);
      if (nv.length < 3) continue;
      norms.forEach((ns, i) => {
        if (!(' ' + ns + ' ').includes(' ' + nv + ' ')) return;
        for (const j of [i - 1, i, i + 1]) {
          const t = segs[j];
          if (!t) continue;
          let rest;
          if (j === i) { const k = ns.indexOf(nv); rest = ns.slice(Math.max(0, k - 40), k) + ' ' + ns.slice(k + nv.length, k + nv.length + 40); }
          else { if (t.length > 80) continue; rest = norms[j]; }
          const m = rest.match(NEAR_LIMIT) || (j === i ? rest.match(NEAR_UPTO) : null);
          if (!m || (' ' + nv + ' ').includes(' ' + normW(m[0]) + ' ')) continue;
          // A long sentence is cut around the limit word, so the kept text shows the limit itself.
          const low = t.toLowerCase();
          const at = Math.max(0, low.indexOf(m[0]) >= 0 ? low.indexOf(m[0]) : low.indexOf(m[0].split(' ').pop()));
          const line = t.length > 160 ? t.slice(Math.max(0, at - 80), at + 80).trim() : t;
          if (!lines.some((l) => normW(l) === normW(line))) lines.push(line);
        }
      });
    }
    if (lines.length) { it.limits = lines.slice(0, max); n++; }
  }
  return n;
};

// Laptop runner only: ASSAY_NO_LIMIT_LINES=1 turns this off for a same-code baseline replay.
export const limitLinesOn = () => !(typeof process !== 'undefined' && process.env && process.env.ASSAY_NO_LIMIT_LINES === '1');

// Rows that kept their full page text (fullText) get their limit lines first; fullText is then dropped.
// Dec 11 (session 6, catch group 3): an own-brand SEARCH row (a repo file, the site root) has no fullText;
// its page text is searched too (Harness 2's docs/EXPERIMENTS.md "incur API costs" sat in a search row).
// Lines found only this new way (search row, or cost line without a promise word) go in a separate
// "Official cost lines:" block: only a free / open-source claim naming the brand seats them (api.js pick), and
// the catch question does not treat them as checked limit lines. Offline: seating them by shared word put
// other sites' pricing (start.me, mobbin) and licence text on unrelated claims in 7 reels.
const COST_HEAD = /^Official (?:limit|cost) lines:/;
export const limitLinesFirst = (rows, { postText = '', promiseText = '', names = [] } = {}) => {
  let n = 0;
  if (!limitLinesOn()) { for (const r of rows || []) if (r) delete r.fullText; return 0; }
  const nameWords = new Set(names.flatMap(words));
  const pw = new Set(words(promiseText).filter((w) => !nameWords.has(w)));
  for (const r of rows || []) {
    if (!r || !(r.fullText || (!oldLimits() && r.pagePreview))) continue;
    const fromPage = Boolean(r.fullText);
    const full = r.fullText || r.pagePreview;
    delete r.fullText;
    if (COST_HEAD.test(r.pagePreview || '') || !ownBrandPage(r.url, postText)) continue;
    const lines = limitLines(full, promiseText, names);
    const strong = fromPage ? lines.filter((s) => words(s).some((w) => pw.has(w))) : [];
    const cost = oldLimits() ? [] : lines.filter((s) => !strong.includes(s) && COST_LINE.test(s));
    if (!strong.length && !cost.length) continue;
    r.pagePreview = (strong.length ? 'Official limit lines: ' + strong.join(' | ').slice(0, 700) + ' || ' : '') +
      (cost.length ? 'Official cost lines: ' + cost.join(' | ').slice(0, 700) + ' || ' : '') + (r.pagePreview || '');
    n++;
  }
  return n;
};
