/*
 * Mucify Service Worker (sw.js)
 * Provides offline caching, instant app launching, and Background Sync API support.
 * Uses a Network-First strategy for HTML, CSS, and JS to ensure installed PWA updates immediately.
 */

const CACHE_NAME = 'mucify-cache-v3.4.0';

const PRECACHE_ASSETS = [
    './',
    './index.html',
    './styles.css',
    './songs.js',
    './app2.js',
    './state-sync.js',
    './firebase-auth.js',
    './manifest.webmanifest',
    './manifest.json',
    './favicon.ico',
    './apple-touch-icon.png',
    './apple-touch-icon-precomposed.png',
    './assets/icons/icon-192.png',
    './assets/icons/icon-512.png',
    './assets/icons/icon-512-maskable.png',
    './assets/icons/apple-touch-icon.png',
    './assets/icons/favicon-32.png',
    './assets/icons/free-icon-40407.png',
];

// IndexedDB details shared with the client for Background Sync
const SYNC_DB_NAME = 'mucify_sync_db';
const SYNC_DB_VERSION = 1;
const SYNC_STORE_NAME = 'pending_requests';
const SYNC_TAG_NAME = 'sync-pending-requests';

// ============================================================================
// 1. Install Event: Precache core shell assets & Skip Waiting immediately
// ============================================================================
self.addEventListener('install', (event) => {
    self.skipWaiting();
    event.waitUntil(
        caches.open(CACHE_NAME).then((cache) => {
            return Promise.allSettled(
                PRECACHE_ASSETS.map((asset) => cache.add(asset))
            );
        }).catch((err) => {
            console.warn('[SW] Precache asset fetch warning:', err);
        })
    );
});

// ============================================================================
// 2. Activate Event: Clean up outdated caches & claim clients immediately
// ============================================================================
self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((cacheNames) => {
            return Promise.all(
                cacheNames.map((name) => {
                    if (name !== CACHE_NAME) {
                        console.log('[SW] Purging outdated cache:', name);
                        return caches.delete(name);
                    }
                })
            );
        }).then(() => self.clients.claim())
    );
});

// ============================================================================
// 3. Fetch Event: Routing & Caching Strategies
// ============================================================================
self.addEventListener('fetch', (event) => {
    const request = event.request;
    const url = new URL(request.url);

    // 1. Audio and Range requests: bypass cache completely to preserve native streaming
    // and prevent browser memory buffer exhaustion on large cloud audio streams (e.g. Cloudinary)
    const isRangeRequest = request.headers.has('range') || Boolean(request.headers.get('range'));
    const isAudioDestination = request.destination === 'audio' || request.destination === 'video';
    const isAudioFile = /\.(mp3|m4a|wav|ogg|aac|flac|webm|opus)($|\?)/i.test(url.pathname) ||
        /\.(mp3|m4a|wav|ogg|aac|flac|webm|opus)/i.test(request.url);
    const isCloudAudioHost = url.hostname.includes('cloudinary.com') ||
        url.hostname.includes('res.cloudinary.com') ||
        url.pathname.includes('/video/upload/') ||
        url.pathname.includes('/songs/') ||
        url.pathname.includes('/audio/');

    if (isRangeRequest || isAudioDestination || isAudioFile || isCloudAudioHost) {
        // Explicitly return without calling event.respondWith()!
        // This instructs the browser to handle the request natively through its HTTP/206
        // streaming pipeline directly from the network, preventing memory buffer crashes
        // and socket starvation after playing multiple consecutive songs.
        return;
    }

    // Never cache mutable API modification requests (POST, PUT, DELETE)
    if (request.method !== 'GET') {
        return;
    }

    // Bypass Firebase Authentication live service calls
    const isAuthApi = url.hostname.includes('identitytoolkit.googleapis.com') ||
        url.hostname.includes('securetoken.googleapis.com') ||
        url.hostname.includes('firebaseinstallations.googleapis.com');
    if (isAuthApi) {
        return;
    }

    // 2. HTML, CSS, and JS files: NETWORK-FIRST strategy
    // Always pulls latest UI updates and scripts; falls back to cache offline
    const isHtml = request.mode === 'navigate' ||
        request.destination === 'document' ||
        url.pathname.endsWith('.html') ||
        url.pathname === '/' ||
        url.pathname.endsWith('/');

    const isCss = request.destination === 'style' ||
        /\.css($|\?)/i.test(url.pathname) ||
        /\.css($|\?)/i.test(request.url);

    const isJs = request.destination === 'script' ||
        /\.js($|\?)/i.test(url.pathname) ||
        /\.js($|\?)/i.test(request.url);

    if (isHtml || isCss || isJs) {
        event.respondWith(
            fetch(request)
                .then((networkResponse) => {
                    if (networkResponse && networkResponse.status === 200) {
                        const copy = networkResponse.clone();
                        caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
                    }
                    return networkResponse;
                })
                .catch(() => {
                    return caches.match(request, { ignoreSearch: true }).then((cachedResponse) => {
                        if (cachedResponse) {
                            return cachedResponse;
                        }
                        if (isHtml) {
                            return caches.match('./index.html') || caches.match('./');
                        }
                    });
                })
        );
        return;
    }

    // 3. Static assets (fonts, images, icons): Stale-while-revalidate
    if (request.method === 'GET' && (
        url.origin === self.location.origin ||
        url.hostname.includes('fonts.googleapis.com') ||
        url.hostname.includes('fonts.gstatic.com') ||
        url.hostname.includes('unpkg.com')
    )) {
        // Guard: Never intercept audio or video streams in the static asset cache
        if (request.destination === 'audio' || request.destination === 'video') {
            return;
        }

        event.respondWith(
            caches.match(request, { ignoreSearch: true }).then((cachedResponse) => {
                const fetchPromise = fetch(request).then((networkResponse) => {
                    // Only cache successful full 200 OK responses (never partial 206 or audio streams)
                    if (networkResponse && networkResponse.status === 200) {
                        const contentType = networkResponse.headers.get('content-type') || '';
                        if (!contentType.includes('audio/') && !contentType.includes('video/')) {
                            const copy = networkResponse.clone();
                            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
                        }
                    }
                    return networkResponse;
                }).catch(() => cachedResponse);

                return cachedResponse || fetchPromise;
            })
        );
    }
});

