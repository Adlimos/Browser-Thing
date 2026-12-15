// Tiny IndexedDB wrapper shared by the browser UI and the service worker.
// Stores:
//   extensions  id            -> extension record (manifest, enabled, ...)
//   files       "id/path"     -> { blob, type }  (the extension's files)
//   storage     "id:area"     -> { key: value }  (chrome.storage data)
//   kv          name          -> anything        (settings, bookmarks, history, rules)
(function () {
  const DB_NAME = "browser-thing";
  const VERSION = 1;
  const STORES = ["extensions", "files", "storage", "kv"];
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, VERSION);
      req.onupgradeneeded = () => {
        for (const s of STORES) if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  async function run(store, mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, mode);
      let result;
      const ret = fn(tx.objectStore(store), (v) => (result = v));
      tx.oncomplete = () => resolve(result !== undefined ? result : ret && "result" in ret ? ret.result : undefined);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  self.BTDB = {
    get: (store, key) => run(store, "readonly", (s) => s.get(key)),
    put: (store, key, value) => run(store, "readwrite", (s) => void s.put(value, key)),
    del: (store, key) => run(store, "readwrite", (s) => void s.delete(key)),
    putMany: (store, entries) =>
      run(store, "readwrite", (s) => {
        for (const [k, v] of entries) s.put(v, k);
      }),
    entries: (store) =>
      run(store, "readonly", (s, set) => {
        const keys = s.getAllKeys();
        const vals = s.getAll();
        vals.onsuccess = () => set(keys.result.map((k, i) => [k, vals.result[i]]));
      }),
    entriesWithPrefix: (store, prefix) =>
      run(store, "readonly", (s, set) => {
        const range = IDBKeyRange.bound(prefix, prefix + "￿");
        const keys = s.getAllKeys(range);
        const vals = s.getAll(range);
        vals.onsuccess = () => set(keys.result.map((k, i) => [k, vals.result[i]]));
      }),
    delPrefix: (store, prefix) =>
      run(store, "readwrite", (s) => void s.delete(IDBKeyRange.bound(prefix, prefix + "￿"))),
  };
})();
