import { getFailedLinks, getApiLimits } from './storage';
import { usageSummary, keyTagOf } from './api';
import { getGroqApiKey } from './secrets';
import { queueReels } from './bubbleQueue';

// Dec 18: "Retry all failed" on History and Home. The links go into the bubble queue (one at a
// time, keeps running when the user leaves the app); each old failed row goes when its retry ends.
// Checked against what is left today first, so a used-up day does not fail them all again.
export const retryAllFailed = async () => {
  const urls = await getFailedLinks();
  if (!urls.length) return { queued: 0, message: 'Nothing to retry.' };
  const key = await getGroqApiKey();
  if (!key) return { queued: 0, message: 'Add your Groq key in Settings first.' };
  const sum = usageSummary(await getApiLimits(), keyTagOf(key));
  if (sum && !sum.counting && sum.checksLeft < 1) {
    return { queued: 0, message: 'No checks left today on this key. Add a new key in Settings, or wait: the limit frees up gradually over 24 h.' };
  }
  const n = queueReels(urls);
  if (!n) return { queued: 0, message: 'These reels are already in the queue.' };
  const some = sum && !sum.counting && sum.checksLeft < urls.length
    ? ' About ' + sum.checksLeft + ' can run today; the rest are kept for later.' : '';
  return { queued: n, message: n + ' reel' + (n === 1 ? '' : 's') + ' queued. They run one by one; you can leave the app.' + some };
};
