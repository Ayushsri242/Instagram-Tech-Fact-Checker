// Dec 22: a tool named ONLY in a hashtag is not named by the post. A reel showing Freebuff ("Buffy", "Unlimited
// AI for all your life") carried #claude for reach; the reader took "Claude" and the app fact-checked Claude.
// Then the words on the screen decide: the product whose own page carries the post's slogan is the subject.
// Pure code; the caller does the one search. Fires on 2 of 305 saved reels: that one, and a money post (TaskBucks,
// where the hashtag was right), so it is used for single-tool tech posts only.
const key = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// OCR reads "AI" as "Al" and "A1".
const ocrKey = (s) => key(s).replace(/[l1]/g, 'i');
const wordsOf = (s) => String(s || '').toLowerCase().match(/[a-z0-9]+/g) || [];

const distance = (a, b) => {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
};

export const onlyInHashtag = (name, postText) => {
  const k = key(name), text = String(postText || '');
  if (k.length < 4) return false;
  const tags = text.match(/#[\w]+/g) || [];
  if (!tags.some((t) => key(t).includes(k))) return false;
  const body = text.replace(/#[\w]+/g, ' ').replace(/@[\w.]+/g, ' ');
  // Speech in another script may well say the name; code cannot tell.
  if (/[\u0900-\u0DFF\u0600-\u06FF\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/.test(body)) return false;
  if (key(body).includes(k)) return false;
  const w = wordsOf(body), have = new Set(w);
  const own = wordsOf(name).filter((x) => x.length >= 3);
  if (own.length > 1 && own.every((x) => have.has(x))) return false;
  // Misheard or misread ("cloud code" for Claude Code) still counts as named.
  const slack = k.length >= 6 ? 2 : 1;
  for (let i = 0; i < w.length; i++) {
    let run = '';
    for (let n = 0; n < 3 && i + n < w.length; n++) {
      run += w[i + n];
      if (Math.abs(run.length - k.length) <= slack && distance(run, k) <= slack) return false;
    }
  }
  return true;
};

// Up to 2 lines the post SHOWS (not its caption), in the reader's cleaned-up wording.
export const screenSlogans = (claimsData, ocrText, caption) => {
  const cap = ocrKey(caption), shown = new Set(wordsOf(ocrText).map(ocrKey));
  return ((claimsData && claimsData.claimed_features) || []).map((f) => String(f || '').replace(/["|]/g, ' ').trim()).filter((f) => {
    const w = wordsOf(f);
    return w.length >= 5 && w.length <= 12 && !cap.includes(ocrKey(f)) && w.every((x) => shown.has(ocrKey(x)));
  }).slice(0, 2);
};

// The product whose own home page (or repo page) carries a slogan word for word.
export const productBySlogan = (rows, slogans) => {
  const want = (slogans || []).map(ocrKey);
  const out = [];
  for (const r of rows || []) {
    const m = String((r && r.url) || '').match(/^https?:\/\/(?:www\.)?([^/?#]+)\/?([^?#]*)/i);
    if (!m) continue;
    const host = m[1].toLowerCase(), path = m[2].replace(/\/+$/, '');
    const repo = host === 'github.com' && /^[\w.-]+\/[\w.-]+$/.test(path) ? path : null;
    if (path && !repo) continue;
    const text = ocrKey([r.title, r.snippet, r.pagePreview].join(' '));
    const hits = want.filter((s) => text.includes(s)).length;
    if (!hits) continue;
    const label = repo ? repo.split('/')[1] : host.split('.').slice(-2)[0];
    const lead = String(r.title || '').split(/\s[-|–—·]\s|[:|]/)[0].trim();
    const name = !repo && lead && lead.length <= 40 && (key(lead).includes(key(label)) || key(label).includes(key(lead))) ? lead : label.charAt(0).toUpperCase() + label.slice(1);
    out.push({ name, domain: repo ? null : host, repo, hits });
  }
  return out.sort((a, b) => b.hits - a.hits)[0] || null;
};

// The slogan found the product, so it cannot also prove the claim made from it: "Unlimited AI for all your life"
// was "supported" by that very line on the home page, while the plans page says 30 hours a day. Cut from the pages.
export const withoutSlogans = (rows, slogans) => {
  const res = (slogans || []).map((s) => new RegExp(wordsOf(s).join('[^a-z0-9]+') + '[.!]?', 'gi'));
  const cut = (v) => (typeof v === 'string' ? res.reduce((x, re) => x.replace(re, ' '), v) : v);
  return (rows || []).map((r) => (r ? { ...r, title: cut(r.title), snippet: cut(r.snippet), pagePreview: cut(r.pagePreview) } : r));
};

// The line on screen is what the post promises. If the claim made from it was not confirmed, name it.
export const unprovenSlogan = (checks, slogans) => {
  const lines = (slogans || []).map((s) => [...new Set(wordsOf(s))]);
  const hit = (checks || []).find((c) => c && c.main && c.status === 'not_found'
    && lines.some((w) => { const own = new Set(wordsOf(c.claim)); return w.filter((x) => own.has(x)).length >= w.length / 2; }));
  return hit ? hit.claim : null;
};

// The same claims about the right tool. Every use of the old name came from the reader, not the post.
export const renameSubject = (claimsData, from, found) => {
  const to = found.name;
  const re = new RegExp('\\b' + String(from).replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&') + '\\b', 'gi');
  const walk = (v) => (typeof v === 'string' ? v.replace(re, to) : Array.isArray(v) ? v.map(walk)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v);
  const { search_queries: queries, ...rest } = claimsData;
  const out = walk(rest);
  const own = (t) => key(t && t.name) === key(to);
  const place = (t, dom) => (own(t) ? { ...t, github_repo: found.repo, [dom]: found.domain } : t);
  out.tools = (out.tools || []).map((t) => place(t, 'domain_url'));
  if (out.card && Array.isArray(out.card.items)) out.card = { ...out.card, items: out.card.items.map((t) => place(t, 'domain')) };
  out.tech_name = to;
  // Searches about the wrong tool would only bring its pages back.
  out.search_queries = (queries || []).filter((q) => !key(q).includes(key(from)));
  out.search_queries.unshift(`${to} pricing limits`, `${to} review`);
  return out;
};
