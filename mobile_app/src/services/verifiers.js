import axios from 'axios';

// Claim router.
//
// Search is for FINDING things. Structured APIs are for VERIFYING them, and a
// price list cannot hallucinate. Every failure logged in TEST_LOG.md where the
// app invented a spec ("4x H100", "still incurs usage fees", "requires API key
// handling") was a question with an authoritative, keyless answer that nobody
// asked for.
//
// Rules, not a model: routing costs under a millisecond and adds no API call.
// Using an LLM to route would give back the latency this is meant to save.
//
// Every source here is free and needs no API key, which is the whole point of
// the project. Anything unrecognised still goes to DuckDuckGo.

const TIMEOUT = 6000;

// Nov 25: optional GitHub token from Settings (the app loads it at the start of
// each check). With it GitHub allows 5,000 lookups an hour instead of 60.
let ghToken = '';
export const setGithubToken = (t) => { ghToken = String(t || '').trim(); };
const ghHeaders = () => ({ Accept: 'application/vnd.github+json', ...(ghToken ? { Authorization: 'Bearer ' + ghToken } : {}) });
// An expired or wrong token makes GitHub refuse every call (401): drop it for
// this run and ask again without it, rather than lose all GitHub rows.
const ghGet = (url, cfg = {}) => axios.get(url, { ...cfg, headers: ghHeaders() }).catch((e) => {
  if (!ghToken || !e.response || e.response.status !== 401) throw e;
  ghToken = '';
  return axios.get(url, { ...cfg, headers: ghHeaders() });
});

const row = (title, url, snippet, pagePreview) => ({
  title,
  url,
  snippet: String(snippet || '').slice(0, 300),
  pagePreview: String(pagePreview || '').slice(0, 600),
});

// ---------------------------------------------------------------- PyPI

// The app once reported "pip install nanobot" as correct by luck. PyPI's
// `nanobot` is an unrelated robot-navigation library; the real package is
// `nanobot-ai`. One lookup makes that certain instead of lucky.
const checkPypi = async (pkg) => {
  const name = String(pkg).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{1,60}$/.test(name)) return [];
  try {
    const { data } = await axios.get(`https://pypi.org/pypi/${name}/json`, { timeout: TIMEOUT });
    const i = data.info || {};
    return [row(
      `PyPI - ${i.name || name}`,
      `https://pypi.org/project/${name}/`,
      `Version ${i.version} | ${i.summary || 'no summary'}`,
      `PyPI package "${i.name || name}" exists. Version ${i.version}. Summary: ${i.summary || 'none'}. ` +
        `Home page: ${i.home_page || i.project_url || 'none'}. License: ${i.license || 'unstated'}.`
    )];
  } catch (e) {
    if (e.response && e.response.status === 404) {
      // A confirmed absence is evidence too - and it is the evidence that
      // catches a fabricated install command.
      return [row(
        `PyPI - ${name} NOT FOUND`,
        `https://pypi.org/project/${name}/`,
        'No package with this name exists on PyPI.',
        `VERIFIED ABSENT: PyPI has no package named "${name}". An install command using this name is wrong.`
      )];
    }
    return [];
  }
};

// ---------------------------------------------------------------- npm

