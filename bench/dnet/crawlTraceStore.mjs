let connection
function database() {
  return (connection ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("dnet-crawl-journals", 1)
    request.onupgradeneeded = () => request.result.createObjectStore("journals")
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  }))
}

async function transaction(mode, action) {
  const db = await database()
  return new Promise((resolve, reject) => {
    const tx = db.transaction("journals", mode)
    const req = action(tx.objectStore("journals"))
    tx.oncomplete = () => resolve(req.result)
    tx.onabort = () => reject(tx.error ?? req.error)
  })
}

export async function saveJournal(key, metadata, events) {
  const text = new Blob([JSON.stringify({ version: 1, metadata, events })])
  const blob = await new Response(text.stream().pipeThrough(new CompressionStream("gzip"))).blob()
  await transaction("readwrite", (store) => store.put(blob, key))
}
export const journalKeys = () => transaction("readonly", (store) => store.getAllKeys())
export async function readJournal(key) {
  const blob = await transaction("readonly", (store) => store.get(key))
  if (!blob) throw Error("Trace no longer present in browser storage")
  return new Response(blob.stream().pipeThrough(new DecompressionStream("gzip"))).json()
}
