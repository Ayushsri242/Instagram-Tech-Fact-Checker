// Is a judge's quote really in a passage? (Dec 7, fix 3 step 1)
// Judge exam: 21 of 70 wrong answers were RIGHT answers our old exact-substring
// check threw away - mostly quotes that join two real pieces with "...", a few
// with small spacing/punctuation differences from the page reader.
// Now: each "..." piece is checked on its own; a piece matches exactly (case and
// punctuation ignored) or, if it has 4+ content words, when 85% of them sit in
// one short window of the passage AND every number in it is there exactly
// (so "29.4 MB" never matches "28.4 MB"). Same idea as inText for gotchas.
const words = (s) => String(s || '').toLowerCase()
  .replace(/(\d),(?=\d{3}\b)/g, '$1')         // 27,729 = 27729
  .replace(/(\d)\.(\d)/g, '$1_$2')            // keep 28.4 as one token
  .replace(/[^a-z0-9_$₹%]+/g, ' ').trim().split(' ').filter(Boolean);
const isNum = (w) => /\d/.test(w);

const pieceIn = (q, t, flat) => {
  if (flat.includes(' ' + q.join(' ') + ' ')) return true;
  const content = [...new Set(q.filter((w) => w.length >= 3 || isNum(w)))];
  if (content.length < 4) return false;
  const nums = content.filter(isNum);
  const need = Math.ceil(content.length * 0.85);
  for (let i = 0; i < t.length; i++) {
    if (!content.includes(t[i])) continue;
    const win = new Set(t.slice(i, i + q.length + 4));
    if (nums.every((n) => win.has(n)) && content.filter((w) => win.has(w)).length >= need) return true;
  }
  return false;
};

// Fix 3 step 2 (Dec 7): a "supported" answer must carry every number the claim
// states. Judge exam: 888 vs "Access Control 1,494", 28.4 MB vs "29.4 MB",
// "up to $80" vs "$6-$100/hr" (3 reels).
// Fires only when the quote states numbers of its own and none fits a claim
// number: a quote with no number ("four hours", "weights on Hugging Face")
// is left to the judge. Not counted: numbers inside names/versions (THX-02,
// v1.1, M1). A claim number fits when equal; within 5% (user rule)
// (27.4k vs 27729); or when the claim states a floor (100+, 100s, over/at
// least 100) and the quote number is at least that.
const MULT = { k: 1e3, thousand: 1e3, m: 1e6, million: 1e6, b: 1e9, billion: 1e9 };
const numbers = (s) => {
  const out = [];
  const re = /(over|more than|at least|above)?\s*(?<![\w.-])(\d+(?:,\d{3})*(?:\.\d+)?)(?![\w.-]*\d)[\s-]*(k|m|b|thousand|million|billion)?\b(\+|s\b)?/gi;
  let m;
  while ((m = re.exec(String(s || '')))) {
    const unit = m[3] && MULT[m[3].toLowerCase()];
    out.push({ n: Number(m[2].replace(/,/g, '')) * (unit || 1), round: !!unit, floor: !!(m[1] || m[4]) });
  }
  return out;
};
export const numbersAgree = (claim, quote) => {
  const q = numbers(quote).map((x) => x.n);
  if (!q.length) return true;
  // Dec 7: user rule - a near miss is not a miss (28.4 MB vs 29.4 MB): 5% for every number.
  return numbers(claim).every((c) => q.some((n) => Math.abs(n - c.n) <= c.n * 0.05 || (c.floor && n >= c.n)));
};
// Tried and dropped (Dec 7): capping "..." pieces in a supported quote. Fixed
// one reel only (8 site names stitched); the 2-piece stitches cannot be told
// apart from real ones.

export const quoteInPassage =(quote, text) => {
  const pieces = String(quote || '').split(/\.{3}|…/).map(words).filter((p) => p.length);
  // Every piece must be real. Short pieces ("27729 stars", "Six months") must
  // match exactly; only 4+ content-word pieces get the 85% window.
  if (!pieces.length) return false;
  const t = words(text);
  const flat = ' ' + t.join(' ') + ' ';
  return pieces.every((p) => pieceIn(p, t, flat));
};
