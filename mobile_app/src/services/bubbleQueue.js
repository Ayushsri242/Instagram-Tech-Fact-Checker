import { DeviceEventEmitter, NativeModules } from 'react-native';
import { analyzeReelApi, sleep, nextRunWaitMs, searchCooldownMs } from './api';
import { saveReelResult, removeFailedFor } from './storage';
import { beginAnalysis, finishAnalysis, failAnalysis, noteQueueGrew, noteQueueWaiting, skipWaiting } from './jobNotify';
import { trace, shortRef } from './trace';
import { setJobsWaiting, setNextStart } from './jobState';
import { reportDeadRuns } from './crashLog';

const { TechFactChecker } = NativeModules;

// The doomscroll bubble's queue.
//
// It used to live in App's useEffect, so it existed only while the app's
// screen did. Leaving the app (Back, or swiping it from recents) unmounted the
// screen and removed the listener, while the JS engine kept running - so on
// Oct 8 bubble taps reached native ("module: reel link received") and then
// went nowhere: the bubble stayed orange until the app was reopened. Here it
// is started once per JS engine, independent of any screen.

const queue = [];
let isProcessing = false;
let pausedUntil = 0; // set while waiting between reels
let started = false;
let current = null; // the link running now (Retry all must not queue it again)

const processQueue = async () => {
  if (isProcessing || queue.length === 0) {
    if (queue.length) trace('doomscroll: ' + queue.length + ' waiting - ' + (pausedUntil ? 'paused between reels' : 'a reel is running'));
    return;
  }
  isProcessing = true;

  const url = queue.shift();
  current = url;
  setJobsWaiting(queue.length, queue.map(shortRef));
  setNextStart(null);
  const startedAt = Date.now();
  trace('doomscroll: start ' + shortRef(url) + ', ' + queue.length + ' still waiting' +
    (queue.length ? ' (' + queue.map(shortRef).join(', ') + ')' : ''));

  let hadError = false;
  try {
    // Bubble turns cyan/blue while processing.
    TechFactChecker.setBubbleColor('#00E5FF');
    // Same keep-alive and notifications as the paste flow, so the two entry
    // points cannot drift apart again.
    beginAnalysis(shortRef(url), queue.length);
    const result = await analyzeReelApi(url);
    await saveReelResult(result);
    // Doomscroll runs while the user is inside another app by definition, so
    // always notify - even if this app happens to be in front.
    await finishAnalysis(result, { alwaysNotify: true });
    trace('doomscroll: done ' + shortRef(url) + ' verdict=' + result.verdict + ' in ' + Math.round((Date.now() - startedAt) / 1000) + 's');
  } catch (e) {
    hadError = true;
    trace('doomscroll: FAILED ' + shortRef(url) + ' after ' + Math.round((Date.now() - startedAt) / 1000) + 's - ' + String(e && e.message).slice(0, 120));
    await failAnalysis(e && e.message, url);
    // Dec 18: a used-up DAILY limit fails every reel after it too; save the waiting ones as not
    // checked at once instead of running each into the same wall.
    if (/tokens per day|\bTPD\b|requests per day|\bRPD\b/i.test(String(e && e.message)) && queue.length) {
      const left = queue.splice(0, queue.length);
      setJobsWaiting(0, []);
      trace('doomscroll: daily limit - ' + left.length + ' waiting reels saved as not checked');
      await skipWaiting(left, 'Not checked: the Groq daily limit was used up. Tap "Retry all failed" when it frees up or after adding a new key.');
    }
  } finally {
    // Dec 18: one row per reel - older failed entries for this reel go (a retry, or the same reel again).
    await removeFailedFor(url, startedAt);
    TechFactChecker.setBubbleColor('#00E5FF');
  }

  // Pause before the next reel only as long as Groq's budgets need (not after a
  // failure). Home counts the pause down and the notification says what waits.
  if (!hadError && queue.length) {
    // Also back off when the last run's web searches hit a bot check.
    const waitMs = Math.max(nextRunWaitMs(), searchCooldownMs());
    const startsAt = Date.now() + waitMs;
    trace('doomscroll: pause ' + Math.round(waitMs / 1000) + 's, next ' + shortRef(queue[0]) +
      ' starts at ' + new Date(startsAt).toTimeString().slice(0, 8) + ', ' + queue.length + ' waiting');
    if (waitMs > 0) {
      pausedUntil = startsAt;
      setNextStart(startsAt);
      noteQueueWaiting(queue.length, startsAt);
      await sleep(waitMs);
      pausedUntil = 0;
    }
  }
  isProcessing = false;
  current = null;
  processQueue();
};

const onReel = (url) => {
  // If the bubble logged a copy and this line is missing, JS was not listening.
  trace('doomscroll: JS received reel ' + shortRef(url) + ', queue now ' + (queue.length + 1));
  // Tell native it arrived; unconfirmed links are re-delivered at start-up.
  if (TechFactChecker.ackReel) TechFactChecker.ackReel(url);
  enqueue(url);
};

// Dec 18: "Retry all failed" (History and Home) puts the saved links in the same queue.
export const queueReels = (urls) => {
  if (!TechFactChecker) return 0;
  let added = 0;
  for (const url of urls || []) if (!queue.includes(url) && url !== current) { enqueue(url); added++; }
  return added;
};

const enqueue = (url) => {
  TechFactChecker.setBubbleColor('#00E5FF'); // blue at once, so the user can queue the next reel
  // A saved link and a live tap of the same reel can both arrive at start-up.
  if (queue.includes(url)) return;
  queue.push(url);
  setJobsWaiting(queue.length, queue.map(shortRef));
  // A reel already running: the notification gains "N more waiting".
  if (isProcessing) {
    if (pausedUntil) noteQueueWaiting(queue.length, pausedUntil);
    else noteQueueGrew(queue.length);
  }
  processQueue();
};

// Links the bubble saved while no JS was listening (app not running yet).
export const takePendingReels = () => {
  if (!TechFactChecker || !TechFactChecker.takePendingReels) return;
  TechFactChecker.takePendingReels().then((urls) => {
    (urls || []).forEach((url) => {
      trace('doomscroll: picked up saved link ' + shortRef(url) + ' on start');
      onReel(url);
    });
  }).catch(() => {});
};

// The background task (BubbleTaskService) keeps the app alive until this
// resolves: the saved link has had time to arrive and nothing is queued or running.
export const waitUntilIdle = async () => {
  await sleep(5000);
  while (isProcessing || queue.length) await sleep(2000);
};

// Once per JS engine; calling it again (App remounting) does nothing.
export const startBubbleQueue = () => {
  if (started || !TechFactChecker) return;
  started = true;
  reportDeadRuns();
  DeviceEventEmitter.addListener('ON_REEL_COPIED', onReel);
  takePendingReels();
};