const checkNpm = async (pkg) => {
  const name = String(pkg).trim().toLowerCase();
  if (!/^(@[a-z0-9-][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]{1,60}$/.test(name)) return [];
  try {
    const { data } = await axios.get(`https://registry.npmjs.org/${encodeURIComponent(name)}`, { timeout: TIMEOUT });
    const latest = (data['dist-tags'] || {}).latest;
    const v = (data.versions || {})[latest] || {};
    return [row(
      `npm - ${data.name || name}`,
      `https://www.npmjs.com/package/${name}`,
      `Version ${latest} | ${v.description || 'no description'}`,
      `npm package "${data.name || name}" exists. Latest ${latest}. ${v.description || ''} License: ${v.license || 'unstated'}.`
    )];
  } catch (e) {
    if (e.response && e.response.status === 404) {
      return [row(
        `npm - ${name} NOT FOUND`,
        `https://www.npmjs.com/package/${name}`,
        'No package with this name exists on npm.',
        `VERIFIED ABSENT: npm has no package named "${name}".`
      )];
    }
    return [];
  }
};

// ---------------------------------------------------------------- OpenRouter

// The authoritative price list for hosted models. This is exactly what settled
// case 3: the reel claimed "1 million tokens, free", the app said you need 4x
// H100, and the truth was that the :free variant is 1M and the paid one is
// 262144 - a contradiction visible in the reel's own screenshot.
let modelCatalogue = null;
const loadModels = async () => {
  if (modelCatalogue) return modelCatalogue;
  try {
    const { data } = await axios.get('https://openrouter.ai/api/v1/models', { timeout: TIMEOUT });
    modelCatalogue = data.data || [];
  } catch (e) {
    modelCatalogue = [];
  }
  return modelCatalogue;
};

const checkModel = async (term) => {
  const needle = String(term).trim().toLowerCase().replace(/\s+/g, '-');
  if (needle.length < 4) return [];
  const models = await loadModels();
  const hits = models.filter((m) => String(m.id).toLowerCase().includes(needle)).slice(0, 6);
  if (!hits.length) return [];

  const lines = hits.map((m) => {
    const p = m.pricing || {};
    const free = String(p.prompt) === '0' && String(p.completion) === '0';
    return `${m.id}: context ${m.context_length} tokens, ${free ? 'FREE ($0 in / $0 out)' : `prompt $${p.prompt}/tok, completion $${p.completion}/tok`}`;
  });
  return [row(
    `OpenRouter catalogue - ${term}`,
    'https://openrouter.ai/models',
    lines[0],
    `Authoritative pricing and context limits from OpenRouter:\n${lines.join('\n')}`
  )];
};

// ---------------------------------------------------------------- HuggingFace

const checkHuggingFace = async (term) => {
  const q = String(term).trim();
  if (q.length < 4) return [];
  try {
    const { data } = await axios.get('https://huggingface.co/api/models', {
      params: { search: q, limit: 4, sort: 'downloads', direction: -1 },
      timeout: TIMEOUT,
    });
    if (!Array.isArray(data) || !data.length) return [];
    const lines = data.map((m) => `${m.id} (${m.downloads || 0} downloads, ${m.likes || 0} likes)`);
    return [row(
      `HuggingFace - ${q}`,
      `https://huggingface.co/models?search=${encodeURIComponent(q)}`,
      lines[0],
      `Models on HuggingFace matching "${q}":\n${lines.join('\n')}`
    )];
  } catch (e) {
    return [];
  }
};

// ---------------------------------------------------------------- Hacker News

// The fake-detector for news-shaped claims ("X launched", "Y is giving away
// free tokens"). A real launch has dated discussion; an invented one has none.
// No API key, and results carry timestamps and point counts.
const checkNews = async (term) => {
  const q = String(term).trim();
  if (q.length < 4) return [];
  try {
    const { data } = await axios.get('https://hn.algolia.com/api/v1/search', {
      params: { query: q, tags: 'story', hitsPerPage: 5 },
      timeout: TIMEOUT,
    });
    const hits = (data.hits || []).filter((h) => h.title);
    if (!hits.length) {
      return [row(
        `Hacker News - no discussion of "${q}"`,
        `https://hn.algolia.com/?q=${encodeURIComponent(q)}`,
        'No Hacker News stories mention this.',
        `NO COVERAGE: Hacker News has no stories about "${q}". A genuine launch of this kind is normally discussed there; treat the claim as unconfirmed.`
      )];
    }
    const lines = hits.map((h) => `${h.title} (${h.points || 0} points, ${String(h.created_at).slice(0, 10)})`);
    return [row(
      `Hacker News - ${q}`,
      `https://hn.algolia.com/?q=${encodeURIComponent(q)}`,
      lines[0],
      `Hacker News coverage of "${q}":\n${lines.join('\n')}`
    )];
  } catch (e) {
    return [];
  }
};

// ---------------------------------------------------------------- GitHub name

// A tool named in a post without a slug ("Clawdbot") is invisible to every
// check that starts from owner/repo. GitHub's search API resolves the bare name,
// and its redirect handling resolves renames - which is the whole Clawdbot ->
// OpenClaw miss that survived five test cases.
// Follows GitHub's own redirect on the vanity slug "name/name".
//
// This is the only thing that resolves a RENAME. Search matches repository
// names, and a rename changes the name - searching "clawdbot" returns forks and
// language ports, never openclaw. But api.github.com/repos/clawdbot/clawdbot
// 301s to openclaw/openclaw (389k stars), which is the single fact the app
// missed in every one of the five recorded test cases.
const checkGitHubRename = async (name) => {
  const bare = String(name).trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
  if (bare.length < 4) return [];
  const slug = `${bare}/${bare}`;
  try {
    const { data } = await ghGet(`https://api.github.com/repos/${slug}`, {
      headers: ghHeaders(),
      timeout: TIMEOUT,
    });
    const actual = data.full_name || slug;
    if (actual.toLowerCase() === slug.toLowerCase()) return [];
    return [row(
      `GitHub - ${name} is now ${actual}`,
      `https://github.com/${actual}`,
      `RENAMED: ${slug} redirects to ${actual} (${data.stargazers_count} stars).`,
      `RENAME CONFIRMED: the project "${name}" now lives at ${actual}, with ` +
        `${data.stargazers_count} stars. ${data.description || ''} ` +
        `Treat "${name}" and "${actual}" as the same project.`
    )];
  } catch (e) {
    return [];
  }
};

const checkGitHubName = async (name) => {
  const q = String(name).trim();
  if (q.length < 3 || /\s/.test(q) === false && q.length > 40) return [];
  try {
    const { data } = await ghGet('https://api.github.com/search/repositories', {
      params: { q: `${q} in:name`, sort: 'stars', order: 'desc', per_page: 3 },
      headers: ghHeaders(),
      timeout: TIMEOUT,
    });
    const items = data.items || [];
    if (!items.length) {
      return [row(
        `GitHub - no repo named "${q}"`,
        `https://github.com/search?q=${encodeURIComponent(q)}`,
        'GitHub search returns no repository with this name.',
        `NO REPO: GitHub has no repository named "${q}". If the post presents it as an open-source tool, that is unsupported.`
      )];
    }
    const lines = items.map((r) => {
      const renamed = r.full_name.toLowerCase().includes(q.toLowerCase()) ? '' : ' (name differs - possible rename)';
      return `${r.full_name} - ${r.stargazers_count} stars${renamed} - ${r.description || 'no description'}`;
    });
    return [row(
      `GitHub search - ${q}`,
      items[0].html_url,
      lines[0],
      `Repositories matching "${q}", most-starred first:\n${lines.join('\n')}`
    )];
  } catch (e) {
    // 403 here means the 60/hour budget is spent. Silence is correct - never let
    // "could not check" become "does not exist".
    return [];
  }
};

// Nov 28 (card step 2): raw GitHub facts for the Tool card. null = not found / not checked.
export const githubLookup = async (slug) => {
  const gh = { timeout: TIMEOUT };
  try {
    const { data } = await ghGet(`https://api.github.com/repos/${slug}`, gh);
    if (!data || !data.full_name) return null;
    const full = data.full_name;
    const [release, readme] = await Promise.all([
      ghGet(`https://api.github.com/repos/${full}/releases/latest`, gh).then((r) => r.data).catch(() => null),
      axios.get(`https://raw.githubusercontent.com/${full}/HEAD/README.md`, { timeout: TIMEOUT, responseType: 'text' })
        .then((r) => String(r.data || '')).catch(() => ''),
    ]);
    // GitHub reports AGPL with extra terms, FSL, BSL and "sustainable use" as NOASSERTION: read the file.
    let licenseText = '';
    if (data.license && data.license.spdx_id === 'NOASSERTION') {
      licenseText = await ghGet(`https://api.github.com/repos/${full}/license`, gh)
        .then((r) => (r.data && r.data.download_url ? axios.get(r.data.download_url, { timeout: TIMEOUT, responseType: 'text' }) : null))
        .then((r) => (r ? String(r.data || '').slice(0, 6000) : '')).catch(() => '');
    }
    return { data, release, readme, licenseText };
  } catch (e) {
    return null;
  }
};
// Nov 28: a Hugging Face model by name - the exact-name match only (a re-upload elsewhere is not it).
export const hfLookup = async (name) => {
  const k = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (k.length < 4) return null;
  try {
    const { data } = await axios.get('https://huggingface.co/api/models', { params: { search: String(name).trim(), limit: 10, sort: 'downloads', direction: -1 }, timeout: TIMEOUT });
    const hit = (Array.isArray(data) ? data : []).find((m) => String(m.id || '').split('/').pop().toLowerCase().replace(/[^a-z0-9]/g, '') === k);
    if (!hit) return null;
    return await hfById(hit.id, hit);
  } catch (e) {
    return null;
  }
};
// Dec 14: a Hugging Face model by its exact id (owner/model), for a page the main flow already fetched.
export const hfById = async (id, fallback = null) => {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(id || ''))) return null;
  try {
    const [info, readme] = await Promise.all([
      axios.get(`https://huggingface.co/api/models/${id}`, { timeout: TIMEOUT }).then((r) => r.data).catch(() => fallback),
      axios.get(`https://huggingface.co/${id}/raw/main/README.md`, { timeout: TIMEOUT, responseType: 'text' }).then((r) => String(r.data || '')).catch(() => ''),
    ]);
    // No model facts (the lookup failed): not found, never an empty model with "no license".
    if (!info || !info.id) return null;
    return { info, readme };
  } catch (e) {
    return null;
  }
};

