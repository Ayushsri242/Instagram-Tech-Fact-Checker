// Tool verdict (step 3: CARD_DESIGN.md section 6 + RUBRIC.md). Pure code, no model call.
// The reel's promises (claim reader v2 card) are compared with the filled Tool card.
const NF = 'not_found';
const RANK = { TRUE: 0, PARTIALLY_TRUE: 1, HYPE: 2, MISLEADING: 3, FAKE: 4 };
const worst = (vs) => vs.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'TRUE');

const SAYS_FREE = /\bfree\b|₹\s?0\b|\$\s?0\b|zero (?:rupees|cost|dollars)|no (?:api )?key|without (?:an? )?(?:api )?key|no subscription|no credit card|no (?:monthly )?(?:fee|cost)/i;
const SAYS_UNLIMITED = /unlimited|forever|no limits?|100% free|completely free|totally free|absolutely free/i;
const SAYS_OPEN = /open[- ]?source|\bMIT\b|apache|\bA?GPL\b|\bfoss\b/i;
const SAYS_LIGHT = /any (?:laptop|pc|computer|phone|device|machine)|no gpu|without (?:an? )?(?:\d+ ?gb )?gpu|low[- ]end|cpu[- ]only|old (?:laptop|pc|phone)/i;
const SAYS_SAFE = /\bsafe\b|official|no ban|secure|legit/i;
const FAMOUS = /^(chatgpt|claude|claude code|gemini|copilot|github copilot|cursor|n8n|ollama|ffmpeg|whisper|notion|canva|zapier|google sheets|whatsapp|perplexity|midjourney|stable diffusion|hugging ?face|langchain|weights & biases|wandb|vs ?code|docker|figma)$/i;
const PAID_TIER = /\b(?:claude|chatgpt|gpt|gemini|grok|kimi(?: k\d)?|perplexity|cursor|copilot|midjourney|notion|canva|youtube|spotify|linkedin)\s+(?:pro|premium|plus|max|ultra|advanced|business|team)\b/i;
const OSI_ID = /^(MIT|Apache-2\.0|BSD|BSD-[23]-Clause|ISC|MPL-2\.0|GPL|GPL-[23]\.0|LGPL|LGPL-[23]\.[01]|AGPL-3\.0|Unlicense|0BSD)$/i;

// Nov 30 (first phone test): existence alone never makes a card TRUE when the post makes promises
// the card could not check ("free, no API key" with no cost found was shown as TRUE). Section 6:
// no promise checked -> UNVERIFIED. A post that only names a tool stays TRUE on existence.
const CHECKABLE = ['cost', 'license', 'needs', 'safety', 'pay', 'pays_in', 'who_can_join', 'cost_to_join', 'open_now', 'payout', 'deadline'];
const finalVerdict = (out, p, checks) => {
  if (!checks) return 'UNVERIFIED';
  const promised = Object.keys(p || {}).some((k) => CHECKABLE.includes(k));
  const onlyExists = out.every((x) => x.field === 'alive' || x.field === 'exists');
  if (promised && onlyExists) return 'UNVERIFIED';
  return worst(out.map((x) => x.verdict));
};