// ============================================================================
// 4. Background Sync API: Replay pending network requests to backend
// ============================================================================
self.addEventListener('sync', (event) => {
    if (event.tag === SYNC_TAG_NAME) {
        console.log('[SW] Background sync event triggered for:', event.tag);
        event.waitUntil(processPendingSyncRequests());
    }
});

/**
 * Reads pending network requests from IndexedDB and re-dispatches them to the Flask backend.
 */
async function processPendingSyncRequests() {
    const db = await openWorkerDatabase();
    const pendingList = await getPendingRequests(db);

    if (!pendingList || pendingList.length === 0) {
        console.log('[SW] No pending sync requests in queue.');
        return;
    }

    console.log(`[SW] Replaying ${pendingList.length} queued network request(s)...`);

    for (const item of pendingList) {
        try {
            const response = await fetch(item.url, {
                method: item.method || 'POST',
                headers: item.headers || {
                    'Content-Type': 'application/json'
                },
                body: typeof item.data === 'string' ? item.data : JSON.stringify(item.data)
            });

            if (response.ok) {
                await deletePendingRequest(db, item.id);
                console.log(`[SW] Successfully synced pending request #${item.id} to ${item.url}`);
            } else {
                console.warn(`[SW] Backend returned ${response.status} for request #${item.id}. Keeping in queue.`);
                throw new Error(`Sync failed with HTTP ${response.status}`);
            }
        } catch (err) {
            console.error(`[SW] Network failure during background sync for #${item.id}:`, err);
            // Re-throw so the browser retries the sync when conditions allow
            throw err;
        }
    }
}

// --- IndexedDB Worker Helpers ---
function openWorkerDatabase() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(SYNC_DB_NAME, SYNC_DB_VERSION);
        req.onupgradeneeded = (e) => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains(SYNC_STORE_NAME)) {
                db.createObjectStore(SYNC_STORE_NAME, { keyPath: 'id', autoIncrement: true });
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

function getPendingRequests(db) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(SYNC_STORE_NAME, 'readonly');
        const store = tx.objectStore(SYNC_STORE_NAME);
        const req = store.getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
    });
}

function deletePendingRequest(db, id) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(SYNC_STORE_NAME, 'readwrite');
        const store = tx.objectStore(SYNC_STORE_NAME);
        const req = store.delete(id);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
    });
}