// Most-starred repos whose NAME matches; [] when none or not checked.
export const githubSearch = async (name) => {
  try {
    const { data } = await ghGet('https://api.github.com/search/repositories', {
      params: { q: `${String(name).trim()} in:name`, sort: 'stars', order: 'desc', per_page: 5 }, timeout: TIMEOUT,
    });
    return (data && data.items) || [];
  } catch (e) {
    return [];
  }
};

// ---------------------------------------------------------------- Jina Reader

// Free, keyless page-to-text proxy.
//
// Half the evidence in every recorded run came back with pageChars=0: GitHub,
// DeepWiki, nanobot.wiki and most doc sites render client-side, so Jsoup saw an
// empty shell. The model was then reasoning from two-line search snippets while
// the answer sat unread on the page. r.jina.ai returns clean text for those.
export const readPage = async (url, maxChars = 8000) => {
  try {
    const { data } = await axios.get(`https://r.jina.ai/${url}`, {
      timeout: 8000,
      headers: { Accept: 'text/plain' },
      responseType: 'text',
    });
    const text = String(data || '')
      .replace(/\s+/g, ' ')
      .trim();
    return text.length > 80 ? text.slice(0, maxChars) : '';
  } catch (e) {
    return '';
  }
};

// ---------------------------------------------- links the post itself prints
//
// Oct 26: the post printed github.com/orange-3dv-team/mocha (a CVPR 2026
// repo, 972 stars) and apply.headlinema.com (a live internship page), the
// search engine returned neither, and both posts were called MISLEADING
// because "the repo cannot be found". A link on the post is opened directly.
//
// Only positive rows come back. A 404 or a dead host is NOT reported as "link
// is dead": OCR misreads slugs and paths, and a misread must never become FAKE.
const OWN_PAGE_CHARS = 2500;

