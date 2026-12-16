// Browser storage for fetched data, so each Solcast response is paid for once.
//
// One record per (kind, market date, site):
//   { kind: 'actual' | 'forecast', date: 'YYYY-MM-DD', siteId,
//     values: { <solcast parameter>: Float32Array(288) },   NaN = no value
//     issued?: Float64Array(288),   forecast only: when each interval's forecast was issued (epoch ms)
//     updatedAt: epoch ms, final?: bool }
//
// IndexedDB when available; otherwise an in-memory map (data is lost on reload).

const DB_NAME = 'nem-predictability';
const DB_VERSION = 1;
const STORE = 'series';

export async function openStore() {
  try {
    const db = await openDb();
    return idbStore(db);
  } catch (err) {
    console.warn('IndexedDB unavailable, using memory only:', err);
    return memoryStore();
  }
}

function openDb() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) { reject(new Error('no indexedDB')); return; }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE, { keyPath: ['kind', 'date', 'siteId'] });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB blocked by another tab'));
  });
}

const done = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = () => reject(tx.error);
  tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
});
const result = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

const dayRange = (kind, date) => IDBKeyRange.bound([kind, date], [kind, date, []]);
const kindRange = (kind) => IDBKeyRange.bound([kind], [kind, []]);

function idbStore(db) {
  return {
    persistent: true,

    /** All sites' records for one kind and day. @returns {Promise<Map<siteId, record>>} */
    async getDay(kind, date) {
      const tx = db.transaction(STORE, 'readonly');
      const rows = await result(tx.objectStore(STORE).getAll(dayRange(kind, date)));
      return new Map(rows.map((r) => [r.siteId, r]));
    },

    /**
     * Read-modify-write one site's records for several days in one transaction.
     * mutate(record, date) changes the stored record, or a fresh one if none exists.
     */
    async update(kind, siteId, dates, mutate) {
      const tx = db.transaction(STORE, 'readwrite');
      const os = tx.objectStore(STORE);
      for (const date of dates) {
        const req = os.get([kind, date, siteId]);
        req.onsuccess = () => {
          const rec = req.result ?? { kind, date, siteId, values: {} };
          mutate(rec, date);
          os.put(rec);
        };
      }
      await done(tx);
    },

    async count(kind) {
      const tx = db.transaction(STORE, 'readonly');
      return result(tx.objectStore(STORE).count(kindRange(kind)));
    },

    async all() {
      const tx = db.transaction(STORE, 'readonly');
      return result(tx.objectStore(STORE).getAll());
    },

    async clear() {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).clear();
      await done(tx);
    },
  };
}

function memoryStore() {
  const map = new Map();
  const key = (kind, date, siteId) => `${kind}|${date}|${siteId}`;
  return {
    persistent: false,
    async getDay(kind, date) {
      const out = new Map();
      for (const r of map.values()) if (r.kind === kind && r.date === date) out.set(r.siteId, r);
      return out;
    },
    async update(kind, siteId, dates, mutate) {
      for (const date of dates) {
        const k = key(kind, date, siteId);
        const rec = map.get(k) ?? { kind, date, siteId, values: {} };
        mutate(rec, date);
        map.set(k, rec);
      }
    },
    async count(kind) {
      let n = 0;
      for (const r of map.values()) if (r.kind === kind) n++;
      return n;
    },
    async all() { return [...map.values()]; },
    async clear() { map.clear(); },
  };
}
