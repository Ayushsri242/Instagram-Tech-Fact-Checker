import * as SecureStore from 'expo-secure-store';
import { NativeModules } from 'react-native';

const { TechFactChecker } = NativeModules;

const GROQ_API_KEY = 'groq_api_key';
const BACKED_UP = 'groq_api_key_backed_up';

// Everything in the app's own storage is wiped on uninstall, so a user who
// reinstalled had to make a new Groq key. Each saved key is also copied to
// Downloads/Assay/assay_groq_key.txt, which survives; "Restore key from
// backup" reads it back.
const backUp = async (apiKey) => {
  try {
    if (!TechFactChecker?.saveKeyBackup) return;
    await TechFactChecker.saveKeyBackup(apiKey);
    await SecureStore.setItemAsync(BACKED_UP, apiKey.slice(-6));
  } catch (e) {
    console.warn('Could not back up the API key: ' + e.message);
  }
};

export const getGroqApiKey = () => SecureStore.getItemAsync(GROQ_API_KEY);
export const saveGroqApiKey = async (apiKey) => {
  await SecureStore.setItemAsync(GROQ_API_KEY, apiKey.trim());
  await backUp(apiKey.trim());
};
export const deleteGroqApiKey = () => SecureStore.deleteItemAsync(GROQ_API_KEY);

// A key saved by a build from before the backup existed: back it up once.
export const ensureKeyBackup = async () => {
  try {
    const key = await getGroqApiKey();
    if (!key) return;
    if ((await SecureStore.getItemAsync(BACKED_UP)) === key.slice(-6)) return;
    await backUp(key);
  } catch (e) {
    // nothing to back up
  }
};

// Lets the user pick the backup file. Returns the key, or null if they
// cancelled or the file holds no key. The restored key is NOT backed up again:
// that would add a second file next to the one just picked.
export const restoreGroqKeyFromBackup = async () => {
  if (!TechFactChecker?.pickKeyBackup) return null;
  const key = await TechFactChecker.pickKeyBackup();
  if (!key) return null;
  await SecureStore.setItemAsync(GROQ_API_KEY, key.trim());
  await SecureStore.setItemAsync(BACKED_UP, key.trim().slice(-6));
  return key.trim();
};

// Exa web search key (Nov 19): DuckDuckGo blocks the app's searches and Bing
// degrades them; with a key, searches go to Exa first. Optional: without it
// the old engines are used. Handed to the native search on save and at start.
const EXA_API_KEY = 'exa_api_key';
const pushExaKey = async (key) => {
  try { if (TechFactChecker?.setExaKey) await TechFactChecker.setExaKey(key || ''); } catch (e) { /* older native build */ }
};
export const getExaApiKey = () => SecureStore.getItemAsync(EXA_API_KEY);
export const saveExaApiKey = async (key) => { await SecureStore.setItemAsync(EXA_API_KEY, key.trim()); await pushExaKey(key.trim()); };
export const deleteExaApiKey = async () => { await SecureStore.deleteItemAsync(EXA_API_KEY); await pushExaKey(''); };
// Dec 21: Tavily search key, the backup when Exa fails or runs out (before DuckDuckGo). Optional.
const TAVILY_API_KEY = 'tavily_api_key';
const pushTavilyKey = async (key) => {
  try { if (TechFactChecker?.setTavilyKey) await TechFactChecker.setTavilyKey(key || ''); } catch (e) { /* older native build */ }
};
export const getTavilyApiKey = () => SecureStore.getItemAsync(TAVILY_API_KEY);
export const saveTavilyApiKey = async (key) => { await SecureStore.setItemAsync(TAVILY_API_KEY, key.trim()); await pushTavilyKey(key.trim()); };
export const deleteTavilyApiKey = async () => { await SecureStore.deleteItemAsync(TAVILY_API_KEY); await pushTavilyKey(''); };
// Both search keys go to the native search before every check (the name is kept: api.js calls it).
export const loadExaKeyIntoNative = async () => {
  await pushExaKey(await getExaApiKey());
  await pushTavilyKey(await getTavilyApiKey());
};

// GitHub token (Nov 25): optional, read-only, lifts GitHub's 60 lookups an hour
// to 5,000. Kept on the device only; never in the app's code or the APK.
const GITHUB_TOKEN = 'github_token';
export const getGithubToken = () => SecureStore.getItemAsync(GITHUB_TOKEN);
export const saveGithubToken = (t) => SecureStore.setItemAsync(GITHUB_TOKEN, String(t).trim());
export const deleteGithubToken = () => SecureStore.deleteItemAsync(GITHUB_TOKEN);