// Nov 25: facts for "open source", "free download", "made by X" straight from
// GitHub - license, owner, fork, archived, latest release - at the START of
// the page text: the judge hides the snippet when a page has text, so the old
// "REPO EXISTS" snippet never reached it on repos with a README.
const repoFacts = (data, release) => {
  const full = data.full_name;
  const lic = data.license && data.license.spdx_id;
  return `GitHub facts for ${full}: owner ${data.owner && data.owner.login}` +
    (lic && lic !== 'NOASSERTION' ? `, license ${lic}` : lic ? ', license listed as other (see the repo)' : ', no license file found (the code is public; reuse terms not stated)') +
    (data.fork ? `, a fork of ${(data.parent && data.parent.full_name) || 'another repo'}` : ', not a fork') +
    (data.archived ? ', ARCHIVED (read-only, no longer maintained)' : '') +
    `, ${data.stargazers_count} stars` +
    (release ? `, latest release ${release.tag_name} (${String(release.published_at || '').slice(0, 10)})` : ', no releases') +
    `, last push ${String(data.pushed_at || '').slice(0, 10)}.` +
    (data.homepage ? ` Homepage ${data.homepage}.` : '') +
    (data.description ? ` About: ${data.description}` : '');
};

// `printed`: the post shows this link. Otherwise the slug came from the claim
// reader, which can be wrong, so only a repo that exists gives a row (as before).
export const checkPrintedRepo = async (slug, printed = true) => {
  const gh = { headers: ghHeaders(), timeout: TIMEOUT };
  try {
    const { data } = await ghGet(`https://api.github.com/repos/${slug}`, gh);
    if (!data || !data.full_name) return []; // a 404 body is not a repo
    const full = data.full_name;
    const [release, readme] = await Promise.all([
      ghGet(`https://api.github.com/repos/${full}/releases/latest`, gh).then((r) => r.data).catch(() => null),
      axios.get(`https://raw.githubusercontent.com/${full}/HEAD/README.md`, { timeout: TIMEOUT, responseType: 'text' })
        .then((r) => String(r.data || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).catch(() => ''),
    ]);
    const facts = repoFacts({ ...data, full_name: full }, release);
    return [{
      ...row(
        `GitHub - ${full}` + (printed ? ' (the repo the post prints)' : ''),
        `https://github.com/${full}`,
        facts
      ),
      // The post's own link is the best evidence there is; keep more of it.
      pagePreview: (facts + ' README: ' + readme).slice(0, OWN_PAGE_CHARS),
      // Dec 8 (fix B): the whole README, only for limitLinesFirst (api.js), which drops it.
      fullText: readme,
    }];
  } catch (e) {
    return [];
  }
};

export const checkPrintedSite = async (url) => {
  const host = (String(url).match(/^https?:\/\/([^/?#]+)/i) || [])[1] || url;
  const origin = 'https://' + host;
  // The printed path first, then the site's front page: an OCR'd path is
  // often cut short ("software-engineering-internesc").
  for (const target of url === origin ? [origin] : [url, origin]) {
    const text = await readPage(target, 4000);
    // The reader returns its own page for a 404 ("Warning: Target URL
    // returned error 404"), which is not the site's content.
    if (text && !/Target URL returned error \d+/i.test(text)) {
      return [{ ...row(`${host} - the page the post links to`, target, text.slice(0, 300)), pagePreview: text.slice(0, OWN_PAGE_CHARS) }];
    }
  }
  // The reader got nothing. A site that answers 401/403/429 exists and blocks
  // readers (oxaam.com answers 403 to every bot) - that is not "not found".
  try {
    const res = await axios.get(origin, { timeout: TIMEOUT, validateStatus: () => true, responseType: 'text' });
    if ([401, 403, 429, 503].includes(res.status)) {
      return [row(
        `${host} - BLOCKED (the site exists but refused to be read)`,
        origin,
        `SITE BLOCKED: ${host}, which the post prints, answered HTTP ${res.status} to the reader. The site exists; its content could not be read.`,
        ''
      )];
    }
  } catch (e) { /* unreachable or misread: say nothing */ }
  return [];
};

/**
 * Fills page text for rows that came back empty, best few only.
 *
 * Bounded deliberately: this is a network call per row, and the token budget
 * only shows the model 12 rows anyway.
 */
// Hosts the reader cannot read: Reddit answers 403 "blocked by network
// security" even through r.jina.ai (tested Oct 6), Glassdoor and the social
// sites need a login. Asking for them only burned the few page reads there are.
const UNREADABLE_HOSTS = /(^|\.)(reddit\.com|redditmedia\.com|glassdoor\.[a-z.]+|facebook\.com|instagram\.com|linkedin\.com|x\.com|twitter\.com|quora\.com)$/i;
const isReadable = (url) => {
  try {
    return !UNREADABLE_HOSTS.test(new URL(url).hostname);
  } catch (e) {
    return false;
  }
};

export const fillMissingPageText = async (rows, limit = 4) => {
  const targets = [];
  for (const r of rows) {
    if (targets.length >= limit) break;
    if (!(r.pagePreview || '').length && r.url && isReadable(r.url)) targets.push(r);
  }
  if (!targets.length) return rows;
  // Dec 8 (fix B): read the whole page once; the model still gets the first 8,000 chars as before,
  // the rest is kept only for limitLinesFirst (api.js), which drops it.
  const texts = await Promise.all(targets.map((r) => readPage(r.url, 80000)));
  let filled = 0;
  targets.forEach((r, i) => {
    if (texts[i]) { r.pagePreview = texts[i].slice(0, 8000); if (texts[i].length > 8000) r.fullText = texts[i]; filled += 1; }
  });
  console.log(`Jina Reader filled ${filled}/${targets.length} empty pages.`);
  return rows;
};

// ------------------------------------------------- technique and pricing

// Search what people say ABOUT a technique, not whether the technique exists.
//
// The agent's own ground truth was wrong on one reel because it reasoned from
// silence: no Hacker News thread, therefore fabricated. Querying the claim
// instead returned the real picture - Claude Code has TWO limits, a local
// conversation-length one that deleting log files genuinely helps, and a
// server-side usage quota that it does not touch. The reel conflated them. That
// is misapplication, not invention, and only a search of the claim reveals it.
// A platform's Trustpilot page, read for real. Its search result alone is a
// title ("GoTranscript | Read Customer Service Reviews") with no content, which
// is all the model had on the first side-hustle runs. Trustpilot is readable
// through the reader and its page states the score and recent reviews.
export const checkTrustpilot = async (url, platform, opts = {}) => {
  const text = await readPage(url, 5000);
  if (!text) return [];
  // Nov 29: Trustpilot now puts the score in the title ("rated "Average" with 3.4 / 5 on Trustpilot").
  const score = (text.match(/TrustScore\s*([0-9.]+)\s*out of 5/i) || text.match(/with\s+([0-9.]+)\s*\/\s*5\s+on Trustpilot/i) || [])[1] || null;
  const count = (text.match(/(\d[\d,.]*k?)\s+(?:total\s+)?reviews/i) || text.match(/Reviews\s+(\d[\d,.]*k?)/i) || [])[1] || null;
  // Oct 26: oxaam.com's page says "This company's rating is unavailable due
  // to a breach of our guidelines" - the most telling line on it, and the
  // judge never saw it.
  const warned = /rating is unavailable due to a breach|breach of our guidelines/i.test(text);
  // A guessed address (strict) may be Trustpilot's "not found" page: keep it
  // only when it carries a score or the warning.
  if (opts.strict && !score && !warned) return [];
  const summary = 'Trustpilot TrustScore ' + (score || 'unknown') + ' out of 5' +
    (count ? ' from ' + count + ' reviews' : '') +
    (warned ? '. TRUSTPILOT WARNING: the rating was removed because the company breached Trustpilot guidelines (for example fake or incentivised reviews)' : '');
  return [row(
    'Trustpilot - ' + platform + (score ? ' (' + score + '/5)' : ''),
    url,
    summary,
    'USER REVIEWS FOR ' + String(platform).toUpperCase() + ': ' + summary + '. Review text: ' + text.slice(0, 3500)
  )];
};

export const checkTechnique = async (claim, subject) => {
  const text = String(claim || '').trim();
  if (text.length < 12) return [];
  const q = `${subject ? subject + ' ' : ''}${text} does it work`.slice(0, 160);
  try {
    const { data } = await axios.get(
      'https://r.jina.ai/https://html.duckduckgo.com/html/?q=' + encodeURIComponent(q),
      { timeout: 15000, headers: { Accept: 'text/plain' }, responseType: 'text' }
    );
    // Jina returns markdown links; the headings are the result titles.
    const titles = [...String(data || '').matchAll(/^##\s+\[([^\]]+)\]/gm)]
      .map((m) => m[1].trim())
      .filter((t) => t.length > 12)
      .slice(0, 6);
    if (!titles.length) return [];
    return [row(
      `What people say about: ${text.slice(0, 50)}`,
      'https://duckduckgo.com/?q=' + encodeURIComponent(q),
      titles[0],
      `Search results discussing this claim:${String.fromCharCode(10)}${titles.join(String.fromCharCode(10))}`
    )];
  } catch (e) {
    return [];
  }
};

// Pricing pages are where "free" goes to die.
//
// A reel titled "FREE HOSTING - 100% REAL" was scored PARTIALLY_TRUE because the
// host was never examined: its plan is Rs 95/month *billed triennially*, about
// Rs 3,420 up front. Billing cadence is the catch, and it is only ever on the
// pricing page.
const BILLING_TRAP = /(billed|billing)\s*(triennially|annually|yearly|every\s+\d+\s+years?|up ?front|in advance)|paid\s+(annually|yearly|up ?front|in advance)|\d+\s*-?\s*(year|yr)\s+(term|contract|commitment)|first (year|month) only|introductory price/i;

export const checkPricing = async (evidence, subject, ocrText = '') => {
  const out = [];

  // Look in the post's own screenshots first. On the "FREE HOSTING - 100% REAL"
  // reel the words "Billed triennially, renews at same price" sat in the OCR the
  // whole time and the model read past them. Fetching the pricing page does not
  // help either: Hostomy injects the billing cadence with JS, so the fetched
  // text carries the price with no term attached.
  const inOcr = String(ocrText || '').match(BILLING_TRAP);
  if (inOcr) {
    out.push(row(
      'Billing terms shown in the post itself',
      '',
      `The post's own screenshot says "${inOcr[0]}".`,
      `PRICING CATCH, VISIBLE IN THE POST: the screenshot reads "${inOcr[0]}". ` +
        'A monthly figure quoted under this cadence is not a monthly commitment, ' +
        'and any claim that the service is free must be weighed against it.'
    ));
  }

  const candidates = (evidence || [])
    .filter((r) => /pricing|plans?|billing|buy|checkout|hosting/i.test(`${r.url || ''} ${r.title || ''}`))
    .slice(0, 2);
  for (const c of candidates) {
    const text = await readPage(c.url, 2500);
    if (!text) continue;
    const hit = text.match(BILLING_TRAP);
    if (hit) {
      out.push(row(
        `Pricing terms - ${subject || c.title}`,
        c.url,
        `Billing catch found: "${hit[0]}"`,
        `PRICING CATCH on ${c.url}: the page says "${hit[0]}".`
      ));
    }
  }
  return out;
};

// ---------------------------------------------------------------- the router

// Platforms a tool integrates with, not products under test.
const PLATFORMS = new Set([
  'telegram', 'whatsapp', 'slack', 'discord', 'signal', 'messenger', 'instagram',
  'twitter', 'x', 'facebook', 'youtube', 'github', 'gitlab', 'google', 'apple',
  'microsoft', 'openai', 'anthropic', 'nvidia', 'meta', 'amazon', 'aws', 'azure',
  'python', 'javascript', 'typescript', 'docker', 'linux', 'windows', 'macos',
]);

const MODEL_HINT = /\b(model|llm|flash|pro|lite|mini|turbo|instruct|nemotron|gemini|gpt|claude|llama|qwen|mistral|deepseek)\b/i;
const PRICING_HINT = /\b(free|pricing|price|cost|token|context|window|unlimited|credits?|subscription)\b/i;
const NEWS_HINT = /\b(launch|launched|release[ds]?|announce[ds]?|unveil|acquire[ds]?|shut ?down|deprecat|partners?hip|giving away|gives away)\b/i;

/**
 * Runs every verifier whose pattern matches, in parallel.
 *
 * Returns evidence rows in the same shape gatherEvidence produces, so nothing
 * downstream needs to know these came from an API rather than a search.
 */
export const runVerifiers = async (claimsData, transcript = '', ocrText = '', evidence = [], opts = {}) => {
  const tech = String((claimsData && claimsData.tech_name) || '').trim();
  const tools = (claimsData && claimsData.tools) || [];
  const claims = (claimsData && claimsData.claimed_features) || [];
  const haystack = [transcript, ocrText, claims.join(' '), tools.map((t) => t.claim || '').join(' ')].join(' ');

  const jobs = [];
  const seen = new Set();
  const once = (key, fn) => {
    if (seen.has(key)) return;
    seen.add(key);
    jobs.push(fn().catch(() => []));
  };

  // Links the post prints, opened directly (see checkPrintedRepo).
  const printedLower = (opts.printedRepos || []).map((x) => x.toLowerCase());
  for (const slug of (opts.printedRepos || []).slice(0, 3)) {
    once(`ghrepo:${slug.toLowerCase()}`, () => checkPrintedRepo(slug));
  }
  // Nov 25: repos the claim reader named for the post's main tools get the same
  // facts (they had no GitHub lookup at all). Not for money posts, never for
  // tools only mentioned in passing; 3 repos at most in all.
  if (!opts.money) {
    const named = tools
      .filter((t) => t && String(t.role || '').toLowerCase() !== 'mention')
      .map((t) => String(t.github_repo || '').trim())
      .filter((r) => /^[\w.-]+\/[\w.-]+$/.test(r) && !printedLower.includes(r.toLowerCase()));
    for (const slug of named.slice(0, Math.max(0, 3 - printedLower.length))) {
      once(`ghrepo:${slug.toLowerCase()}`, () => checkPrintedRepo(slug, false));
    }
  }
  for (const site of (opts.printedSites || []).slice(0, 3)) {
    once(`site:${site}`, () => checkPrintedSite(site));
  }

  // A site the post prints, reviewed on Trustpilot: read the page, not just
  // its search title (tech posts; money posts read theirs below).
  if (!opts.money) {
    // The address is predictable, so open it rather than hope a search finds it.
    if (opts.reviewSite) {
      once('trustpilot:' + opts.reviewSite, () =>
        checkTrustpilot('https://www.trustpilot.com/review/' + opts.reviewSite, opts.reviewSite, { strict: true }));
    }
    const hosts = (opts.printedSites || []).map((u) => (u.split('/')[2] || '').replace(/^www\./, ''));
    for (const r of evidence || []) {
      const m = String(r.url || '').match(/trustpilot\.com\/review\/(?:www\.)?([^/?#]+)/i);
      if (m && hosts.includes(m[1].toLowerCase())) once('trustpilot:' + m[1], () => checkTrustpilot(r.url, m[1]));
    }
  }

  // Money / side-hustle posts (opts.money): the platforms are websites, not
  // code, so PyPI, Hugging Face, GitHub-name and Hacker News lookups only
  // returned noise - "GitHub search - GoTranscript" (a stranger's repo) took a
  // seat the model reads and even became the report's title. What answers an
  // earnings claim is what users report: Trustpilot pages (readable) and
  // searches about the specific pay claim.
  if (opts.money) {
    const done = new Set();
    for (const r of evidence || []) {
      const m = String(r.url || '').match(/trustpilot\.com\/review\/([^/?#]+)/i);
      if (!m || done.has(m[1]) || done.size >= 4) continue;
      done.add(m[1]);
      const platform = (tools.find((t) => m[1].toLowerCase().includes(String(t.name || '').toLowerCase().replace(/[^a-z0-9]/g, ''))) || {}).name || m[1];
      once('trustpilot:' + m[1], () => checkTrustpilot(r.url, platform));
    }
    for (const c of claims.slice(0, 4)) {
      once(`tech:${c.slice(0, 30)}`, () => checkTechnique(c, tech));
    }
    const fired = [...seen];
    const results = await Promise.all(jobs);
    return { rows: results.flat().filter(Boolean), fired };
  }

  // Packages named by the model, plus any install command spelled out anywhere.
  for (const tool of tools) {
    const cmd = String(tool.pip_command || '');
    const pip = cmd.match(/pip\s+install\s+(?:-{1,2}[\w-]+\s+)*([a-z0-9][a-z0-9._-]*)/i);
    if (pip) once(`pypi:${pip[1]}`, () => checkPypi(pip[1]));
  }
  for (const m of haystack.matchAll(/pip\s+install\s+(?:-{1,2}[\w-]+\s+)*([a-z0-9][a-z0-9._-]*)/gi)) {
    once(`pypi:${m[1]}`, () => checkPypi(m[1]));
  }
  for (const m of haystack.matchAll(/npm\s+i(?:nstall)?\s+(@?[a-z0-9][a-z0-9@/._-]*)/gi)) {
    once(`npm:${m[1]}`, () => checkNpm(m[1]));
  }
  // A bare tech name is worth a PyPI probe too - that is how "nanobot" vs
  // "nanobot-ai" gets settled rather than guessed.
  if (tech && /^[a-z0-9][a-z0-9._-]{2,40}$/i.test(tech)) {
    once(`pypi:${tech}`, () => checkPypi(tech.toLowerCase()));
  }

  const modelish = MODEL_HINT.test(haystack) || MODEL_HINT.test(tech);
  const pricingish = PRICING_HINT.test(haystack);
  if (tech && modelish) {
    once(`or:${tech}`, () => checkModel(tech));
    once(`hf:${tech}`, () => checkHuggingFace(tech));
  }
  // A pricing claim about a named model is the case the catalogue answers best.
  if (tech && pricingish && !modelish) {
    once(`or:${tech}`, () => checkModel(tech));
  }
  if (tech && NEWS_HINT.test(haystack)) {
    once(`hn:${tech}`, () => checkNews(tech));
  }

  // Tools named without a repo. These are the ones that later get invented,
  // denied, or matched to a fork - but chase only a couple.
  //
  // Firing on every extracted name flooded the evidence: "Telegram", "WhatsApp",
  // "ZArchitecture" and "Data Science Pipeline" each pulled a Hacker News row,
  // taking 5 of the 12 slots the model actually reads, and returning 2020-era
  // Belarus and Facebook stories with nothing to do with the post.
  let chased = 0;
  for (const tool of tools) {
    if (chased >= 2) break;
    const hasRepo = tool.github_repo && tool.github_repo !== 'null';
    const name = String(tool.name || '').trim();
    // A platform the tool integrates WITH is not what is being checked, and a
    // generic phrase ("Data Science Pipeline") is not a product name.
    if (hasRepo || name.length < 3 || PLATFORMS.has(name.toLowerCase())) continue;
    if (name.split(/\s+/).length > 2) continue;
    chased += 1;
    once(`ghname:${name}`, () => checkGitHubName(name));
    once(`ghrename:${name}`, () => checkGitHubRename(name));
    once(`hn:${name}`, () => checkNews(name));
  }

  // Claims that describe an action or a price are not answered by any registry.
  // The first half of this was written against one case - a "delete the log
  // file to reset your limit" reel - and it only ever recognised that shape.
  // Two later sets were built to exercise this check with earnings posts ("make
  // $100 a day with a laptop", "get paid to train AI") and it fired on neither,
  // because a money claim contains none of those verbs. Searching what people
  // say about a method is exactly what those posts need: the pay rate is the
  // claim, and no registry answers it.
  const TECHNIQUE_HINT = /\b(delete|remove|reset|bypass|unlock|trick|hack|disable|edit|patch|unlimited|forever|no limit|earn|earning|income|get paid|pays? (?:you|around|up to)?|per hour|per day|an hour|a day|side hustle|work from home|withdraw|payout|legit)\b/i;
  const PRICE_HINT = /\b(free|price|pricing|cost|month|monthly|plan|subscription|rupees|\$|Rs)\b/i;
  for (const c of claims.slice(0, 4)) {
    if (TECHNIQUE_HINT.test(c)) once(`tech:${c.slice(0, 30)}`, () => checkTechnique(c, tech));
  }
  if (claims.some((c) => PRICE_HINT.test(c)) || PRICE_HINT.test(haystack)) {
    once('pricing', () => checkPricing(evidence, tech, ocrText));
  }

  // Which routers fired is a fact about the run, not about the evidence, and it
  // is the only way to tell "the pricing check ran and found nothing" from "the
  // pricing check never ran". checkTechnique and checkPricing were both shipped
  // untested on a device; without this, a clean CSV row cannot distinguish them
  // working from them never being reached.
  const fired = [...seen];
  if (!jobs.length) return { rows: [], fired };
  const results = await Promise.all(jobs);
  return { rows: results.flat().filter(Boolean), fired };
};

export const __test = { checkPypi, checkModel, checkNews, checkGitHubName, checkGitHubRename, MODEL_HINT, PRICING_HINT, NEWS_HINT };
