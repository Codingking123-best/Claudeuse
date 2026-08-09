// Persistence: ROM library, battery saves and save states live in IndexedDB
// (typed arrays survive structured cloning, so states need no serialisation);
// user settings live in localStorage.

const DB_NAME = 'nes-emulator';
const DB_VERSION = 1;
const SETTINGS_KEY = 'nes-emulator:settings';

let dbPromise = null;

function openDatabase() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('IndexedDB is not available.'));
      return;
    }

    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('roms')) {
        const roms = db.createObjectStore('roms', { keyPath: 'hash' });
        roms.createIndex('lastPlayed', 'lastPlayed');
      }
      if (!db.objectStoreNames.contains('saves')) {
        db.createObjectStore('saves', { keyPath: 'hash' });
      }
      if (!db.objectStoreNames.contains('states')) {
        const states = db.createObjectStore('states', { keyPath: 'key' });
        states.createIndex('hash', 'hash');
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  return dbPromise;
}

function transact(store, mode, fn) {
  return openDatabase().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const request = fn(tx.objectStore(store));
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
    if (request) {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    } else {
      tx.oncomplete = () => resolve();
    }
  }));
}

// ---- ROM library ----

export async function putRom(entry) {
  return transact('roms', 'readwrite', (store) => store.put(entry));
}

export async function getRom(hash) {
  return transact('roms', 'readonly', (store) => store.get(hash));
}

export async function deleteRom(hash) {
  await transact('roms', 'readwrite', (store) => store.delete(hash));
  await deleteAllStates(hash);
  await transact('saves', 'readwrite', (store) => store.delete(hash));
}

export async function listRoms() {
  const all = await transact('roms', 'readonly', (store) => store.getAll());
  return (all || []).sort((a, b) => (b.lastPlayed || 0) - (a.lastPlayed || 0));
}

export async function touchRom(hash) {
  const entry = await getRom(hash);
  if (!entry) return;
  entry.lastPlayed = Date.now();
  entry.playCount = (entry.playCount || 0) + 1;
  await putRom(entry);
}

// ---- Battery-backed save RAM ----

export async function putSaveRam(hash, data) {
  return transact('saves', 'readwrite', (store) => store.put({
    hash, data, updated: Date.now(),
  }));
}

export async function getSaveRam(hash) {
  const entry = await transact('saves', 'readonly', (store) => store.get(hash));
  return entry ? entry.data : null;
}

// ---- Save states ----

const stateKey = (hash, slot) => `${hash}:${slot}`;

export async function putState(hash, slot, state, thumbnail) {
  return transact('states', 'readwrite', (store) => store.put({
    key: stateKey(hash, slot),
    hash,
    slot,
    state,
    thumbnail,
    created: Date.now(),
  }));
}

export async function getState(hash, slot) {
  return transact('states', 'readonly', (store) => store.get(stateKey(hash, slot)));
}

export async function deleteState(hash, slot) {
  return transact('states', 'readwrite', (store) => store.delete(stateKey(hash, slot)));
}

export async function listStates(hash) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('states', 'readonly');
    const index = tx.objectStore('states').index('hash');
    const request = index.getAll(hash);
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error);
  });
}

async function deleteAllStates(hash) {
  const states = await listStates(hash);
  await Promise.all(states.map((s) => transact('states', 'readwrite',
    (store) => store.delete(s.key))));
}

export async function estimateUsage() {
  if (!navigator.storage || !navigator.storage.estimate) return null;
  try {
    return await navigator.storage.estimate();
  } catch {
    return null;
  }
}

// ---- Settings ----

export const DEFAULT_SETTINGS = {
  volume: 0.7,
  muted: false,
  scaleMode: 'fit',          // 'fit' | 'fill' | 'integer'
  aspect: 'square',          // 'square' (1:1 pixels) | 'ntsc' (8:7 corrected)
  palette: 'default',
  showFps: false,
  crtFilter: false,
  smoothing: false,
  controlOpacity: 0.55,
  controlScale: 1,
  hapticFeedback: true,
  turboRate: 8,              // presses per second for turbo buttons
  showTurbo: true,
  dpadDeadzone: 0.28,
  layout: 'auto',            // 'auto' | 'portrait' | 'landscape'
  autoSave: true,
  region: 'ntsc',
};

export function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Private browsing modes can refuse writes; settings just won't persist.
  }
}
