import React, { useState, useEffect } from 'react';
import { View, Text, TextInput, StyleSheet, TouchableOpacity, SafeAreaView, NativeModules, ScrollView, Share, Alert, Switch } from 'react-native';
import * as FileSystem from 'expo-file-system';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { colors } from '../theme/colors';
import { deleteGroqApiKey, getGroqApiKey, saveGroqApiKey, restoreGroqKeyFromBackup, getExaApiKey, saveExaApiKey, deleteExaApiKey, getTavilyApiKey, saveTavilyApiKey, deleteTavilyApiKey, getGithubToken, saveGithubToken, deleteGithubToken } from '../services/secrets';
import { readRunLog, readOldRunLog, clearRunLog, RUN_LOG_PATH } from '../services/runlog';
import { checkForUpdates, currentVersion } from '../services/updater';
import { getShareLogs, setShareLogs } from '../services/remoteLog';
import { clearAllHistory } from '../services/storage';
import { WHATS_NEW } from '../services/whatsNew';
import WhatsNewModal from '../components/WhatsNewModal';

// Dec 16: a key is checked by asking the service, not by its format (Exa changed its format and valid keys were refused).
const KEY_CHECKS = {
  Groq: (key) => ['https://api.groq.com/openai/v1/models', { headers: { Authorization: 'Bearer ' + key } }],
  Exa: (key) => ['https://api.exa.ai/search', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': key }, body: JSON.stringify({ query: 'exa search', numResults: 1 }) }],
  // Dec 21: Tavily's usage page answers 200 for a good key and spends no credit.
  Tavily: (key) => ['https://api.tavily.com/usage', { headers: { Authorization: 'Bearer ' + key } }],
};
const checkKey = async (service, key) => {
  if (/\s/.test(key)) return 'rejected';
  const [url, options] = KEY_CHECKS[service](key);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  try {
    const { status } = await fetch(url, { ...options, signal: ctl.signal });
    if (status >= 200 && status < 300) return 'ok';
    if (status === 401 || status === 403) return 'rejected';
    if (status === 402 || status === 429) return 'limited';
    return 'unknown';
  } catch (e) {
    return 'unknown';
  } finally {
    clearTimeout(timer);
  }
};
// Asked only when a check got no clear answer: is it the phone's internet, or the service?
const hasInternet = async () => {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 6000);
  try {
    await fetch('https://www.google.com/generate_204', { signal: ctl.signal });
    return true;
  } catch (e) {
    return false;
  } finally {
    clearTimeout(timer);
  }
};
// True if the key should be saved; tells the user what happened.
const shouldSaveKey = async (service, key) => {
  const r = await checkKey(service, key);
  if (r === 'ok') { Alert.alert('Key works', service + ' accepted this key. Saved.'); return true; }
  if (r === 'limited') { Alert.alert('Key saved', service + ' knows this key, but it is out of credits or rate limited right now.'); return true; }
  if (r === 'rejected') { Alert.alert(service + ' rejected this key', 'Check that you copied the whole key, and that it is a ' + service + ' key.'); return false; }
  const online = await hasInternet();
  return new Promise((resolve) => Alert.alert(
    online ? service + ' is not responding' : 'No internet connection',
    (online ? 'Your internet is working, but ' + service + ' did not answer properly. It may be down for a bit.' : 'Connect to the internet and try again.') + ' We could not check whether this key is right.',
    [{ text: 'Cancel', style: 'cancel', onPress: () => resolve(false) }, { text: 'Save anyway', onPress: () => resolve(true) }],
    { cancelable: true, onDismiss: () => resolve(false) },
  ));
};

