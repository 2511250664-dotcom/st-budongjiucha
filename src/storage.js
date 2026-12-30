/**
 * IndexedDB storage layer for 不懂就查 (st-budongjiucha).
 * Keeps heavy novel TXT payloads out of SillyTavern's settings.json.
 */

import { DB_NAME, DB_VERSION, MAX_LOGS, STORE_BOOKS, STORE_LOGS } from './constants.js';

/** @type {Promise<IDBDatabase>|null} */
let dbPromise = null;

function ensureIndexedDB() {
    if (typeof indexedDB === 'undefined') {
        throw new Error('当前浏览器环境不支持 IndexedDB，无法保存小说原文。');
    }
}

/**
 * Open (and migrate if needed) the IndexedDB database.
 * @returns {Promise<IDBDatabase>}
 */
export function initStorage() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
        try {
            ensureIndexedDB();
        } catch (err) {
            dbPromise = null;
            reject(err);
            return;
        }

        const req = indexedDB.open(DB_NAME, DB_VERSION);

        req.onupgradeneeded = (event) => {
            const db = event.target.result;
            if (!db.objectStoreNames.contains(STORE_BOOKS)) {
                db.createObjectStore(STORE_BOOKS, { keyPath: 'id' });
            }
            if (!db.objectStoreNames.contains(STORE_LOGS)) {
                db.createObjectStore(STORE_LOGS, { keyPath: 'id', autoIncrement: true });
            }
        };

        req.onsuccess = () => {
            const db = req.result;
            db.onclose = () => {
                dbPromise = null;
            };
            db.onversionchange = () => {
                db.close();
                dbPromise = null;
            };
            resolve(db);
        };

        req.onerror = () => {
            dbPromise = null;
            reject(req.error || new Error('打开 IndexedDB 数据库失败。'));
        };

        req.onblocked = () => {
            dbPromise = null;
            reject(new Error('数据库被其他标签页占用，请关闭多余标签页后重试。'));
        };
    });
    return dbPromise;
}

function wrapRequest(req) {
    return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('数据库操作失败'));
    });
}

function wrapTx(tx) {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('数据库事务失败'));
        tx.onabort = () => reject(tx.error || new Error('数据库事务已中止'));
    });
}

/**
 * List lightweight book metadata (no chapter body strings).
 * @returns {Promise<Array<{ id: string, title: string, fileName: string, encoding: string, totalChars: number, chapterCount: number, createdAt: number, updatedAt: number }>>}
 */
export async function listBooksMeta() {
    const db = await initStorage();
    const tx = db.transaction(STORE_BOOKS, 'readonly');
    const store = tx.objectStore(STORE_BOOKS);
    const items = [];

    await new Promise((resolve, reject) => {
        const cursorReq = store.openCursor();
        cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) {
                resolve();
                return;
            }
            const b = cursor.value;
            if (b && b.id) {
                items.push({
                    id: b.id,
                    title: b.title || b.fileName || '未命名小说',
                    fileName: b.fileName || '',
                    encoding: b.encoding || 'utf-8',
                    totalChars: Number(b.totalChars) || 0,
                    chapterCount: Number(b.chapterCount) || (Array.isArray(b.chapters) ? b.chapters.length : 0),
                    createdAt: Number(b.createdAt) || 0,
                    updatedAt: Number(b.updatedAt) || 0,
                });
            }
            cursor.continue();
        };
        cursorReq.onerror = () => reject(cursorReq.error);
    });

    items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return items;
}

/**
 * Load a single full book by ID.
 * @param {string} id
 * @returns {Promise<object|null>}
 */
export async function getBook(id) {
    if (!id) return null;
    const db = await initStorage();
    const tx = db.transaction(STORE_BOOKS, 'readonly');
    const result = await wrapRequest(tx.objectStore(STORE_BOOKS).get(id));
    return result || null;
}

/**
 * Load multiple full books by ID list.
 * @param {string[]} ids
 * @returns {Promise<Array<object>>}
 */
