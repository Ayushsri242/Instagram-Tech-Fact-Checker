// Dec 7 (fix 2): what kind of source a page is. Pure code, no model call.
// Stage audit (30 reels) + saved judge prompts (1433 "supported" answers): the official page was
// never among a claim's passages in 719, and the judge picked another site over a listed official
// passage in 343. Reel mirrors (urlebird) and blogs repeating the post counted as proof.

// Sites that re-host Instagram/TikTok posts: a copy of the reel, never evidence about it.
export const MIRROR_HOST = /(^|\.)(urlebird\.com|picuki\.com|imginn\.com|gramhir\.com|dumpor\.(?:com|io)|pixwox\.com|instagram\.com|tiktok\.com|threads\.net|snapinsta\.app|inflact\.com|storiesig\.info|tikwm\.com|greatfon\.com|picnob\.com|instanavigation\.com)$/i;
// Hosts that are never a product's own site, even when the name matches.
const NOT_OWN = /(^|\.)(trustpilot\.com|reddit\.com|duckduckgo\.com|bing\.com|google\.[a-z.]+|youtube\.com|facebook\.com|quora\.com|medium\.com|linkedin\.com|glassdoor\.[a-z.]+|indeed\.[a-z.]+|x\.com|twitter\.com|dev\.to|substack\.com|wikipedia\.org|producthunt\.com|hn\.algolia\.com|news\.ycombinator\.com)$/i;