export default function SettingsScreen({ navigation }) {
  const [groqApiKey, setGroqApiKey] = useState('');
  const [hasGroqApiKey, setHasGroqApiKey] = useState(false);
  const [exaKey, setExaKey] = useState('');
  const [hasExaKey, setHasExaKey] = useState(false);
  useEffect(() => { getExaApiKey().then((k) => { setHasExaKey(Boolean(k)); setExaKey(k || ''); }).catch(() => {}); }, []);
  const saveExa = async () => {
    const key = exaKey.trim();
    if (!key || !(await shouldSaveKey('Exa', key))) return;
    await saveExaApiKey(key);
    setHasExaKey(true);
  };
  const removeExa = async () => { await deleteExaApiKey(); setHasExaKey(false); setExaKey(''); };
  // Dec 21: Tavily, the backup search when Exa fails or runs out.
  const [tavilyKey, setTavilyKey] = useState('');
  const [hasTavilyKey, setHasTavilyKey] = useState(false);
  useEffect(() => { getTavilyApiKey().then((k) => { setHasTavilyKey(Boolean(k)); setTavilyKey(k || ''); }).catch(() => {}); }, []);
  const saveTavily = async () => {
    const key = tavilyKey.trim();
    if (!key || !(await shouldSaveKey('Tavily', key))) return;
    await saveTavilyApiKey(key);
    setHasTavilyKey(true);
  };
  const removeTavily = async () => { await deleteTavilyApiKey(); setHasTavilyKey(false); setTavilyKey(''); };
  // GitHub token (Nov 25): optional; 5,000 GitHub lookups an hour instead of 60.
  const [ghToken, setGhToken] = useState('');
  const [hasGhToken, setHasGhToken] = useState(false);
  useEffect(() => { getGithubToken().then((t) => { setHasGhToken(Boolean(t)); setGhToken(t || ''); }).catch(() => {}); }, []);
  const isGhToken = (t) => /^(github_pat_|ghp_)[A-Za-z0-9_]{20,}$/.test(String(t).trim());
  const saveGh = async () => {
    const t = ghToken.trim();
    if (!isGhToken(t)) { Alert.alert('Not a GitHub token', 'GitHub tokens start with github_pat_ or ghp_.'); return; }
    let limit = null;
    try {
      const r = await fetch('https://api.github.com/rate_limit', { headers: { Authorization: 'Bearer ' + t } });
      if (r.status === 401) { Alert.alert('GitHub rejected this token', 'Check it on github.com and paste it again.'); return; }
      limit = (await r.json()).rate.limit;
    } catch (e) { /* offline: save anyway */ }
    await saveGithubToken(t);
    setHasGhToken(true);
    Alert.alert('Saved', limit ? `Token works: ${limit} GitHub lookups an hour.` : 'Saved, but the token could not be tested (no connection).');
  };
  const removeGh = async () => { await deleteGithubToken(); setHasGhToken(false); setGhToken(''); };
  const [runLogRows, setRunLogRows] = useState(0);
  const [updateStatus, setUpdateStatus] = useState('');
  const [showWhatsNew, setShowWhatsNew] = useState(false);
  const [shareLogs, setShareLogsState] = useState(true);

  useEffect(() => {
    checkGroqApiKey();
    countRunLog();
    getShareLogs().then(setShareLogsState);
  }, []);

  // Rows, not bytes: the header line is always there, so an empty log reads 0.
  const countRunLog = async () => {
    const csv = await readRunLog();
    const lines = String(csv || '').trim().split('\n').filter(Boolean);
    setRunLogRows(Math.max(0, lines.length - 1));
  };

  const shareRunLog = async () => {
    const csv = await readRunLog();
    if (!csv) {
      Alert.alert('Run log', 'No runs recorded yet.');
      return;
    }
    try {
      // As a FILE, not a text message: WhatsApp cut the text version off
      // (Oct 9). Older rows from before the last column change go in too.
      const old = await readOldRunLog();
      const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
      const path = FileSystem.cacheDirectory + 'assay_log_' + stamp + '.csv';
      await FileSystem.writeAsStringAsync(path, old ? csv + '\n' + old : csv);
      if (NativeModules.TechFactChecker && NativeModules.TechFactChecker.shareFile) {
        const uri = await FileSystem.getContentUriAsync(path);
        await NativeModules.TechFactChecker.shareFile(uri, 'text/csv', 'Assay test log');
      } else {
        await Share.share({ message: csv, title: 'factcheck_runs.csv' });
      }
    } catch (e) {
      Alert.alert('Could not share', e.message + '\n\nFile: ' + RUN_LOG_PATH);
    }
  };

  // One fixed file, overwritten each time, so old copies never pile up and the
  // batch can be pulled over adb without the Share sheet.
  const saveRunLogCopy = async () => {
    const csv = await readRunLog();
    if (!csv) {
      Alert.alert('Run log', 'No runs recorded yet.');
      return;
    }
    try {
      const path = await NativeModules.TechFactChecker.saveRunLogCopy(csv);
      // The log from before the last app update, if there is one.
      const old = await readOldRunLog();
      if (old) await NativeModules.TechFactChecker.saveRunLogCopyAs(old, 'runlog_old.csv');
      Alert.alert('Saved', runLogRows + ' run(s) saved to\n' + path +
        (old ? '\n\nThe log from before the last update was saved as runlog_old.csv.' : '') +
        '\n\nThe previous copy was replaced.');
    } catch (e) {
      Alert.alert('Could not save', e.message);
    }
  };

  const clearRunLogFile = () => {
    Alert.alert(
      'Clear run log?',
      runLogRows + ' recorded run(s) will be deleted. Share the CSV first if the batch has not been scored.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Clear',
          style: 'destructive',
          onPress: async () => {
            await clearRunLog();
            countRunLog();
          },
        },
      ]
    );
  };

  const checkGroqApiKey = async () => {
    setHasGroqApiKey(Boolean(await getGroqApiKey()));
  };

  const saveGroqKey = async () => {
    const key = groqApiKey.trim();
    if (!key) {
      alert('Paste your Groq API key first.');
      return;
    }
    if (!(await shouldSaveKey('Groq', key))) return;
    try {
      await saveGroqApiKey(key);
      setGroqApiKey('');
      setHasGroqApiKey(true);
    } catch (e) {
      console.error('Failed to save API key', e);
      alert('Could not save the API key.');
    }
  };

  // After a reinstall: read the key back from Downloads/Assay/assay_groq_key.txt.
  const restoreKey = async () => {
    try {
      const key = await restoreGroqKeyFromBackup();
      if (!key) {
        alert('No key found. Pick the file "assay_groq_key.txt" in Downloads > Assay.');
        return;
      }
      setHasGroqApiKey(true);
      alert('Groq API key restored from the backup.');
    } catch (e) {
      alert('Could not read the backup: ' + e.message);
    }
  };

  const removeGroqKey = async () => {
    try {
      await deleteGroqApiKey();
      setGroqApiKey('');
      setHasGroqApiKey(false);
      alert('API key deleted.');
    } catch (e) {
      console.error('Failed to delete API key', e);
      alert('Could not delete the API key.');
    }
  };

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.card}>
          <Text style={styles.title}>Groq API Key</Text>
          <Text style={styles.desc}>
            Runs the fact check and the speech-to-text. Free at
            console.groq.com/keys - it starts with "gsk_".
          </Text>
          <TextInput
            style={styles.input}
            value={groqApiKey}
            onChangeText={setGroqApiKey}
            placeholder="gsk_..."
            placeholderTextColor={colors.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
            selectTextOnFocus
            autoComplete="off"
            importantForAutofill="no"
          />
          <Text style={styles.keyStatus}>
            Status: {hasGroqApiKey ? 'Saved on device · backup in Downloads/Assay' : 'Not saved'}
          </Text>

          <View style={styles.buttonRow}>
            <TouchableOpacity style={styles.downloadBtn} onPress={saveGroqKey}>
              <Text style={styles.btnText}>Save Key</Text>
            </TouchableOpacity>
            {hasGroqApiKey && (
              <TouchableOpacity style={styles.deleteBtn} onPress={removeGroqKey}>
                <Text style={styles.btnText}>Delete</Text>
              </TouchableOpacity>
            )}
          </View>
          {!hasGroqApiKey && (
            <TouchableOpacity style={styles.restoreBtn} onPress={restoreKey}>
              <Text style={styles.restoreText}>Reinstalled? Restore key from backup</Text>
              <Text style={styles.restoreHint}>Then tap the file named assay_groq_key.txt</Text>
            </TouchableOpacity>
          )}
        </View>

        <View style={styles.card}>
          <Text style={styles.title}>Exa Search Key (optional)</Text>
          <Text style={styles.desc}>
            Finds the web sources. Without it the app scrapes DuckDuckGo/Bing,
            which often block it. Free at dashboard.exa.ai ($10 credit a month).
          </Text>
          <TextInput
            style={styles.input}
            value={exaKey}
            onChangeText={setExaKey}
            placeholder="Exa API key"
            placeholderTextColor={colors.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
            selectTextOnFocus
            autoComplete="off"
            importantForAutofill="no"
          />
          <Text style={styles.keyStatus}>Status: {hasExaKey ? 'Saved on device' : 'Not saved'}</Text>
          <View style={styles.buttonRow}>
            <TouchableOpacity style={styles.downloadBtn} onPress={saveExa}>
              <Text style={styles.btnText}>Save Key</Text>
            </TouchableOpacity>
            {hasExaKey && (
              <TouchableOpacity style={styles.deleteBtn} onPress={removeExa}>
                <Text style={styles.btnText}>Delete</Text>
              </TouchableOpacity>
            )}
          </View>
        </View>

        <View style={styles.card}>
          <Text style={styles.title}>Tavily Search Key (optional)</Text>
          <Text style={styles.desc}>
            Backup search when Exa fails or its credits run out, instead of DuckDuckGo,
            which often blocks the app. Free at app.tavily.com (1,000 searches a month).
          </Text>
          <TextInput
            style={styles.input}
            value={tavilyKey}
            onChangeText={setTavilyKey}
            placeholder="Tavily API key (tvly-...)"
            placeholderTextColor={colors.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
            selectTextOnFocus
            autoComplete="off"
            importantForAutofill="no"
          />
          <Text style={styles.keyStatus}>Status: {hasTavilyKey ? 'Saved on device' : 'Not saved'}</Text>
          <View style={styles.buttonRow}>
            <TouchableOpacity style={styles.downloadBtn} onPress={saveTavily}>
              <Text style={styles.btnText}>Save Key</Text>
            </TouchableOpacity>
            {hasTavilyKey && (
              <TouchableOpacity style={styles.deleteBtn} onPress={removeTavily}>
                <Text style={styles.btnText}>Delete</Text>
              </TouchableOpacity>
            )}
          </View>
        </View>

        <View style={styles.card}>
          <Text style={styles.title}>GitHub Token (optional)</Text>
          <Text style={styles.desc}>
            Lets the app ask GitHub 5,000 times an hour instead of 60. Make a
            fine-grained token with public read-only access on github.com.
          </Text>
          <TextInput
            style={styles.input}
            value={ghToken}
            onChangeText={setGhToken}
            placeholder="github_pat_..."
            placeholderTextColor={colors.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
            selectTextOnFocus
            autoComplete="off"
            importantForAutofill="no"
          />
          <Text style={styles.keyStatus}>Status: {hasGhToken ? 'Saved on device' : 'Not saved'}{ghToken && !isGhToken(ghToken) ? ' | Not a GitHub token' : ''}</Text>
          <View style={styles.buttonRow}>
            <TouchableOpacity style={styles.downloadBtn} onPress={saveGh}>
              <Text style={styles.btnText}>Save Token</Text>
            </TouchableOpacity>
            {hasGhToken && (
              <TouchableOpacity style={styles.deleteBtn} onPress={removeGh}>
                <Text style={styles.btnText}>Delete</Text>
              </TouchableOpacity>
            )}
          </View>
        </View>

      <View style={styles.card}>
        <Text style={styles.title}>Background Permissions</Text>
        <Text style={styles.desc}>
          Notifications, running in the background, the doomscroll bubble and
          your phone's auto-start setting. Without them, results only arrive
          while the app is open.
        </Text>
        <View style={styles.buttonRow}>
          <TouchableOpacity
            style={styles.downloadBtn}
            onPress={() => navigation.navigate('Permissions', { fromSettings: true, initialSlide: 2 })}
          >
            <Text style={styles.btnText}>Review Permissions</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Oct 22: start the bubble from the pull-down panel, like Shazam. */}
      <View style={styles.card}>
        <Text style={styles.title}>Quick Settings Tile</Text>
        <Text style={styles.desc}>
          Swipe down from the top of the screen and tap the Assay tile to turn the
          bubble on or off, without opening the app.
        </Text>
        <View style={styles.buttonRow}>
          <TouchableOpacity
            style={styles.downloadBtn}
            onPress={async () => {
              const r = await NativeModules.TechFactChecker.requestAddTile().catch(() => 'unsupported');
              if (r === 'added' || r === 'already') {
                alert('The Assay tile is in your Quick Settings panel.');
              } else if (r === 'unsupported') {
                alert('Swipe down twice from the top, tap the pencil (Edit), and drag the Assay tile into your tiles.');
              }
            }}
          >
            <Text style={styles.btnText}>Add Assay Tile</Text>
          </TouchableOpacity>
        </View>
      </View>

      <View style={styles.card}>
        <Text style={styles.title}>How to Use Assay</Text>
        <Text style={styles.desc}>
          Read the instructions on how to use the Doomscroll Bubble, perform manual checks, and talk to the AI.
        </Text>
        <View style={styles.buttonRow}>
          <TouchableOpacity
            style={styles.downloadBtn}
            onPress={() => navigation.navigate('Permissions', { fromSettings: true, initialSlide: 1 })}
          >
            <Text style={styles.btnText}>Read Instructions</Text>
          </TouchableOpacity>
          {/* Replays the Home tour and the sample check (HomeTour). */}
          <TouchableOpacity
            style={styles.downloadBtn}
            onPress={async () => {
              await AsyncStorage.removeItem('@tfc_tutorial_done').catch(() => {});
              navigation.navigate('Home');
            }}
          >
            <Text style={styles.btnText}>Replay Tour</Text>
          </TouchableOpacity>
        </View>
      </View>

      <View style={styles.card}>
        <Text style={styles.title}>What's New</Text>
        <Text style={styles.desc}>See what changed in the latest update.</Text>
        <View style={styles.buttonRow}>
          <TouchableOpacity style={styles.downloadBtn} onPress={() => setShowWhatsNew(true)}>
            <Text style={styles.btnText}>What's New</Text>
          </TouchableOpacity>
        </View>
        <WhatsNewModal notes={showWhatsNew ? WHATS_NEW[0] : null} onClose={() => setShowWhatsNew(false)} />
      </View>

      <View style={styles.card}>
        <Text style={styles.title}>App Version</Text>
        <Text style={styles.desc}>
          Installed: v{currentVersion()}. Updates are checked every time the app opens; check now if you were told a new version is out.
        </Text>
        {!!updateStatus && <Text style={styles.statusText}>{updateStatus}</Text>}
        <View style={styles.buttonRow}>
          <TouchableOpacity
            style={styles.downloadBtn}
            onPress={async () => {
              setUpdateStatus('Checking...');
              const r = await checkForUpdates();
              setUpdateStatus(
                r.status === 'latest' ? 'Up to date (v' + currentVersion() + ')'
                  : r.status === 'available' ? 'Version ' + r.version + ' is available'
                  : r.status === 'downloading' ? 'An update is already downloading'
                  : r.status === 'none' ? 'No release published yet'
                  : 'Could not check - are you online?'
              );
            }}
          >
            <Text style={styles.btnText}>Check for Updates</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Oct 14: runs now reach the developer's Sheet on their own
          (remoteLog.js), so testers no longer share CSVs. This switch is the
          user's way to opt out. */}
      <View style={styles.card}>
        <Text style={styles.title}>Help improve Assay</Text>
        <View style={{ flexDirection: 'row', alignItems: 'center' }}>
          <Text style={[styles.desc, { flex: 1, marginBottom: 0 }]}>
            Share anonymous check logs (reel link, verdict, timings, errors) with the developer. Never your API key or personal info.
          </Text>
          <Switch
            value={shareLogs}
            onValueChange={(on) => { setShareLogsState(on); setShareLogs(on); }}
            trackColor={{ true: colors.accentCyan, false: colors.cardBorder }}
            thumbColor="#fff"
          />
        </View>
      </View>

      <View style={styles.card}>
        <Text style={styles.title}>Storage</Text>
        <Text style={styles.desc}>
          Assay keeps your latest 100 checks and their AI chats. Clear them all to free space.
        </Text>
        <TouchableOpacity
          style={styles.clearBtn}
          onPress={() => Alert.alert('Clear history?', 'All checks and AI chats will be deleted. This cannot be undone.', [
            { text: 'Cancel', style: 'cancel' },
            {
              text: 'Clear',
              style: 'destructive',
              onPress: () => clearAllHistory()
                .then(() => Alert.alert('Cleared', 'History and AI chats were deleted.'))
                .catch((e) => Alert.alert('Could not clear', e.message)),
            },
          ])}
        >
          <Text style={styles.btnText}>Clear history & AI chats</Text>
        </TouchableOpacity>
      </View>

      {/* Developer builds only: the local CSV, for scoring a batch over adb. */}
      {__DEV__ && (
      <>
      {/* The run log is one CSV row per analysis and it is how a batch of reels
          is scored. It was only reachable over adb, which meant a phone and a
          cable to read numbers the phone had already written. runlog.js has
          exported readRunLog/clearRunLog since it was created and nothing ever
          called them. */}
      <View style={styles.card}>
        <Text style={styles.title}>Run Log</Text>
        <Text style={styles.desc}>
          One CSV row per analysis: verdict, subject, evidence, timings and the
          full report. Share it to score a batch, clear it before starting a new
          one.
        </Text>
        <View style={styles.statusBox}>
          <Text style={styles.statusText}>
            Rows recorded: <Text style={{ color: colors.success }}>{runLogRows}</Text>
          </Text>
        </View>
        <View style={styles.buttonRow}>
          <TouchableOpacity style={styles.downloadBtn} onPress={shareRunLog}>
            <Text style={styles.btnText}>Share CSV</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.downloadBtn} onPress={saveRunLogCopy}>
            <Text style={styles.btnText}>Save CSV</Text>
          </TouchableOpacity>
          {runLogRows > 0 && (
            <TouchableOpacity style={styles.deleteBtn} onPress={clearRunLogFile}>
              <Text style={styles.btnText}>Clear</Text>
            </TouchableOpacity>
          )}
        </View>
      </View>
      </>
      )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  scrollContent: { padding: 16, paddingBottom: 48 },
  card: { backgroundColor: colors.surface, padding: 20, borderRadius: 12, marginBottom: 16 },
  title: { color: colors.textPrimary, fontSize: 20, fontWeight: 'bold', marginBottom: 8 },
  desc: { color: colors.textSecondary, fontSize: 14, lineHeight: 20, marginBottom: 20 },
  statusBox: { backgroundColor: colors.background, padding: 12, borderRadius: 8, marginBottom: 20 },
  statusText: { color: colors.textPrimary, fontSize: 16, fontWeight: '500' },
  input: {
    backgroundColor: colors.background,
    borderColor: colors.cardBorder,
    borderWidth: 1,
    borderRadius: 8,
    color: colors.textPrimary,
    marginBottom: 12,
    padding: 12,
  },
  keyStatus: { color: colors.textSecondary, fontSize: 13, marginBottom: 12 },
  buttonRow: { flexDirection: 'row', justifyContent: 'center', gap: 8 },
  downloadBtn: { backgroundColor: colors.primary, padding: 14, borderRadius: 8, flex: 1, alignItems: 'center' },
  restoreHint: { color: colors.textMuted, fontSize: 12, marginTop: 2, textAlign: 'center' },
  restoreBtn: { marginTop: 10, padding: 10, alignItems: 'center' },
  restoreText: { color: colors.accentCyan, fontSize: 14, textDecorationLine: 'underline' },
  deleteBtn: { backgroundColor: colors.error, padding: 14, borderRadius: 8, flex: 1, alignItems: 'center' },
  btnText: { color: 'white', fontWeight: 'bold', fontSize: 16 },
  clearBtn: { backgroundColor: colors.verdictFake, padding: 14, borderRadius: 8, alignItems: 'center' },
});