export async function getBooksByIds(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return [];
    const uniqueIds = Array.from(new Set(ids.filter(Boolean)));
    const db = await initStorage();
    const tx = db.transaction(STORE_BOOKS, 'readonly');
    const store = tx.objectStore(STORE_BOOKS);
    const books = [];
    for (const id of uniqueIds) {
        const book = await wrapRequest(store.get(id));
        if (book) books.push(book);
    }
    return books;
}

/**
 * Save (insert or update) a full book record.
 * @param {object} book
 * @returns {Promise<object>}
 */
export async function saveBook(book) {
    const db = await initStorage();
    const now = Date.now();
    const record = {
        ...book,
        updatedAt: now,
        createdAt: book.createdAt || now,
    };
    const tx = db.transaction(STORE_BOOKS, 'readwrite');
    tx.objectStore(STORE_BOOKS).put(record);
    try {
        await wrapTx(tx);
    } catch (err) {
        if (err?.name === 'QuotaExceededError') {
            throw new Error('浏览器存储空间不足，无法保存该小说 TXT（请删除不用的书籍或释放磁盘空间）。');
        }
        throw err;
    }
    return record;
}

/**
 * Rename an existing book in IndexedDB.
 * @param {string} id
 * @param {string} newTitle
 * @returns {Promise<object|null>}
 */
export async function renameBook(id, newTitle) {
    const trimmed = String(newTitle || '').trim();
    if (!id || !trimmed) return null;
    const book = await getBook(id);
    if (!book) return null;
    book.title = trimmed;
    return await saveBook(book);
}

/**
 * Delete a book by ID.
 * @param {string} id
 * @returns {Promise<void>}
 */
export async function deleteBook(id) {
    if (!id) return;
    const db = await initStorage();
    const tx = db.transaction(STORE_BOOKS, 'readwrite');
    tx.objectStore(STORE_BOOKS).delete(id);
    await wrapTx(tx);
}

/**
 * Append a lookup audit log entry and auto-prune old entries beyond MAX_LOGS.
 * @param {object} entry
 * @returns {Promise<void>}
 */
export async function addLookupLog(entry) {
    try {
        const db = await initStorage();
        const tx = db.transaction(STORE_LOGS, 'readwrite');
        const store = tx.objectStore(STORE_LOGS);
        store.add({
            timestamp: Date.now(),
            ...entry,
        });
        await wrapTx(tx);

        // Auto-prune if exceeding MAX_LOGS
        const pruneTx = db.transaction(STORE_LOGS, 'readwrite');
        const pruneStore = pruneTx.objectStore(STORE_LOGS);
        const allKeys = await wrapRequest(pruneStore.getAllKeys());
        if (Array.isArray(allKeys) && allKeys.length > MAX_LOGS) {
            const toDelete = allKeys.slice(0, allKeys.length - MAX_LOGS);
            for (const key of toDelete) {
                pruneStore.delete(key);
            }
            await wrapTx(pruneTx);
        }
    } catch (err) {
        console.warn('[不懂就查] 写入查书日志失败:', err);
    }
}

/**
 * Fetch the newest lookup log entries (descending by id/time).
 * @param {number} [limit=30]
 * @returns {Promise<Array<object>>}
 */
export async function getLookupLogs(limit = 30) {
    try {
        const db = await initStorage();
        const tx = db.transaction(STORE_LOGS, 'readonly');
        const all = await wrapRequest(tx.objectStore(STORE_LOGS).getAll());
        if (!Array.isArray(all)) return [];
        return all.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0)).slice(0, limit);
    } catch (err) {
        console.warn('[不懂就查] 读取查书日志失败:', err);
        return [];
    }
}

/**
 * Clear all lookup history logs.
 * @returns {Promise<void>}
 */
export async function clearLookupLogs() {
    const db = await initStorage();
    const tx = db.transaction(STORE_LOGS, 'readwrite');
    tx.objectStore(STORE_LOGS).clear();
    await wrapTx(tx);
}
