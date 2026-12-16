import AsyncStorage from '@react-native-async-storage/async-storage';
import { logRun } from './runlog';

// A check that throws is logged by api.js. A check that dies with the app (native crash, Android
// killed the process) never reaches that catch, so no row was written at all (Dec 16). Each running
// check leaves a note here and removes it when it ends; a note from before this start is a dead run.

const KEY = '@tfc_running_checks';
const LOADED_AT = Date.now();
let chain = Promise.resolve();
const update = (fn) => {
  chain = chain.then(async () => {
    const runs = JSON.parse((await AsyncStorage.getItem(KEY)) || '{}');
    fn(runs);
    await AsyncStorage.setItem(KEY, JSON.stringify(runs));
  }).catch(() => {});
  return chain;
};

export const markRun = (url, startedAt, step) => update((runs) => { runs[url] = { startedAt, step, at: Date.now() }; });
export const clearRun = (url) => update((runs) => { delete runs[url]; });

export const reportDeadRuns = async () => {
  const dead = [];
  await update((runs) => {
    for (const [url, r] of Object.entries(runs)) {
      if (r.startedAt < LOADED_AT) { dead.push([url, r]); delete runs[url]; }
    }
  });
  // One at a time: each row is a read-modify-write of the same send queue.
  for (const [url, r] of dead) {
    await logRun({
      timestamp: new Date(r.startedAt).toISOString(),
      shortcode: (String(url).match(/(?:reel|p)\/([A-Za-z0-9_-]+)/) || [])[1] || url,
      url: String(url),
      verdict: 'ERROR',
      error: 'the app closed or crashed during this check (last step: ' + r.step + ')',
      durationMs: r.at - r.startedAt,
    });
  }
};
