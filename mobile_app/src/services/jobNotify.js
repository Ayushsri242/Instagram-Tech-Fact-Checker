import { NativeModules, AppState } from 'react-native';
import { addUnseenResult, saveReelResult } from './storage';
import { friendlyError, canRetry } from './errors';
import { trace } from './trace';
import { shownVerdict } from './verdicts';
import { jobStarted, jobEnded, setLastFailure } from './jobState';

// Notifications for an analysis, shared by the paste flow and doomscroll mode.
//
// A user who pastes a link does not wait sixty seconds on a spinner: they switch
// apps or lock the phone. The analysis must keep running (AnalysisService holds
// the process alive while it does), and when it finishes the user has to be told
// - otherwise the result sits in a screen nobody is looking at.
//
// Both entry points go through here so they cannot drift apart. Doomscroll mode
// once had notifications and the paste flow had none; this is that gap closing.

const { TechFactChecker } = NativeModules;

const call = (name, ...args) => {
  try {
    const fn = TechFactChecker && TechFactChecker[name];
    return fn ? Promise.resolve(fn(...args)).catch(() => false) : Promise.resolve(false);
  } catch (e) {
    return Promise.resolve(false);
  }
};

// The user is looking at the screen the result lands on. A notification then is
// noise, and a Home banner would announce something they already read.
const userIsWatching = () => AppState.currentState === 'active';

const analysingText = (waiting) =>
  'Analysing reel' + (waiting > 0 ? ' · ' + waiting + ' more waiting' : '') + ' - you can leave the app';

export const beginAnalysis = (ref = '', waiting = 0) => {
  trace('analysis begin ' + ref + ' appState=' + AppState.currentState);
  jobStarted(ref);
  return call('startAnalysisService', analysingText(waiting));
};

// The ongoing notification follows the bubble queue. Restarting the service
// with a new message only updates its notification, so these are cheap. The
// notification used to say only "Analysing reel", and disappeared between
// reels while more were still queued.
export const noteQueueGrew = (waiting) => call('startAnalysisService', analysingText(waiting));
export const noteQueueWaiting = (waiting, startsAt) =>
  call('startAnalysisService',
    waiting + ' reel' + (waiting > 1 ? 's' : '') + ' waiting - next starts at ' +
    new Date(startsAt).toTimeString().slice(0, 5));

export const finishAnalysis = async (result, { alwaysNotify = false } = {}) => {
  jobEnded();
  await call('stopAnalysisService');
  if (!result || !result.reelId) {
    trace('analysis finished with no reelId - nothing to notify');
    return;
  }
  const watching = userIsWatching();
  trace('analysis done reelId=' + result.reelId + ' verdict=' + result.verdict +
    ' appState=' + AppState.currentState + ' notify=' + (alwaysNotify || !watching));
  if (alwaysNotify || !watching) {
    await addUnseenResult(result);
    const verdict = String(shownVerdict(result) || 'UNKNOWN').replace('_', ' ');
    const subject = result.techName && result.techName !== 'Unidentified' ? ' - ' + result.techName : '';
    await call(
      'showNotificationWithLink',
      result.notTech ? 'Not a tech post' : 'Verdict ready: ' + verdict,
      result.notTech ? 'Assay checks tech and side-hustle posts - no verdict given' : 'Tap to read the fact check' + subject,
      'techfactchecker://result/' + result.reelId
    );
  }
};

// The raw message goes to the flow log; the user gets one plain sentence, on
// Home, in History (so the reel is not lost) and in the notification.
export const failAnalysis = async (message, url = null) => {
  trace('analysis failed: ' + String(message || '').slice(0, 120));
  const reason = friendlyError(message);
  const code = (String(url || '').match(/(?:reel|p)\/([A-Za-z0-9_-]+)/) || [])[1] || null;
  jobEnded();
  // url: the Home strip's Retry button runs the same link again.
  setLastFailure({ ref: code, reason, at: Date.now(), url: url || null, retry: !!url && canRetry(message) });
  if (url) {
    await saveReelResult({
      reelId: 'failed-' + (code || 'link') + '-' + Date.now(),
      url,
      verdict: 'FAILED',
      // Dec 18: the link is the row's name (History showed 9 rows all called "Couldn't check this reel").
      techName: code ? 'instagram.com/reel/' + code : url,
      title: code ? 'instagram.com/reel/' + code : url,
      factualReality: reason,
      failReason: reason,
      failed: true,
      createdAt: new Date().toISOString(),
    });
  }
  await call('stopAnalysisService');
  if (!userIsWatching()) {
    await call('showNotification', "Couldn't check this reel", reason);
  }
};

// Dec 18: once Groq's daily limit is used up, every reel still waiting would fail one after another
// (9 in 4 minutes). They are saved as not checked instead, with one notification, ready for
// "Retry all failed" when the limit frees up or a new key is added.
export const skipWaiting = async (urls, reason) => {
  for (const url of urls || []) {
    const code = (String(url || '').match(/(?:reel|p)\/([A-Za-z0-9_-]+)/) || [])[1] || null;
    await saveReelResult({
      reelId: 'failed-' + (code || 'link') + '-' + Date.now(),
      url,
      verdict: 'FAILED',
      techName: code ? 'instagram.com/reel/' + code : url,
      title: code ? 'instagram.com/reel/' + code : url,
      factualReality: reason,
      failReason: reason,
      failed: true,
      createdAt: new Date().toISOString(),
    });
  }
  if ((urls || []).length) {
    await call('showNotification', urls.length + ' waiting reel' + (urls.length > 1 ? 's' : '') + ' not checked', reason);
  }
};
