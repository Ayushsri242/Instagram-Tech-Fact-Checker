// Dec 9: a card value counts only if its own quote can carry THAT value (not just the field's topic).
// Why: the Dec 8 grounding audit graded every card value against its quote. Model-made values were 57%
// grounded: "open" from a sign-up button, "worldwide" from "students globally", "free to join" from a
// client's "Sign Up Free", the post's own promise quoted back as evidence. The old field checks (KIND,
// COST_WORDS) accept any quote on the topic. Patterns come from the TRAIN audit only; dev is the check.
// Measured offline before wiring in (grounding/guard_offline.cjs): see the comment at the call sites.
const flat = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9$₹ ]+/g, ' ').replace(/\s+/g, ' ').trim();

const BACKS = {
  // A status line, not a call to action ("Sign up today", "Get started").
  'open_now:open': /\baccept\w* (?:new )?(?:applica\w*|applicants|members|sign ?ups|contributors|freelancers|participants|testers|creators)|applications? (?:are |is )?(?:now )?open|(?:now|currently|actively) (?:hiring|recruiting|onboarding|accepting)|we(?:'re| are) hiring|hiring is (?:fully )?open|open (?:for|to) (?:applica|registration|new)|now open|(?:enrollment|registration) is open|open roles|apply now|join (?:the )?waitlist/i,
  'cost:free': /\bfree\b|no cost|\$0\b|at no charge|without (?:paying|charge)|costs? nothing|no (?:api )?keys? (?:needed|required)|needs? no (?:api )?keys?|without an api key/i,
  'cost_to_join:free': /\bfree\b|no (?:application |registration |joining |sign-?up |system access |membership )?(?:fees?|cost|charge)|\$0\b|never (?:ask you to )?(?:charge|pay)|(?:don'?t|do not|never) charge/i,
  'promise_catch:none': /\bfree\b|no (?:limit|cost|credit|charge|fee)|unlimited|included|at no/i,
  who_can_join: /countr|worldwide|global|anyone|anywhere|india|resid|\bage\b|\d{2}\s?\+|eligib|located|citizens?|students?|graduates?|open to|must be|at least|only available to|native|speakers?|who (?:should|can) apply|who is eligible|you must|must have\b|qualif/i, // Dec 12 (O2): eligibility headings
  pays_in: /paypal|bank|payoneer|wise|upi|cash|gift ?cards?|points|coins|vouchers?|direct deposit|transfer|check|cheque|crypto|usdt|stipend|salary/i,
};

// Dec 9: extraction fills defaults the post never said ("free to join", who_can_join "anyone",
// pays_in "cash", "Free (implied by 'Apply Now')"). Audit: 13 such values in 11 reels; the grader
// flagged 10, the other 3 checked by hand (word absent from caption, speech and screen text).
// A promise part carrying one of these words is dropped when the word is nowhere in the post.
// Tried and dropped: "all" as "anyone" and any "$" as cash (posts say "View all comments", "$10").
// Not caught: the word in unrelated screen text ("Best free movie" in a browser tab, "MIT validator").
const DEFAULT_WORDS = [/\bfree\b/, /\banyone\b|\beveryone\b/, /\bcash\b/, /\bglobal\b|\bworldwide\b/, /\bunlimited\b/, /\bmit\b/, /\bapache\b/];
const FILLER = /^(?:join|joining|apply|applying|start|use|using|sign|signup|with|from|for|all|users?|people|access|open|completely|totally|100)$/;
export const dropUnstatedPromises = (items, postText) => {
  const post = ' ' + flat(postText) + ' ';
  let dropped = 0;
  for (const item of items || []) {
    const p = item && item.promises;
    if (!p || typeof p !== 'object') continue;
    for (const f of Object.keys(p)) {
      if (typeof p[f] !== 'string') continue;
      const keep = p[f].split(/;\s*/).filter((part) => {
        const fp = flat(part);
        // Kept when its other words are the post's ("anyone with an account" <- "you just need an account").
        const rest = fp.split(' ').filter((w) => w.length >= 4 && !FILLER.test(w) && !DEFAULT_WORDS.some((re) => re.test(w)));
        const bad = /\bimplied\b/.test(fp)
          || (DEFAULT_WORDS.some((re) => re.test(fp) && !re.test(post)) && !rest.some((w) => post.includes(' ' + w)));
        if (bad) dropped += 1;
        return !bad;
      });
      if (keep.length) p[f] = keep.join('; '); else delete p[f];
    }
  }
  return dropped;
};

// The quote is the post's own promise repeated back (not a page).
export const echoesPost = (quote, postPromises) => {
  const q = flat(quote); const p = flat(postPromises);
  return q.length >= 6 && p.length > 0 && p.includes(q);
};

// true = the quote can carry this value. Fields/values without a pattern are not judged here.
export const backsValue = (field, value, quote, postPromises = '') => {
  if (echoesPost(quote, postPromises)) return false;
  const re = BACKS[field + ':' + value] || BACKS[field];
  return !re || re.test(String(quote || ''));
};
