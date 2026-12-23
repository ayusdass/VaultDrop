// "My shares": an opt-in list of this browser's uploads and their manage links.
// It never leaves the device. The list is sealed with AES-GCM under a key that
// the browser generated as non-extractable, so its bytes can't be read or exported.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Minimal key/value store over IndexedDB. CryptoKey objects survive structured cloning there.
export function indexedStore(name = "vaultdrop-my-shares") {
  const open = () => new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("kv");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  async function run(mode, action) {
    const db = await open();
    try {
      return await new Promise((resolve, reject) => {
        const transaction = db.transaction("kv", mode);
        const request = action(transaction.objectStore("kv"));
        transaction.oncomplete = () => resolve(request.result);
        transaction.onerror = transaction.onabort = () => reject(transaction.error);
      });
    } finally {
      db.close();
    }
  }
  return {
    get: key => run("readonly", store => store.get(key)),
    set: (key, value) => run("readwrite", store => store.put(value, key)),
    destroy: () => new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    }),
  };
}

export function shareList(store, now = Date.now) {
  async function read() {
    const key = await store.get("key");
    const sealed = await store.get("list");
    if (!key || !sealed) return {key, entries: []};
    const plain = await crypto.subtle.decrypt({name: "AES-GCM", iv: sealed.iv}, key, sealed.data);
    return {key, entries: JSON.parse(decoder.decode(plain))};
  }
  async function write(key, entries) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({name: "AES-GCM", iv}, key, encoder.encode(JSON.stringify(entries)));
    await store.set("list", {iv, data});
    return entries;
  }
  return {
    async enabled() {
      return Boolean(await store.get("key"));
    },
    // Expired shares are deleted by the server, so their manage links stop working.
    async load() {
      const {key, entries} = await read();
      const live = entries.filter(entry => entry.expiresAt > now());
      return key && live.length !== entries.length ? write(key, live) : live;
    },
    async add(entry) {
      let {key, entries} = await read();
      if (!key) {
        key = await crypto.subtle.generateKey({name: "AES-GCM", length: 256}, false, ["encrypt", "decrypt"]);
        await store.set("key", key);
      }
      return write(key, [entry, ...entries.filter(item => item.id !== entry.id && item.expiresAt > now())]);
    },
    async update(id, changes) {
      const {key, entries} = await read();
      if (!key || !entries.some(entry => entry.id === id)) return entries;
      return write(key, entries.map(entry => entry.id === id ? {...entry, ...changes} : entry));
    },
    async remove(id) {
      const {key, entries} = await read();
      return key ? write(key, entries.filter(entry => entry.id !== id)) : [];
    },
    // Deleting the key and the list also turns the feature off.
    clear: () => store.destroy(),
  };
}
