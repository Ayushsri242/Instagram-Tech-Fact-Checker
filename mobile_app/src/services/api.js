import axios from 'axios';
import { NativeModules } from 'react-native';
import { getGroqApiKey, loadExaKeyIntoNative, getGithubToken } from './secrets';
import { getOfflineMode, saveApiLimits, getApiLimits } from './storage';
import { runVerifiers, fillMissingPageText, readPage, setGithubToken } from './verifiers';
import { logRun } from './runlog';
import { shownVerdict } from './verdicts';
import { markRun, clearRun } from './crashLog';
import { trace, shortRef } from './trace';
import { jobStage, setJobNote, getJobState } from './jobState';
import { fillToolCard } from './card';
import { fillOppCard, parsePay as parseOppPay, payInUnit, REQ_CATS, keepCodeFieldsOnly } from './opp_card';
import { quoteInPassage, numbersAgree } from './quoteMatch';
import { findCatches } from './catch';
import { limitLinesFirst, limitLines, ownBrandPage, limitLinesOn, postLimitLines, limitsNearValues, FREE_PROMISE, COST_LINE, oldLimits } from './limitLines';
import { officialSpec, sourceKind, postShingles, echoShare, ACHIEVEMENT } from './sources';
import { dropUnstatedPromises } from './valueEvidence';
import { onlyInHashtag, screenSlogans, productBySlogan, renameSubject, withoutSlogans, unprovenSlogan } from './hashtagSubject';
import { toolVerdict, oppVerdict, matchesOfferSource, decideVerdict, uncheckedPromises } from './card_verdict';

const { TechFactChecker } = NativeModules;

// Groq only. Every test set was run on Groq, and its key also covers the
// Whisper transcription the native side does, so a second provider would mean
// a second key for half the pipeline. Six other providers lived here, untested.
//
// One key, one model per job. Groq's free tier allows 8,000 tokens PER MINUTE
// PER MODEL (measured Oct 7: each model reports its own x-ratelimit-limit-tokens
// and its own remaining count). A big carousel's claim extraction alone used
// 7,213 tokens on gpt-oss-120b, most of it hidden reasoning, so the verdict
// call that followed in the same minute was rate limited and the run died.
// Splitting the two calls across two models gives each its own minute. The
// user still pastes a single key.
//
// Measured on 8 recorded posts with the same prompt:
// - qwen3.8-27b extracts claims better (5 wins, 3 ties, 0 losses: no dock or
//   folder junk, no dependency noise), with no hidden reasoning, half the
//   tokens, 2-4x faster.
// - gpt-oss-120b stays the judge for the verdict.
// - gpt-oss-20b is out: on a 5,000-token prompt it spent its whole output on
//   hidden reasoning (finish_reason=length) and returned an EMPTY answer - the
//   "No JSON object in model reply" failures.
// Do not add a model from memory: 'llama-3.3-70b-versatile' was added that way
// and returned model_not_found. Check GET /openai/v1/models first.
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const MODEL_CHAINS = {
  extract: ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b'],
  verdict: ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b'],
  claims: ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b'],
  chat: ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b'],
  card: ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b'],
};
const shortModel = (m) => String(m).split('/').pop();

// Which model answered each job in the current analysis, for the run log.
let modelsUsed = {};
// Set when the last run's web searches hit a bot check; the bubble queue then
// waits longer before the next reel (rapid runs are what trip the checks).
let lastSearchBlocked = false;
// Dec 16: what to tell the user when Exa did not answer because of their key (the search health
// line carries Exa's HTTP code). Nothing for timeouts or no internet: there is nothing to act on.
export const exaNotice = (health) => {
  const code = (String(health || '').match(/exa_failed=\[[^\]]*?HTTP (401|402|403|429)/) || [])[1];
  // Dec 21: the Tavily backup answered, so the check still had web search; say only what to fix.
  if (code && /tavily=[1-9]/.test(String(health || ''))) {
    return code === '401' || code === '403'
      ? 'Exa did not accept your key; this check used the Tavily backup search. Check the Exa key in Settings.'
      : 'Your Exa search limit is used up; this check used the Tavily backup search.';
  }
  if (code === '402') return 'Your Exa search limit is used up, so this check had little or no web search. Add another Exa key in Settings, or wait for your Exa credits to reset.';
  if (code === '429') return 'Exa is limiting your searches right now, so this check had little or no web search. Wait a bit and check again, or use another Exa key in Settings.';
  if (code === '401' || code === '403') return 'Exa did not accept your key, so this check had little or no web search. Check the key in Settings.';
  return null;
};
export const searchCooldownMs = () => (lastSearchBlocked ? 30000 : 0);
// Why a backup model answered, per job (Nov 29); goes into the models column of the run log.
let modelFallbacks = [];
export const resetModelsUsed = () => { modelsUsed = {}; modelFallbacks = []; };
export const cardModelUsed = () => modelsUsed.card || '';
const describeModelsUsed = () =>
  Object.keys(modelsUsed).map((k) => k + '=' + modelsUsed[k]).join(' ') +
  (modelFallbacks.length ? ' | backups used: ' + modelFallbacks.join('; ') : '');

// Groq keys start with gsk_. Anything else is a key for some other service.
export const isGroqKey = (apiKey) => String(apiKey || '').trim().startsWith('gsk_');