// ---- Dec 23: before blaming the post for silence, read what it says ----
// One item: the whole post speaks about it. A list: only its own promises and the sentences that name it,
// so "paid plan" said about tool 3 never excuses tool 7.
const sentencesOf = (t) => String(t || '').replace(/\s+/g, ' ').split(/[.!?]\s+|\s\|\s/);
export const itemText = (reader, ctx) => {
  const own = Object.values((reader && reader.promises) || {}).filter((v) => typeof v === 'string');
  if (!ctx.isList) return [...own, ctx.postText || ''].join(' | ');
  const name = String((reader && reader.name) || '').toLowerCase().trim();
  return [...own, ...(name.length > 2 ? sentencesOf(ctx.postText).filter((x) => x.toLowerCase().includes(name)) : [])].join(' | ');
};
const wordsOf = (s) => String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const FILLER = new Set('or and with on in of for the an to at least your you need needs needed require requires required installed recent running'.split(' '));
// At least half of the official need's own words are in the text.
export const namesNeed = (value, text) => {
  const have = new Set(wordsOf(text));
  const ws = [...new Set(wordsOf(value))].filter((w) => /[a-z]/.test(w) && w.length > 1 && !FILLER.has(w));
  return ws.length > 0 && ws.filter((w) => have.has(w)).length * 2 >= ws.length;
};
const PAID_WORDS = /\bpaid (?:api )?(?:key|provider|plan|tier|subscription|account|service)s?\b|\b(?:pro|plus|max|premium)\b[^.!?|]{0,12}\b(?:subscription|plan)\b|\byour own (?:api )?key\b|\b(?:isn'?t|is not|aren'?t|are not|not) free\b|\bpay per (?:token|use)\b/gi;
const NEGATED = /\b(?:no|not|without|never|zero|don'?t|doesn'?t|instead of|cancel(?:led)?|replaces?)\b[^.!?|]{0,25}$/i;
export const saysPaid = (text) => [...String(text || '').matchAll(PAID_WORDS)].some((m) => !NEGATED.test(text.slice(Math.max(0, m.index - 40), m.index)));
const PRICE = /[$₹€£]\s?(?:0*[1-9]|0?\.\d)/;
const AMOUNT_PER = /\b\d[\d,.]*\s?(?:k|m|million|thousand)?\s+(?:free )?(?:tokens?|credits?|requests?|messages?|minutes?|hours?|images?|videos?|generations?|calls?)\b[^.!?|]{0,30}\b(?:day|daily|week|month)\b/i;
export const statesLimit = (text) => sentencesOf(text).some((x) => AMOUNT_PER.test(x) && /\bfree\b|\blimit|\bquota\b|\ballowance\b|\bup to\b/i.test(x) && !/\bsav(?:e|es|ed|ing)\b/i.test(x));
// "secret setting / hidden feature": a part of the product is called secret, not the product.
const SECRET_PART = /\b(?:secret|hidden)\b(?:\s+[\w-]+){0,4}\s+(?:settings?|modes?|features?|commands?|shortcuts?|menus?|options?|prompts?|tricks?|codes?)\b/i;
// "No degree", "no experience or degree required", "without prior experience": not a demand.
const NO_DEMAND = /\b(?:no|not|without)\b(?:\s+[\w'-]+){0,4}?\s+(?:degrees?|experience|background|qualifications?|requirements?|required)\b(?:\s+(?:is |are )?(?:required|needed|necessary))?/gi;
const dropNegated = (q) => String(q || '').replace(NO_DEMAND, ' ');
// The official line must DEMAND it. Hours and time zones stand on every page (office hours, news dates, "part-time or
// full-time", "Est. 1997"), so they need "must / able / available / commit ..." before them in the same sentence.
const ASKS = /\b(?:must|have to|has to|need to|required to|expected to|able to|willing to|should)\b[^.?!]{0,30}\b(?:availab\w+|commit|work|overlap)\b|\b(?:you are|you're|be) available\b/i;
export const demanded = (r) => {
  const q = String((r && r.quote) || '').replace(/\s+/g, ' '), what = String((r && r.what) || '');
  const at = q.toLowerCase().indexOf(what.toLowerCase());
  if (at < 0) return false;
  const before = q.slice(0, at).split(/[.?!]\s|\s-\s|\s#+\s/).pop();
  if (/\b(?:no|not|without|never|don'?t|doesn'?t|didn'?t)\b[^.?!]{0,45}$/i.test(before)) return false;
  if (r.category === 'experience' || r.category === 'restriction') return true;
  if (/\bmust\b/i.test(what)) return true;
  return ASKS.test(before) && !/\bpart[- ]time\b/i.test(before.slice(-25) + q.slice(at + what.length, at + what.length + 25));
};
// "20+ hands-on activities", "16 GB", "20+ years of experience" are counts. An age has an age word beside it; a bare "18+" is one.
const AGE_WORD = /\b(?:ages?|aged|adults?|minors?|years? (?:old|of age|or|and)|(?:or|and) (?:older|above|over)|rat(?:ed|ing)|mature)\b/i;
export const readsAsAge = (m) => {
  const q = String((m && m.quote) || ''), n = String((m && m.value) || '');
  return [...q.matchAll(new RegExp('\\b' + n + '\\b', 'g'))].some(({ index: at }) => {
    const after = q.slice(at + n.length, at + n.length + 40);
    if (/^\s*\+?\s*(?:years? (?:of )?(?:\w+ )?experience|[kmgt]b\b|%)|^\+\d/i.test(after)) return false;
    return AGE_WORD.test(q.slice(Math.max(0, at - 30), at) + ' # ' + after) || /\bmust be (?:at least |over )?$/i.test(q.slice(0, at)) && !/^\s+[a-z]+s\b/.test(after) || (n === '18' && /^\s?\+/.test(after));
  });
};

export const toolItemVerdict = (reader, f, ctx = {}) => {
  const p = (reader && reader.promises) || {};
  const said = itemText(reader, ctx);
  const out = [];
  const add = (field, verdict, why) => out.push({ field, verdict, why });
  let checks = 0;

  // A live official link is the check that the tool is real. A failed lookup is never
  // "dead" (OCR misreads slugs), so FAKE is not concluded here.
  if (f.alive === 'live') { checks++; add('alive', 'TRUE', 'official link is live'); }
  if (f.alive === 'archived') { checks++; add('alive', 'PARTIALLY_TRUE', 'repo is archived (no longer maintained)'); }

  // A paid tier of a known product ("Claude Pro", "ChatGPT Plus") is paid by definition,
  // whatever free tier the base product has.
  const paidTier = PAID_TIER.test(String((reader && reader.name) || f.name || ''));
  const cost = paidTier ? 'paid' : (f.cost && f.cost.value) || NF;
  if (p.cost && SAYS_FREE.test(p.cost) && cost !== NF) {
    checks++;
    if (cost === 'paid') add('cost', 'MISLEADING', `post says "${p.cost}", but it has no free use`);
    else if (cost === 'needs_paid_key' && saysPaid(said)) add('cost', 'TRUE', 'free itself; the post says it needs a paid key or account');
    else if (cost === 'needs_paid_key') add('cost', 'PARTIALLY_TRUE', `post says "${p.cost}", but it needs a paid key or account`);
    else if (cost === 'free_tier' && SAYS_UNLIMITED.test(p.cost) && statesLimit(said)) add('cost', 'TRUE', 'free within the limit the post states');
    else if (cost === 'free_tier' && SAYS_UNLIMITED.test(p.cost)) add('cost', 'HYPE', `post says "${p.cost}", but the free use has limits`);
    // Dec 9 (user): an open-source licence proves the software is free, not that using it costs nothing.
    else add('cost', 'TRUE', cost === 'open_source' ? 'free, open-source software (may still need a paid API key)' : 'free to use' + (cost === 'free_tier' ? ' (normal free tier)' : ''));
  } else if (cost === 'needs_paid_key' || cost === 'paid') {
    // A blocking catch the post does not mention.
    checks++;
    if (saysPaid(said) || PRICE.test(p.cost || '')) add('cost', 'TRUE', 'the post itself says it costs money');
    else add('cost', 'PARTIALLY_TRUE', cost === 'paid' ? 'paid product (post does not say)' : 'needs a paid key or account (post does not say)');
  }

  // Dec 4 (step 2 part 1): the post promises it free, but its own pages say the promised thing
  // needs a paid plan or stops at a limit (Mobbin MCP, Context7 monthly cap, a demo's paid key).
  const pc = f.promise_catch && f.promise_catch.value;
  if ((pc === 'paid_only' || pc === 'limited') && ((p.cost && SAYS_FREE.test(p.cost)) || SAYS_FREE.test(String(ctx.postText || '')))) {
    checks++;
    const what = f.promise_catch.what || (pc === 'limited' ? 'free use stops at a limit' : 'it needs a paid plan');
    add('promise', p.cost && SAYS_UNLIMITED.test(p.cost) ? 'HYPE' : 'PARTIALLY_TRUE', `post promises it free, but ${what}`);
  }

  const lic = String(f.license || NF);
  if (p.license && SAYS_OPEN.test(p.license) && lic !== NF && lic !== 'other') {
    checks++;
    if (OSI_ID.test(lic)) add('license', 'TRUE', `open source (${lic})`);
    else if (lic === 'source_available') add('license', 'PARTIALLY_TRUE', 'source-available, not OSI open source (use limits)');
    // Public code without a license file: the reuse terms are not stated. Labels call this a catch,
    // not the opposite of open source (Nov 28 unseen reels: MoCha, Moss LoRA).
    else if (lic === 'none') add('license', 'PARTIALLY_TRUE', 'code is public but has no license file (reuse terms not stated)');
  }

  const heavy = f.needs && f.needs.heavy;
  if (heavy === true) {
    checks++;
    if (p.needs && SAYS_LIGHT.test(p.needs)) add('needs', 'HYPE', `post says "${p.needs}", but it needs: ${f.needs.value}`);
    else if (namesNeed(f.needs.value, said)) add('needs', 'TRUE', `needs ${f.needs.value} (the post says so)`);
    else add('needs', 'PARTIALLY_TRUE', `needs ${f.needs.value} (post does not say)`);
  } else if (heavy === false && p.needs) { checks++; add('needs', 'TRUE', 'requirements fit'); }

  // Safety changes the verdict only when the post promised safe / official (decision 10.4).
  const flags = (f.safety || []).map((s) => s.flag);
  if (p.safety && SAYS_SAFE.test(p.safety) && flags.length) {
    checks++;
    if (/official/i.test(p.safety) && flags.some((x) => /unofficial/.test(x))) add('safety', 'MISLEADING', 'post says official, the README says unofficial');
    else add('safety', 'PARTIALLY_TRUE', `post says "${p.safety}", but: ${flags.join('; ')}`);
  }

  if (reader && reader.claims_secret && !SECRET_PART.test(said)) {
    const stars = (f.activity && f.activity.stars) || 0;
    if (stars >= 10000 || FAMOUS.test(String(f.name || '').trim())) {
      checks++;
      add('secret', 'HYPE', `called secret/hidden, but it is well known (${stars ? stars + ' stars' : 'famous product'})`);
    }
  }
  return { verdict: finalVerdict(out, p, checks), reasons: out };
};

// Post verdict = the worst item; items with nothing checked do not count.
// Nov 30 gate: a clean result (TRUE) needs most items checked beyond "it exists"; one live item
// cannot vouch for 17 unchecked ones (Oxaam, fellowships). A problem found on any item still counts.
const postVerdict = (items) => {
  const checked = items.filter((x) => x.verdict !== 'UNVERIFIED');
  if (!checked.length) return 'UNVERIFIED';
  const v = worst(checked.map((x) => x.verdict));
  if (v !== 'TRUE') return v;
  const real = items.filter((x) => x.reasons.some((r) => r.field !== 'alive' && r.field !== 'exists'));
  return checked.length * 2 >= items.length && (real.length || items.length === 1) ? 'TRUE' : 'UNVERIFIED';
};

export const toolVerdict = (readerCard, filled, ctx = {}) => {
  const isList = ((readerCard && readerCard.items) || []).length > 1;
  const items = ((readerCard && readerCard.items) || []).map((r, i) => {
    const f = ((filled && filled.items) || [])[i] || {};
    return { name: f.name || r.name, ...toolItemVerdict(r, f, { ...ctx, isList }) };
  });
  return { verdict: postVerdict(items), items };
};

// Dec 4 (step 3): the post promises a RESULT - hired in N days, work available at all times - and no
// source supports it, while the product itself checks out. Train: RoboApply "Get a job in 2 days",
// Arc "hires within 14 days", Remotasks "work available at all times" (all HYPE, all came back TRUE or
// UNVERIFIED). A benchmark ("116x faster") or a disclaimer ("not a guarantee") is not such a promise.
const OUTCOME = /\b(?:get|land|find)\s+(?:a\s+)?(?:job|hired|clients?|work)\b[^.]{0,30}\b(?:in|within)\s+\d+\s*(?:minutes?|hours?|days?|weeks?)|\b(?:hire[sd]?|hired)\b[^.]{0,25}\b(?:in|within)\s+\d+\s*(?:minutes?|hours?|days?|weeks?)|\b(?:work|tasks?|jobs?)\b[^.]{0,20}\b(?:available|milta)\b[^.]{0,15}\b(?:at\s+)?all\s+(?:times|the time)|\balways\s+(?:have\s+)?(?:work|tasks?)\b/i;
export const unsupportedOutcome = (checks) => {
  const list = checks || [];
  if (!list.some((c) => c.status === 'supported')) return null;
  const hit = list.find((c) => c.status !== 'supported' && OUTCOME.test(String(c.claim)) && !/\b(?:not|no|never|depends?)\b/i.test(String(c.claim)));
  return hit ? String(hit.claim) : null;
};

// Dec 5 (headline step A): the first main claim is the headline (the extractor puts it first). When
// no source confirms it, a clean TRUE is too strong. Offline on train+dev+test+fresh5: 17 hybrid-TRUE
// reels had an unconfirmed headline, 16 labelled PARTIALLY_TRUE or HYPE. Only PARTIALLY_TRUE here, so
// an honest reel is never called bad.
export const unconfirmedHeadline = (checks) => {
  const head = (checks || []).find((c) => c.main);
  return head && head.status && head.status !== 'supported' ? String(head.claim) : null;
};

// ---- Opportunity verdict (step 5: CARD_DESIGN.md 6 + 10.1, RUBRIC.md money rules) ----------
// Honest posts must never be called bad (the RAG gate), so a field only gives MISLEADING
// when it is the plain opposite of the promise; softer gaps are PARTIALLY_TRUE / HYPE.
const FX = { USD: 1, INR: 1 / 85, EUR: 1.08, GBP: 1.27 };
const toUsd = (v, cur) => v * (FX[cur || 'USD'] || 1);
const sameUnit = (a, b) => {
  const u = (x) => String(x || '').toLowerCase().replace(/^audio /, '').replace(/s$/, '').replace(/^hr$/, 'hour');
  return u(a) === u(b);
};
const INDIA_TARGET = /\bindia|indian|₹|rupees?|\blakhs?\b|\brs\.?\s?\d|hindi|tamil|telugu|bengali|marathi/i;
const SAYS_ANYONE = /anyone|anybody|everyone|worldwide|no matter|any country|all countries|from india|sitting in india/i;
// Dec 12 (O3): open-door promises and the official words that close the door.
const SAYS_OPEN_JOIN = /\bno (?:prior |previous )?experience|\bbeginners?\b|\bfreshers?\b|\bno degree|regardless of (?:your |previous |prior )?(?:experience|background)|without (?:any )?(?:experience|degree)|\bno qualifications?\b/i;
const HARD_LIMIT = /\bmust\b|\brequired?\b|\brequirements?\b|\bminimum\b|\bat least\b|\bor more\b|\d\s?\+|\bonly (?:open|available|for)\b|bachelor|master'?s|\bdegree\b|ph\.?d|years? of (?:\w+ )?experience|work authori[sz]ation|\blocated in\b|\bcitizens?\b/i;
const AGE_ONLY = /years? old|years? of age|age of majority/i; // age lines belong to the age rule (min_age)
const OPTIONAL_PAID = /\bpaid (?:[\w-]+ ){0,2}(?:courses?|plans?|tiers?|versions?|options?|add-?ons?|certificat\w*|exams?)\b|\bpremium\b|\bupgrade\b|\boptional\b|\bsome (?:courses?|plans?|programs?)\b[^.]{0,30}\b(?:cost|paid|fee)/i;
const SAYS_FREE_JOIN = /free|no fee|zero commission|commission[- ]free|no commission|not (?:a )?single rupee/i;

// A written date with a year ("November 16th, 2026", "16 Nov 2026", "2026-11-16") earlier than today, or null.
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
export const pastDeadline = (texts, now = Date.now()) => {
  for (const t of texts || []) {
    const s = String(t || '');
    let m = s.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(20\d\d)\b/i);
    let y, mo, d;
    if (m) { mo = MONTHS.indexOf(m[1].toLowerCase()); d = +m[2]; y = +m[3]; }
    else if ((m = s.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?,?\s+(20\d\d)\b/i))) { d = +m[1]; mo = MONTHS.indexOf(m[2].toLowerCase()); y = +m[3]; }
    else if ((m = s.match(/\b(20\d\d)-(\d\d)-(\d\d)\b/))) { y = +m[1]; mo = +m[2] - 1; d = +m[3]; }
    // The first text that HAS a dated deadline decides (an official "until 31 December 2026" overrides the post's
    // older "30 November 2026": Embarko extended it).
    if (y && mo >= 0 && d >= 1 && d <= 31) return Date.UTC(y, mo, d, 23, 59) < now ? m[0] : null;
  }
  return null;
};

export const oppItemVerdict = (reader, f, ctx = {}) => {
  const p = (reader && reader.promises) || {};
  const out = [];
  const add = (field, verdict, why) => out.push({ field, verdict, why });
  let checks = 0;
  if (f.exists === 'yes') { checks++; add('exists', 'TRUE', 'official site found'); }

  // Pay: code compares the figures (decision 10.1). Only same-unit figures are compared.
  const claim0 = p.pay && ctx.parsePay ? ctx.parsePay(p.pay) : null;
  const real = f.pay && f.pay.min != null ? f.pay : null;
  // Dec 12: compare the post's figure in the official unit (a clause in that unit, or a total over a stated
  // duration converted); a figure in another unit is never compared (Df8MGLvpeDE "$73,000 in four months").
  const claim = claim0 && real && ctx.payInUnit ? ctx.payInUnit(claim0, real.unit) || claim0 : claim0;
  // Dec 12 (phone test): two figures without a period are compared when the OFFICIAL line says it is one amount
  // (Outreachy "$7,000 USD total internship stipend" vs post "up to $7000" was never compared).
  const oneAmount = real && !real.unit && /\btotal\b|stipend|\bgrant\b|\baward\b|\bprize\b|lump[- ]sum|one[- ]time/i.test(String(f.pay.quote || f.pay.value || ''));
  if (claim && real && claim.max && sameUnit(claim.unit, real.unit) && (claim.unit || real.unit || oneAmount)) {
    checks++;
    const c = toUsd(claim.max, claim.currency || real.currency);
    const top = toUsd(real.max, real.currency);
    const ratio = c / top;
    if (ratio <= 1.05) add('pay', 'TRUE', `post figure is inside the official range (${real.value})`);
    // Dec 12: RUBRIC.md "a number is off by 2x or less" = PARTIALLY_TRUE (was HYPE since Nov 28, one level
    // harsher than the rubric; Dgmssb5PodQ "$5,000 a week" vs official 4,615 USD/week came out HYPE).
    else if (ratio <= 2) add('pay', 'PARTIALLY_TRUE', `post says "${p.pay}", official top is ${real.value} (up to 2x above)`);
    else add('pay', 'MISLEADING', `post says "${p.pay}", official top is ${real.value} (more than 2x above)`);
  }

  // What users report earning (2+ review pages): a claim more than 2x above it is HYPE at most;
  // user reports never make a platform MISLEADING on their own (rubric).
  const up = f.users && f.users.pay;
  // The post's own figure may have no currency sign (":600 a day"): read it as dollars, as the labels do.
  const bare = !claim && p.pay && String(p.pay).match(/(\d[\d,.]*)\s*(?:a|per|\/)\s*(day|week|month|hour)\b/i);
  const claimU = claim || (bare ? { max: parseFloat(bare[1].replace(/,/g, '')), currency: 'USD', unit: bare[2].toLowerCase() } : null);
  if (claimU && up && claimU.max) {
    const claim = claimU;
    const perDay = { day: 1, week: 1 / 7, month: 1 / 30, year: 1 / 365 }[claim.unit];
    const cUnit = perDay ? 'day' : claim.unit;
    // Compared per day for time units (a day/week/month claim vs per-day reports), else same unit.
    const basis = up.basis || up.unit;
    if (cUnit && cUnit === basis && up.median_usd > 0) {
      checks++;
      const c = toUsd(claim.max, claim.currency) * (perDay || 1);
      const said = `$${up.low_usd}-$${up.high_usd} per ${up.unit}`;
      if (c > 2 * up.median_usd) add('users_pay', 'HYPE', `post says "${p.pay}", users report about ${said} (${up.pages} review pages)`);
      else add('users_pay', 'TRUE', `in line with what users report (about ${said})`);
    }
  }

  // Paid in: products instead of cash is the opposite; points / gift cards are a catch.
  const pin = f.pays_in && f.pays_in.value;
  // An earning post promises money for every platform it lists, even without a per-item pay line.
  if ((p.pay || p.pays_in || ctx.earning) && pin && pin !== 'not_found') {
    checks++;
    if (pin === 'products') add('pays_in', 'MISLEADING', 'pays in products, not money');
    else if (pin === 'points' || pin === 'gift_cards') add('pays_in', 'PARTIALLY_TRUE', `pays in ${pin.replace('_', ' ')}, not direct cash`);
    else add('pays_in', 'TRUE', `pays in ${pin}`);
  }

  // India: the viewer is in India.
  const india = f.who_can_join && f.who_can_join.india;
  if (india === 'no') {
    checks++;
    if (ctx.targetsIndia || (p.who_can_join && SAYS_ANYONE.test(p.who_can_join))) add('india', 'MISLEADING', 'post targets India / anyone, but India is not eligible');
    else add('india', 'PARTIALLY_TRUE', 'not open to India (post does not say)');
  } else if (india === 'limited' && p.who_can_join && SAYS_ANYONE.test(p.who_can_join)) {
    checks++; add('india', 'PARTIALLY_TRUE', `post says "${p.who_can_join}", but only some projects are open to India`);
  } else if (india === 'yes' && p.who_can_join) { checks++; add('india', 'TRUE', 'open to India'); }

  // Age (section 6: an age limit not said -> PARTIALLY_TRUE; "no age limit" vs 18+ -> opposite).
  const minAge = f.min_age && f.min_age.value;
  const youngPromise = [p.who_can_join, ctx.postText].filter(Boolean).join(' ');
  if (minAge >= 16 && readsAsAge(f.min_age)) {
    if (/no age limit|any age|no age (?:bar|restriction)|school students?|under 18|kids|teenagers?/i.test(youngPromise)) { checks++; add('age', 'MISLEADING', `post says there is no age limit / students can join, but the minimum age is ${minAge}`); }
    else if (p.who_can_join && SAYS_ANYONE.test(p.who_can_join)) { checks++; add('age', 'PARTIALLY_TRUE', `post says "${p.who_can_join}", but the minimum age is ${minAge}`); }
  }

  // Dec 12 (OPPORTUNITY_PLAN O3): the post says anyone / beginners / no experience / no degree can join, and the
  // official eligibility quote sets a hard limit (must, required, minimum, degree, years of experience, work
  // authorization...) -> PARTIALLY_TRUE with the official words. Only when no India/age reason already covers it;
  // never harsher (CARD_DESIGN 6: "anyone" vs screening is a gap, not the opposite).
  const wq = f.who_can_join && f.who_can_join.value && f.who_can_join.value !== NF ? String(f.who_can_join.quote || '') : '';
  if (wq && p.who_can_join && (SAYS_ANYONE.test(p.who_can_join) || SAYS_OPEN_JOIN.test(p.who_can_join))
    && HARD_LIMIT.test(wq) && !AGE_ONLY.test(wq) && !out.some((r) => r.field === 'india' || r.field === 'age')) {
    checks++; add('requirements', 'PARTIALLY_TRUE', `post says "${p.who_can_join}", official page: "${wq.slice(0, 160)}"`);
  }

  const fee = f.cost_to_join && String(f.cost_to_join.value || '');
  // Dec 12 (O3): a fee line about OPTIONAL paid extras ("Paid self-paced courses start at $30", premium, upgrade) does
  // not make a free post's promised item paid (DgK7-9vBXEw: the post's courses are free) -> at most PARTIALLY_TRUE.
  const extrasOnly = /^fee/.test(fee) && OPTIONAL_PAID.test(String((f.cost_to_join && f.cost_to_join.quote) || ''));
  if (/^fee/.test(fee)) {
    checks++;
    if (extrasOnly && p.cost_to_join && SAYS_FREE_JOIN.test(p.cost_to_join)) add('cost_to_join', 'PARTIALLY_TRUE', `post says "${p.cost_to_join}"; the official page also lists paid options: "${String(f.cost_to_join.quote).slice(0, 120)}"`);
    else if (p.cost_to_join && SAYS_FREE_JOIN.test(p.cost_to_join)) add('cost_to_join', 'MISLEADING', `post says "${p.cost_to_join}", but joining costs ${fee}`);
    else add('cost_to_join', 'PARTIALLY_TRUE', `joining costs ${fee} (post does not say)`);
  } else if (fee === 'free' && p.cost_to_join) { checks++; add('cost_to_join', 'TRUE', 'free to join'); }

  // A blocking requirement the post itself never mentions (speech, caption or screen) -> PARTIALLY_TRUE.
  for (const r of f.requirements || []) {
    const re = ctx.reqCats && ctx.reqCats[r.category];
    if (re && demanded(r) && !re.test(ctx.postText || '')) { checks++; add('requirements', 'PARTIALLY_TRUE', `needs ${r.what} (${r.category}; post does not say)`); }
  }

  const open = f.open_now && f.open_now.value;
  // Dec 12 (phone test): a deadline WITH a year that is already past (official quote first, else the post's own
  // words; never the model's value, which guessed "2026" for "until March 7") -> PARTIALLY_TRUE: the post may have
  // been true when made, but the viewer can no longer apply. Skipped when the official page says it is open now.
  const passed = open === 'open' ? null : pastDeadline([f.deadline && f.deadline.quote, p.deadline], ctx.now);
  // The post speaks of a later round ("2027 dates not out"): last round's closed date says nothing about it.
  const year = (x) => Math.max(0, ...(String(x || '').match(/\b20\d\d\b/g) || []).map(Number));
  if (passed && year(p.deadline) <= year(passed)) { checks++; add('deadline', 'PARTIALLY_TRUE', `the deadline (${passed}) has passed - applications are likely closed`); }
  // Closed is the opposite for a post about THIS opportunity; in a list it is one platform off (rubric).
  if (open === 'closed') { checks++; add('open_now', ctx.isList ? 'PARTIALLY_TRUE' : 'MISLEADING', ctx.isList ? 'not accepting applications right now' : 'the program is closed'); }
  else if (open === 'waitlist') { checks++; add('open_now', 'PARTIALLY_TRUE', 'waitlist only'); }
  else if (open === 'open' && p.open_now) { checks++; add('open_now', 'TRUE', 'open now'); }

  return { verdict: finalVerdict(out, p, checks), reasons: out };
};

// Post verdict = the worst platform (rubric, multi-platform rule of 2026-11-27).
export const oppVerdict = (readerCard, filled, ctx = {}) => {
  const c = { ...ctx, targetsIndia: INDIA_TARGET.test(ctx.postText || ''), earning: ['gig', 'gig_list', 'income_claim'].includes(readerCard && readerCard.type), isList: ((readerCard && readerCard.items) || []).length > 1 };
  const items = ((readerCard && readerCard.items) || []).map((r, i) => {
    const f = ((filled && filled.items) || [])[i] || {};
    return { name: f.name || r.name, ...oppItemVerdict(r, f, c) };
  });
  const verdict = postVerdict(items);
  // Dec 3: Whandy's live homepage did not establish the work described in the reel.
  const uncheckedOffer = verdict === 'TRUE' && readerCard?.type === 'gig_list' && items.some((item) =>
    !item.reasons.some((reason) => reason.field !== 'exists' && reason.verdict === 'TRUE'));
  return { verdict: uncheckedOffer ? 'UNVERIFIED' : verdict, items, ...(uncheckedOffer ? { uncheckedOffer } : {}) };
};

// Dec 3: jcode's cost check passed while the benchmark was contested in the headline check.
// A headline check can withhold a clean card verdict, without assigning a negative verdict.
export const guardCardHeadline = (card, checks) => {
  if (!card) return card;
  const unresolved = (checks || []).filter((c) => c && c.main !== false && c.status !== 'supported');
  return card.verdict === 'TRUE' && unresolved.length
    ? { ...card, verdict: 'UNVERIFIED', uncheckedHeadline: unresolved.map((c) => c.claim) }
    : card;
};

const listingKey = (url) => {
  const m = String(url || '').match(/^https?:\/\/(?:www\.)?([^/?#]+)(\/[^?#]*)?(\?[^#]*)?/i);
  return m ? m[1].toLowerCase() + (m[2] || '').replace(/\/+$/, '') + (m[3] || '') : '';
};

// Dec 3: Headline's internship was contradicted using a different employer's job ad.
// With an exact role in scope, only a source for that resolved offer can settle it.
// Dec 7: the organiser's own site also speaks for its offer. The exact-URL gate discarded 2-4 of 4
// checks on 7 reels (LangChain's course page, Anthropic's Claude Corps page) because the quote came
// from another page of the same site. Shared job boards host many employers, so there the
// employer's path must match too (the Dec 3 case was a different employer's ad).
const SHARED_BOARD = /(^|\.)(greenhouse\.io|lever\.co|workable\.com|ashbyhq\.com|rippling\.com|smartrecruiters\.com|myworkdayjobs\.com)$/i;
// Boards whose URL path does not name the employer: only the exact listing counts there.
const EXACT_ONLY = /(^|\.)(linkedin\.com|indeed\.[a-z.]+|naukri\.com|internshala\.com|wellfound\.com|unstop\.com|glassdoor\.[a-z.]+|foundit\.in|monster\.com)$/i;
const offerSite = (url) => {
  const m = String(url || '').match(/^https?:\/\/(?:www\.)?([^/?#]+)(?:\/([^/?#]+))?/i);
  if (!m) return '';
  const host = m[1].toLowerCase();
  if (EXACT_ONLY.test(host)) return '';
  return SHARED_BOARD.test(host) ? (m[2] ? host + '/' + m[2].toLowerCase() : '') : host;
};
export const matchesOfferSource = (listingUrl, sourceUrl) => {
  const key = listingKey(listingUrl);
  if (key && key === listingKey(sourceUrl)) return true;
  const site = offerSite(listingUrl);
  return Boolean(site && site === offerSite(sourceUrl));
};

// Hybrid (Nov 30 gate audit): the card checks each named tool/site, the old flow checks the
// headline promise ("hired in 2 days", "$15 per song"). The post gets the worse of the two;
// when one side could not check, the other decides.
const OPEN = (v) => !v || v === 'UNVERIFIED' || v === 'CANNOT_TELL' || v === '-';
// Goal (Nov 28): no false facts, and an honest reel is never called bad. Only the card's sourced
// facts can make a reel MISLEADING / FAKE; the old flow's headline judgment can raise it to HYPE at
// most (Nov 30 gate: its MISLEADING on Fliki and Genspark reels were honest reels).
const BAD = (v) => v === 'MISLEADING' || v === 'FAKE';
export const combineVerdicts = (cardV, oldV, blockTrue = false) => {
  const o = OPEN(oldV) ? null : BAD(oldV) ? 'HYPE' : oldV;
  if (OPEN(cardV)) return !o || (blockTrue && o === 'TRUE') ? 'UNVERIFIED' : o;
  // Dec 4: a card with its own verdict keeps it. The old flow's HYPE raised it on 9-10 train
  // reels per run (99b9339, Dec 4 fix) and was right on none. The old verdict still decides
  // when the card could not check.
  return cardV;
};

// Dec 7: the post's checkable promises (free, pay, who can join, fee, hardware, ...) that no card
// check covered, as "Item: slot". A check counts for the slot when a reason of a matching field exists.
const SLOT_FIELDS = { cost: ['cost', 'promise'], pay: ['pay', 'users_pay'], who_can_join: ['india', 'age', 'requirements'], cost_to_join: ['cost_to_join'], pays_in: ['pays_in'], needs: ['needs'], license: ['license'], safety: ['safety'], open_now: ['open_now'], payout: ['pays_in'] };
export const uncheckedPromises = (card) => {
  const out = [];
  ((card && card.promises) || []).forEach((p, i) => {
    const item = ((card && card.items) || [])[i] || {};
    const seen = new Set((item.reasons || []).map((r) => r.field));
    for (const slot of Object.keys(p.promises || {})) {
      const fields = SLOT_FIELDS[slot];
      if (fields && p.promises[slot] && !fields.some((f) => seen.has(f))) out.push(`${p.name || item.name}: ${slot}`);
    }
  });
  return out;
};

// Dec 7 (fix 1): the hybrid verdict is decided in ONE place and every step is recorded, so a
// trace shows which rule set the verdict (stage audit: 9 of 11 right reels were right by luck,
// and nothing recorded which rule decided). Same order and rules as before; a card that crashed
// ('ERROR') now counts as "could not check" instead of becoming the verdict.
export const decideVerdict = ({ cardV, oldV, modelV = null, blockTrue = false, checks = [], catches = null, unchecked = [], cardType = null, cardItems = null, slogan = null }) => {
  const card = cardV === 'ERROR' ? null : cardV;
  let v = combineVerdicts(card, oldV, blockTrue);
  const steps = [{ rule: OPEN(card) ? 'old-flow' : 'card', to: v, why: `card=${cardV || '-'} old=${oldV || '-'}${blockTrue ? ' (unchecked offer)' : ''}` }];
  const set = (rule, to, why) => { steps.push({ rule, from: v, to, why }); v = to; };
  const hype = ['TRUE', 'UNVERIFIED'].includes(v) ? unsupportedOutcome(checks) : null;
  if (hype) set('hype-outcome', 'HYPE', 'promise not supported: ' + hype);
  // Dec 7: the card could not check what made the user click (free, pay, who can join, fee), so the
  // old flow's TRUE is not a confirmation of it. Offline (card UNVERIFIED + old TRUE): right 4, wrong 10;
  // the 10 were labelled PARTIALLY_TRUE or MISLEADING (NVIDIA $125 exam, Contra fees, Kaggle v3-8).
  if (v === 'TRUE' && OPEN(card) && unchecked.length) set('promise-unchecked', 'PARTIALLY_TRUE', 'could not confirm: ' + unchecked.join('; '));
  // Dec 12 (OPPORTUNITY_PLAN O4): an opportunity/gig card's own TRUE does not cover a key promise (pay, who can
  // join, cost to join) the official pages never answered: not confirmed = at most PARTIALLY_TRUE, never worse.
  // Tool cards not included (saved runs: ~10 tool reels would change, labels weak). Dgsw1kEt__U: free + open
  // confirmed, "who can join" (strict maintainer criteria) not -> was TRUE.
  const keyGap = unchecked.filter((u) => /: (?:pay|who_can_join|cost_to_join)$/.test(u));
  if (v === 'TRUE' && card === 'TRUE' && ['opportunity', 'gig', 'gig_list'].includes(cardType) && keyGap.length) set('promise-unconfirmed', 'PARTIALLY_TRUE', 'official pages do not confirm: ' + keyGap.join('; '));
  // Dec 12 (O2 replay): the card checks only its own questions; when the claim check found a problem in the post's
  // OTHER claims, an opportunity/gig card's TRUE is not a clean TRUE (DgK7-9vBXEw: free courses confirmed, the
  // "free certificate" is a $125 exam, labelled MISLEADING, came out TRUE). Saved runs: only DgK7 changes. Tools not
  // included (~12 tool reels, mostly unlabelled).
  if (v === 'TRUE' && card === 'TRUE' && ['opportunity', 'gig', 'gig_list'].includes(cardType) && ['PARTIALLY_TRUE', 'HYPE', 'MISLEADING'].includes(oldV)) set('other-claims', 'PARTIALLY_TRUE', `card questions confirmed, other claims not (claim check: ${oldV})`);
  // Dec 22: slogan = the unconfirmed line on screen of a post whose tool was found by that line (hashtagSubject.js).
  const head = v === 'TRUE' ? unconfirmedHeadline(checks) || slogan : null;
  if (head) set('headline', 'PARTIALLY_TRUE', 'main claim could not be confirmed: ' + head);
  if (v === 'TRUE' && catches && catches.length) set('catch', 'PARTIALLY_TRUE', catches.map((c) => c.catch).join('; '));
  // Dec 16: the card asks only its own questions (free, licence, pay ...), so its TRUE does not answer the claim
  // check's HYPE. Last, so every rule above (the catch too) still wins. Only HYPE over TRUE: keeping the old flow's
  // MISLEADING too, or raising PARTIALLY_TRUE, called honest posts worse on practice.
  if (v === 'TRUE' && card === 'TRUE' && oldV === 'HYPE') set('old-hype', 'HYPE', 'the facts checked are right, but the full check found the post oversells them');
  // Dec 18: a list of real platforms (or a real programme) was shown UNVERIFIED: every site the card checked exists,
  // none is flagged, only pay / work is not confirmed on official pages (the Dec 3 gig_list rule then makes the card
  // UNVERIFIED, and the old flow said UNVERIFIED too). That tells the user nothing; "sites are real, pay not
  // confirmed" does. A single earning site keeps the strict rule (unknown earn-by-tasks sites are where scams are).
  // Offline (trace/exists_only_count.cjs, variant B): fresh 5 fixed / 0 broke, practice 2 / 0, exam v2 0 / 0, adj 1 / 0.
  const items = Array.isArray(cardItems) ? cardItems : [];
  if (v === 'UNVERIFIED' && card === 'UNVERIFIED' && items.length && !(cardType === 'gig' && items.length === 1)
    && !items.some((i) => ['PARTIALLY_TRUE', 'HYPE', 'MISLEADING', 'FAKE'].includes(i && i.verdict))
    && items.some((i) => ((i && i.reasons) || []).some((r) => (r.field === 'exists' || r.field === 'alive') && r.verdict === 'TRUE'))) {
    set('exists-only', 'PARTIALLY_TRUE', 'the sites are real; what they pay or offer is not confirmed on their official pages');
  }
  // Dec 16: a proven-false main claim was outvoted by the post's true claims, or covered by the card's own questions,
  // and shown PARTIALLY_TRUE (10 of 24 planted lies). Both signals are needed: without the judge model's own
  // MISLEADING, 5-6 honest practice reels turned red. HYPE, never MISLEADING. Last, so no rule above softens it.
  const falseClaim = (checks || []).find((c) => c && c.main && c.status === 'contradicted');
  if (falseClaim && BAD(modelV) && (OPEN(v) || RANK[v] < RANK.HYPE)) set('false-claim', 'HYPE', 'a main claim is false: ' + falseClaim.claim);
  return { verdict: v, steps };
};