const hostOf = (u) => String(u || '').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0];
const flat = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// Dec 10 (catch audit): hosting platforms are many people's sites. Extraction gave domain "huggingface.co"
// (5 reels), "gitlab.com", "getcleanly.vercel.app", "grapedjuice.github.io"; every page on that platform
// was then OFFICIAL - openai/whisper-large-v3 for Whistle, another user's LoRA repo for Moss (whose "only ...
// txtfusion" line became a catch). Repo hosts now work like GitHub (the repo path decides); on shared
// hosting the full subdomain is the site.
const REPO_HOST = /^(?:huggingface\.co|hf\.co|gitlab\.com)$/;
const TENANT_HOST = /\.(?:vercel\.app|netlify\.app|github\.io|gitlab\.io|pages\.dev|web\.app|firebaseapp\.com|notion\.site|replit\.app|streamlit\.app|onrender\.com|herokuapp\.com|glitch\.me|framer\.website|webflow\.io|wixsite\.com|carrd\.co)$/;
// Path of a repo page as owner/repo (Hugging Face "spaces/", "datasets/", "models/" prefixes dropped).
const repoPath = (path) => String(path || '').toLowerCase().replace(/^(?:spaces|datasets|models)\//, '');
const site = (h) => {
  if (TENANT_HOST.test(h)) return h;
  const p = h.split('.'); return p.length > 2 && !/^(co|com|org|ac|gov|net|edu)$/.test(p[p.length - 2]) ? p.slice(-2).join('.') : p.slice(-3).join('.');
};

// What counts as "own" for this post: the sites and repos the post or the claim reader name,
// and the names of the things the post is about.
// Dec 9: the poster's own site is never the product's. Reels watermarked "gittrend.io" or by
// @scholarshipscorner got domain_url = the poster's site, so a repo roundup / scholarship aggregator
// was marked OFFICIAL (audit: 11 weak-source answers in 3 reels).
export const officialSpec = ({ domains = [], repos = [], names = [], author = '' }) => {
  const who = flat(String(author || '').replace(/\.[a-z]{2,8}$/i, ''));
  const notWho = (k) => who.length < 4 || k !== who;
  // A repo-host domain with a path ("huggingface.co/Cactus-Compute/whistle") names a repo, not a site.
  const repoDomains = domains.map((d) => String(d || '').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, ''))
    .filter((d) => REPO_HOST.test(d.split('/')[0])).map((d) => repoPath(d.split('/').slice(1).join('/')));
  return {
    sites: [...new Set(domains.map(hostOf).filter((h) => /\.[a-z]{2,}$/.test(h) && !NOT_OWN.test(h) && !REPO_HOST.test(h)).map(site)
      .filter((s) => notWho(flat(s.split('.')[0]))))],
    repos: [...new Set([...repos, ...repoDomains].map((r) => String(r || '').toLowerCase().replace(/^https?:\/\/(?:github\.com|huggingface\.co|gitlab\.com)\//, '').split('/').slice(0, 2).join('/')).filter((r) => /^[\w.-]+\/[\w.-]+$/.test(r)))],
    names: [...new Set(names.map(flat).filter((k) => k.length >= 4 && notWho(k)))],
  };
};

export const sourceKind = (url, spec) => {
  const h = hostOf(url);
  if (!h) return 'other';
  if (MIRROR_HOST.test(h)) return 'mirror';
  const path = String(url || '').toLowerCase().replace(/^https?:\/\/[^/]+\//, '');
  // Dec 9: a LinkedIn post or article is anyone's repost, not evidence (the user's call). Audit: LinkedIn
  // passages backed final claims in 8/~50 train reels (17 /posts, 1 /pulse, 1 /feed URLs). Company pages
  // and job listings (/company, /jobs) stay as 'other'.
  if (/(^|\.)linkedin\.com$/.test(h) && /^(posts|pulse|feed)\//.test(path)) return 'repost';
  // Same for newsletter platforms anyone can publish on: 8 weak-source answers in 4 reels, 0 graded OK.
  // Tried and dropped: spotting listicles from passage text ("top 10", "14 platforms", "job alert") -
  // on 316 graded non-official "supported" answers it hit 19 weak and 19 good ones.
  if (/(^|\.)(beehiiv\.com|substack\.com)$/.test(h)) return 'repost';
  if (/^(github\.com|raw\.githubusercontent\.com)$/.test(h)) return spec.repos.some((r) => path.startsWith(r + '/') || path === r) ? 'official' : 'other';
  if (REPO_HOST.test(h)) {
    const rp = repoPath(path);
    if (spec.repos.some((r) => rp.startsWith(r + '/') || rp === r)) return 'official';
    // Or the repo's own name is the product's name ("Moss-image-nsfw-uncensored-lora-GGUF" for Moss-image-nsfw-uncensored-lora).
    const repo = flat(rp.split('/')[1] || '');
    return spec.names.some((k) => repo.length >= 4 && (repo === k || (repo.startsWith(k) && repo.length <= k.length + 6))) ? 'official' : 'other';
  }
  if (NOT_OWN.test(h)) return 'other';
  if (spec.sites.includes(site(h))) return 'official';
  // A host carrying the product's name ("opentrain.ai" for OpenTrain AI), as isOfficialRow does.
  const label = flat(site(h).split('.')[0]);
  return spec.names.some((k) => label.length >= 4 && (label === k || (k.startsWith(label) && label.length >= k.length - 2) || (label.startsWith(k) && label.length <= k.length + 3))) ? 'official' : 'other';
};

// A passage that mostly repeats the post (a blog or aggregator copying the reel or its caption)
// is the post again, not a check of it. Share of the passage's 5-word runs found in the post.
const shingles = (s, n = 5) => {
  const w = String(s || '').toLowerCase().replace(/[^a-z0-9$₹%]+/g, ' ').trim().split(' ').filter(Boolean);
  const out = new Set();
  for (let i = 0; i + n <= w.length; i++) out.add(w.slice(i, i + n).join(' '));
  return out;
};
export const postShingles = (postText) => shingles(postText);
export const echoShare = (text, postSh) => {
  const s = shingles(text);
  if (!s.size || !postSh || !postSh.size) return 0;
  let hit = 0;
  for (const x of s) if (postSh.has(x)) hit++;
  return hit / s.size;
};

// Claims about standing that only the maker's own pages state are the maker's claim, not a check:
// awards, rankings, speed-ups, adoption numbers ("Champion of Tencent ...", "16x lighter").
export const ACHIEVEMENT = /\b(?:won(?!['’])|wins|winner|champions?(?:hip)?|first prize|1st place|ranked|#\s?1\b|number one|top \d+|\d+(?:\.\d+)?\s?x\s+(?:faster|cheaper|better|lighter|smaller|less)|times (?:faster|cheaper|better)|beats?|outperforms?|used by|trusted by|\d[\d,.]*\s?k?\+?\s+(?:users|companies|developers|downloads|customers|teams))\b/i;