// Providers that reject response_format still answer with prose or a fenced
// code block around the JSON. Cut to the outermost braces before parsing.
export const parseJsonLoose = (raw) => {
  const text = (raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('No JSON object in model reply: ' + text.slice(0, 200));
  return JSON.parse(text.slice(start, end + 1));
};

// Groq states the wait in the error ("Please try again in 10.5075s"). Limits
// are per model (measured Oct 7), so callGroq waits and retries the same model
// once, then moves to the next model, which has its own budget.
const rateLimitWaitMs = (error) => {
  const data = error?.response?.data;
  const code = data?.error?.code;
  const msg = data?.error?.message || '';
  // Output tokens per minute (OTPM). The free tier also caps how many tokens a
  // model may WRITE per minute; when several long answers land in one minute
  // Groq refuses the next with a 413 "expected output tokens exceed the
  // enforced limit" - yet the same request succeeds in a fresh minute (measured
  // Oct 7: 3,000 output tokens fine on its own). So wait it out like a 429.
  // Only when the minute is USED UP ("Used 1000, Requested 331") - a reply that
  // alone is expected to exceed the cap ("Limit 1000, Requested 1501", no
  // "Used") is refused again after waiting; go straight to the next model.
  const outputLimit = /output tokens per minute|OTPM/i.test(msg) && /\bUsed\s+\d+/i.test(msg);
  // A DAILY limit ("tokens per day (TPD) ... try again in 7m21.072s"): never
  // wait in the run. The old pattern read "21.072s" out of "7m21.072s", waited
  // 21 s and was refused again. Go straight to the next model.
  if (/per day|\bTPD\b|\bRPD\b/i.test(msg)) return 0;
  if (error?.response?.status !== 429 && code !== 'rate_limit_exceeded' && !outputLimit) return 0;
  // An INPUT too large for the per-minute limit fails again however long we
  // wait; the caller must split instead.
  if (!outputLimit && /reduce your message size/i.test(msg)) return 0;
  const m = msg.match(/try again in ([\d.]+)\s*s/i);
  const seconds = m ? parseFloat(m[1]) : (outputLimit ? 60 : 5);
  return Math.min(Math.ceil(seconds * 1000) + 500, 61000);
};

// Rescue a JSON reply that was cut off or broken near the end: keep everything
// up to the last complete object and close the brackets. On Oct 7 a long-list
// extraction came back with a broken last array item and the whole run failed
// over one item.
export const salvageJson = (raw) => {
  const text = String(raw || '');
  const start = text.indexOf('{');
  if (start === -1) return null;
  for (let cut = text.lastIndexOf('}'); cut > start; cut = text.lastIndexOf('}', cut - 1)) {
    const body = text.slice(start, cut + 1);
    const stack = [];
    let inString = false, escaped = false;
    for (const ch of body) {
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{' || ch === '[') stack.push(ch);
      else if (ch === '}' || ch === ']') stack.pop();
    }
    if (inString) continue;
    const closers = stack.reverse().map((c) => (c === '{' ? '}' : ']')).join('');
    try {
      return JSON.parse(body.replace(/,\s*$/, '') + closers);
    } catch (e) {
      // try an earlier cut
    }
  }
  return null;
};

// Native wait: React Native pauses JS timers while the app is in the
// background, so a setTimeout here would hang a rate-limited background run.
export const sleep = (ms) =>
  TechFactChecker?.sleep ? TechFactChecker.sleep(ms) : new Promise((r) => setTimeout(r, ms));

// Groq states durations as "2m59.56s", "7.66s" or "1h2m3s".
export const parseResetMs = (value) => {
  const s = String(value || '').trim();
  if (!s) return null;
  let ms = 0, matched = false;
  for (const m of s.matchAll(/([\d.]+)\s*(h|ms|m|s)/g)) {
    matched = true;
    const n = parseFloat(m[1]);
    ms += m[2] === 'h' ? n * 3600000 : m[2] === 'm' ? n * 60000 : m[2] === 's' ? n * 1000 : n;
  }
  return matched ? Math.round(ms) : null;
};

// What the Home header shows. Groq's headers mean two different things, and the
// old display only ever showed the one that does not matter:
//
//   *-requests  -> requests per DAY    (the old "N reqs left")
//   *-tokens    -> tokens per MINUTE   (8,000 on the free tier - the wall this
//                                       app actually hits)
//
// It was also only saved after a SUCCESSFUL call, so a 429 - the one moment the
// number matters - never updated it, and it never expired, so yesterday's count
// sat on the screen indefinitely. Every response is recorded now, failures
// included, with the moment each window resets.
// One line for the Home header. A window whose reset time has passed is shown
// as full rather than at its last recorded value: nothing was spent since, and
// the old display left a stale count on screen for as long as the app was idle.
//
// Two models now, each with its OWN per-minute and per-day budget (qwen reads
// the post, gpt-oss-120b judges it). Showing whichever answered last could
// read "8k/8k" while the other was nearly spent, so each is shown by its job:
//   Reader 6.2k · Judge 3.1k of 8k/min
//   982 runs left today
// "Runs left" is the lower of the two daily counts - a run needs both.
const LIMIT_LABELS = { 'qwen3.8-27b': 'Reader', 'gpt-oss-120b': 'Judge' };
const limitState = (rec, now) => {
  if (!rec || !rec.timestamp || now - rec.timestamp > 36 * 3600000) return null; // stale: meaningless
  const n = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
  const tokLimit = n(rec.limitTokens);
  let tokLeft = n(rec.remainingTokens);
  if (tokLimit !== null && rec.tokensResetAt && now >= rec.tokensResetAt) tokLeft = tokLimit;
  const reqLimit = n(rec.limitRequests);
  let reqLeft = n(rec.remainingRequests);
  if (reqLimit !== null && rec.requestsResetAt && now >= rec.requestsResetAt) reqLeft = reqLimit;
  return { tokLimit, tokLeft, reqLimit, reqLeft };
};
const shortCount = (v) => (v >= 1000 ? (v / 1000).toFixed(v >= 10000 ? 0 : 1).replace(/\.0$/, '') + 'k' : String(v));

export const describeLimits = (limits, now = Date.now()) => {
  if (!limits) return null;
  // Records saved before the split: one model, the old one-line format.
  // (Those came from gpt-oss-120b, the only model then - the judge.)
  const byModel = limits.byModel || (limits.timestamp ? { 'gpt-oss-120b': limits } : {});
  const tokParts = [];
  let tokLimitShown = null;
  let runsLeft = null;
  for (const [model, rec] of Object.entries(byModel)) {
    const st = limitState(rec, now);
    if (!st) continue;
    if (st.tokLeft !== null && st.tokLimit !== null) {
      tokParts.push((LIMIT_LABELS[model] || model) + ' ' + shortCount(st.tokLeft));
      tokLimitShown = st.tokLimit;
    }
    if (st.reqLeft !== null) runsLeft = runsLeft === null ? st.reqLeft : Math.min(runsLeft, st.reqLeft);
  }
  // Two short lines: the header slot between History and Settings is narrow.
  // The second line used to be "982 runs left today" - Groq's REQUEST count,
  // which never runs out first. The daily TOKEN count does (Oct 7), and Groq
  // never reports it, so it is our own tally of the last 24 hours.
  const lines = [];
  // Oct 13: "Reader 8k · Judge 8k of 8k/min" read as used-up; say "left".
  if (tokParts.length) lines.push('Left this minute: ' + tokParts.join(' · ') + ' of ' + shortCount(tokLimitShown));
  const usage = limits.usage || {};
  const dayParts = [];
  let dayLimit = DAILY_TOKEN_LIMIT;
  for (const model of Object.keys(LIMIT_LABELS)) {
    if (!usage[model]) continue;
    dayParts.push(LIMIT_LABELS[model] + ' ' + shortCount(usedToday(usage[model], now)));
    dayLimit = usage[model].limit || dayLimit;
  }
  if (dayParts.length) lines.push('Used today: ' + dayParts.join(' · ') + ' of ' + shortCount(dayLimit));
  else if (runsLeft !== null) lines.push(runsLeft + ' runs left today');
  return lines.length ? lines.join('\n') : null;
};

// How long the bubble queue should pause before the next reel, from the
// budgets Groq reported, instead of a fixed 60 s. A run needs roughly this many
// tokens from each model within a minute (measured Oct 7: extraction 1-7k on
// qwen, verdict ~5-6k on gpt-oss-120b). If a model has that much left, or its
// minute has already reset, no wait for it. Capped at 60 s; with no numbers yet
// it does not wait - callGroq still waits out any rate limit it meets.
const RUN_NEEDS = { 'qwen3.8-27b': 4000, 'gpt-oss-120b': 6000 };
// The same reading for one model: how long until it has `need` tokens left in
// its current minute (0 if it already has, or nothing is known yet).
const modelWaitMs = (model, need, now = Date.now()) => {
  const key = shortModel(model);
  const rec = limitsByModel && limitsByModel[key];
  const st = limitState(rec, now);
  if (!st || st.tokLeft === null || st.tokLeft >= need) return 0;
  return rec.tokensResetAt && rec.tokensResetAt > now ? Math.min(rec.tokensResetAt - now + 1000, 61000) : 0;
};

export const nextRunWaitMs = (now = Date.now()) => {
  let wait = 0;
  for (const [model, need] of Object.entries(RUN_NEEDS)) {
    const rec = limitsByModel && limitsByModel[model];
    const st = limitState(rec, now);
    if (!st || st.tokLeft === null || st.tokLeft >= need) continue;
    if (rec.tokensResetAt && rec.tokensResetAt > now) wait = Math.max(wait, rec.tokensResetAt - now + 1000);
  }
  return Math.min(wait, 60000);
};

// The latest numbers per model, loaded once from storage and kept in memory.
let limitsByModel = null;
const recordLimits = async (headers, model) => {
  const h = headers || {};
  const get = (k) => h[k] !== undefined ? h[k] : (typeof h.get === 'function' ? h.get(k) : undefined);
  const limitRequests = get('x-ratelimit-limit-requests');
  const remainingRequests = get('x-ratelimit-remaining-requests') || get('x-ratelimit-remaining');
  if (remainingRequests === undefined || remainingRequests === null) return;
  const now = Date.now();
  const requestsResetMs = parseResetMs(get('x-ratelimit-reset-requests') || get('x-ratelimit-reset'));
  const tokensResetMs = parseResetMs(get('x-ratelimit-reset-tokens'));
  const rec = {
    remainingRequests,
    limitRequests: limitRequests || null,
    remainingTokens: get('x-ratelimit-remaining-tokens') || null,
    limitTokens: get('x-ratelimit-limit-tokens') || null,
    requestsResetAt: requestsResetMs !== null ? now + requestsResetMs : null,
    tokensResetAt: tokensResetMs !== null ? now + tokensResetMs : null,
    timestamp: now,
  };
  try {
    // Loads both halves of the saved record; saving only byModel here would
    // wipe the daily usage log kept alongside it.
    await loadUsage();
    limitsByModel[shortModel(model)] = rec;
    await saveUsage();
  } catch (e) {
    // The header line is a convenience; never let it break a call.
  }
};

// Extra instructions for one model on one job. When gpt-oss-120b stands in as
// the READER it ignored rules qwen follows (Oct 9, 10 saved reels): it listed
// background apps (TikTok, Render), the creator's handle, a watermark site
// (gittrend.io) and every model a tool merely supports, and it copied OCR typos
// ("ninimind", "enClaude") that qwen repaired. Same prompt, so the backup gets
// these spelled out instead of falling back less often (waiting adds a minute).
const MODEL_HINTS = {
  'extract:gpt-oss-120b': [
    'STRICT RULES FOR THIS ANSWER:',
    '- tools = ONLY what the post is about or tells the viewer to use. Not apps visible in the background, not the creator\'s own @handle or name, not a watermark or site name printed on every slide, not every model or service a tool merely supports.',
    '- OCR text has typos. Write each name the way the product spells it: if the slides say "ninimind" or "enClaude", the product is "MiniMind" or "OpenClaude". Use the clearest spelling the post itself shows.',
    '- When unsure whether something is a tool, leave it out.',
  ].join('\n'),
};
const withModelHints = (messages, job, model) => {
  const hint = MODEL_HINTS[job + ':' + shortModel(model)];
  if (!hint) return messages;
  return messages.map((m, i) => (i === messages.length - 1 && m.role === 'user' ? { ...m, content: m.content + '\n\n' + hint } : m));
};

// Searches for a post. A list post gets one search per item FIRST, then the
// model's own queries: with a flat cap of 10, items 7-10 of a 10-item list
// often got no search of their own, never reached the evidence, and showed as
// unverified (Oct 9). Searching is free (no AI tokens), so allow up to 16.
const listQueries = (claimsData, isList) => {
  const own = (claimsData.search_queries || []).filter(Boolean);
  if (!isList) return own.slice(0, 10);
  const perItem = (claimsData.tools || []).filter((t) => t && t.name).map((t) =>
    t.github_repo && t.github_repo !== 'null' ? t.github_repo + ' github' : t.name + (t.domain_url && t.domain_url !== 'null' ? ' ' + t.domain_url : ' official'));
  const seen = new Set();
  const out = [];
  for (const q of [...perItem, ...own]) {
    const k = q.toLowerCase();
    if (!seen.has(k)) { seen.add(k); out.push(q); }
  }
  return out.slice(0, Math.min(16, Math.max(10, perItem.length + 3)));
};

// Search recipes (Nov 20, step A.1 of the accuracy plan). On the 37 dev posts
// the key page never reached the judge on ~1/3: the model wrote vague queries
// ("Remote Work Platform (Unidentified) reviews trustpilot"). Code now writes
// the first queries from what was extracted, by claim type; drafted by agy,
// tested on Exa: the key source (or an equivalent official page) was reached
// on ~25 of the 28 missed dev posts. " ||exa:" carries Exa filters
// (domains=..;category=news;since=<days>); other engines drop it.
const JOB_RE = /\b(hiring|internship|intern|vacanc(?:y|ies)|recruitment|job openings?|apply now|fresher|stipend|careers?)\b/i;
const COURSE_RE = /\b(free course|certificat(?:e|ion)|skill ?builder|learn(?:ing)? path|bootcamp|training)\b/i;
const HW_RE = /\b(gpu|vram|run(?:s)? locally|local(?:ly)?|no expensive hardware|on your laptop|offline)\b/i;
const FREE_RE = /\b(free|unlimited|no cost|giveaway|premium for free)\b/i;
const OPEN_RE = /\bopen[- ]?source\b/i;
// Nov 21: searches follow what the post CLAIMS about each tool, not how famous
// it is. A tool named in passing ("works with Codex") gets no searches; the
// subject gets "<name> <what to check>" on its own site and the news, and
// GitHub/licence searches only when the claim is about the code. On the dev
// run, "Claude Code github / license / official" took the seats meant for
// the post's real subject.
export const PAYMENT_RE = /^(paypal|payoneer|upi|paytm|phonepe|google pay|gpay|stripe|wise|venmo|cash ?app|zelle|skrill|bank transfer|visa|mastercard|crypto|usdt|bitcoin)$/i;
const CODE_RE = /\b(open[- ]?source|github|repo(?:sitory)?|self[- ]?host(?:ed)?|install|cli|library|framework|released?|launch(?:ed)?|new model|weights)b/i;
const shortWords = (s, n) => String(s || '').replace(/["'“”]/g, '').split(/\s+/).filter(Boolean).slice(0, n).join(' ');
export const subjectTools = (claimsData) => {
  const all = ((claimsData && claimsData.tools) || []).filter((t) => t && t.name);
  const subj = all.filter((t) => String(t.role || '').toLowerCase() !== 'mention');
  return (subj.length ? subj : all.slice(0, 1));
};
// ---- Money facts (Nov 26) ----
// Like GitHub facts for tech: a money claim is settled on the platform's own
// pay/jobs/apply page. Its site is the one the claim reader names for it, if any.
const hostOf = (u) => String(u || '').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0];
export const moneyDomain = (platform, claimsData) => {
  const k = String(platform || '').toLowerCase();
  const t = ((claimsData && claimsData.tools) || []).find((x) => x && String(x.name || '').toLowerCase() === k);
  const d = t && t.domain_url && t.domain_url !== 'null' ? hostOf(t.domain_url) : '';
  return /\.[a-z]{2,}$/.test(d) ? d : '';
};
// A row from the platform's own site: its host is the named site, or carries
// the platform's name ("opentrain.ai" for OpenTrain AI). Review sites never are.
const REVIEW_HOST = /trustpilot|reddit|duckduckgo|google\.|bing\.|youtube|facebook|quora|medium\.com|linkedin|glassdoor|indeed/;
export const isOfficialRow = (row, platforms, claimsData) => {
  const h = hostOf(row && row.url);
  if (!h || REVIEW_HOST.test(h)) return false;
  return (platforms || []).some((p) => {
    const d = moneyDomain(p, claimsData);
    if (d && (h === d || h.endsWith('.' + d))) return true;
    const k = flatKey(String(p).split(/\s+/)[0]);
    return k.length >= 4 && flatKey(h.split('.').slice(-2, -1)[0] || '').startsWith(k.slice(0, Math.max(4, k.length - 2)));
  });
};
// Pay lines from an official page go first, so the judge and the passages see
// "$80-$120/hr" rather than the page's menu.
const PAY_LINE = /(\$|₹|€|£|\busd\b|\binr\b|\brs\.?\s?\d)[\s\d,.-]*\d|\bper (hour|task|test|minute|audio hour|study|video)\b|\/\s?(hr|hour|task)\b/i;
export const payLinesFirst = (rows, platforms, claimsData) => {
  for (const r of rows || []) {
    if (!isOfficialRow(r, platforms, claimsData) || !r.pagePreview || /^Official pay lines:/.test(r.pagePreview)) continue;
    const lines = String(r.pagePreview).split(/(?<=[.!?])\s+|\s{2,}|\n+/).filter((s) => PAY_LINE.test(s) && s.length < 260);
    if (lines.length) r.pagePreview = 'Official pay lines: ' + [...new Set(lines)].slice(0, 6).join(' | ').slice(0, 700) + ' || ' + r.pagePreview;
    r.official = true;
  }
};

// Dec 8 (fix B): what limitLines.js needs: the post text (own-page test), its promises, product names.
export const limitLineOpts = (claimsData, postText) => {
  const items = (claimsData && claimsData.card && claimsData.card.items) || [];
  const promiseText = [
    ...items.flatMap((i) => Object.values(i.promises || {}).filter((v) => v && typeof v !== 'object')),
    ...fixedClaims(claimsData || {}),
  ].join(' ');
  // Only the card's item names are not promise words. Tool names stay (Dec 8 replay: excluding them
  // dropped "Ollie ... only available on the cloud version" and "OpenCode and Codex executors").
  const names = items.map((i) => i.name).filter(Boolean).map(String);
  return { postText, promiseText, names };
};

// The claims every run checks: the extraction's own list (cached, so the same each run); 4 at most,
// so the per-claim check stays small. The first one is the headline (the extractor puts it first).
// Dec 8 (step 1, F1), measured on the extraction exam (30 train reels, key click promises mapped to
// extracted claims by 3 grader runs, selection scored by code): old rule 56/81 click promises checked,
// headline 22/30 -> now 62/81, 25/30, same 4 claims per reel; 6 gained, 0 lost.
// - Figures count as words: "Pays $18,000 a month" (R27's headline) was dropped as a 2-word label.
// - Post order kept (the extractor puts the headline first); trivia goes last and is never the headline
//   (stars, versions, release dates, badges, "built in Rust"); a repeat of an earlier claim's template
//   ("Pay rate $80 for 25-49 objects") goes after the other claims; a claim said twice is kept once.
// - Short labels (2 words) only with a figure or a key promise word ("MIT licensed", "Free certificate").
// Tried and dropped: ranking seats by type (pay/free/licence first) - 7 gained, 7 lost (feature promises
// pushed out by claims that merely contain a key word).
const KEY_PROMISE = /\bfree\b|\$0\b|\bno (?:card|credit card|api key|account|sign-?up|login|fees?|commission|degree|experience)\b|open[- ]?source|licen[cs]e|\bMIT\b|apache|\bGPL|\brequire[sd]?\b|\bneeds?\b|\bremote\b|\bglobal\b|worldwide|\bGPU\b|VRAM|\bRAM\b|offline|locally|paid plan|subscription|premium|credits?\b|deadline|stipend|fellowship|fully funded|scholarship/i;
const TRIVIA = /\d[\d.,]*\s*k?\+?\s*(?:stars?|forks?|downloads?|followers?|views?|likes?|watching|watchers?)\b|\b(?:stars?|forks?)\s*:?\s*\d|\b(?:built|written) (?:in|with)\b|\bavailable on\b|\b(?:released|accepted|published|launched) (?:on|by|in|at)\b|\b(?:release|version)\s*v?\d|\bv\d+(?:\.\d+)+\b|\bis from (?:19|20)\d\d\b|\bcodecov\b|\bcoverage\b|\bdiscord\b[^.]*\d|\d+\s+online\b/i;
// Years, dates and version numbers are not figures a viewer acts on.
const hasFigure = (c) => /\d/.test(String(c).replace(/\b(?:19|20)\d\d(?:[.\-/]\d{1,2}){0,2}\b|\bv?\d+(?:\.\d+){2,}\b/g, ''));
export const fixedClaims = (claimsData, cap = 4) => {
  const tokens = (c) => String(c || '').toLowerCase().split(/[^a-z0-9$₹%]+/).filter((w) => /[a-z0-9]/.test(w));
  const rank = (c) => (TRIVIA.test(c) ? 3 : 0);
  const keyWord = (c) => PAY_CLAIM.test(c) || ELIGIBILITY_CLAIM.test(c) || KEY_PROMISE.test(c);
  // A call to action ("Comment EYES to get the setup kit", "link in bio") is not a claim anyone can check.
  const CTA = /\bcomment(?:ing)?\b|\bDMs?\b|link in (?:the |my )?bio|\bin the comments?\b|\bfollow (?:me|us|for|@)|\bsave this\b/i;
  // 3+ words with letters, or a short pay/free/licence/eligibility claim ("Pays $18,000 a month", "MIT licensed").
  // A figure alone does not make a claim: "within 14 days", "3 underrated platforms" (DgCEx2, F2b replay).
  const letterWords = (c) => tokens(c).filter((w) => /[a-z]{2,}/.test(w)).length;
  const keep = (c) => !CTA.test(c) && (letterWords(c) >= 3 || (tokens(c).length >= 2 && keyWord(c)));
  // Same figures and mostly the same words = the same claim said twice ("Get paid $2,500 to watch..." /
  // "Pays $2,500 to watch...").
  const figs = (ts) => ts.filter((w) => /\d/.test(w)).sort().join(' ');
  const twice = (a, b) => {
    const A = new Set(a), B = new Set(b);
    const inter = [...A].filter((w) => B.has(w)).length;
    return figs(a) === figs(b) && (inter / new Set([...a, ...b]).size >= 0.6 || inter === Math.min(A.size, B.size));
  };
  const kept = [];
  const families = new Set();
  const pool = [];
  // F2: the post's click promises (with their limits) come first, then the claim list.
  const clicks = (claimsData && Array.isArray(claimsData.click_promises)) ? claimsData.click_promises : [];
  [...clicks, ...((claimsData && claimsData.claimed_features) || [])].forEach((c, i) => {
    const t = String(c || '').trim();
    const ts = tokens(t);
    if (!t || !keep(t) || kept.some((k) => twice(k, ts))) return;
    kept.push(ts);
    // A repeat of an earlier claim's template (same words, other figures) ranks half a step lower:
    // it still beats weaker claims ("Pay rate $80 for 25-49 objects" before "Potential to become a reviewer").
    const family = tokens(t).filter((w) => !/\d/.test(w)).join(' ');
    pool.push({ t, i, r: rank(t) + (families.has(family) ? 0.5 : 0) });
    families.add(family);
  });
  // The extractor's first claim stays the headline unless it is trivia ("yt-dlp has 211k stars").
  const pin = pool.length && pool[0].r < 3 ? 1 : 0;
  const out = pool.slice(0, pin);
  const rest = pool.slice(pin).sort((a, b) => a.r - b.r || a.i - b.i);
  for (const x of rest) if (out.length < cap) out.push(x);
  // A tool's role line ("Hosts the model weights") only when the post's own claims run out.
  const lines = ((claimsData && claimsData.tools) || []).map((t) => t && String(t.claim || '').trim()).filter((c) => c && tokens(c).length >= 3);
  for (const t of lines) if (out.length < cap && !kept.some((k) => twice(k, tokens(t)))) { out.push({ t }); kept.push(tokens(t)); }
  return out.map((x) => x.t);
};
// The judge's claim_checks laid onto the fixed list: same claims, same order.
// A check the judge wrote for a fixed claim keeps its status and quote;
// a fixed claim it skipped starts as not_found (the per-claim step checks it).
// Money posts (Nov 26, offline on run 45797116668: money safety 74% -> 89%,
// tech unchanged): only the PAY claims are main - "7 campaigns open" vs 5 made
// Megasheet MISLEADING while Scribie's "$48/hr" ($6 real) was outvoted.
const PAY_CLAIM = /(\$|₹|€|£|\brs\.?\s?\d|\bpay|\bpaid|\bearn|per hour|\/hr|per task|income|salary|lakh)/i;
// Who can join is main too (v2 labels, offline: safety 91% -> 92%, exact
// 43% -> 46%, no honest post called bad): "no age limit, school students can
// join" was caught as contradicted (min age 16-18) but counted as a side claim.
const ELIGIBILITY_CLAIM = /(\bage\b|\bstudents?\b|\banyone\b|\bno experience\b|\bbeginners?\b|\bno degree\b|\bfrom india\b|\bindians?\b|\bany country\b|\bworldwide\b|\bno skills?\b|\bminimum\b|\bqualif)/i;
// The size of a pay gap is checked by code, not taken from the word
// "contradicted" (Nov 27 dev run: "$100 for 30 min" vs "average $77" and
// "approx. ₹1,400/hr" vs "$50-115/hr" made honest posts MISLEADING). Rubric:
// real pay at or above the claim -> supported; up to 2x below -> exaggerated;
// more than 2x below stays contradicted (Scribie: $48 claimed, $6 real).
// Offline on 3 saved dev runs: only honest posts moved; money safety 83% -> 91%.
const INR_PER_USD = 85;
const dollarAmounts = (s) => {
  const out = [];
  for (const m of String(s || '').matchAll(/(\$|₹|rs\.?\s?|inr\s?|usd\s?)\s?(\d[\d,]*(?:\.\d+)?)(\s?k\b)?/gi)) {
    let v = parseFloat(m[2].replace(/,/g, '')) * (m[3] ? 1000 : 1);
    if (/₹|rs|inr/i.test(m[1])) v /= INR_PER_USD;
    if (v > 0) out.push(v);
  }
  return out;
};
// Dec 16: figures are compared in the same unit (Scribie "$0.80/min" vs "$5 to $20 per audio hour" was
// "supported" because 20 > 0.80). Minutes and hours convert; any other mismatch keeps the model's answer.
const payUnits = (s) => new Set([...String(s || '').matchAll(/(?:\bper|\/|\ban?|\beach)\s*(?:audio\s+|video\s+)?(minute|min|hour|hr|day|week|month|year|task|word|survey|session|project|post|video)s?\b/gi)]
  .map((m) => m[1].toLowerCase().replace(/^min$/, 'minute').replace(/^hr$/, 'hour')));
const PER_HOUR = { minute: 60, hour: 1 };
export const payGapStatus = (claim, quote) => {
  const a = dollarAmounts(claim), b = dollarAmounts(quote);
  if (!a.length || !b.length) return null;
  let claimed = Math.max(...a), real = Math.max(...b);
  const ua = payUnits(claim), ub = payUnits(quote);
  if (ua.size === 1 && ub.size === 1) {
    const [x] = ua, [y] = ub;
    if (x !== y) {
      if (!PER_HOUR[x] || !PER_HOUR[y]) return null;
      claimed *= PER_HOUR[x]; real *= PER_HOUR[y];
    }
  }
  if (real >= claimed * 0.95) return 'supported';
  return claimed / real <= 2 ? 'exaggerated' : 'contradicted';
};
export const alignClaimChecks = (checks, fixed, money = false) => {
  if (!fixed.length) return checks;
  const payIdx = money ? fixed.map((c) => PAY_CLAIM.test(c) || ELIGIBILITY_CLAIM.test(c)) : null;
  const isMain = (i) => !money || (payIdx.some(Boolean) ? payIdx[i] : i === 0);
  const flat = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const got = Array.isArray(checks) ? checks : [];
  return fixed.map((c, i) => {
    const m = got.find((x) => x && flat(x.claim) === flat(c)) || got[i] || {};
    return { ...m, claim: c, main: isMain(i), ...(m.claim && flat(m.claim) !== flat(c) && !got.find((x) => x && flat(x.claim) === flat(c)) ? { status: 'not_found', quote: undefined, source: undefined } : {}) };
  });
};

export const recipeQueries = (claimsData, post = {}) => {
  const text = [post.text || '', ...((claimsData && claimsData.claimed_features) || [])].join(' ');
  const tools = subjectTools(claimsData).slice(0, 4);
  const real = (v) => v && v !== 'null';
  const q = [];
  if (post.news) {
    const t0 = tools[0];
    const ev = claimsData.tech_name || (t0 && t0.name);
    if (ev) q.push(shortWords(ev + ' ' + ((t0 && t0.check) || ''), 10) + ' ||exa:category=news;since=45');
    if (ev && t0 && t0.check) q.push(ev);
    return q;
  }
  if (post.money) {
    for (const p of (post.platforms || []).filter((x) => !PAYMENT_RE.test(String(x).trim())).slice(0, 4)) {
      // Nov 26: the platform's OWN pay/jobs page settled ~37 of ~60 sources in
      // the money labels and reached the judge on 1 of 25 posts. Ask for it first.
      const dom = moneyDomain(p, claimsData);
      q.push(p + ' official pay rate jobs apply' + (dom ? ' ||exa:domains=' + dom : ''));
      q.push(p + ' how much does it really pay review');
      q.push(p + ' pay rate ||exa:domains=reddit.com');
    }
    return q;
  }
  for (const t of tools) {
    const dom = real(t.domain_url) ? String(t.domain_url).replace(/^https?:\/\//, '').split('/')[0] : null;
    const check = String(t.check || t.claim || '');
    const about = check + ' ' + (t.claim || '');
    const code = real(t.github_repo) || CODE_RE.test(about) || (tools.length === 1 && OPEN_RE.test(text));
    if (real(t.github_repo)) q.push(t.github_repo + ' github');
    if (check) q.push(shortWords(t.name + ' ' + check, 10) + (dom ? ' ||exa:domains=' + dom : ''));
    else if (dom) q.push(t.name + ' ||exa:domains=' + dom);
    if (!real(t.github_repo) && code && !dom) q.push(t.name + ' github ||exa:domains=github.com');
    if (JOB_RE.test(about) || (tools.length === 1 && JOB_RE.test(text))) q.push(t.name + ' careers apply job opening');
    if (COURSE_RE.test(about)) q.push(t.name + ' free course certificate official');
    if (HW_RE.test(about)) q.push(t.name + ' hardware requirements GPU VRAM');
    if (OPEN_RE.test(about) && !real(t.github_repo)) q.push(t.name + ' license');
    if (FREE_RE.test(about)) q.push(shortWords(t.name + ' ' + check, 10) + ' ||exa:category=news;since=60');
    if (FREE_RE.test(about) && dom) q.push(t.name + ' pricing ||exa:domains=' + dom);
  }
  return q;
};

// ---- Daily token tracker ----
//
// The free tier allows 200,000 tokens a day per model (measured Oct 7 from a
// refusal: "tokens per day (TPD): Limit 200000, Used 198300"), and Groq does
// NOT report the daily count in its headers - the limit was invisible until it
// failed three reels. So count it ourselves: every reply carries `usage`, and
// tokens served from Groq's prompt cache do not count. Kept per model over a
// rolling 24 hours (a refusal at 19:11 said "try again in 7m21s", so the
// window rolls rather than resetting at midnight), and re-anchored to Groq's
// own "Used" figure whenever a daily refusal states it.
const DAY_MS = 24 * 3600000;
export const DAILY_TOKEN_LIMIT = 200000;
let usageByModel = null;
// Dec 18: the tally was one for the whole app, so after a key swap the new key's amount left was
// unknown (the old key's use was shown). Now kept per key (its last 4 characters), per model.
let keyTag = null;
let usageByKey = null;
export const keyTagOf = (apiKey) => String(apiKey || '').trim().slice(-4);
let runTokens = {};
// Dec 21: Groq answers per model per run, so "checks left" can come from Groq's own requests-left count.
let runRequests = {};

const loadUsage = async () => {
  if (usageByModel) return;
  try {
    const saved = await getApiLimits();
    usageByModel = (saved && saved.usage) || {};
    if (!limitsByModel) limitsByModel = (saved && saved.byModel) || {};
    usageByKey = (saved && saved.usageByKey) || {};
    keyTag = (saved && saved.keyTag) || null;
  } catch (e) {
    usageByModel = {};
    if (!limitsByModel) limitsByModel = {};
    usageByKey = {};
  }
};

// The key a call is about to use. A different key than last time: park the old key's tally and
// bring back this key's (empty for a key never used: "counting from now"). The first key seen
// keeps the tally saved before per-key counting existed.
const useKey = async (apiKey) => {
  const tag = keyTagOf(apiKey);
  if (!tag) return;
  await loadUsage();
  if (keyTag === tag) return;
  if (keyTag) {
    usageByKey[keyTag] = { usage: usageByModel, byModel: limitsByModel };
    const next = usageByKey[tag] || {};
    usageByModel = next.usage || {};
    limitsByModel = next.byModel || {};
    delete usageByKey[tag];
  }
  keyTag = tag;
  await saveUsage();
};

const saveUsage = async () => {
  try {
    await saveApiLimits({ byModel: limitsByModel || {}, usage: usageByModel, usageByKey: usageByKey || {}, keyTag });
  } catch (e) {
    // a display aid; never break a call over it
  }
};

const recordUsage = async (model, usage, job) => {
  if (!usage) return;
  const cached = Number((usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens) || 0);
  const input = Number(usage.prompt_tokens || 0);
  const output = Number(usage.completion_tokens || 0);
  const counted = Math.max(0, input + output - cached);
  const key = shortModel(model);
  runRequests[key] = (runRequests[key] || 0) + 1;
  // This run's own tally, for the CSV.
  const r = runTokens[job] || (runTokens[job] = { model: key, input: 0, output: 0, cached: 0 });
  r.model = key;
  r.input += input;
  r.output += output;
  r.cached += cached;
  await loadUsage();
  const now = Date.now();
  const rec = usageByModel[key] || (usageByModel[key] = { log: [], limit: DAILY_TOKEN_LIMIT });
  rec.log = rec.log.filter(([t]) => now - t < DAY_MS);
  rec.log.push([now, counted]);
  await saveUsage();
};

// "tokens per day (TPD): Limit 200000, Used 198300" - Groq's own count.
const calibrateDaily = async (model, data) => {
  const msg = (data && data.error && data.error.message) || '';
  const m = msg.match(/tokens per day[^:]*:\s*Limit\s+(\d+),\s*Used\s+(\d+)/i);
  if (!m) return;
  await loadUsage();
  const key = shortModel(model);
  // confirmedAt: Groq itself stated the daily figure, so for 24 h the token count can be trusted.
  // Dec 22: the old record put Groq's whole "Used" on one entry stamped now, so the bar stayed at
  // "0 left" for a full 24 h, while Groq's window rolls and frees older use sooner (a new day still
  // showed no checks). Now the app's own entries keep their times and are scaled to Groq's figure;
  // with no entries, the amount is dated so it frees when Groq says ("try again in 7m21s").
  const now = Date.now();
  const old = usageByModel[key] || {};
  const log = (old.log || []).filter(([t]) => now - t < DAY_MS);
  const sum = log.reduce((s, [, n]) => s + n, 0);
  const used = Number(m[2]);
  const wait = msg.match(/try again in\s+(?:(\d+)h)?(?:(\d+)m)?([\d.]+)?s?/i);
  const waitMs = wait ? ((+wait[1] || 0) * 3600 + (+wait[2] || 0) * 60 + (+wait[3] || 0)) * 1000 : 0;
  const scaled = sum > 0 ? log.map(([t, n]) => [t, Math.round((n * used) / sum)]) : [[now - DAY_MS + Math.max(waitMs, 60000), used]];
  usageByModel[key] = { log: scaled, limit: Number(m[1]), confirmedAt: now, perCheck: old.perCheck };
  await saveUsage();
};

// Tokens counted for one model in the last 24 hours (from a saved record).
const usedToday = (rec, now = Date.now()) =>
  rec && rec.log ? rec.log.filter(([t]) => now - t < DAY_MS).reduce((sum, [, n]) => sum + n, 0) : 0;

// Dec 18: what one check costs each model (median of 62 checks, Sheets 15-17: Reader 8k, Judge 15k).
export const CHECK_NEEDS = { 'qwen3.8-27b': 8000, 'gpt-oss-120b': 15000 };
// Dec 21: Groq requests one check takes, until the app has measured its own (median of the last 10).
const CHECK_REQUESTS = { 'qwen3.8-27b': 2, 'gpt-oss-120b': 8 };
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

// Home's usage bar: what is LEFT today for the key in use, per model, and how many checks that is
// (a check needs both models, so the lower one counts). `tag` = the key now saved in Settings.
// Groq reports tokens per minute, never per day: the daily figure is our own tally, re-anchored to
// Groq's "Used X" whenever a daily refusal states it. Keys of one Groq account share one limit.
export const usageSummary = (limits, tag = null, now = Date.now()) => {
  if (!limits) return null;
  const sameKey = !tag || !limits.keyTag || limits.keyTag === tag;
  const parked = ((limits.usageByKey || {})[tag]) || {};
  const usage = sameKey ? (limits.usage || {}) : (parked.usage || {});
  const byModel = sameKey ? (limits.byModel || {}) : (parked.byModel || {});
  // Dec 21: the bar showed "Judge 0 / 200k left" while Groq kept answering: Groq does not report
  // tokens per day, and the app's own count can be wrong (old limit, key swaps). Groq DOES report
  // requests left per day (100 per model per key), after every call. So requests lead; the token
  // count only limits "checks left" when Groq itself stated the daily figure in the last 24 h.
  const models = Object.keys(LIMIT_LABELS).map((model) => {
    const rec = usage[model];
    const limit = (rec && rec.limit) || DAILY_TOKEN_LIMIT;
    const left = Math.max(0, limit - usedToday(rec, now));
    const st = limitState(byModel[model], now);
    const reqLimit = st && st.reqLimit ? st.reqLimit : null;
    const reqLeft = st && st.reqLeft !== null && reqLimit ? Math.max(0, st.reqLeft) : null;
    const perCheck = rec && rec.perCheck && rec.perCheck.length ? Math.max(1, median(rec.perCheck)) : CHECK_REQUESTS[model];
    const tokConfirmed = Boolean(rec && rec.confirmedAt && now - rec.confirmedAt < DAY_MS);
    const byReq = reqLeft !== null ? Math.floor(reqLeft / perCheck) : null;
    const byTok = Math.floor(left / CHECK_NEEDS[model]);
    // Dec 22: Groq's refusals on Sheet20 said "tokens per day (TPD): Limit 200000" (8 checks): the token
    // limit is real, and it ran out before the 100 requests. Both count; the lower one decides.
    const checks = byReq !== null ? Math.min(byReq, byTok) : byTok;
    return { model, label: LIMIT_LABELS[model], left, limit, tokFrac: left / limit, tokConfirmed,
      reqLeft, reqLimit, perCheck, frac: reqLimit ? reqLeft / reqLimit : left / limit,
      checks, known: Boolean(rec) || reqLeft !== null };
  });
  const lowest = models.reduce((a, b) => (b.frac < a.frac ? b : a));
  let minute = null;
  for (const [model, rec] of Object.entries(byModel)) {
    const st = limitState(rec, now);
    if (!st || st.tokLeft === null || !st.tokLimit) continue;
    const frac = st.tokLeft / st.tokLimit;
    if (!minute || frac < minute.frac) minute = { label: LIMIT_LABELS[model] || model, left: st.tokLeft, limit: st.tokLimit, frac };
  }
  return { checksLeft: Math.min(...models.map((m) => m.checks)), frac: lowest.frac, models, minute,
    keyTag: tag || limits.keyTag || null, counting: !models.some((m) => m.known) };
};
export const formatTokens = (v) => shortCount(Math.round(v));

export const resetRunTokens = () => { runTokens = {}; runRequests = {}; };

// Dec 21: after a finished check, keep how many Groq requests each model took (last 10 checks), so
// "checks left" = requests left / requests per check. Saved with the key's usage record.
const noteCheckRequests = async () => {
  try {
    await loadUsage();
    for (const [model, n] of Object.entries(runRequests)) {
      const rec = usageByModel[model] || (usageByModel[model] = { log: [], limit: DAILY_TOKEN_LIMIT });
      rec.perCheck = [...(rec.perCheck || []), n].slice(-10);
    }
    await saveUsage();
  } catch (e) {
    // a display aid; never break a check over it
  }
};
// "extract=qwen3.8-27b in=5210 out=840 cached=0; verdict=gpt-oss-120b ...; total=13350"
const describeRunTokens = () => {
  const parts = Object.entries(runTokens).map(([job, r]) =>
    job + '=' + r.model + ' in=' + r.input + ' out=' + r.output + ' cached=' + r.cached);
  if (!parts.length) return '';
  const total = Object.values(runTokens).reduce((s, r) => s + r.input + r.output - r.cached, 0);
  const reqs = Object.entries(runRequests).map(([m, n]) => m + '=' + n).join(' ');
  return parts.join('; ') + '; total=' + total + (reqs ? '; requests ' + reqs : '');
};

// One guarded call for every job. A reply only counts if it is usable: for
// JSON jobs it must parse (and pass `accept`, when given); for text it must be
// non-empty. Anything else - empty answer, cut-off answer, unparseable - moves
// on to the next model instead of failing the run.
//
// Rate limits: wait the time Groq states and retry the SAME model (up to 3
// waits, see MAX_WAITS_PER_MODEL); if it is still limited, the next model has
// its own separate budget. "Request too large" is not waited on - it cannot succeed.
// Nov 17: one wait of the stated time was not enough. The output-per-minute
// limit is a rolling minute: after "try again in 9.54s" qwen was still full,
// the fallback was limited too, and the reel failed (metav3rse, twice). Now a
// model gets up to 3 waits, the later ones at least 20 s, within one budget.
const MAX_WAITS_PER_MODEL = 3;
const WAIT_BUDGET_MS = 150000;
const callGroq = async (apiKey, messages, { job, json, accept, temperature, maxTokens }) => {
  let lastError;
  let waitedMs = 0;
  // Dec 17: when the whole chain has failed, two second chances, once each: the last model again
  // after a broken reply (new seed: seed 7 repeats it), and a model whose limit ends within 2 minutes
  // (a daily limit is not waited on above, but Groq's "try again in 45s" is worth waiting for).
  const queue = [...MODEL_CHAINS[job]];
  let seed = 7, retriedBadReply = false, retriedLimit = false, shortLimit = null;
  // Dec 18: count this call's tokens against the key that pays for them.
  await useKey(apiKey).catch(() => {});
  for (let i = 0; i < queue.length; i++) {
    const model = queue[i];
    for (let attempt = 0; attempt <= MAX_WAITS_PER_MODEL; attempt++) {
      try {
        const response = await axios.post(
          GROQ_URL,
          {
            model,
            messages: withModelHints(messages, job, model),
            temperature,
            // gpt-oss reasons before it answers, and the reasoning shares the
            // output allowance. With the default allowance gpt-oss-20b spent
            // all of it reasoning and answered nothing; give room to finish.
            max_completion_tokens: maxTokens || 4096,
            // Same evidence, same verdict as far as the model allows: a fixed
            // seed makes sampling repeatable (Groq: best effort). Oct 8: the
            // unchanged judge gave FAKE then MISLEADING on identical evidence.
            seed,
          },
          { timeout: 90000, headers: { Authorization: 'Bearer ' + apiKey } }
        );
        recordLimits(response.headers, model);
        // Before any check below: a reply we then reject still cost tokens.
        recordUsage(model, response.data.usage, job);
        const choice = (response.data.choices || [])[0] || {};
        const content = (choice.message && choice.message.content) || '';
        if (!content.trim()) {
          throw new Error(`Empty reply from ${model} (finish_reason=${choice.finish_reason || 'unknown'})`);
        }
        let value = content;
        if (json) {
          try {
            value = parseJsonLoose(content);
          } catch (parseError) {
            value = salvageJson(content);
            if (!value) throw parseError;
            console.warn(`${job}: repaired a broken JSON reply from ${model}`);
          }
        }
        if (json && accept && !accept(value)) {
          throw new Error(`Reply from ${model} is missing required fields`);
        }
        modelsUsed[job] = shortModel(model);
        if (model !== MODEL_CHAINS[job][0]) console.warn(`${job}: answered by fallback ${model}`);
        return value;
      } catch (error) {
        // A 429 carries the same headers, and it is the one response where the
        // numbers matter most.
        if (error.response) recordLimits(error.response.headers, model);
        if (error.response && error.response.data) calibrateDaily(model, error.response.data);
        if (error.response && error.response.data) {
          console.error(`API ${job} error from ${model}:`, JSON.stringify(error.response.data));
          lastError = new Error(`${error.message} - ${JSON.stringify(error.response.data)}`);
        } else {
          console.warn(`${job}: ${model} unusable - ${error.message}`);
          lastError = error;
        }
        const stated = attempt < MAX_WAITS_PER_MODEL ? rateLimitWaitMs(error) : 0;
        const waitMs = stated > 0 ? Math.max(stated, attempt > 0 ? 20000 : 0) : 0;
        if (waitMs > 0 && waitedMs + waitMs <= WAIT_BUDGET_MS) {
          waitedMs += waitMs;
          console.warn(`Rate limited on ${model}; waiting ${waitMs}ms then retrying.`);
          // Show the wait on Home's progress strip, then put back what it said.
          const before = (getJobState().running || {}).note || null;
          setJobNote("Waiting for Groq's free per-minute limit", Date.now() + waitMs);
          await sleep(waitMs);
          setJobNote(before);
          continue;
        }
        // Nov 29: why the next model (the backup) had to answer, for the run log.
        const status = error.response ? error.response.status : null;
        const apiMsg = error.response && error.response.data && error.response.data.error && error.response.data.error.message;
        modelFallbacks.push(`${job}: ${shortModel(model)} failed (${status ? 'HTTP ' + status + ' ' : ''}${String(apiMsg || error.message || 'error').replace(/\s+/g, ' ').slice(0, status === 429 ? 260 : 90)})`);
        if (status === 429 && !shortLimit) {
          const ms = parseResetMs((String(apiMsg || '').match(/try again in ((?:[\d.]+(?:ms|h|m|s))+)/i) || [])[1]);
          if (ms && ms <= 120000) shortLimit = { model, ms: ms + 500 };
        }
        if (i === queue.length - 1) {
          const badReply = !error.response && (error instanceof SyntaxError || /^(Empty reply|Reply from)|JSON/i.test(error.message || ''));
          if (badReply && !retriedBadReply) {
            retriedBadReply = true;
            seed = 8;
            queue.push(model);
          } else if (shortLimit && !retriedLimit && waitedMs + shortLimit.ms <= WAIT_BUDGET_MS) {
            retriedLimit = true;
            waitedMs += shortLimit.ms;
            const before = (getJobState().running || {}).note || null;
            setJobNote("Waiting for Groq's free limit", Date.now() + shortLimit.ms);
            await sleep(shortLimit.ms);
            setJobNote(before);
            queue.push(shortLimit.model);
          }
        }
        break; // not a rate limit, or still limited after waiting: next model
      }
    }
  }
  throw lastError || new Error('All models failed.');
};

// Mirrors verify.extract_claims_and_queries in the Python pipeline. The short
// version of this prompt missed listicle carousels and never asked for repo
// slugs, which is where most of the checkable evidence actually lives.
// ---- Long posts: stay under Groq's per-request limit without cutting text ----

// Rough token count. Measured on recorded prompts: ~3.6 characters per token.
const approxTokens = (s) => Math.ceil(String(s || '').length / 3.6);
// A whole step-1 request (instructions + post text). Under the free tier's
// 8,000 tokens per minute with room for the answer (~1-2.5k tokens).
const EXTRACT_PROMPT_BUDGET = 5500;
// The judge's whole request (prompt + the 4,096-token answer allowance Groq
// counts against the same 8,000 per minute), with a margin for the estimate.
// Nov 21: the 4096 allowance plus the estimate below (chars/3.6, ~25% high)
// left room for only 4 sources on every dev post: the key page was found and
// then cut. Groq refused one request at 3959 + 4096 = 8055, so a ~17.5k-char
// prompt is ~4,000 real tokens (chars/4.4). The runner logs real use per call.
const JUDGE_ANSWER_TOKENS = 3200;
const judgeTokens = (s) => Math.ceil(String(s || '').length / 4.0);
// Nov 22: 3 of ~110 requests still went 18-152 over 8,000; keep a margin.
const JUDGE_REQUEST_LIMIT = 7650;

// Step 3 of the Nov 17 accuracy plan, OFF until it scores better on the dev
// set: the judge marks each claim supported / contradicted / exaggerated /
// not found with a quote, and CODE picks the verdict (claimVerdict). On the
// 37 dev posts the free-form verdict called 10 TRUE posts PARTIALLY_TRUE over
// points no source made; a fixed rule cannot drift like that.
// Nov 19: ON. 3 runs x 25 dev posts: 11 exact vs 4 (old), 31/75 runs vs 16/75.
let claimJudge = true;
export const setClaimJudge = (on) => { claimJudge = Boolean(on); };
// Per-claim checking (Nov 23); off = the old single-judge path with A.2.
let perClaim = true;
export const setPerClaim = (on) => { perClaim = Boolean(on); };

// Card flow side by side (CARD_PLAN step 5, Nov 29): for tool and money reels the card is filled
// and judged after the old flow, logged next to it, and returned as result.card. The screen still
// shows the old verdict. A card failure never touches the old result.
let cardFlow = true;
export const setCardFlow = (on) => { cardFlow = Boolean(on); };
const CARD_TOOL_TYPES = new Set(['tool', 'tool_list', 'workflow']);
const CARD_EARNING_TYPES = new Set(['gig', 'gig_list', 'opportunity', 'income_claim']);
const runCardFlow = async (apiKey, card, transcript, ocrText, fetched = [], author = '', subjectSlug = '') => {
  if (!cardFlow || !card || !(CARD_TOOL_TYPES.has(card.type) || CARD_EARNING_TYPES.has(card.type))) return null;
  const t0 = Date.now();
  const earning = CARD_EARNING_TYPES.has(card.type);
  const postText = transcript + ' ' + ocrText;
  try {
    setJobNote('Checking the card');
    const ask = (messages, accept) => askCard(apiKey, messages, accept);
    const search = (qs) => TechFactChecker.gatherEvidence(qs);
    delete modelsUsed.card;
    let filled = earning
      ? await fillOppCard(card, { ask, search, postText, fetched, author })
      // Dec 14 (Sheet14 FIND fix): the tool card also gets the main flow's fetched rows and verified subject repo.
      : await fillToolCard(card, { ask, search, printedRepos: printedGithubSlugs(ocrText), postText, fetched, subjectSlug });
    // Backup model answered: money cards keep only what code read itself.
    if (earning && /qwen/i.test(modelsUsed.card || '')) filled = keepCodeFieldsOnly(filled);
    const v = earning ? oppVerdict(card, filled, { parsePay: parseOppPay, payInUnit, postText, reqCats: REQ_CATS }) : toolVerdict(card, filled, { postText });
    // Nov 29 backup test: without Exa, DuckDuckGo blocks and Bing returns little, so most fields stay
    // "not found". The card says so instead of looking empty.
    const health = String((await TechFactChecker.getLastSearchHealth().catch(() => '')) || '');
    const searchNote = /blocked=[1-9]/.test(health) && !/exa=[1-9]|hits=[1-9]/.test(health)
      ? 'Web search was blocked during this check, so many facts could not be looked up. Try again later.' : null;
    return { type: card.type, verdict: v.verdict, items: v.items, fields: filled.items, motive: card.motive || 'none',
      ...(v.uncheckedOffer ? { uncheckedOffer: true } : {}),
      promises: (card.items || []).map((i) => ({ name: i.name, promises: i.promises || {}, listing: i.listing || null, ...(i.limits ? { limits: i.limits } : {}) })),
      not_checkable: card.not_checkable || [], stats: filled.stats, search: health, search_note: searchNote,
      backup_model: /qwen/i.test(modelsUsed.card || ''), ms: Date.now() - t0,
      ...(filled.ownPages && filled.ownPages.length ? { ownPages: filled.ownPages } : {}) };
  } catch (e) {
    console.warn('Card flow failed: ' + e.message);
    return { type: card.type, verdict: 'ERROR', error: String(e.message || e).slice(0, 300), ms: Date.now() - t0 };
  } finally {
    setJobNote(null);
  }
};

// The same piece of text on every slide - creator handle, series header, page
// footer - is kept once. Short fragments (numbers, "1/20") are always kept:
// they carry list positions.
export const dropRepeatedText = (ocr) => {
  const seen = new Set();
  return String(ocr || '').split('\n').map((line) =>
    line.split(/\s*\|\s*/).filter((seg) => {
      const k = seg.trim().toLowerCase();
      if (!k) return false;
      if (k.length < 4) return true;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }).join(' | ')
  ).filter((l) => l.trim()).join('\n');
};

// Split on-screen text into parts whose full prompt fits the budget. Slides
// (lines) are packed in order until the next would not fit; a single slide too
// big on its own is split at its " | " fragments, then by length.
export const splitForBudget = (ocr, promptTokensFor) => {
  if (promptTokensFor(ocr) <= EXTRACT_PROMPT_BUDGET) return [ocr];
  const roomChars = Math.max(2000, (EXTRACT_PROMPT_BUDGET - promptTokensFor('')) * 3.6);
  const units = [];
  for (const line of String(ocr || '').split('\n')) {
    if (line.length <= roomChars) { units.push(line); continue; }
    let buf = '';
    for (const seg of line.split(/\s*\|\s*/)) {
      for (let i = 0; i < seg.length; i += roomChars) {
        const piece = seg.slice(i, i + roomChars);
        if (buf && buf.length + piece.length + 3 > roomChars) { units.push(buf); buf = ''; }
        buf = buf ? buf + ' | ' + piece : piece;
      }
    }
    if (buf) units.push(buf);
  }
  const parts = [];
  let cur = '';
  for (const u of units) {
    if (cur && cur.length + u.length + 1 > roomChars) { parts.push(cur); cur = ''; }
    cur = cur ? cur + '\n' + u : u;
  }
  if (cur) parts.push(cur);
  return parts;
};

// One extraction from several parts: items in post order without repeats,
// every claim, and searches taken in turn from each part so no part is starved.
export const mergeExtractions = (results) => {
  const strip = (n) => String(n || '').replace(/^\s*\d{1,3}\s*[.):-]\s*/, '').trim();
  const tools = [];
  const toolKeys = new Set();
  const claims = [];
  const claimKeys = new Set();
  for (const r of results) {
    for (const t of (r && r.tools) || []) {
      const k = String(strip(t && t.name)).toLowerCase().replace(/[\s_.-]+/g, '');
      if (!k || toolKeys.has(k)) continue;
      toolKeys.add(k);
      tools.push(t);
    }
    for (const c of (r && r.claimed_features) || []) {
      const k = String(c).toLowerCase().trim();
      if (!k || claimKeys.has(k)) continue;
      claimKeys.add(k);
      claims.push(c);
    }
  }
  const queries = [];
  const lists = results.map((r) => ((r && r.search_queries) || []).slice());
  for (let round = 0; queries.length < 10 && lists.some((l) => l.length > round); round++) {
    for (const l of lists) {
      if (queries.length >= 10) break;
      if (l[round] && !queries.includes(l[round])) queries.push(l[round]);
    }
  }
  const first = results.find((r) => r && r.tech_name) || {};
  // Card (Nov 28): items merged by name, promises filled from whichever part has them.
  const cards = results.map((r) => r && r.card).filter((c) => c && typeof c === 'object');
  let card;
  if (cards.length) {
    const items = [];
    for (const c of cards) {
      for (const it of Array.isArray(c.items) ? c.items : []) {
        const k = String(strip(it && it.name)).toLowerCase().replace(/[\s_.-]+/g, '');
        const same = k && items.find((x) => String(strip(x.name)).toLowerCase().replace(/[\s_.-]+/g, '') === k);
        if (same) same.promises = { ...(it.promises || {}), ...(same.promises || {}) };
        else if (k) items.push({ ...it, promises: { ...(it.promises || {}) } });
      }
    }
    card = {
      type: cards[0].type,
      items,
      not_checkable: [...new Set(cards.flatMap((c) => (Array.isArray(c.not_checkable) ? c.not_checkable : [])))],
      motive: (cards.find((c) => c.motive && c.motive !== 'none') || cards[0]).motive || 'none',
    };
  }
  return {
    ...(card ? { card } : {}),
    // "other" only if EVERY part says so; any tech or money part keeps it checked.
    post_topic: results.every((r) => r && r.post_topic === 'other') ? 'other'
      : (results.some((r) => r && r.post_topic === 'money') ? 'money' : 'tech'),
    tech_name: first.tech_name || null,
    is_multi_tool: true,
    tools,
    claimed_features: claims,
    click_promises: [...new Set(results.flatMap((r) => (r && Array.isArray(r.click_promises) ? r.click_promises : [])).map((c) => String(c).trim()).filter(Boolean))].slice(0, 4),
    search_queries: queries,
  };
};

// ---- Card slots (Nov 28, CARD_DESIGN.md section 11 A) ----------------------
// Code finds the slot phrases first; the reader places them on items; code then
// checks every value was copied from the post and every phrase was placed.
const CARD_PATTERNS = [
  // Money figures with their qualifier and unit: "up to $15/hour", "600 rupees per hour", "₹3 lakh/month".
  ['money', /(?:(?:up ?to|upto|around|approx(?:\.|imately)?|about|over|more than|starting (?:at|from))\s+)?(?:(?:\$|₹|(?<![a-z])rs\.?\s?|(?<![a-z])inr\s?|(?<![a-z])usd\s?)\d[\d,.]*(?:\s*(?:k|lakhs?|crores?|cr)\b)?|\d[\d,.]*\s*(?:k\s*|lakhs?\s*|crores?\s*)?(?:rupees|inr|usd|dollars?)\b)(?:\s*(?:-|–|to)\s*(?:\$|₹|rs\.?\s?)?\d[\d,.]*(?:\s*(?:k|lakhs?)\b)?)?(?:\s*(?:usd|inr|dollars?|rupees)\b)?(?:\s*(?:\/|per|an?|each|every)\s*(?:hour|hr|h|task|day|week|month|mo|year|yr|minute|min|review|survey|video|submission|participant|study|session|project|setup)\b)?/gi],
  ['license', /\b(?:open[- ]?sourced?|source[- ]available|fair source|apache[- ]?2(?:\.0)?)\b/gi],
  ['license', /\b(?:MIT|BSD|MPL|FSL|BSL|A?GPL(?:[- ]?v?3(?:\.0)?)?)\b/g],
  ['cost', /\b(?:100% free|free forever|completely free|totally free|absolutely free|for free|free to (?:use|join)|register free|free|no api key|without (?:an? )?api key|no credit card|no subscription|zero rupees|paid plan|subscription|zero commission|no commission|commission[- ]free|registration fee|joining fee|no fees?)\b/gi],
  ['who_can_join', /\b(?:anyone|anybody|everyone|no experience(?: needed| required)?|no degree|no coding|without coding|beginners?|freshers?|students?|(?:from|in|sitting in|across) india|worldwide|any country|no matter (?:what|your)(?: \w+){0,4}|aged? \d{2}\+?|\d{2}\+ (?:years|only)|\d{2} years? (?:old|and above))\b/gi],
  ['needs', /\b(?:no gpu|without (?:an? )?(?:\d+ ?gb )?gpu|\d+ ?gb (?:of )?v?ram|\d+ ?gb gpu|rtx ?\d{3,4}|any laptop|any (?:pc|computer|phone)|runs? (?:locally|offline|on your (?:laptop|phone|pc|machine))|android \d+|ios \d+|iphone \d+(?: or newer)?|macos|windows|linux)\b/gi],
  ['payout', /\b(?:paypal|payoneer|upi|paytm|bank (?:account|transfer)s?|wire transfer|gift cards?|instant (?:withdrawal|payout)|minimum (?:withdrawal|payout)|(?:weekly|daily) payouts?|points|coins|vouchers)\b/gi],
  ['open_now', /\b(?:hiring now|now hiring|apply now|spots? left|seats? left|limited (?:seats|spots)|open now|now open|applications? (?:are )?(?:open|closed)|closed|waitlist|deadline|last date)\b/gi],
];
const normText = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9$₹]+/g, ' ').trim();
const figures = (s) => (String(s || '').match(/\d[\d,.]*/g) || []).map((n) => n.replace(/[,.]+$/, '').replace(/,/g, ''));

export const cardHits = (text) => {
  const seen = new Set();
  const hits = [];
  for (const [slot, re] of CARD_PATTERNS) {
    for (const m of String(text || '').matchAll(re)) {
      const t = m[0].trim().replace(/\s+/g, ' ');
      const k = normText(t);
      if (!k || seen.has(k) || (slot === 'money' && !/\d/.test(t))) continue;
      seen.add(k);
      hits.push({ slot, text: t });
    }
  }
  return hits.slice(0, 40);
};

// Sites the post names (Nov 28: "Watching Ads | mypoints.com | inboxdollar.com | 600 a day" - the
// reader kept the headings and dropped the sites). Each site keeps the slide text around it, so its
// promises come from ITS slide. Platform hosts, watermarks on most slides and the creator's own
// handle are not claims and are never checked.
const NOT_A_CLAIM_HOST = /^(?:github\.com|github\.io|huggingface\.co|hf\.co|gitlab\.com|youtube\.com|youtu\.be|instagram\.com|google\.com|linktr\.ee|bit\.ly|x\.com|twitter\.com|t\.me|wa\.me|facebook\.com|linkedin\.com|gmail\.com|medium\.com|discord\.gg|tiktok\.com|threads\.net|beacons\.ai|bio\.link)$/i;
const SITE_RE = /\b((?:[a-z0-9-]+\.)+(?:com|ai|io|co|net|org|in|app|me|so|gg|xyz|dev|tech|site|online|club|pro))\b/gi;
const siteHost = (u) => ((String(u || '').match(/^(?:https?:\/\/)?([^/?#\s]+)/i) || [])[1] || '').toLowerCase().replace(/^www\./, '');
// The creator's own names: the account that opens the caption ("> bestapps.ai Comment ..."), every
// @handle, and the word after "follow" (Nov 28: bestapps.ai, nishantchahar.ai, krisd.ai became items).
const creatorKeys = (transcript, author) => {
  const t = String(transcript || '');
  const keys = new Set([flatKey(author).replace(/^@/, '')]);
  const lead = t.match(/^\s*>\s*@?\s*([\w.]+)/);
  if (lead) keys.add(flatKey(lead[1]));
  for (const m of t.matchAll(/@\s?([\w.]{3,})/g)) keys.add(flatKey(m[1]));
  for (const m of t.matchAll(/\bfollow\s+@?\s?([\w.]{3,})/gi)) keys.add(flatKey(m[1]));
  keys.delete('');
  return [...keys].filter((k) => k.length >= 4);
};
// GitHub as OCR misreads it ("qithub.com"), API / docs hosts and trending-repo watermarks.
const NOT_A_CLAIM_LABEL = /^(?:[gq][il1][tl][hn][uv][bdo]|api|docs?|developer|status|trend\w*|gittrend\w*|thegittrend\w*|\w*trending\w*|ytopeninapp|openinapp|tinyurl|cutt|rebrand|shorturl|lnk|linkin|taplink|msha|wa|tap|linkr|campsite|snipfeed|stan|koji|komi|solo)$/i;
// Nov 30 phone test: "ytopeninapp.co" (a YouTube open-in-app shortener) became an item.
export const postSites = (transcript, ocrText, author = '') => {
  const lines = String(ocrText || '').split(/\n+/).filter((l) => l.trim());
  const blocks = [...lines, ...String(transcript || '').split(/(?<=[.!?])\s+/)];
  const creators = creatorKeys(transcript, author);
  const handle = flatKey(author).replace(/^@/, '');
  const counts = {};
  for (const l of lines) for (const d of new Set((l.match(SITE_RE) || []).map((x) => x.toLowerCase().replace(/^www\./, '')))) counts[d] = (counts[d] || 0) + 1;
  const out = [];
  const seen = new Set();
  for (const b of blocks) {
    for (const m of String(b).matchAll(SITE_RE)) {
      const d = m[1].toLowerCase().replace(/^www\./, '');
      const label = d.split('.')[0];
      if (seen.has(d) || NOT_A_CLAIM_HOST.test(d) || label.length < 3) continue;
      if (d.split('.').some((part) => NOT_A_CLAIM_LABEL.test(part))) continue;
      if (creators.some((k) => flatKey(d) === k || flatKey(label) === k || k.startsWith(flatKey(d)))) continue;
      if (lines.length >= 3 && (counts[d] || 0) >= Math.ceil(lines.length * 0.5)) continue; // watermark
      if (handle && handle.length >= 4 && (flatKey(d).includes(handle) || handle.includes(flatKey(label)))) continue;
      seen.add(d);
      out.push({ site: d, context: String(b).replace(/\s+/g, ' ').trim().slice(0, 200) });
    }
  }
  return out.slice(0, 30);
};

// A slot value counts as copied when its figures are all in the post and most of its words are.
const postIndex = (postText) => {
  const norm = normText(postText);
  return { norm, words: new Set(norm.split(' ')), figs: new Set(figures(postText)) };
};
// Dec 10: the value must be whole words of the post. A plain substring let "free" through from the hashtag
// "#aitoolsfree" and "cash" from the site name "Cash4Minutes". One stray character before the value is
// allowed: screen text glues them on ("ppaypal", "2python 3 10"). Offline on 597 card values of 116 audited
// reels: 4 values newly rejected, all 4 checked by hand as not stated; 0 real values lost.
const hasWords = (norm, v) => {
  for (let i = norm.indexOf(v); i >= 0; i = norm.indexOf(v, i + 1)) {
    const e = i + v.length;
    if ((e === norm.length || norm[e] === ' ') && (i <= 1 || norm[i - 1] === ' ' || norm[i - 2] === ' ')) return true;
  }
  return false;
};
export const inPost = (value, post) => {
  const v = normText(value);
  if (!v) return false;
  if (hasWords(post.norm, v)) return true;
  if (figures(value).some((f) => !post.figs.has(f))) return false;
  const words = v.split(' ').filter((w) => w.length > 1);
  if (!words.length) return false;
  return words.filter((w) => post.words.has(w)).length / words.length >= 0.75;
};

// Drops slot values not found in the post; returns the hits no slot holds.
const EARNING_TYPES = new Set(['gig', 'gig_list', 'opportunity', 'income_claim']);
export const checkCard = (card, postText, hits, sites = []) => {
  const post = postIndex(postText);
  const rejected = [];
  // Repeated items ("Remote Gig Platform" x5) are merged into one.
  if (card && Array.isArray(card.items)) {
    const merged = [];
    for (const it of card.items) {
      const k = flatKey(it && it.name);
      const same = k && merged.find((m) => flatKey(m.name) === k);
      if (same) same.promises = { ...(it.promises || {}), ...(same.promises || {}) };
      else if (it) merged.push(it);
    }
    card.items = merged;
  }
  // A promise of an item with a named site must come from that site's slide: a figure found only
  // on another site's slide belongs to that other item (rule: link each site to its own claim).
  const ctxIdx = sites.map((x) => ({ site: x.site, idx: postIndex(x.context) }));
  for (const it of (card && Array.isArray(card.items) ? card.items : [])) {
    const p = it.promises && typeof it.promises === 'object' ? it.promises : {};
    // An earning card has no price: "zero commission" / "free" is the cost of joining.
    if (EARNING_TYPES.has(card.type) && typeof p.cost === 'string') {
      p.cost_to_join = typeof p.cost_to_join === 'string' ? p.cost_to_join + '; ' + p.cost : p.cost;
      delete p.cost;
    }
    const mine = ctxIdx.find((x) => siteHost(it.domain || '') === x.site || (flatKey(it.name).length >= 4 && flatKey(x.site.split('.')[0]).includes(flatKey(it.name))));
    for (const [slot, val] of Object.entries(p)) {
      if (mine && typeof val === 'string' && !inPost(val, mine.idx) && ctxIdx.some((o) => o !== mine && inPost(val, o.idx))) {
        rejected.push(`${it.name}.${slot}: ${val} (belongs to another site's slide)`);
        delete p[slot];
        continue;
      }
      if (typeof val !== 'string' || !inPost(val, post)) {
        rejected.push(`${it.name}.${slot}: ${typeof val === 'string' ? val : JSON.stringify(val)}`);
        delete p[slot];
      }
    }
    it.promises = p;
    // An item name the post never uses (the reader turned "Scnibie" into "Transcription
    // Platform") must not lead to a guessed website.
    if (typeof it.name === 'string' && !post.norm.includes(normText(it.name))) it.name_unverified = true;
    // The listing title is copied from the post too, or dropped.
    if (it.listing != null && (typeof it.listing !== 'string' || !inPost(it.listing, post))) {
      if (typeof it.listing === 'string' && it.listing && it.listing !== 'null') rejected.push(`${it.name}.listing: ${it.listing}`);
      delete it.listing;
    }
  }
  // Sites on the SAME slide share that slide's promises ("Watching Ads | mypoints.com |
  // inboxdollar.com | 600 a day": the 600 a day is said for both).
  const items = (card && Array.isArray(card.items)) ? card.items : [];
  const siteOf = (it) => ctxIdx.find((x) => siteHost(it.domain || '') === x.site || (flatKey(it.name).length >= 4 && flatKey(x.site.split('.')[0]).includes(flatKey(it.name))));
  for (const it of items) {
    const mine = siteOf(it);
    if (!mine) continue;
    const ctxText = (sites.find((x) => x.site === mine.site) || {}).context;
    for (const other of items) {
      const o = other !== it && siteOf(other);
      if (!o || (sites.find((x) => x.site === o.site) || {}).context !== ctxText) continue;
      for (const [slot, val] of Object.entries(other.promises || {})) {
        if (!(slot in (it.promises || {})) && typeof val === 'string' && inPost(val, mine.idx)) it.promises = { ...(it.promises || {}), [slot]: val };
      }
    }
  }
  const placedRaw = [
    ...((card && card.items) || []).flatMap((it) => Object.values(it.promises || {})),
    ...((card && card.not_checkable) || []), ...((card && card.ignored) || []),
  ].map(String).join(' | ');
  const placed = ' ' + normText(placedRaw) + ' ';
  const placedFigs = new Set(figures(placedRaw));
  const leftovers = hits.filter((h) => {
    if (placed.includes(' ' + normText(h.text) + ' ')) return false;
    // A money figure placed with other words around it ("$15 USD/hour" for "$15/hour").
    return !(h.slot === 'money' && figures(h.text).every((f) => placedFigs.has(f)));
  });
  return { rejected, leftovers };
};

const extractClaims = async (apiKey, transcript, ocrText) => {
  // Text repeated on every slide (handle, header, footer) is kept once - free
  // shrinking before any splitting is considered.
  const cleanOcr = dropRepeatedText(ocrText);
  const earningText = MONEY_HINT.test(transcript + ' ' + cleanOcr) || PAY_RATE.test(transcript + ' ' + cleanOcr);
  const buildPrompt = (ocrPart, part) => {
  const hits = cardHits((part.index === 0 ? transcript : '') + '\n' + ocrPart);
  // "Every named site is an item" is for earning posts; tech posts name their tool already.
  const sites = earningText ? postSites(part.index === 0 ? transcript : '', ocrPart) : [];
  return [
    'Analyze this content from a tech video/Instagram reel/carousel post.',
    'You are given both the Audio Transcript (or post caption) and all On-Screen Text detected from the video frames/slides.',
    ...(part.count > 1 ? ['',
      'NOTE: the post is long, so its on-screen text is sent in ' + part.count + ' parts. This is part ' + (part.index + 1) +
      ' of ' + part.count + '. Extract what appears in THIS part; the parts are merged afterwards.'] : []),
    '',
    'Audio Transcript / Caption:',
    part.index === 0 ? transcript : '(given with part 1)',
    '',
    'On-Screen Text / Visuals Detected from Frames/Slides:',
    ocrPart,
    '',
    'Task:',
    '1. Determine if this post is about a SINGLE tool/technique or MULTIPLE items (e.g. "5 LLM Libraries", "4 Side Hustle Websites").',
    '2. Extract all distinct tools/libraries/websites/platforms mentioned or shown on screen. Look specifically for GitHub repo names, domain URLs, and platform names.',
    '3. Generate precise DuckDuckGo search queries. For developer tools, query "owner/repo github". For money-making, freelancing, or software sites, you MUST include terms like "reviews", "scam", or "reddit" (e.g. "Alignerr.com reviews scam reddit") to find truth.',
    '4. Audio transcription often misspells names (e.g. hearing "Zev" when the screen says "Zed"). ALWAYS trust the exact spelling shown in the On-Screen Text over the audio.',
    '5. Every number the post states is its OWN claim in claimed_features, kept with its exact figure and what it applies to - pay rates ("$5 to $20 per music review on Music Xray"), prices, speeds, sizes, counts, percentages. Never merge several figures into one line: each one is checked separately.',
    'Put the headline claims first. Preserve scope such as "in its own benchmark", "per additional session", "up to", and "when self-hosted". Keep general project availability separate from a guarantee of assignments to each person. Do not turn a joke or a subjective comparison into a literal replacement claim. Keep concrete claims around it.',
    '6. Only list tools the post is ABOUT or tells the viewer to use. Ignore apps that merely appear in the background (dock, menu bar, editor sidebars, recent-folder lists) and garbled OCR fragments that are not real names.',
    '7. If the post is a numbered list ("22 NLP techniques", "Top 10 repos"), return EVERY numbered item in tools - techniques and concepts included, not only installable tools - in the post\'s order, with its number in the name ("1. Text Normalisation"). Do not stop early.',
    '8. Keep the answer compact: leave out any field you would set to null, and keep each tool\'s "claim" to one short sentence (under 15 words). Long lists must still be complete.',
    '9. post_topic - what the post is ABOUT: "tech" = software, AI tools or models, apps, websites or online services, programming, gadgets, AND tech news (a model release such as "Claude released a new model", company announcements, product launches) even with no repo or link; "money" = ways to earn money or get paid/funded (side hustles, sites that pay, freelancing, job vacancies including government jobs, scholarships, fellowships, internships); "other" = clearly not tech or earning: health, fitness, food, beauty, relationships, entertainment, comics, general news, government statistics, shopping deals, life advice. If unsure, use "tech".',
    '10. For each tool give "role": "subject" if a claim is ABOUT it (its offer, price, pay, release, feature, job), "mention" if it is only named in passing ("works with Codex", "better than ChatGPT", "paid via PayPal"). And "check": what exactly must be verified about it, in under 8 words, keeping figures ("1 million free tokens offer", "pays $40 per hour", "new open-source release", "hiring interns", "runs without a GPU"). Fame does not matter: a famous tool is a subject when the claim is about it.',
    // Dec 8 (step 1, F2): extraction exam - 29 of 81 click promises were checked with their limits lost
    // ("up to $70" -> "Paid $70", "earn in dollars" -> "earn", "per approved task" dropped) and the headline
    // was checked with its scope in only 13 of 30 reels. One field for exactly what the viewer acts on.
    // F2b (Dec 8, train replay of F2: exact 43 -> 36/72): the first wording gave instructions ("Use X to...",
    // "View the incidents...") the judge cannot verify and our wording rules miss, bundled several facts in one
    // sentence (headline never confirmed), merged pay tiers into a range, and invented promises for news posts.
    '11. "click_promises": the 1 to 4 promises that make a viewer act on this post (install, sign up, apply, pay, spend time on it), the most important first - the headline promise is number 1. Rules for each one:',
    '   - a STATEMENT of fact that a web page could confirm or deny, with the tool, platform or opportunity as its subject ("GoFractional pays up to $70 an hour for try-out work", "Promptfoo is free and open source") - never an instruction or invitation ("Get paid...", "Use X to...", "Apply for...", "View...", "Learn...").',
    '   - ONE fact: a different fact (a second figure, a second feature, open source + speed) is its own promise or is left out. Separate figures the post gives (pay tiers, plans) stay separate - never merge them into a range.',
    '   - COPY every limit word that belongs to that fact: "up to", "per approved task", "per hour", "in dollars", "for 8 weeks", "free tier", "only for students", "from India", "in beta", "in its own benchmark". Never round or soften a figure. Write it in English (translate Hindi words).',
    '   - not trivia (stars, "built in Rust", release dates, version numbers), not the creator\'s opinions ("best", "insane"), not calls to action (comment, DM, follow, link in bio).',
    '   - a post that only reports news or explains a topic, with nothing to use, join or apply for, has NO click promises: give [].',
    '12. "card" - the post\'s promises sorted into fixed slots:',
    '   type: "tool" (one software tool, app, repo, model or website to USE), "tool_list" (several tools), "workflow" (a how-to built from tools, e.g. an n8n automation), "gig" (ONE platform that pays people for tasks or freelance work), "gig_list" (several such platforms), "opportunity" (a specific fellowship, scholarship, internship, job opening or government job vacancy, course, program, contest or paid offer to apply for - even when it is from a tech company or about AI, or not about tech at all), "income_claim" (a headline earning figure, e.g. "earn 3 lakh/month training AI", with or without platforms), "news" (an event or announcement), "other" (not tech, not earning).',
    '   items: each tool / platform / opportunity the post is ABOUT (role subject), in post order - EVERY one, however long the list (each site the post names is its own item; job cards of one platform are ONE item, the platform). Each item: {"name", "github_repo", "domain", "listing", "promises"}. name = the own name of the platform or tool as the post shows it (keep an OCR misspelling such as "Scnibie" rather than invent one), never a description like "Transcription Platform" or "AI jobs". listing = the exact title of the ONE specific job, project, program or contest the post shows for that item, copied as written ("Plumeria - Voice Message Collection Project", "AI Quality Analyst (Hindi)"); leave it out when the post is about the platform in general.',
    '   promises: only slots the post actually promises; leave out every slot it does not mention. Tool slots: cost (free, price, "no API key"), license ("open source"), what_it_does (main features it claims), needs (hardware, OS, "runs on any laptop", "no GPU"), safety ("safe", "official", "no ban"), replaces ("replaces ElevenLabs", "better than Cursor", "works like X"). Earning/opportunity slots: pay (the figure and unit), pays_in (cash, gift cards, points, products), who_can_join ("anyone", "students", "no experience", "from India", "no matter your skill"), cost_to_join ("free to join"), open_now ("hiring now", "spots left"), payout (PayPal, UPI, "instant withdrawal"), deadline.',
    '   COPY the post\'s own words or figure into each slot, short (under 12 words), in the post\'s language. Never paraphrase, translate, soften, round or drop a word: "free" stays "free", "no matter what skill you have" stays as said, "up to" and "approx" stay.',
    '   license gets every licence or open-source word, as written ("MIT", "Apache-2.0", "open source"). cost is ONLY price words (free, ₹0, $20/mo, "no API key") - never "open source".',
    '   pay copies EVERY figure the post gives for that item with its words, joined by "; " ("up to $15/hour; approx ₹1,400; $3 bonus").',
    '   A promise the post makes about ALL items or about joining ("3 platforms to earn sitting in India", "ZERO COMMISSION", "no age limit") goes on EVERY item.',
    '   claims_secret: true on an item only if the post calls it secret, hidden, unknown or "nobody knows".',
    '   not_checkable: promises that fit no slot and cannot be checked ("low competition", "life-changing", "earn daily"), copied short.',
    '   ignored: phrases from the list below that are background (another app, an ad, a menu, an unrelated listing), not promises.',
    '   motive: "comment_for_link" (comment a word to get the link), "link_in_bio", "sells_course" (creator sells a course, ebook, series or community), "referral" (referral or invite code), or "none". Use only what the post itself says.',
    ...(hits.length ? [
      '   Code found these phrases in the post (speech, caption and screen text count the same). Put EACH one into the right slot of the right item, with the words around it, or into not_checkable / ignored:',
      '   ' + hits.map((h) => '"' + h.text + '"').join(', '),
    ] : []),
    ...(sites.length ? [
      '   Sites the post names, each with the slide or sentence it appears in. Make EACH site an item (its own name, domain = the site), and fill its promises ONLY from its own slide text - a figure on another slide belongs to another item. The slide heading ("Watching Ads") is not an item name:',
      ...sites.map((x) => '   - ' + x.site + ' : "' + x.context + '"'),
    ] : []),
    '',
    'Respond ONLY with valid JSON in this exact structure:',
    '{"post_topic":"tech","tech_name":"Primary title or main tool/website name","is_multi_tool":true,"tools":[{"name":"Tool or Website Name","github_repo":"owner/repo or null","domain_url":"domain.com or null","pip_command":"pip install ... or null","claim":"Core feature or claim stated","role":"subject","check":"what to verify"}],"claimed_features":["claim 1","claim 2"],"click_promises":["headline promise with its limits"],"search_queries":["query 1","query 2"],"card":{"type":"tool","items":[{"name":"Tool or Website Name","github_repo":"owner/repo or null","domain":"domain.com or null","listing":"exact listing title or null","promises":{"cost":"post words"},"claims_secret":false}],"not_checkable":["post words"],"ignored":["phrase"],"motive":"none"}}',
  ].join('\n');
  };

  // Groq's free tier refuses any SINGLE request over 8,000 tokens per minute
  // (Oct 7: a 20-slide carousel asked for 10,773 and both models refused it).
  // Split by MEASURED size - a text-heavy post may split after slide 4, a light
  // one not at all - and merge the parts. Nothing is cut.
  const parts = splitForBudget(cleanOcr, (ocr) => approxTokens(buildPrompt(ocr, { index: 0, count: 2 })));
  if (parts.length > 1) console.warn('Step 1: post sent in ' + parts.length + ' parts to stay under the per-request limit.');
  const results = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts.length > 1) {
      setJobNote('Long post: reading part ' + (i + 1) + ' of ' + parts.length);
      // Pace the parts: if the reader model's minute is spent, wait for it
      // rather than fire the next part into a refusal (Oct 7: four parts back
      // to back hit the per-minute output limit and the run failed).
      const waitMs = i > 0 ? modelWaitMs(MODEL_CHAINS.extract[0], approxTokens(buildPrompt(parts[i], { index: i, count: parts.length })) + 1500) : 0;
      if (waitMs > 0) {
        setJobNote('Long post: waiting for Groq\'s free limit before part ' + (i + 1) + ' of ' + parts.length, Date.now() + waitMs);
        await sleep(waitMs);
        setJobNote('Long post: reading part ' + (i + 1) + ' of ' + parts.length);
      }
    }
    results.push(await callGroq(apiKey, [
      { role: 'system', content: 'You are an expert technical entity and claim extraction system. Output strictly valid JSON.' },
      { role: 'user', content: buildPrompt(parts[i], { index: i, count: parts.length }) },
    ], { job: 'extract', json: true, temperature: 0, maxTokens: 8000, accept: (d) => d && (Array.isArray(d.tools) || typeof d.tech_name === 'string') }));
  }
  if (parts.length > 1) setJobNote(null);
  const data = results.length === 1 ? results[0] : mergeExtractions(results);
  // A click promise is the model's sentence, so code checks it: every figure in it must be in the post
  // (commas and spaces ignored; "1 lakh" / "18K" may be written out either way); one that brings a figure
  // of its own is dropped.
  if (Array.isArray(data.click_promises)) {
    const flat = (s) => String(s || '').toLowerCase().replace(/(\d)[,\s](?=\d)/g, '$1');
    const postNums = new Set((flat(transcript + ' ' + ocrText).match(/\d+(?:\.\d+)?/g) || []).map(Number));
    const inPost = (n) => [1, 1e3, 1e5, 1e6, 1e-3, 1e-5, 1e-6].some((m) => postNums.has(Math.round(n * m * 1e6) / 1e6));
    data.click_promises = data.click_promises.filter((c) => typeof c === 'string' && c.trim() &&
      (flat(c).match(/\d+(?:\.\d+)?/g) || []).every((n) => inPost(Number(n)))).slice(0, 4);
  }

  // Card check (CARD_DESIGN.md 11 A2-A3): drop slot values the post never says,
  // and re-ask once for phrases code found that no slot holds. Only the card is
  // taken from the re-ask, so the old flow's fields stay as first read.
  if (data.card && typeof data.card === 'object') {
    const postText = transcript + '\n' + ocrText;
    const hits = cardHits(transcript + '\n' + cleanOcr);
    const sites = earningText ? postSites(transcript, cleanOcr) : [];
    // Sites the post names that no item covers (by its domain or name) are leftovers too.
    const missingSites = () => sites.filter((x) => !((data.card && data.card.items) || []).some((it) =>
      siteHost(it.domain || '') === x.site || flatKey(it.name).includes(flatKey(x.site.split('.')[0])) || flatKey(x.site.split('.')[0]).includes(flatKey(it.name))));
    let check = checkCard(data.card, postText, hits, sites);
    let reasked = false;
    let siteLeft = missingSites();
    if ((check.leftovers.length || siteLeft.length) && parts.length === 1) {
      try {
        const again = await callGroq(apiKey, [
          { role: 'system', content: 'You are an expert technical entity and claim extraction system. Output strictly valid JSON.' },
          { role: 'user', content: buildPrompt(parts[0], { index: 0, count: 1 }) },
          { role: 'assistant', content: JSON.stringify({ card: data.card }) },
          { role: 'user', content: (check.leftovers.length ? 'You missed these phrases from the post: ' + check.leftovers.map((h) => '"' + h.text + '"').join(', ') +
            '. Put each into the right slot of the right item, copied with the words around it, or into not_checkable / ignored if it is background. ' : '') +
            (siteLeft.length ? 'You missed these sites the post names - add each as its own item with promises from its own slide: ' + siteLeft.map((x) => x.site + ' ("' + x.context.slice(0, 80) + '")').join('; ') + '. ' : '') +
            'Keep everything else. Respond ONLY with {"card": {...the full card...}}.' },
        ], { job: 'extract', json: true, temperature: 0, maxTokens: 8000, accept: (d) => d && d.card && Array.isArray(d.card.items) });
        reasked = true;
        data.card = again.card;
        check = checkCard(data.card, postText, hits, sites);
        siteLeft = missingSites();
      } catch (e) {
        console.warn('Card re-ask failed: ' + e.message);
      }
    }
    data.card.check = { hits: hits.length, sites: sites.length, rejected: check.rejected, leftovers: check.leftovers.map((h) => h.text), sites_missed: siteLeft.map((x) => x.site), reasked };
  }

  // Rule 7 asks for list items as "12. Word2Vec" so none is skipped; drop the
  // number again (order is kept) or the name never matches an evidence page.
  data.tools = (Array.isArray(data.tools) ? data.tools : []).map((t) =>
    t && typeof t.name === 'string' ? { ...t, name: t.name.replace(/^\s*\d{1,3}\s*[.):-]\s*/, '').trim() } : t
  );

  // Folder names on the creator's own computer are not tools. The PixelFriend
  // demo (Oct 6) had VS Code's Welcome page behind it, whose "Recent" list
  // reads "ScreenAlly ~/Projects | sipsip ~/Projects | finance-agent ...".
  // Stage 1 listed all five as tools and spent 7 of 10 searches on them, so
  // little evidence about the actual subject came back. A name the caption or
  // speech uses is kept even if it is also a folder.
  const folders = localFolderNames(ocrText);
  if (folders.size) {
    const said = flatKey(transcript);
    const isFolder = (name) => {
      const k = flatKey(name);
      return k.length >= 3 && folders.has(k) && !said.includes(k);
    };
    const dropped = (data.tools || []).filter((t) => isFolder(t.name)).map((t) => t.name);
    if (dropped.length) {
      data.tools = data.tools.filter((t) => !isFolder(t.name));
      data.search_queries = (data.search_queries || []).filter(
        (q) => !dropped.some((n) => flatKey(q).includes(flatKey(n)))
      );
      console.warn('Dropped local folder names listed as tools: ' + dropped.join(', '));
    }
  }

  // Deterministic query enrichment, same as the Python side. A repo slug read
  // off the screen is checkable evidence and must not depend on the model
  // remembering to ask about it.
  const queries = data.search_queries || [];

  // OCR produces slug-shaped junk from URLs and UI chrome: "l/github.com",
  // "v1/chat", "8081/v1", "github/workflows". Searching those burned 4 of 25
  // evidence rows on GitHub's own homepage. The native SourceEvidence layer
  // already rejects these; the JS path did not.
  const JUNK_SLUG_PARTS = new Set([
    'github.com', 'www.github.com', 'github', 'gitlab', 'workflows', 'blob', 'tree',
    'main', 'master', 'docs', 'doc', 'api', 'pip', 'http', 'https', 'v1', 'v1beta',
    'chat', 'models', 'responses', 'releases', 'raw', 'assets', 'static',
  ]);
  const isUsableSlug = (slug) => {
    const [owner, repo] = slug.split('/');
    if (!owner || !repo) return false;
    if (/^\d+$/.test(owner) || /^\d/.test(owner)) return false;       // "8081/v1"
    if (owner.length < 2 || repo.length < 2) return false;             // "l/github.com"
    if (JUNK_SLUG_PARTS.has(owner.toLowerCase())) return false;
    if (JUNK_SLUG_PARTS.has(repo.toLowerCase())) return false;
    if (slug.includes('.') && !repo.includes('.')) return false;       // "l/github.com" style
    return true;
  };

  // Other slug-shaped text on screen is weaker: file paths and "A/B" pairs read
  // exactly like owner/repo. On the AutoShorts reel, "M1/M2", "Users/nacbook",
  // "Applications/AutoShorts.app" and "Debian/Ubuntu" were put FIRST, pushed the
  // model's own searches past the 10-query cut, and the report then said no
  // repo existed. Drop the path-shaped ones, and queue the rest AFTER the
  // model's queries instead of before them.
  const looksLikePath = (slug) => {
    const [owner, repo] = slug.split('/');
    if (OS_PATH_PARTS.has(owner.toLowerCase())) return true;                   // Users/..., Applications/...
    if (/\.(app|dmg|exe|msi|zip|mp4|mov|png|jpe?g|gif|txt|md|json|ya?ml|pdf|csv|sh)$/i.test(repo)) return true;
    if (owner.length <= 3 && repo.length <= 3) return true;                    // M1/M2, A/B
    return false;
  };
  const slugPattern = /\b([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)\b/g;
  let match = slugPattern.exec(ocrText || '');
  while (match !== null) {
    const slug = match[1];
    if (!slug.startsWith('http') && isUsableSlug(slug) && !looksLikePath(slug)) {
      if (!queries.includes(slug + ' github')) queries.push(slug + ' github');
    }
    match = slugPattern.exec(ocrText || '');
  }
  // A repo the post PRINTS as a github.com URL goes first. The pattern above
  // stops at "github.com/jaywebtech" and never produced "jaywebtech/autoshorts",
  // so the one repo the creator pointed at was never searched for directly.
  for (const slug of printedGithubSlugs(ocrText).reverse()) {
    const q = slug + ' github';
    const at = queries.indexOf(q);
    if (at !== -1) queries.splice(at, 1);
    queries.unshift(q);
  }

  // Only search for tools the model actually anchored to a repo or package.
  // Querying a bare invented name ("Hidden Markov Model framework") returns
  // real pages about an unrelated subject, which then read as corroboration.
  (data.tools || []).forEach((tool) => {
    const repo = tool.github_repo && tool.github_repo !== 'null' ? tool.github_repo : null;
    if (repo && isUsableSlug(repo) && !queries.includes(repo + ' github')) {
      queries.unshift(repo + ' github');
    }
    const isPrimary = tool.name && data.tech_name &&
      tool.name.toLowerCase() === String(data.tech_name).toLowerCase();
    if (tool.name && (repo || tool.pip_command || isPrimary)) {
      const q = tool.name + ' github';
      if (!queries.includes(q)) queries.push(q);
    }
    // A product name OCR mangled is still worth searching, because a search
    // engine corrects spelling and hands back the canonical name in its result
    // titles. The KAT-Coder reel read as "AT-Coder-V2.5" - the K clipped off a
    // press-release screenshot - so the real model was never searched, never
    // entered the evidence, and the report ended up fact-checking the three
    // libraries visible in a code screenshot instead.
    //
    // Narrow on purpose: only names the post actually shows, long enough not to
    // be a word, and version-shaped. Querying bare invented names is what once
    // pulled real pages about an unrelated "Hidden Markov Model framework".
    const name = String(tool.name || '');
    const productShaped = name.length >= 6 && /[-_.]|\d/.test(name) && !/\s/.test(name);
    if (productShaped && String(ocrText || '').toLowerCase().includes(name.toLowerCase())) {
      if (!queries.includes(name)) queries.push(name);
    }
  });
  data.search_queries = queries.slice(0, 10);
  return data;
};

// Path segments that make "x/y" a file path, not a GitHub owner/repo.
const OS_PATH_PARTS = new Set([
  'users', 'user', 'home', 'applications', 'documents', 'downloads', 'desktop',
  'library', 'usr', 'opt', 'var', 'tmp', 'etc', 'bin', 'volumes', 'system',
  'program files', 'appdata', 'clips', 'shorts', 'videos', 'pictures', 'music',
]);

// ---- Money / side-hustle posts --------------------------------------------
//
// The pipeline was built for developer tools: does the repo / package exist?
// An earnings post ("These websites print money: Music Xray $5-20 per review,
// GoTranscript paid per minute ...") is a different question. The sites almost
// always exist; what needs checking is whether they pay what the post says.
// On the first such runs the GitHub/Hacker News checks filled 4 of the 12
// evidence seats, a stranger's GitHub repo titled the report, and the reviews
// that answer the question reached the model as titles with no text.

// Earning language only. Currency alone is not enough: "$20/month" is a price,
// and an AI-tool pricing post must stay a tech post.
// "Websites that (will) pay" is earning; "the card on which you will pay" is
// paying for a subscription (Oct 15, free ChatGPT Plus reel), so a bare
// "will pay" needs "you" after it.
const MONEY_HINT = /\b(?:earn|earns|earning|(?:passive|extra|side|monthly|daily|online|second|additional) income|get paid|getting paid|paid per|pays? (?:you|up to|around)|(?:that|which)(?: will)?(?: actually| really| truly)? pay(?: you)?|will(?: actually| really| truly)? pay you|side ?hustles?|make money|making money|prints? money|passive income|payouts?|work from home|cash ?out|withdraw(?:al)?)\b/i;
// A pay RATE: a currency amount per unit of work ("$5 to $20 per review").
// "Cost per task" on an AI pricing slide has no amount next to it and stays a
// tech post; so does an app that "earned $1M" (past tense, a startup story).
// No "per month": that is how prices are written ("Rs 59 per month", "$0 /
// month"), and both made tech posts look like side hustles (Oct 7).
const PAY_RATE = /(?:\$|₹|rs\.?\s?|inr\s?)\d[\d,.]*k?\s*(?:(?:to|-)\s*(?:\$|₹|rs\.?\s?)?\d[\d,.]*k?\s*)?(?:per|\/|an?|each)\s*(?:review|survey|task|hour|hr|day|minute|min|video|episode|article|song|word)\b/i;

// A money post: earning language, and nothing anchored to code (no repo, no
// install command) - "earn with this Python bot" is still a tech post.
//
// The earning language must come from the POST ITSELF - its caption, its
// title, what the creator says - or appear more than once on the slides. On
// Oct 7 three tech posts were checked as side hustles over one line of slide
// text: an Airtel price hike ("Rs 59 per month"), an AI tool's pricing card
// ("$0 / month") and one tool's own "Start Earning" button in a list of seven.
//
// One mention in the SPEECH is not enough either: creators end tech reels with
// "want to earn from content creation? check my bio" (Oct 15, Tabby AI). The
// speech counts with the slides (2+ mentions), or once if it names a pay rate.
export const moneyPost = (claimsData, text, headline = text, speech = '') => {
  const tools = (claimsData && claimsData.tools) || [];
  const codeAnchored = tools.some((t) => (t.github_repo && t.github_repo !== 'null') || t.pip_command) ||
    printedGithubSlugs(text).length > 0 ||
    /\b(?:pip3?|npm|brew|cargo)\s+install\b|\bnpm i\b/i.test(text);
  if (codeAnchored) return false;
  const said = [headline, (claimsData && claimsData.tech_name) || ''].join(' ');
  if (MONEY_HINT.test(said) || PAY_RATE.test(said) || PAY_RATE.test(speech)) return true;
  // The post's own text only: the model's claims restate the same slide, so
  // one "Start Earning" button counted twice (Oct 7, Glambase).
  const body = String(text || '');
  const flags = MONEY_HINT.flags.includes('g') ? MONEY_HINT.flags : MONEY_HINT.flags + 'g';
  const hits = (body.match(new RegExp(MONEY_HINT.source, flags)) || []).length +
    (body.match(new RegExp(PAY_RATE.source, flags)) || []).length;
  return hits >= 2;
};

// ---- News mode (Oct 23) ----
//
// A security-incident / tech-news reel is about an EVENT, not a tool. The PHP
// "PHP2Shell" reel (two critical CVEs, patched Oct 21, found with AI) went down
// the tool path: it searched "Cloudflare cloudflare.com" and "Qualys
// qualys.com", read 4 pages (none of them news), and the judge - whose
// knowledge predates the event - called "AI caught the bug" unsupported and the
// verdict MISLEADING, twice. Every core claim was true; only "half the internet
// was down" and "WordPress runs half the internet" were inflated.
//
// A CVE id is enough; otherwise 3 different incident words. Code-anchored
// posts (a repo, an install command) stay tech posts. Checked on 173 logged
// posts: none switched mode.
//
// "Code-anchored" is read from the POST'S OWN TEXT only, not from the model's
// tool fields. On the two "Black October" posts (Oct 23) the model filled in
// BerriAI/litellm and "pip install litellm" for a news roundup that printed
// neither, so both went down the tool path, read product homepages, found no
// incident reports and called a true post MISLEADING at 95.
const CVE_ID = /\bCVE-\d{4}-\d{3,}\b/gi;
const NEWS_HINT = /\b(?:vulnerabilit(?:y|ies)|zero[- ]day|0-day|exploit(?:ed|s)?|data breach|breached|hacked|hackers?|ransomware|malware|remote code execution|RCE|security (?:update|patch|release|flaw|bug)|emergency (?:update|patch)|patched|leaked|outage|went down|CVSS)\b/gi;
const FIN_HINT = /\b(?:IPO|grey market premium|GMP|price band|issue size|allotment|listing (?:date|day|gains?)|anchor investors?|subscribed \d+(?:\.\d+)?x)\b/gi;
export const newsPost = (claimsData, text) => {
  const codeAnchored = printedGithubSlugs(text).length > 0 ||
    /\b(?:pip3?|npm|brew|cargo)\s+install\b|\bnpm i\b/i.test(text);
  if (codeAnchored) return false;
  const body = String(text || '');
  const words = new Set((body.match(NEWS_HINT) || []).map((m) => m.toLowerCase())).size;
  // A CVE id needs one incident word with it: "22 NLP Techniques" uses
  // CVE-2026-12345 as a sample entity to extract, with no incident at all.
  if ((body.match(CVE_ID) || []).length && words >= 1) return true;
  // Finance news (Oct 26): the Jio IPO post went down the tool path, searched
  // eight bank homepages and was judged against an issue size the model
  // remembered. Two different IPO terms make it an event.
  const finance = new Set((body.match(FIN_HINT) || []).map((m) => m.toLowerCase())).size;
  return words >= 3 || finance >= 2;
};

// Searches about the EVENT: each CVE id, the event name, then each claim next
// to the event name, then the model's own queries without the "<product>
// <domain>" homepage lookups that filled the PHP run.
const newsQueries = (claimsData, text) => {
  const name = String((claimsData && claimsData.tech_name) || '').trim();
  const out = [];
  const add = (q) => {
    q = String(q || '').replace(/\s+/g, ' ').trim();
    if (q.length >= 4 && out.length < 10 && !out.some((x) => x.toLowerCase() === q.toLowerCase())) out.push(q);
  };
  const cves = [...new Set((String(text || '').match(CVE_ID) || []).map((c) => c.toUpperCase()))];
  for (const c of cves.slice(0, 2)) add(c);
  if (name) add(name + ' news');
  for (const c of ((claimsData && claimsData.claimed_features) || []).slice(0, 5)) {
    const words = String(c).split(/\s+/).slice(0, 10).join(' ');
    add((name && !words.toLowerCase().includes(name.toLowerCase()) ? name + ' ' : '') + words);
  }
  for (const q of (claimsData && claimsData.search_queries) || []) {
    if (/\s(?:official|[\w-]+\.(?:com|org|net|io|ai|dev))$/i.test(String(q))) continue;
    add(q);
  }
  return out;
};

// News articles, advisories and vendor blog posts, not homepages or login
// pages: a dated path, or a news/blog/security/advisory section.
const NEWS_URL = /\/20\d\d\/|\/(?:news|blog|blogs|security|advisor(?:y|ies)|article|articles|press|research|threat|vulnerabilit)/i;
const isNewsRow = (row) => NEWS_URL.test(String(row && row.url || '')) || /\bCVE-\d{4}-\d{3,}\b/i.test(String(row && row.title || ''));

// The platforms the post names, in the order it names them.
const moneyPlatforms = (claimsData) => {
  const out = [];
  for (const t of (claimsData && claimsData.tools) || []) {
    const n = String(t.name || '').trim();
    // Payment methods ("paid via PayPal") are not the earning platform (Nov 21).
    if (n.length >= 2 && !PAYMENT_RE.test(n) && !out.some((x) => x.toLowerCase() === n.toLowerCase())) out.push(n);
  }
  return out.slice(0, 5);
};

// Searches about the CLAIM, spread so every platform gets some: one query per
// platform first, then a second round, and so on. The first run searched only
// "<site> reviews scam reddit", and the last two platforms got no evidence at all.
const moneyQueries = (platforms, claimsData, text) => {
  const india = /\bindia\b|₹|\brupees?\b|\binr\b|\blakhs?\b/i.test(text);
  const perPlatform = platforms.map((p) => [
    p + ' reviews trustpilot',
    p + ' how much can you really earn reddit',
    p + ' payment proof withdrawal problems',
    p + ' scam or legit',
    ...(india ? [p + ' India payout'] : []),
  ]);
  const out = [];
  for (let round = 0; out.length < 10 && round < 5; round++) {
    for (const qs of perPlatform) {
      if (out.length >= 10) break;
      if (qs[round] && !out.includes(qs[round])) out.push(qs[round]);
    }
  }
  // No named platform ("make $100 a day with ChatGPT"): search the claims.
  for (const c of (claimsData && claimsData.claimed_features) || []) {
    if (out.length >= 10) break;
    const q = String(c).slice(0, 90) + ' reddit real experience';
    if (!out.includes(q)) out.push(q);
  }
  for (const q of (claimsData && claimsData.search_queries) || []) {
    if (out.length >= 10) break;
    if (!out.includes(q)) out.push(q);
  }
  return out;
};

// The 12 rows the model reads for a money post: no code registries, the
// Trustpilot readings and "what people say" rows first, and every platform
// gets up to 3 seats before any platform gets a fourth.
const CODE_REGISTRY = /github\.com|hn\.algolia\.com|news\.ycombinator\.com|pypi\.org|npmjs\.com|huggingface\.co/i;
const rankMoneyEvidence = (evidence, platforms, claimsData = {}) => {
  // A platform's Trustpilot page arrives twice: once as the row the Trustpilot
  // check READ, once as the bare search result with no text. Keep the read one
  // - the duplicates took 4 of the 12 seats on the first money-mode run.
  const pageKey = (u) => String(u || '').toLowerCase().split(/[?#]/)[0].replace(/\/+$/, '');
  const readPages = new Set((evidence || [])
    .filter((r) => /^Trustpilot - /.test(String(r.title || '')))
    .map((r) => pageKey(r.url)));
  const rows = (evidence || []).filter((r) =>
    !CODE_REGISTRY.test(String(r.url || '')) &&
    // A search engine's result list is not evidence (Nov 26: duckduckgo.com
    // rows reached the judge on most money posts).
    !SEARCH_PAGE.test(String(r.url || '')) &&
    (/^Trustpilot - /.test(String(r.title || '')) || !readPages.has(pageKey(r.url))));
  // Nov 26: official pay/jobs pages lead (they settled most money labels);
  // Trustpilot was +30 and settled none, so it no longer outranks them.
  const score = (r) =>
    (isOfficialRow(r, platforms, claimsData) ? 40 : 0) +
    (/^(Trustpilot - |What people say about)/.test(String(r.title || '')) ? 8 : 0) +
    ((r.pagePreview || '').length > 0 ? 10 : 0) +
    ((r.snippet || '').length > 0 ? 2 : 0);
  const sorted = rows.map((r, i) => ({ r, i, s: score(r) })).sort((a, b) => (b.s - a.s) || (a.i - b.i));
  const keyOf = (r) => {
    const raw = (String(r.title || '') + ' ' + String(r.url || '')).toLowerCase();
    const hay = flatKey(raw);
    // Short names ("Rev") must match as a word, or every "reviews" row is Rev's.
    const p = platforms.find((x) => {
      const k = flatKey(x);
      if (k.length < 3) return false;
      return k.length < 5 ? new RegExp('(^|[^a-z0-9])' + escapeForRegex(k) + '([^a-z0-9]|$)').test(raw) : hay.includes(k);
    });
    return p ? p.toLowerCase() : '_other';
  };
  const kept = [];
  const perPlatform = {};
  for (const cap of [1, 2, 3]) {
    for (const x of sorted) {
      if (kept.length >= MAX_EVIDENCE_ROWS) break;
      if (kept.includes(x.r)) continue;
      const k = keyOf(x.r);
      if (k !== '_other' && (perPlatform[k] || 0) >= cap) continue;
      if (k === '_other' && cap < 3) continue;
      perPlatform[k] = (perPlatform[k] || 0) + 1;
      kept.push(x.r);
    }
  }
  for (const x of sorted) {
    if (kept.length >= MAX_EVIDENCE_ROWS) break;
    if (!kept.includes(x.r)) kept.push(x.r);
  }
  return kept;
};

// "Side hustles: Music Xray, GoTranscript, Upwork +1" rather than "Unidentified"
// or a random repo name.
const moneyTitle = (platforms, modelName, author) => {
  if (platforms.length >= 2) {
    const shown = platforms.slice(0, 3).join(', ');
    return 'Side hustles: ' + shown + (platforms.length > 3 ? ' +' + (platforms.length - 3) : '');
  }
  if (platforms.length === 1) return platforms[0];
  const handle = flatKey(author);
  const name = String(modelName || '').trim();
  if (name && !(handle && flatKey(name).includes(handle))) return name;
  return 'Earning claim';
};

// ---- List posts ("22 NLP techniques", "top 5 recruiters") ------------------
//
// The subject picker abstains on these by design - a headline is not a product
// - and the report was then titled "Unidentified" with -25 confidence for
// "subject not confirmed", on posts that never had a single subject.

const LIST_NAME = /^\s*(?:top\s*)?\d+\s+\S|\btop\s+\d+\b|\b\d+\s+(?:tools|websites|sites|apps|techniques|ways|courses|repos|repositories|platforms|jobs|tips|libraries|projects|ideas|recruiters|companies|skills)\b/i;
const isListPost = (modelName, tools) =>
  ((tools || []).length >= 3) || LIST_NAME.test(String(modelName || ''));

// The model's own name for the post, unless it is the creator's handle (the
// picker rejects handles on purpose - the app once published one as the
// product); otherwise the first tools it found.
const listTitle = (modelName, tools, author) => {
  const name = String(modelName || '').trim();
  const handle = flatKey(author);
  if (name && !(handle && handle.length >= 3 && flatKey(name).includes(handle))) return name;
  const names = (tools || []).map((t) => String(t.name || '').trim()).filter(Boolean);
  if (names.length >= 2) return names.slice(0, 3).join(', ') + (names.length > 3 ? ' +' + (names.length - 3) : '');
  return names[0] || null;
};

// "busybee_website" and "busybee website" are the same name.
const flatKey = (s) => String(s || '').toLowerCase().replace(/[\s_.\-]+/g, '');

// Dec 18: last-resort title. The picker abstains on names with too few signals ("anti.jobs", "Microsoft
// Fabric Data Days") and the post showed "Unidentified" (8 of 57 checks in Sheets 14-16) while the card
// had found that very name's official, live site. Two independent finds agree: the model's name (or a
// subject tool) equals a card item that has a live official link. Window titles and handles never get one.
const cardTitle = (modelName, tools, card) => {
  const items = (card && Array.isArray(card.fields)) ? card.fields : [];
  const names = [modelName, ...(tools || []).filter((t) => t && t.role === 'subject').map((t) => t.name)]
    .map(flatKey).filter((k) => k.length >= 4);
  if (!names.length) return null;
  const same = (a, b) => a === b || (Math.min(a.length, b.length) >= 6 && (a.includes(b) || b.includes(a)));
  const hit = items.find((f) => f && /^https?:\/\//.test(String(f.official_link || ''))
    && (f.alive === 'live' || f.exists === 'yes') && names.some((k) => same(k, flatKey(f.name))));
  return hit ? String(hit.name).slice(0, 60) : null;
};

// Names OCR read as "<name> ~/Projects", "<name> /Projects", "<name> -/Projects"
// or "<name> ~/.gemini/antigravity/scratch" - an IDE's recent-folders list.
// OCR drops or mangles the "~", so the path word or a slash path is the tell.
// The whole line must be exactly "<name> <home folder>" - a looser version
// (any "name some/path") flagged real subjects like graphify and claude.
const LOCAL_FOLDER_LINE = /^([A-Za-z][\w.-]{2,}(?: [A-Za-z][\w.-]+)?)\s*(?:~|-)?\/?(?:Projects|Documents|Desktop|Downloads|Developer|repos|workspace)\/?$/i;
const localFolderNames = (ocrText) => {
  const out = new Set();
  for (const line of String(ocrText || '').split(/\s*\|\s*|\n/)) {
    const m = line.trim().match(LOCAL_FOLDER_LINE);
    if (m) out.add(flatKey(m[1]));
  }
  // One "Claude Projects" line is a product feature, not a folder list. A
  // recent-folders list always has several entries.
  return out.size >= 2 ? out : new Set();
};

// Repos the post prints as a github.com URL, as owner/repo. OCR splits URLs
// ("github. com/", "github.c om/"), so the separators are whitespace-tolerant.
const printedGithubSlugs = (ocrText) => {
  const out = [];
  const re = /github\s*\.\s*c\s*o\s*m\s*\/\s*([\w.-]+)\s*\/\s*([\w.-]+)/gi;
  for (const m of String(ocrText || '').matchAll(re)) {
    const slug = m[1] + '/' + m[2].replace(/\.git$/i, '').replace(/\.+$/, '');
    if (!GITHUB_RESERVED_PATHS.has(m[1].toLowerCase()) && !out.some((s) => s.toLowerCase() === slug.toLowerCase())) {
      out.push(slug);
    }
  }
  return out;
};

// Websites the post prints ("apply.headlinema.com/apply/...", "oxaam.com",
// "tabitoken.com"), opened directly by checkPrintedSite (Oct 26). Social,
// CDN and link-in-bio hosts say nothing about the claim; GitHub has its own
// check. OCR noise ("careers.ey,com", "hcltech.con") simply does not match.
const SKIP_HOSTS = /(^|\.)(instagram\.com|fbcdn\.net|facebook\.com|youtube\.com|youtu\.be|tiktok\.com|x\.com|twitter\.com|threads\.net|linktr\.ee|linkedin\.com|github\.com|qithub\.com|9ithub\.io|google\.com|whatsapp\.com|t\.me|telegram\.me|wa\.me|bit\.ly|beehiv\.com|substack\.com)$/i;
// The caption's hosts first (typed, so spelled right), then the slides' by how
// often they appear. Dropped: the creator's own watermark site ("gittrend.io"
// on every frame of a gittrend post), placeholders ("llm-gatewayexample.com"),
// and OCR fragments of a longer host ("token.com" from "tabitoken.com",
// "pply.headlinema.com" from "apply.headlinema.com").
export const printedSites = (caption, ocrText, author = '') => {
  const re = /\b(?:https?:\/\/)?((?:[a-z0-9][a-z0-9-]{0,62}\.)+(?:com|ai|io|dev|app|co|org|net|in|so|me|xyz|tech|sh|gg|site|online|store|shop))\b(\/[\w\-./%?=&#]*)?/gi;
  const handle = String(author || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const found = new Map();
  [[caption, 100], [ocrText, 1]].forEach(([text, weight]) => {
    for (const m of String(text || '').matchAll(re)) {
      const host = m[1].toLowerCase().replace(/^www\./, '');
      const name = host.split('.').slice(0, -1).join('').replace(/[^a-z0-9]/g, '');
      if (SKIP_HOSTS.test(host) || /^\d/.test(host) || /example/.test(host)) continue;
      if (handle.length >= 4 && (name.includes(handle) || handle.includes(name))) continue;
      const path = m[2] && m[2].length > 1 ? m[2].replace(/[.,)]+$/, '') : '';
      const prev = found.get(host) || { score: 0, path: '' };
      found.set(host, { score: prev.score + weight, path: prev.path || path });
    }
  });
  const hosts = [...found.keys()];
  return hosts
    // A fragment is cut mid-name ("token.com" in "tabitoken.com"); a parent
    // domain ("xorcise.ai" under "docs.xorcise.ai") is kept.
    .filter((h) => !hosts.some((o) => o.length > h.length && o.endsWith(h) && o[o.length - h.length - 1] !== '.'))
    .sort((x, y) => found.get(y).score - found.get(x).score)
    .map((h) => 'https://' + h + found.get(h).path);
};

// The caption's first real sentence, as one extra search (Oct 26). The
// subject a creator writes in a sentence ("Google just open-sourced a harness
// that lets your AI agents upgrade themselves") finds the story even when OCR
// mangled the name on the slide ("Harness²" read as "Harness").
export const captionLead = (caption) => {
  const text = String(caption || '').replace(/^>\s*\S+\s+/, '').replace(/#\w+/g, ' ')
    .replace(/View all [\d,]+ comments/gi, ' ').replace(/\[[^\]]*\]/g, ' ')
    .replace(/[\u{1F000}-\u{1FFFF}←-⯿\u{FE0F}]/gu, ' ');
  const sentence = text.replace(/([.!?])\s+/g, '$1\n').split(/\n+/)
    .map((x) => x.replace(/\s+/g, ' ').trim())
    .find((x) => x.split(' ').length >= 5 && !/\b(?:comment|follow|dm|link in bio|save this|share this|disclaimer)\b/i.test(x));
  return sentence ? sentence.replace(/[.!?]+$/, '').split(' ').slice(0, 12).join(' ') : null;
};

// Groq's free tier caps a single request at 8000 tokens for this org, and a
// long reel (88s of transcript + 10 frames of OCR + 30 evidence rows) was
// asking for 9050 - a hard failure that no amount of waiting fixes.
// Budget the payload instead of truncating it blindly at the end.
const MAX_EVIDENCE_ROWS = 12;
const MAX_PAGE_PREVIEW = 300;
const OWN_PAGE_PREVIEW = 1500;
const JUDGE_POST_CHARS = 1600;

// Slide parts the caption already says, dropped (12+ chars, compared without
// case or punctuation). Short parts stay: they carry list positions.
const flatText = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
export const dropCaptionText = (ocr, caption) => {
  const cap = ' ' + flatText(caption) + ' ';
  return String(ocr || '').split('\n').map((line) => line.split(/\s*\|\s*/)
    .filter((seg) => { const k = flatText(seg); return k.length < 12 || !cap.includes(' ' + k + ' '); })
    .join(' | ')).filter((l) => l.trim()).join('\n');
};

// The extraction as the judge needs it: no search queries, no empty fields.
export const compactClaims = (c) => {
  const prune = (v) => {
    if (Array.isArray(v)) return v.map(prune).filter((x) => x !== undefined);
    if (v && typeof v === 'object') {
      const o = {};
      for (const [k, x] of Object.entries(v)) { const p = prune(x); if (p !== undefined) o[k] = p; }
      return Object.keys(o).length ? o : undefined;
    }
    return v === null || v === 'null' || v === '' || v === false ? undefined : v;
  };
  const { search_queries, post_topic, ...rest } = c || {};
  return { tech_name: (c && c.tech_name) ?? null, ...(prune(rest) || {}) };
};

// Relevance first, page text second.
//
// The first version of this ranked purely on "has scraped page text", which
// backfired badly: on the nanobot run the only rows with page text were
// github.com, github.com/github, desktop.github.com and Wikipedia's GitHub
// article - chrome that happens not to block scrapers. The actual repo page
// scraped to zero characters. Having page text measures who allows scraping,
// not who is relevant.
// `pinned` - repo slugs that must reach the model: the subject the picker chose
// and any repo the post prints. The AutoShorts reel fetched JayWebtech/autoshorts
// on all five runs, but on three of them rows about Homebrew, Winget, FFmpeg,
// Rust and React filled the 12 seats first; the model then wrote "no public
// repository was found" and the verdict went MISLEADING. Same post, same input,
// TRUE / PARTIALLY_TRUE / MISLEADING depending on the order of the searches.
const rankEvidence = (evidence, techName, tools, pinned = [], opts = {}) => {
  const pins = pinned.map((s) => 'github.com/' + String(s).toLowerCase());
  const isPinned = (item) => {
    const url = String(item.url || '').toLowerCase();
    return pins.some((p) => url.includes(p + '/') || url.endsWith(p) || url.includes(p + '?') || url.includes(p + '#'));
  };
  const needles = [];
  if (techName) needles.push(String(techName).toLowerCase());
  // Tools only named in passing do not pull rows up (Nov 21).
  const subjects = opts.list ? (tools || []) : subjectTools({ tools });
  for (const t of subjects) {
    if (t.github_repo && t.github_repo !== 'null') needles.push(String(t.github_repo).toLowerCase());
    if (t.name) needles.push(String(t.name).toLowerCase());
  }
  // Fuzzy variants, because a project's own page often uses the name it was
  // RENAMED to. On the nanobot run, "clawdbot" scored zero against
  // openclaw/openclaw - the very row that settles what Clawdbot actually is -
  // so the rename evidence was trimmed away before the model ever saw it.
  for (const n of [...needles]) {
    const bare = n.split('/').pop();
    if (bare && bare.length >= 4) {
      needles.push(bare);
      needles.push(bare.replace(/[-_.]/g, ''));
      if (bare.length >= 6) needles.push(bare.slice(0, Math.max(4, bare.length - 3)));
    }
  }
  const uniq = [...new Set(needles.filter((n) => n.length >= 4))];

  // Rows about the SUBJECT outrank rows about side tools. The pin above only
  // covers a subject that is a GitHub repo; Jev (Oct 2) was a name from the
  // caption, so all 12 seats went to Claude Code / Codex / TypeSafe pages, the
  // model read nothing about Jev, called it "fabricated" and the verdict went
  // MISLEADING -> FAKE between two runs. Matched at a word start, so a short
  // name like "jev" does not hit the middle of unrelated words.
  const subjectNeedles = [...new Set([
    String(techName || '').toLowerCase().trim(),
    String(techName || '').toLowerCase().replace(/[\s_.-]+/g, ''),
    String(techName || '').toLowerCase().replace(/\s+/g, '-'),
  ])].filter((n) => n.length >= 3);
  const aboutSubject = (hay) =>
    subjectNeedles.some((n) => new RegExp('(?:^|[^a-z0-9])' + escapeForRegex(n)).test(hay));
  const LEAD_STOP = /^(?:just|that|this|with|your|their|them|they|have|from|what|when|will|into|lets|without|about|every|which|more|than|here|there|these|those|been|being|could|would|should|also|only|like|make|makes|made|free|best|thing)$/;
  const leadWords = [...new Set(String(opts.lead || '').toLowerCase().match(/[a-z0-9]{4,}/g) || [])]
    .filter((w) => !LEAD_STOP.test(w));

  const score = (item) => {
    const hay = `${item.url || ''} ${item.title || ''}`.toLowerCase();
    let s = isPinned(item) ? 100 : 0;
    // "GitHub search - Agent Reach" whose repos all have other names is a list
    // of strangers' repos (Nov 21: it led with anthropics/claude-code).
    const strangers = /^GitHub search - /.test(item.title || '') && /\(name differs/.test(item.snippet || '');
    if (aboutSubject(hay) && !strangers) s += 40;
    if (strangers) s -= 15;
    const onTopic = uniq.some((n) => hay.includes(n));
    if (onTopic) s += 10;
    // A bare domain root is usually a landing page rather than evidence - but
    // not when the domain IS the subject, e.g. nanobot.wiki.
    if (!onTopic && /^https?:\/\/[^/]+\/?$/.test(item.url || '')) s -= 8;
    if ((item.pagePreview || '').length > 0) s += 3;
    // News mode: articles and advisories about the event outrank homepages.
    if (opts.news && isNewsRow(item)) s += 30;
    // No named subject: rows matching the caption's own description (Oct 26:
    // "Google just open-sourced a harness that lets your AI agents upgrade
    // themselves" - Harness²'s repo and articles were found, then trimmed for
    // rows about GLM-5, the only name left).
    if (leadWords.length) s += Math.min(20, 5 * leadWords.filter((w) => hay.includes(w)).length);
    return s;
  };

  // Subject rows lead, but leave at least 4 seats for everything else: the
  // report still has to check the side tools the post names.
  const MAX_SUBJECT_ROWS = MAX_EVIDENCE_ROWS - 4;
  const ranked = [...(evidence || [])]
    .map((item, i) => ({ item, i, s: score(item) }))
    .sort((a, b) => (b.s - a.s) || (a.i - b.i));
  const kept = [];
  // A list post: first the best row for EACH item, so no item reaches the
  // judge with nothing (Oct 9: 3 of 9 items unverified on friends' lists),
  // and 16 seats instead of 12. Single-subject posts are unchanged.
  const maxRows = opts.list ? 16 : MAX_EVIDENCE_ROWS;
  if (opts.list) {
    for (const t of tools || []) {
      if (kept.length >= maxRows) break;
      const k = flatKey(t && t.name);
      if (k.length < 3) continue;
      const strange = (x) => /^GitHub search - /.test(x.item.title || '') && /\(name differs/.test(x.item.snippet || '');
      const free = ranked.filter((x) => !kept.includes(x.item) && !strange(x));
      const hit = free.find((x) => flatKey(String(x.item.url || '')).includes(k)) ||
        free.find((x) => flatKey(String(x.item.title || '') + ' ' + String(x.item.url || '') + ' ' + String(x.item.snippet || '')).includes(k));
      if (hit) kept.push(hit.item);
    }
  }
  // Single-subject posts: the best row for each SUBJECT tool first, preferring
  // its own address (Nov 21: the agent-reach repo was found, but 4 rows about
  // the tools it "works with" were sent instead).
  if (!opts.list) {
    for (const t of subjects.slice(0, 4)) {
      const k = flatKey(t && t.name);
      if (k.length < 3) continue;
      const inUrl = (x) => flatKey(String(x.item.url || '')).includes(k);
      const inAny = (x) => flatKey(String(x.item.title || '') + ' ' + String(x.item.url || '')).includes(k);
      const ok = (x) => !kept.includes(x.item) && !(/^GitHub search - /.test(x.item.title || '') && /\(name differs/.test(x.item.snippet || ''));
      const hit = ranked.find((x) => ok(x) && inUrl(x)) || ranked.find((x) => ok(x) && inAny(x));
      if (hit) kept.push(hit.item);
    }
  }
  let subjectRows = 0;
  for (const x of ranked) {
    if (kept.length >= maxRows) break;
    if (kept.includes(x.item)) continue;
    const isSubject = x.s >= 40 && !isPinned(x.item);
    if (isSubject && subjectRows >= MAX_SUBJECT_ROWS) continue;
    if (isSubject) subjectRows += 1;
    kept.push(x.item);
  }
  // Seats the cap left empty go back to subject rows rather than staying unused.
  for (const x of ranked) {
    if (kept.length >= maxRows) break;
    if (!kept.includes(x.item)) kept.push(x.item);
  }
  return kept;
};

// Carousels print their own slide counter - "01/07" on slide one. When the
// number of images actually fetched is short of the declared total, the
// extraction is incomplete, and that is a fact the pipeline can state instead
// of discovering by accident. Set 3 fetched 2 of a 7-slide post and then
// reported "no public repository exists" for a tool that lives on slide 3.
export const slideCoverage = (ocrText, imagesUsed) => {
  const seen = Number(imagesUsed || 0);
  if (!seen) return null;
  let declared = 0;
  for (const m of String(ocrText || '').matchAll(/\b0?(\d{1,2})\s*\/\s*0?(\d{1,2})\b/g)) {
    const index = Number(m[1]);
    const total = Number(m[2]);
    // A plausible slide counter, not a date or a fraction in a price.
    if (total >= 2 && total <= 20 && index >= 1 && index <= total) {
      declared = Math.max(declared, total);
    }
  }
  return declared > seen ? { declared, seen } : null;
};

// Per-claim checking (Nov 23). The one big judge call reads the top of 4-10
// pages; answers to pay, licence or limit claims sit deeper (money posts 1/21
// on the dev set). Here every fetched page is cut into small passages, each
// main claim gets the passages that match it best (BM25 keyword scoring), and
// one small call judges each claim only against its own passages.
export const cleanPageText = (raw) => String(raw || '')
  .replace(/Title:[\s\S]{0,400}?Markdown Content:\s*/, '')
  .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
  .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/https?:\/\/\S+/g, ' ')
  .replace(/[*#|_=`>]{1,}|-{3,}/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

const CHUNK_CHARS = 450;
export const chunkRows = (rows) => {
  const out = [];
  for (const row of rows || []) {
    const text = cleanPageText(row.pagePreview || row.snippet || '');
    if (!text) continue;
    const sentences = text.replace(/([.!?])\s+/g, '$1|').split('|');
    let cur = '';
    for (const s of sentences) {
      if (cur && cur.length + s.length > CHUNK_CHARS) { out.push({ row, text: cur.trim() }); cur = ''; }
      cur += (cur ? ' ' : '') + s.slice(0, CHUNK_CHARS * 2);
    }
    if (cur.trim().length > 40) out.push({ row, text: cur.trim() });
  }
  return out;
};

const STOP = new Set('the a an and or of to in on for is are was be with it this that you your can by as at from its it\'s get all any not no but so if how what'.split(' '));
// Dots split words ("Arc.dev" -> arc, dev) but stay inside numbers ("3.5").
const termsOf = (s) => String(s || '').toLowerCase().replace(/(\D)\.|\.(\D)/g, '$1 $2').replace(/[^a-z0-9$₹%.\s]/g, ' ').split(/\s+/)
  .map((w) => w.replace(/^\.+|\.+$/g, '')).filter((w) => w && !STOP.has(w));

export const topChunks = (chunks, query, k = 4, perUrl = 2) => {
  const q = [...new Set(termsOf(query))];
  if (!q.length || !chunks.length) return [];
  const docs = chunks.map((c) => c.terms || (c.terms = termsOf(c.text)));
  const avg = docs.reduce((n, d) => n + d.length, 0) / docs.length || 1;
  const df = {};
  for (const d of docs) for (const t of new Set(d)) df[t] = (df[t] || 0) + 1;
  const N = docs.length;
  const scored = chunks.map((c, i) => {
    const d = docs[i];
    const tf = {};
    for (const t of d) tf[t] = (tf[t] || 0) + 1;
    let s = 0;
    for (const t of q) {
      if (!tf[t]) continue;
      const idf = Math.log(1 + (N - df[t] + 0.5) / (df[t] + 0.5));
      s += idf * (tf[t] * 2.2) / (tf[t] + 1.2 * (0.25 + 0.75 * d.length / avg));
    }
    return { c, s };
  }).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
  const picked = [];
  const perHost = {};
  for (const { c } of scored) {
    const u = String(c.row.url || '');
    if ((perHost[u] || 0) >= perUrl) continue;
    perHost[u] = (perHost[u] || 0) + 1;
    picked.push(c);
    if (picked.length >= k) break;
  }
  return picked;
};

// checks: [{claim, main}] from the big judge. Returns the same list with
// status/source/quote/search filled from the focused call. Only claims whose
// index is in `only` (default: all) are sent.
const CLAIM_ANSWER_TOKENS = 1200;
// Dec 8: per-point judge (see checkClaimsFocused). ASSAY_OLD_JUDGE=1 = old judge, for paired measurement only.
const pointsJudge = () => !(typeof process !== 'undefined' && process.env && process.env.ASSAY_OLD_JUDGE === '1');// Dec 7 (step A): majority-of-3 votes on main claims + catch question tried and removed: on 19 unstable
// reels x2 runs, verdict flips 7/19 with votes vs 5/19 without, right 18 vs 19/38, +19 s per reel.
// A search engine's result list is not a page about the claim: its titles often
// echo the post's own words (Nov 27: "FreeUp has low competition" was
// "supported" by a duckduckgo result title).
export const SEARCH_PAGE = /duckduckgo\.com|bing\.com\/search|google\.[a-z.]+\/search/;
// Passage ids under each claim: up to 12 (2 per platform x 6).
const PASSAGE_IDS = 'abcdefghijkl';

export const checkClaimsFocused = async (apiKey, checks, rows, claimsData, post = {}, only = null) => {
  // Dec 7 (fix 2): every passage carries its source kind. Reel mirrors are dropped; another site's
  // passage that mostly repeats the post is the post again, not a check of it.
  const spec = post.official || officialSpec({});
  const postSh = postShingles(post.postText || '');
  const chunks = chunkRows((rows || []).filter((r) => !SEARCH_PAGE.test(String((r && r.url) || ''))))
    .map((ch) => Object.assign(ch, { kind: sourceKind(ch.row.url, spec) }))
    .filter((ch) => ch.kind !== 'mirror' && ch.kind !== 'repost' && !(ch.kind !== 'official' && echoShare(ch.text, postSh) >= 0.6));
  const names = subjectTools(claimsData || {}).map((t) => t.name).filter(Boolean).join(' ');
  const payWords = post.money ? ' pay paid per hour earn payout $ ₹ minimum scam' : '';
  // Nov 27: in a money post listing several platforms, the top 4 passages for
  // "these sites pay beginners" were all about the first site (BzzAgent's "not
  // paid" ranked 18th, Claude Corps' $85,000 17th). Passages are now picked per
  // platform: a claim naming one platform reads that platform's pages; a claim
  // naming none reads the best 2 passages of EACH platform.
  const plats = post.money ? (post.listPlatforms || []).filter((p) => flatKey(p).length >= 3).slice(0, 6) : [];
  const keyOf = (p) => flatKey(p).slice(0, 8);
  const aboutPlat = (p) => (ch) => flatKey(String(ch.row.url || '') + ' ' + String(ch.row.title || '') + ' ' + ch.text).includes(keyOf(p));
  // Dec 7 (fix 2): the official page gets a seat. Saved prompts: in 719 of 1433 supported answers no
  // official passage was among the claim's passages. Up to 2 of 4 (1 of 2 for a side claim) are the
  // best official passages; the rest are the best of all pages, as before.
  const withOfficial = (picked, query, k) => {
    const off = topChunks(chunks.filter((ch) => ch.kind === 'official'), query, Math.min(2, Math.ceil(k / 2)));
    const rest = picked.filter((ch) => !off.includes(ch));
    return [...off, ...rest].slice(0, Math.max(k, picked.length));
  };
  // Dec 8 (fix B2): an "Official limit lines" block (limitLines.js) that shares a word with the claim
  // gets one seat of its own. Replay (13 reels): the lines reached the rows but lost the keyword ranking
  // ("supports OpenCode and Codex executors" never reached "works with Claude Code and Codex").
  const nameTerms = new Set(termsOf(names));
  const limitChunks = (rows || []).filter((r) => r && /^Official limit lines:/.test(r.pagePreview || ''))
    .map((r) => ({ row: r, text: String(r.pagePreview).split(' || ')[0], kind: sourceKind(r.url, spec), limit: true }));
  // Dec 11 (session 6): "Official cost lines" (limitLines.js) - seated only by the free-claim rule in pick().
  const costChunks = (rows || []).map((r) => r && String(r.pagePreview || '').match(/(?:^|\s\|\|\s)(Official cost lines: .*?)(?:\s\|\|\s|$)/))
    .map((m, i) => m && ({ row: rows[i], text: m[1], kind: sourceKind(rows[i].url, spec), limit: true })).filter(Boolean);
  const pick = (c) => {
    const out = pickRanked(c);
    const words = new Set(termsOf(c.claim).filter((w) => w.length >= 4 && !nameTerms.has(w)));
    const free = limitChunks.filter((ch) => !out.some((o) => o.row === ch.row && o.text.startsWith('Official limit lines:')));
    const shared = free.filter((ch) => termsOf(ch.text).some((w) => words.has(w)));
    // Dec 11 (session 6, catch group 3): a MAIN free / open-source / 100% claim also gets a COST or cloud-only limit line
    // of a page whose brand the claim names, shared word or not: Opik's "Ollie is available in all cloud versions"
    // never reached "Opik is 100% open-source", Harness 2's "incur API costs" never reached "completely free".
    // Up to 2 lines, shared-word lines first. Offline (73 train reels): any line + "every/all/any" claims gave noise
    // on 9 of 17 reels (licence text, other sites' pricing: start.me, mobbin) -> cost lines + brand named only.
    // ASSAY_OLD_LIMITS=1 (runner only) = old one-seat rule.
    const wide = !oldLimits() && c.main !== false && FREE_PROMISE.test(String(c.claim || ''));
    const costLines = wide ? [...free, ...costChunks].filter((ch) => COST_LINE.test(ch.text) && ownBrandPage(ch.row.url, c.claim)
      && !out.some((o) => o.row === ch.row && o.text === ch.text)) : [];
    const lims = wide ? [...new Set([...shared, ...costLines])].slice(0, 2) : shared.slice(0, 1);
    return [...out, ...lims].slice(0, PASSAGE_IDS.length);
  };
  const pickRanked = (c) => {
    const k = c.main === false ? 2 : 4;
    if (plats.length < 2) return withOfficial(topChunks(chunks, c.claim + ' ' + names + payWords, k), c.claim + ' ' + names + payWords, k);
    const own = plats.filter((p) => flatKey(c.claim).includes(keyOf(p)));
    if (own.length === 1) {
      const mine = chunks.filter(aboutPlat(own[0]));
      return topChunks(mine.length ? mine : chunks, c.claim + ' ' + own[0] + payWords, k);
    }
    // The overall best passages stay (Nov 27 dev run: replacing them lost the
    // userinterviews.com page); each platform's best 2 are added after them.
    const out = topChunks(chunks, c.claim + ' ' + names + payWords, k);
    for (const p of plats) out.push(...topChunks(chunks.filter(aboutPlat(p)), c.claim + payWords, 2, 1).filter((x) => !out.includes(x)));
    return out.slice(0, PASSAGE_IDS.length);
  };
  const items = [];
  (checks || []).forEach((c, i) => {
    if (!c || !c.claim || (only && !only.includes(i))) return;
    items.push({ i, c, passages: pick(c) });
  });
  if (!items.length) return { checks, used: 0 };
  // The prompt for a list of claims (all of them, or the re-asked ones).
  const ask = (list) => {
    const body = list.map((it, n) => [
      `Claim ${n + 1} (${it.c.main === false ? 'side' : 'main'}): ${it.c.claim}`,
      ...(it.passages.length ? it.passages.map((p, j) => `  [${n + 1}${PASSAGE_IDS[j]}] (${String(p.row.url || '').split('/')[2] || 'page'}${p.kind === 'official' ? ', OFFICIAL' : ''}) ${p.text}`) : ['  (no passage matched)']),
    ].join('\n')).join('\n\n');
    const prompt = [
      'Check each claim from a social media tech post ONLY against the passages listed under it. Your own memory is older than the post: never use it.',
      'A quote must address the same entity, specific offer, audience, time and conditions as the claim. A different employer, job or benchmark cannot settle it. A creator or vendor benchmark is evidence for that benchmark only.',
      // Dec 7 (fix 2): an "quote the OFFICIAL passage" preference line was tried and removed: on 32 lost
      // claims re-asked twice it gave 19/32 supported vs 28/32 without it. OFFICIAL tags on passages stay.
      'Post subject: ' + ((claimsData && claimsData.tech_name) || names || 'unknown') + (post.money ? ' (money / side-hustle post: the question is whether the pay and payout claims hold)' : ''),
      '',
      body,
      '',
      // Dec 8 grounding audit (train, 256 answers): 46% of judge answers were not proven by their own quote,
      // mostly one related quote accepted for a claim with several points ("free" + "improves itself" +
      // "every time"). The judge now splits each claim into points and quotes each; code sets the claim status.
      // While measuring: ASSAY_OLD_JUDGE=1 (runner only) asks the old one-status-per-claim way.
      ...(pointsJudge() ? [
        'First split each claim into its separate checkable points: every number, price or "free", scope word (every, any, all, unlimited, offline, for everyone), who or where it is for, and what it does. Then give each point a "status":',
        '- "supported": the quote, read alone, states this exact point. A quote showing the tool exists or has some feature does not prove "free", "offline", "every time" or "for everyone";',
        '- "contradicted": the quote states otherwise (paid when the post says free, pay far below the claim, not open source, needs a big GPU);',
        '- "exaggerated": real, but the quote shows it is much smaller or narrower than the post says;',
        '- "not_found": no passage settles this point. Use this freely; not mentioned is never contradicted.',
        // Dec 9, tried and dropped: a line telling the judge that a list / roundup / directory / job board / blog
        // that only repeats the maker or the post cannot make a point "supported". 30 train reels, paired
        // (same code, line on/off): raw weak-source answers 11 -> 9 (noise), raw grounded 76 -> 68%, final
        // contradicted/exaggerated graded wrong 3 -> 6. Final grounded 67 -> 72% but not from fewer weak sources.
      ] : [
        'For each claim give "status":',
        '- "supported": a passage states it;',
        '- "contradicted": a passage states otherwise (paid when the post says free, pay far below the claim, not open source, needs a big GPU);',
        '- "exaggerated": real, but a passage shows it is much smaller or narrower than the post says;',
        '- "not_found": no passage settles it. Use this freely; not mentioned is never contradicted.',
      ]),
      // Nov 25 (run 45560207568): "/V1" vs "/v1" was called exaggerated (mesh-llm
      // went HYPE); one repo's 105k stars "contradicted" 405k for 7 repos; "$10 a
      // month" "contradicted" "replaces a $140 tool".
      'Small differences in spelling, case, format or rounding ("/V1" vs "/v1", "2.1x" vs "2.19x") are "supported", never exaggerated.',
      'A total or combined figure is settled only by the same total; one item\'s number never contradicts a sum over several items (then it is "not_found").',
      'A claim that a tool is a cheaper or free replacement is "supported" by a passage showing it costs less; a lower price never contradicts it.',
      // Nov 25 (run 45561757765): "about 20 providers" was "contradicted" by "87 providers".
      'A passage showing MORE than the post claims (87 providers when the post says about 20, more stars, more features) makes the claim "supported", never contradicted.',
    // Nov 26: the headline promise. Sweeping words are claims about scope.
    'Sweeping words are part of the claim: "secret", "hidden", "entire", "any", "unlimited", "everyone", "replaces X", "never pay again". If the passages show the thing is real but narrower, limited, or widely known (thousands of stars, a famous product), the claim is "exaggerated", not supported.',
    // Nov 26 (money run 45782852995): one WishUp complaint and a Brazil-only
    // payout limit "contradicted" pay claims on posts the labels call TRUE.
    ...(post.money ? [
      'Money posts: a pay claim is settled by the official pay or jobs page of the platform (marked "Official pay lines") or by many user reports. ONE user complaint or review never contradicts it; at most it is a caveat (then "not_found").',
      'A limit for a different country or group than the post is aimed at ("cannot pay you in Brazil" on a post for India) does not contradict the claim.',
      // Nov 27 (OpenTrain AI, honest post called MISLEADING): "Approx. ₹1,400 per hour" was "contradicted" by "$15/hour".
      // Nov 27, the user's rule (MyGov: tasks earn points; only top monthly scorers and contest winners get cash).
      'Pay that goes only to top winners, ranked users or contest prizes, when the post says doing the task pays, is "exaggerated", not contradicted.',
      'A currency conversion of the same pay ("approx. ₹1,400/hour" for "$15/hour") is "supported" when it is within about 15% at today\'s rate (1 USD is about 84-90 INR); it is never "contradicted" for the rate used.',
    ] : []),
      ...(pointsJudge() ? [
        'Non-not_found points carry "passage" (e.g. "2b") and "quote": 4-25 words copied exactly from that passage.',
        'Each claim with any not_found point carries "search": one 3-8 word web search that would find the page settling it.',
        'Return ONLY JSON: {"checks":[{"claim":1,"points":[{"point":"is free","status":"supported","passage":"1a","quote":"exact words"},{"point":"works offline","status":"not_found"}],"search":"tool offline mode"}]}',
      ] : [
        'Non-not_found answers carry "passage" (e.g. "2b") and "quote": 4-25 words copied exactly from that passage.',
        'not_found answers carry "search": one 3-8 word web search that would find the page settling it.',
        'Return ONLY JSON: {"checks":[{"claim":1,"status":"supported","passage":"1a","quote":"exact words"},{"claim":2,"status":"not_found","search":"tool pay per hour reddit"}]}',
      ]),
    ].join('\n');
    return callGroq(apiKey, [
      { role: 'system', content: 'You are a precise fact checker. Output strictly valid JSON.' },
      { role: 'user', content: prompt },
    ], { job: 'claims', json: true, temperature: 0, maxTokens: pointsJudge() ? 2 * CLAIM_ANSWER_TOKENS : CLAIM_ANSWER_TOKENS, accept: (d) => d && Array.isArray(d.checks) });
  };
  // One answer, checked: the quote must really be in the passage it names.
  const read = (list, a) => {
    const it = list[Number(a && a.claim) - 1];
    if (!it) return null;
    if (Array.isArray(a.points) && a.points.length) return readPoints(list, it, a);
    const status = ['supported', 'contradicted', 'exaggerated'].includes(a.status) ? a.status : 'not_found';
    const m = String(a.passage || '').match(/(\d+)([a-l])/i);
    const p = m && Number(m[1]) - 1 === list.indexOf(it) ? it.passages[PASSAGE_IDS.indexOf(m[2].toLowerCase())] : null;
    // Dec 7 (fix 3 step 1): "..." pieces checked one by one (quoteMatch.js); the old exact check
    // dropped 26 of 315 judge-exam answers that were right.
    const ok = status !== 'not_found' && p && a.quote && quoteInPassage(a.quote, p.text)
      // Step 2: "supported" whose quote states a different number than the claim (888 vs 1,494).
      && (status !== 'supported' || numbersAgree(it.c.claim, a.quote));
    return { it, status: ok ? status : 'not_found', a, p };
  };
  // Points answer -> one claim status, by code. A point counts only if its quote is really in its passage.
  // A proven negative point decides (contradicted before exaggerated); "supported" needs EVERY point proven.
  const readPoints = (list, it, a) => {
    const idx = list.indexOf(it);
    const pts = a.points.map((pt) => {
      const status = ['supported', 'contradicted', 'exaggerated'].includes(pt && pt.status) ? pt.status : 'not_found';
      const m = String((pt && pt.passage) || '').match(/(\d+)([a-l])/i);
      const p = m && Number(m[1]) - 1 === idx ? it.passages[PASSAGE_IDS.indexOf(m[2].toLowerCase())] : null;
      // Dec 10 (B1 trace): a point's quote is number-checked against THAT point, not the whole claim.
      // Before, "minimum pay $50" + "$50-$250" failed because the claim also said $400, and "Amgen 2027 ...
      // SGD 6,000" failed on 2027 (train: 18 main claim-rounds in 11 reels). Offline: 8 main claims in 3 reels
      // not_found -> supported, all hand-checked right, 0 other changes.
      const ok = status !== 'not_found' && p && pt.quote && quoteInPassage(pt.quote, p.text)
        && (status !== 'supported' || numbersAgree(String((pt && pt.point) || it.c.claim), pt.quote));
      return { status: ok ? status : 'not_found', quote: pt && pt.quote, p, point: String((pt && pt.point) || '').slice(0, 80) };
    });
    const pick = (s) => pts.find((x) => x.status === s);
    const neg = pick('contradicted') || pick('exaggerated');
    const all = pts.every((x) => x.status === 'supported');
    const lead = neg || (all ? pts[0] : null);
    const points = pts.map((x) => ({ point: x.point, status: x.status }));
    // Dec 11 (session 5, B fix): a claim that is not fully proven keeps the points that ARE proven (same checks:
    // quote in its passage, numbers vs the point), with quote + url. Claim status stays not_found (no verdict change).
    // Train trace: 9 main facts in 5 reels were judged right but lost ("pays" proven, "zero experience" not found).
    // An award/ranking figure only the maker's own page states is not a proof (same rule as below).
    const proven = pts.filter((x) => x.status === 'supported' && !(x.p.kind === 'official' && ACHIEVEMENT.test(String(it.c.claim || ''))))
      .map((x) => ({ point: x.point, quote: x.quote, url: x.p.row.url }));
    if (!lead) return { it, status: 'not_found', a: { ...a, search: a.search }, p: null, points, proven };
    // Several supported points from ONE passage: their quotes together; else the first point's quote.
    const same = all && pts.every((x) => x.p === lead.p);
    const quote = same && pts.length > 1 ? pts.map((x) => x.quote).join(' ... ') : lead.quote;
    return { it, status: lead.status, a: { ...a, quote, passage: a.passage }, p: lead.p, points };
  };
  const res = await ask(items);
  const out = (checks || []).map((c) => ({ ...c }));
  let changed = 0;
  const negative = [];
  for (const a of res.checks || []) {
    const r = read(items, a);
    if (!r) continue;
    const target = out[r.it.i];
    // Dec 7 (fix 2): an award, ranking, speed-up or adoption figure that only the maker's own page
    // states is the maker's claim, not a confirmation ("Champion of ... online qualifier" in a README).
    if (r.status === 'supported' && r.p.kind === 'official' && ACHIEVEMENT.test(String(r.it.c.claim || ''))) {
      Object.assign(target, { status: 'not_found', makerClaim: r.a.quote, verified: false });
      delete target.quote; delete target.source; delete target.url;
      continue;
    }
    if (r.status !== 'not_found') {
      Object.assign(target, { status: r.status, quote: r.a.quote, source: 'passage', url: r.p.row.url, verified: true, ...(r.points ? { points: r.points } : {}) });
      delete target.proven;
      changed += 1;
      if (r.status !== 'supported') negative.push(r.it);
    } else if (!['supported', 'contradicted', 'exaggerated'].includes(target.status) || (pointsJudge() && !target.verified)) {
      // Dec 8 grounding audit: when this judge found nothing, the big judge's unchecked status stayed and
      // reached the user (train: 10/27 such final claims grounded). Now this judge's not_found wins; the big
      // judge's answer is kept only as a note. (Old judge: unchanged, for the paired test.)
      if (target.status && target.status !== 'not_found') target.bigJudge = { status: target.status, quote: target.quote };
      target.status = 'not_found';
      delete target.quote; delete target.source; delete target.url;
      if (r.a.search) target.search = r.a.search;
      // Partly proven claims keep which points were found. Dec 11 (B fix): a later round with FEWER proven points
      // no longer replaces an earlier one (FreeUp: round 1 proved "earn in dollars" from the official page,
      // round 2 found nothing and wiped it).
      const had = (target.proven || []).length;
      if (r.points && (r.proven || []).length >= had) {
        target.points = r.points;
        if (r.proven && r.proven.length) target.proven = r.proven; else delete target.proven;
      }
    }
  }
  // Nov 25: a "contradicted" or "exaggerated" answer is asked once more, alone
  // with the same passages, and stands only if the second answer is negative
  // too. One-off wrong negatives ("47 tools" against "29 tools", "/V1" vs
  // "/v1") pulled true posts down; real catches came back on every run.
  let doubted = 0;
  if (negative.length) {
    const again = await ask(negative).catch(() => null);
    const second = new Map();
    for (const a of (again && again.checks) || []) { const r = read(negative, a); if (r) second.set(r.it, r.status); }
    for (const it of negative) {
      const s2 = second.get(it);
      const target = out[it.i];
      if (s2 === 'contradicted' || s2 === 'exaggerated') {
        if (s2 !== target.status) target.status = 'exaggerated'; // they disagree on how bad: the milder one
      } else if (again) {
        doubted += 1;
        Object.assign(target, { status: 'not_found', verified: false });
        delete target.quote; delete target.source; delete target.url;
      }
    }
  }
  const official = chunks.filter((ch) => ch.kind === 'official').length;
  const makerClaims = out.filter((c) => c.makerClaim).length;
  return { checks: out, used: items.length, changed, doubted, chunks: chunks.length, official, makerClaims };
};

const synthesizeFactCheck = (apiKey, transcript, ocrText, claimsData, evidence, coverage, keptRows, post = {}) => {
  // Nov 26: the claims to check come from the extraction (stable across runs),
  // not chosen anew by the judge each run - that choice was the main wobble.
  const fixed = fixedClaims(claimsData);
  const kept = keptRows || rankEvidence(evidence, claimsData && claimsData.tech_name, claimsData && claimsData.tools);
  if ((evidence || []).length > kept.length) {
    console.warn(`Evidence trimmed for token budget: ${evidence.length} -> ${kept.length} rows.`);
  }
  // Log the survivors, not the input. The previous log showed the full list, so
  // a row being cut was invisible - which hid the openclaw evidence being
  // dropped by the ranker on the nanobot run.
  console.log('\n===== TFC STAGE 2 KEPT (what the model actually reads) =====');
  console.log(JSON.stringify(kept.map((k) => ({ title: k.title, url: k.url, pageChars: (k.pagePreview || '').length })), null, 2));
  const extractClaimAnchored = (raw, budget) => {
    // Nov 22: reader pages arrive as markdown, and menus, image links and URLs
    // filled the whole budget (UserTesting's page gave the judge 1,500 chars
    // of navigation and no pay figure; money posts came back all not_found).
    const text = String(raw || '')
      .replace(/Title:[\s\S]{0,400}?Markdown Content:\s*/, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/https?:\/\/\S+/g, ' ')
      .replace(/[*#|_=`>]{1,}|-{3,}/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) return '';
    const terms = [];
    if (claimsData && claimsData.tech_name) terms.push(claimsData.tech_name);
    (claimsData && claimsData.tools || []).forEach(t => {
      if (t.name) terms.push(t.name);
      if (t.github_repo && t.github_repo !== 'null') terms.push(t.github_repo);
    });
    const claimsStr = (claimsData && claimsData.claimed_features || []).join(' ');
    const numbers = claimsStr.match(/\b\d+(?:\.\d+)?x?\b/g) || [];
    terms.push(...numbers);
    terms.push('price', 'pricing', 'license', 'free', 'cost', 'source');
    if (post.money) terms.push('$', '₹', 'per hour', '/hr', 'pay', 'paid', 'earn', 'payout', 'minimum', 'scam', 'review');
    
    const sentences = text.replace(/([.!?])\s+/g, "$1|").split("|");
    const hits = [];
    const lowerTerms = [...new Set(terms)].filter(Boolean).map(t => String(t).toLowerCase());
    
    for (let i = 0; i < sentences.length; i++) {
      const s = sentences[i].toLowerCase();
      if (lowerTerms.some(t => s.includes(t))) {
        if (i > 0) hits.push(sentences[i-1].trim());
        hits.push(sentences[i].trim());
        if (i < sentences.length - 1) hits.push(sentences[i+1].trim());
      }
    }
    
    const result = hits.length ? [...new Set(hits)].join(' ') : text;
    return result.slice(0, budget);
  };

  // The post's own link and the subject's own repo get a bigger reading budget
  // (Oct 26): the Headline internship page was opened but the judge saw 300
  // characters of it, none about the stipend or hours, and called it
  // unverified; Reason Network's README listed every agent the judge then said
  // "public docs do not confirm". At most two rows, to stay inside 8k tokens.
  const subjectRepo = post.subjectSlug ? 'github.com/' + String(post.subjectSlug).toLowerCase() : null;
  const isOwn = (item) => / \(the repo the post prints\)$| - the page the post links to$/.test(String(item.title || '')) ||
    Boolean(subjectRepo && String(item.url || '').toLowerCase().replace(/\/$/, '').endsWith(subjectRepo));
  const ownRows = new Set(kept.filter(isOwn).slice(0, 2));
  const ownPage = (item) => ownRows.has(item);
  // Nov 25: the judge read only 4 of 12 sources on 17 of 57 dev posts. The
  // post's own text took the room: slides repeat the caption (43% of caption
  // words), so those slide parts go, and both are capped tighter here.
  transcript = (transcript || '').slice(0, JUDGE_POST_CHARS);
  ocrText = dropCaptionText(dropRepeatedText(ocrText || ''), transcript).slice(0, JUDGE_POST_CHARS);
  const buildPrompt = () => {
  // Numbered so every gotcha can name the source it quotes (see PROOF).
  const evidenceText = kept.map((item, i) => [
    'Source [' + (i + 1) + ']',
    'Title: ' + (item.title || ''),
    'URL: ' + (item.url || ''),
    // Nov 21: the snippet is usually the page's first lines again; when the
    // page text is there, the snippet's seat goes to more sources.
    ...(item.pagePreview && String(item.pagePreview).length > 200 ? [] : ['Snippet: ' + (item.snippet || '').slice(0, 300)]),
    // News articles carry the facts in their body; give them more room.
    'Page Context: ' + extractClaimAnchored(item.pagePreview, ownPage(item) ? OWN_PAGE_PREVIEW
      : post.news && isNewsRow(item) ? 700 : MAX_PAGE_PREVIEW),
  ].join('\n')).join('\n\n');
  return [
    'You are a senior Applied AI and Software Engineer acting as a practical, objective Fact-Checker for social media tech videos and posts.',
    'Analyze the claims made in the transcript/caption and on-screen visuals against the collected real-world web evidence.',
    '',
    'Audio/Caption:', transcript,
    '',
    'Visual/OCR Text:', ocrText,
    '',
    'Extracted Claims & Tools:', JSON.stringify(compactClaims(claimsData)),
    ...(claimsData.tech_name === null ? ['',
      'SUBJECT UNIDENTIFIED: Do not guess the primary tool or subject name. If ONE evidence source describes the same thing the caption describes - same company AND the same mechanism or numbers - judge the post against that source and name it as the subject (Oct 26: a post that never named Google\'s Harness² had its repo and an article about it in the evidence). Otherwise state clearly in factual_reality that the primary subject could not be confidently identified, and only evaluate the tools that were found.'] : []),
    ...(coverage ? ['',
      'EXTRACTION WAS INCOMPLETE: this post declares ' + coverage.declared +
      ' slides and only ' + coverage.seen + ' were read. Anything the post promotes may be on a slide nobody saw,' +
      ' so do not state that a tool does not exist, has no repository or cannot be installed. Say the post was only partly readable instead.'] : []),
    ...(post.money ? ['',
      'THIS IS A MONEY / SIDE-HUSTLE POST about: ' + ((post.platforms || []).join(', ') || 'an earning method') + '.',
      'The question is NOT whether the websites exist - it is whether the EARNING CLAIMS hold. For each platform, use the user reviews, Trustpilot scores and real-experience reports in the evidence: what people actually earn, whether it pays out, fees, payout minimums, tests to pass, country restrictions.',
      'For this post these verdict rules replace the tool rules below. Go down the list; the FIRST rule that matches is the verdict:',
      '1. FAKE: the evidence shows a named platform has shut down, or is widely reported as not paying / a scam.',
      '2. MISLEADING: the pay users typically report is BELOW the lowest figure the post claims (claim "$5-$20 per review", users report cents), OR the platform does not pay for that work at all, OR a major catch is hidden (fees to join, payout threshold most never reach, not open in the country the post targets).',
      '3. UNVERIFIED: the evidence has no user reports or pay figures for any of the platforms.',
      '4. HYPE: the per-task pay users report is within the claimed range, but the post sells it as easy, passive or life-changing money ("prints money", "quit your job").',
      '5. PARTIALLY_TRUE: users report pay INSIDE the claimed range but at its low end, or work is scarce, tests are required, or only some of the listed platforms hold up.',
      '6. TRUE: the platforms are operating and users report pay matching the claim.',
      'Judge by the TYPICAL user report, not the best or worst single review. If the evidence has no pay figures at all for a platform, do not guess: say so, and decide from the platforms that do have them.',
      'List each platform in tools (status "verified" only if the evidence shows it operating today). Gotchas must be about money: real pay rates, fees, payout minimums, country limits, tests. Never cite a GitHub repository for a money post.'] : []),
    ...(post.news ? ['',
      'THIS IS A NEWS POST (tech, security or finance) about an event: ' + (claimsData.tech_name || 'a recent incident') + '.',
      'The event may be NEWER than your training data. Never call a claim false, fabricated or unsupported from your own memory. Use the evidence.',
      'A claim the evidence does not mention is "not confirmed" - say so neutrally. It is not a gotcha and does not lower the verdict on its own.',
      'For this post these verdict rules replace the tool rules below. Go down the list; the FIRST rule that matches is the verdict:',
      '1. FAKE: the evidence shows the event did not happen, or is a hoax or a recycled old story presented as new.',
      '2. MISLEADING: the evidence contradicts the MAIN claim (wrong product, wrong versions, wrong fix), or the advice would leave the viewer worse off.',
      '3. UNVERIFIED: no evidence row reports the event at all.',
      "4. HYPE: the event is real, but the post's MAIN message is an impact the evidence shows is wildly inflated.",
      '5. PARTIALLY_TRUE: the event and the advice match the evidence, but some side details are exaggerated or wrong (numbers, market shares, scale of damage).',
      '6. TRUE: the main claims match the evidence and nothing material is exaggerated.',
      'factual_reality: say what actually happened according to the evidence, then which parts of the post are exaggerated. Gotchas: only what the evidence shows is wrong, or what the viewer must do (update, patch, which versions). Tools: the affected software and the vendors the post names; "verified" if the evidence shows them.'] : []),
    '',
    'Web Evidence Gathered:', evidenceText,
    '',
    'Evaluation Principles:',
    // Oct 26: the judge wrote "official issue size ~62,000 cr" (Jio IPO),
    // "links reported as scams" and "linked to malware" - none of it in any
    // evidence row. Its knowledge is older than the posts it checks.
    '- Facts come from the evidence and the post, never from your memory: your training data is older than this post. Every number, date, price, version, and every "scam", "malware", "phishing" or "hacked" statement you write must appear in an evidence row or in the post. If no row says it, do not write it.',
    '- Not found is not false: a claim the evidence does not mention is "not confirmed". A row marked BLOCKED means the site exists but refused to be read.',
    '- Counters (stars, downloads, followers, users) in a screenshot are a snapshot from when it was taken; they grow. A higher number today is not a contradiction. Flag a count only when the post states it HIGHER than the evidence shows.',
    '- If MULTI-TOOL list (e.g. 5 tools): check each tool against evidence. If real GitHub repositories / pip packages exist, the verdict should reflect their collective authenticity. In the summary, give a concise bulleted breakdown for EVERY tool with its repo, practical utility, and caveats.',
    '- If SINGLE-TOOL: evaluate the single tool deeply.',
    '- Practical Utility First: if a shorthand trick or prompt (e.g. "/eli5") actually produces the claimed result in practice because the AI understands the intent, mark it TRUE or PARTIALLY_TRUE and explain prompt semantics vs native command.',
    '- Same-name projects: a repository or package with the same name but owned by an account other than the post author (' + (post.author ? '@' + post.author : 'unknown') + ') is SOMEONE ELSE\'S project unless the post prints its URL or names that account. Never present it as the post\'s repo or use it to call the post TRUE. A name collision makes the post MISLEADING or FAKE only when the post claims you can download, install or buy the tool and the only thing with that name is unrelated.',
    '- Personal project demo: if the post shows the creator\'s OWN project working on screen and makes no checkable claim (no link, install command, price, benchmark number or availability promise), the verdict is TRUE. Say it is a personal project with no public repo or download found, and add the gotcha "Personal project - no public download found". Do not mark it MISLEADING or PARTIALLY_TRUE only because no repo exists.',
    '- Background apps are not tools: apps that only appear in the dock, menu bar, browser tabs or the editor window behind the demo are not part of the claim. Do not list them as tools or write gotchas about them.',
    // Ordered, first match wins. The old five overlapping descriptions let the
    // same evidence land on neighbouring verdicts from run to run (Oct 8: Fake
    // vs Misleading, True vs Misleading, Misleading vs Partly true on three
    // reels). Each border below is the one that flipped.
    'Verdict: go down this list; the FIRST rule that matches is the verdict.',
    // Oct 26: "could not be found" used to be MISLEADING (rule 2). On 10
    // checked posts it turned real things the search missed into MISLEADING or
    // FAKE: a CVPR repo the post printed, a live internship page, a site that
    // blocks readers. Not finding something is UNVERIFIED, never a verdict
    // against the post.
    '1. FAKE: there is POSITIVE evidence against the post: the tool/offer is reported as a scam, has shut down, the link or repo the post itself prints is dead, or the only thing with that name is an unrelated project the post claims you can download. "Found nothing" is NOT fake - see rule 3.',
    '2. MISLEADING: the evidence or the post itself contradicts the main claim: the offer exists but only for a restricted group (eligible startups, students, one country, new accounts, a waitlist) while the post presents it as open to anyone; a severe catch the post hides (it is paid when the post says free, a hard usage cap, a required paid plan, your data goes to an unknown third party); the evidence shows the tool does something different from what the post says it does (loose or broad wording about a real tool that does the thing, like "removes filters" for an uncensored model, is not this; neither is a missing install route such as no pip package when the tool is published elsewhere - those are caveats); or a row says TRUSTPILOT WARNING about the site the post sends people to (its rating was removed for fake or incentivised reviews) - that is evidence against the site, not a lack of evidence.',
    '3. UNVERIFIED: the main tool/offer/claim does not appear in the evidence at all (or only as a BLOCKED row), and nothing above matches. Say exactly what could not be checked. Not for a personal project demo, which follows the Personal project rule above.',
    '4. HYPE: the tools exist and do roughly what is shown, but the post wildly overstates the result ("replaces your whole team", "100x faster", "zero effort", "never pay again").',
    '5. PARTIALLY_TRUE: the tools exist and work as shown, with minor caveats the evidence shows and the post leaves out (early alpha, needs an API key, setup required, small usage limits).',
    '6. TRUE: the tools exist, are accessible as described, and do what the post shows.',
    'For a list post, judge the list as a whole: one unfindable item out of many is a PARTIALLY_TRUE caveat, not MISLEADING or UNVERIFIED for the whole post.',
    // Nov 16: 4 of 5 phone near-misses were TRUE posts marked PARTIALLY_TRUE
    // over gotchas like "not fully confirmed" and "no independent verification".
    '"Not confirmed" is not a caveat: a detail the evidence does not mention never moves a post from TRUE to PARTIALLY_TRUE and is not a gotcha. A caveat is something a source states.',
    '',
    ...(claimJudge ? ['',
      ...(fixed.length ? ['CLAIM CHECKS (claim_checks): check EXACTLY these claims of the post, in this order, keeping their words. ' + fixed.map((c, n) => (n + 1) + '. ' + c).join(' ')] : ['CLAIM CHECKS (claim_checks): list the 2-6 claims a viewer would act on, INCLUDING what the post implies: "free" / "open source" / "no expensive hardware" / "anyone can" / "unlimited" / a pay figure. For each: "main": true if the post stands or falls on it; "status": one of',
      // Nov 26 (32x2 run 45770335666): 13 overhyped posts came back TRUE because
      // their headline promise was never one of the checks ("5 SECRET tools"
      // checked only licences; "scrape the entire internet" never listed).
      'The FIRST claim check is always the headline promise of the post, in the words of the post (e.g. "5 secret AI tools", "scrape the entire internet", "Claude Pro for free", "run 70B models without a GPU"), with "main": true. Pure excitement with nothing to check ("insane", "game-changer") is not a promise; then use the boldest checkable claim instead.', ]),
      '- "supported": a source states it (quote that line);',
      '- "contradicted": a source states otherwise - paid when the post says free, a big GPU when it says no hardware, a licence that is not open source, a pay figure far below the claim (quote that line);',
      '- "exaggerated": the thing is real but a source shows it is much smaller than the post says (quote that line);',
      '- "not_found": no source mentions it. Use this freely: a claim nobody mentions is not_found, never contradicted.',
      'Each non-not_found check carries "source" and "quote" (4-25 words copied exactly). Judge each claim only by what a source says, never by memory.',
      'A MAIN claim that is not_found also carries "search": one 3-8 word web search that would find the page settling it (e.g. "UserTesting pay per test", "Mercor hourly rate reddit").'] : []),
    'Return FIELDS ONLY. Do not write markdown, headings, bullet characters, tables or emoji inside any value.',
    'BE BRIEF. This is a card the reader scans in five seconds, not an article; they ask follow-up questions in chat afterwards.',
    '- factual_reality: AT MOST 2 sentences, under 220 characters total. Say what the tool/platform is and whether the claim holds. No preamble.',
    '- claims: at most 4 items, each one short sentence under 100 characters.',
    '- gotchas: at most 4 items, each one short sentence under 100 characters. Only real blockers, not generic advice.',
    // Nov 16: the first wording ("a point you cannot back with a real quote does
    // not belong in the report") made the judge pick UNVERIFIED on 7 of 13
    // replayed posts, 4 of them previously correct.
    '- QUOTES: each gotcha and each tool caveat carries "source" - the number of the Source [n] it comes from, or "post" for the post\'s own caption, speech or slides - and "quote": 4 to 25 words copied word for word from that source. Code deletes a gotcha or caveat whose quote is not in its source. "verdict_basis" quotes the line your verdict rests on most. Quoting is a format rule only: it does not change the verdict rules above and is never a reason to choose UNVERIFIED.',
    '- tools[].what_it_does: ONE short sentence, under 90 characters.',
    '- tools: ONLY software, platforms, or websites the post tells the viewer to use. Do NOT list generic concepts or section headings as tools.',
    '- tools[].role: "main" if the post is about this tool, it is new or little-known, or the post tells the viewer to install or use it; every item of a list post is "main". "mention" if it is a well-known product only named in passing (e.g. Node.js, PHP, GitLab in a news roundup).',
    'Ground every tool/platform entry in the evidence above. Set "status" to "verified" if the evidence confirms the GitHub repo OR the official website/platform exists. Set to "not_found" if neither can be found. Never invent a repo, install command, URL, price or hardware requirement.',
    'Prefer the canonical repository over a fork or mirror. If a repo looks like a fork of a more popular project, name the original.',
    '',
    'Return ONLY JSON:',
    '{"tech_name":"string","verdict":"TRUE","pricing_model":"Open Source or Commercial","github_url":"https://github.com/... or null","factual_reality":"2-4 sentence explanation","claims":["one plain sentence per claim"],"tools":[{"name":"Tool or Website Name","repo":"owner/repo or null","website":"domain.com or null","install":"pip install x or null","what_it_does":"one plain sentence","caveat":{"text":"one plain sentence","source":3,"quote":"exact words from Source [3]"},"status":"verified","role":"main"}],"gotchas":[{"text":"one plain sentence","source":"post","quote":"exact words from the post"}],"verdict_basis":{"source":2,"quote":"exact words from Source [2] that decide the verdict"}}',
    'A tool with no caveat has "caveat": null.',
    ...(claimJudge ? ['Also include "claim_checks":[{"claim":"one plain sentence","main":true,"status":"supported","source":2,"quote":"exact words from Source [2]"},{"claim":"another claim","main":true,"status":"not_found","search":"tool name pay per hour"}].'] : []),
  ].join('\n');
  };
  // Nov 17: news posts (700 characters per article) sent requests of 8,042-
  // 9,073 tokens; Groq's free tier refuses anything over 8,000 per minute
  // (counting the answer allowance), so the verdict fell to the fallback model
  // on 8 of 9 runs. Drop the lowest-ranked rows until the whole request fits.
  // In place: the caller's evidence rules must see the rows the judge saw.
  let prompt = buildPrompt();
  const before = kept.length;
  while (kept.length > 4 && judgeTokens(prompt) + JUDGE_ANSWER_TOKENS > JUDGE_REQUEST_LIMIT) {
    kept.length -= 1;
    prompt = buildPrompt();
  }
  if (kept.length < before) console.warn(`Judge request over the per-minute limit: evidence ${before} -> ${kept.length} rows.`);
  return callGroq(apiKey, [
    { role: 'system', content: 'You are a precise, objective AI technical fact checker. Output strictly valid JSON.' },
    { role: 'user', content: prompt },
  ], { job: 'verdict', json: true, temperature: 0, maxTokens: JUDGE_ANSWER_TOKENS, accept: (d) => d && typeof d.verdict === 'string' && d.verdict.trim().length > 0 });
};

// The model is allowed to be sloppy; the object we hand to the UI is not.
// Asking for plain sentences is not enforcing them, so strip any markdown that
// leaks through - the report is rendered by components, not by a markdown parser.
const cleanLine = (v) => String(v == null ? '' : v)
  .replace(/[*`_]+/g, '')
  .replace(/^\s*[-•]\s*/, '')
  .replace(/^#{1,6}\s*/, '')
  .replace(/\s+/g, ' ')
  .trim();

// Trim on a sentence boundary rather than mid-word, so a cap never produces
// "the repo describes an ultra-lig".
const clampSentences = (text, maxSentences, maxChars) => {
  const src = String(text || '').trim();
  if (!src) return '';
  // A sentence ends at .!? followed by whitespace and a capital (or end of
  // string). Splitting on every "." turned "Python 3.10+" into "Python 3." -
  // version numbers and decimals are the common case here, not the exception.
  const parts = [];
  let start = 0;
  const re = /[.!?]+(?=\s+[A-Z(\[]|\s*$)/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    parts.push(src.slice(start, m.index + m[0].length).trim());
    start = m.index + m[0].length;
  }
  if (start < src.length) parts.push(src.slice(start).trim());

  let out = parts.slice(0, maxSentences).join(' ').trim();
  if (!out) out = src;
  if (out.length > maxChars) {
    const cut = out.slice(0, maxChars);
    const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('; '));
    out = (stop > maxChars * 0.5 ? cut.slice(0, stop + 1) : cut.replace(/\s+\S*$/, '') + '...').trim();
  }
  // A clause cut at a semicolon reads as a mistake; end it cleanly.
  return out.replace(/[;,]$/, '.');
};

const cleanList = (v, limit = 10) => {
  if (typeof v === 'string') v = [v];
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const raw of v) {
    const item = raw && typeof raw === 'object' ? (raw.text || raw.claim || '') : raw;
    const text = cleanLine(item);
    if (text && !/^(none|null|n\/a)$/i.test(text) && !out.includes(text)) out.push(text);
  }
  return out.slice(0, limit);
};

// The model reads the evidence and then contradicts it.
//
// On one nanobot run the kept evidence literally said
//   "PyPI - nanobot: Minimalist robot navigation framework"
// and the model still emitted "pip install nanobot". Asking more firmly does not
// work - three sessions of prompt changes proved that. So every check that can
// be decided by looking at the evidence is decided here instead.
// Every GitHub repository whose page was actually fetched, as owner/name.
// Host exactly github.com, so docs.github.com/en/packages is not a repo.
const fetchedRepoSlugs = (rows) => {
  const out = [];
  for (const r of rows || []) {
    // Any page under the repo counts: /releases proves the repo as well as / does.
    const m = String(r.url || '').match(/(?:^|\/\/)(?:www\.)?github\.com\/([\w.-]+)\/([\w-]+(?:\.[\w-]+)*?)(?:\.git)?(?:[/#?]|$)/i);
    if (!m || GITHUB_RESERVED_PATHS.has(m[1].toLowerCase())) continue;
    const slug = m[1] + '/' + m[2];
    if (!out.some((s) => s.toLowerCase() === slug.toLowerCase())) out.push(slug);
  }
  return out;
};
const repoKey = (slug) => String(slug || '').toLowerCase().replace(/[-_.]/g, '');

const applyEvidenceRules = (report, evidence, techName, opts = {}) => {
  const notes = [];
  const rows = evidence || [];
  const hay = (r) => `${r.title || ''} ${r.snippet || ''} ${r.pagePreview || ''}`;
  const findRow = (re) => rows.find((r) => re.test(hay(r)));

  // Evidence gate for repos: a repo URL may appear in the report only if it was
  // in the gathered evidence.
  const fetched = fetchedRepoSlugs(rows);
  const validTools = [];
  for (const tool of report.tools || []) {
    if (tool.repo && tool.repo !== 'null') {
      const lowerRepo = tool.repo.toLowerCase();
      // Exact slug match against fetched repos. A substring test let
      // docs.github.com/en/packages vouch for a "repo" called en/packages.
      const inEvidence = fetched.some((s) => s.toLowerCase() === lowerRepo);
      // Repair a spelling slip before dropping. The model wrote nashsu/llmwiki,
      // the fetched repo is nashsu/llm_wiki, and the gate removed the post's
      // own subject while keeping two side tools. Same owner, same name once
      // - _ . are ignored, is the same repo; take the spelling that was fetched.
      const repaired = inEvidence ? null : fetched.find((s) => repoKey(s) === repoKey(tool.repo));
      if (repaired) {
        notes.push(`Repaired repo for "${tool.name}": ${tool.repo} -> ${repaired} (the fetched spelling).`);
        tool.repo = repaired;
      } else if (!inEvidence) {
        notes.push(`Dropped tool "${tool.name}": repo ${tool.repo} was never fetched in evidence.`);
        continue;
      }
    }
    validTools.push(tool);
  }
  report.tools = validTools;

  for (const tool of report.tools || []) {
    if (!tool.install) continue;
    // Flags first ("pip install -U transformers"): skip them to the package name.
    const m = String(tool.install).match(/(?:pip3?)\s+install\s+(?:-{1,2}[\w-]+\s+)*([a-z0-9][a-z0-9._-]*)/i);
    if (!m) continue;
    const pkg = m[1];
    const lower = pkg.toLowerCase();
    // Plain string match, not a built regex. `\b` and `\s` inside a template
    // literal are a backspace char and the letter s, so the previous pattern
    // silently never matched and fabricated packages sailed through.
    const absentTitle = `pypi - ${lower} not found`;
    if (rows.some((r) => String(r.title || '').toLowerCase().startsWith(absentTitle))) {
      notes.push(`Dropped install "${tool.install}": PyPI has no package named "${pkg}".`);
      tool.install = null;
      continue;
    }
    const row = rows.find((r) => String(r.url || '').toLowerCase() === `https://pypi.org/project/${lower}/`);
    if (row) {
      // The package exists. Do NOT delete the command just because the summary
      // reads unrelated: on the gemini-web2api run this rule removed
      // "pip install httpx", which is the project's own documented first step.
      // A dependency is not a wrong package. Flag the mismatch, keep the line.
      const summary = String(row.snippet || '').toLowerCase();
      const subject = String(techName || '').toLowerCase();
      const named = subject.length >= 3 && subject !== lower && summary.includes(subject);
      const aiish = /\b(ai|agent|agents|assistant|llm|llms|chatbot|chat)\b/.test(summary);
      if (!named && !aiish) {
        notes.push(`NOTE: "${pkg}" on PyPI is "${String(row.snippet || '').slice(0, 60)}" - may be a dependency rather than the tool itself.`);
      }
    }
  }

  // Every gotcha, tool caveat and the verdict must quote its source (Nov 16).
  // The judge wrote warnings no page contained ("linked to malware scams",
  // "issue size ~62,000 cr"); the number/accusation filter below caught only
  // those two shapes. Now each point carries a quote, and a quote that is not
  // in the source it names - or in any row, or the post, since the model
  // sometimes misnumbers - deletes the point. Matching ignores case and
  // punctuation, and allows a few words to differ because the page reader
  // reformats text (markdown, line breaks, curly quotes).
  report.droppedGotchas = 0;
  const words = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  const inText = (quote, text) => {
    const t = words(text);
    const flat = ' ' + t.join(' ') + ' ';
    if (flat.includes(' ' + quote.join(' ') + ' ')) return true;
    const content = [...new Set(quote.filter((w) => w.length >= 3))];
    if (content.length < 4) return false;
    const need = Math.ceil(content.length * 0.85);
    for (let i = 0; i < t.length; i++) {
      if (!content.includes(t[i])) continue;
      const win = new Set(t.slice(i, i + quote.length + 4));
      if (content.filter((w) => win.has(w)).length >= need) return true;
    }
    return false;
  };
  const sources = opts.sources || rows;
  const offerSource = (url) => !opts.exactOffer || matchesOfferSource(opts.exactOffer.url, url);
  // The source a quote really came from: { url } for a page, { url: null } for
  // the post. null = not found anywhere.
  const proven = (proof) => {
    if (!proof) return null;
    // A quote with "..." in it skips words; each part must be in the same
    // source (Nov 16: Oxaam's MISLEADING was cancelled over one such quote).
    const parts = String(proof.quote).split(/\.{3}|…/).map(words).filter((p) => p.length >= 3);
    if (!parts.length) return null;
    const n = Number(String(proof.source).replace(/[^\d]/g, '')) || 0;
    const post = { text: opts.postText, url: null };
    const named = /post/i.test(String(proof.source)) ? post : sources[n - 1] ? { text: hay(sources[n - 1]), url: sources[n - 1].url } : null;
    const all = [named, ...rows.map((r) => ({ text: hay(r), url: r.url })), post].filter(Boolean);
    return all.find((c) => parts.every((p) => inText(p, c.text))) || null;
  };
  const host = (url) => (url ? String(url).split('/')[2] || '' : 'the post').replace(/^www\./, '');
  let items = [];
  for (const g of report.gotchas || []) {
    const where = proven(g.proof);
    if (where) { items.push({ text: g.text, from: host(where.url), url: where.url }); continue; }
    notes.push(`Dropped gotcha (${g.proof ? 'quote not in any source' : 'no quote'}): "${g.text}"`);
    report.droppedGotchas += 1;
  }
  for (const t of report.tools || []) {
    if (t.caveat && !proven(t.caveatProof)) {
      notes.push(`Dropped caveat on "${t.name}" (${t.caveatProof ? 'quote not in any source' : 'no quote'}): "${t.caveat}"`);
      report.droppedGotchas += 1;
      t.caveat = null;
    }
    delete t.caveatProof;
  }
  // Claim-level verdict (setClaimJudge). A check whose quote is in no source
  // counts as not_found. FAKE (scam, dead link) stays with the model when its
  // basis is quoted: that is a fact about the thing, not about one claim.
  if (report.claimChecks && report.claimChecks.length) {
    let wrongOfferSources = 0;
    const checks = report.claimChecks.map((c) => {
      const status = ['supported', 'contradicted', 'exaggerated'].includes(c && c.status) ? c.status : 'not_found';
      // A per-claim answer was already checked against its passage (cleaned
      // text: a quote across a markdown link would fail the raw-page test).
      const proof = status === 'not_found' ? null : c.verified && c.quote ? { url: c.url } : proven({ source: c.source, quote: c.quote });
      // Dec 18: a quote found only in the post's own text is the claim repeated, not a check of it
      // (DfxZzjWPi48: "supported" by the reel's screen text). Gotchas may still quote the post.
      const selfOnly = Boolean(proof && !proof.url);
      if (selfOnly) notes.push(`Dropped claim check quoted from the post itself: "${cleanLine(c.claim)}"`);
      const ok = proof && !selfOnly && offerSource(proof.url);
      if (proof && !ok && !selfOnly) wrongOfferSources++;
      // Source and quote kept so a test run shows WHY a claim was judged (Nov 25).
      // Money: a "contradicted" pay claim is re-graded by its numbers (payGapStatus).
      const graded = ok && opts.money && status === 'contradicted' && PAY_CLAIM.test(c.claim || '') ? (payGapStatus(c.claim, c.quote) || status) : status;
      if (graded !== status) notes.push(`Pay gap re-graded ${status} -> ${graded}: "${cleanLine(c.claim)}" vs "${c.quote}"`);
      // Dec 11 (B fix): proven points of a not-fully-proven claim pass the same listing gate as a claim quote.
      const provenPoints = !ok && c && Array.isArray(c.proven) ? c.proven.filter((x) => offerSource(x.url)) : [];
      return { claim: cleanLine(c && c.claim), main: c && c.main !== false, status: ok ? graded : 'not_found', ...(ok ? { source: c.source, quote: c.quote, url: proof.url } : {}), ...(c && c.points ? { points: c.points } : {}), ...(provenPoints.length ? { proven: provenPoints } : {}), ...(c && c.bigJudge ? { bigJudge: c.bigJudge } : {}) };
    });
    if (wrongOfferSources) notes.push(`Discarded ${wrongOfferSources} claim checks without a quote from the matching listing.`);
    const main = checks.filter((c) => c.main);
    const side = checks.filter((c) => !c.main);
    const any = (list, s) => list.some((c) => c.status === s);
    let v;
    // Nov 22: FAKE stands only when no main claim holds - complaints about one
    // of three platforms made a list of real sites FAKE.
    const verdictProof = proven(report.verdictProof);
    if (report.verdict === 'FAKE' && verdictProof && offerSource(verdictProof.url) && !any(main, 'supported')) v = 'FAKE';
    // Money post listing several platforms (Nov 27, the user's rule): the worst
    // platform decides - one "not paid" (BzzAgent) is no longer outvoted by the
    // sites that do pay. Offline on 11 money posts: safety 83% -> 89%, no
    // honest post called bad.
    else if (opts.perPlatform) {
      v = any(main, 'contradicted') ? 'MISLEADING' : any(main, 'exaggerated') ? 'HYPE'
        : any(main, 'supported') ? 'TRUE' : 'UNVERIFIED';
    }
    // Nov 22: one contradicted main claim among more that hold is a partly
    // true post, not a misleading one (3 dev posts; offline 15 -> 17 exact,
    // no labelled MISLEADING post changed).
    // Nov 27: in a money post a contradicted PAY claim is the headline and is
    // never outvoted - Scribie's "$48/hr" ($6 real) went PARTIALLY_TRUE because
    // "no experience needed" held. Offline on main's dev run: money safety 86%
    // -> 88%, exact 32% -> 36%, no new honest post called bad.
    else if (opts.money && main.some((c) => c.status === 'contradicted' && PAY_CLAIM.test(c.claim || ''))) v = 'MISLEADING';
    else if (any(main, 'contradicted') &&
      main.filter((c) => c.status === 'supported' || c.status === 'exaggerated').length > main.filter((c) => c.status === 'contradicted').length) v = 'PARTIALLY_TRUE';
    else if (any(main, 'contradicted')) v = 'MISLEADING';
    else if (!any(main, 'supported') && !any(main, 'exaggerated')) v = 'UNVERIFIED';
    else if (any(main, 'exaggerated')) v = 'HYPE';
    else if (any(side, 'contradicted') || any(side, 'exaggerated')) v = 'PARTIALLY_TRUE';
    // Dec 4: "any main claim not_found -> UNVERIFIED" (Dec 3) removed: on 97 train+dev replays it
    // hid 7 MISLEADING/FAKE and 18 TRUE/PARTIALLY_TRUE verdicts (hybrid exact 41 -> 24, no safety gain).
    // Nov 19: a 'quoted caveat -> PARTIALLY_TRUE' rule was tried and removed:
    // 3x on 25 dev posts it scored 6 exact (8 TRUE posts became PT).
    else v = 'TRUE';
    notes.push(`Claim verdict ${v} (model said ${report.verdict}): ` +
      checks.map((c) => `${c.main ? 'M' : 's'}:${c.status}`).join(' '));
    report.verdictModel = report.verdict;
    report.verdict = v;
    report.claimChecks = checks;
    if (v === 'UNVERIFIED' && wrongOfferSources) report.factualReality = 'The claims could not be confirmed for the specific listing shown in the reel.';
  }
  // A FAKE or MISLEADING must rest on words someone actually wrote.
  const basis = proven(report.verdictProof);
  const basisAt = basis && offerSource(basis.url) ? basis : null;
  if ((report.verdict === 'FAKE' || report.verdict === 'MISLEADING') && !basisAt && !report.verdictModel) {
    notes.push(`${report.verdict} -> UNVERIFIED: the verdict's quote (${report.verdictProof ? '"' + report.verdictProof.quote + '"' : 'none'}) is in no source.`);
    report.verdict = 'UNVERIFIED';
  }
  // Kept for the run log: what the verdict rested on, and whether the quote
  // was found. Every logged report had this blank before (Nov 16).
  report.verdictBasis = report.verdictProof
    ? { quote: report.verdictProof.quote, from: basisAt ? host(basisAt.url) : null }
    : null;
  delete report.verdictProof;

  // A rename the resolver confirmed must not be silently dropped.
  const rename = findRow(/RENAME CONFIRMED|RENAMED: /i);
  if (rename) {
    const line = String(rename.snippet || rename.pagePreview || '').replace(/\s+/g, ' ').trim();
    if (line && !items.some((g) => /renamed|now lives at|is now/i.test(g.text))) {
      items = [{ text: line.slice(0, 140), from: host(rename.url), url: rename.url }, ...items].slice(0, 4);
      notes.push('Added the confirmed rename to gotchas; the model had that row and omitted it.');
    }
  }

  // A gotcha may only state a fact the evidence or the post contains (Oct 26).
  // The judge wrote "official issue size ~62,000 cr" on the Jio IPO post,
  // "links from Trakin.ai have been reported as scams" and "linked to malware
  // scams" - no evidence row said any of it. A number (3+ digits) or an
  // accusation that appears nowhere in the rows or the post is dropped.
  const digits = (s) => String(s || '').replace(/(\d),(?=\d)/g, '$1');
  const known = digits(rows.map(hay).join(' ') + ' ' + (opts.postText || '')).toLowerCase();
  const ACCUSE = /\b(scams?|scammers?|fraud(?:ulent)?|phishing|malware|stolen|hacked|backdoor(?:ed)?)\b/gi;
  const unsupported = (g) => {
    const nums = (digits(g).match(/\d{3,}/g) || []).filter((n) => !known.includes(n));
    const words = (g.match(ACCUSE) || []).filter((w) => !known.includes(w.toLowerCase().replace(/s$/, '')));
    return nums.length ? 'number ' + nums[0] : words.length ? '"' + words[0] + '"' : null;
  };
  // Still applied: a real quote can carry an invented number in the sentence.
  items = items.filter((g) => {
    const why = unsupported(g.text);
    if (!why) return true;
    notes.push(`Dropped gotcha (${why} is in no evidence row or the post): "${g.text}"`);
    report.droppedGotchas += 1;
    return false;
  });
  // "Not confirmed" is not a catch (Nov 16). On the phone run, 4 of 5 near
  // misses (MoCha, Jio IPO, Reason Network, Black October) went TRUE ->
  // PARTIALLY_TRUE on gotchas like "not fully confirmed by the paper" or "no
  // independent verification" - the judge quoted the post's claim and called
  // it unconfirmed, so the quote check passed. Such points move to a separate
  // "Not checked" line, and a PARTIALLY_TRUE with no real catch left is TRUE.
  // Second phone run added: "lacks supporting sources", "excerpts do not
  // mention", "does not specify", "is not substantiated".
  const DOUBT = /\b(?:not (?:fully |independently |publicly |officially )?(?:confirmed|verified|documented|corroborated|supported|substantiated)|no (?:independent |explicit |public |official |direct )?(?:evidence|verification|confirmation|proof|data|record)|lacks? (?:supporting |public |independent )?(?:evidence|verification|confirmation|support|sources?)|unverified|unsubstantiated|cannot be (?:verified|confirmed)|could not be (?:verified|confirmed)|isn.t confirmed|do(?:es)? not (?:mention|specify|state|confirm)|not (?:explicitly )?stated|without (?:proof|evidence))\b/i;
  const notChecked = [];
  items = items.filter((g) => {
    if (!DOUBT.test(g.text)) return true;
    notChecked.push(g.text);
    return false;
  });
  for (const t of report.tools || []) {
    if (t.caveat && DOUBT.test(t.caveat)) { notChecked.push(t.caveat); t.caveat = null; }
  }
  if (notChecked.length) notes.push(`Moved to Not checked (no evidence against, only not confirmed): ${notChecked.map((s) => '"' + s + '"').join(' ; ')}`);
  report.notChecked = notChecked.slice(0, 3);
  const missingMain = (report.tools || []).some((t) => t.role !== 'mention' && t.status === 'not_found');
  const caveatLeft = (report.tools || []).some((t) => t.caveat);
  if (report.verdict === 'PARTIALLY_TRUE' && notChecked.length && !items.length && !caveatLeft && !missingMain && !opts.money) {
    notes.push('PARTIALLY_TRUE -> TRUE: every catch was only "not confirmed"; none is evidence against the post.');
    report.verdict = 'TRUE';
  }
  report.gotchas = items.map((g) => g.text);
  // Where each gotcha came from, for the card ("from trustpilot.com").
  report.gotchaSources = items.map((g) => ({ from: g.from, url: g.url }));

  // Two questions, two answers.
  //
  // Asking one model for one word produced a reflex: four runs of
  // PARTIALLY_TRUE, then - after the rubric was tightened - three runs of
  // MISLEADING, including on a post whose five repos were all real and whose
  // star counts were UNDERSTATED. "Are the tools real" is decidable from
  // evidence; "is the framing honest" is a judgement. Keep them apart.
  const tools = report.tools || [];
  const verified = tools.filter((t) => t.status === 'verified').length;
  const missing = tools.filter((t) => t.status === 'not_found').length;
  report.toolsReal = { verified, missing, total: tools.length };

  // Code owns the existence half. The model may not call something fake when
  // the evidence verified it, nor real when the evidence says it is missing.
  // Not for money posts: a site that exists can still be a scam that never
  // pays, and existence is all "verified" means here.
  if (report.verdict === 'FAKE' && verified > 0 && missing === 0 && !opts.money) {
    notes.push(`Overrode FAKE: ${verified}/${tools.length} tools were verified to exist.`);
    report.verdict = 'MISLEADING';
  }
  // A news post is about an event, and may name no tool at all. Only a missing
  // MAIN tool counts (Nov 16: Reason Network's TRUE was downgraded because one
  // tool named in passing, out of 8, was not found).
  const missingMainCount = tools.filter((t) => t.status === 'not_found' && t.role !== 'mention').length;
  if (report.verdict === 'TRUE' && (missingMainCount > 0 || (verified === 0 && !opts.news))) {
    notes.push(`Downgraded TRUE (verified=${verified}, missing=${missing}).`);
    report.verdict = 'PARTIALLY_TRUE';
  }
  // Not found is not false (Oct 26). A FAKE or MISLEADING that rests only on
  // "could not be verified" - the main tools all missing, or the judge's own
  // words - with no row saying scam, shut down or dead is UNVERIFIED.
  const mainTools = tools.filter((t) => t.role !== 'mention');
  const mainMissing = mainTools.length > 0 && mainTools.every((t) => t.status !== 'verified');
  const saysUnverified = /could not be (?:verified|found|located|confirmed)|cannot be (?:verified|found|located|confirmed)|no (?:public |independent )?(?:evidence|record|data|proof|information) (?:was |is )?(?:found|available)|not (?:found|corroborated|confirmed) (?:in|by) (?:any |public |the )?(?:evidence|sources)|lack(?:s)? (?:public |independent )?(?:verification|confirmation|evidence)/i
    .test(report.factualReality || '');
  const NEGATIVE = /\b(?:scam|fraud|phishing|malware|shut(?:ting)? down|discontinued|not paying|never paid|hoax|repo(?:sitory)? not found|site not found|trustpilot warning)\b/i;
  if ((report.verdict === 'FAKE' || report.verdict === 'MISLEADING') && (mainMissing || saysUnverified) &&
      !rows.some((r) => NEGATIVE.test(hay(r)))) {
    notes.push(`${report.verdict} -> UNVERIFIED: nothing in the evidence is against the post; it was only not found.`);
    report.verdict = 'UNVERIFIED';
  }
  // A Trustpilot warning on the site the post sends people to is evidence
  // against it (Nov 16). Oxaam: the judge listed the warning as a gotcha and
  // still answered UNVERIFIED; the prompt rule alone did not hold.
  const warned = rows.find((r) => /TRUSTPILOT WARNING/.test(hay(r)) && (() => {
    const m = String(r.url || '').match(/trustpilot\.com\/review\/(?:www\.)?([^/?#]+)/i);
    const base = m ? m[1].toLowerCase().split('.')[0] : '';
    return base.length >= 3 && String(opts.postText || '').toLowerCase().includes(base);
  })());
  if (report.verdict === 'UNVERIFIED' && warned) {
    notes.push(`UNVERIFIED -> MISLEADING: Trustpilot removed the rating of the post's own site (${warned.url}) for fake or incentivised reviews.`);
    report.verdict = 'MISLEADING';
  }
    // A MISLEADING -> HYPE softening rule used to sit here. It fired twice and
  // was wrong both times, most damagingly on a reel about resetting Claude
  // Code's usage limit: "Claude Code" is obviously a real tool, so the rule
  // softened a correct MISLEADING to HYPE. Whether a tool exists says nothing
  // about whether a claim ABOUT that tool is honest, which is the whole point
  // of keeping the two questions apart. Removed deliberately - do not re-add.

  // The run log reads `__rules` and it was never assigned, so the
  // `evidenceRules` column has been blank in every recorded set - including the
  // run where a TRUE was silently downgraded to PARTIALLY_TRUE and the analysis
  // had to reconstruct which rule did it by reading this function.
  if (notes.length) {
    console.warn('EVIDENCE RULES:' + String.fromCharCode(10) + '  ' + notes.join(String.fromCharCode(10) + '  '));
    report.__rules = notes;
  }
  return report;
};

// Deterministic subject picker.
//
// Two of five recorded runs named the wrong thing, and when the subject is
// wrong nothing downstream can be right:
//   - "sparkly-api"          - the creator's own IDE window title
//   - "5 free GitHub repos"  - the caption headline, not a product
//
// Order of trust: a repo the evidence verified, then a name the OCR repeats,
// then the model's guess. Chrome and headlines are rejected outright, and if
// nothing survives the answer is "unidentified" - an honest blank beats a
// confident wrong.
const CHROME_PATTERNS = [
  /ask anything/i, /for actions/i, /to mention/i, /^untitled/i, /settings$/i,
  /^new (chat|file|project)/i, /^search$/i, /^menu$/i, /sign ?in/i, /^home$/i,
];
const HEADLINE_PATTERNS = [
  /^\d+\s/i,                       // "5 free GitHub repos"
  /^(top|best|these|my|the)\s/i,  // "Top 5 tools"
  /(repos|tools|libraries|apps|tricks|hacks|ways|tips)$/i,
  /killer$/i, /f[*u]ck/i,
];

const looksLikeSubject = (name) => {
  const n = String(name || '').trim();
  if (n.length < 3 || n.length > 40) return false;
  if (n.split(/\s+/).length > 4) return false;
  if (CHROME_PATTERNS.some((re) => re.test(n))) return false;
  if (HEADLINE_PATTERNS.some((re) => re.test(n))) return false;
  return true;
};

// A post that names a rival names it in order to bury it. Set 3 picked
// "Graphify" as the subject of a post whose first slide reads "Smart Devs Don't
// Use Graphify. They Use BASE." - the mention was read, the stance was not.
// Case 2 did the same with DeepCode.
const DISMISSAL_VERBS = "don'?t use|do not use|stop using|no more|forget|replace[sd]?|instead of|rip|goodbye to|killer|kills|is dead|obsolete";
// Words that put a name on the losing side of a comparison: "beat X", "faster
// than X", "X vs Y" (Y), "compared to X".
const BASELINE_WORDS = 'beat|beats|beating|outperforms?|outperformed|than|vs\\.?|versus|compared (?:to|with)';
const escapeForRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Cheap Levenshtein, bounded: only ever called on short product names.
const editDistance = (a, b) => {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 3) return 99;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    prev = cur;
  }
  return prev[n];
};

// Repair names the OCR mangled, using what the search engine gave back.
//
// A name read off a screenshot loses characters - "KAT-Coder-V2.5" arrived as
// "AT-Coder-V2.5", "GlucoFM" once as "GluFormer". Search engines correct
// spelling for free, so once the mangled token has been searched, the canonical
// spelling is sitting in a result title. Adopt it, and remember which mangled
// token it came from so the picker can still score it against the OCR.
export const repairNames = (names, evidence) => {
  const repaired = {};
  const titles = (evidence || []).map((e) => String(e.title || ''));
  for (const raw of names) {
    const name = String(raw || '').trim();
    if (name.length < 6) continue;
    for (const title of titles) {
      // Split on "/" too: a result title is usually "GitHub - owner/repo: ...",
      // so without it the repo name is welded to its owner and never matches.
      for (const token of title.split(/[\s,:()[\]"'|/]+/)) {
        if (token.length < 6 || token.toLowerCase() === name.toLowerCase()) continue;
        const d = editDistance(name.toLowerCase(), token.toLowerCase());
        // Characters must be MISSING or EXTRA, never swapped. OCR clips a
        // letter off the edge of a screenshot; it does not turn one word into
        // a different one. Without this, "GlucoFM" repaired to "glucose" - two
        // substitutions, distance 2, and a completely different subject.
        const lengthGap = Math.abs(name.length - token.length);
        if (d <= 2 && d === lengthGap && d < name.length / 3) {
          repaired[token] = name;
          break;
        }
      }
      if (Object.values(repaired).includes(name)) break;
    }
  }
  return repaired;
};

// Paths under github.com that are not repositories.
const GITHUB_RESERVED_PATHS = new Set([
  'topics', 'orgs', 'collections', 'marketplace', 'sponsors', 'features',
  'about', 'pricing', 'security', 'enterprise', 'apps', 'settings', 'search',
  'explore', 'trending', 'login', 'join', 'site', 'readme', 'users', 'new',
]);

// A name that only appears as an entry in a ranked list ("#1 Meta-Harness |
// #2 Harness Scaling | #3 ReasoningBank") is a competitor on a leaderboard,
// not the subject, unless the caption names it (Oct 26: the post was about
// Google's Harness², and the report judged Stanford's Meta-Harness).
// Spelling-blind: the repo is "metaharness", the slide says "Meta-Harness"
// (the 1.0.112 run still judged the wrong project because of the hyphen).
// caption and ocr arrive lower-cased with the " | " separators flattened.
const leaderboardOnly = (needle, caption, ocr) => {
  const chars = String(needle || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (chars.length < 3) return false;
  const loose = chars.split('').join('[-_.\\s]?');
  if (new RegExp(loose).test(caption)) return false;
  return new RegExp('#\\s?\\d{1,2}\\s+' + loose).test(ocr);
};

const pickSubject = (rawModelName, evidence, ocrText, post = {}) => {
  let modelName = rawModelName;
  // OCR joins lines with " | ", so the slide reading "Smart Devs Don't / Use
  // Graphify" arrives as "Smart Devs Don't | Use Graphify" and no phrase match
  // survives. Flatten the separators before looking for phrases.
  const flatten = (t) => String(t || '').toLowerCase().replace(/[|\n]+/g, ' ').replace(/\s+/g, ' ');
  const ocr = flatten(ocrText);
  const caption = flatten(post.caption);
  // The creator's own handle is on every slide as a watermark. Once carousel
  // pagination started returning all seven slides instead of two, the handle
  // outscored the product: a post about BASE was titled "Charlie", because
  // @charlieautomates is stamped on each slide and BASE is only written on
  // three. More sight made the ranking worse, which means mention count alone
  // was never the right signal.
  const handle = String(post.author || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const isAuthorHandle = (name) => {
    const n = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!n || !handle || n.length < 3) return false;
    return handle.includes(n) || n.includes(handle);
  };
  const countIn = (hay, n) => {
    if (n.length < 3) return 0;
    if (n.length === 3) {
      // Enforce word boundaries for 3-letter acronyms to prevent substring overcounting (e.g. 'rlm' in 'world')
      const escaped = n.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
      const match = hay.match(new RegExp(`\\b${escaped}\\b`, 'gi'));
      return match ? match.length : 0;
    }
    let count = 0, i = 0;
    while ((i = hay.indexOf(n, i)) !== -1) { count += 1; i += n.length; }
    return count;
  };
  // A repo is "prime-agent"; the post writes "Prime Agent". Counting the slug
  // literally scored it zero on a post that showed the name in every frame, and
  // the subject fell through to a three-letter acronym instead.
  const countOf = (hay, needle) => {
    const n = String(needle || '').toLowerCase();
    const spaced = n.replace(/[-_.]+/g, ' ');
    return Math.max(countIn(hay, n), spaced === n ? 0 : countIn(hay, spaced));
  };
  const occurrences = (needle) => countOf(ocr, needle);
  // The caption is the one place a creator writes the subject as a sentence
  // rather than as design. A chart legend listing baselines put "GluFormer"
  // on screen beside the model being announced, and mention count could not
  // separate them - while the caption said "Google Introduced GlucoFM" in its
  // first four words. Caption mentions are worth more than slide mentions.
  const CAPTION_WEIGHT = 3;
  // A repaired name scores on the mangled spelling the post actually shows:
  // "KAT-Coder-V2.5" appears nowhere in the OCR, but "AT-Coder-V2.5" does, and
  // they are the same product.
  const aliases = post.aliases || {};
  // Tried and reverted (Oct 2): giving the caption weight only to names the
  // video itself also shows or says, against algorithm-bait captions. It cost
  // two correct titles - MiMo-V2.6-Distill-Qwen-9B (the slides spell it
  // differently) and Claude (no speech recorded) - and no recorded run has yet
  // been mis-titled by a bait caption. Revisit only with such a case in hand.
  const baseScore = (needle) => occurrences(needle) + CAPTION_WEIGHT * countOf(caption, needle);
  // "Hybrid Latent Attention (HLA)": the post writes the long name once and the
  // short form after that, and neither spelling contains the other, so the
  // whole string scored 1 and the report said "Unidentified" (Oct 8). Count
  // the name without its bracket plus the bracketed short form (3+ chars).
  const nameScore = (needle) => {
    const n = String(needle || '');
    const m = n.match(/^(.*?)\s*\(([^)]+)\)\s*$/);
    if (!m) return baseScore(n);
    const short = m[2].trim();
    return Math.max(baseScore(n), baseScore(m[1].trim()) + (short.length >= 3 ? baseScore(short) : 0));
  };
  const rankedOnly = (needle) => leaderboardOnly(needle, caption, ocr);
  const score = (needle) => {
    if (rankedOnly(needle)) return 0;
    const source = aliases[needle];
    return nameScore(needle) + (source ? nameScore(source) : 0);
  };
  // Repo slugs the post shows on screen, e.g. "github.com/safishamsi/graphify".
  // OCR of a screenshot puts spaces where a URL has none: the graphify slide
  // came back as "/github. com/safishamsi/graphify", so a strict host match
  // found nothing on the one post that printed its repo.
  const printedRepoNames = new Set();
  for (const m of ocr.matchAll(/github\s*\.\s*com\s*\/\s*[\w.-]+\s*\/\s*([\w.-]+)/g)) {
    printedRepoNames.add(m[1].toLowerCase());
  }
  // "It's called X", "introducing X", "meet X", "my product X".
  const NAMING_PHRASES = "(?:called|named|introducing|meet|my product)";
  const namedInCaption = (name) => {
    const n = String(name || '').toLowerCase();
    if (n.length < 3) return false;
    return [n, n.replace(/[-_.]+/g, ' ')].some((v) =>
      new RegExp(NAMING_PHRASES + '\\s+(?:the\\s+)?' + escapeForRegex(v) + '(?![\\w-])', 'i').test(caption)
    );
  };
  const isDismissed = (name) => {
    const n = escapeForRegex(name);
    // Either order: "don't use Graphify" and "Graphify killer" both bury it.
    return new RegExp('(?:' + DISMISSAL_VERBS + ')\\s+(?:the\\s+)?' + n, 'i').test(ocr) ||
      new RegExp(n + '\\s+(?:is\\s+)?(?:killer|is dead|obsolete)', 'i').test(ocr);
  };
  // A name the post compares AGAINST is a baseline, not the subject. Phonon-2's
  // caption says it "just beat Whisper large"; Whisper was named 13 times to
  // Phonon's 5, and openai/whisper became the title. Same shape as GluFormer in
  // a chart legend (set 5). The words are in the post, so this is a lookup.
  const isBaseline = (name) => {
    const n = escapeForRegex(String(name || '').toLowerCase());
    if (n.length < 3) return false;
    const re = new RegExp('(?:' + BASELINE_WORDS + ')\\s+(?:the\\s+|openai\\s+|google\\s+|meta\\s+)?' + n + '(?![\\w-])', 'i');
    return re.test(ocr) || re.test(caption);
  };

  // 1. A repository the evidence confirmed, whose name the post shows - ranked,
  //    not first-past-the-post. Evidence order is arbitrary, and taking the
  //    first match made a repo mentioned once beat "Prime Agent", which the
  //    same post showed 23 times.
  const candidates = [];
  for (const r of evidence || []) {
    // Host exactly github.com: docs.github.com/en/packages parsed as owner "en"
    // / repo "packages" and titled a post about Brud Code "packages".
    const m = String(r.url || '').match(/(?:^|\/\/)(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/?$/i);
    if (!m) continue;
    // github.com/topics/users is a tag page, not a repository, and it parsed as
    // owner "topics" / repo "users" - which then won on the word "users"
    // appearing in a caption.
    if (GITHUB_RESERVED_PATHS.has(m[1].toLowerCase())) continue;
    const repoName = m[2];
    if (!looksLikeSubject(repoName)) continue;
    // A three-letter repo name is an acronym for a concept, not the product a
    // post is about, and counting substrings flatters it: "rlm" scored 13 hits
    // against "prime-agent"'s 11 on a post whose every frame says Prime Agent,
    // because RLM is the technique the harness is built on. (Fixed: 3-letter words now require boundaries)
    if (repoName.length < 3) continue;
    // The creator's handle is not the product, however often it is stamped on
    // the slides.
    if (isAuthorHandle(repoName)) continue;
    // A repo the post PRINTS as a URL outranks one it merely names. The
    // graphify carousel shows github.com/safishamsi/graphify on slide 4 while
    // its caption talks about Claude Code, the tool being improved - so
    // weighting the caption alone picked the wrong subject. A slug on screen is
    // the creator pointing at the thing.
    const printed = printedRepoNames.has(repoName.toLowerCase());
    const hits = score(repoName) + (printed ? 100 : 0);
    if (hits < 1) continue;
    // Seen once on a slide, never in the caption and not printed: a model
    // named in a benchmark label ("WORKBUDDY-BENCH GLM-5"), not the subject
    // (Oct 26, the Harness² post was then titled "GLM-5").
    if (!printed && hits < 2 && countOf(caption, repoName) === 0) continue;
    if (candidates.some((c) => c.name.toLowerCase() === repoName.toLowerCase())) continue;
    // A repo of a tool the post only mentions is not the subject (Nov 21: the
    // Agent Reach post said "Claude Code" more often, so anthropics/claude-code
    // was pinned and the Agent Reach repo was cut).
    const mentioned = (post.mentions || []).includes(flatKey(repoName));
    candidates.push({ name: repoName, slug: m[1] + '/' + m[2], hits, printed, dismissed: isDismissed(repoName) || isBaseline(repoName) || (mentioned && !printed) });
  }
  // A tool the post promotes outranks one it dismisses, however often the
  // dismissed one is named; within a group, the more the post says it, the more
  // likely it is what the post is about.
  candidates.sort((a, b) => (a.dismissed - b.dismissed) || (b.hits - a.hits));
  const best = candidates.find((c) => !c.dismissed);
  if (best) {
    // A verified repo is not automatically the subject. The GlucoFM post plots
    // GluFormer once in a chart legend as a baseline; that repo exists, so it
    // became the headline of a post whose caption and every frame say GlucoFM.
    // When the model's name is said far more often than the repo is, the post
    // is about the model's name and the repo is a footnote.
    const modelScore = looksLikeSubject(modelName) && !isAuthorHandle(modelName) && !isDismissed(modelName)
      ? score(modelName)
      : 0;
    // The caption NAMES the subject in so many words - "It's called LLM Wiki",
    // "It's called MiMo-V2.6-Distill-Qwen-9B". That is the creator stating a
    // fact, not a mention to be counted: by count, Requarks/wiki won on every
    // "wiki" in "LLM Wiki", and sglang (the engine the model runs on) beat the
    // model the caption had just named.
    if (!best.printed && modelScore > 0 && namedInCaption(modelName) &&!namedInCaption(best.name)) {
      return { name: modelName, why: `named in the caption ("${modelName}"), over verified repo ${best.slug} at ${best.hits}` };
    }
    if (!best.printed && modelScore > best.hits) {
      return { name: modelName, why: `model name, scores ${modelScore} against verified repo ${best.slug} at ${best.hits}` };
    }
    return { name: best.name, slug: best.slug, why: `verified repo ${best.slug}, score ${best.hits}` + (best.printed ? ' (slug printed in the post)' : '') };
  }
  if (candidates.length) {
    // Everything the evidence verified is something this post is arguing
    // against. Naming any of them would fact-check the rival.
    const names = candidates.map((c) => c.name).join(', ');
    if (looksLikeSubject(modelName) && !isAuthorHandle(modelName) && score(modelName) >= 1 && !isDismissed(modelName)) {
      return { name: modelName, why: `model name, scores ${score(modelName)}; verified repos (${names}) are all dismissed by the post` };
    }
    return { name: null, why: `only dismissed tools were verified (${names})` };
  }

  // If the search engine handed back a corrected spelling of the model's name,
  // use that spelling from here on - the report should say KAT-Coder-V2.5, not
  // the clipped AT-Coder-V2.5 the OCR produced.
  const corrected = Object.keys(aliases).find(
    (k) => String(aliases[k]).toLowerCase() === String(modelName || '').toLowerCase()
  );
  if (corrected) modelName = corrected;

  // 2. The model's name, but only if the post actually says it. A name with
  //    zero occurrences is the definition of not being the subject: that branch
  //    used to return the name anyway, and it published a creator's Instagram
  //    handle as the product under test.
  if (looksLikeSubject(modelName) && !isAuthorHandle(modelName)) {
    const hits = score(modelName);
    if (hits >= 2) return { name: modelName, why: `model name, scores ${hits} in caption and OCR` };
    return { name: null, why: `rejected "${modelName}": model named it but it scores only ${hits} (needs 2)` };
  }
  if (isAuthorHandle(modelName)) {
    return { name: null, why: `rejected "${modelName}": that is the creator's handle, not the product` };
  }
  return { name: null, why: `rejected "${modelName}" as chrome or headline` };
};

// How much the pipeline should be trusted on THIS run, computed from what
// actually happened rather than asked of the model.
//
// A model rating its own answer is a self-report, and every model-judgement
// rule added to this project has needed correcting. These four facts are
// already measured every run, and each one has a recorded case behind it: a
// post whose subject could not be confirmed published a creator's Instagram
// handle as the product; a 7-slide carousel read 2 slides and then denied a
// real repo existed; evidence rows that scraped to nothing produced a report
// reasoning from search-result marketing.
export const deriveConfidence = ({ subjectNamed, coverage, toolsReal, rowsWithText, hasText, searchFailed, newsRead = null, mainOpened = true, droppedGotchas = 0, verdict = null }) => {
  let score = 95;
  const why = [];
  // The web search itself failed (every engine blocked): the verdict rests on
  // the post and the structured checks alone.
  if (searchFailed) { score -= 30; why.push('web search unavailable'); }
  if (!subjectNamed) { score -= 25; why.push('subject not confirmed'); }
  if (coverage) {
    score -= 25;
    why.push('read ' + coverage.seen + ' of ' + coverage.declared + ' slides');
  }
  if (toolsReal && toolsReal.total > 0 && toolsReal.verified < toolsReal.total) {
    const unverified = toolsReal.total - toolsReal.verified;
    score -= Math.min(20, unverified * 10);
    why.push(unverified + ' of ' + toolsReal.total + ' tools unverified');
  }
  if (rowsWithText < 6) { score -= 10; why.push('only ' + rowsWithText + ' sources carried page text'); }
  if (!hasText) { score -= 15; why.push('little readable text in the post'); }
  // A news post judged without reading the news (the PHP run read 0 articles
  // and still scored 85).
  if (newsRead !== null && newsRead < 2) { score -= 15; why.push('only ' + newsRead + ' news articles read'); }
  // Oct 26: nine wrong verdicts out of ten checked posts scored 85-95, because
  // the score counted evidence collected, not whether the post's own subject
  // was ever seen in it or the judge stuck to the evidence.
  if (!mainOpened && subjectNamed) { score -= 25; why.push('main tool not found in any fetched page'); }
  if (droppedGotchas > 0) {
    score -= Math.min(20, droppedGotchas * 10);
    why.push(droppedGotchas + ' unsupported claim' + (droppedGotchas > 1 ? 's' : '') + ' removed');
  }
  // Nothing was found to judge by; the number must not read as certainty.
  if (verdict === 'UNVERIFIED') score = Math.min(score, 40);
  return { score: Math.max(10, Math.min(95, score)), why };
};

const proofOf = (v) => (v && typeof v === 'object' && v.quote
  ? { source: v.source, quote: String(v.quote) } : null);

const normalizeReport = (report, evidence, opts = {}) => {
  const VERDICTS = ['TRUE', 'PARTIALLY_TRUE', 'HYPE', 'MISLEADING', 'FAKE', 'UNVERIFIED'];
  const verdict = VERDICTS.includes(report.verdict) ? report.verdict : 'UNKNOWN';
  const tools = (Array.isArray(report.tools) ? report.tools : [])
    .filter((t) => t && typeof t === 'object' && cleanLine(t.name))
    .map((t) => ({
      name: cleanLine(t.name),
      repo: cleanLine(t.repo) || null,
      website: cleanLine(t.website) || null,
      install: cleanLine(t.install) || null,
      whatItDoes: clampSentences(cleanLine(t.what_it_does), 1, 100),
      caveat: cleanLine(t.caveat && typeof t.caveat === 'object' ? t.caveat.text : t.caveat) || null,
      caveatProof: proofOf(t.caveat),
      status: ['verified', 'not_found'].includes(t.status) ? t.status : 'unverified',
      role: t.role === 'mention' ? 'mention' : 'main',
    }))
    // The model keeps listing non-tools: "Telegram", "WhatsApp", "ZArchitecture"
    // (OCR noise from a heading) and outright inventions. An entry with no repo,
    // no website, no install command and nothing verified is not a tool - it is a sentence
    // wearing a badge, and it makes the card longer while saying less.
    .filter((t) => t.repo || t.website || t.install || t.status === 'verified')
    // A list post shows every checked item (Oct 9: friends saw "6 of 9"
    // verified on 9-item lists - the other three were cut here, not missing).
    // Other posts are cut to 4 cards below, after mentions are moved out.
    .slice(0, 15);
  // References come from pages we actually fetched, so they cannot be invented.
  const references = [];
  for (const item of evidence || []) {
    const url = (item.url || '').trim();
    if (url && !references.some((r) => r.url === url)) {
      references.push({ url, title: (item.title || url).trim() });
    }
    if (references.length >= 8) break;
  }
  // Gotchas keep the source and quote the judge gave for each (see PROOF).
  const gotchas = [];
  for (const g of Array.isArray(report.gotchas) ? report.gotchas : cleanList(report.gotchas)) {
    const text = clampSentences(cleanList([g], 1)[0] || '', 1, 110);
    if (text && !gotchas.some((x) => x.text === text)) gotchas.push({ text, proof: proofOf(g) });
    if (gotchas.length >= 4) break;
  }
  const out = applyEvidenceRules({
    verdict,
    verdictProof: proofOf(report.verdict_basis),
    factualReality: clampSentences(cleanLine(report.factual_reality), 2, 220),
    claims: cleanList(report.claims, 4).map((c) => clampSentences(c, 1, 110)),
    tools,
    gotchas,
    references,
    toolsReal: null,
    claimChecks: claimJudge && Array.isArray(report.claim_checks) ? report.claim_checks : null,
  }, evidence, report.tech_name, opts);
  // Cards only for tools that tell the reader something (Oct 23). A news
  // roundup showed 14 cards, most of them "Node.js is real". Well-known
  // products named in passing move to "Also mentioned"; toolsReal still counts
  // every tool. An install command or a missing tool always keeps its card.
  const keep = (t) => !!t.install || t.status === 'not_found';
  const ranked = out.tools.filter((t) => t.role === 'main' || keep(t))
    .sort((a, b) => keep(b) - keep(a));
  const cards = opts.list ? ranked : ranked.slice(0, 4);
  out.mentionTools = out.tools.filter((t) => !cards.includes(t));
  out.tools = out.tools.filter((t) => cards.includes(t));
  return out;
};

// Exposed for tools/replay.js, which re-runs recorded runs through the picker
// and the normaliser without a device. Testing on hardware costs a build, an
// Instagram fetch and an API call per case, which is why earlier sessions kept
// tuning against a single reel and calling it a pass.
// Card step 2: the one model call that fills a card's text fields (card.js).
// Test hook (backup tests): run a job on another model chain, e.g. the card on qwen only.
export const setModelChain = (job, models) => { if (Array.isArray(models) && models.length) MODEL_CHAINS[job] = models; };
export const askCard = (apiKey, messages, accept) =>
  callGroq(apiKey, messages, { job: 'card', json: true, temperature: 0, maxTokens: 6000, accept });

export const __test = { synthesizeFactCheck, extractClaims, pickSubject, normalizeReport, looksLikeSubject, applyEvidenceRules, rankEvidence, printedGithubSlugs, moneyPlatforms, moneyQueries, rankMoneyEvidence, moneyTitle, isListPost, listTitle };

const normalizeTools = (tools) => (tools || []).map((tool) => ({
  name: tool.name || 'Tool',
  githubRepo: tool.github_repo || null,
  pipCommand: tool.pip_command || null,
  isVerified: Boolean(tool.github_repo),
}));

export const analyzeReelApi = async (url) => {
  // Set before the try so the failure log below can use them: a failed run
  // used to log durationMs as Date.now() - Date.now(), always 0.
  const runStartedAt = Date.now();
  resetModelsUsed();
  resetRunTokens();
  let seen = {}; // what was read of the post, for the failure row
  markRun(url, runStartedAt, 'reading the reel');
  try {
  if (!TechFactChecker) throw new Error('Native mobile module is unavailable. Rebuild the Android dev app.');
  const offline = await getOfflineMode();

  // Offline: the native 3-stage Gemma pipeline already produced the verdict,
  // the evidence and the markdown report. Nothing leaves the device.
  if (offline) {
    const localResult = await TechFactChecker.analyzeAndVerify(url, true, '');
    return { ...localResult, offline: true };
  }

  const apiKey = await getGroqApiKey();
  if (!apiKey) throw new Error('Add your Groq API key in Settings first.');

  const startedAt = Date.now();
  // Per-stage timing, so "50 seconds" can be attributed instead of guessed at.
  // Set 2 regressed 40.3s -> 50.4s and the cause had to be reasoned about from
  // what had changed, because nothing measured the stages.
  const stage = {};
  let mark = startedAt;
  const lap = (name) => { stage[name] = Date.now() - mark; mark = Date.now(); markRun(url, runStartedAt, 'after ' + name); };
  trace('pipeline start ' + shortRef(url));
  // Nov 22: the Exa key was handed to native search only when the app screen
  // opened; bubble checks run headless after Android restarts the process, so
  // 16 of 23 reels on 1.0.119 searched DuckDuckGo with a key saved.
  await loadExaKeyIntoNative().catch(() => {});
  setGithubToken(await getGithubToken().catch(() => ''));
  const media = await TechFactChecker.analyzeAndVerify(url, false, apiKey);
  seen = media;
  lap('native');
  jobStage(1);
  trace('pipeline native done ' + shortRef(url) + ' in ' + stage.native + 'ms, reelId=' + media.reelId);
  const transcript = media.rawTranscript || '';
  const ocrText = media.ocrText || '';
  const log = (label, value) => {
    console.log(`
===== TFC ${label} =====`);
    console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  };

  log('INPUT', {
    url,
    transcriptChars: transcript.length,
    ocrChars: ocrText.length,
    techNameFromNative: media.techName || null,
    nativeVerdict: media.verdict || null,
  });
  log('TRANSCRIPT', transcript || '(empty)');
  log('OCR', ocrText || '(empty)');

  let claimsData = await extractClaims(apiKey, transcript, ocrText);
  // The creator's own handle is never a tool under test (the backup reader
  // listed "AmanXaicom", Oct 9). Either reader, same rule.
  if (media.author && Array.isArray(claimsData.tools)) {
    const handle = flatKey(media.author);
    if (handle.length >= 3) claimsData.tools = claimsData.tools.filter((t) => flatKey(t && t.name) !== handle);
  }
  // Dec 9: card promises the post never stated ("free to join", "anyone", "cash") - see valueEvidence.js.
  if (claimsData.card && Array.isArray(claimsData.card.items)) {
    const n = dropUnstatedPromises(claimsData.card.items, [media.caption, transcript, ocrText].join(' '));
    if (n) claimsData.droppedPromises = n;
    // Dec 10: limits printed right next to a kept value ("Remote" | "3 countries") - see limitLines.js.
    limitsNearValues(claimsData.card.items, [media.caption, transcript].filter(Boolean).join('\n'), ocrText);
  }
  lap('claims');
  jobStage(2);
  // Kept because the picker overwrites tech_name below, and a replay of this
  // run has to see what the model originally said to measure a picker change.
  // Nov 21: the model named the post "claude-code" while marking Claude Code
  // as only mentioned and Agent Reach as the subject; the subject wins.
  {
    const tl = (claimsData.tools || []).filter((t) => t && t.name);
    const hit = tl.find((t) => flatKey(t.name) === flatKey(claimsData.tech_name));
    const subj = tl.find((t) => String(t.role || '').toLowerCase() !== 'mention');
    if (hit && String(hit.role || '').toLowerCase() === 'mention' && subj) claimsData.tech_name = subj.name;
  }
  let modelTechName = claimsData.tech_name;
  log('STAGE 1 CLAIMS', claimsData);
  // Money / side-hustle posts are checked differently - see moneyPost().
  const money = moneyPost(claimsData, [media.caption, ocrText, transcript].join(' '), media.caption || '', transcript);
  const platforms = money ? moneyPlatforms(claimsData) : [];
  // Security incidents and tech news are checked as events - see newsPost().
  const news = !money && newsPost(claimsData, [media.caption, ocrText, transcript].join(' '));
  // A news post names products (PHP, WordPress, Cloudflare...) but is not a list of them.
  // Tools only mentioned do not make a post a list (Nov 21).
  const listPost = !money && !news && isListPost(modelTechName, subjectTools(claimsData));
  // Not a tech or money post (Oct 10: friends ran dating, comics, fitness,
  // diabetes and shopping reels; the tech rules called a comic-character post
  // "Misleading"). Stop here: no search, no judge, ~5k tokens saved. Measured
  // on 25 saved reels: 10 of 11 non-tech caught, 0 of 14 tech/money reels
  // wrongly marked. Code still wins: a repo, an install command or earning
  // language means the post is checked whatever the label says.
  // Dec 4 (user): government jobs and scholarships are checked like gigs - an earning card type
  // keeps the post in, whatever post_topic says.
  const codeSaysTech = money || news || CARD_EARNING_TYPES.has(claimsData.card && claimsData.card.type) ||
    (claimsData.tools || []).some((t) => t && ((t.github_repo && t.github_repo !== 'null') || t.pip_command)) ||
    printedGithubSlugs(ocrText).length > 0 ||
    /\b(?:pip3?|npm|brew|cargo)\s+install\b|\bnpm i\b/i.test(ocrText + ' ' + transcript);
  // End the check here with a note and no report (nothing judged, no more tokens spent).
  const stopWith = async (verdict, title, note, extra = {}) => {
    await logRun({
      timestamp: new Date().toISOString(),
      shortcode: (String(url).match(/(?:reel|p)\/([A-Za-z0-9_-]+)/) || [])[1] || url,
      url: String(url),
      verdict,
      techName: modelTechName,
      title,
      postMode: extra.notTech ? 'other' : 'tech',
      ocrChars: ocrText.length,
      speechChars: transcript.length,
      captionChars: (media.caption || '').length,
      sttStats: media.sttStats,
      claimsJson: JSON.stringify(claimsData),
      transcript,
      ocrText,
      caption: media.caption,
      author: media.author,
      durationMs: Date.now() - runStartedAt,
      models: describeModelsUsed(),
      tokens: describeRunTokens(),
      subjectWhy: extra.why || '',
    });
    return {
      ...media,
      sourceUrl: media.sourceUrl || url,
      techName: title,
      verdict,
      ...(extra.notTech ? { notTech: true } : {}),
      factualReality: note,
      report: null,
      confidenceScore: null,
      tools: [],
      claims: [],
      sources: [],
    };
  };
  if (claimsData.post_topic === 'other' && !codeSaysTech) {
    log('NOT TECH', { model: claimsData.tech_name });
    return stopWith('NOT_TECH', 'Not a tech post', 'Not a tech post. Assay checks tech tools, AI and tech news, and side-hustle claims; this post is about something else, so no verdict was given.', { notTech: true });
  }
  // Dec 22: the tool's name is only a hashtag (#claude on a Freebuff reel): find the product by the slogan on
  // screen, or say the tool was not identified. Never fact-check the hashtag. See hashtagSubject.js.
  let bySlogan = null;
  let sloganRows = [];
  if (!money && !news && !listPost && subjectTools(claimsData).length === 1 && onlyInHashtag(modelTechName, [media.caption, ocrText, transcript].join(' '))) {
    const slogans = screenSlogans(claimsData, ocrText, media.caption);
    sloganRows = slogans.length ? await TechFactChecker.gatherEvidence([slogans.join('. ')]).catch(() => []) : [];
    const found = productBySlogan(sloganRows, slogans);
    bySlogan = { was: modelTechName, slogans, found };
    log('NAME ONLY IN HASHTAG', bySlogan);
    // Judged anyway, "this tool is free, unlimited" was "supported" by other companies' pages (test run: TRUE).
    if (!found) {
      return stopWith('UNVERIFIED', 'Tool not identified', `This post never says which tool it shows. "${modelTechName}" is only in its hashtags, which creators often add for reach, so no verdict was given.`, { why: `"${modelTechName}" is only a hashtag; no product found by the slogan on screen` });
    }
    if (flatKey(found.name) !== flatKey(modelTechName)) claimsData = renameSubject(claimsData, modelTechName, found);
    modelTechName = claimsData.tech_name;
  }
  const queries = money
    ? moneyQueries(platforms, claimsData, [media.caption, ocrText, transcript].join(' '))
    : news
      ? newsQueries(claimsData, [media.caption, ocrText, transcript].join(' '))
      : listQueries(claimsData, listPost);
  const lead = !money && !news ? captionLead(media.caption) : null;
  if (lead && !queries.some((q) => q.toLowerCase() === lead.toLowerCase())) queries.splice(1, 0, lead);
  // Recipe queries go first; the model's own fill the rest (cap 14).
  {
    const recipe = recipeQueries(claimsData, { money, news, platforms, text: [media.caption, ocrText, transcript].join(' ') });
    const seen = new Set();
    // The model's own queries about a tool only named in passing are dropped
    // ("Claude Code github" on a post about Agent Reach), unless they also
    // name a subject tool (Nov 21).
    const nameOf = (t) => String(t.name || '').toLowerCase();
    const mentions = (claimsData.tools || []).filter((t) => t && t.name && String(t.role || '').toLowerCase() === 'mention').map(nameOf).filter((n) => n.length >= 3);
    const subjNames = subjectTools(claimsData).map(nameOf).filter((n) => n.length >= 3);
    const onlyMention = (x) => { const l = String(x).toLowerCase(); return mentions.some((m) => l.includes(m)) && !subjNames.some((n) => l.includes(n)); };
    const merged = [...recipe, ...queries.filter((x) => listPost || !onlyMention(x))].filter((x) => { const k = String(x).toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
    queries.length = 0;
    queries.push(...merged.slice(0, Math.max(14, recipe.length)));
  }
  // A site the post sends people to is checked by its reputation (Oct 26): the
  // Oxaam post's 16 searches went on brand names it misspells on purpose
  // ("Phigma AI", "Adubye Pro"), and none on the site itself, so the Trustpilot
  // warning about oxaam.com was never found. Searching "is oxaam.com legit"
  // returned a MIPS simulator and aquarium filters, so the verifiers open
  // trustpilot.com/review/<site> directly instead.
  const sitesPrinted = printedSites(media.caption, ocrText, media.author);
  const siteDomain = !money && !news && sitesPrinted.length
    ? sitesPrinted[0].split('/')[2].split('.').slice(-2).join('.') : null;
  if (money) log('MONEY MODE', { platforms });
  if (news) log('NEWS MODE', { event: modelTechName });
  log('STAGE 2 QUERIES', queries);

  // Structured lookups and web search are independent, so run them together.
  // Sequentially they pushed one run to 55s; a paste-and-wait app cannot afford
  // that.
  const searched = queries.length
    ? await TechFactChecker.gatherEvidence(queries)
    : (media.sources || []);
  lap('search');
  // Which engines answered and how many searches were blocked (Oct 8: a run
  // whose every search hit a bot check was judged on one source).
  const searchHealth = queries.length && TechFactChecker.getLastSearchHealth
    ? await TechFactChecker.getLastSearchHealth().catch(() => '') : '';
  const webHits = Number((String(searchHealth).match(/hits=(\d+)/) || [])[1] || 0);
  const searchFailed = queries.length > 0 && Boolean(searchHealth) && webHits < 3;
  lastSearchBlocked = /blocked=[1-9]/.test(searchHealth);
  if (searchHealth) log('SEARCH HEALTH', searchHealth);
  jobStage(3);
  // The pricing check needs the search results, so the router runs after them.
  // Its own lookups are already parallel inside runVerifiers.
  const printedText = [media.caption, ocrText].join(' ');
  const verified = await runVerifiers(claimsData, transcript, ocrText, searched, {
    money,
    printedRepos: printedGithubSlugs(printedText),
    printedSites: sitesPrinted,
    reviewSite: siteDomain,
  });
  const structured = verified.rows;
  lap('verifiers');
  log('STAGE 2 STRUCTURED', structured.map((r) => ({ title: r.title, url: r.url, snippet: r.snippet })));
  // Structured rows lead: they are authoritative and short, so they survive the
  // token trim that drops the tail of the search results.
  let evidence = [...structured, ...sloganRows, ...searched];
  if (bySlogan) evidence = withoutSlogans(evidence, bySlogan.slogans);
  log('STAGE 2 EVIDENCE', {
    count: evidence.length,
    withPageContext: evidence.filter((e) => (e.pagePreview || '').length > 0).length,
    rows: evidence.map((e) => ({ title: e.title, url: e.url, pageChars: (e.pagePreview || '').length })),
  });

  // Rescue the rows that scraped to nothing, before ranking picks the 12.
  // Money posts live or die on what users report, so read more of it. News
  // posts live on the articles: read those first (the PHP run read none).
  await fillMissingPageText(
    news ? [...evidence].sort((a, b) => Number(isNewsRow(b)) - Number(isNewsRow(a)))
      // Money: the platforms' own pages are read first (Nov 26).
      : money ? [...evidence].sort((a, b) => Number(isOfficialRow(b, platforms, claimsData)) - Number(isOfficialRow(a, platforms, claimsData)))
      : evidence,
    money || news ? 4 : 2
  );
  if (money) payLinesFirst(evidence, platforms, claimsData);
  // Dec 8 (fix B): limit lines from the whole own page go first (see limitLines.js).
  const limitOpts = limitLineOpts(claimsData, [media.caption, ocrText, transcript].join(' '));
  const limitRows = limitLinesFirst(evidence, limitOpts);
  if (limitRows) log('LIMIT LINES', { rows: limitRows });
  lap('pagefill');

  // Decide the subject in code before the model writes anything about it.
  const namesSeen = [claimsData.tech_name, ...(claimsData.tools || []).map((t) => t.name)].filter(Boolean);
  const aliases = repairNames(namesSeen, evidence);
  if (Object.keys(aliases).length) log('NAME REPAIRS', aliases);
  // A money post's subject is its platforms, never a GitHub repo: the
  // side-hustle run was titled "gotranscript" after a stranger's repo.
  const subject = money
    ? { name: moneyTitle(platforms, modelTechName, media.author), why: 'money post: titled from its platforms (' + platforms.join(', ') + ')' }
    // The event is the subject, not a product it mentions (the PHP run was titled "WordPress").
    : news
    ? { name: modelTechName || undefined, why: 'news post: titled from the event' }
    : bySlogan
    ? { name: modelTechName, slug: bySlogan.found.repo || undefined, why: `"${bySlogan.was}" is only a hashtag; found by the slogan on screen` }
    : pickSubject(claimsData.tech_name, evidence, ocrText, {
      author: media.author,
      caption: media.caption,
      aliases,
      mentions: (claimsData.tools || []).filter((t) => t && t.name && String(t.role || '').toLowerCase() === 'mention').map((t) => flatKey(t.name)),
    });
  log('SUBJECT', subject);
  if (subject.name !== undefined && subject.name !== claimsData.tech_name) {
    claimsData = { ...claimsData, tech_name: subject.name };
  }
  // Leaderboard rivals are not the post's tools either (Oct 26): with the
  // subject rejected, "Meta-Harness" stayed in the tool list carrying the
  // caption's claim, and the judge checked Stanford's repo against it.
  const rivalNames = new Set();
  // Not on a "Top 10" post, whose ranked entries ARE the subject - but a
  // post with four tools counts as a list too, so test the title, not listPost.
  if (!money && !news && !LIST_NAME.test(String(modelTechName || ''))) {
    const flat = (t) => String(t || '').toLowerCase().replace(/[|\n]+/g, ' ').replace(/\s+/g, ' ');
    const rivals = (claimsData.tools || []).filter((t) => leaderboardOnly(t.name, flat(media.caption), flat(ocrText)));
    if (rivals.length && rivals.length < claimsData.tools.length) {
      log('LEADERBOARD RIVALS DROPPED', rivals.map((t) => t.name));
      rivals.forEach((t) => rivalNames.add(flatKey(t.name)));
      claimsData = { ...claimsData, tools: claimsData.tools.filter((t) => !rivals.includes(t)) };
    }
  }

  const coverage = slideCoverage(ocrText, media.imagesUsed);
  if (coverage) log('COVERAGE', coverage);
  jobStage(4);
  // The rows the model will read, decided once here so the run log records
  // exactly these. The CSV used to log evidence.slice(0, 12) - the first rows
  // FOUND, not the ones ranked and sent - so "what the model saw" was wrong.
  const pinned = [...new Set([subject.slug, ...printedGithubSlugs(ocrText)].filter(Boolean))];
  let kept = money
    ? rankMoneyEvidence(evidence, platforms, claimsData)
    : rankEvidence(evidence, claimsData.tech_name, claimsData.tools, pinned, {
      list: listPost,
      news,
      lead: claimsData.tech_name || news ? '' : captionLead(media.caption),
    });
  if (pinned.length) log('PINNED EVIDENCE', pinned);
  // Wait for the main judge's minute rather than hand the verdict to the
  // backup: on Oct 7, 5 of 13 back-to-back reels were judged by the backup
  // model only because the main one's per-minute budget was spent. A verdict
  // prompt is ~5-6.5k tokens.
  const judgeWait = modelWaitMs(MODEL_CHAINS.verdict[0], 6500);
  if (judgeWait > 0) {
    setJobNote("Waiting for Groq's free per-minute limit", Date.now() + judgeWait);
    await sleep(judgeWait);
    setJobNote(null);
  }
  // Platforms the post is ABOUT (not ones named in passing, not payment apps).
  // Nov 27 dev run: OpenTrain AI + one passing mention counted as a list.
  const listPlatforms = money ? subjectTools(claimsData).map((t) => String(t.name || '').trim()).filter((n) => n && !PAYMENT_RE.test(n)) : [];
  const perPlatform = listPlatforms.length >= 2;
  // Dec 7 (fix 2): the post's own sites and repos, so each page can be marked official or not.
  const ownTools = subjectTools(claimsData);
  const ownItems = (claimsData.card && claimsData.card.items) || [];
  const official = officialSpec({
    domains: [...ownTools.map((t) => t.domain_url), ...ownItems.map((i) => i.domain)].filter((d) => d && d !== 'null'),
    repos: [subject.slug, ...ownTools.map((t) => t.github_repo), ...printedGithubSlugs(ocrText)].filter((r) => r && r !== 'null'),
    names: [...ownTools.map((t) => t.name), ...ownItems.map((i) => i.name)],
    author: media.author,
  });
  const judgeOpts = { author: media.author, money, platforms, news, subjectSlug: subject.slug, listPlatforms, official, postText: [media.caption, ocrText, transcript].join(' ') };
  let report = await synthesizeFactCheck(apiKey, transcript, ocrText, claimsData, evidence, coverage, kept, judgeOpts);
  lap('synthesis');
  log('STAGE 3 RAW REPORT', report);

  // Step A.2 (Nov 23): search again. Main claims the judge could not find get
  // up to 2 targeted searches each (its own hint, on the tool's site and open),
  // then one more verdict with the new pages first. One extra round at most.
  let secondRound = '';
  const settled = (c) => ['supported', 'contradicted', 'exaggerated'].includes(c && c.status);
  const waitJudge = async (need) => {
    const w = modelWaitMs(MODEL_CHAINS.verdict[0], need);
    if (w > 0) { setJobNote("Waiting for Groq's free per-minute limit", Date.now() + w); await sleep(w); setJobNote(null); }
  };
  // Per-claim check over EVERY fetched page, not just the rows the big call saw.
  // Nov 26: same claims every run (see fixedClaims).
  if (claimJudge && report) report.claim_checks = alignClaimChecks(report.claim_checks, fixedClaims(claimsData), money);
  if (perClaim && claimJudge && report && Array.isArray(report.claim_checks) && report.claim_checks.length) {
    await waitJudge(3500);
    const r1 = await checkClaimsFocused(apiKey, report.claim_checks, evidence, claimsData, judgeOpts).catch((e) => { console.warn('per-claim check failed', e && e.message); return null; });
    if (r1) {
      report.claim_checks = r1.checks;
      secondRound = `Per-claim: ${r1.used} claims over ${r1.chunks} passages, ${r1.changed} settled${r1.doubted ? `, ${r1.doubted} negative dropped on a second ask` : ''}, ${r1.official} official passages${r1.makerClaims ? `, ${r1.makerClaims} maker-only claims not counted` : ''}`;
      log('PER-CLAIM CHECKS', r1.checks);
    }
    lap('per-claim');
  }

  // Step A.2 (Nov 23): search again. Main claims still not found get up to 2
  // targeted searches each (the judge's hint, on the tool's site and open).
  // With per-claim on, only those claims are checked again on the new pages;
  // otherwise one more full verdict. One extra round at most.
  const checksNow = Array.isArray(report && report.claim_checks) ? report.claim_checks : [];
  const unfoundIdx = claimJudge && report && report.verdict !== 'FAKE' && queries.length && !searchFailed
    ? checksNow.map((c, i) => (c && c.main !== false && !settled(c) ? i : -1)).filter((i) => i >= 0).slice(0, 3)
    : [];
  const unfound = unfoundIdx.map((i) => checksNow[i]);
  if (unfound.length) {
    const subj = subjectTools(claimsData).find((t) => t.domain_url && t.domain_url !== 'null');
    const dom = subj ? String(subj.domain_url).replace(/^https?:\/\//, '').split('/')[0] : siteDomain;
    const name = subject.name || (subjectTools(claimsData)[0] || {}).name || '';
    const used = new Set(queries.map((q) => String(q).toLowerCase()));
    const extraQs = [];
    for (const c of unfound) {
      // Nov 28: built from the claim's own words, not the judge's "search" hint.
      // The hint was worded anew each run, so every run searched something
      // different and got different evidence (the main wobble left: BzzAgent and
      // OpenTrain flipped between identical-code tests). The claim list is fixed,
      // so the same claim now searches the same words and hits the cache.
      const ownPlat = (listPlatforms || []).find((p) => flatKey(c.claim || '').includes(flatKey(p).slice(0, 8)));
      const who = ownPlat || name;
      const site = ownPlat ? (moneyDomain(ownPlat, claimsData) || null) : dom;
      let hint = shortWords(c.claim || '', 8);
      if (who && !flatKey(hint).includes(flatKey(who).slice(0, 6))) hint = shortWords(who + ' ' + hint, 9);
      for (const q of [site ? hint + ' ||exa:domains=' + site : null, money ? hint + ' reddit' : hint]) {
        if (q && !used.has(q.toLowerCase())) { used.add(q.toLowerCase()); extraQs.push(q); }
      }
    }
    if (extraQs.length) {
      log('SECOND ROUND QUERIES', extraQs);
      const extra = withoutSlogans(await TechFactChecker.gatherEvidence(extraQs).catch(() => []), bySlogan ? bySlogan.slogans : []);
      const seenUrls = new Set(evidence.map((e) => String(e.url || '').replace(/\/$/, '').toLowerCase()));
      const fresh = (extra || []).filter((e) => {
        const u = String(e.url || '').replace(/\/$/, '').toLowerCase();
        if (!u || seenUrls.has(u)) return false;
        seenUrls.add(u); return true;
      });
      await fillMissingPageText(fresh, perClaim ? 4 : 2);
      limitLinesFirst(fresh, limitOpts);
      const note =(s) => { secondRound = secondRound ? secondRound + ' ; ' + s : s; };
      if (!fresh.length) note(`Second round: ${extraQs.length} searches, no new pages`);
      else if (perClaim) {
        await waitJudge(3000);
        const r2 = await checkClaimsFocused(apiKey, report.claim_checks, fresh, claimsData, judgeOpts, unfoundIdx).catch(() => null);
        evidence = [...evidence, ...fresh];
        if (r2) {
          report.claim_checks = r2.checks;
          log('SECOND ROUND CHECKS', r2.checks);
        }
        note(`Second round: ${extraQs.length} searches, ${fresh.length} new pages, ${r2 ? r2.changed : 0} of ${unfound.length} claims settled`);
      } else {
        const kept2 = [...fresh.slice(0, 6), ...kept];
        await waitJudge(6500);
        const report2 = await synthesizeFactCheck(apiKey, transcript, ocrText, claimsData, [...evidence, ...fresh], coverage, kept2, judgeOpts).catch(() => null);
        if (report2 && typeof report2.verdict === 'string') {
          note(`Second round: ${extraQs.length} searches, ${fresh.length} new pages, first verdict ${report.verdict} -> ${report2.verdict}`);
          evidence = [...evidence, ...fresh];
          kept = kept2;
          report = report2;
          log('STAGE 3 SECOND REPORT', report);
        }
      }
      lap('second-round');
    }
  }
  const verdictRaw = report.verdict;
  // Check the offer before normalizing the old result so both paths can use its exact listing.
  // Dec 12 (O1 b): every row the search steps fetched, so the card can find the program's own page.
  let cardResult = await runCardFlow(apiKey, claimsData.card, transcript, ocrText, evidence, media.author, subject.slug || '');
  // Dec 8 (fix B): limit lines from the card's own pages (the product site read in full, READMEs of
  // list items) feed only the catch question below; the full pages are not kept in the result.
  const cardLimitRows = [];
  if (cardResult && cardResult.ownPages && !limitLinesOn()) delete cardResult.ownPages;
  if (cardResult && cardResult.ownPages) {
    const seenUrls = new Set(evidence.filter((e) => /^Official limit lines:/.test(e.pagePreview || '')).map((e) => String(e.url || '').replace(/\/$/, '').toLowerCase()));
    for (const p of cardResult.ownPages) {
      const u = String(p.url || '').replace(/\/$/, '').toLowerCase();
      if (seenUrls.has(u) || !ownBrandPage(p.url, limitOpts.postText)) continue;
      seenUrls.add(u);
      const lines = limitLines(p.text, limitOpts.promiseText, limitOpts.names);
      if (lines.length) cardLimitRows.push({ url: p.url, title: 'Official limit lines', pagePreview: 'Official limit lines: ' + lines.join(' | ').slice(0, 700) });
    }
    delete cardResult.ownPages;
    if (cardLimitRows.length) cardResult.limitLines = cardLimitRows.map((r) => ({ url: r.url, text: r.pagePreview }));
  }
  const cardReaderItems = claimsData.card?.items || [];
  // Dec 4: only when the listing page was actually found - an empty URL matched no source and
  // discarded every claim check (4 train money reels went UNVERIFIED).
  const listingPage = cardResult?.fields?.[0]?.listing_page;
  const exactOffer = cardResult?.type === 'opportunity' && cardReaderItems.length === 1 && cardReaderItems[0].listing
    && /^https?:\/\//i.test(String(listingPage || '')) ? { url: listingPage } : null;
  const normalized = normalizeReport(report, evidence, {
    money, news, list: listPost,
    perPlatform,
    sources: kept,
    postText: [media.caption, ocrText, transcript].join(' '),
    exactOffer,
  });
  // The legacy screen also must not show TRUE when a listed gig offer is unchecked.
  if (normalized.verdict === 'TRUE' && cardResult?.uncheckedOffer) {
    normalized.verdict = 'UNVERIFIED';
    normalized.__rules = [...(normalized.__rules || []), 'At least one listed gig offer had no verified details.'];
  }
  normalized.confidence = deriveConfidence({
    // A list of platforms has no single subject to confirm - not a weakness.
    // A list post ("22 NLP techniques", "top 5 recruiters") has no single
    // subject to confirm; being one is not a weakness of the run.
    subjectNamed: Boolean(subject.name) || money || news || listPost,
    coverage,
    toolsReal: normalized.toolsReal,
    rowsWithText: kept.filter((e) => (e.pagePreview || '').length > 0).length,
    hasText: (ocrText.length + transcript.length) > 200,
    searchFailed,
    newsRead: news ? kept.filter((e) => isNewsRow(e) && (e.pagePreview || '').length > 0).length : null,
    // A tech post whose main tool was never confirmed in any fetched page.
    mainOpened: money || news || (normalized.tools || []).some((t) => t.status === 'verified'),
    droppedGotchas: normalized.droppedGotchas || 0,
    verdict: normalized.verdict,
  });
  delete normalized.droppedGotchas;
  log('CONFIDENCE', normalized.confidence);

  // Tools mentioned in the video/slides but not promoted to the top verified list
  const allClaimedTools = claimsData?.tools || [];
  // Already covered = same name ignoring spacing/punctuation, or the name part
  // of a reported tool's repo. "Needle" was listed again under "Also mentioned"
  // below the verified "cactus-needle" (repo cactus-compute/needle). Plain
  // substring matching is NOT used: it would hide "Claude" behind "Claude Code".
  const covered = new Set();
  for (const t of normalized.tools || []) {
    if (t.name) covered.add(flatKey(t.name));
    if (t.repo) covered.add(flatKey(String(t.repo).split('/').pop()));
  }
  const mentioned = (normalized.mentionTools || [])
    .map((t) => ({ name: t.name, repo: t.repo, description: t.whatItDoes || '' }));
  for (const t of mentioned) covered.add(flatKey(t.name));
  delete normalized.mentionTools;
  normalized.otherTools = mentioned.concat(allClaimedTools
    .filter((t) => {
      const k = flatKey(t.name);
      return k && !covered.has(k);
    })
    .map((t) => ({
      name: t.name,
      // Kept so "Ask AI" can check the exact repo the post named, not a
      // same-name project the search happens to find.
      repo: t.github_repo && t.github_repo !== 'null' ? t.github_repo : null,
      description: t.claim || '',
    })));

  // Last resort for the title, and it is still a lookup rather than a guess.
  //
  // The picker runs BEFORE synthesis, so it can only see repo names that the
  // OCR shows. On a reel whose on-screen text is a headline - "Claude +
  // NotebookLM Persistent Memory" - it correctly abstains, and the card was
  // then titled "Unidentified" even though the finished report names
  // alfredang/notebooklm-mcp and the evidence verified it. Take that name, but
  // only when exactly one tool's repo is traceable to a page that was actually
  // fetched, so an invented repo can never become the headline.
  const evidenceUrls = evidence.map((e) => String(e.url || '').toLowerCase()).join(' ');
  const traceable = (normalized.tools || []).filter(
    (t) => t.repo && evidenceUrls.includes(String(t.repo).toLowerCase()) && !rivalNames.has(flatKey(t.name))
  );
  const fallbackName = traceable.length === 1 ? traceable[0].name : null;
  if (!subject.name && fallbackName) {
    log('SUBJECT FALLBACK', { name: fallbackName, why: 'only tool whose repo was in the fetched evidence' });
  }
  log('STAGE 3 NORMALIZED (what the card renders)', normalized);

  const tools = normalized.tools || [];
  // The title the app shows. A list post keeps its list title even when the
  // picker found a repo for one item: "22 NLP Techniques" was titled "spaCy"
  // (item 18 of 22). A repo the post PRINTS as a link is the exception - then
  // it is the subject. A single-subject post the picker abstained on stays
  // "Unidentified": those rejections are window titles and creator handles.
  // "Prints a repo link" only marks THE subject when the post prints one link:
  // a "10 GitHub repos" post prints all ten and was titled "searxng" (Oct 7).
  const onePrintedRepo = /slug printed/.test(subject.why || '') && printedGithubSlugs(ocrText).length <= 1;
  const displayTitle = (listPost && !onePrintedRepo
    ? listTitle(modelTechName, claimsData.tools, media.author) : null) ||
    subject.name || fallbackName ||
    (listPost ? listTitle(modelTechName, claimsData.tools, media.author) : null) ||
    cardTitle(modelTechName, claimsData.tools, cardResult) ||
    'Unidentified';

  // The card flow, side by side with the verdict above (the screen keeps the old verdict).
  // Dec 4: guardCardHeadline (card TRUE -> UNVERIFIED on any unsupported old claim) removed: it fired
  // on 23 of 97 train+dev reels; the hybrid already lets the old headline check add HYPE.
  // Hybrid (Nov 30): card facts decide bad verdicts, the old headline check can add HYPE. Logged only.
  // Dec 4 (step 3) hype rule, Dec 5 headline step A and catch question: all decided in decideVerdict
  // (card_verdict.js), which records every step in card.decision.
  if (cardResult) {
    const inputs = { cardV: cardResult.verdict, oldV: normalized.verdict, modelV: normalized.verdictModel, blockTrue: Boolean(cardResult.uncheckedOffer), checks: normalized.claimChecks, unchecked: uncheckedPromises(cardResult), cardType: cardResult.type, cardItems: cardResult.items, slogan: bySlogan ? unprovenSlogan(normalized.claimChecks, bySlogan.slogans) : null };
    let d = decideVerdict(inputs);
    // Catch question: a catch already on a read page that narrows a promise keeps the reel from a clean TRUE.
    // Dec 8: also on PARTIALLY_TRUE, so the user sees the catch (user: "PT with the right catch counts").
    // decideVerdict's catch rule only acts on TRUE, so a PARTIALLY_TRUE verdict is never changed by it.
    // Dec 16: 'old-hype' is a TRUE turned HYPE, so the catch question still runs (a catch makes it PARTIALLY_TRUE).
    // 'false-claim' stays HYPE, but keeps the catch question it had as TRUE / PARTIALLY_TRUE, so the catch is still shown.
    if (d.verdict === 'TRUE' || d.verdict === 'PARTIALLY_TRUE' || d.steps.some((s) => s.rule === 'old-hype' || (s.rule === 'false-claim' && ['TRUE', 'PARTIALLY_TRUE'].includes(s.from)))) {
      const names = [...new Set([...((claimsData.card && claimsData.card.items) || []).map((i) => i.name), claimsData.tech_name, ...subjectTools(claimsData).map((t) => t.name)].filter(Boolean))];
      const fc = await findCatches({ card: claimsData.card, checks: normalized.claimChecks, rows: [...evidence, ...cardLimitRows], names, ask: (m, acc) => askCard(apiKey, m, acc), official }).catch((e) => ({ catches: [], error: String(e.message || e) }));
      cardResult.catchCheck = { calls: fc.calls || 0, found: fc.catches.length, ...(fc.error ? { error: fc.error } : {}) };
      if (fc.catches.length) { cardResult.catches = fc.catches; d = decideVerdict({ ...inputs, catches: fc.catches }); }
    }
    cardResult.hybrid = d.verdict;
    cardResult.decision = d.steps;
    // Dec 9: the post's own small print, word for word (limitLines.js). Shown, never changes the verdict.
    const pl = postLimitLines([media.caption, transcript, ocrText].join(' | '));
    if (pl.length) cardResult.postLimits = pl;
    for (const s of d.steps) {
      if (s.rule === 'hype-outcome') cardResult.hype = s.why;
      if (s.rule === 'headline') cardResult.headline = s.why;
    }
  }
  if (cardResult) log('CARD', { verdict: cardResult.verdict, ms: cardResult.ms, items: (cardResult.items || []).map((i) => i.name + ': ' + i.verdict) });
  await noteCheckRequests();

  await logRun({
    timestamp: new Date().toISOString(),
    shortcode: (String(url).match(/(?:reel|p)\/([A-Za-z0-9_-]+)/) || [])[1] || url,
    url: String(url),
    verdict: normalized.verdict,
    verdictRaw,
    techName: report.tech_name || claimsData.tech_name || '',
    ocrChars: ocrText.length,
    speechChars: media.speechChars != null ? media.speechChars : '',
    captionChars: media.caption ? media.caption.length : '',
    toolsOut: tools.length,
    toolsVerified: tools.filter((t) => t.status === 'verified').length,
    toolsNotFound: tools.filter((t) => t.status === 'not_found').length,
    install: tools.map((t) => t.install).filter(Boolean).join(' ; '),
    structuredRows: structured.length,
    searchRows: searched.length,
    keptRows: kept.length,
    keptWithPageText: kept.filter((e) => (e.pagePreview || '').length > 0).length,
    evidenceRules: [...(normalized.__rules || []), ...(secondRound ? [secondRound] : [])].join(' ; '),
    claims: (normalized.claims || []).length,
    gotchas: (normalized.gotchas || []).length,
    durationMs: Date.now() - startedAt,
    error: '',
    // Everything below exists so a batch can be analysed from the CSV alone.
    // Three test sets were scored from counters, and every disease-level finding
    // - invented repos, a fork cited over a 389k-star original, a fact-check of
    // a window title - needed the report text, which no column carried.
    coverage: coverage ? coverage.seen + '/' + coverage.declared + ' slides' : '',
    confidence: normalized.confidence
      ? normalized.confidence.score + ' (' + (normalized.confidence.why.join('; ') || 'no penalties') + ')'
      : '',
    subjectName: subject.name || '',
    subjectWhy: subject.why || '',
    verifiersFired: (verified.fired || []).join(' ; '),
    stageMs: Object.keys(stage).map((k) => k + '=' + stage[k]).join(' '),
    mediaSource: media.mediaSource || '',
    mediaType: media.mediaType || '',
    extractVia: media.extractVia || '',
    slidesJson: media.slidesJson != null ? media.slidesJson : '',
    slidesDom: media.slidesDom != null ? media.slidesDom : '',
    imagesUsed: media.imagesUsed != null ? media.imagesUsed : '',
    ocrLens: media.ocrLens || '',
    sttStats: media.sttStats || '',
    candidates: media.candidates || '',
    claimsJson: JSON.stringify({
      tech_name: modelTechName,
      tech_name_after_picker: claimsData.tech_name,
      tools: claimsData.tools,
      claimed_features: claimsData.claimed_features,
      search_queries: queries,
    }),
    evidenceJson: JSON.stringify(
      kept.map((e) => ({
        t: e.title,
        u: e.url,
        p: (e.pagePreview || '').length,
      }))
    ),
    // The card rides inside reportJson too, so it reaches the Sheet without a script change.
    reportJson: JSON.stringify(cardResult ? { ...normalized, card: cardResult } : normalized),
    cardVerdict: cardResult ? cardResult.verdict + ' | hybrid ' + cardResult.hybrid : '',
    cardJson: cardResult ? JSON.stringify(cardResult).slice(0, 40000) : '',
    transcript,
    ocrText,
    caption: media.caption || '',
    author: media.author || '',
    postMode: money ? 'money' : news ? 'news' : 'tech',
    models: describeModelsUsed(),
    tokens: describeRunTokens(),
    search: searchHealth,
    title: displayTitle,
    fetchedRepos: fetchedRepoSlugs(evidence).join(' '),
  });
  trace('pipeline done ' + shortRef(url) + ' verdict=' + normalized.verdict +
    ' subject=' + (subject.name || 'none') + ' total=' + (Date.now() - startedAt) + 'ms');
  delete normalized.__rules;

  return {
    ...media,
    // The report shows this so the user can reopen the post.
    sourceUrl: media.sourceUrl || url,
    // An honest blank beats a confident wrong: two of five recorded runs named
    // a window title and a caption headline.
    // List posts get a title from the model's name or their items. A single-
    // subject post the picker abstained on stays "Unidentified": those
    // rejections are window titles and creator handles, which it must not print.
    // A list post keeps its list title even when the picker found a repo for
    // one item: "22 NLP Techniques" was titled "spaCy" (item 18 of 22). A repo
    // the post PRINTS as a link is the exception - then it is the subject.
    techName: displayTitle,
    subjectWhy: subject.why,
    // The verdict AFTER the evidence rules. This used to return the model's raw
    // verdict, so a run the rules downgraded TRUE -> PARTIALLY_TRUE still showed
    // TRUE on the badge and in the notification, while the CSV said PARTIALLY_TRUE.
    verdict: normalized.verdict,
    pricingModel: report.pricing_model || 'Unknown',
    githubUrl: report.github_url || null,
    factualReality: report.factual_reality || '',
    // Structured report for the UI. summaryMarkdown is kept only so older saved
    // reels and the chat context still render.
    report: normalized,
    // ResultScreen's badge reads this. Derived from the run, not self-rated.
    confidenceScore: normalized.confidence ? normalized.confidence.score : null,
    summaryMarkdown: report.summary_markdown || '',
    tools: normalizeTools(claimsData.tools),
    claims: claimsData.claimed_features || [],
    sources: evidence,
    // Card flow result (shown later by the card screen; the old verdict stays on screen for now).
    card: cardResult,
    searchNotice: exaNotice(searchHealth),
  };
  } catch (e) {
    await logRun({
      timestamp: new Date().toISOString(),
      shortcode: (String(url).match(/(?:reel|p)\/([A-Za-z0-9_-]+)/) || [])[1] || url,
      url: String(url),
      verdict: 'ERROR',
      transcript: seen.rawTranscript,
      ocrText: seen.ocrText,
      caption: seen.caption,
      author: seen.author,
      // Dec 16: with the top of the stack - "undefined is not a function" alone does not say where.
      error: (e.message || String(e)) + (e && e.stack ? ' | ' + String(e.stack).split('\n').slice(0, 8).join(' < ').replace(/\s+/g, ' ').slice(0, 900) : ''),
      durationMs: Date.now() - runStartedAt,
      models: describeModelsUsed(),
      tokens: describeRunTokens(),
    }).catch(() => {});
    throw e;
  } finally {
    clearRun(url);
  }
};

// Ask AI search (Nov 29). It used DuckDuckGo's result page only (titles, no page text), so the
// chat contradicted itself on the phone. Now: the app's own search (Exa first, then DuckDuckGo /
// Bing, with page text), top results with their source; DuckDuckGo's page only as a last resort.
const performQuickSearch = async (query) => {
  try {
    await loadExaKeyIntoNative().catch(() => {});
    const rows = (await TechFactChecker.gatherEvidence([query])) || [];
    const usable = rows.filter((r) => r && r.url && !SEARCH_PAGE.test(String(r.url))).slice(0, 4);
    if (usable.length) {
      return usable.map((r, i) => `[${i + 1}] ${r.title || ''} (${r.url})\n${String(r.pagePreview || r.snippet || '').replace(/\s+/g, ' ').slice(0, 450)}`)
        .join('\n\n').slice(0, 2200);
    }
  } catch (e) { /* fall back below */ }
  try {
    const { data } = await axios.get(
      'https://r.jina.ai/https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query),
      { timeout: 10000, headers: { Accept: 'text/plain' }, responseType: 'text' }
    );
    return String(data || '').slice(0, 1500);
  } catch (e) {
    return 'Search failed.';
  }
};

// The chat's view of the post. Short posts go in whole; long ones as the item
// and claim lists from the analysis plus the lines matching the question.
const STOPWORDS = new Set(('the and for are was were this that with what which who whom whose why how ' +
  'does did can could would should will about from into than then them they their there here have has ' +
  'had not but all any each list post tell show give mentioned mention said says say also other more ' +
  'tools tool items item used using use your you its it’s was it is').split(' '));
const CHAT_FULL_TEXT = 2500;
const CHAT_EXCERPT = 1800;
export const postExcerpt = (reel, question) => {
  const ocr = String(reel.ocrText || '');
  const names = [
    ...(reel.tools || []).map((t) => t && t.name),
    ...(((reel.report && reel.report.tools) || []).map((t) => t && t.name)),
    ...(((reel.report && reel.report.otherTools) || []).map((t) => t && t.name)),
  ].filter(Boolean);
  const items = [...new Set(names.map((n) => String(n).trim()))].join(', ');
  const claims = (reel.claims || []).map((c) => (typeof c === 'string' ? c : (c && c.claim) || '')).filter(Boolean).slice(0, 25).join(' | ');
  if (ocr.length <= CHAT_FULL_TEXT) return { full: true, text: ocr, items, claims, totalChars: ocr.length };
  const words = [...new Set((String(question || '').toLowerCase().match(/[a-z0-9][a-z0-9.+#-]{2,}/g) || [])
    .filter((w) => !STOPWORDS.has(w)))];
  const lines = ocr.split(/\s*\|\s*|\n/).map((l) => l.trim()).filter(Boolean);
  const picked = [];
  let size = 0;
  lines.forEach((line, i) => {
    if (size >= CHAT_EXCERPT || !words.some((w) => line.toLowerCase().includes(w))) return;
    // The matching line plus its neighbours: a heading's explanation is the next line.
    for (const j of [i - 1, i, i + 1]) {
      if (lines[j] && !picked.includes(j) && size < CHAT_EXCERPT) { picked.push(j); size += lines[j].length + 3; }
    }
  });
  const text = picked.sort((a, b) => a - b).map((j) => lines[j]).join(' | ');
  return { full: false, text, items, claims, totalChars: ocr.length };
};

// The question the report's "ASK AI" chip sends. Built by askToolQuestion so
// the chip and the chat cannot drift apart.
const VERIFY_TOOL_QUESTION = /^Verify the tool "(.+?)"(?: \(([\w.-]+\/[\w.-]+)\))?/i;
export const askToolQuestion = (tool) =>
  'Verify the tool "' + tool.name + '"' + (tool.repo ? ' (' + tool.repo + ')' : '') + ' mentioned in this post.' +
  (tool.description ? ' The post says: ' + tool.description : '');

export const chatWithAiApi = async (reel, userMessage, conversation = [], onSearchStart = null) => {
  const offline = await getOfflineMode();
  const apiKey = offline ? null : await getGroqApiKey();
  if (!offline && !apiKey) throw new Error('Add your Groq API key in Settings first.');
  // Every follow-up used to re-send the whole research file: the full evidence
  // array with each row's scraped page text, the entire transcript, and eight
  // untruncated chat turns. A five-word question therefore cost 6,648 tokens,
  // and with 4,694 already spent by the analysis that had just run it broke
  // Groq's 8,000-per-minute ceiling and stalled the chat for 25 seconds.
  //
  // The model does not need twenty-seven scraped pages to answer "what is
  // MCP?" - it needs the verdict, a short transcript, and a list of where the
  // evidence came from. If it genuinely needs more it can already ask for a
  // search through the SEARCH: contract below.
  const recentChat = conversation.slice(-6).map((message) =>
    (message.sender === 'user' ? 'User: ' : 'Assistant: ') + String(message.text || '').slice(0, 400)
  ).join('\n');
  const sourceList = (reel.sources || []).slice(0, 6).map(
    (e) => '- ' + String(e.title || '').slice(0, 80) + ' :: ' + (e.url || '')
  ).join('\n');
  const verdictLine = [
    reel.verdict ? 'Verdict: ' + shownVerdict(reel) : '',
    (reel.report && reel.report.factualReality) || reel.factualReality || '',
  ].filter(Boolean).join(' - ');
  // What the post contains, without sending all of it. A 13-slide carousel's
  // on-screen text was 19,700 characters; the chat used to get the first 1,200
  // and then, told to answer only from that, denied that NLTK was in the post -
  // it was on a later slide. Now it gets everything the analysis extracted from
  // the WHOLE post, plus the lines of the full text that match the question.
  const post = postExcerpt(reel, userMessage);
  const context = [
    'You are an expert AI and mobile engineer answering questions about one verified Instagram post.',
    'Tech: ' + (reel.techName || 'Unknown Technology'),
    'Transcript: ' + String(reel.rawTranscript || '').slice(0, 800),
    'Items the analysis found in the WHOLE post (every slide/frame): ' + (post.items || '(none)'),
    'Claims the post makes: ' + (post.claims || '(none)'),
    post.full
      ? 'Full on-screen text of the post: ' + (post.text || '(none)')
      : 'Parts of the on-screen text relevant to this question (the full text is ' + post.totalChars + ' characters, not all shown): ' + (post.text || '(no matching lines)'),
    'Verified fact-check: ' + verdictLine,
    'Sources consulted (titles and links only):' + (sourceList ? '\n' + sourceList : ' none'),
    'CRITICAL RULES:',
    // Oct 6: asked "what NLP techniques were present?" about a post whose 22
    // techniques sat on slides the app never read, the chat answered in 1.5 s
    // with an invented generic list of 24. It only had the cover text.
    '0. What the POST says or lists comes ONLY from the items, claims, transcript and on-screen text above - never from general knowledge. If something is not there and you were not given the full on-screen text, say you cannot find it in the parts of the post you have; never claim the post does not mention it.',
    '1. Answer in 1-2 short sentences maximum. Be concise. Only provide long detailed answers if the user explicitly uses words like "explain", "detail", or "elaborate".',
    '2. If the user asks a question about something you have 0 knowledge about and it is not covered above, you MUST output EXACTLY the phrase: SEARCH: [your search query here] and nothing else. The system will perform the search and give you the answer to summarize. You are given source titles and links, not their contents, so use this whenever the answer would need the text of one of those pages.',
  ].join('\n\n');
  
  if (offline) {
    if (!TechFactChecker) throw new Error('Native mobile module is unavailable.');
    const prompt =
      '<start_of_turn>user\n' + context + '\n\n' + recentChat +
      '\n\nCurrent question: ' + userMessage +
      '<end_of_turn>\n<start_of_turn>model\n';
    let res = await TechFactChecker.generateResponse(prompt);
    if (res.includes('SEARCH:')) {
      const match = res.match(/SEARCH:\s*(.+)/);
      if (match) {
        if (onSearchStart) onSearchStart();
        const query = match[1].trim();
        const searchResult = await performQuickSearch(query);
        const followUpPrompt = prompt + res + '<end_of_turn>\n<start_of_turn>user\nSearch Results:\n' + searchResult + '\nNow answer the user\'s question concisely.<end_of_turn>\n<start_of_turn>model\n';
        return TechFactChecker.generateResponse(followUpPrompt);
      }
    }
    return res;
  }

  const messages = [
    { role: 'system', content: context },
    { role: 'user', content: recentChat + '\n\nCurrent question: ' + userMessage },
  ];

  // "Ask AI" on a tool the report had no room to check (a "top 10 repos" post
  // gets 5-6 checked within the token budget). Fetch the evidence FIRST: left
  // to itself the model only searches when it decides it knows nothing, and a
  // repo name it half-remembers would be "verified" from memory.
  const verify = userMessage.match(VERIFY_TOOL_QUESTION);
  if (verify) {
    if (onSearchStart) onSearchStart();
    const name = verify[1];
    const repo = verify[2] || null;
    const parts = [];
    if (repo) {
      const page = await readPage('https://github.com/' + repo, 3000);
      parts.push('GitHub page github.com/' + repo + ':\n' +
        (page || '(could not be fetched - the repository may not exist or may be private)'));
    }
    parts.push('Web search for "' + (repo || name) + '":\n' +
      await performQuickSearch(repo ? repo + ' github' : name + ' github'));
    messages.push({
      role: 'user',
      content: 'Evidence fetched just now:\n' + parts.join('\n\n') +
        '\n\nUsing ONLY this evidence: does "' + name + '" exist, what does it actually do, and does that match what the post claims? ' +
        'If the evidence does not show it, say it could not be found - do not answer from memory. Keep it to 2-4 short sentences.',
    });
    return callGroq(apiKey, messages, { job: 'chat', temperature: 0.3 });
  }

  let res = await callGroq(apiKey, messages, { job: 'chat', temperature: 0.3 });
  if (res.includes('SEARCH:')) {
    const match = res.match(/SEARCH:\s*(.+)/);
    if (match) {
      if (onSearchStart) onSearchStart();
      const query = match[1].trim();
      const searchResult = await performQuickSearch(query);
      messages.push({ role: 'assistant', content: res });
      messages.push({ role: 'user', content: 'Search Results:\n' + searchResult + '\n\nNow answer the question concisely.' });
      return callGroq(apiKey, messages, { job: 'chat', temperature: 0.3 });
    }
  }
  return res;
};



