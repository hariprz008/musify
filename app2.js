/**
 * Mucify - Web Player Master JavaScript (app2.js)
 * Consolidated, production-grade JavaScript for the Mucify Web Player.
 * Includes defensive DOM safety, audio playback controls, view routing,
 * All Songs view, playlist CRUD operations, contextual menus, keyboard controls,
 * local storage persistence, and cross-origin audio playback handling.
 */

// --- 1. Database of Songs (Imported via ES6 Module from songs.js) ---
import { songs as rawSongs } from './songs.js';

// Defensive sanitization: ensure songs is a clean array of valid song objects with ids
export const songs = (Array.isArray(rawSongs) ? rawSongs : [])
    .filter(s => s && typeof s === 'object' && s.id);

// Expose on window for inter-module synchronization (e.g. state-sync.js, debugging)
if (typeof window !== 'undefined') {
    window.songs = songs;
}

// --- 2. State & Storage Initialization ---
let likedSongIds = JSON.parse(localStorage.getItem('mucify_liked_songs')) || [];
let listeningHistory = JSON.parse(localStorage.getItem('mucify_listening_history')) || [];
let songPlayCounts = {};
try {
    songPlayCounts = JSON.parse(localStorage.getItem('mucify_play_counts')) || {};
} catch (e) {
    songPlayCounts = {};
}

// Migrate any legacy/typo song ID stored in user localStorage (e.g. song=47)
likedSongIds = likedSongIds.map(id => id === 'song=47' ? 'song-47' : id);
listeningHistory = listeningHistory.map(id => id === 'song=47' ? 'song-47' : id);
if (songPlayCounts['song=47']) {
    songPlayCounts['song-47'] = (songPlayCounts['song-47'] || 0) + songPlayCounts['song=47'];
    delete songPlayCounts['song=47'];
}

// Bootstrap play counts from listeningHistory if none recorded yet
if (Object.keys(songPlayCounts).length === 0 && Array.isArray(listeningHistory) && listeningHistory.length > 0) {
    listeningHistory.forEach((id, idx) => {
        songPlayCounts[id] = Math.max(1, listeningHistory.length - idx);
    });
    try {
        localStorage.setItem('mucify_play_counts', JSON.stringify(songPlayCounts));
    } catch (e) { }
}

let lastRecordedSongPlayId = null;

function recordSongPlay(songId) {
    if (!songId) return;
    songPlayCounts[songId] = (songPlayCounts[songId] || 0) + 1;
    lastRecordedSongPlayId = songId;
    try {
        localStorage.setItem('mucify_play_counts', JSON.stringify(songPlayCounts));
    } catch (e) {
        console.warn('[Mucify] Failed to save play counts:', e);
    }
    renderTopTracks();
}

const defaultPlaylists = {
    "liked": {
        name: "Liked Songs",
        desc: "Your collection of favorite tracks.",
        art: "liked",
        songs: likedSongIds
    }
};

let playlists = JSON.parse(localStorage.getItem('mucify_playlists'));
if (!playlists) {
    playlists = { ...defaultPlaylists };
} else {
    playlists["liked"] = defaultPlaylists["liked"];
    // Remove any legacy default dummy mock playlists from existing storage
    delete playlists["playlist-1"];
    delete playlists["playlist-2"];
    delete playlists["playlist-3"];
}
localStorage.setItem('mucify_playlists', JSON.stringify(playlists));

function savePlaylists() {
    localStorage.setItem('mucify_playlists', JSON.stringify(playlists));
    if (window.MucifyDB && typeof window.MucifyDB.savePlaylists === 'function') {
        window.MucifyDB.savePlaylists(playlists);
    }
}

// Data Bridge for Firebase Firestore Cloud Synchronization
window.setMucifyData = function (cloudLikedSongIds, cloudPlaylists) {
    if (Array.isArray(cloudLikedSongIds)) {
        likedSongIds = cloudLikedSongIds;
        localStorage.setItem('mucify_liked_songs', JSON.stringify(likedSongIds));
    }
    if (cloudPlaylists && typeof cloudPlaylists === 'object') {
        playlists = cloudPlaylists;
        if (!playlists["liked"]) {
            playlists["liked"] = {
                name: "Liked Songs",
                desc: "Your collection of favorite tracks.",
                art: "liked",
                songs: likedSongIds
            };
        } else {
            playlists["liked"].songs = likedSongIds;
        }
        localStorage.setItem('mucify_playlists', JSON.stringify(playlists));
    }

    // Refresh UI views with the loaded cloud data
    if (typeof renderSidebarPlaylists === 'function') renderSidebarPlaylists();
    if (typeof renderLikedSongsView === 'function' && currentView === 'liked') renderLikedSongsView();
    if (typeof renderLibraryView === 'function' && currentView === 'library') renderLibraryView();
    if (typeof renderHomeView === 'function') renderHomeView();
    if (typeof syncLikeButtons === 'function' && songs && songs[currentSongIndex]) {
        syncLikeButtons(songs[currentSongIndex].id);
    }
};

window.getMucifyData = function () {
    return {
        likedSongIds: likedSongIds || [],
        playlists: playlists || defaultPlaylists
    };
};

window.resetMucifyDataOnLogout = function () {
    likedSongIds = [];
    localStorage.setItem('mucify_liked_songs', JSON.stringify([]));
    playlists = {
        ...defaultPlaylists,
        "liked": { ...defaultPlaylists["liked"], songs: [] }
    };
    localStorage.setItem('mucify_playlists', JSON.stringify(playlists));
    if (typeof renderSidebarPlaylists === 'function') renderSidebarPlaylists();
    if (typeof renderLikedSongsView === 'function') renderLikedSongsView();
    if (typeof renderHomeView === 'function') renderHomeView();
    if (typeof syncLikeButtons === 'function' && songs && songs[currentSongIndex]) {
        syncLikeButtons(songs[currentSongIndex].id);
    }
};

// --- 3. Audio & Player Variables ---
let audio = (typeof document !== 'undefined') ? document.getElementById('audio-player') : null;
let originalQueue = [...songs];
let currentQueue = [...songs];
let userQueue = []; // Explicitly queued songs ("Play Next", "Add to Queue")
let currentSongIndex = 0;
let isPlaying = false;
let isChangingTrack = false;
let isShuffle = false;
let repeatMode = 'off'; // 'off' | 'all' | 'one'
let volume = parseFloat(localStorage.getItem('mucify_volume')) || 0.7;
let isMuted = false;
let previousVolume = volume;
let isDraggingProgress = false;
let playbackHistory = [];

/**
 * Fisher-Yates (Knuth) Shuffle Algorithm
 * Produces an unbiased random permutation of the given array without mutating the original.
 * @template T
 * @param {T[]} array
 * @returns {T[]} Shuffled shallow copy
 */
function fisherYatesShuffle(array) {
    if (!Array.isArray(array)) return [];
    const arr = [...array];
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const temp = arr[i];
        arr[i] = arr[j];
        arr[j] = temp;
    }
    return arr;
}
window.fisherYatesShuffle = fisherYatesShuffle;

// Screen Wake Lock helper for uninterrupted playback in background & mobile
let screenWakeLock = null;
async function requestScreenWakeLock() {
    if ('wakeLock' in navigator && !screenWakeLock) {
        try {
            screenWakeLock = await navigator.wakeLock.request('screen');
            screenWakeLock.addEventListener('release', () => {
                screenWakeLock = null;
            });
        } catch (e) { }
    }
}

function releaseScreenWakeLock() {
    if (screenWakeLock) {
        try {
            screenWakeLock.release();
        } catch (e) { }
        screenWakeLock = null;
    }
}

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && isPlaying) {
        requestScreenWakeLock();
    }
});

// ============================================================================
// STARTUP CONFIGURATION & PERSISTENCE KEYS
// ============================================================================
// Feature 2: Random Start Option
// Set ENABLE_RANDOM_START to true if you want the app to select a random song
// from the playlist array on startup instead of starting at index 0 or restoring
// the last played song.
const ENABLE_RANDOM_START = false;

// LocalStorage Keys
const STORAGE_KEY_CURRENT_INDEX = 'mucify_current_song_index';
const STORAGE_KEY_CURRENT_SONG_ID = 'mucify_current_song_id';
const STORAGE_KEY_RANDOM_START = 'mucify_random_start';

// Expose variables globally for inter-module synchronization (e.g. state-sync.js)
window.ENABLE_RANDOM_START = ENABLE_RANDOM_START;
window.songs = songs;
window.currentSongIndex = currentSongIndex;
window.currentQueue = currentQueue;
window.originalQueue = originalQueue;
window.userQueue = userQueue;
window.isShuffle = isShuffle;

/**
 * Programmatic toggle helper for Random Start on startup.
 * Can be called from the browser console: window.setRandomStartOnBoot(true)
 * @param {boolean} enabled
 */
function setRandomStartOnBoot(enabled) {
    try {
        localStorage.setItem(STORAGE_KEY_RANDOM_START, enabled ? 'true' : 'false');
        console.log(`[Mucify] Random start on boot set to: ${enabled}`);
    } catch (e) {
        console.warn('[Mucify] Failed to save random start preference:', e);
    }
}
window.setRandomStartOnBoot = setRandomStartOnBoot;

// Navigation History Stack
let viewHistory = [{ view: 'home', playlistId: null }];
let historyIndex = 0;
let currentView = 'home';
let activePlaylistId = null;

// --- Picture-in-Picture & Mini-Player Global State & Helpers ---
let pipWindow = null;
let miniPlayerNode = null;
let isMiniPlayerOpen = false;
let isMiniScrubbing = false;
let miniPlayerMode = (typeof localStorage !== 'undefined' && localStorage.getItem('mucify_mini_player_mode')) || 'artwork';

// --- Albums & Music Directors Discography State ---
let albumsMode = 'directors'; // 'directors' | 'movies'
let albumsSortBy = 'count-desc'; // 'count-desc' | 'name-asc' | 'name-desc' | 'count-asc'
let albumsSearchQuery = '';
let selectedAlbumGroup = null;
let albumTracksSortBy = 'default';

// --- Queue Drag & Toast State ---
let toastTimeoutId = null;
let draggedUpcomingIndex = null;

// --- Mobile Sheet & PWA State ---
let activeSheetDismissTimeout = null;
let deferredPwaPrompt = null;

// --- Generic Debounce Utility & Search Debouncer ---
function debounce(fn, delay = 300) {
    let timer = null;
    let lastArgs = null;
    let lastThis = null;

    const debounced = function (...args) {
        lastArgs = args;
        lastThis = this;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
            timer = null;
            fn.apply(lastThis, lastArgs);
        }, delay);
    };

    debounced.cancel = function () {
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
    };

    debounced.flush = function () {
        if (timer) {
            clearTimeout(timer);
            timer = null;
            if (lastArgs) {
                fn.apply(lastThis, lastArgs);
            }
        }
    };

    return debounced;
}

let debouncedSearch = debounce((source) => {
    if (typeof executeSearch === 'function') {
        executeSearch(source);
    }
}, 300);

function getMiniEl(id) {
    if (!miniPlayerNode) {
        miniPlayerNode = document.getElementById('floating-mini-player') ||
            (pipWindow && pipWindow.document ? pipWindow.document.getElementById('floating-mini-player') : null);
    }
    if (id === 'floating-mini-player') return miniPlayerNode;
    if (miniPlayerNode) {
        const found = miniPlayerNode.querySelector('#' + id);
        if (found) return found;
    }
    if (pipWindow && pipWindow.document) {
        const pipFound = pipWindow.document.getElementById(id);
        if (pipFound) return pipFound;
    }
    return document.getElementById(id);
}

function refreshIcons(container) {
    if (typeof lucide === 'undefined') return;
    try {
        if (container) {
            lucide.createIcons({ root: container });
        } else {
            lucide.createIcons();
            if (pipWindow && pipWindow.document) {
                lucide.createIcons({ root: pipWindow.document });
            }
        }
    } catch (_) { }
}

// --- 4. DOM Elements Cache ---
let elPlayPauseBtn = null;
let elPlayPauseIcon = null;
let elPrevBtn = null;
let elNextBtn = null;
let elShuffleBtn = null;
let elRepeatBtn = null;
let elProgressBar = null;
let elProgressFill = null;
let elProgressThumb = null;
let elTimeCurrent = null;
let elTimeTotal = null;
let elVolumeBar = null;
let elVolumeFill = null;
let elVolumeThumb = null;
let elVolumeBtn = null;
let elVolumeIcon = null;
let elPlayerArt = null;
let elPlayerTitle = null;
let elPlayerArtist = null;
let elPlayerLikeBtn = null;
let elNavBack = null;
let elNavForward = null;
let elHeaderSearchBar = null;
let elSearchInput = null;
let elClearSearchBtn = null;
let elProfileMenu = null;
let elProfileDropdown = null;
let elScrollContainer = null;
let elMainHeader = null;
let elBtnNowPlaying = null;
let elNowPlayingPanel = null;
let elCloseNowPlaying = null;

function queryDOMElements() {
    if (!audio && typeof document !== 'undefined') audio = document.getElementById('audio-player');
    if (typeof document === 'undefined') return;
    elPlayPauseBtn = document.getElementById('btn-play-pause');
    elPlayPauseIcon = document.getElementById('play-pause-icon');
    elPrevBtn = document.getElementById('btn-prev');
    elNextBtn = document.getElementById('btn-next');
    elShuffleBtn = document.getElementById('btn-shuffle');
    elRepeatBtn = document.getElementById('btn-repeat');
    elProgressBar = document.getElementById('progress-track') || document.getElementById('progress-bar');
    elProgressFill = document.getElementById('progress-fill');
    elProgressThumb = document.getElementById('elProgressThumb');
    elTimeCurrent = document.getElementById('time-current');
    elTimeTotal = document.getElementById('time-total');
    elVolumeBar = document.getElementById('volume-track') || document.getElementById('volume-bar');
    elVolumeFill = document.getElementById('volume-fill');
    elVolumeThumb = document.getElementById('elVolumeThumb');
    elVolumeBtn = document.getElementById('btn-mute') || document.getElementById('btn-volume');
    elVolumeIcon = document.getElementById('volume-icon');
    elPlayerArt = document.getElementById('player-art');
    elPlayerTitle = document.getElementById('player-title');
    elPlayerArtist = document.getElementById('player-artist');
    elPlayerLikeBtn = document.getElementById('player-like-btn');
    elNavBack = document.getElementById('nav-back');
    elNavForward = document.getElementById('nav-forward');
    elHeaderSearchBar = document.getElementById('header-search-bar');
    elSearchInput = document.getElementById('search-input');
    elClearSearchBtn = document.getElementById('clear-search-btn');
    elProfileMenu = document.querySelector('.profile-menu');
    elProfileDropdown = document.getElementById('profile-dropdown-menu');
    elScrollContainer = document.getElementById('scroll-container');
    elMainHeader = document.querySelector('.main-header');
    elBtnNowPlaying = document.getElementById('btn-now-playing');
    elNowPlayingPanel = document.getElementById('now-playing-panel');
    elCloseNowPlaying = document.getElementById('close-now-playing');
}
if (typeof document !== 'undefined') {
    queryDOMElements();
}

// --- SVG Icons & State UI Handlers ---
const PLAY_TRIANGLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="#000000" stroke="#000000" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-play play-icon-triangle" id="play-pause-icon"><polygon points="6 3 20 12 6 21 6 3"/></svg>`;

const PAUSE_LINES_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="#000000" stroke="#000000" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-pause pause-icon-lines" id="play-pause-icon"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>`;

const VOLUME_HIGH_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-volume-2" id="volume-icon"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`;

const VOLUME_LOW_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-volume-1" id="volume-icon"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>`;

const VOLUME_MUTED_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-volume-x" id="volume-icon"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="22" x2="16" y1="9" y2="15"/><line x1="16" x2="22" y1="9" y2="15"/></svg>`;

function updatePlayPauseUI(playing) {
    const isActuallyPlaying = (typeof playing === 'boolean') ? playing : Boolean(audio && !audio.paused);
    isPlaying = isActuallyPlaying;

    if (elPlayPauseBtn) {
        if (isActuallyPlaying) {
            // Play State: Apply play state classes & switch icon source/innerHTML to pause lines
            elPlayPauseBtn.classList.remove('pause-state', 'is-paused', 'paused');
            elPlayPauseBtn.classList.add('play-state', 'is-playing', 'playing');
            elPlayPauseBtn.setAttribute('title', 'Pause');
            elPlayPauseBtn.setAttribute('aria-label', 'Pause');
            elPlayPauseBtn.innerHTML = PAUSE_LINES_SVG;
        } else {
            // Pause State: Apply pause state classes & switch icon source/innerHTML to play triangle
            elPlayPauseBtn.classList.remove('play-state', 'is-playing', 'playing');
            elPlayPauseBtn.classList.add('pause-state', 'is-paused', 'paused');
            elPlayPauseBtn.setAttribute('title', 'Play');
            elPlayPauseBtn.setAttribute('aria-label', 'Play');
            elPlayPauseBtn.innerHTML = PLAY_TRIANGLE_SVG;
        }
    }

    const mobilePlayBtn = document.getElementById('mobile-btn-play-pause');
    if (mobilePlayBtn) {
        if (isActuallyPlaying) {
            mobilePlayBtn.classList.remove('pause-state');
            mobilePlayBtn.classList.add('play-state');
            mobilePlayBtn.setAttribute('title', 'Pause');
            mobilePlayBtn.innerHTML = PAUSE_LINES_SVG;
        } else {
            mobilePlayBtn.classList.remove('play-state');
            mobilePlayBtn.classList.add('pause-state');
            mobilePlayBtn.setAttribute('title', 'Play');
            mobilePlayBtn.innerHTML = PLAY_TRIANGLE_SVG;
        }
    }

    const miniPlayBtn = getMiniEl('mini-btn-play');
    if (miniPlayBtn) {
        miniPlayBtn.setAttribute('title', isActuallyPlaying ? 'Pause' : 'Play');
        miniPlayBtn.innerHTML = isActuallyPlaying ? PAUSE_LINES_SVG : PLAY_TRIANGLE_SVG;
    }
}

/**
 * Updates the player UI elements with song title, artist, and image source.
 * @param {string} songTitle - The title of the song
 * @param {string} artistName - The name of the artist
 * @param {string} imageSource - The URL/path to the album cover image
 */
function updatePlayerDetails(songTitle, artistName, imageSource) {
    const artElement = document.getElementById('player-art');
    const titleElement = document.getElementById('player-title');
    const artistElement = document.getElementById('player-artist');

    if (artElement) artElement.src = imageSource;
    if (titleElement) titleElement.textContent = songTitle;
    if (artistElement) artistElement.textContent = artistName;
}

// Utility to safely escape HTML string values
function escapeHTML(str) {
    if (!str) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

// --- 5. Application Initialization ---
function initializeMucifyApp() {
    if (window._mucifyAppInitialized) return;
    window._mucifyAppInitialized = true;

    queryDOMElements();
    if (typeof setupMusicControlsBridge === 'function') {
        setupMusicControlsBridge();
    }
    if (typeof initNativeMusicControlsListener === 'function') {
        initNativeMusicControlsListener();
    }
    // Request notification permissions using @capacitor/local-notifications
    if (typeof requestLocalNotificationPermissions === 'function') {
        requestLocalNotificationPermissions();
    }
    initAudio();
    initEventListeners();
    renderSidebarPlaylists();
    renderHomeView();
    syncVolumeUI();
    setGreeting();
    initPwaAndMobileApp();
    initMiniPlayer();

    if (window.lucide && typeof window.lucide.createIcons === 'function') {
        window.lucide.createIcons();
    }

    if (songs.length > 0) {
        let initialIndex = 0;

        // Check if Random Start alternative is active (via code constant or localStorage toggle)
        const isRandomStart = ENABLE_RANDOM_START || localStorage.getItem(STORAGE_KEY_RANDOM_START) === 'true';

        if (isRandomStart) {
            // Feature 2: Random Start Option - select random song from playlist array
            initialIndex = Math.floor(Math.random() * songs.length);
            console.log(`[Mucify] Random Start active: selected song #${initialIndex} ("${songs[initialIndex].title}")`);
        } else {
            // Feature 1: Local Storage Persistence - check localStorage first
            let foundSaved = false;

            // 1. Direct saved index lookup
            const savedIndexRaw = localStorage.getItem(STORAGE_KEY_CURRENT_INDEX);
            if (savedIndexRaw !== null) {
                const parsed = parseInt(savedIndexRaw, 10);
                if (!isNaN(parsed) && parsed >= 0 && parsed < songs.length) {
                    initialIndex = parsed;
                    foundSaved = true;
                }
            }

            // 2. Fallback: match by saved song ID (handles playlist reordering safely)
            if (!foundSaved) {
                const savedSongId = localStorage.getItem(STORAGE_KEY_CURRENT_SONG_ID);
                if (savedSongId) {
                    const idIndex = songs.findIndex(s => s && s.id === savedSongId);
                    if (idIndex !== -1) {
                        initialIndex = idIndex;
                        foundSaved = true;
                    }
                }
            }

            // 3. Fallback: check app state sync cache if present
            if (!foundSaved) {
                try {
                    const savedState = JSON.parse(localStorage.getItem('mucify_app_state_v1'));
                    if (savedState && typeof savedState.activeSongIndex === 'number' && songs[savedState.activeSongIndex]) {
                        initialIndex = savedState.activeSongIndex;
                        foundSaved = true;
                    }
                } catch (e) { }
            }

            if (foundSaved) {
                console.log(`[Mucify] Restored last played song from localStorage: #${initialIndex} ("${songs[initialIndex].title}")`);
            } else {
                console.log(`[Mucify] No saved song found in localStorage. Starting at index 0 ("${songs[0].title}")`);
            }
        }

        currentSongIndex = initialIndex;
        window.currentSongIndex = initialIndex;
        loadSong(songs[initialIndex], false);
    }

    // Mark Mucify as fully initialized and dispatch ready event for state-sync.js
    window._mucifyAppInitialized = true;
    if (typeof document !== 'undefined') {
        document.dispatchEvent(new CustomEvent('mucify:ready'));
    }
    if (typeof window !== 'undefined' && typeof window.restoreAppState === 'function') {
        window.restoreAppState();
    }
}

// --- 6. Audio Setup & Handlers ---
/**
 * Synchronizes cover/vinyl disc rotation animations across desktop, mobile, and album views.
 * @param {boolean} isRunning - true to spin, false to pause at current angle
 */
function updateSpinningCovers(isRunning) {
    const targets = document.querySelectorAll(
        '#player-art, #mobile-player-art, .mobile-player-art-wrapper img, .albums-vinyl-disc, .spinning-cover'
    );
    targets.forEach(el => {
        if (!el) return;
        if (isRunning) {
            el.classList.add('is-playing', 'spinning');
            el.classList.remove('is-paused', 'paused');
            el.style.animationPlayState = 'running';
        } else {
            el.classList.remove('is-playing', 'spinning');
            el.classList.add('is-paused', 'paused');
            el.style.animationPlayState = 'paused';
        }
    });
}

/**
 * Resets spinning cover animations when a track ends or stops.
 */
function resetSpinningCovers() {
    const targets = document.querySelectorAll(
        '#player-art, #mobile-player-art, .mobile-player-art-wrapper img, .albums-vinyl-disc, .spinning-cover'
    );
    targets.forEach(el => {
        if (!el) return;
        el.classList.remove('is-playing', 'spinning', 'is-paused', 'paused');
        el.style.animationPlayState = 'paused';
    });
}

/**
 * Starts all UI animations (button states, playing GIFs, spinning covers).
 * Bound strictly to the native HTML5 Audio 'play' event.
 */
function startUIAnimations() {
    isPlaying = true;
    updatePlayPauseUI(true);
    updateActiveRowHighlight();
    updateSpinningCovers(true);

    const queueGif = document.querySelector('.queue-track-row.now-playing-row .playing-gif');
    if (queueGif) queueGif.style.display = 'block';

    if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'playing';
    }
}

/**
 * Stops or pauses all UI animations (button states, playing GIFs, spinning covers).
 * Bound strictly to the native HTML5 Audio 'pause' event.
 */
function stopUIAnimations() {
    if (isChangingTrack) return;
    isPlaying = false;
    updatePlayPauseUI(false);
    updateActiveRowHighlight();
    updateSpinningCovers(false);

    const queueGif = document.querySelector('.queue-track-row.now-playing-row .playing-gif');
    if (queueGif) queueGif.style.display = 'none';

    if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'paused';
    }
}

/**
 * Resets all UI animations when a track reaches the end.
 * Bound strictly to the native HTML5 Audio 'ended' event.
 */
function resetUIAnimations() {
    stopUIAnimations();
    resetSpinningCovers();
}

function initAudio() {
    if (!audio || audio._isInitialized) return;
    audio._isInitialized = true;
    audio.volume = isMuted ? 0 : volume;
    audio.muted = isMuted;

    // Register Media Session API Action Handlers early
    if (typeof initMediaSession === 'function') {
        initMediaSession();
    }

    // 1. Play Event: Start all UI animations (spinning covers, playing GIFs, button states)
    audio.addEventListener('play', () => {
        isChangingTrack = false;
        startUIAnimations();
        if (typeof updateMediaSessionPositionState === 'function') {
            updateMediaSessionPositionState(true);
        }
    });

    // Handle 'playing' event for when playback resumes after buffering
    audio.addEventListener('playing', () => {
        isChangingTrack = false;
        if ('mediaSession' in navigator) {
            navigator.mediaSession.playbackState = 'playing';
        }
        if (typeof updateMediaSessionPositionState === 'function') {
            updateMediaSessionPositionState(true);
        }
    });

    // 2. Pause Event: Stop / pause all UI animations (unless transitioning tracks)
    audio.addEventListener('pause', () => {
        // If transient pause occurred during track switching (audio.load()), ignore it
        // so background MediaSession playbackState remains active ('playing')
        if (isChangingTrack) return;
        stopUIAnimations();
    });

    // 3. Ended Event: Smoothly transition to next track without pausing background mediaSession
    audio.addEventListener('ended', () => {
        // Do NOT call resetUIAnimations() / stopUIAnimations() here because that sets
        // mediaSession.playbackState to 'paused' and stops background play on mobile!
        resetSpinningCovers();
        if (repeatMode === 'one') {
            audio.currentTime = 0;
            playAudio();
        } else {
            nextSong(true);
        }
    });

    // 4. loadedmetadata Event: Format duration into min/sec, update total time label, set seek bar max
    audio.addEventListener('loadedmetadata', () => {
        const duration = audio.duration;
        if (duration && !isNaN(duration) && isFinite(duration) && duration > 0) {
            const formattedTotal = formatTime(duration);
            if (elTimeTotal) elTimeTotal.textContent = formattedTotal;
            const mTotal = document.getElementById('mobile-time-total');
            if (mTotal) mTotal.textContent = formattedTotal;

            // Set max value on <input type="range"> seek elements
            const rangeInputs = document.querySelectorAll(
                'input[type="range"].seek-bar, input[type="range"].seek-bar-input, #seek-bar, #mobile-seek-bar, .progress-track input[type="range"], .progress-bar-wrapper input[type="range"]'
            );
            rangeInputs.forEach(input => {
                input.min = '0';
                input.max = duration.toString();
                input.step = '0.1';
            });
        }
        if (typeof updateMediaSessionPositionState === 'function') {
            updateMediaSessionPositionState(true);
        }
    });

    // Handle duration changes dynamically if streaming or loaded in chunks
    audio.addEventListener('durationchange', () => {
        const duration = audio.duration;
        if (duration && !isNaN(duration) && isFinite(duration) && duration > 0) {
            const formattedTotal = formatTime(duration);
            if (elTimeTotal) elTimeTotal.textContent = formattedTotal;
            const mTotal = document.getElementById('mobile-time-total');
            if (mTotal) mTotal.textContent = formattedTotal;

            const rangeInputs = document.querySelectorAll(
                'input[type="range"].seek-bar, input[type="range"].seek-bar-input, #seek-bar, #mobile-seek-bar, .progress-track input[type="range"], .progress-bar-wrapper input[type="range"]'
            );
            rangeInputs.forEach(input => {
                input.max = duration.toString();
            });
        }
        if (typeof updateMediaSessionPositionState === 'function') {
            updateMediaSessionPositionState(true);
        }
    });

    // 5. timeupdate Event: Format currentTime into min/sec, update current time label, update seek bar slider
    audio.addEventListener('timeupdate', () => {
        if (typeof updateMiniPlayerProgress === 'function') {
            updateMiniPlayerProgress();
        }
        const currentTime = audio.currentTime || 0;
        const duration = audio.duration || (currentQueue[currentSongIndex] && currentQueue[currentSongIndex].durationSec) || 0;

        // Format and display current elapsed time
        const formattedCurrent = formatTime(currentTime);
        if (elTimeCurrent) elTimeCurrent.textContent = formattedCurrent;
        const mCurrent = document.getElementById('mobile-time-current');
        if (mCurrent) mCurrent.textContent = formattedCurrent;

        // Ensure total time is displayed if loadedmetadata was delayed
        if (duration > 0 && elTimeTotal && (elTimeTotal.textContent === '0:00' || elTimeTotal.textContent === '')) {
            const formattedTotal = formatTime(duration);
            elTimeTotal.textContent = formattedTotal;
            const mTotal = document.getElementById('mobile-time-total');
            if (mTotal) mTotal.textContent = formattedTotal;
        }

        // Only update slider position if the user is not actively dragging it
        if (!isDraggingProgress) {
            // Update <input type="range"> value so the slider moves forward as song plays
            const rangeInputs = document.querySelectorAll(
                'input[type="range"].seek-bar, input[type="range"].seek-bar-input, #seek-bar, #mobile-seek-bar, .progress-track input[type="range"], .progress-bar-wrapper input[type="range"]'
            );
            rangeInputs.forEach(input => {
                if (duration > 0 && (!input.max || input.max === '0' || input.max === '100')) {
                    input.max = duration.toString();
                }
                input.value = currentTime.toString();
            });

            // Update custom progress bar fill and thumb
            if (duration > 0) {
                const pct = Math.min(100, Math.max(0, (currentTime / duration) * 100));
                if (elProgressFill) elProgressFill.style.width = `${pct}%`;
                if (elProgressThumb) elProgressThumb.style.left = `${pct}%`;

                const mFill = document.getElementById('mobile-progress-fill');
                const mThumb = document.getElementById('mobileProgressThumb');
                if (mFill) mFill.style.width = `${pct}%`;
                if (mThumb) mThumb.style.left = `${pct}%`;
            }
        }

        if (typeof updateMediaSessionPositionState === 'function') {
            updateMediaSessionPositionState();
        }
    });

    audio.addEventListener('error', (e) => {
        const currentSong = currentQueue[currentSongIndex] || window.currentSong;
        if (!currentSong) return;

        console.warn(`[Audio] Audio loading error for "${currentSong.title}" (${audio.src}):`, e);

        // 1. Try local asset fallback if available and not yet tried
        if (!audio._hasTriedLocalFallback && currentSong.localUrl) {
            audio._hasTriedLocalFallback = true;
            console.log(`[Audio] Trying local fallback for "${currentSong.title}": ${currentSong.localUrl}`);
            audio.src = resolveAudioUrl(currentSong.localUrl);
            audio.load();
            playAudio();
            return;
        }

        // 2. Local fallback either failed or does not exist: auto-advance to next song so music does not halt
        audio._hasTriedLocalFallback = false;
        if (typeof showToast === 'function') {
            showToast(`Could not play "${currentSong.title}". Skipping to next track...`);
        }
        setTimeout(() => {
            nextSong(true);
        }, 400);
    });
}

// --- Helper: Safely resolve audio URLs for GitHub Pages & Web Hosts ---
function resolveAudioUrl(url) {
    if (!url) return '';
    // Already an absolute HTTP/HTTPS or data URL
    if (/^(https?:|\/\/|data:|blob:)/i.test(url)) {
        return url;
    }
    // For relative paths like 'songs/...', resolve properly with URL encoding for GitHub Pages
    try {
        let pathname = window.location.pathname;
        if (!pathname.endsWith('/') && !pathname.includes('.')) {
            pathname += '/';
        }
        const basePath = pathname.substring(0, pathname.lastIndexOf('/') + 1);
        const baseUrl = window.location.origin + basePath;
        const cleanPath = url.split('/').map(segment => encodeURIComponent(decodeURIComponent(segment))).join('/');
        return new URL(cleanPath, baseUrl).href;
    } catch (e) {
        return encodeURI(url);
    }
}
// --- 7. Playback Control Functions ---
function loadSong(song, shouldPlay = true) {
    if (!song || !audio) return;

    isChangingTrack = true;
    audio._hasTriedLocalFallback = false;
    window.currentSong = song;

    if (currentQueue[currentSongIndex] && currentQueue[currentSongIndex]?.id === song?.id) {
        // Already pointing accurately
    } else {
        const queueIdx = currentQueue.findIndex(s => s && s.id === song?.id);
        if (queueIdx !== -1) {
            currentSongIndex = queueIdx;
        } else {
            currentQueue.splice(currentSongIndex, 0, song);
            if (originalQueue && !originalQueue.some(s => s && s.id === song?.id)) {
                originalQueue.splice(currentSongIndex, 0, song);
            }
        }
    }
    window.currentSongIndex = currentSongIndex;
    window.currentQueue = currentQueue;
    window.originalQueue = originalQueue;
    window.userQueue = userQueue;

    try {
        const masterIdx = songs.findIndex(s => s && s.id === song?.id);
        const indexToSave = masterIdx !== -1 ? masterIdx : currentSongIndex;
        localStorage.setItem(STORAGE_KEY_CURRENT_INDEX, indexToSave.toString());
        if (song?.id) localStorage.setItem(STORAGE_KEY_CURRENT_SONG_ID, song.id);
    } catch (e) { }

    try {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
    } catch (e) { }

    audio.src = resolveAudioUrl(song.url);
    audio.load();

    if (typeof setupMusicControlsBridge === 'function') {
        setupMusicControlsBridge();
    }

    // 1. CREATE NOTIFICATION EXACTLY ONCE HERE
    if (window.MusicControls) {
        window.MusicControls.create({
            track: song.title || 'Now Playing',
            artist: song.artist || 'Musicify',
            album: song.album || 'Musicify Library',
            cover: song.cover || '',
            isPlaying: shouldPlay,
            hasPrev: true,
            hasNext: true,
            hasClose: true,
            ticker: `Playing ${song.title || 'track'}`
        }, function () {
            console.log('Plugin loaded successfully');
            if (typeof initNativeMusicControlsListener === 'function') {
                initNativeMusicControlsListener();
            }
        }, function (error) {
            console.error('Plugin failed:', error);
        });
    }

    if (elTimeCurrent) elTimeCurrent.textContent = '0:00';
    const mCurrent = document.getElementById('mobile-time-current');
    if (mCurrent) mCurrent.textContent = '0:00';

    const initialTotal = song.duration || (song.durationSec ? formatTime(song.durationSec) : '0:00');
    if (elTimeTotal) elTimeTotal.textContent = initialTotal;
    const mTotal = document.getElementById('mobile-time-total');
    if (mTotal) mTotal.textContent = initialTotal;

    if (elProgressFill) elProgressFill.style.width = '0%';
    if (elProgressThumb) elProgressThumb.style.left = '0%';
    const mFill = document.getElementById('mobile-progress-fill');
    const mThumb = document.getElementById('mobileProgressThumb');
    if (mFill) mFill.style.width = '0%';
    if (mThumb) mThumb.style.left = '0%';

    document.querySelectorAll('input[type="range"].seek-bar, input[type="range"].seek-bar-input, #seek-bar, #mobile-seek-bar, .progress-track input[type="range"]').forEach(input => {
        input.value = '0';
        if (song.durationSec) input.max = song.durationSec.toString();
    });

    if (elPlayerArt) elPlayerArt.src = song.cover;
    if (elPlayerTitle) elPlayerTitle.textContent = song.title;
    if (elPlayerArtist) elPlayerArtist.textContent = song.artist;

    syncLikeButtons(song?.id);
    syncMobileFullPlayer(song);
    updateNowPlayingPanel(song);
    updateActiveRowHighlight();

    syncMediaSession(song);
    if (shouldPlay && 'mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'playing';
    }

    if (typeof syncMiniPlayerCurrentTrack === 'function') syncMiniPlayerCurrentTrack();

    if (song && song.id) {
        if (shouldPlay) recordSongPlay(song.id);
        listeningHistory = [song.id, ...listeningHistory.filter(id => id && id !== song.id)].slice(0, 20);
        try {
            localStorage.setItem('mucify_listening_history', JSON.stringify(listeningHistory));
        } catch (e) { }
    }

    if (currentView === 'queue') renderQueueView();

    if (shouldPlay) {
        playAudio();
    } else {
        isChangingTrack = false;
        pauseAudio();
    }
}
window.loadSong = loadSong;

function playAudio() {
    if (!audio) return;
    const currentSong = currentQueue[currentSongIndex] || window.currentSong;
    if (currentSong && currentSong.id && lastRecordedSongPlayId !== currentSong.id) {
        recordSongPlay(currentSong.id);
    }

    requestScreenWakeLock();

    if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'playing';
    }

    if (typeof setupMusicControlsBridge === 'function') {
        setupMusicControlsBridge();
    }

    // Native Media Notification creation on play
    if (window.MusicControls) {
        const activeTrack = currentSong || (songs && songs[0]) || {};
        window.MusicControls.create({
            track: activeTrack.title || 'Now Playing',
            artist: activeTrack.artist || 'Musicify',
            album: activeTrack.album || 'Musicify Library',
            cover: activeTrack.cover || '',
            isPlaying: true,
            hasPrev: true,
            hasNext: true,
            hasClose: true,
            ticker: `Playing ${activeTrack.title || 'track'}`
        }, function () {
            console.log('Plugin loaded successfully');
            if (typeof initNativeMusicControlsListener === 'function') {
                initNativeMusicControlsListener();
            }
        }, function (error) {
            console.error('Plugin failed:', error);
        });
    }

    // 2. ONLY UPDATE THE NATIVE NOTIFICATION, DO NOT RECREATE
    if (window.MusicControls && typeof window.MusicControls.updateIsPlaying === 'function') {
        window.MusicControls.updateIsPlaying(true);
    }

    const playPromise = audio.play();
    if (playPromise !== undefined) {
        playPromise.then(() => {
            isChangingTrack = false;
            if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
            if (window.MusicControls && typeof window.MusicControls.updateIsPlaying === 'function') {
                window.MusicControls.updateIsPlaying(true);
            }
            if (typeof updateMediaSessionPositionState === 'function') updateMediaSessionPositionState(true);
        }).catch(err => {
            if (audio.readyState >= 2) {
                audio.play().then(() => {
                    isChangingTrack = false;
                    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
                    if (window.MusicControls && typeof window.MusicControls.updateIsPlaying === 'function') {
                        window.MusicControls.updateIsPlaying(true);
                    }
                }).catch(e => { isChangingTrack = false; });
            } else {
                const onCanPlay = () => {
                    audio.removeEventListener('canplay', onCanPlay);
                    audio.play().then(() => {
                        isChangingTrack = false;
                        if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
                        if (window.MusicControls && typeof window.MusicControls.updateIsPlaying === 'function') {
                            window.MusicControls.updateIsPlaying(true);
                        }
                    }).catch(e => {
                        isChangingTrack = false;
                        stopUIAnimations();
                    });
                };
                audio.addEventListener('canplay', onCanPlay, { once: true });
            }
        });
    }
}

function pauseAudio() {
    if (!audio) return;
    isChangingTrack = false;
    audio.pause();
    releaseScreenWakeLock();
    stopUIAnimations();
    if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'paused';
    }
    if (typeof setupMusicControlsBridge === 'function') {
        setupMusicControlsBridge();
    }
    // 3. ONLY UPDATE NOTIFICATION TO PAUSED
    if (window.MusicControls && typeof window.MusicControls.updateIsPlaying === 'function') {
        window.MusicControls.updateIsPlaying(false);
    }
}

function playSong(songUrl) {
    if (!audio) {
        if (typeof initAudio === 'function') initAudio();
    }
    if (!audio) return;
    audio.src = resolveAudioUrl(songUrl);
    audio.load();
    playAudio();
}
window.playSong = playSong;

function togglePlay() {
    if (!audio) {
        if (typeof initAudio === 'function') initAudio();
    }
    if (!audio) return;

    if (!audio.src || audio.src === '' || audio.src === window.location.href) {
        if (currentQueue && currentQueue.length > 0) {
            loadSong(currentQueue[currentSongIndex || 0], true);
            return;
        } else if (songs && songs.length > 0) {
            originalQueue = [...songs];
            currentQueue = [...songs];
            currentSongIndex = 0;
            loadSong(currentQueue[0], true);
            return;
        }
    }

    if (audio.paused) {
        playAudio();
    } else {
        pauseAudio();
    }
}

function togglePlayPause() {
    togglePlay();
}
window.togglePlay = togglePlay;
window.togglePlayPause = togglePlayPause;

function updateShuffleUI() {
    const targets = [
        elShuffleBtn,
        document.getElementById('mobile-btn-shuffle'),
        typeof getMiniEl === 'function' ? getMiniEl('mini-btn-shuffle') : document.getElementById('mini-btn-shuffle'),
        document.getElementById('album-detail-shuffle-btn'),
        document.getElementById('playlist-shuffle-btn'),
        document.getElementById('liked-shuffle-btn')
    ];

    targets.forEach(btn => {
        if (!btn) return;
        btn.classList.toggle('active', Boolean(isShuffle));
        const icon = btn.querySelector('svg, i');
        if (icon) {
            icon.style.color = isShuffle ? 'var(--primary-green)' : '';
        }
    });

    const mShuffle = document.getElementById('mobile-btn-shuffle');
    if (mShuffle) mShuffle.classList.toggle('active', Boolean(isShuffle));
}

function prevSong() {
    if (!audio) return;
    if (audio.currentTime > 3) {
        audio.currentTime = 0;
        if (typeof updateMediaSessionPositionState === 'function') {
            updateMediaSessionPositionState(true);
        }
        return;
    }

    if (currentQueue.length === 0) return;

    if (currentSongIndex > 0) {
        currentSongIndex--;
    } else {
        currentSongIndex = Math.max(0, currentQueue.length - 1);
    }

    window.currentSongIndex = currentSongIndex;
    loadSong(currentQueue[currentSongIndex], true);
    if (typeof currentView !== 'undefined' && currentView === 'queue' && typeof renderQueueView === 'function') {
        renderQueueView();
    }
}

function nextSong(isAutoAdvance = false) {
    // 1. High Priority: Play explicitly user-queued songs first ("Play Next", "Add to Queue")
    if (userQueue.length > 0) {
        const nextTrack = userQueue.shift();
        window.userQueue = userQueue;
        loadSong(nextTrack, true);
        if (typeof currentView !== 'undefined' && currentView === 'queue' && typeof renderQueueView === 'function') {
            renderQueueView();
        }
        return;
    }

    if (currentQueue.length === 0) {
        currentQueue = [...(originalQueue && originalQueue.length > 0 ? originalQueue : songs)];
        currentSongIndex = 0;
        loadSong(currentQueue[0], true);
        return;
    }

    // 2. Play next track from current queue without repeats
    if (currentSongIndex >= currentQueue.length - 1) {
        // Reached the end of the current randomized queue / playlist
        if (isShuffle) {
            // True Shuffle cycle complete: All songs have played through without repetition.
            // Generate a fresh randomized cycle using Fisher-Yates for continuous playback
            currentQueue = fisherYatesShuffle([...(originalQueue && originalQueue.length > 0 ? originalQueue : songs)]);
            currentSongIndex = 0;
        } else {
            // Loop back to track 0 in chronological order so music never abruptly dies
            currentSongIndex = 0;
        }
    } else {
        currentSongIndex++;
    }

    window.currentQueue = currentQueue;
    window.currentSongIndex = currentSongIndex;
    loadSong(currentQueue[currentSongIndex], true);
    if (typeof currentView !== 'undefined' && currentView === 'queue' && typeof renderQueueView === 'function') {
        renderQueueView();
    }
}

function toggleShuffle() {
    isShuffle = !isShuffle;
    window.isShuffle = isShuffle;
    updateShuffleUI();

    if (!originalQueue || originalQueue.length === 0) {
        originalQueue = [...songs];
    }

    const currentTrack = currentQueue[currentSongIndex] || originalQueue[0];

    if (isShuffle) {
        // --- Spotify-Style True Shuffle ON ---
        // 1. Preserve Current Track: The currently playing song remains active at index 0.
        // 2. Fisher-Yates Algorithm: Randomize all other remaining songs in originalQueue.
        // 3. No Repeats: Shuffled remaining songs are queued after currentTrack.
        if (currentTrack) {
            const curOriginalIdx = originalQueue.findIndex(s => s && s.id === currentTrack.id);
            let remainingSongs = [];
            if (curOriginalIdx !== -1) {
                remainingSongs = originalQueue.filter((_, idx) => idx !== curOriginalIdx);
            } else {
                remainingSongs = originalQueue.filter(s => s && currentTrack?.id && s.id !== currentTrack.id);
            }

            const shuffledRemaining = fisherYatesShuffle(remainingSongs);
            currentQueue = [currentTrack, ...shuffledRemaining];
            currentSongIndex = 0;
        } else {
            currentQueue = fisherYatesShuffle([...originalQueue]);
            currentSongIndex = 0;
        }

        playbackHistory = currentTrack?.id ? [currentTrack.id] : [];
        showToast("Shuffle turned on");
    } else {
        // --- Spotify-Style Shuffle OFF ---
        // Seamlessly revert back to original chronological order,
        // continuing from the current track's original index.
        currentQueue = [...originalQueue];
        if (currentTrack) {
            const originalIdx = originalQueue.findIndex(s => s && s.id === currentTrack.id);
            currentSongIndex = originalIdx !== -1 ? originalIdx : 0;
        } else {
            currentSongIndex = 0;
        }

        playbackHistory = [];
        showToast("Shuffle turned off");
    }

    window.originalQueue = originalQueue;
    window.currentQueue = currentQueue;
    window.currentSongIndex = currentSongIndex;

    // Refresh queue view if currently open to reflect updated ordering immediately
    if (typeof currentView !== 'undefined' && currentView === 'queue' && typeof renderQueueView === 'function') {
        renderQueueView();
    }
}
window.toggleShuffle = toggleShuffle;
window.nextSong = nextSong;
window.prevSong = prevSong;

function toggleRepeat() {
    if (repeatMode === 'off') {
        repeatMode = 'all';
    } else if (repeatMode === 'all') {
        repeatMode = 'one';
    } else {
        repeatMode = 'off';
    }

    const isActive = (repeatMode !== 'off');
    const buttons = [elRepeatBtn, document.getElementById('mobile-btn-repeat'), getMiniEl('mini-btn-repeat')];

    buttons.forEach(btn => {
        if (!btn) return;
        btn.classList.toggle('active', isActive);
        btn.classList.toggle('repeat-one', repeatMode === 'one');
        const icon = btn.querySelector('svg, i');
        if (icon) icon.style.color = isActive ? 'var(--primary-green)' : '';

        let badge = btn.querySelector('.repeat-one-badge');
        if (repeatMode === 'one') {
            if (!badge) {
                badge = document.createElement('span');
                badge.className = 'repeat-one-badge';
                badge.textContent = '1';
                btn.style.position = 'relative';
                btn.appendChild(badge);
            }
            badge.style.display = 'flex';
            btn.setAttribute('title', 'Repeat One Track');
        } else {
            if (badge) badge.style.display = 'none';
            if (repeatMode === 'all') {
                btn.setAttribute('title', 'Repeat All Tracks');
            } else {
                btn.setAttribute('title', 'Enable Repeat');
            }
        }
    });
}

// --- 8. Liking & Favorites ---
function toggleLikeSong(songId) {
    if (likedSongIds.includes(songId)) {
        likedSongIds = likedSongIds.filter(id => id !== songId);
    } else {
        likedSongIds.push(songId);
    }
    localStorage.setItem('mucify_liked_songs', JSON.stringify(likedSongIds));
    playlists["liked"].songs = likedSongIds;
    savePlaylists();

    if (window.MucifyDB && typeof window.MucifyDB.saveLikedSongs === 'function') {
        window.MucifyDB.saveLikedSongs(likedSongIds);
    }

    syncLikeButtons(songId);

    if (currentView === 'liked') {
        renderLikedSongsView();
    } else if (currentView === 'library') {
        renderLibraryView();
    } else if (currentView === 'all-songs') {
        renderAllSongsView();
    }
}

function syncLikeButtons(songId) {
    const isLiked = likedSongIds.includes(songId);
    const currentSong = currentQueue[currentSongIndex];

    // 1. Desktop / Mini-player Like button
    if (currentSong && currentSong.id === songId && elPlayerLikeBtn) {
        elPlayerLikeBtn.classList.toggle('liked', isLiked);
        const icon = elPlayerLikeBtn.querySelector('svg, i');
        if (icon) {
            if (isLiked) {
                icon.setAttribute('fill', 'var(--primary-green)');
                icon.setAttribute('color', 'var(--primary-green)');
            } else {
                icon.removeAttribute('fill');
                icon.setAttribute('color', 'currentColor');
            }
        }
    }

    // Mini-player Like button
    const miniLikeBtn = getMiniEl('mini-btn-like');
    if (currentSong && currentSong.id === songId && miniLikeBtn) {
        miniLikeBtn.classList.toggle('liked', isLiked);
        miniLikeBtn.innerHTML = `<i data-lucide="heart" ${isLiked ? 'fill="var(--primary-green)" color="var(--primary-green)"' : ''} class="small-icon"></i>`;
        refreshIcons(miniLikeBtn);
    }

    // 2. Mobile Full Player Like button
    const mLikeBtn = document.getElementById('mobile-player-like-btn');
    if (currentSong && currentSong.id === songId && mLikeBtn) {
        mLikeBtn.classList.toggle('liked', isLiked);
        const icon = mLikeBtn.querySelector('svg, i');
        if (icon) {
            if (isLiked) {
                icon.setAttribute('fill', 'var(--primary-green)');
                icon.setAttribute('color', 'var(--primary-green)');
            } else {
                icon.removeAttribute('fill');
                icon.setAttribute('color', 'currentColor');
            }
        }
    }

    // 3. Mobile Action Sheet Header Like button
    const sheetLikeBtn = document.getElementById('mobile-sheet-header-like-btn');
    const targetSong = (songs || []).find(s => s && s.id === songId);
    if (sheetLikeBtn && targetSong) {
        const sheetTitle = document.getElementById('mobile-sheet-title');
        if (sheetTitle && sheetTitle.textContent === targetSong.title) {
            sheetLikeBtn.classList.toggle('liked', isLiked);
            const icon = sheetLikeBtn.querySelector('svg, i');
            if (icon) {
                if (isLiked) {
                    icon.setAttribute('fill', 'var(--primary-green)');
                    icon.setAttribute('color', 'var(--primary-green)');
                } else {
                    icon.removeAttribute('fill');
                    icon.setAttribute('color', 'currentColor');
                }
            }
        }
    }

    // 4. Mobile Action Sheet list item (if open)
    const sheetActionLike = document.querySelector('.sheet-action-item.like-toggle');
    if (sheetActionLike && targetSong) {
        const sheetTitle = document.getElementById('mobile-sheet-title');
        if (sheetTitle && sheetTitle.textContent === targetSong.title) {
            sheetActionLike.classList.toggle('active-item', isLiked);
            sheetActionLike.innerHTML = isLiked ?
                `<i data-lucide="heart" fill="var(--primary-green)" color="var(--primary-green)"></i> <span>Remove from Liked Songs</span>` :
                `<i data-lucide="heart"></i> <span>Save to Liked Songs</span>`;
            refreshIcons(miniLikeBtn);
        }
    }

    // 5. Track rows across all views and queue
    document.querySelectorAll(`.row-action-btn[data-song-id="${songId}"], .queue-table-row[data-song-id="${songId}"] .row-action-btn`).forEach(btn => {
        btn.classList.toggle('liked', isLiked);
        const icon = btn.querySelector('svg, i');
        if (icon) {
            if (isLiked) {
                icon.setAttribute('fill', 'var(--primary-green)');
                icon.setAttribute('color', 'var(--primary-green)');
            } else {
                icon.removeAttribute('fill');
                icon.setAttribute('color', 'currentColor');
            }
        }
    });
}

function playSongFromContext(index, customQueue = null) {
    if (customQueue && Array.isArray(customQueue) && customQueue.length > 0) {
        originalQueue = [...customQueue];
    } else if (!originalQueue || originalQueue.length === 0) {
        originalQueue = [...songs];
    }
    userQueue = []; // Reset explicit user queue on new album/playlist selection

    const safeIndex = Math.max(0, Math.min(index, originalQueue.length - 1));
    const selectedSong = originalQueue[safeIndex] || songs[0];

    if (isShuffle) {
        // True Shuffle (Spotify-style):
        // Active track is the clicked song, remaining songs are randomized with Fisher-Yates
        const remaining = originalQueue.filter((_, idx) => idx !== safeIndex);
        const shuffled = fisherYatesShuffle(remaining);
        currentQueue = [selectedSong, ...shuffled];
        currentSongIndex = 0;
    } else {
        currentQueue = [...originalQueue];
        currentSongIndex = safeIndex;
    }

    window.originalQueue = originalQueue;
    window.currentQueue = currentQueue;
    window.userQueue = userQueue;
    window.currentSongIndex = currentSongIndex;
    loadSong(currentQueue[currentSongIndex], true);
    if (typeof currentView !== 'undefined' && currentView === 'queue' && typeof renderQueueView === 'function') {
        renderQueueView();
    }
}

function playPlaylist(playlistId) {
    const list = playlists[playlistId];
    if (!list || list.songs.length === 0) return;

    const playlistSongs = (songs || []).filter(s => s && list?.songs?.includes(s.id));
    if (playlistSongs.length > 0) {
        playSongFromContext(0, playlistSongs);
    }
}

// --- 9. Navigation / Routing Logic & Mobile Helpers ---
function openMobileDrawer() {
    const drawer = document.getElementById('mobile-drawer');
    const backdrop = document.getElementById('mobile-drawer-backdrop');
    if (drawer) drawer.classList.add('open');
    if (backdrop) backdrop.classList.add('open');
    try {
        history.pushState({ modal: 'drawer' }, '');
    } catch (e) { }
}

function closeMobileDrawer() {
    const drawer = document.getElementById('mobile-drawer');
    const backdrop = document.getElementById('mobile-drawer-backdrop');
    if (drawer) drawer.classList.remove('open');
    if (backdrop) backdrop.classList.remove('open');
}

function openMobileFullPlayer() {
    const player = document.getElementById('mobile-full-player');
    if (player) {
        player.classList.add('open');
        syncMobileFullPlayer();
        try {
            history.pushState({ modal: 'fullPlayer' }, '');
        } catch (e) { }
    }
}

function closeMobileFullPlayer() {
    const player = document.getElementById('mobile-full-player');
    if (player) player.classList.remove('open');
}

function syncMobileFullPlayer(song) {
    const s = song || (currentQueue && currentQueue[currentSongIndex]);
    if (!s) return;

    const mArt = document.getElementById('mobile-player-art');
    const mTitle = document.getElementById('mobile-player-title');
    const mArtist = document.getElementById('mobile-player-artist');
    const mGlow = document.getElementById('mobile-player-bg-glow');
    const mContext = document.getElementById('mobile-player-context');
    const mLikeBtn = document.getElementById('mobile-player-like-btn');

    if (mArt) mArt.src = s.cover;
    if (mTitle) mTitle.textContent = s.title;
    if (mArtist) mArtist.textContent = s.artist;
    if (mGlow) mGlow.style.backgroundImage = `url("${s.cover}")`;

    if (mContext) {
        if (activePlaylistId === 'liked') {
            mContext.textContent = 'Liked Songs';
        } else if (activePlaylistId && playlists[activePlaylistId]) {
            mContext.textContent = playlists[activePlaylistId].name;
        } else if (currentView === 'albums' && selectedAlbumGroup) {
            mContext.textContent = selectedAlbumGroup.title;
        } else {
            mContext.textContent = 'Mucify Library';
        }
    }

    if (mLikeBtn) {
        const isLiked = Boolean(s?.id && likedSongIds.includes(s.id));
        mLikeBtn.classList.toggle('liked', isLiked);
        const icon = mLikeBtn.querySelector('svg, i');
        if (icon) {
            if (isLiked) {
                icon.setAttribute('fill', 'var(--primary-green)');
                icon.setAttribute('color', 'var(--primary-green)');
            } else {
                icon.removeAttribute('fill');
                icon.setAttribute('color', 'currentColor');
            }
        }
    }

    const mShuffle = document.getElementById('mobile-btn-shuffle');
    if (mShuffle) mShuffle.classList.toggle('active', isShuffle);

    const mRepeat = document.getElementById('mobile-btn-repeat');
    if (mRepeat) mRepeat.classList.toggle('active', repeatMode !== 'off');
}

function navigate(viewName, addToHistory = true, playlistId = null) {
    if (!viewName) return;

    // Automatically close album detail view if currently open on any navigation tab switch
    if (selectedAlbumGroup) {
        selectedAlbumGroup = null;
        const detailContainer = document.getElementById('album-detail-container');
        if (detailContainer) {
            detailContainer.classList.remove('active');
            detailContainer.style.display = 'none';
        }
        const overviewContainer = document.getElementById('albums-overview-container');
        if (overviewContainer && viewName === 'albums') {
            overviewContainer.style.display = 'block';
        }
        if (window.history.state?.view === 'album') {
            try {
                window.history.replaceState({ view: viewName }, '', window.location.pathname);
            } catch (e) { }
        }
    }

    document.querySelectorAll('.content-view').forEach(view => {
        if (view) view.style.display = 'none';
    });

    document.querySelectorAll('.nav-item').forEach(item => {
        item?.classList?.remove('active');
    });
    document.querySelectorAll('.playlist-nav-item').forEach(item => {
        item?.classList?.remove('active');
    });

    currentView = viewName;
    activePlaylistId = playlistId;
    if (elHeaderSearchBar) elHeaderSearchBar.style.display = 'none';

    // Synchronize active highlights across navigation components (sidebar, drawer, mobile bottom nav)
    document.querySelectorAll(`[data-view="${viewName}"]`).forEach(el => {
        el?.classList?.add('active');
    });

    // Auto-close mobile drawer on view selection
    closeMobileDrawer();

    if (viewName === 'home') {
        const homeView = document.getElementById('home-view');
        if (homeView) homeView.style.display = 'block';
        setGreeting();
        renderHomeView();
    } else if (viewName === 'search') {
        const searchView = document.getElementById('search-view');
        if (searchView) searchView.style.display = 'block';
        if (elHeaderSearchBar) elHeaderSearchBar.style.display = 'none';
        const inViewInput = document.getElementById('search-view-input');
        setTimeout(() => {
            if (inViewInput) inViewInput.focus();
        }, 50);
        handleSearch(null, true);
    } else if (viewName === 'library') {
        const libView = document.getElementById('library-view');
        if (libView) libView.style.display = 'block';
        renderLibraryView();
    } else if (viewName === 'all-songs') {
        const allSongsView = document.getElementById('all-songs-view');
        if (allSongsView) allSongsView.style.display = 'block';
        renderAllSongsView();
    } else if (viewName === 'albums') {
        const albumsView = document.getElementById('albums-view');
        if (albumsView) albumsView.style.display = 'block';
        if (!playlistId) {
            selectedAlbumGroup = null;
        }
        renderAlbumsView();
    } else if (viewName === 'liked' || (viewName === 'playlist' && playlistId === 'liked')) {
        const likedView = document.getElementById('liked-songs-view');
        if (likedView) likedView.style.display = 'block';
        activePlaylistId = 'liked';
        currentView = 'liked';
        renderLikedSongsView();
    } else if (viewName === 'playlist' && playlistId) {
        const plView = document.getElementById('playlist-view');
        if (plView) plView.style.display = 'block';

        const sidebarPlItem = document.querySelector(`.playlist-nav-item[data-playlist-id="${playlistId}"]`);
        if (sidebarPlItem) sidebarPlItem.classList.add('active');

        renderPlaylistView(playlistId);
    } else if (viewName === 'queue') {
        const queueView = document.getElementById('queue-view');
        if (queueView) queueView.style.display = 'block';
        renderQueueView();
    }

    // Trigger subtle fade + upward lift animation on mobile tab switch
    const targetView = document.getElementById(`${viewName}-view`) ||
        (viewName === 'all-songs' ? document.getElementById('all-songs-view') : null) ||
        (viewName === 'liked' ? document.getElementById('liked-songs-view') : null);
    if (targetView) {
        targetView.classList.remove('tab-switch-enter');
        void targetView.offsetWidth; // Force reflow to restart CSS animation cleanly
        targetView.classList.add('tab-switch-enter');
    }

    const btnQueue = document.getElementById('btn-queue');
    if (btnQueue) {
        btnQueue.classList.toggle('active', viewName === 'queue');
    }

    if (elScrollContainer) elScrollContainer.scrollTop = 0;
    if (elMainHeader) elMainHeader.classList.remove('scrolled');

    if (addToHistory) {
        if (historyIndex < viewHistory.length - 1) {
            viewHistory.splice(historyIndex + 1);
        }
        viewHistory.push({ view: viewName, playlistId: playlistId });
        historyIndex = viewHistory.length - 1;

        // Push browser History state for mobile swipe/back gesture support on playlists
        if (viewName === 'playlist' || viewName === 'liked') {
            const plId = (viewName === 'liked' || playlistId === 'liked') ? 'liked' : playlistId;
            try {
                history.pushState(
                    { view: 'playlist', id: plId },
                    '',
                    '#playlist-' + encodeURIComponent(plId)
                );
            } catch (e) {
                console.warn('[History] pushState failed for playlist:', e);
            }
        }
    }

    updateNavArrowStates();
    updateActiveRowHighlight();
}
window.navigate = navigate;

function closePlaylistView(fromPopState = false) {
    if (currentView !== 'playlist' && currentView !== 'liked') return;

    if (!fromPopState && window.history.state?.view === 'playlist') {
        try {
            window.history.back();
            return;
        } catch (e) {
            console.warn('[History] history.back() failed, falling back to manual close:', e);
        }
    }

    let targetView = 'library';
    if (viewHistory && historyIndex > 0) {
        for (let i = historyIndex - 1; i >= 0; i--) {
            const h = viewHistory[i];
            if (h && h.view !== 'playlist' && h.view !== 'liked') {
                targetView = h.view;
                break;
            }
        }
    }
    navigate(targetView, false);
}
window.closePlaylistView = closePlaylistView;

function updateNavArrowStates() {
    if (!elNavBack || !elNavForward) return;
    elNavBack.disabled = (historyIndex === 0);
    elNavForward.disabled = (historyIndex === viewHistory.length - 1);

    elNavBack.style.opacity = elNavBack.disabled ? '0.4' : '1';
    elNavForward.style.opacity = elNavForward.disabled ? '0.4' : '1';
}

function navBack() {
    if (historyIndex > 0) {
        historyIndex--;
        const state = viewHistory[historyIndex];
        if (typeof state === 'string') {
            navigate(state, false);
        } else {
            navigate(state.view, false, state.playlistId);
        }
    }
}

function navForward() {
    if (historyIndex < viewHistory.length - 1) {
        historyIndex++;
        const state = viewHistory[historyIndex];
        if (typeof state === 'string') {
            navigate(state, false);
        } else {
            navigate(state.view, false, state.playlistId);
        }
    }
}

// --- 10. View Rendering Logic ---
function renderTopTracks() {
    const grid = document.getElementById('home-top-tracks-grid');
    if (!grid) return;

    // Filter songs that have recorded plays (> 0) and sort by play count descending
    const playedSongs = (songs || [])
        .filter(s => s && s.id && (songPlayCounts[s.id] || 0) > 0)
        .sort((a, b) => {
            const countDiff = (songPlayCounts[b?.id] || 0) - (songPlayCounts[a?.id] || 0);
            if (countDiff !== 0) return countDiff;
            const idxA = listeningHistory.indexOf(a?.id);
            const idxB = listeningHistory.indexOf(b?.id);
            if (idxA !== -1 && idxB !== -1) return idxA - idxB;
            return 0;
        });

    let topTracks = [];
    if (playedSongs.length > 0) {
        // Show up to 5 songs that the user hears most of the time
        topTracks = playedSongs.slice(0, 5);
    } else {
        // Default top 5 curated tracks when no playback history exists yet
        const defaultIndices = [7, 11, 4, 2, 0];
        topTracks = defaultIndices.map(i => songs[i]).filter(Boolean).slice(0, 5);
    }

    grid.innerHTML = '';

    topTracks.forEach((song) => {
        if (!song || !song.id) return;
        const songIdx = songs.findIndex(s => s && s.id === song.id);
        const count = songPlayCounts[song.id] || 0;
        const card = document.createElement('div');
        card.className = 'music-card';
        card.setAttribute('data-song-id', song.id);
        card.setAttribute('data-song-index', songIdx);

        card.innerHTML = `
            <div class="card-art-wrapper">
                <img src="${escapeHTML(song.cover)}" alt="${escapeHTML(song.title)}" class="card-img" loading="lazy">
                <button class="play-card-btn hover-reveal" title="Play ${escapeHTML(song.title)}">
                    <i data-lucide="play" class="play-card-icon"></i>
                </button>
            </div>
            <div class="card-metadata">
                <h3>${escapeHTML(song.title)}</h3>
                <p>${escapeHTML(song.artist)}${count > 0 ? ` • ${count} ${count === 1 ? 'play' : 'plays'}` : ''}</p>
            </div>
        `;

        card.addEventListener('click', (e) => {
            const playBtn = e.target.closest('.play-card-btn');
            const currentSong = currentQueue[currentSongIndex];
            if (currentSong && currentSong.id === song.id && playBtn) {
                e.stopPropagation();
                togglePlay();
            } else {
                if (songIdx !== -1) {
                    playSongFromContext(songIdx, songs);
                }
            }
        });

        card.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            showSongContextMenu(song.id, e.clientX, e.clientY);
        });

        grid.appendChild(card);
    });

    if (typeof lucide !== 'undefined') {
        lucide.createIcons();
    }
}

function renderHomeView() {
    // 1. Render Top Tracks shelf cards dynamically (most heard songs, up to 5)
    renderTopTracks();

    // 2. Render User Playlists shelf cards dynamically (only user-created playlists)
    const moodGrid = document.getElementById('home-mood-boosters-grid');
    const playlistsShelf = document.getElementById('home-playlists-shelf');
    if (moodGrid) {
        moodGrid.innerHTML = '';
        const userPlaylistKeys = Object.keys(playlists).filter(key => key !== 'liked');
        if (userPlaylistKeys.length === 0) {
            if (playlistsShelf) playlistsShelf.style.display = 'none';
        } else {
            if (playlistsShelf) playlistsShelf.style.display = 'block';
            userPlaylistKeys.forEach(key => {
                const pl = playlists[key];
                const card = document.createElement('div');
                card.className = 'music-card playlist-card';
                card.setAttribute('data-playlist-id', key);

                card.innerHTML = `
                    <div class="card-art-wrapper">
                        <img src="${escapeHTML(pl.art || 'assets/icons/icon-192.png')}" alt="${escapeHTML(pl.name)}" class="card-img">
                        <button class="play-card-btn hover-reveal"><i data-lucide="play" class="play-card-icon"></i></button>
                    </div>
                    <div class="card-metadata">
                        <h3>${escapeHTML(pl.name)}</h3>
                        <p>${escapeHTML(pl.desc || `${pl.songs.length} ${pl.songs.length === 1 ? 'song' : 'songs'}`)}</p>
                    </div>
                `;

                card.addEventListener('click', (e) => {
                    const playBtn = e.target.closest('.play-card-btn');
                    if (playBtn) {
                        e.stopPropagation();
                        playPlaylist(key);
                    } else {
                        navigate('playlist', true, key);
                    }
                });

                card.addEventListener('contextmenu', (e) => {
                    e.preventDefault();
                    showPlaylistContextMenu(key, e.clientX, e.clientY);
                });

                moodGrid.appendChild(card);
            });
        }
    }

    // 2. Sync Quick Grid playlist cards
    document.querySelectorAll('.quick-card[data-playlist-id]').forEach(card => {
        const plId = card.getAttribute('data-playlist-id');
        if (plId === 'liked') return;
        const pl = playlists[plId];
        if (pl) {
            card.style.display = 'flex';
            const titleSpan = card.querySelector('.quick-card-info span');
            if (titleSpan) titleSpan.textContent = pl.name;
            const img = card.querySelector('img');
            if (img) {
                img.src = pl.art;
                img.alt = pl.name;
            }
        } else {
            card.style.display = 'none';
        }
    });

    if (typeof lucide !== 'undefined') lucide.createIcons();
}

function showPlaylistContextMenu(playlistId, x, y) {
    if (!playlistId || playlistId === 'liked') return;
    const pl = playlists[playlistId];
    if (!pl) return;

    if (window.innerWidth <= 820) {
        openMobileActionSheetForPlaylist(playlistId);
        return;
    }

    let menu = document.getElementById('playlist-context-menu');
    if (!menu) {
        menu = document.createElement('div');
        menu.id = 'playlist-context-menu';
        menu.className = 'context-menu';
        document.body.appendChild(menu);
    }

    menu.innerHTML = '';

    // Play item
    const itemPlay = document.createElement('div');
    itemPlay.className = 'context-menu-item';
    itemPlay.innerHTML = `<i data-lucide="play" style="width: 14px; height: 14px;"></i> <span>Play Playlist</span>`;
    itemPlay.addEventListener('click', (e) => {
        e.stopPropagation();
        menu.style.display = 'none';
        playPlaylist(playlistId);
    });
    menu.appendChild(itemPlay);

    // Rename item
    const itemRename = document.createElement('div');
    itemRename.className = 'context-menu-item';
    itemRename.innerHTML = `<i data-lucide="edit-3" style="width: 14px; height: 14px;"></i> <span>Rename Playlist</span>`;
    itemRename.addEventListener('click', async (e) => {
        e.stopPropagation();
        menu.style.display = 'none';
        const newName = await showPlaylistModal("Rename Playlist", pl.name);
        if (newName && newName.trim() !== '') {
            pl.name = newName.trim();
            savePlaylists();
            renderSidebarPlaylists();
            renderLibraryView();
            renderHomeView();
            if (activePlaylistId === playlistId) {
                renderPlaylistView(playlistId);
            }
        }
    });
    menu.appendChild(itemRename);

    // Delete item
    const itemDelete = document.createElement('div');
    itemDelete.className = 'context-menu-item danger';
    itemDelete.innerHTML = `<i data-lucide="trash-2" style="width: 14px; height: 14px;"></i> <span>Delete Playlist</span>`;
    itemDelete.addEventListener('click', (e) => {
        e.stopPropagation();
        menu.style.display = 'none';
        if (confirm(`Are you sure you want to delete the playlist "${pl.name}"?`)) {
            delete playlists[playlistId];
            savePlaylists();
            renderSidebarPlaylists();
            renderLibraryView();
            renderHomeView();
            if (activePlaylistId === playlistId) {
                navigate('home');
            }
        }
    });
    menu.appendChild(itemDelete);

    if (typeof lucide !== 'undefined') lucide.createIcons();

    menu.style.display = 'flex';
    menu.style.flexDirection = 'column';

    const menuWidth = 180;
    const menuHeight = 120;
    let finalX = x;
    let finalY = y;

    if (x + menuWidth > window.innerWidth) finalX = window.innerWidth - menuWidth - 10;
    if (y + menuHeight > window.innerHeight) finalY = window.innerHeight - menuHeight - 10;

    menu.style.left = `${finalX}px`;
    menu.style.top = `${finalY}px`;
}

function renderLibraryView() {
    const likedCount = likedSongIds.length;
    const countEl = document.getElementById('library-liked-count');
    if (countEl) countEl.textContent = `${likedCount} ${likedCount === 1 ? 'song' : 'songs'}`;

    const grid = document.getElementById('library-playlists-grid');
    if (!grid) return;

    const likedCard = grid.querySelector('.liked-songs-playlist-card');
    grid.innerHTML = '';
    if (likedCard) {
        grid.appendChild(likedCard);
        likedCard.style.cursor = 'pointer';
        likedCard.onclick = (e) => {
            e.stopPropagation();
            navigate('liked');
        };
        likedCard.onkeydown = (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                navigate('liked');
            }
        };
    }

    Object.keys(playlists).forEach(key => {
        if (key === 'liked') return;
        const pl = playlists[key];
        const card = document.createElement('div');
        card.className = 'music-card';
        card.setAttribute('data-playlist-id', key);

        card.innerHTML = `
            <div class="card-art-wrapper" style="position: relative;">
                <img src="${pl.art}" alt="${escapeHTML(pl.name)}" class="card-img">
                <button class="play-card-btn hover-reveal" title="Play playlist"><i data-lucide="play" class="play-card-icon"></i></button>
                <button class="playlist-card-more-btn" title="Playlist options" aria-label="Playlist options"><i data-lucide="more-vertical" style="width: 16px; height: 16px;"></i></button>
            </div>
            <div class="card-metadata">
                <h3>${escapeHTML(pl.name)}</h3>
                <p>${pl.songs.length} ${pl.songs.length === 1 ? 'song' : 'songs'}</p>
            </div>
        `;

        card.addEventListener('click', (e) => {
            const moreBtn = e.target.closest('.playlist-card-more-btn');
            const playBtn = e.target.closest('.play-card-btn');
            if (moreBtn) {
                e.stopPropagation();
                if (window.innerWidth <= 820) {
                    openMobileActionSheetForPlaylist(key);
                } else {
                    showPlaylistContextMenu(key, e.clientX, e.clientY);
                }
            } else if (playBtn) {
                e.stopPropagation();
                playPlaylist(key);
            } else {
                navigate('playlist', true, key);
            }
        });

        card.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            if (window.innerWidth <= 820) {
                openMobileActionSheetForPlaylist(key);
            } else {
                showPlaylistContextMenu(key, e.clientX, e.clientY);
            }
        });

        grid.appendChild(card);
    });

    if (typeof lucide !== 'undefined') lucide.createIcons();
}

function renderLikedSongsView() {
    const listBody = document.getElementById('liked-songs-list-body');
    const table = document.getElementById('liked-songs-table');
    const emptyMsg = document.getElementById('liked-empty-message');
    const statsCount = document.getElementById('liked-songs-count');
    if (!listBody || !table || !statsCount) return;

    listBody.innerHTML = '';
    const likedCount = likedSongIds.length;
    statsCount.textContent = `${likedCount} ${likedCount === 1 ? 'song' : 'songs'}`;

    if (likedCount === 0) {
        table.style.display = 'none';
        if (emptyMsg) emptyMsg.style.display = 'flex';
        return;
    }

    table.style.display = 'table';
    if (emptyMsg) emptyMsg.style.display = 'none';

    const likedSongs = (songs || []).filter(s => s && s.id && likedSongIds.includes(s.id));

    likedSongs.forEach((song, idx) => {
        if (!song || !song.id) return;
        const row = document.createElement('tr');
        row.setAttribute('data-song-id', song.id);
        const dateAdded = "Jul 5, 2026";

        row.innerHTML = `
            <td class="col-index">
                <span class="index-num">${idx + 1}</span>
                <div class="playing-gif"></div>
                <button class="table-row-play-btn"><i data-lucide="play" fill="#fff" color="#fff" class="small-icon"></i></button>
            </td>
            <td class="col-title">
                <img src="${song.cover}" alt="${escapeHTML(song.title)}">
                <div class="title-info">
                    <span class="song-name-cell">${escapeHTML(song.title)}</span>
                    <span class="song-artist-cell">${escapeHTML(song.artist)}</span>
                </div>
            </td>
            <td class="col-album">${escapeHTML(song.album)}</td>
            <td class="col-date">${dateAdded}</td>
            <td class="col-duration">${song.duration}</td>
            <td class="col-actions" style="display: flex; align-items: center; justify-content: flex-end; gap: 8px;">
                <button class="row-action-btn liked" data-song-id="${song.id}" title="Remove from Liked Songs">
                    <i data-lucide="heart" fill="var(--primary-green)" color="var(--primary-green)" class="small-icon"></i>
                </button>
                <button class="row-menu-btn" data-song-id="${song.id}" title="More options" style="color: var(--text-muted); padding: 4px; transition: var(--transition-fast); opacity: 0;"><i data-lucide="more-horizontal" class="small-icon"></i></button>
            </td>
        `;

        row.addEventListener('click', (e) => {
            const likeBtn = e.target.closest('.row-action-btn');
            const menuBtn = e.target.closest('.row-menu-btn');
            if (likeBtn) {
                e.stopPropagation();
                toggleLikeSong(song.id);
            } else if (menuBtn) {
                e.stopPropagation();
                showSongContextMenu(song.id, e.clientX, e.clientY);
            } else {
                playSongFromContext(idx, likedSongs);
            }
        });

        listBody.appendChild(row);
    });

    const likedShuffleBtn = document.getElementById('liked-shuffle-btn');
    if (likedShuffleBtn) {
        const newShuffleBtn = likedShuffleBtn.cloneNode(true);
        likedShuffleBtn.replaceWith(newShuffleBtn);
        newShuffleBtn.addEventListener('click', () => {
            const likedSongs = (songs || []).filter(s => s && s.id && likedSongIds.includes(s.id));
            if (likedSongs.length > 0) {
                isShuffle = true;
                window.isShuffle = isShuffle;
                updateShuffleUI();
                const shuffled = fisherYatesShuffle([...likedSongs]);
                playSongFromContext(0, shuffled);
            }
        });
    }

    const likedBackBtn = document.getElementById('liked-back-btn');
    if (likedBackBtn) {
        likedBackBtn.onclick = () => closePlaylistView(false);
    }

    if (typeof lucide !== 'undefined') lucide.createIcons();
}

// --- Queue Customization & Reordering Logic ---
function showToast(message) {
    let toast = document.getElementById('mucify-toast');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'mucify-toast';
        toast.className = 'mucify-toast';
        document.body.appendChild(toast);
    }
    toast.innerHTML = `<i data-lucide="info" style="width: 16px; height: 16px; color: var(--primary-green); flex-shrink: 0;"></i><span>${escapeHTML(message)}</span>`;
    if (typeof lucide !== 'undefined') lucide.createIcons();
    toast.style.display = 'flex';
    requestAnimationFrame(() => {
        toast.classList.add('show');
    });

    clearTimeout(toastTimeoutId);
    toastTimeoutId = setTimeout(() => {
        toast.classList.remove('show');
        setTimeout(() => {
            if (!toast.classList.contains('show')) {
                toast.style.display = 'none';
            }
        }, 300);
    }, 2400);
}

function formatTotalDuration(songList) {
    if (!songList || songList.length === 0) return '0 min';
    const totalSec = songList.reduce((acc, s) => {
        const secVal = Number(s.durationSec || s.durationsec);
        if (!isNaN(secVal) && secVal > 0) return acc + secVal;
        if (s.duration) {
            const parts = s.duration.split(':').map(Number);
            if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
                return acc + parts[0] * 60 + parts[1];
            }
        }
        return acc + 180;
    }, 0);
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    if (mins >= 60) {
        const hrs = Math.floor(mins / 60);
        const remMins = mins % 60;
        return `${hrs} hr ${remMins} min`;
    }
    return `${mins} min${secs > 0 ? ' ' + secs + 's' : ''}`;
}

function getUpcomingQueue() {
    const list = [];
    (Array.isArray(userQueue) ? userQueue : []).forEach((s, idx) => {
        if (s && s.id) {
            list.push({ song: s, isUserQueued: true, userIdx: idx });
        }
    });
    const upcomingContext = (Array.isArray(currentQueue) ? currentQueue : []).slice(currentSongIndex + 1);
    upcomingContext.forEach((s, idx) => {
        if (s && s.id) {
            list.push({ song: s, isUserQueued: false, contextIdx: currentSongIndex + 1 + idx });
        }
    });
    return list;
}

function reorderUpcomingQueue(fromIdx, toIdx) {
    const upcoming = getUpcomingQueue();
    if (fromIdx < 0 || fromIdx >= upcoming.length || toIdx < 0 || toIdx >= upcoming.length) return;
    if (fromIdx === toIdx) return;

    const movedSong = upcoming[fromIdx].song;

    // Moving strictly within user-queued section
    if (fromIdx < userQueue.length && toIdx < userQueue.length) {
        const [moved] = userQueue.splice(fromIdx, 1);
        userQueue.splice(toIdx, 0, moved);
    } else {
        // Flatten upcoming items into userQueue to guarantee user's exact customized order
        const songsInOrder = upcoming.map(item => item.song);
        const [moved] = songsInOrder.splice(fromIdx, 1);
        songsInOrder.splice(toIdx, 0, moved);

        userQueue = songsInOrder;
        currentQueue = currentQueue.slice(0, currentSongIndex + 1);
    }

    window.userQueue = userQueue;
    window.currentQueue = currentQueue;
    renderQueueView();
    showToast(`Moved "${movedSong.title}" to position #${toIdx + 1}`);
}

function shuffleUpcomingQueue() {
    const upcoming = getUpcomingQueue();
    if (upcoming.length <= 1) {
        showToast("Add more songs to queue to shuffle");
        return;
    }
    const songsInOrder = upcoming.map(item => item.song);
    userQueue = fisherYatesShuffle(songsInOrder);
    currentQueue = currentQueue.slice(0, currentSongIndex + 1);
    window.userQueue = userQueue;
    window.currentQueue = currentQueue;
    renderQueueView();
    showToast("Upcoming queue randomized");
}

function clearUpcomingQueue() {
    userQueue = [];
    currentQueue = currentQueue.slice(0, currentSongIndex + 1);
    window.userQueue = userQueue;
    window.currentQueue = currentQueue;
    renderQueueView();
    showToast("Upcoming queue cleared");
}

function openQueueAddModal() {
    const modal = document.getElementById('queue-add-modal');
    const input = document.getElementById('queue-add-search-input');
    if (!modal) return;
    modal.style.display = 'flex';
    if (input) {
        input.value = '';
        setTimeout(() => input.focus(), 60);
    }
    renderQueueAddModalList('');
}

function closeQueueAddModal() {
    const modal = document.getElementById('queue-add-modal');
    if (modal) modal.style.display = 'none';
}

function renderQueueAddModalList(query = '') {
    const listContainer = document.getElementById('queue-add-songs-list');
    if (!listContainer) return;
    listContainer.innerHTML = '';

    const q = (query || '').toLowerCase().trim();
    const filteredSongs = Array.isArray(songs) ? songs.filter(s => {
        if (!s || typeof s !== 'object') return false;
        if (!q) return true;
        const titleMatch = (s.title || '').toLowerCase().includes(q);
        const artistMatch = (s.artist || '').toLowerCase().includes(q);
        const albumMatch = (s.album || '').toLowerCase().includes(q);
        return titleMatch || artistMatch || albumMatch;
    }) : [];

    if (filteredSongs.length === 0) {
        listContainer.innerHTML = `<div style="color: var(--text-muted); text-align: center; padding: 28px; font-size: 13px;">No matching songs found${q ? ` for "${escapeHTML(q)}"` : ''}</div>`;
        return;
    }

    const upcomingIds = getUpcomingQueue().map(item => item?.song?.id).filter(Boolean);

    filteredSongs.forEach(song => {
        if (!song || !song.id) return;
        const item = document.createElement('div');
        item.className = 'queue-modal-item';

        const inQueue = upcomingIds.includes(song.id);

        item.innerHTML = `
            <div style="display: flex; align-items: center; gap: 12px; min-width: 0; flex: 1;">
                <img src="${song.cover}" alt="${escapeHTML(song.title)}" style="width: 40px; height: 40px; border-radius: 4px; object-fit: cover; flex-shrink: 0;">
                <div style="overflow: hidden; display: flex; flex-direction: column;">
                    <span style="font-size: 13px; font-weight: 600; color: #fff; text-overflow: ellipsis; overflow: hidden; white-space: nowrap;">${escapeHTML(song.title)}</span>
                    <span style="font-size: 12px; color: var(--text-muted); text-overflow: ellipsis; overflow: hidden; white-space: nowrap;">${escapeHTML(song.artist)} • ${escapeHTML(song.album)}</span>
                </div>
            </div>
            <div style="display: flex; align-items: center; gap: 8px; flex-shrink: 0;">
                ${inQueue ? '<span class="in-queue-badge">In Queue</span>' : ''}
                <button class="queue-modal-btn play-next" data-song-id="${song.id}" title="Play right after current song">
                    <i data-lucide="corner-down-right" style="width: 13px; height: 13px;"></i> Play Next
                </button>
                <button class="queue-modal-btn add-queue" data-song-id="${song.id}" title="Add to queue">
                    <i data-lucide="plus" style="width: 13px; height: 13px;"></i> Add
                </button>
            </div>
        `;

        item.querySelector('.play-next').addEventListener('click', (e) => {
            e.stopPropagation();
            userQueue.unshift(song);
            window.userQueue = userQueue;
            if (currentView === 'queue') renderQueueView();
            renderQueueAddModalList(document.getElementById('queue-add-search-input')?.value || '');
            showToast(`"${song.title}" set to play next`);
        });

        item.querySelector('.add-queue').addEventListener('click', (e) => {
            e.stopPropagation();
            userQueue.push(song);
            window.userQueue = userQueue;
            if (currentView === 'queue') renderQueueView();
            renderQueueAddModalList(document.getElementById('queue-add-search-input')?.value || '');
            showToast(`Added "${song.title}" to queue`);
        });

        listContainer.appendChild(item);
    });

    if (typeof lucide !== 'undefined') lucide.createIcons();
}

function renderQueueView() {
    const nowPlayingContainer = document.getElementById('queue-now-playing-container');
    const nextUpBody = document.getElementById('queue-next-up-list-body');
    const queueTable = document.getElementById('queue-table');
    const emptyMsg = document.getElementById('queue-empty-message');
    const clearBtn = document.getElementById('clear-queue-btn');
    const shuffleBtn = document.getElementById('queue-shuffle-btn');
    const summaryBadge = document.getElementById('queue-summary-badge');

    if (!nowPlayingContainer || !nextUpBody) return;

    // 1. Now Playing Section
    const currentSong = currentQueue[currentSongIndex] || window.currentSong;
    if (currentSong) {
        const isLiked = likedSongIds.includes(currentSong.id);
        nowPlayingContainer.innerHTML = `
            <div class="queue-track-row now-playing-row" style="display: flex; align-items: center; justify-content: space-between; padding: 12px 18px; background-color: rgba(255, 255, 255, 0.07); border-radius: 8px; border-left: 4px solid var(--primary-green);">
                <div style="display: flex; align-items: center; gap: 16px; flex: 1; min-width: 0;">
                    <div style="width: 24px; text-align: center; font-size: 14px; color: var(--primary-green); display: flex; align-items: center; justify-content: center;">
                        ${isPlaying ? '<div class="playing-gif" style="display: block;"></div>' : '<i data-lucide="volume-2" class="small-icon" color="var(--primary-green)"></i>'}
                    </div>
                    <img src="${currentSong.cover}" alt="${escapeHTML(currentSong.title)}" style="width: 46px; height: 46px; border-radius: 4px; object-fit: cover;">
                    <div style="display: flex; flex-direction: column; overflow: hidden;">
                        <span style="font-weight: 700; color: var(--primary-green); font-size: 14px; text-overflow: ellipsis; overflow: hidden; white-space: nowrap;">${escapeHTML(currentSong.title)}</span>
                        <span style="font-size: 12px; color: var(--text-muted); text-overflow: ellipsis; overflow: hidden; white-space: nowrap;">${escapeHTML(currentSong.artist)}</span>
                    </div>
                </div>
                <div class="now-playing-album-col" style="flex: 1; font-size: 13px; color: var(--text-muted); text-overflow: ellipsis; overflow: hidden; white-space: nowrap; padding: 0 16px;">
                    ${escapeHTML(currentSong.album)}
                </div>
                <div style="display: flex; align-items: center; gap: 12px;">
                    <button class="row-action-btn ${isLiked ? 'liked' : ''}" data-song-id="${currentSong.id}" title="${isLiked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}">
                        <i data-lucide="heart" ${isLiked ? 'fill="var(--primary-green)" color="var(--primary-green)"' : ''} class="small-icon"></i>
                    </button>
                    <span style="font-size: 13px; color: var(--text-muted); min-width: 40px; text-align: right;">${currentSong.duration}</span>
                    <button class="row-menu-btn" data-song-id="${currentSong.id}" title="More options" style="color: var(--text-muted); padding: 4px;"><i data-lucide="more-horizontal" class="small-icon"></i></button>
                </div>
            </div>
        `;

        const likeBtn = nowPlayingContainer.querySelector('.row-action-btn');
        if (likeBtn) {
            likeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                toggleLikeSong(currentSong.id);
            });
        }
        const menuBtn = nowPlayingContainer.querySelector('.row-menu-btn');
        if (menuBtn) {
            menuBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                showSongContextMenu(currentSong.id, e.clientX, e.clientY);
            });
        }
    } else {
        nowPlayingContainer.innerHTML = '<div style="color: var(--text-muted); font-size: 14px; padding: 12px 0;">Nothing is currently playing</div>';
    }

    // 2. Next Up Section
    nextUpBody.innerHTML = '';
    const upcomingList = getUpcomingQueue();
    const upcomingSongs = upcomingList.map(item => item.song);

    if (summaryBadge) {
        summaryBadge.textContent = `${upcomingSongs.length} ${upcomingSongs.length === 1 ? 'song' : 'songs'}${upcomingSongs.length > 0 ? ' • ' + formatTotalDuration(upcomingSongs) : ''}`;
    }

    if (clearBtn) {
        clearBtn.style.display = upcomingSongs.length > 0 ? 'inline-flex' : 'none';
        clearBtn.onclick = clearUpcomingQueue;
    }
    if (shuffleBtn) {
        shuffleBtn.style.display = upcomingSongs.length > 1 ? 'inline-flex' : 'none';
        shuffleBtn.onclick = shuffleUpcomingQueue;
    }

    if (upcomingSongs.length === 0) {
        if (queueTable) queueTable.style.display = 'none';
        if (emptyMsg) emptyMsg.style.display = 'block';
    } else {
        if (queueTable) queueTable.style.display = 'table';
        if (emptyMsg) emptyMsg.style.display = 'none';

        upcomingList.forEach((item, idx) => {
            const song = item.song;
            const isLiked = likedSongIds.includes(song.id);
            const isFirst = idx === 0;
            const isLast = idx === upcomingList.length - 1;

            const row = document.createElement('tr');
            row.className = 'queue-table-row';
            row.setAttribute('data-song-id', song.id);
            row.setAttribute('data-upcoming-index', idx);
            row.setAttribute('draggable', 'true');

            row.innerHTML = `
                <td class="col-drag" style="text-align: center;">
                    <div class="queue-drag-handle" title="Drag to reorder" draggable="false">
                        <i data-lucide="grip-vertical" class="small-icon"></i>
                    </div>
                </td>
                <td class="col-index">
                    <span class="index-num">${idx + 1}</span>
                    <button class="table-row-play-btn" title="Play now" draggable="false"><i data-lucide="play" fill="#fff" color="#fff" class="small-icon"></i></button>
                </td>
                <td class="col-title">
                    <img src="${song.cover}" alt="${escapeHTML(song.title)}" draggable="false">
                    <div class="title-info">
                        <div style="display: flex; align-items: center; gap: 6px;">
                            <span class="song-name-cell">${escapeHTML(song.title)}</span>
                            ${item.isUserQueued ? '<span class="in-queue-badge" style="font-size: 10px; padding: 2px 6px;">Queued</span>' : ''}
                        </div>
                        <span class="song-artist-cell">${escapeHTML(song.artist)}</span>
                    </div>
                </td>
                <td class="col-album">${escapeHTML(song.album)}</td>
                <td class="col-duration">${song.duration}</td>
                <td class="col-actions" style="display: flex; align-items: center; justify-content: flex-end; gap: 4px;">
                    <button class="queue-order-btn queue-move-top" data-action="top" title="Move to Top (Play Next)" ${isFirst ? 'disabled' : ''} draggable="false">
                        <i data-lucide="arrow-up-to-line" class="small-icon"></i>
                    </button>
                    <button class="queue-order-btn queue-move-up" data-action="up" title="Move Up" ${isFirst ? 'disabled' : ''} draggable="false">
                        <i data-lucide="chevron-up" class="small-icon"></i>
                    </button>
                    <button class="queue-order-btn queue-move-down" data-action="down" title="Move Down" ${isLast ? 'disabled' : ''} draggable="false">
                        <i data-lucide="chevron-down" class="small-icon"></i>
                    </button>
                    <button class="remove-queue-btn" data-action="remove" title="Remove from Queue" draggable="false">
                        <i data-lucide="x" class="small-icon"></i>
                    </button>
                    <button class="row-action-btn ${isLiked ? 'liked' : ''}" data-song-id="${song.id}" data-action="like" title="${isLiked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}" draggable="false">
                        <i data-lucide="heart" ${isLiked ? 'fill="var(--primary-green)" color="var(--primary-green)"' : ''} class="small-icon"></i>
                    </button>
                    <button class="row-menu-btn" data-action="menu" title="More options" draggable="false">
                        <i data-lucide="more-horizontal" class="small-icon"></i>
                    </button>
                </td>
            `;

            // HTML5 Drag and Drop Events
            row.addEventListener('dragstart', (e) => {
                draggedUpcomingIndex = idx;
                row.classList.add('is-dragging');
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', String(idx));
            });

            row.addEventListener('dragend', () => {
                document.querySelectorAll('.queue-table-row').forEach(r => {
                    r.classList.remove('is-dragging', 'drag-over-top', 'drag-over-bottom');
                });
                draggedUpcomingIndex = null;
            });

            row.addEventListener('dragover', (e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                const rect = row.getBoundingClientRect();
                const isTop = (e.clientY - rect.top) < rect.height / 2;
                row.classList.toggle('drag-over-top', isTop);
                row.classList.toggle('drag-over-bottom', !isTop);
            });

            row.addEventListener('dragleave', (e) => {
                if (!row.contains(e.relatedTarget)) {
                    row.classList.remove('drag-over-top', 'drag-over-bottom');
                }
            });

            row.addEventListener('drop', (e) => {
                e.preventDefault();
                row.classList.remove('drag-over-top', 'drag-over-bottom');
                const sourceIdx = parseInt(e.dataTransfer.getData('text/plain'), 10);
                if (isNaN(sourceIdx)) return;

                const rect = row.getBoundingClientRect();
                const isTop = (e.clientY - rect.top) < rect.height / 2;
                let targetIdx = isTop ? idx : idx + 1;
                if (sourceIdx < targetIdx) {
                    targetIdx--;
                }

                if (sourceIdx !== targetIdx) {
                    reorderUpcomingQueue(sourceIdx, targetIdx);
                }
            });

            // Click handling with delegation
            row.addEventListener('click', (e) => {
                const topBtn = e.target.closest('.queue-move-top');
                const upBtn = e.target.closest('.queue-move-up');
                const downBtn = e.target.closest('.queue-move-down');
                const removeBtn = e.target.closest('.remove-queue-btn');
                const likeBtn = e.target.closest('.row-action-btn');
                const menuBtn = e.target.closest('.row-menu-btn');
                const dragHandle = e.target.closest('.queue-drag-handle');

                if (dragHandle) return;

                if (topBtn) {
                    e.stopPropagation();
                    if (!isFirst) reorderUpcomingQueue(idx, 0);
                } else if (upBtn) {
                    e.stopPropagation();
                    if (!isFirst) reorderUpcomingQueue(idx, idx - 1);
                } else if (downBtn) {
                    e.stopPropagation();
                    if (!isLast) reorderUpcomingQueue(idx, idx + 1);
                } else if (removeBtn) {
                    e.stopPropagation();
                    if (item.isUserQueued) {
                        userQueue.splice(item.userIdx, 1);
                    } else {
                        currentQueue.splice(item.contextIdx, 1);
                    }
                    window.userQueue = userQueue;
                    window.currentQueue = currentQueue;
                    renderQueueView();
                    showToast(`Removed "${song.title}" from queue`);
                } else if (likeBtn) {
                    e.stopPropagation();
                    toggleLikeSong(song.id);
                } else if (menuBtn) {
                    e.stopPropagation();
                    showSongContextMenu(song.id, e.clientX, e.clientY, {
                        fromQueue: true,
                        upcomingIndex: idx,
                        isUserQueued: item.isUserQueued,
                        userIdx: item.userIdx,
                        contextIdx: item.contextIdx,
                        totalUpcoming: upcomingList.length
                    });
                } else {
                    // Click row to play
                    if (item.isUserQueued) {
                        userQueue.splice(0, item.userIdx + 1);
                        window.userQueue = userQueue;
                        loadSong(song, true);
                    } else {
                        currentSongIndex = item.contextIdx;
                        window.currentSongIndex = currentSongIndex;
                        loadSong(currentQueue[currentSongIndex], true);
                    }
                    renderQueueView();
                }
            });

            // Context Menu right-click
            row.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                showSongContextMenu(song.id, e.clientX, e.clientY, {
                    fromQueue: true,
                    upcomingIndex: idx,
                    isUserQueued: item.isUserQueued,
                    userIdx: item.userIdx,
                    contextIdx: item.contextIdx,
                    totalUpcoming: upcomingList.length
                });
            });

            nextUpBody.appendChild(row);
        });
    }

    if (typeof lucide !== 'undefined') lucide.createIcons();
}

function renderAllSongsView() {
    const listBody = document.getElementById('all-songs-list-body');
    const countEl = document.getElementById('all-songs-count');
    if (countEl) countEl.textContent = `${songs.length} ${songs.length === 1 ? 'song' : 'songs'}`;

    if (!listBody) return;
    listBody.innerHTML = '';

    (songs || []).forEach((song, idx) => {
        if (!song || !song.id) return;
        const row = document.createElement('tr');
        row.setAttribute('data-song-id', song.id);
        const dateAdded = "Jul 5, 2026";
        const isLiked = likedSongIds.includes(song.id);

        row.innerHTML = `
            <td class="col-index">
                <span class="index-num">${idx + 1}</span>
                <div class="playing-gif"></div>
                <button class="table-row-play-btn"><i data-lucide="play" fill="#fff" color="#fff" class="small-icon"></i></button>
            </td>
            <td class="col-title">
                <img src="${song.cover}" alt="${escapeHTML(song.title)}">
                <div class="title-info">
                    <span class="song-name-cell">${escapeHTML(song.title)}</span>
                    <span class="song-artist-cell">${escapeHTML(song.artist)}</span>
                </div>
            </td>
            <td class="col-album">${escapeHTML(song.album)}</td>
            <td class="col-date">${dateAdded}</td>
            <td class="col-duration">${song.duration}</td>
            <td class="col-actions" style="display: flex; align-items: center; justify-content: flex-end; gap: 8px;">
                <button class="row-action-btn ${isLiked ? 'liked' : ''}" data-song-id="${song.id}" title="${isLiked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}">
                    <i data-lucide="heart" ${isLiked ? 'fill="var(--primary-green)" color="var(--primary-green)"' : ''} class="small-icon"></i>
                </button>
                <button class="row-menu-btn" data-song-id="${song.id}" title="More options" style="color: var(--text-muted); padding: 4px; transition: var(--transition-fast); opacity: 0;"><i data-lucide="more-horizontal" class="small-icon"></i></button>
            </td>
        `;

        row.addEventListener('click', (e) => {
            const likeBtn = e.target.closest('.row-action-btn');
            const menuBtn = e.target.closest('.row-menu-btn');
            if (likeBtn) {
                e.stopPropagation();
                toggleLikeSong(song.id);
            } else if (menuBtn) {
                e.stopPropagation();
                showSongContextMenu(song.id, e.clientX, e.clientY);
            } else {
                playSongFromContext(idx, songs);
            }
        });

        listBody.appendChild(row);
    });

    const actionPlayBtn = document.getElementById('all-songs-play-btn');
    if (actionPlayBtn) {
        const newPlayBtn = actionPlayBtn.cloneNode(true);
        actionPlayBtn.replaceWith(newPlayBtn);
        newPlayBtn.addEventListener('click', () => {
            playSongFromContext(0, songs);
        });
    }

    if (typeof lucide !== 'undefined') lucide.createIcons();
    updateActiveRowHighlight();
}

// --- Albums & Music Directors Discography View Logic ---
function normalizeMusicDirector(artistStr) {
    if (!artistStr) return 'Unknown Director';
    const clean = artistStr.trim().toLowerCase();
    if (clean.includes('rahman')) return 'A.R. Rahman';
    if (clean.includes('abhyankar') || clean.includes('abhyankkar')) return 'Sai Abhyankar';
    if (clean.includes('anirudh')) return 'Anirudh Ravichander';
    if (clean.includes('ilayaraja') || clean.includes('ilaiyaraaja')) return 'Ilaiyaraaja';
    if (clean.includes('harris')) return 'Harris Jayaraj';
    if (clean.includes('yuvan')) return 'Yuvan Shankar Raja';
    if (clean.includes('santhosh narayanan')) return 'Santhosh Narayanan';
    if (clean.includes('hiphop') || clean.includes('tamizha')) return 'Hiphop Tamizha';
    if (clean.includes('imman')) return 'D. Imman';
    if (clean.includes('sam cs')) return 'Sam C.S.';
    if (clean.includes('ajaneesh')) return 'Ajaneesh Loknath';
    if (clean.includes('shankar mahadevan')) return 'Shankar Mahadevan';
    if (clean.includes('vishal')) return 'Vishal-Shekhar';
    if (clean.includes('alan menken')) return 'Alan Menken';
    if (clean.includes('vijay antony')) return 'Vijay Antony';
    if (clean.includes('thaman')) return 'S. Thaman';
    if (clean.includes('zimmer')) return 'Hans Zimmer';
    if (clean.includes('castle vania')) return 'Le Castle Vania';
    if (clean.includes('fifty fifty')) return 'FIFTY FIFTY';
    if (clean.includes('rockstar')) return 'Rockstar Games';
    if (clean.includes('she and him')) return 'She & Him';
    if (clean.includes('jmsn')) return 'JMSN';
    if (clean.includes('yung kai')) return 'Yung Kai';
    if (clean.includes('sabrina')) return 'Sabrina Carpenter';
    if (clean.includes('carti')) return 'Playboi Carti';
    if (clean.includes('stranglers')) return 'The Stranglers';
    return artistStr.trim().split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
}

function normalizeMovieName(albumStr) {
    if (!albumStr) return 'Single / Soundtrack';
    const clean = albumStr.trim().toLowerCase();
    const mapping = {
        'karuppu': 'Karuppu',
        'linga': 'Lingaa',
        'bheema': 'Bheema',
        'anjaan': 'Anjaan',
        'thool': 'Thool',
        'ra one': 'Ra.One',
        'coolie': 'Coolie',
        'kochadayaan': 'Kochadaiyaan',
        'vedi': 'Vedi',
        'osthe': 'Osthe',
        'disel': 'Diesel',
        'nimir': 'Nimir',
        'oru kal oru kannadi': 'Oru Kal Oru Kannadi',
        'meesaiya murukku 2': 'Meesaiya Murukku 2',
        'ambikapathy': 'Ambikapathy',
        'chinna thaiyee': 'Chinna Thayee',
        'may madham': 'May Madham',
        'power house': 'Power House',
        'dude': 'DUDE',
        'aladdin': 'Aladdin',
        'john wick chapter 2': 'John Wick: Chapter 2',
        'man of steel': 'Man of Steel',
        'gta soundtrack': 'GTA Soundtrack',
        'the beginning: cupid': 'The Beginning: Cupid',
        'katchi sera': 'Katchi Sera',
        'blue': 'Blue',
        'espresso': 'Espresso',
        'utopia': 'UTOPIA',
        'golden brown': 'Golden Brown',
        'phonk': 'Phonk',
        'she and him': 'Volume One',
        'love me': 'Love Me',
        'dc': 'DC',
        'king': 'King'
    };
    return mapping[clean] || albumStr.trim().split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
}

function getAlbumsGroupedByDirectors() {
    const directorMap = new Map();
    (songs || []).forEach(song => {
        if (!song || !song.id || !song.artist) return;
        const dirName = normalizeMusicDirector(song.artist);
        if (!directorMap.has(dirName)) {
            directorMap.set(dirName, {
                type: 'director',
                key: dirName.toLowerCase(),
                name: dirName,
                songs: [],
                movies: new Set(),
                art: song.cover || 'assets/aura.png'
            });
        }
        const dir = directorMap.get(dirName);
        dir.songs.push(song);
        if (song.album) dir.movies.add(normalizeMovieName(song.album));
        if (!dir.art || dir.art.includes('Song Cover')) dir.art = song.cover;
    });

    const result = [];
    directorMap.forEach(dir => {
        const movList = Array.from(dir.movies);
        result.push({
            type: 'director',
            key: dir.key,
            name: dir.name,
            songs: dir.songs,
            songCount: dir.songs.length,
            movieCount: movList.length,
            movies: movList,
            art: dir.art,
            subText: `${dir.songs.length} ${dir.songs.length === 1 ? 'song' : 'songs'} • ${movList.length} ${movList.length === 1 ? 'movie' : 'movies'}`
        });
    });
    return result;
}

function getAlbumsGroupedByMovies() {
    const movieMap = new Map();
    (songs || []).forEach(song => {
        if (!song || !song.id || !song.album) return;
        const movName = normalizeMovieName(song.album);
        if (!movieMap.has(movName)) {
            movieMap.set(movName, {
                type: 'movie',
                key: movName.toLowerCase(),
                name: movName,
                songs: [],
                directors: new Set(),
                art: song.cover || 'assets/aura.png'
            });
        }
        const mov = movieMap.get(movName);
        mov.songs.push(song);
        if (song.artist) mov.directors.add(normalizeMusicDirector(song.artist));
        if (!mov.art || mov.art.includes('Song Cover')) mov.art = song.cover;
    });

    const result = [];
    movieMap.forEach(mov => {
        const dirList = Array.from(mov.directors);
        const dirStr = dirList.length > 0 ? dirList.join(', ') : 'Various Artists';
        result.push({
            type: 'movie',
            key: mov.key,
            name: mov.name,
            songs: mov.songs,
            songCount: mov.songs.length,
            directors: dirList,
            art: mov.art,
            subText: `Music: ${dirStr} • ${mov.songs.length} ${mov.songs.length === 1 ? 'song' : 'songs'}`
        });
    });
    return result;
}

function sortAlbumGroups(groups, sortBy) {
    const list = [...groups];
    if (sortBy === 'name-asc') {
        list.sort((a, b) => a.name.localeCompare(b.name));
    } else if (sortBy === 'name-desc') {
        list.sort((a, b) => b.name.localeCompare(a.name));
    } else if (sortBy === 'count-desc') {
        list.sort((a, b) => (b.songCount - a.songCount) || a.name.localeCompare(b.name));
    } else if (sortBy === 'count-asc') {
        list.sort((a, b) => (a.songCount - b.songCount) || a.name.localeCompare(b.name));
    }
    return list;
}

function sortAlbumTracks(trackList, sortBy) {
    const list = [...trackList];
    if (sortBy === 'title-asc') {
        list.sort((a, b) => (a.title || '').localeCompare(b.title || ''));
    } else if (sortBy === 'title-desc') {
        list.sort((a, b) => (b.title || '').localeCompare(a.title || ''));
    } else if (sortBy === 'duration-desc') {
        list.sort((a, b) => (b.durationSec || 0) - (a.durationSec || 0));
    } else if (sortBy === 'duration-asc') {
        list.sort((a, b) => (a.durationSec || 0) - (b.durationSec || 0));
    } else if (sortBy === 'album-asc') {
        list.sort((a, b) => (a.album || '').localeCompare(b.album || ''));
    }
    return list;
}

function openAlbumDetail(group, pushHistory = true) {
    if (!group) return;
    selectedAlbumGroup = group;
    albumTracksSortBy = 'default';
    const trackSortSelect = document.getElementById('album-tracks-sort');
    if (trackSortSelect) trackSortSelect.value = 'default';

    if (pushHistory) {
        try {
            const albumName = group.name || group.title || 'Album';
            const albumKey = group.key || albumName;
            history.pushState(
                { view: 'album', album: albumName, albumKey: albumKey },
                '',
                '#album-' + encodeURIComponent(albumKey)
            );
        } catch (e) {
            console.warn('[History] pushState failed:', e);
        }
    }

    renderAlbumsView();
    if (elScrollContainer) elScrollContainer.scrollTop = 0;
}

function closeAlbumDetail(fromPopState = false) {
    if (!selectedAlbumGroup) return;

    // If closed by user button tap (not popstate) and current history state is 'album', go back in history
    if (!fromPopState && window.history.state?.view === 'album') {
        try {
            window.history.back();
            return;
        } catch (e) {
            console.warn('[History] history.back() failed, falling back to manual close:', e);
        }
    }

    selectedAlbumGroup = null;
    renderAlbumsView();
    if (elScrollContainer) elScrollContainer.scrollTop = 0;
}

function renderAlbumsView(resetDetail = false) {
    if (resetDetail) {
        selectedAlbumGroup = null;
    }

    const overviewContainer = document.getElementById('albums-overview-container');
    const detailContainer = document.getElementById('album-detail-container');
    const statsCountEl = document.getElementById('albums-stats-count');

    const allDirectors = getAlbumsGroupedByDirectors();
    const allMovies = getAlbumsGroupedByMovies();

    if (statsCountEl) {
        statsCountEl.textContent = `${allDirectors.length} Music Directors • ${allMovies.length} Movie Albums • ${songs.length} Songs`;
    }

    if (selectedAlbumGroup) {
        if (detailContainer) {
            detailContainer.style.display = 'block';
            requestAnimationFrame(() => {
                detailContainer.classList.add('active');
            });
        }
        if (overviewContainer && window.innerWidth > 768) {
            overviewContainer.style.display = 'none';
        }
        renderAlbumDetailView(selectedAlbumGroup);
        return;
    }

    if (detailContainer) {
        detailContainer.classList.remove('active');
        if (window.innerWidth > 768) {
            detailContainer.style.display = 'none';
        } else {
            setTimeout(() => {
                if (!selectedAlbumGroup && detailContainer) {
                    detailContainer.style.display = 'none';
                }
            }, 320);
        }
    }
    if (overviewContainer) overviewContainer.style.display = 'block';

    const optDirectors = document.getElementById('album-opt-directors');
    const optMovies = document.getElementById('album-opt-movies');
    if (optDirectors) optDirectors.classList.toggle('active', albumsMode === 'directors');
    if (optMovies) optMovies.classList.toggle('active', albumsMode === 'movies');

    const gridTitle = document.getElementById('albums-grid-title');
    const itemsCountEl = document.getElementById('albums-items-count');

    let rawGroups = (albumsMode === 'directors') ? allDirectors : allMovies;

    if (gridTitle) {
        gridTitle.textContent = (albumsMode === 'directors') ? 'Music Directors' : 'Movie Albums';
    }

    let filteredGroups = rawGroups;
    if (albumsSearchQuery) {
        filteredGroups = rawGroups.filter(g => {
            const matchName = g?.name?.toLowerCase().includes(albumsSearchQuery);
            const matchSong = Array.isArray(g?.songs) && g.songs.some(s => s && ((s.title && s.title.toLowerCase().includes(albumsSearchQuery)) || (s.album && s.album.toLowerCase().includes(albumsSearchQuery))));
            return matchName || matchSong;
        });
    }

    const sortedGroups = sortAlbumGroups(filteredGroups, albumsSortBy);

    if (itemsCountEl) {
        itemsCountEl.textContent = `${sortedGroups.length} ${albumsMode === 'directors' ? (sortedGroups.length === 1 ? 'Director' : 'Directors') : (sortedGroups.length === 1 ? 'Album' : 'Albums')}`;
    }

    const grid = document.getElementById('albums-grid');
    if (!grid) return;
    grid.innerHTML = '';

    if (sortedGroups.length === 0) {
        grid.innerHTML = `
            <div style="grid-column: 1 / -1; text-align: center; padding: 60px 20px; color: var(--text-muted);">
                <i data-lucide="disc" style="width: 48px; height: 48px; stroke-width: 1.5; margin-bottom: 12px; opacity: 0.5;"></i>
                <h3 style="color: #fff; font-size: 18px; margin-bottom: 6px;">No ${albumsMode === 'directors' ? 'music directors' : 'movie albums'} found</h3>
                <p style="font-size: 13px; margin-bottom: 16px;">Try adjusting your search query "${escapeHTML(albumsSearchQuery)}"</p>
                <button id="albums-reset-filter-btn" class="album-back-btn" style="margin: 0 auto;">Reset Filter</button>
            </div>
        `;
        const resetBtn = document.getElementById('albums-reset-filter-btn');
        if (resetBtn) {
            resetBtn.addEventListener('click', () => {
                albumsSearchQuery = '';
                const filterInput = document.getElementById('albums-filter-input');
                if (filterInput) filterInput.value = '';
                const clearBtn = document.getElementById('albums-filter-clear');
                if (clearBtn) clearBtn.style.display = 'none';
                renderAlbumsView();
            });
        }
        refreshIcons(miniLikeBtn);
        return;
    }

    sortedGroups.forEach(group => {
        const card = document.createElement('div');
        card.className = 'music-card album-item-card';
        card.setAttribute('data-album-key', group.key);

        const badgeLabel = group.type === 'director' ? 'DIRECTOR' : 'ALBUM';

        card.innerHTML = `
            <div class="card-art-wrapper ${group.type === 'director' ? 'album-avatar-wrap' : ''}">
                <span class="album-badge-tag">${badgeLabel}</span>
                <img src="${escapeHTML(group.art)}" alt="${escapeHTML(group.name)}" class="card-img ${group.type === 'director' ? 'album-avatar-img' : ''}" loading="lazy">
                <button class="play-card-btn hover-reveal" title="Play ${escapeHTML(group.name)}"><i data-lucide="play" class="play-card-icon"></i></button>
            </div>
            <div class="card-metadata">
                <h3 title="${escapeHTML(group.name)}">${escapeHTML(group.name)}</h3>
                <p title="${escapeHTML(group.subText)}">${escapeHTML(group.subText)}</p>
            </div>
        `;

        card.addEventListener('click', (e) => {
            const playBtn = e.target.closest('.play-card-btn');
            if (playBtn) {
                e.stopPropagation();
                if (group.songs.length > 0) {
                    playSongFromContext(0, group.songs);
                }
            } else {
                openAlbumDetail(group, true);
            }
        });

        grid.appendChild(card);
    });

    if (typeof lucide !== 'undefined') lucide.createIcons();
}

function renderAlbumDetailView(group) {
    if (!group) return;

    const detailArt = document.getElementById('album-detail-art');
    const detailType = document.getElementById('album-detail-type');
    const detailTitle = document.getElementById('album-detail-title');
    const detailDesc = document.getElementById('album-detail-desc');
    const detailStats = document.getElementById('album-detail-stats');
    const tableHeaderCol = document.getElementById('album-table-header-col');
    const listBody = document.getElementById('album-songs-list-body');

    if (detailArt) detailArt.src = group.art;
    if (detailType) {
        detailType.textContent = (group.type === 'director') ? 'MUSIC DIRECTOR' : 'MOVIE ALBUM';
    }
    if (detailTitle) detailTitle.textContent = group.name;

    let totalSec = 0;
    (group?.songs || []).forEach(s => { if (s) totalSec += (s.durationSec || 0); });
    const totalMin = Math.floor(totalSec / 60);
    const totalRemainingSec = totalSec % 60;
    const durStr = totalMin > 0 ? `${totalMin} min ${totalRemainingSec} sec` : `${totalRemainingSec} sec`;

    if (detailDesc) {
        if (group.type === 'director') {
            const movStr = group.movies ? group.movies.join(', ') : '';
            detailDesc.textContent = `${group.songs.length} tracks across ${group.movies ? group.movies.length : 1} movies (${movStr})`;
        } else {
            const dirStr = group.directors ? group.directors.join(', ') : '';
            detailDesc.textContent = `Original soundtrack composed by ${dirStr || 'Music Composer'}`;
        }
    }

    if (detailStats) {
        detailStats.textContent = `${group.songs.length} ${group.songs.length === 1 ? 'song' : 'songs'} • ${durStr}`;
    }

    if (tableHeaderCol) {
        tableHeaderCol.textContent = (group.type === 'director') ? 'Movie / Album' : 'Music Director';
    }

    const sortedTracks = sortAlbumTracks(group.songs, albumTracksSortBy);

    const playAllBtn = document.getElementById('album-detail-play-btn');
    if (playAllBtn) {
        const newPlayBtn = playAllBtn.cloneNode(true);
        playAllBtn.replaceWith(newPlayBtn);
        newPlayBtn.addEventListener('click', () => {
            if (sortedTracks.length > 0) {
                playSongFromContext(0, sortedTracks);
            }
        });
    }

    const shuffleBtn = document.getElementById('album-detail-shuffle-btn');
    if (shuffleBtn) {
        const newShuffleBtn = shuffleBtn.cloneNode(true);
        shuffleBtn.replaceWith(newShuffleBtn);
        newShuffleBtn.addEventListener('click', () => {
            if (sortedTracks.length > 0) {
                isShuffle = true;
                window.isShuffle = isShuffle;
                updateShuffleUI();
                const shuffled = fisherYatesShuffle([...sortedTracks]);
                playSongFromContext(0, shuffled);
            }
        });
    }

    if (!listBody) return;
    listBody.innerHTML = '';

    sortedTracks.forEach((song, idx) => {
        const row = document.createElement('tr');
        row.setAttribute('data-song-id', song.id);
        const isLiked = likedSongIds.includes(song.id);
        const subColValue = (group.type === 'director') ? normalizeMovieName(song.album) : normalizeMusicDirector(song.artist);

        row.innerHTML = `
            <td class="col-index">
                <span class="index-num">${idx + 1}</span>
                <div class="playing-gif"></div>
                <button class="table-row-play-btn"><i data-lucide="play" fill="#fff" color="#fff" class="small-icon"></i></button>
            </td>
            <td class="col-title">
                <img src="${song.cover}" alt="${escapeHTML(song.title)}">
                <div class="title-info">
                    <span class="song-name-cell">${escapeHTML(song.title)}</span>
                    <span class="song-artist-cell">${escapeHTML(song.artist)}</span>
                </div>
            </td>
            <td class="col-album">${escapeHTML(subColValue)}</td>
            <td class="col-duration">${song.duration}</td>
            <td class="col-actions" style="display: flex; align-items: center; justify-content: flex-end; gap: 8px;">
                <button class="row-action-btn ${isLiked ? 'liked' : ''}" data-song-id="${song.id}" title="${isLiked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}">
                    <i data-lucide="heart" ${isLiked ? 'fill="var(--primary-green)" color="var(--primary-green)"' : ''} class="small-icon"></i>
                </button>
                <button class="row-menu-btn" data-song-id="${song.id}" title="More options" style="color: var(--text-muted); padding: 4px; transition: var(--transition-fast);"><i data-lucide="more-horizontal" class="small-icon"></i></button>
            </td>
        `;

        row.addEventListener('click', (e) => {
            const likeBtn = e.target.closest('.row-action-btn');
            const menuBtn = e.target.closest('.row-menu-btn');
            if (likeBtn) {
                e.stopPropagation();
                toggleLikeSong(song.id);
            } else if (menuBtn) {
                e.stopPropagation();
                showSongContextMenu(song.id, e.clientX, e.clientY);
            } else {
                playSongFromContext(idx, sortedTracks);
            }
        });

        listBody.appendChild(row);
    });

    if (typeof lucide !== 'undefined') lucide.createIcons();
    updateActiveRowHighlight();
}

function renderPlaylistView(playlistId) {
    const list = playlists[playlistId];
    if (!list) return;
    activePlaylistId = playlistId;

    const headerArt = document.getElementById('playlist-header-art');
    const headerTitle = document.getElementById('playlist-header-title');
    const headerDesc = document.getElementById('playlist-header-desc');
    const headerStats = document.getElementById('playlist-header-stats');
    const listBody = document.getElementById('playlist-songs-list-body');

    if (headerArt) headerArt.src = list.art;
    if (headerTitle) {
        headerTitle.textContent = list.name;
        headerTitle.style.cursor = 'pointer';
        headerTitle.title = 'Click to rename playlist';
        headerTitle.onclick = async () => {
            if (!activePlaylistId || activePlaylistId === 'liked') return;
            const pl = playlists[activePlaylistId];
            if (!pl) return;
            const newName = await showPlaylistModal("Rename Playlist", pl.name);
            if (newName && newName.trim() !== '') {
                pl.name = newName.trim();
                savePlaylists();
                renderSidebarPlaylists();
                renderLibraryView();
                renderHomeView();
                renderPlaylistView(activePlaylistId);
            }
        };
    }
    if (headerDesc) headerDesc.textContent = list.desc;
    if (!listBody) return;

    listBody.innerHTML = '';

    const playlistSongs = (songs || []).filter(s => s && list?.songs?.includes(s.id));
    if (headerStats) headerStats.textContent = `${playlistSongs.length} ${playlistSongs.length === 1 ? 'song' : 'songs'}`;

    playlistSongs.forEach((song, idx) => {
        if (!song || !song.id) return;
        const row = document.createElement('tr');
        row.setAttribute('data-song-id', song.id);
        const dateAdded = "Jul 5, 2026";
        const isLiked = likedSongIds.includes(song.id);

        row.innerHTML = `
            <td class="col-index">
                <span class="index-num">${idx + 1}</span>
                <div class="playing-gif"></div>
                <button class="table-row-play-btn"><i data-lucide="play" fill="#fff" color="#fff" class="small-icon"></i></button>
            </td>
            <td class="col-title">
                <img src="${song.cover}" alt="${escapeHTML(song.title)}">
                <div class="title-info">
                    <span class="song-name-cell">${escapeHTML(song.title)}</span>
                    <span class="song-artist-cell">${escapeHTML(song.artist)}</span>
                </div>
            </td>
            <td class="col-album">${escapeHTML(song.album)}</td>
            <td class="col-date">${dateAdded}</td>
            <td class="col-duration">${song.duration}</td>
            <td class="col-actions" style="display: flex; align-items: center; justify-content: flex-end; gap: 8px;">
                <button class="row-action-btn ${isLiked ? 'liked' : ''}" data-song-id="${song.id}" title="${isLiked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}">
                    <i data-lucide="heart" ${isLiked ? 'fill="var(--primary-green)" color="var(--primary-green)"' : ''} class="small-icon"></i>
                </button>
                <button class="row-menu-btn" data-song-id="${song.id}" title="More options" style="color: var(--text-muted); padding: 4px; transition: var(--transition-fast); opacity: 0;"><i data-lucide="more-horizontal" class="small-icon"></i></button>
            </td>
        `;

        row.addEventListener('click', (e) => {
            const likeBtn = e.target.closest('.row-action-btn');
            const menuBtn = e.target.closest('.row-menu-btn');
            if (likeBtn) {
                e.stopPropagation();
                toggleLikeSong(song.id);
            } else if (menuBtn) {
                e.stopPropagation();
                showSongContextMenu(song.id, e.clientX, e.clientY);
            } else {
                playSongFromContext(idx, playlistSongs);
            }
        });

        listBody.appendChild(row);
    });

    const actionPlayBtn = document.getElementById('playlist-play-btn-action');
    if (actionPlayBtn) {
        const newPlayBtn = actionPlayBtn.cloneNode(true);
        actionPlayBtn.replaceWith(newPlayBtn);
        newPlayBtn.addEventListener('click', () => {
            playPlaylist(playlistId);
        });
    }

    const playlistShuffleBtn = document.getElementById('playlist-shuffle-btn');
    if (playlistShuffleBtn) {
        const newShuffleBtn = playlistShuffleBtn.cloneNode(true);
        playlistShuffleBtn.replaceWith(newShuffleBtn);
        newShuffleBtn.addEventListener('click', () => {
            const pl = playlists[playlistId];
            if (!pl || !pl.songs || pl.songs.length === 0) return;
            const playlistSongs = (songs || []).filter(s => s && pl.songs.includes(s.id));
            if (playlistSongs.length > 0) {
                isShuffle = true;
                window.isShuffle = isShuffle;
                updateShuffleUI();
                const shuffled = fisherYatesShuffle([...playlistSongs]);
                playSongFromContext(0, shuffled);
            }
        });
    }

    const plBackBtn = document.getElementById('playlist-back-btn');
    if (plBackBtn) {
        plBackBtn.onclick = () => closePlaylistView(false);
    }

    if (typeof lucide !== 'undefined') lucide.createIcons();
    updateActiveRowHighlight();
}

function renderSidebarPlaylists() {
    const listDiv = document.getElementById('sidebar-playlists');
    const mobileListDiv = document.getElementById('mobile-drawer-playlists');
    if (listDiv) listDiv.innerHTML = '';
    if (mobileListDiv) mobileListDiv.innerHTML = '';

    Object.keys(playlists).forEach(key => {
        if (key === 'liked') return;
        const pl = playlists[key];

        if (listDiv) {
            const btn = document.createElement('button');
            btn.className = 'playlist-nav-item';
            btn.setAttribute('data-playlist-id', key);
            btn.textContent = pl.name;

            btn.addEventListener('click', () => {
                navigate('playlist', true, key);
            });

            btn.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                showPlaylistContextMenu(key, e.clientX, e.clientY);
            });

            listDiv.appendChild(btn);
        }

        if (mobileListDiv) {
            const mBtn = document.createElement('button');
            mBtn.className = 'playlist-nav-item';
            mBtn.setAttribute('data-playlist-id', key);
            mBtn.textContent = pl.name;

            mBtn.addEventListener('click', () => {
                navigate('playlist', true, key);
                closeMobileDrawer();
            });

            mobileListDiv.appendChild(mBtn);
        }
    });
}

function updateActiveRowHighlight() {
    const currentSong = currentQueue[currentSongIndex];
    if (!currentSong) return;

    document.querySelectorAll('.songs-table tbody tr').forEach(row => {
        row.classList.remove('active-playing', 'play-state', 'is-playing', 'playing', 'pause-state', 'is-paused', 'paused');
        const playBtn = row.querySelector('.table-row-play-btn');
        const playBtnIcon = row.querySelector('.table-row-play-btn svg, .table-row-play-btn i');
        if (playBtnIcon) {
            playBtnIcon.setAttribute('data-lucide', 'play');
        }

        if (row.getAttribute('data-song-id') === currentSong.id) {
            if (isPlaying) {
                row.classList.add('active-playing', 'play-state', 'is-playing', 'playing');
                if (playBtn) {
                    playBtn.classList.remove('pause-state', 'is-paused', 'paused');
                    playBtn.classList.add('play-state', 'is-playing', 'playing');
                }
                if (playBtnIcon) {
                    playBtnIcon.setAttribute('data-lucide', 'pause');
                }
            } else {
                row.classList.add('pause-state', 'is-paused', 'paused');
                if (playBtn) {
                    playBtn.classList.remove('play-state', 'is-playing', 'playing');
                    playBtn.classList.add('pause-state', 'is-paused', 'paused');
                }
                if (playBtnIcon) {
                    playBtnIcon.setAttribute('data-lucide', 'play');
                }
            }
        } else {
            row.classList.add('pause-state', 'is-paused', 'paused');
            if (playBtn) {
                playBtn.classList.remove('play-state', 'is-playing', 'playing');
                playBtn.classList.add('pause-state', 'is-paused', 'paused');
            }
        }
    });

    // Also synchronize music cards across views (e.g. Home view cards)
    document.querySelectorAll('.music-card').forEach(card => {
        const cardSongId = card.getAttribute('data-song-id');
        const isCurrent = (cardSongId === currentSong.id);
        const cardPlayBtn = card.querySelector('.play-card-btn');
        const cardPlayIcon = card.querySelector('.play-card-btn svg, .play-card-btn i, .play-card-icon');

        if (isCurrent && isPlaying) {
            card.classList.add('active-playing', 'is-playing', 'playing');
            card.classList.remove('is-paused', 'paused');
            if (cardPlayBtn) {
                cardPlayBtn.classList.remove('pause-state', 'is-paused', 'paused');
                cardPlayBtn.classList.add('play-state', 'is-playing', 'playing');
            }
            if (cardPlayIcon) cardPlayIcon.setAttribute('data-lucide', 'pause');
        } else {
            card.classList.remove('active-playing', 'is-playing', 'playing');
            if (isCurrent) card.classList.add('pause-state', 'is-paused', 'paused');
            if (cardPlayBtn) {
                cardPlayBtn.classList.remove('play-state', 'is-playing', 'playing');
                cardPlayBtn.classList.add('pause-state', 'is-paused', 'paused');
            }
            if (cardPlayIcon) cardPlayIcon.setAttribute('data-lucide', 'play');
        }
    });

    if (typeof lucide !== 'undefined') lucide.createIcons();
}

// --- 11. Search & History Functionality (Spotify Style) ---
function renderSearchHistory() {
    const historyGrid = document.getElementById('search-history-grid');
    const historyEmpty = document.getElementById('search-history-empty');
    const clearBtn = document.getElementById('clear-history-btn');
    if (!historyGrid) return;

    historyGrid.innerHTML = '';

    // Safely filter valid songs currently existing in database
    const historySongs = (Array.isArray(listeningHistory) ? listeningHistory : [])
        .map(id => (songs || []).find(s => s && s.id === id))
        .filter(Boolean);

    if (historySongs.length === 0) {
        historyGrid.style.display = 'none';
        if (historyEmpty) historyEmpty.style.display = 'block';
        if (clearBtn) clearBtn.style.display = 'none';
        return;
    }

    historyGrid.style.display = 'grid';
    if (historyEmpty) historyEmpty.style.display = 'none';
    if (clearBtn) {
        clearBtn.style.display = 'block';
        clearBtn.onclick = (e) => {
            e.stopPropagation();
            listeningHistory = [];
            localStorage.setItem('mucify_listening_history', JSON.stringify(listeningHistory));
            renderSearchHistory();
        };
    }

    historySongs.forEach((song) => {
        const card = document.createElement('div');
        card.className = 'music-card';
        card.setAttribute('data-song-id', song.id);

        card.innerHTML = `
            <div class="card-art-wrapper">
                <img src="${song.cover}" alt="${escapeHTML(song.title)}" class="card-img">
                <button class="play-card-btn hover-reveal" title="Play Track"><i data-lucide="play" class="play-card-icon"></i></button>
                <button class="remove-history-btn" title="Remove from history"><i data-lucide="x" class="small-icon"></i></button>
            </div>
            <div class="card-metadata">
                <h3>${escapeHTML(song.title)}</h3>
                <p>${escapeHTML(song.artist)}</p>
            </div>
        `;

        card.addEventListener('click', (e) => {
            const removeBtn = e.target.closest('.remove-history-btn');
            const playBtn = e.target.closest('.play-card-btn');

            if (removeBtn) {
                e.stopPropagation();
                listeningHistory = (listeningHistory || []).filter(id => id && id !== song?.id);
                localStorage.setItem('mucify_listening_history', JSON.stringify(listeningHistory));
                renderSearchHistory();
            } else {
                const songIdx = (songs || []).findIndex(s => s && s.id === song?.id);
                if (songIdx !== -1) {
                    playSongFromContext(songIdx, songs);
                }
            }
        });

        card.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            showSongContextMenu(song.id, e.clientX, e.clientY);
        });

        historyGrid.appendChild(card);
    });

    if (typeof lucide !== 'undefined') lucide.createIcons();
}

// --- 11A. Search Scoring, Normalization & Debounce ---
function normalizeSearchString(str) {
    if (str == null) return '';
    let s = String(str).trim();
    if (!s) return '';

    // Decompose diacritics and strip combining accent marks safely
    try {
        s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    } catch (e) {
        // Fallback if normalize is unsupported
    }

    s = s.toLowerCase();

    // Replace non-alphanumeric and punctuation with space (Unicode-aware letter & number support)
    try {
        s = s.replace(/[^\p{L}\p{N}\s]/gu, ' ');
    } catch (e) {
        s = s.replace(/[^a-z0-9\s]/g, ' ');
    }

    return s.replace(/\s+/g, ' ').trim();
}

function calculateSongMatchScore(song, rawQuery, normQuery, tokens) {
    if (!song || typeof song !== 'object') return 0;

    const title = typeof song.title === 'string' ? song.title : '';
    const artist = typeof song.artist === 'string' ? song.artist : '';
    const album = typeof song.album === 'string' ? song.album : '';

    const normTitle = normalizeSearchString(title);
    const normArtist = normalizeSearchString(artist);
    const normAlbum = normalizeSearchString(album);

    const titleLower = title.toLowerCase();
    const artistLower = artist.toLowerCase();
    const albumLower = album.toLowerCase();
    const rawLower = typeof rawQuery === 'string' ? rawQuery.toLowerCase().trim() : '';

    // Guard: If normalized query is empty, only match if raw query matches exact text/punctuation in fields
    if (!normQuery) {
        if (rawLower.length > 0 && (titleLower.includes(rawLower) || artistLower.includes(rawLower) || albumLower.includes(rawLower))) {
            return 100;
        }
        return 0;
    }

    // 1. Direct / Exact Matches (highest priority)
    if (normTitle === normQuery) return 2000;
    if (rawLower && titleLower === rawLower) return 1950;
    if (normArtist === normQuery) return 1500;
    if (rawLower && artistLower === rawLower) return 1450;
    if (normAlbum === normQuery) return 1200;

    let score = 0;

    // 2. Starts-with Matches (Title, Artist, Album)
    if (normTitle.startsWith(normQuery)) {
        score += 1000;
    } else if (rawLower && titleLower.startsWith(rawLower)) {
        score += 900;
    }

    if (normArtist.startsWith(normQuery)) {
        score += 700;
    } else if (rawLower && artistLower.startsWith(rawLower)) {
        score += 650;
    }

    if (normAlbum.startsWith(normQuery)) {
        score += 500;
    }

    // 3. Word starts-with (Boundary Matches)
    const titleWords = normTitle.split(' ').filter(Boolean);
    if (titleWords.some(w => w.startsWith(normQuery))) {
        score += 600;
    }

    const artistWords = normArtist.split(' ').filter(Boolean);
    if (artistWords.some(w => w.startsWith(normQuery))) {
        score += 450;
    }

    // 4. Substring Contains Matches
    if (normTitle.includes(normQuery)) {
        score += 400;
    } else if (rawLower && titleLower.includes(rawLower)) {
        score += 350;
    }

    if (normArtist.includes(normQuery)) {
        score += 300;
    } else if (rawLower && artistLower.includes(rawLower)) {
        score += 250;
    }

    if (normAlbum.includes(normQuery)) {
        score += 200;
    }

    // 5. Multi-token match across all fields
    if (tokens && tokens.length > 0) {
        const combined = `${normTitle} ${normArtist} ${normAlbum}`;
        const combinedWords = new Set(combined.split(' ').filter(Boolean));

        const significantTokens = tokens.filter(t => t.length > 1);
        const singleCharTokens = tokens.filter(t => t.length === 1);
        // Single characters must match as distinct standalone words (e.g. 'A' in 'A.R. Rahman')
        const singleCharsMatched = singleCharTokens.every(c => combinedWords.has(c));

        if (significantTokens.length > 0) {
            const allSigMatched = significantTokens.every(t => combined.includes(t));
            if (allSigMatched && singleCharsMatched) {
                score += 300 + (significantTokens.length * 60);
                const wordMatches = significantTokens.filter(t => combinedWords.has(t));
                score += wordMatches.length * 40;
            } else {
                const matchedSig = significantTokens.filter(t => combined.includes(t));
                if (matchedSig.length >= Math.ceil(significantTokens.length * 0.5) && matchedSig.length > 0) {
                    score += matchedSig.length * 40;
                }
            }
        } else if (singleCharTokens.length > 0 && singleCharsMatched) {
            score += 200;
        }
    }

    return score;
}

function handleSearch(source = null, immediate = true) {
    if (immediate) {
        debouncedSearch.cancel();
        executeSearch(source);
    } else {
        debouncedSearch(source);
    }
}

function executeSearch(source = null) {
    const inViewInput = document.getElementById('search-view-input');
    const inViewClearBtn = document.getElementById('search-view-clear');

    let rawQuery = '';
    if (source === 'inview' && inViewInput) {
        rawQuery = inViewInput.value;
        if (elSearchInput && elSearchInput.value !== rawQuery) elSearchInput.value = rawQuery;
    } else if (source === 'header' && elSearchInput) {
        rawQuery = elSearchInput.value;
        if (inViewInput && inViewInput.value !== rawQuery) inViewInput.value = rawQuery;
    } else {
        rawQuery = (elSearchInput ? elSearchInput.value : '') || (inViewInput ? inViewInput.value : '');
        if (elSearchInput && elSearchInput.value !== rawQuery) elSearchInput.value = rawQuery;
        if (inViewInput && inViewInput.value !== rawQuery) inViewInput.value = rawQuery;
    }

    const trimmed = (rawQuery || '').trim();
    const query = trimmed.toLowerCase();
    const normQuery = normalizeSearchString(trimmed);
    const tokens = normQuery ? normQuery.split(' ').filter(Boolean) : [];

    const hasQuery = trimmed.length > 0;
    if (elClearSearchBtn) elClearSearchBtn.style.display = hasQuery ? 'block' : 'none';
    if (inViewClearBtn) inViewClearBtn.style.display = hasQuery ? 'flex' : 'none';

    const resultsSection = document.getElementById('search-results-section');
    const topResultCard = document.getElementById('top-result-card');
    const topSongsList = document.getElementById('top-songs-list');
    const tableResultsBody = document.getElementById('search-results-body');
    const searchHeaderTitle = document.getElementById('search-results-title');
    const historySection = document.getElementById('search-history-section');

    // Case 1: Search bar cleared -> return to default Spotify-style history view
    if (!hasQuery) {
        if (resultsSection) resultsSection.style.display = 'none';
        if (historySection) {
            historySection.style.display = 'block';
            renderSearchHistory();
        }
        if (topResultCard) {
            topResultCard.onclick = null;
            topResultCard.oncontextmenu = null;
            topResultCard.innerHTML = '';
        }
        if (topSongsList) topSongsList.innerHTML = '';
        if (tableResultsBody) tableResultsBody.innerHTML = '';
        return;
    }

    // Case 2: Query active -> show results section
    if (historySection) historySection.style.display = 'none';
    if (resultsSection) resultsSection.style.display = 'block';

    // Compute scores for each valid song
    const scoredSongs = [];
    if (Array.isArray(songs)) {
        for (let i = 0; i < songs.length; i++) {
            const song = songs[i];
            if (!song || typeof song !== 'object') continue;
            const score = calculateSongMatchScore(song, query, normQuery, tokens);
            if (score > 0) {
                scoredSongs.push({ song, score });
            }
        }
    }

    // Sort by score descending (highest score = best match)
    scoredSongs.sort((a, b) => b.score - a.score);
    const filtered = scoredSongs.map(item => item.song);

    // Case 2A: No items match the query -> render user-friendly empty state
    if (filtered.length === 0) {
        if (topResultCard) {
            topResultCard.onclick = null;
            topResultCard.oncontextmenu = null;
            topResultCard.innerHTML = `
                <div style="padding: 28px 16px; color: var(--text-muted); font-size: 14px; text-align: center; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100%; box-sizing: border-box;">
                    <i data-lucide="search" style="width: 36px; height: 36px; margin-bottom: 12px; opacity: 0.5;"></i>
                    <div style="font-size: 15px; font-weight: 600; color: #fff; margin-bottom: 4px;">No top result found</div>
                    <div style="font-size: 13px; color: var(--text-muted);">No direct match for "${escapeHTML(trimmed)}"</div>
                </div>
            `;
        }
        if (topSongsList) {
            topSongsList.innerHTML = `
                <div style="padding: 24px 16px; color: var(--text-muted); font-size: 13px; text-align: center;">
                    No matching songs found
                </div>
            `;
        }
        if (tableResultsBody) {
            tableResultsBody.innerHTML = `
                <tr>
                    <td colspan="5" style="text-align: center; color: var(--text-muted); padding: 44px 16px;">
                        <div style="max-width: 440px; margin: 0 auto;">
                            <i data-lucide="search" style="width: 40px; height: 40px; margin: 0 auto 12px; opacity: 0.5; display: block;"></i>
                            <p style="font-size: 16px; font-weight: 600; color: #fff; margin-bottom: 6px;">No results found for "${escapeHTML(trimmed)}"</p>
                            <p style="font-size: 13px; line-height: 1.5; color: var(--text-muted);">Please check your spelling or try searching with different keywords, artist names, or album titles.</p>
                        </div>
                    </td>
                </tr>
            `;
        }
        if (searchHeaderTitle) {
            searchHeaderTitle.textContent = `All Songs matching "${escapeHTML(trimmed)}" (0)`;
        }
        refreshIcons(miniLikeBtn);
        return;
    }

    // Case 2B: Results found -> 1. Top Result (#1 Best Match)
    const topMatch = filtered[0];

    if (topResultCard) {
        topResultCard.innerHTML = `
            <img src="${topMatch.cover || 'assets/default-cover.png'}" alt="${escapeHTML(topMatch.title || 'Track')}" class="top-result-art">
            <button class="top-result-menu-btn" data-song-id="${escapeHTML(topMatch.id)}" title="More options for ${escapeHTML(topMatch.title || '')}">
                <i data-lucide="more-horizontal" class="small-icon"></i>
            </button>
            <div class="top-result-title">${escapeHTML(topMatch.title || 'Unknown Title')}</div>
            <div class="top-result-meta">
                <span class="top-result-badge">Song</span>
                <span>${escapeHTML(topMatch.artist || 'Unknown Artist')}</span>
                ${topMatch.album ? `<span>•</span><span>${escapeHTML(topMatch.album)}</span>` : ''}
            </div>
            <button class="play-card-btn hover-reveal" title="Play ${escapeHTML(topMatch.title || '')}">
                <i data-lucide="play" class="play-card-icon"></i>
            </button>
        `;
        topResultCard.onclick = (e) => {
            const menuBtn = e.target.closest('.top-result-menu-btn');
            if (menuBtn) {
                e.stopPropagation();
                showSongContextMenu(topMatch.id, e.clientX, e.clientY);
                return;
            }
            playSongFromContext(0, filtered);
        };
        topResultCard.oncontextmenu = (e) => {
            e.preventDefault();
            showSongContextMenu(topMatch.id, e.clientX, e.clientY);
        };
    }

    // 2. Top Songs List (First 4 matches)
    if (topSongsList) {
        topSongsList.innerHTML = '';
        const top4 = filtered.slice(0, 4);

        top4.forEach((song, matchIdx) => {
            const isLiked = Array.isArray(likedSongIds) && likedSongIds.includes(song.id);
            const row = document.createElement('div');
            row.className = 'search-song-row';
            row.innerHTML = `
                <div class="search-song-left">
                    <img src="${song.cover || 'assets/default-cover.png'}" alt="${escapeHTML(song.title || '')}" class="search-song-art">
                    <div class="search-song-info">
                        <span class="search-song-title">${escapeHTML(song.title || 'Unknown Title')}</span>
                        <span class="search-song-artist">${escapeHTML(song.artist || 'Unknown Artist')}</span>
                    </div>
                </div>
                <div class="search-song-right">
                    <button class="row-action-btn ${isLiked ? 'liked' : ''}" data-song-id="${escapeHTML(song.id)}" title="${isLiked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}">
                        <i data-lucide="heart" ${isLiked ? 'fill="var(--primary-green)" color="var(--primary-green)"' : ''} class="small-icon"></i>
                    </button>
                    <span>${escapeHTML(song.duration || '0:00')}</span>
                    <button class="row-menu-btn" data-song-id="${escapeHTML(song.id)}" title="More options">
                        <i data-lucide="more-horizontal" class="small-icon"></i>
                    </button>
                </div>
            `;

            row.addEventListener('click', (e) => {
                const likeBtn = e.target.closest('.row-action-btn');
                const menuBtn = e.target.closest('.row-menu-btn');
                if (likeBtn) {
                    e.stopPropagation();
                    toggleLikeSong(song.id);
                } else if (menuBtn) {
                    e.stopPropagation();
                    showSongContextMenu(song.id, e.clientX, e.clientY);
                } else {
                    playSongFromContext(matchIdx, filtered);
                }
            });

            row.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                showSongContextMenu(song.id, e.clientX, e.clientY);
            });

            topSongsList.appendChild(row);
        });
    }

    // 3. Full Matching Tracks Table
    if (searchHeaderTitle) {
        searchHeaderTitle.textContent = `All Songs matching "${escapeHTML(trimmed)}" (${filtered.length})`;
    }

    if (tableResultsBody) {
        tableResultsBody.innerHTML = '';

        filtered.forEach((song, idx) => {
            const row = document.createElement('tr');
            row.setAttribute('data-song-id', song.id);
            const isLiked = Array.isArray(likedSongIds) && likedSongIds.includes(song.id);

            row.innerHTML = `
                <td class="col-index">
                    <span class="index-num">${idx + 1}</span>
                    <button class="table-row-play-btn"><i data-lucide="play" fill="#fff" color="#fff" class="small-icon"></i></button>
                </td>
                <td class="col-title">
                    <img src="${song.cover || 'assets/default-cover.png'}" alt="${escapeHTML(song.title || '')}">
                    <div class="title-info">
                        <span class="song-name-cell">${escapeHTML(song.title || 'Unknown Title')}</span>
                        <span class="song-artist-cell">${escapeHTML(song.artist || 'Unknown Artist')}</span>
                    </div>
                </td>
                <td class="col-album">${escapeHTML(song.album || '')}</td>
                <td class="col-duration">${escapeHTML(song.duration || '0:00')}</td>
                <td class="col-actions" style="display: flex; align-items: center; justify-content: flex-end; gap: 8px;">
                    <button class="row-action-btn ${isLiked ? 'liked' : ''}" data-song-id="${escapeHTML(song.id)}" title="${isLiked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}">
                        <i data-lucide="heart" ${isLiked ? 'fill="var(--primary-green)" color="var(--primary-green)"' : ''} class="small-icon"></i>
                    </button>
                    <button class="row-menu-btn" data-song-id="${escapeHTML(song.id)}" title="More options" style="color: var(--text-muted); padding: 4px; transition: var(--transition-fast); opacity: 0;"><i data-lucide="more-horizontal" class="small-icon"></i></button>
                </td>
            `;

            row.addEventListener('click', (e) => {
                const likeBtn = e.target.closest('.row-action-btn');
                const menuBtn = e.target.closest('.row-menu-btn');
                if (likeBtn) {
                    e.stopPropagation();
                    toggleLikeSong(song.id);
                } else if (menuBtn) {
                    e.stopPropagation();
                    showSongContextMenu(song.id, e.clientX, e.clientY);
                } else {
                    playSongFromContext(idx, filtered);
                }
            });

            row.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                showSongContextMenu(song.id, e.clientX, e.clientY);
            });

            tableResultsBody.appendChild(row);
        });
    }

    if (typeof lucide !== 'undefined') lucide.createIcons();
    updateActiveRowHighlight();
}

// --- 11B. Spotify-Style Floating Mini Player Logic ---
function initMiniPlayer() {
    const btnMini = document.getElementById('btn-mini-player');
    const mobileBtnMini = document.getElementById('mobile-player-mini-btn');
    const miniPlayer = getMiniEl('floating-mini-player');
    if (!miniPlayer) return;
    miniPlayerNode = miniPlayer;

    const miniBtnPlay = getMiniEl('mini-btn-play');
    const miniBtnPrev = getMiniEl('mini-btn-prev');
    const miniBtnNext = getMiniEl('mini-btn-next');
    const miniBtnShuffle = getMiniEl('mini-btn-shuffle');
    const miniBtnRepeat = getMiniEl('mini-btn-repeat');
    const miniBtnLike = getMiniEl('mini-btn-like');
    const miniBtnClose = getMiniEl('mini-btn-close');
    const miniBtnExpand = getMiniEl('mini-btn-expand');
    const miniBtnLayout = getMiniEl('mini-btn-layout-mode');
    const miniBtnPip = getMiniEl('mini-btn-pip');
    const miniBtnContext = getMiniEl('mini-btn-context');
    const miniPlayerTitle = getMiniEl('mini-player-title');
    const miniArtContainer = getMiniEl('mini-art-container');
    const miniDragHandle = getMiniEl('mini-player-drag-handle');

    // Document Picture-in-Picture check
    if ('documentPictureInPicture' in window && miniBtnPip) {
        miniBtnPip.style.display = 'flex';
        miniBtnPip.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleDocumentPip();
        });
    }

    if (btnMini) {
        btnMini.addEventListener('click', () => toggleMiniPlayer());
    }

    if (mobileBtnMini) {
        mobileBtnMini.addEventListener('click', () => {
            closeMobilePlayer();
            toggleMiniPlayer(true);
        });
    }

    if (miniBtnClose) {
        miniBtnClose.addEventListener('click', (e) => {
            e.stopPropagation();
            if (pipWindow) {
                pipWindow.close();
                return;
            }
            toggleMiniPlayer(false);
        });
    }

    if (miniBtnExpand) {
        miniBtnExpand.addEventListener('click', (e) => {
            e.stopPropagation();
            if (pipWindow) {
                pipWindow.close();
                try { window.focus(); } catch (_) { }
            }
            toggleMiniPlayer(false);
            if (window.innerWidth <= 768) {
                openMobilePlayer();
            } else {
                const nowPlayingBtn = document.getElementById('btn-now-playing');
                if (nowPlayingBtn) toggleNowPlayingPanel();
            }
        });
    }

    if (miniBtnLayout) {
        miniBtnLayout.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleMiniPlayerMode();
        });
    }

    if (miniDragHandle) {
        miniDragHandle.addEventListener('dblclick', () => {
            toggleMiniPlayerMode();
        });
    }

    if (miniBtnPlay) {
        miniBtnPlay.addEventListener('click', (e) => {
            e.stopPropagation();
            togglePlay();
        });
    }

    if (miniBtnPrev) {
        miniBtnPrev.addEventListener('click', (e) => {
            e.stopPropagation();
            prevSong();
        });
    }

    if (miniBtnNext) {
        miniBtnNext.addEventListener('click', (e) => {
            e.stopPropagation();
            nextSong();
        });
    }

    if (miniBtnShuffle) {
        miniBtnShuffle.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleShuffle();
        });
    }

    if (miniBtnRepeat) {
        miniBtnRepeat.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleRepeat();
        });
    }

    if (miniBtnLike) {
        miniBtnLike.addEventListener('click', (e) => {
            e.stopPropagation();
            if (currentQueue[currentSongIndex]) {
                toggleLikeSong(currentQueue[currentSongIndex].id);
            }
        });
    }

    if (miniPlayerTitle) {
        miniPlayerTitle.addEventListener('click', () => {
            if (window.innerWidth <= 768) {
                openMobilePlayer();
            } else {
                toggleNowPlayingPanel();
            }
        });
    }

    if (miniBtnContext) {
        miniBtnContext.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleMiniContextMenu(e);
        });
    }

    if (miniArtContainer) {
        miniArtContainer.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            toggleMiniContextMenu(e);
        });
    }

    // Interactive Scrubber Seeking
    setupMiniProgressScrub();

    // Interactive Volume Slider
    setupMiniVolumeControl();

    // Draggable Mini Player
    setupMiniPlayerDrag();

    // Initial Layout Mode
    setMiniPlayerMode(miniPlayerMode, false);

    // Check if user previously opened mini player
    const savedState = localStorage.getItem('mucify_mini_player_open');
    if (savedState === 'true') {
        toggleMiniPlayer(true);
    }
}

function setMiniPlayerMode(mode, save = true) {
    miniPlayerMode = mode === 'compact' ? 'compact' : 'artwork';
    if (save) localStorage.setItem('mucify_mini_player_mode', miniPlayerMode);

    const miniPlayer = getMiniEl('floating-mini-player');
    const layoutIcon = getMiniEl('mini-layout-icon');
    const layoutBtn = getMiniEl('mini-btn-layout-mode');
    if (!miniPlayer) return;

    if (miniPlayerMode === 'compact') {
        miniPlayer.classList.remove('mode-artwork');
        miniPlayer.classList.add('mode-compact');
        if (layoutIcon) layoutIcon.setAttribute('data-lucide', 'disc');
        if (layoutBtn) layoutBtn.setAttribute('title', 'Switch to Artwork View');
    } else {
        miniPlayer.classList.remove('mode-compact');
        miniPlayer.classList.add('mode-artwork');
        if (layoutIcon) layoutIcon.setAttribute('data-lucide', 'minimize-2');
        if (layoutBtn) layoutBtn.setAttribute('title', 'Switch to Compact Bar View');
    }

    if (pipWindow) {
        try {
            if (pipWindow.resizeTo) {
                pipWindow.resizeTo(320, miniPlayerMode === 'compact' ? 134 : 436);
            }
        } catch (_) { }
    } else {
        ensureMiniPlayerInBounds();
    }
    refreshIcons();
}

function toggleMiniPlayerMode() {
    setMiniPlayerMode(miniPlayerMode === 'artwork' ? 'compact' : 'artwork');
}

function toggleMiniPlayer(forceState = null) {
    const miniPlayer = getMiniEl('floating-mini-player');
    const btnMini = document.getElementById('btn-mini-player');
    if (!miniPlayer) return;

    if (forceState !== null) {
        isMiniPlayerOpen = forceState;
    } else {
        isMiniPlayerOpen = !isMiniPlayerOpen;
    }

    if (!isMiniPlayerOpen && pipWindow) {
        pipWindow.close();
        return;
    }

    miniPlayer.style.display = isMiniPlayerOpen ? 'flex' : 'none';
    if (btnMini) btnMini.classList.toggle('active', isMiniPlayerOpen);

    localStorage.setItem('mucify_mini_player_open', isMiniPlayerOpen ? 'true' : 'false');

    if (isMiniPlayerOpen) {
        restoreMiniPlayerPosition();
        syncMiniPlayerCurrentTrack();
        syncVolumeUI();
        refreshIcons();
    }
}

async function toggleDocumentPip() {
    const miniPlayer = getMiniEl('floating-mini-player');
    if (!miniPlayer) return;

    if (!('documentPictureInPicture' in window)) {
        toggleMiniPlayer(true);
        if (typeof showToast === 'function') {
            showToast('Floating window not supported by this browser. Opened miniplayer instead.');
        }
        return;
    }

    if (pipWindow) {
        pipWindow.close();
        pipWindow = null;
        return;
    }

    try {
        const isCompact = miniPlayerMode === 'compact';
        pipWindow = await window.documentPictureInPicture.requestWindow({
            width: 320,
            height: isCompact ? 134 : 436
        });

        // Copy font links and parent stylesheets into PiP window
        document.querySelectorAll('link[rel="stylesheet"], link[rel="preconnect"]').forEach(link => {
            const clone = link.cloneNode(true);
            pipWindow.document.head.appendChild(clone);
        });

        [...document.styleSheets].forEach((styleSheet) => {
            try {
                if (styleSheet.href && styleSheet.href.startsWith(window.location.origin)) {
                    const cssRules = [...styleSheet.cssRules].map((rule) => rule.cssText).join('\n');
                    const style = document.createElement('style');
                    style.textContent = cssRules;
                    pipWindow.document.head.appendChild(style);
                }
            } catch (e) { }
        });

        // Inject PiP specific styles for high aesthetics & dark glowing look
        const pipStyle = document.createElement('style');
        pipStyle.textContent = `
            :root {
                --primary-green: #1db954;
                --primary-green-hover: #1ed760;
                --text-muted: #b3b3b3;
                --font-primary: 'Montserrat', -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
            }
            * {
                box-sizing: border-box;
                margin: 0;
                padding: 0;
                -webkit-font-smoothing: antialiased;
                user-select: none;
            }
            html, body {
                width: 100vw;
                height: 100vh;
                margin: 0;
                padding: 0;
                background: #0d0d0f;
                background: radial-gradient(circle at 50% 12%, rgba(29, 185, 84, 0.16) 0%, rgba(13, 13, 15, 0.99) 70%);
                color: #ffffff;
                font-family: var(--font-primary);
                overflow: hidden;
                display: flex;
                flex-direction: column;
            }
            .floating-mini-player {
                position: static !important;
                width: 100% !important;
                max-width: 100% !important;
                height: 100% !important;
                border-radius: 0 !important;
                border: none !important;
                box-shadow: none !important;
                padding: 10px 14px 10px 14px !important;
                background: transparent !important;
                display: flex !important;
                justify-content: space-between !important;
                animation: none !important;
            }
            .floating-mini-player.mode-compact {
                padding: 8px 12px 8px 12px !important;
            }
            .floating-mini-player .mini-player-header-bar {
                cursor: default !important;
                padding-bottom: 4px;
                border-bottom: 1px solid rgba(255, 255, 255, 0.08);
            }
        `;
        pipWindow.document.head.appendChild(pipStyle);

        pipWindow.document.title = 'Mucify Miniplayer';

        // Add class to miniPlayer for PiP mode
        miniPlayer.classList.add('pip-mode');

        // Move the mini player DOM into the PiP window
        pipWindow.document.body.appendChild(miniPlayer);
        miniPlayer.style.display = 'flex';

        // Mark PiP button as active
        const pipBtn = getMiniEl('mini-btn-pip');
        if (pipBtn) {
            pipBtn.classList.add('active');
            pipBtn.setAttribute('title', 'Return to Main Window');
        }

        // Return element back to main window on PiP close
        pipWindow.addEventListener('pagehide', () => {
            const player = getMiniEl('floating-mini-player');
            if (player) {
                player.classList.remove('pip-mode');
                player.style.position = 'fixed';
                player.style.width = '';
                player.style.maxWidth = '';
                player.style.height = '';
                player.style.boxShadow = '';
                document.body.appendChild(player);
                restoreMiniPlayerPosition();
                player.style.display = isMiniPlayerOpen ? 'flex' : 'none';
            }

            const pBtn = document.getElementById('mini-btn-pip');
            if (pBtn) {
                pBtn.classList.remove('active');
                pBtn.setAttribute('title', 'Open in Floating Window (Picture-in-Picture)');
            }

            pipWindow = null;
            syncMiniPlayerCurrentTrack();
            syncVolumeUI();
            updatePlayPauseUI();
            refreshIcons();
        });

        syncMiniPlayerCurrentTrack();
        syncVolumeUI();
        updatePlayPauseUI();
        refreshIcons();
    } catch (err) {
        console.warn('[Mucify] Failed to launch Document PiP:', err);
    }
}

function syncMiniPlayerCurrentTrack() {
    const song = currentQueue[currentSongIndex];
    if (!song) return;

    const miniArt = getMiniEl('mini-player-art');
    const miniCompactArt = getMiniEl('mini-compact-art');
    const miniArtGlow = getMiniEl('mini-art-glow');
    const miniTitle = getMiniEl('mini-player-title');
    const miniArtist = getMiniEl('mini-player-artist');
    const miniLike = getMiniEl('mini-btn-like');
    const miniBtnShuffle = getMiniEl('mini-btn-shuffle');
    const miniBtnRepeat = getMiniEl('mini-btn-repeat');

    const coverSrc = song.cover || 'assets/default-cover.png';
    if (miniArt) miniArt.src = coverSrc;
    if (miniCompactArt) miniCompactArt.src = coverSrc;
    if (miniArtGlow) miniArtGlow.style.backgroundImage = `url("${coverSrc}")`;
    if (miniTitle) miniTitle.textContent = song.title || 'Unknown Title';
    if (miniArtist) miniArtist.textContent = song.artist || 'Unknown Artist';

    if (miniLike) {
        const isLiked = Array.isArray(likedSongIds) && likedSongIds.includes(song.id);
        miniLike.classList.toggle('liked', isLiked);
        miniLike.innerHTML = `<i data-lucide="heart" ${isLiked ? 'fill="var(--primary-green)" color="var(--primary-green)"' : ''} class="small-icon"></i>`;
    }

    if (miniBtnShuffle) {
        miniBtnShuffle.classList.toggle('active', Boolean(isShuffle));
    }

    if (miniBtnRepeat) {
        miniBtnRepeat.classList.toggle('active', repeatMode !== 'off');
        miniBtnRepeat.classList.toggle('repeat-one', repeatMode === 'one');
    }

    updateMiniPlayerProgress();
    updatePlayPauseUI();
    refreshIcons();
}

function updateMiniPlayerProgress() {
    if ((!isMiniPlayerOpen && !pipWindow) || isMiniScrubbing) return;
    const current = audio.currentTime || 0;
    const dur = audio.duration || (currentQueue[currentSongIndex] && currentQueue[currentSongIndex].durationSec) || 0;

    const curElem = getMiniEl('mini-time-current');
    const totElem = getMiniEl('mini-time-total');
    const fillElem = getMiniEl('mini-progress-fill');
    const thumbElem = getMiniEl('mini-progress-thumb');

    if (curElem) curElem.textContent = formatTime(current);
    if (totElem && dur) totElem.textContent = formatTime(dur);

    if (dur > 0) {
        const pct = Math.max(0, Math.min(100, (current / dur) * 100));
        if (fillElem) fillElem.style.width = `${pct}%`;
        if (thumbElem) thumbElem.style.left = `${pct}%`;
    }
}

function setupMiniProgressScrub() {
    const track = getMiniEl('mini-progress-track');
    if (!track) return;

    function getTrackFrac(e) {
        const rect = track.getBoundingClientRect();
        const clientX = e.touches ? e.touches[0].clientX : e.clientX;
        return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    }

    function applyScrubVisual(frac) {
        const fillElem = getMiniEl('mini-progress-fill');
        const thumbElem = getMiniEl('mini-progress-thumb');
        const curElem = getMiniEl('mini-time-current');
        const dur = audio.duration || (currentQueue[currentSongIndex] && currentQueue[currentSongIndex].durationSec) || 0;

        if (fillElem) fillElem.style.width = `${frac * 100}%`;
        if (thumbElem) thumbElem.style.left = `${frac * 100}%`;
        if (curElem && dur > 0) curElem.textContent = formatTime(frac * dur);
    }

    function startScrub(e) {
        isMiniScrubbing = true;
        track.classList.add('is-scrubbing');
        const ownerDoc = track.ownerDocument || document;
        let currentFrac = getTrackFrac(e);
        applyScrubVisual(currentFrac);

        function onPointerMove(moveEvent) {
            if (!isMiniScrubbing) return;
            currentFrac = getTrackFrac(moveEvent);
            applyScrubVisual(currentFrac);
        }

        function onPointerUp(upEvent) {
            if (!isMiniScrubbing) return;
            isMiniScrubbing = false;
            track.classList.remove('is-scrubbing');
            if (upEvent) {
                currentFrac = getTrackFrac(upEvent);
                applyScrubVisual(currentFrac);
            }
            if (audio.duration && !isNaN(audio.duration)) {
                audio.currentTime = currentFrac * audio.duration;
            }
            ownerDoc.removeEventListener('mousemove', onPointerMove);
            ownerDoc.removeEventListener('mouseup', onPointerUp);
            ownerDoc.removeEventListener('touchmove', onPointerMove);
            ownerDoc.removeEventListener('touchend', onPointerUp);
        }

        ownerDoc.addEventListener('mousemove', onPointerMove);
        ownerDoc.addEventListener('mouseup', onPointerUp);
        ownerDoc.addEventListener('touchmove', onPointerMove, { passive: true });
        ownerDoc.addEventListener('touchend', onPointerUp);
    }

    track.addEventListener('mousedown', startScrub);
    track.addEventListener('touchstart', startScrub, { passive: true });
}

function setupMiniVolumeControl() {
    const miniBtnVol = getMiniEl('mini-btn-volume');
    const miniVolTrack = getMiniEl('mini-volume-track');

    if (miniBtnVol) {
        miniBtnVol.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleMute();
        });
    }

    if (miniVolTrack) {
        let isVolDragging = false;

        function setVolFromEvent(e) {
            const rect = miniVolTrack.getBoundingClientRect();
            const clientX = e.touches ? e.touches[0].clientX : e.clientX;
            const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
            volume = frac;
            isMuted = frac === 0;
            if (audio) {
                audio.muted = isMuted;
                audio.volume = isMuted ? 0 : volume;
            }
            localStorage.setItem('mucify_volume', volume.toString());
            syncVolumeUI();
        }

        function startVolDrag(e) {
            isVolDragging = true;
            const ownerDoc = miniVolTrack.ownerDocument || document;
            setVolFromEvent(e);

            function onMove(ev) {
                if (isVolDragging) setVolFromEvent(ev);
            }

            function onUp() {
                isVolDragging = false;
                ownerDoc.removeEventListener('mousemove', onMove);
                ownerDoc.removeEventListener('mouseup', onUp);
                ownerDoc.removeEventListener('touchmove', onMove);
                ownerDoc.removeEventListener('touchend', onUp);
            }

            ownerDoc.addEventListener('mousemove', onMove);
            ownerDoc.addEventListener('mouseup', onUp);
            ownerDoc.addEventListener('touchmove', onMove, { passive: true });
            ownerDoc.addEventListener('touchend', onUp);
        }

        miniVolTrack.addEventListener('mousedown', startVolDrag);
        miniVolTrack.addEventListener('touchstart', startVolDrag, { passive: true });
    }
}

function setupMiniPlayerDrag() {
    const handle = getMiniEl('mini-player-drag-handle');
    const player = getMiniEl('floating-mini-player');
    if (!handle || !player) return;

    let isDragging = false;
    let startX = 0, startY = 0;
    let initialLeft = 0, initialTop = 0;

    function onPointerDown(e) {
        if (pipWindow) return; // Do not drag inside native PiP window
        if (e.target.closest('button') || e.target.closest('.mini-top-actions')) return;
        isDragging = true;
        const clientX = e.touches ? e.touches[0].clientX : e.clientX;
        const clientY = e.touches ? e.touches[0].clientY : e.clientY;

        const rect = player.getBoundingClientRect();
        startX = clientX;
        startY = clientY;
        initialLeft = rect.left;
        initialTop = rect.top;

        player.style.right = 'auto';
        player.style.bottom = 'auto';
        player.style.left = `${initialLeft}px`;
        player.style.top = `${initialTop}px`;

        document.addEventListener('mousemove', onPointerMove);
        document.addEventListener('mouseup', onPointerUp);
        document.addEventListener('touchmove', onPointerMove, { passive: false });
        document.addEventListener('touchend', onPointerUp);
    }

    function onPointerMove(e) {
        if (!isDragging) return;
        if (e.cancelable) e.preventDefault();
        const clientX = e.touches ? e.touches[0].clientX : e.clientX;
        const clientY = e.touches ? e.touches[0].clientY : e.clientY;

        const deltaX = clientX - startX;
        const deltaY = clientY - startY;

        let newX = initialLeft + deltaX;
        let newY = initialTop + deltaY;

        const maxX = window.innerWidth - player.offsetWidth - 8;
        const maxY = window.innerHeight - player.offsetHeight - 8;

        newX = Math.max(8, Math.min(newX, maxX));
        newY = Math.max(8, Math.min(newY, maxY));

        player.style.left = `${newX}px`;
        player.style.top = `${newY}px`;
    }

    function onPointerUp() {
        if (!isDragging) return;
        isDragging = false;
        document.removeEventListener('mousemove', onPointerMove);
        document.removeEventListener('mouseup', onPointerUp);
        document.removeEventListener('touchmove', onPointerMove);
        document.removeEventListener('touchend', onPointerUp);

        saveMiniPlayerPosition();
    }

    handle.addEventListener('mousedown', onPointerDown);
    handle.addEventListener('touchstart', onPointerDown, { passive: true });
}

function saveMiniPlayerPosition() {
    const player = getMiniEl('floating-mini-player');
    if (!player || pipWindow) return;
    const computedPos = window.getComputedStyle(player).position;
    if (computedPos !== 'fixed') return;
    const rect = player.getBoundingClientRect();
    const pos = { left: Math.round(rect.left), top: Math.round(rect.top) };
    try {
        localStorage.setItem('mucify_mini_player_pos', JSON.stringify(pos));
    } catch (e) { }
}

function restoreMiniPlayerPosition() {
    const player = getMiniEl('floating-mini-player');
    if (!player || pipWindow) return;

    const saved = localStorage.getItem('mucify_mini_player_pos');
    if (saved) {
        try {
            const pos = JSON.parse(saved);
            if (typeof pos.left === 'number' && typeof pos.top === 'number') {
                const maxX = window.innerWidth - player.offsetWidth - 8;
                const maxY = window.innerHeight - player.offsetHeight - 8;
                const safeX = Math.max(8, Math.min(pos.left, maxX));
                const safeY = Math.max(8, Math.min(pos.top, maxY));
                player.style.right = 'auto';
                player.style.bottom = 'auto';
                player.style.left = `${safeX}px`;
                player.style.top = `${safeY}px`;
                return;
            }
        } catch (e) { }
    }

    // Default: bottom right corner
    player.style.right = '24px';
    player.style.bottom = '104px';
    player.style.left = 'auto';
    player.style.top = 'auto';
}

function ensureMiniPlayerInBounds() {
    const player = getMiniEl('floating-mini-player');
    if (!player || pipWindow || player.style.left === 'auto' || !player.style.left) return;
    const computedPos = window.getComputedStyle(player).position;
    if (computedPos !== 'fixed') return;
    const rect = player.getBoundingClientRect();
    const maxX = window.innerWidth - player.offsetWidth - 8;
    const maxY = window.innerHeight - player.offsetHeight - 8;
    if (rect.left > maxX || rect.top > maxY) {
        player.style.left = `${Math.max(8, Math.min(rect.left, maxX))}px`;
        player.style.top = `${Math.max(8, Math.min(rect.top, maxY))}px`;
        saveMiniPlayerPosition();
    }
}

function toggleMiniContextMenu(e) {
    if (e) e.stopPropagation();
    let menu = getMiniEl('mini-context-dropdown');
    if (menu) {
        menu.remove();
        return;
    }
    const miniPlayer = getMiniEl('floating-mini-player');
    if (!miniPlayer) return;

    const song = currentQueue[currentSongIndex];
    if (!song) return;

    const isLiked = Array.isArray(likedSongIds) && likedSongIds.includes(song.id);

    menu = (miniPlayer.ownerDocument || document).createElement('div');
    menu.id = 'mini-context-dropdown';
    menu.className = 'mini-context-dropdown';
    menu.innerHTML = `
        <div class="mini-menu-item" id="mini-menu-like">
            <i data-lucide="heart" ${isLiked ? 'fill="var(--primary-green)" color="var(--primary-green)"' : ''} style="width:14px;height:14px;"></i>
            <span>${isLiked ? 'Remove from Liked Songs' : 'Save to Liked Songs'}</span>
        </div>
        <div class="mini-menu-item" id="mini-menu-view">
            <i data-lucide="${miniPlayerMode === 'compact' ? 'disc' : 'minimize-2'}" style="width:14px;height:14px;"></i>
            <span>${miniPlayerMode === 'compact' ? 'Artwork View' : 'Compact View'}</span>
        </div>
        <div class="mini-menu-item" id="mini-menu-expand">
            <i data-lucide="maximize-2" style="width:14px;height:14px;"></i>
            <span>Open in Tab</span>
        </div>
        <div class="mini-menu-item mini-menu-danger" id="mini-menu-close">
            <i data-lucide="x" style="width:14px;height:14px;"></i>
            <span>Close Miniplayer</span>
        </div>
    `;

    miniPlayer.appendChild(menu);
    refreshIcons(menu);

    menu.querySelector('#mini-menu-like').addEventListener('click', (ev) => {
        ev.stopPropagation();
        toggleLikeSong(song.id);
        menu.remove();
    });

    menu.querySelector('#mini-menu-view').addEventListener('click', (ev) => {
        ev.stopPropagation();
        toggleMiniPlayerMode();
        menu.remove();
    });

    menu.querySelector('#mini-menu-expand').addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (pipWindow) {
            pipWindow.close();
            try { window.focus(); } catch (_) { }
        }
        toggleMiniPlayer(false);
        if (window.innerWidth <= 768) {
            openMobilePlayer();
        } else {
            toggleNowPlayingPanel();
        }
        menu.remove();
    });

    menu.querySelector('#mini-menu-close').addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (pipWindow) {
            pipWindow.close();
        } else {
            toggleMiniPlayer(false);
        }
        menu.remove();
    });

    const closeDropdown = (ev) => {
        if (!menu.contains(ev.target) && ev.target.id !== 'mini-btn-context') {
            menu.remove();
            (miniPlayer.ownerDocument || document).removeEventListener('click', closeDropdown);
        }
    };
    setTimeout(() => {
        (miniPlayer.ownerDocument || document).addEventListener('click', closeDropdown);
    }, 50);
}
// --- SPOTIFY-STYLE MOBILE ACTION SHEET (OPTIONS BOTTOM SHEET) ---
function closeMobileActionSheet() {
    const sheet = document.getElementById('mobile-action-sheet');
    const backdrop = document.getElementById('mobile-action-sheet-backdrop');
    if (sheet) {
        sheet.classList.remove('open');
        sheet.style.transform = '';
    }
    if (backdrop) backdrop.classList.remove('open');
    if (activeSheetDismissTimeout) clearTimeout(activeSheetDismissTimeout);
    activeSheetDismissTimeout = setTimeout(() => {
        const plPanel = document.getElementById('mobile-sheet-playlists-panel');
        const actionsList = document.getElementById('mobile-sheet-actions');
        if (plPanel) plPanel.style.display = 'none';
        if (actionsList) actionsList.style.display = 'flex';
    }, 320);
}

function openMobileActionSheetForSong(songId, context = null) {
    const sheet = document.getElementById('mobile-action-sheet');
    const backdrop = document.getElementById('mobile-action-sheet-backdrop');
    const art = document.getElementById('mobile-sheet-art');
    const title = document.getElementById('mobile-sheet-title');
    const subtitle = document.getElementById('mobile-sheet-subtitle');
    const likeBtn = document.getElementById('mobile-sheet-header-like-btn');
    const actionsList = document.getElementById('mobile-sheet-actions');
    const plPanel = document.getElementById('mobile-sheet-playlists-panel');

    if (!sheet || !backdrop || !actionsList) return;

    const song = (songs || []).find(s => s && s.id === songId);
    if (!song) return;

    const isLiked = likedSongIds.includes(songId);

    // Header Setup
    if (art) art.src = song.cover;
    if (title) title.textContent = song.title;
    if (subtitle) subtitle.textContent = `${song.artist} • ${song.album || 'Single'}`;

    if (likeBtn) {
        likeBtn.style.display = 'flex';
        likeBtn.classList.toggle('liked', isLiked);
        likeBtn.innerHTML = isLiked ?
            '<i data-lucide="heart" fill="var(--primary-green)" color="var(--primary-green)"></i>' :
            '<i data-lucide="heart"></i>';
        likeBtn.onclick = (e) => {
            e.stopPropagation();
            toggleLikeSong(songId);
            const nowLiked = likedSongIds.includes(songId);
            likeBtn.classList.toggle('liked', nowLiked);
            likeBtn.innerHTML = nowLiked ?
                '<i data-lucide="heart" fill="var(--primary-green)" color="var(--primary-green)"></i>' :
                '<i data-lucide="heart"></i>';
            refreshIcons(miniLikeBtn);
            const likeItem = actionsList.querySelector('.sheet-action-item.like-toggle');
            if (likeItem) {
                likeItem.innerHTML = nowLiked ?
                    `<i data-lucide="heart" fill="var(--primary-green)" color="var(--primary-green)"></i> <span>Remove from Liked Songs</span>` :
                    `<i data-lucide="heart"></i> <span>Save to Liked Songs</span>`;
                likeItem.classList.toggle('active-item', nowLiked);
                refreshIcons(miniLikeBtn);
            }
        };
    }

    if (plPanel) plPanel.style.display = 'none';
    actionsList.style.display = 'flex';
    actionsList.innerHTML = '';

    // 1. Like Action
    const itemLike = document.createElement('div');
    itemLike.className = `sheet-action-item like-toggle ${isLiked ? 'active-item' : ''}`;
    itemLike.innerHTML = isLiked ?
        `<i data-lucide="heart" fill="var(--primary-green)" color="var(--primary-green)"></i> <span>Remove from Liked Songs</span>` :
        `<i data-lucide="heart"></i> <span>Save to Liked Songs</span>`;
    itemLike.onclick = () => {
        toggleLikeSong(songId);
        closeMobileActionSheet();
    };
    actionsList.appendChild(itemLike);

    // 2. Add to Playlist
    const itemAddPl = document.createElement('div');
    itemAddPl.className = 'sheet-action-item';
    itemAddPl.innerHTML = `<i data-lucide="plus-circle"></i> <span>Add to Playlist</span> <i data-lucide="chevron-right" class="action-chevron"></i>`;
    itemAddPl.onclick = () => {
        actionsList.style.display = 'none';
        if (plPanel) {
            plPanel.style.display = 'flex';
            populatePlaylistSheetList(songId);
        }
    };
    actionsList.appendChild(itemAddPl);

    // 3. Play Next
    const itemPlayNext = document.createElement('div');
    itemPlayNext.className = 'sheet-action-item';
    itemPlayNext.innerHTML = `<i data-lucide="corner-down-right"></i> <span>Play Next</span>`;
    itemPlayNext.onclick = () => {
        userQueue.unshift(song);
        window.userQueue = userQueue;
        if (currentView === 'queue') renderQueueView();
        showToast(`"${song.title}" will play next`);
        closeMobileActionSheet();
    };
    actionsList.appendChild(itemPlayNext);

    // 4. Add to Queue
    const itemAddQueue = document.createElement('div');
    itemAddQueue.className = 'sheet-action-item';
    itemAddQueue.innerHTML = `<i data-lucide="list-plus"></i> <span>Add to Queue</span>`;
    itemAddQueue.onclick = () => {
        userQueue.push(song);
        window.userQueue = userQueue;
        if (currentView === 'queue') renderQueueView();
        showToast(`Added "${song.title}" to queue`);
        closeMobileActionSheet();
    };
    actionsList.appendChild(itemAddQueue);

    // 5. View Queue
    const itemOpenQueue = document.createElement('div');
    itemOpenQueue.className = 'sheet-action-item';
    itemOpenQueue.innerHTML = `<i data-lucide="list-music"></i> <span>View Current Queue</span>`;
    itemOpenQueue.onclick = () => {
        closeMobileActionSheet();
        closeMobileFullPlayer();
        navigate('queue');
    };
    actionsList.appendChild(itemOpenQueue);

    // 5. Go to Album
    if (song.album) {
        const itemGoAlbum = document.createElement('div');
        itemGoAlbum.className = 'sheet-action-item';
        itemGoAlbum.innerHTML = `<i data-lucide="disc-3"></i> <span>View Album "${escapeHTML(song.album)}"</span>`;
        itemGoAlbum.onclick = () => {
            closeMobileActionSheet();
            closeMobileFullPlayer();
            navigate('albums');
            setTimeout(() => {
                const movies = getAlbumsGroupedByMovies();
                const matched = movies.find(m => m.name.toLowerCase() === song.album.toLowerCase());
                if (matched) {
                    openAlbumDetail(matched, true);
                }
            }, 60);
        };
        actionsList.appendChild(itemGoAlbum);
    }

    // 6. Go to Artist
    if (song.artist) {
        const itemGoArtist = document.createElement('div');
        itemGoArtist.className = 'sheet-action-item';
        itemGoArtist.innerHTML = `<i data-lucide="user"></i> <span>View Artist "${escapeHTML(song.artist)}"</span>`;
        itemGoArtist.onclick = () => {
            closeMobileActionSheet();
            closeMobileFullPlayer();
            navigate('albums');
            setTimeout(() => {
                albumsMode = 'directors';
                albumsSearchQuery = song.artist.toLowerCase();
                const input = document.getElementById('albums-filter-input');
                if (input) input.value = song.artist;
                renderAlbumsView();
            }, 60);
        };
        actionsList.appendChild(itemGoArtist);
    }

    // 7. Share Song
    const itemShare = document.createElement('div');
    itemShare.className = 'sheet-action-item';
    itemShare.innerHTML = `<i data-lucide="share-2"></i> <span>Share Track</span>`;
    itemShare.onclick = () => {
        closeMobileActionSheet();
        if (navigator.share) {
            navigator.share({
                title: `${song.title} - Mucify`,
                text: `Listen to "${song.title}" by ${song.artist} on Mucify!`,
                url: window.location.href
            }).catch(() => { });
        } else {
            navigator.clipboard.writeText(`${window.location.origin}${window.location.pathname}?song=${encodeURIComponent(song.title)}`)
                .then(() => showToast(`Link copied to clipboard!`))
                .catch(() => showToast(`Sharing "${song.title}"`));
        }
    };
    actionsList.appendChild(itemShare);

    // Queue-specific or Playlist-specific items
    if (context && context.fromQueue) {
        if (context.upcomingIndex > 0) {
            const itemMoveTop = document.createElement('div');
            itemMoveTop.className = 'sheet-action-item';
            itemMoveTop.innerHTML = `<i data-lucide="arrow-up-to-line"></i> <span>Move to Top (Play Next)</span>`;
            itemMoveTop.onclick = () => {
                reorderUpcomingQueue(context.upcomingIndex, 0);
                renderQueueView();
                closeMobileActionSheet();
            };
            actionsList.appendChild(itemMoveTop);
        }

        const itemRemoveQueue = document.createElement('div');
        itemRemoveQueue.className = 'sheet-action-item danger';
        itemRemoveQueue.innerHTML = `<i data-lucide="trash-2"></i> <span>Remove from Queue</span>`;
        itemRemoveQueue.onclick = () => {
            if (context.isUserQueued && typeof context.userIdx === 'number') {
                userQueue.splice(context.userIdx, 1);
            } else if (typeof context.contextIdx === 'number') {
                currentQueue.splice(context.contextIdx, 1);
            } else {
                userQueue = (userQueue || []).filter(s => s && song?.id && s.id !== song.id);
            }
            window.userQueue = userQueue;
            window.currentQueue = currentQueue;
            renderQueueView();
            showToast(`Removed "${song.title}" from queue`);
            closeMobileActionSheet();
        };
        actionsList.appendChild(itemRemoveQueue);
    } else if (currentView === 'playlist' && activePlaylistId && activePlaylistId !== 'liked') {
        const itemRemovePl = document.createElement('div');
        itemRemovePl.className = 'sheet-action-item danger';
        itemRemovePl.innerHTML = `<i data-lucide="trash-2"></i> <span>Remove from this Playlist</span>`;
        itemRemovePl.onclick = () => {
            const pl = playlists[activePlaylistId];
            if (pl) {
                pl.songs = (pl.songs || []).filter(id => id && id !== songId);
                savePlaylists();
                renderPlaylistView(activePlaylistId);
                showToast(`Removed from "${pl.name}"`);
            }
            closeMobileActionSheet();
        };
        actionsList.appendChild(itemRemovePl);
    }

    if (typeof lucide !== 'undefined') lucide.createIcons();

    sheet.classList.add('open');
    backdrop.classList.add('open');
}

function populatePlaylistSheetList(songId) {
    const plList = document.getElementById('mobile-sheet-playlists-list');
    if (!plList) return;
    plList.innerHTML = '';

    const keys = Object.keys(playlists).filter(k => k !== 'liked');
    if (keys.length === 0) {
        plList.innerHTML = `
            <div style="text-align: center; padding: 24px 12px; color: var(--text-muted); font-size: 13px;">
                No custom playlists yet.<br>Tap "New Playlist" above to create one!
            </div>
        `;
        return;
    }

    keys.forEach(key => {
        const pl = playlists[key];
        const alreadyIn = pl.songs.includes(songId);
        const item = document.createElement('div');
        item.className = 'sheet-playlist-item';
        item.innerHTML = `
            <img src="${escapeHTML(pl.art)}" alt="">
            <div class="sheet-pl-meta">
                <div class="sheet-pl-name">${escapeHTML(pl.name)}</div>
                <div class="sheet-pl-count">${pl.songs.length} ${pl.songs.length === 1 ? 'song' : 'songs'}${alreadyIn ? ' • Already added' : ''}</div>
            </div>
            ${alreadyIn ? '<i data-lucide="check" style="color: var(--primary-green); width: 18px; height: 18px;"></i>' : '<i data-lucide="plus" style="color: var(--text-muted); width: 18px; height: 18px;"></i>'}
        `;
        item.onclick = () => {
            if (!pl.songs.includes(songId)) {
                pl.songs.push(songId);
                savePlaylists();
                showToast(`Added to "${pl.name}"`);
            } else {
                showToast(`Already in "${pl.name}"`);
            }
            closeMobileActionSheet();
        };
        plList.appendChild(item);
    });

    if (typeof lucide !== 'undefined') lucide.createIcons();
}

function openMobileActionSheetForPlaylist(playlistId) {
    const sheet = document.getElementById('mobile-action-sheet');
    const backdrop = document.getElementById('mobile-action-sheet-backdrop');
    const art = document.getElementById('mobile-sheet-art');
    const title = document.getElementById('mobile-sheet-title');
    const subtitle = document.getElementById('mobile-sheet-subtitle');
    const likeBtn = document.getElementById('mobile-sheet-header-like-btn');
    const actionsList = document.getElementById('mobile-sheet-actions');
    const plPanel = document.getElementById('mobile-sheet-playlists-panel');

    if (!sheet || !backdrop || !actionsList) return;
    const pl = playlists[playlistId];
    if (!pl) return;

    if (art) art.src = pl.art;
    if (title) title.textContent = pl.name;
    if (subtitle) subtitle.textContent = `Playlist • ${pl.songs.length} ${pl.songs.length === 1 ? 'song' : 'songs'}`;
    if (likeBtn) likeBtn.style.display = 'none';

    if (plPanel) plPanel.style.display = 'none';
    actionsList.style.display = 'flex';
    actionsList.innerHTML = '';

    // 1. Play Playlist
    const itemPlay = document.createElement('div');
    itemPlay.className = 'sheet-action-item';
    itemPlay.innerHTML = `<i data-lucide="play"></i> <span>Play Playlist</span>`;
    itemPlay.onclick = () => {
        closeMobileActionSheet();
        playPlaylist(playlistId);
    };
    actionsList.appendChild(itemPlay);

    // 2. Add Songs to Playlist
    const itemAddSongs = document.createElement('div');
    itemAddSongs.className = 'sheet-action-item';
    itemAddSongs.innerHTML = `<i data-lucide="plus-circle"></i> <span>Add Songs to Playlist</span>`;
    itemAddSongs.onclick = () => {
        closeMobileActionSheet();
        navigate('playlist', true, playlistId);
        const addQueueModal = document.getElementById('queue-add-modal');
        if (addQueueModal) {
            addQueueModal.style.display = 'flex';
            renderQueueAddModalList(playlistId);
        }
    };
    actionsList.appendChild(itemAddSongs);

    // 3. Rename Playlist
    const itemRename = document.createElement('div');
    itemRename.className = 'sheet-action-item';
    itemRename.innerHTML = `<i data-lucide="edit-3"></i> <span>Rename Playlist</span>`;
    itemRename.onclick = async () => {
        closeMobileActionSheet();
        const newName = await showPlaylistModal("Rename Playlist", pl.name);
        if (newName && newName.trim() !== '') {
            pl.name = newName.trim();
            savePlaylists();
            renderSidebarPlaylists();
            renderLibraryView();
            renderHomeView();
            if (activePlaylistId === playlistId) {
                renderPlaylistView(playlistId);
            }
            showToast(`Renamed to "${pl.name}"`);
        }
    };
    actionsList.appendChild(itemRename);

    // 4. Delete Playlist
    const itemDelete = document.createElement('div');
    itemDelete.className = 'sheet-action-item danger';
    itemDelete.innerHTML = `<i data-lucide="trash-2"></i> <span>Delete Playlist</span>`;
    itemDelete.onclick = () => {
        closeMobileActionSheet();
        if (confirm(`Delete the playlist "${pl.name}"?`)) {
            delete playlists[playlistId];
            savePlaylists();
            renderSidebarPlaylists();
            renderLibraryView();
            renderHomeView();
            if (activePlaylistId === playlistId) {
                navigate('home');
            }
            showToast(`Deleted playlist "${pl.name}"`);
        }
    };
    actionsList.appendChild(itemDelete);

    if (typeof lucide !== 'undefined') lucide.createIcons();

    sheet.classList.add('open');
    backdrop.classList.add('open');
}

// --- 12. Context Menu & Modal Logic ---
function showSongContextMenu(songId, x, y, context = null) {
    if (window.innerWidth <= 820) {
        openMobileActionSheetForSong(songId, context);
        return;
    }

    let menu = document.getElementById('song-context-menu');
    if (!menu) return;

    menu.innerHTML = '';
    const song = (songs || []).find(s => s && s.id === songId);
    if (!song) return;

    const isLiked = likedSongIds.includes(songId);

    if (context && context.fromQueue) {
        // Queue specific context menu actions
        const itemPlay = document.createElement('div');
        itemPlay.className = 'context-menu-item';
        itemPlay.innerHTML = `<i data-lucide="play" style="width: 14px; height: 14px;"></i> <span>Play Now</span>`;
        itemPlay.addEventListener('click', () => {
            if (context.isUserQueued && typeof context.userIdx === 'number') {
                userQueue.splice(0, context.userIdx + 1);
                window.userQueue = userQueue;
                loadSong(song, true);
            } else if (typeof context.contextIdx === 'number') {
                currentSongIndex = context.contextIdx;
                window.currentSongIndex = currentSongIndex;
                loadSong(currentQueue[currentSongIndex], true);
            } else {
                loadSong(song, true);
            }
            renderQueueView();
            menu.style.display = 'none';
        });
        menu.appendChild(itemPlay);

        if (context.upcomingIndex > 0) {
            const itemMoveTop = document.createElement('div');
            itemMoveTop.className = 'context-menu-item';
            itemMoveTop.innerHTML = `<i data-lucide="arrow-up-to-line" style="width: 14px; height: 14px;"></i> <span>Move to Top (Play Next)</span>`;
            itemMoveTop.addEventListener('click', () => {
                reorderUpcomingQueue(context.upcomingIndex, 0);
                menu.style.display = 'none';
            });
            menu.appendChild(itemMoveTop);

            const itemMoveUp = document.createElement('div');
            itemMoveUp.className = 'context-menu-item';
            itemMoveUp.innerHTML = `<i data-lucide="chevron-up" style="width: 14px; height: 14px;"></i> <span>Move Up</span>`;
            itemMoveUp.addEventListener('click', () => {
                reorderUpcomingQueue(context.upcomingIndex, context.upcomingIndex - 1);
                menu.style.display = 'none';
            });
            menu.appendChild(itemMoveUp);
        }

        if (context.upcomingIndex < context.totalUpcoming - 1) {
            const itemMoveDown = document.createElement('div');
            itemMoveDown.className = 'context-menu-item';
            itemMoveDown.innerHTML = `<i data-lucide="chevron-down" style="width: 14px; height: 14px;"></i> <span>Move Down</span>`;
            itemMoveDown.addEventListener('click', () => {
                reorderUpcomingQueue(context.upcomingIndex, context.upcomingIndex + 1);
                menu.style.display = 'none';
            });
            menu.appendChild(itemMoveDown);

            const itemMoveBottom = document.createElement('div');
            itemMoveBottom.className = 'context-menu-item';
            itemMoveBottom.innerHTML = `<i data-lucide="arrow-down-to-line" style="width: 14px; height: 14px;"></i> <span>Move to End of Queue</span>`;
            itemMoveBottom.addEventListener('click', () => {
                reorderUpcomingQueue(context.upcomingIndex, context.totalUpcoming - 1);
                menu.style.display = 'none';
            });
            menu.appendChild(itemMoveBottom);
        }

        const itemRemoveQueue = document.createElement('div');
        itemRemoveQueue.className = 'context-menu-item danger';
        itemRemoveQueue.innerHTML = `<i data-lucide="trash-2" style="width: 14px; height: 14px;"></i> <span>Remove from Queue</span>`;
        itemRemoveQueue.addEventListener('click', () => {
            if (context.isUserQueued && typeof context.userIdx === 'number') {
                userQueue.splice(context.userIdx, 1);
            } else if (typeof context.contextIdx === 'number') {
                currentQueue.splice(context.contextIdx, 1);
            } else {
                userQueue = (userQueue || []).filter(s => s && song?.id && s.id !== song.id);
            }
            window.userQueue = userQueue;
            window.currentQueue = currentQueue;
            renderQueueView();
            showToast(`Removed "${song.title}" from queue`);
            menu.style.display = 'none';
        });
        menu.appendChild(itemRemoveQueue);
    } else {
        // Standard Context Menu
        const itemPlay = document.createElement('div');
        itemPlay.className = 'context-menu-item';
        itemPlay.innerHTML = `<i data-lucide="play" style="width: 14px; height: 14px;"></i> <span>Play Track</span>`;
        itemPlay.addEventListener('click', () => {
            const index = (currentQueue || []).findIndex(s => s && s.id === songId);
            if (index !== -1) {
                playSongFromContext(index);
            } else {
                loadSong(song, true);
            }
            menu.style.display = 'none';
        });
        menu.appendChild(itemPlay);

        const itemPlayNext = document.createElement('div');
        itemPlayNext.className = 'context-menu-item';
        itemPlayNext.innerHTML = `<i data-lucide="corner-down-right" style="width: 14px; height: 14px;"></i> <span>Play Next</span>`;
        itemPlayNext.addEventListener('click', (e) => {
            e.stopPropagation();
            menu.style.display = 'none';
            const targetSong = (songs || []).find(s => s && s.id === songId);
            if (targetSong) {
                userQueue.unshift(targetSong);
                window.userQueue = userQueue;
                if (currentView === 'queue') {
                    renderQueueView();
                }
                showToast(`"${targetSong.title}" will play next`);
            }
        });
        menu.appendChild(itemPlayNext);

        const itemAddQueue = document.createElement('div');
        itemAddQueue.className = 'context-menu-item';
        itemAddQueue.innerHTML = `<i data-lucide="list-plus" style="width: 14px; height: 14px;"></i> <span>Add to Queue</span>`;
        itemAddQueue.addEventListener('click', (e) => {
            e.stopPropagation();
            menu.style.display = 'none';
            const targetSong = (songs || []).find(s => s && s.id === songId);
            if (targetSong) {
                userQueue.push(targetSong);
                window.userQueue = userQueue;
                if (currentView === 'queue') {
                    renderQueueView();
                }
                showToast(`Added "${targetSong.title}" to queue`);
            }
        });
        menu.appendChild(itemAddQueue);
    }

    const itemLike = document.createElement('div');
    itemLike.className = 'context-menu-item';
    itemLike.innerHTML = `<i data-lucide="heart" style="width: 14px; height: 14px;"></i> <span>${isLiked ? 'Remove from Liked' : 'Save to Liked Songs'}</span>`;
    itemLike.addEventListener('click', () => {
        toggleLikeSong(songId);
        menu.style.display = 'none';
    });
    menu.appendChild(itemLike);

    const itemAddPl = document.createElement('div');
    itemAddPl.className = 'context-menu-item has-submenu';
    itemAddPl.innerHTML = `<i data-lucide="plus-circle" style="width: 14px; height: 14px;"></i> <span>Add to Playlist</span><i data-lucide="chevron-right" style="width: 14px; height: 14px; margin-left: auto; opacity: 0.6;"></i>`;

    const submenu = document.createElement('div');
    submenu.className = 'context-submenu';

    let hasCustomPl = false;
    Object.keys(playlists).forEach(key => {
        if (key === 'liked') return;
        hasCustomPl = true;
        const pl = playlists[key];
        const subItem = document.createElement('div');
        subItem.className = 'context-menu-item';
        subItem.innerHTML = `<i data-lucide="list-music" style="width: 14px; height: 14px;"></i> <span>${escapeHTML(pl.name)}</span>`;
        subItem.addEventListener('click', (e) => {
            e.stopPropagation();
            if (!pl.songs.includes(songId)) {
                pl.songs.push(songId);
                savePlaylists();
                showToast(`Added to "${pl.name}"`);
            }
            menu.style.display = 'none';
        });
        submenu.appendChild(subItem);
    });

    if (!hasCustomPl) {
        const noPlMsg = document.createElement('div');
        noPlMsg.className = 'context-menu-item disabled';
        noPlMsg.style.opacity = '0.5';
        noPlMsg.textContent = "No custom playlists";
        submenu.appendChild(noPlMsg);
    }

    itemAddPl.appendChild(submenu);
    menu.appendChild(itemAddPl);

    if (currentView === 'playlist' && activePlaylistId && activePlaylistId !== 'liked') {
        const removeItem = document.createElement('div');
        removeItem.className = 'context-menu-item danger';
        removeItem.innerHTML = `<i data-lucide="trash-2" style="width: 14px; height: 14px;"></i> <span>Remove from Playlist</span>`;

        removeItem.addEventListener('click', () => {
            const pl = playlists[activePlaylistId];
            if (pl) {
                pl.songs = (pl.songs || []).filter(id => id && id !== songId);
                savePlaylists();
                renderPlaylistView(activePlaylistId);
                showToast(`Removed from playlist`);
            }
            menu.style.display = 'none';
        });

        menu.appendChild(removeItem);
    }

    menu.style.display = 'flex';
    menu.style.flexDirection = 'column';
    if (typeof lucide !== 'undefined') lucide.createIcons();

    const menuWidth = 210;
    const menuHeight = menu.offsetHeight || 180;

    let finalX = x;
    let finalY = y;
    if (x + menuWidth > window.innerWidth) {
        finalX = window.innerWidth - menuWidth - 12;
    }
    if (y + menuHeight > window.innerHeight) {
        finalY = window.innerHeight - menuHeight - 12;
    }

    if (finalX + menuWidth + 180 > window.innerWidth) {
        itemAddPl.classList.add('align-left');
    } else {
        itemAddPl.classList.remove('align-left');
    }

    menu.style.left = `${finalX}px`;
    menu.style.top = `${finalY}px`;
}

function showPlaylistModal(title = "Create Playlist", defaultValue = "") {
    return new Promise((resolve) => {
        const modal = document.getElementById('playlist-modal');
        const modalTitle = document.getElementById('modal-title');
        const modalInput = document.getElementById('modal-input');
        const cancelBtn = document.getElementById('modal-cancel-btn');
        const saveBtn = document.getElementById('modal-save-btn');

        if (!modal || !modalInput || !saveBtn || !cancelBtn) {
            const promptVal = prompt(title, defaultValue);
            resolve(promptVal);
            return;
        }

        if (modalTitle) modalTitle.textContent = title;
        modalInput.value = defaultValue;
        modal.style.display = 'flex';
        setTimeout(() => modalInput.focus(), 50);

        function cleanupModal() {
            modal.style.display = 'none';
            saveBtn.removeEventListener('click', onSave);
            cancelBtn.removeEventListener('click', onCancel);
            modalInput.removeEventListener('keydown', onKeyDown);
        }

        function onSave() {
            const val = modalInput.value;
            cleanupModal();
            resolve(val);
        }

        function onCancel() {
            cleanupModal();
            resolve(null);
        }

        function onKeyDown(e) {
            if (e.key === 'Enter') onSave();
            if (e.key === 'Escape') onCancel();
        }

        saveBtn.addEventListener('click', onSave);
        cancelBtn.addEventListener('click', onCancel);
        modalInput.addEventListener('keydown', onKeyDown);
    });
}

// --- 13. UI Helper Functions ---
function formatTime(seconds) {
    if (!seconds || isNaN(seconds)) return '0:00';
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

function setGreeting() {
    const greetingEl = document.getElementById('greeting-title');
    if (!greetingEl) return;
    greetingEl.textContent = 'Hey there!';
}

function updateNowPlayingPanel(song) {
    const art = document.getElementById('panel-song-art');
    const title = document.getElementById('panel-song-title');
    const artist = document.getElementById('panel-song-artist');
    const bio = document.getElementById('panel-artist-bio');

    if (art) art.src = song.cover;
    if (title) title.textContent = song.title;
    if (artist) artist.textContent = song.artist;
    if (bio) bio.textContent = song.artistBio || `Track by ${song.artist}. Curated specially for your Mucify web player experience.`;
}

// --- 14. Event Listeners Setup ---
function initEventListeners() {
    if (elPlayPauseBtn) elPlayPauseBtn.addEventListener('click', togglePlay);
    if (elPrevBtn) elPrevBtn.addEventListener('click', prevSong);
    if (elNextBtn) elNextBtn.addEventListener('click', nextSong);
    if (elShuffleBtn) elShuffleBtn.addEventListener('click', toggleShuffle);
    if (elRepeatBtn) elRepeatBtn.addEventListener('click', toggleRepeat);
    if (elPlayerLikeBtn) {
        elPlayerLikeBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const currentSong = currentQueue[currentSongIndex];
            if (currentSong) toggleLikeSong(currentSong.id);
        });
    }

    // Progress Bar Interactions (Range Inputs & Custom Track Sliders)
    const seekRangeInputs = document.querySelectorAll(
        'input[type="range"].seek-bar, input[type="range"].seek-bar-input, #seek-bar, #mobile-seek-bar, .progress-bar-wrapper input[type="range"], .mobile-player-progress-section input[type="range"]'
    );
    seekRangeInputs.forEach(input => {
        input.addEventListener('input', handleSeekInput);
        input.addEventListener('change', handleSeekChange);
    });

    if (elProgressBar) {
        elProgressBar.addEventListener('mousedown', (e) => {
            isDraggingProgress = true;
            handleProgressSeek(e);
        });

        window.addEventListener('mousemove', (e) => {
            if (isDraggingProgress) handleProgressSeek(e);
        });

        window.addEventListener('mouseup', () => {
            if (isDraggingProgress) isDraggingProgress = false;
        });
    }

    // Volume Slider & Mute Interactions
    if (elVolumeBar) {
        let isDraggingVolume = false;
        elVolumeBar.addEventListener('mousedown', (e) => {
            isDraggingVolume = true;
            handleVolumeSeek(e);
        });

        window.addEventListener('mousemove', (e) => {
            if (isDraggingVolume) handleVolumeSeek(e);
        });

        window.addEventListener('mouseup', () => {
            isDraggingVolume = false;
        });
    }

    if (elVolumeBtn) {
        elVolumeBtn.addEventListener('click', () => {
            if (isMuted || volume === 0) {
                isMuted = false;
                volume = (previousVolume > 0) ? previousVolume : 0.7;
            } else {
                isMuted = true;
                if (volume > 0) previousVolume = volume;
            }
            if (audio) {
                audio.muted = isMuted;
                audio.volume = isMuted ? 0 : volume;
            }
            localStorage.setItem('mucify_volume', volume.toString());
            syncVolumeUI();
        });
    }

    // Header Navigation & Search
    if (elNavBack) elNavBack.addEventListener('click', navBack);
    if (elNavForward) elNavForward.addEventListener('click', navForward);

    const searchViewInput = document.getElementById('search-view-input');
    const searchViewClear = document.getElementById('search-view-clear');

    // Debounced search on input typing (300ms) with immediate UI sync & clear button toggling
    if (elSearchInput) {
        elSearchInput.addEventListener('input', () => {
            const val = elSearchInput.value;
            if (searchViewInput && searchViewInput.value !== val) searchViewInput.value = val;
            const hasText = val.trim().length > 0;
            if (elClearSearchBtn) elClearSearchBtn.style.display = hasText ? 'block' : 'none';
            if (searchViewClear) searchViewClear.style.display = hasText ? 'flex' : 'none';
            handleSearch('header', false);
        });
    }
    if (searchViewInput) {
        searchViewInput.addEventListener('input', () => {
            const val = searchViewInput.value;
            if (elSearchInput && elSearchInput.value !== val) elSearchInput.value = val;
            const hasText = val.trim().length > 0;
            if (elClearSearchBtn) elClearSearchBtn.style.display = hasText ? 'block' : 'none';
            if (searchViewClear) searchViewClear.style.display = hasText ? 'flex' : 'none';
            handleSearch('inview', false);
        });
    }

    // Prevent default form submission or reload on Enter, and trigger immediate flush
    [elSearchInput, searchViewInput].forEach((inputEl, idx) => {
        if (!inputEl) return;
        const src = idx === 0 ? 'header' : 'inview';

        inputEl.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                debouncedSearch.flush();
                inputEl.blur();
            }
        });

        const parentForm = inputEl.closest('form');
        if (parentForm) {
            parentForm.addEventListener('submit', (e) => {
                e.preventDefault();
                debouncedSearch.flush();
            });
        }
    });

    // Clear search buttons (Instant execution, bypass debounce)
    if (elClearSearchBtn) {
        elClearSearchBtn.addEventListener('click', () => {
            if (elSearchInput) elSearchInput.value = '';
            if (searchViewInput) searchViewInput.value = '';
            handleSearch(null, true);
            if (elSearchInput) elSearchInput.focus();
        });
    }

    if (searchViewClear) {
        searchViewClear.addEventListener('click', () => {
            if (elSearchInput) elSearchInput.value = '';
            if (searchViewInput) searchViewInput.value = '';
            handleSearch(null, true);
            if (searchViewInput) searchViewInput.focus();
        });
    }

    // Search Keyboard Shortcuts (/ or Ctrl+K to focus, Escape to clear immediately)
    document.addEventListener('keydown', (e) => {
        const isInput = ['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName);
        if ((e.key === '/' || (e.ctrlKey && e.key === 'k')) && !isInput) {
            e.preventDefault();
            navigate('search');
            const inView = document.getElementById('search-view-input');
            if (inView) inView.focus();
        } else if (e.key === 'Escape' && (document.activeElement === elSearchInput || document.activeElement === searchViewInput)) {
            if ((elSearchInput && elSearchInput.value) || (searchViewInput && searchViewInput.value)) {
                if (elSearchInput) elSearchInput.value = '';
                if (searchViewInput) searchViewInput.value = '';
                handleSearch(null, true);
            } else {
                if (document.activeElement) document.activeElement.blur();
            }
        }
    });

    // Sidebar & Mobile Nav Item Clicks
    document.querySelectorAll('.nav-item[data-view]').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            const view = btn.getAttribute('data-view');
            if (view) navigate(view);
        });
    });

    document.querySelectorAll('.action-btn[data-view]').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            const view = btn.getAttribute('data-view');
            if (view) navigate(view);
        });
    });

    // Global Event Delegation for all data-view navigation triggers
    // Ensures touches and clicks reliably bubble from nested icons, SVGs, or dynamic elements
    document.addEventListener('click', (e) => {
        const navEl = e.target.closest('[data-view]');
        if (navEl) {
            e.preventDefault();
            const view = navEl.getAttribute('data-view');
            if (view) {
                navigate(view);
            }
        }
    });

    // Mobile Navigation Drawer Toggle Handlers
    const mobileMenuBtn = document.getElementById('mobile-menu-btn');
    const mobileDrawerClose = document.getElementById('mobile-drawer-close');
    const mobileDrawerBackdrop = document.getElementById('mobile-drawer-backdrop');

    if (mobileMenuBtn) {
        mobileMenuBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            openMobileDrawer();
        });
    }

    if (mobileDrawerClose) {
        mobileDrawerClose.addEventListener('click', (e) => {
            e.stopPropagation();
            closeMobileDrawer();
        });
    }

    if (mobileDrawerBackdrop) {
        mobileDrawerBackdrop.addEventListener('click', () => {
            closeMobileDrawer();
        });
    }

    const mobileCreatePlBtn = document.getElementById('mobile-create-playlist-btn');
    if (mobileCreatePlBtn) {
        mobileCreatePlBtn.addEventListener('click', () => {
            closeMobileDrawer();
            const createPlBtn = document.getElementById('create-playlist-btn');
            if (createPlBtn) createPlBtn.click();
        });
    }

    // Mini-Player to Full Player Interaction Handlers with Swipe Gestures
    const playerBar = document.querySelector('.player-bar');
    const elPlayerTrackInfo = document.getElementById('player-track-info');
    const mobileExpandHintBtn = document.getElementById('mobile-expand-hint-btn');

    if (playerBar) {
        playerBar.addEventListener('click', (e) => {
            // Expand full player on smaller screens when clicking anywhere on bar except action buttons
            if (window.innerWidth <= 820) {
                if (e.target.closest('#btn-play-pause') || e.target.closest('#btn-next') || e.target.closest('#player-like-btn')) {
                    return;
                }
                openMobileFullPlayer();
            }
        });

        // Swipe gestures on Mini Player
        let miniStartX = 0;
        let miniStartY = 0;
        let miniStartTime = 0;

        playerBar.addEventListener('touchstart', (e) => {
            if (window.innerWidth > 820) return;
            const t = e.touches[0];
            miniStartX = t.clientX;
            miniStartY = t.clientY;
            miniStartTime = Date.now();
        }, { passive: true });

        playerBar.addEventListener('touchend', (e) => {
            if (window.innerWidth > 820) return;
            const t = e.changedTouches[0];
            const dx = t.clientX - miniStartX;
            const dy = t.clientY - miniStartY;
            const dt = Date.now() - miniStartTime;

            // Swipe UP -> expand full player
            if (dy < -35 && Math.abs(dx) < 60) {
                openMobileFullPlayer();
                return;
            }

            // Swipe LEFT -> next song
            if (dx < -45 && Math.abs(dy) < 50 && dt < 450) {
                nextSong();
                return;
            }

            // Swipe RIGHT -> previous song
            if (dx > 45 && Math.abs(dy) < 50 && dt < 450) {
                prevSong();
                return;
            }
        }, { passive: true });
    }

    if (mobileExpandHintBtn) {
        mobileExpandHintBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            openMobileFullPlayer();
        });
    }

    const mobileCollapseBtn = document.getElementById('mobile-player-collapse-btn');
    if (mobileCollapseBtn) {
        mobileCollapseBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            closeMobileFullPlayer();
        });
    }

    // Full Mobile Player Touch Drag-Down to Dismiss
    const mobileFullPlayer = document.getElementById('mobile-full-player');
    if (mobileFullPlayer) {
        let fullStartY = 0;
        let isDraggingFull = false;
        let hasMovedSignificantly = false;

        mobileFullPlayer.addEventListener('touchstart', (e) => {
            const target = e.target;
            if (target.closest('button') ||
                target.closest('.mobile-player-controls') ||
                target.closest('.mobile-player-progress-section') ||
                target.closest('.mobile-player-bottom-bar') ||
                target.closest('.mobile-volume-group') ||
                target.closest('#mobile-player-like-btn') ||
                target.closest('#mobile-player-more-btn') ||
                target.closest('#mobile-player-collapse-btn') ||
                target.closest('#mobile-btn-queue') ||
                target.closest('#mobile-btn-mute')) {
                isDraggingFull = false;
                return;
            }
            fullStartY = e.touches[0].clientY;
            isDraggingFull = true;
            hasMovedSignificantly = false;
        }, { passive: true });

        mobileFullPlayer.addEventListener('touchmove', (e) => {
            if (!isDraggingFull) return;
            const currentY = e.touches[0].clientY;
            const deltaY = currentY - fullStartY;
            if (deltaY > 10) {
                hasMovedSignificantly = true;
                mobileFullPlayer.style.transition = 'none';
                mobileFullPlayer.style.transform = `translateY(${deltaY}px)`;
            }
        }, { passive: true });

        mobileFullPlayer.addEventListener('touchend', (e) => {
            if (!isDraggingFull) return;
            isDraggingFull = false;
            if (!hasMovedSignificantly) {
                return;
            }
            const currentY = e.changedTouches[0].clientY;
            const deltaY = currentY - fullStartY;
            mobileFullPlayer.style.transition = 'transform 0.32s cubic-bezier(0.32, 0.72, 0, 1)';
            if (deltaY > 80) {
                closeMobileFullPlayer();
                setTimeout(() => {
                    mobileFullPlayer.style.transform = '';
                }, 350);
            } else {
                mobileFullPlayer.style.transform = 'translateY(0)';
            }
        }, { passive: true });
    }

    // Full Mobile Player Playback Control Handlers
    const mobileBtnPlayPause = document.getElementById('mobile-btn-play-pause');
    if (mobileBtnPlayPause) {
        mobileBtnPlayPause.addEventListener('click', (e) => {
            e.stopPropagation();
            togglePlay();
        });
    }

    const mobileBtnNext = document.getElementById('mobile-btn-next');
    if (mobileBtnNext) {
        mobileBtnNext.addEventListener('click', (e) => {
            e.stopPropagation();
            nextSong();
        });
    }

    const mobileBtnPrev = document.getElementById('mobile-btn-prev');
    if (mobileBtnPrev) {
        mobileBtnPrev.addEventListener('click', (e) => {
            e.stopPropagation();
            prevSong();
        });
    }

    const mobileBtnShuffle = document.getElementById('mobile-btn-shuffle');
    if (mobileBtnShuffle) {
        mobileBtnShuffle.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleShuffle();
        });
    }

    const mobileBtnRepeat = document.getElementById('mobile-btn-repeat');
    if (mobileBtnRepeat) {
        mobileBtnRepeat.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleRepeat();
        });
    }

    const mobilePlayerLikeBtn = document.getElementById('mobile-player-like-btn');
    if (mobilePlayerLikeBtn) {
        mobilePlayerLikeBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const currentSong = currentQueue[currentSongIndex];
            if (currentSong) {
                toggleLikeSong(currentSong.id);
            }
        });
    }

    const mobileBtnQueue = document.getElementById('mobile-btn-queue');
    if (mobileBtnQueue) {
        mobileBtnQueue.addEventListener('click', (e) => {
            e.stopPropagation();
            closeMobileFullPlayer();
            navigate('queue');
        });
    }

    const mobileBtnMute = document.getElementById('mobile-btn-mute');
    if (mobileBtnMute) {
        mobileBtnMute.addEventListener('click', (e) => {
            e.stopPropagation();
            if (elVolumeBtn) elVolumeBtn.click();
        });
    }

    const mobilePlayerMoreBtn = document.getElementById('mobile-player-more-btn');
    if (mobilePlayerMoreBtn) {
        mobilePlayerMoreBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const currentSong = currentQueue[currentSongIndex];
            if (currentSong) {
                if (window.innerWidth <= 820) {
                    openMobileActionSheetForSong(currentSong.id);
                } else {
                    const rect = mobilePlayerMoreBtn.getBoundingClientRect();
                    showSongContextMenu(currentSong.id, rect.left - 150, rect.bottom + 8);
                }
            }
        });
    }

    // Touch & Mouse Seeking on Mobile Progress Track
    const mobileProgressTrack = document.getElementById('mobile-progress-track');
    if (mobileProgressTrack) {
        let isSeekingMob = false;
        const doSeek = (e) => {
            if (e.cancelable) e.preventDefault();
            handleProgressSeek(e, mobileProgressTrack);
        };

        mobileProgressTrack.addEventListener('touchstart', (e) => {
            isSeekingMob = true;
            doSeek(e);
        }, { passive: false });

        window.addEventListener('touchmove', (e) => {
            if (isSeekingMob) doSeek(e);
        }, { passive: false });

        window.addEventListener('touchend', () => {
            if (isSeekingMob) isSeekingMob = false;
        });

        mobileProgressTrack.addEventListener('mousedown', (e) => {
            isSeekingMob = true;
            doSeek(e);
        });

        window.addEventListener('mousemove', (e) => {
            if (isSeekingMob) doSeek(e);
        });

        window.addEventListener('mouseup', () => {
            if (isSeekingMob) isSeekingMob = false;
        });
    }

    // Touch & Mouse Seeking on Desktop Progress Track (Supports Touch Tablets)
    if (elProgressBar) {
        let isSeekingDesk = false;
        const doDeskSeek = (e) => {
            if (e.cancelable) e.preventDefault();
            handleProgressSeek(e, elProgressBar);
        };

        elProgressBar.addEventListener('touchstart', (e) => {
            isSeekingDesk = true;
            doDeskSeek(e);
        }, { passive: false });

        window.addEventListener('touchmove', (e) => {
            if (isSeekingDesk) doDeskSeek(e);
        }, { passive: false });

        window.addEventListener('touchend', () => {
            if (isSeekingDesk) isSeekingDesk = false;
        });
    }

    // Touch & Mouse Volume Slider on Mobile
    const mobileVolumeTrack = document.getElementById('mobile-volume-track');
    if (mobileVolumeTrack) {
        let isVolSeekingMob = false;
        const doVolSeek = (e) => {
            if (e.cancelable) e.preventDefault();
            handleVolumeSeek(e, mobileVolumeTrack);
        };

        mobileVolumeTrack.addEventListener('touchstart', (e) => {
            isVolSeekingMob = true;
            doVolSeek(e);
        }, { passive: false });

        window.addEventListener('touchmove', (e) => {
            if (isVolSeekingMob) doVolSeek(e);
        }, { passive: false });

        window.addEventListener('touchend', () => {
            if (isVolSeekingMob) isVolSeekingMob = false;
        });

        mobileVolumeTrack.addEventListener('mousedown', (e) => {
            isVolSeekingMob = true;
            doVolSeek(e);
        });

        window.addEventListener('mousemove', (e) => {
            if (isVolSeekingMob) doVolSeek(e);
        });

        window.addEventListener('mouseup', () => {
            if (isVolSeekingMob) isVolSeekingMob = false;
        });
    }

    // Profile Dropdown Toggle
    if (elProfileMenu && elProfileDropdown) {
        elProfileMenu.addEventListener('click', (e) => {
            e.stopPropagation();
            elProfileMenu.classList.toggle('open');
            elProfileDropdown.classList.toggle('show');
        });
    }

    // Account Modal Handlers
    function openAccountModal() {
        const modal = document.getElementById('account-modal');
        if (!modal) return;

        if (elProfileMenu) elProfileMenu.classList.remove('open');
        if (elProfileDropdown) elProfileDropdown.classList.remove('show');
        closeMobileDrawer();

        const nameEl = document.getElementById('account-modal-name');
        const emailEl = document.getElementById('account-modal-email');
        const statusEl = document.getElementById('account-modal-status');
        const providerEl = document.getElementById('account-modal-provider');
        const avatarEl = document.getElementById('account-modal-avatar');
        const badgeEl = document.getElementById('account-modal-badge');

        const user = (typeof window !== 'undefined' && window.MucifyAuth && window.MucifyAuth.currentUser) || null;

        if (user) {
            const displayName = user.displayName || (user.email ? user.email.split('@')[0] : 'Music Fan');
            const email = user.email || 'No email attached';
            const photoURL = user.photoURL || `https://ui-avatars.com/api/?name=${encodeURIComponent(displayName)}&background=1db954&color=fff&bold=true`;
            let provider = 'Firebase Auth';
            if (user.providerData && user.providerData.length > 0) {
                const pId = user.providerData[0]?.providerId || '';
                if (pId.includes('google')) provider = 'Google Sign-In';
                else if (pId.includes('microsoft')) provider = 'Microsoft Account';
                else if (pId) provider = pId;
            }

            if (nameEl) nameEl.textContent = displayName;
            if (emailEl) emailEl.textContent = email;
            if (statusEl) {
                statusEl.textContent = 'Authenticated (Active Session)';
                statusEl.style.color = 'var(--primary-green)';
            }
            if (providerEl) providerEl.textContent = provider;
            if (avatarEl) {
                avatarEl.src = photoURL;
                avatarEl.alt = displayName;
            }
            if (badgeEl) badgeEl.textContent = 'Verified User';
            const accountLoginBtn = document.getElementById('account-modal-login-btn');
            if (accountLoginBtn) accountLoginBtn.style.display = 'none';
        } else {
            if (nameEl) nameEl.textContent = 'Guest User';
            if (emailEl) emailEl.textContent = 'Not signed in';
            if (statusEl) {
                statusEl.textContent = 'Guest Mode';
                statusEl.style.color = 'var(--text-muted)';
            }
            if (providerEl) providerEl.textContent = 'Local Guest Session';
            if (avatarEl) {
                avatarEl.src = 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?auto=format&fit=crop&w=80&h=80';
                avatarEl.alt = 'Guest User';
            }
            if (badgeEl) badgeEl.textContent = 'Guest';
            const accountLoginBtn = document.getElementById('account-modal-login-btn');
            if (accountLoginBtn) accountLoginBtn.style.display = 'inline-block';
        }

        modal.style.display = 'flex';
        try {
            history.pushState({ modal: 'account' }, '', '#account');
        } catch (e) { }

        if (typeof lucide !== 'undefined') lucide.createIcons();
    }

    function closeAccountModal(fromPopState = false) {
        const modal = document.getElementById('account-modal');
        if (!modal || modal.style.display === 'none') return;
        modal.style.display = 'none';
        if (!fromPopState && window.history.state?.modal === 'account') {
            try {
                window.history.back();
            } catch (e) { }
        }
    }
    window.openAccountModal = openAccountModal;
    window.closeAccountModal = closeAccountModal;

    const profileAccountBtn = document.getElementById('profile-account-btn');
    if (profileAccountBtn) {
        profileAccountBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            openAccountModal();
        });
    }

    const drawerUserCard = document.getElementById('drawer-user-card');
    if (drawerUserCard) {
        drawerUserCard.addEventListener('click', (e) => {
            if (e.target.closest('#mobile-drawer-logout-btn') || e.target.closest('#mobile-drawer-login-btn')) return;
            openAccountModal();
        });
    }

    const accountCloseBtn = document.getElementById('account-modal-close-btn');
    if (accountCloseBtn) {
        accountCloseBtn.addEventListener('click', () => closeAccountModal(false));
    }

    const accountDoneBtn = document.getElementById('account-modal-done-btn');
    if (accountDoneBtn) {
        accountDoneBtn.addEventListener('click', () => closeAccountModal(false));
    }

    const accountModal = document.getElementById('account-modal');
    if (accountModal) {
        accountModal.addEventListener('click', (e) => {
            if (e.target === accountModal) closeAccountModal(false);
        });
    }

    const accountLoginBtn = document.getElementById('account-modal-login-btn');
    if (accountLoginBtn) {
        accountLoginBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            closeAccountModal(false);
            if (typeof window.openAuthGateway === 'function') {
                window.openAuthGateway();
            } else if (typeof window.MucifyAuth?.openAuthGateway === 'function') {
                window.MucifyAuth.openAuthGateway();
            }
        });
    }

    const loginNavBtn = document.getElementById('login-nav-btn');
    if (loginNavBtn) {
        loginNavBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (elProfileMenu) elProfileMenu.classList.remove('open');
            if (elProfileDropdown) elProfileDropdown.classList.remove('show');
            if (typeof window.openAuthGateway === 'function') {
                window.openAuthGateway();
            } else if (typeof window.MucifyAuth?.openAuthGateway === 'function') {
                window.MucifyAuth.openAuthGateway();
            }
        });
    }

    const drawerLoginBtn = document.getElementById('mobile-drawer-login-btn');
    if (drawerLoginBtn) {
        drawerLoginBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            closeMobileDrawer();
            if (typeof window.openAuthGateway === 'function') {
                window.openAuthGateway();
            } else if (typeof window.MucifyAuth?.openAuthGateway === 'function') {
                window.MucifyAuth.openAuthGateway();
            }
        });
    }

    window.addEventListener('click', () => {
        if (elProfileMenu) elProfileMenu.classList.remove('open');
        if (elProfileDropdown) elProfileDropdown.classList.remove('show');

        const contextMenu = document.getElementById('song-context-menu');
        if (contextMenu) contextMenu.style.display = 'none';

        const plContextMenu = document.getElementById('playlist-context-menu');
        if (plContextMenu) plContextMenu.style.display = 'none';

        const plDropdown = document.getElementById('playlist-options-dropdown');
        if (plDropdown) plDropdown.style.display = 'none';
    });

    // Helper to create a new playlist
    async function createNewPlaylist() {
        const title = await showPlaylistModal("Create Playlist");
        if (!title || title.trim() === '') return null;

        const id = `playlist-${Date.now()}`;
        playlists[id] = {
            name: title.trim(),
            desc: "Custom user-created playlist.",
            art: "https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&w=300&q=80",
            songs: []
        };
        savePlaylists();

        renderSidebarPlaylists();
        renderLibraryView();
        renderHomeView();
        navigate('playlist', true, id);
        showToast(`Created playlist "${title.trim()}"`);
        return id;
    }

    // Create Playlist Buttons
    const createPlBtn = document.getElementById('create-playlist-btn');
    if (createPlBtn) createPlBtn.addEventListener('click', createNewPlaylist);

    const libraryCreatePlBtn = document.getElementById('library-create-pl-btn');
    if (libraryCreatePlBtn) libraryCreatePlBtn.addEventListener('click', createNewPlaylist);

    const mobileSheetNewPlBtn = document.getElementById('mobile-sheet-new-pl-btn');
    if (mobileSheetNewPlBtn) {
        mobileSheetNewPlBtn.addEventListener('click', async () => {
            closeMobileActionSheet();
            await createNewPlaylist();
        });
    }

    // Mobile Action Sheet Close & Subpanel Handlers
    const sheetBackdrop = document.getElementById('mobile-action-sheet-backdrop');
    if (sheetBackdrop) sheetBackdrop.addEventListener('click', closeMobileActionSheet);

    const sheetCancelBtn = document.getElementById('mobile-sheet-cancel-btn');
    if (sheetCancelBtn) sheetCancelBtn.addEventListener('click', closeMobileActionSheet);

    const sheetPlBackBtn = document.getElementById('mobile-sheet-pl-back');
    if (sheetPlBackBtn) {
        sheetPlBackBtn.addEventListener('click', () => {
            const plPanel = document.getElementById('mobile-sheet-playlists-panel');
            const actionsList = document.getElementById('mobile-sheet-actions');
            if (plPanel) plPanel.style.display = 'none';
            if (actionsList) actionsList.style.display = 'flex';
        });
    }

    // Mobile Action Sheet Drag-Down-to-Dismiss Gesture
    const sheetEl = document.getElementById('mobile-action-sheet');
    const sheetDragHandle = document.getElementById('mobile-sheet-drag-handle');
    if (sheetEl && sheetDragHandle) {
        let sheetStartY = 0;
        let isDraggingSheet = false;

        sheetDragHandle.addEventListener('touchstart', (e) => {
            sheetStartY = e.touches[0].clientY;
            isDraggingSheet = true;
        }, { passive: true });

        sheetDragHandle.addEventListener('touchmove', (e) => {
            if (!isDraggingSheet) return;
            const currentY = e.touches[0].clientY;
            const deltaY = currentY - sheetStartY;
            if (deltaY > 0) {
                sheetEl.style.transition = 'none';
                sheetEl.style.transform = `translateY(${deltaY}px)`;
            }
        }, { passive: true });

        sheetDragHandle.addEventListener('touchend', (e) => {
            if (!isDraggingSheet) return;
            isDraggingSheet = false;
            const currentY = e.changedTouches[0].clientY;
            const deltaY = currentY - sheetStartY;
            sheetEl.style.transition = 'transform 0.3s cubic-bezier(0.32, 0.72, 0, 1)';
            if (deltaY > 60) {
                closeMobileActionSheet();
                setTimeout(() => {
                    sheetEl.style.transform = '';
                }, 320);
            } else {
                sheetEl.style.transform = 'translateY(0)';
            }
        }, { passive: true });
    }

    // Playlist Options Dots Dropdown
    const plOptionsBtn = document.getElementById('playlist-options-btn');
    if (plOptionsBtn) {
        plOptionsBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (window.innerWidth <= 820) {
                openMobileActionSheetForPlaylist(activePlaylistId);
                return;
            }
            const dropdown = document.getElementById('playlist-options-dropdown');
            if (dropdown) {
                const isVisible = dropdown.style.display === 'flex';
                dropdown.style.display = isVisible ? 'none' : 'flex';
            }
        });
    }

    // Rename Playlist
    const plOptRename = document.getElementById('pl-opt-rename');
    if (plOptRename) {
        plOptRename.addEventListener('click', async (e) => {
            e.stopPropagation();
            const dropdown = document.getElementById('playlist-options-dropdown');
            if (dropdown) dropdown.style.display = 'none';
            if (!activePlaylistId || activePlaylistId === 'liked') return;

            const pl = playlists[activePlaylistId];
            if (!pl) return;
            const newName = await showPlaylistModal("Rename Playlist", pl.name);
            if (newName && newName.trim() !== '') {
                pl.name = newName.trim();
                savePlaylists();
                renderSidebarPlaylists();
                renderLibraryView();
                renderHomeView();
                renderPlaylistView(activePlaylistId);
            }
        });
    }

    // Delete Playlist
    const plOptDelete = document.getElementById('pl-opt-delete');
    if (plOptDelete) {
        plOptDelete.addEventListener('click', (e) => {
            e.stopPropagation();
            const dropdown = document.getElementById('playlist-options-dropdown');
            if (dropdown) dropdown.style.display = 'none';
            if (!activePlaylistId || activePlaylistId === 'liked') return;

            const pl = playlists[activePlaylistId];
            if (!pl) return;
            if (confirm(`Are you sure you want to delete the playlist "${pl.name}"?`)) {
                delete playlists[activePlaylistId];
                savePlaylists();
                renderSidebarPlaylists();
                renderLibraryView();
                renderHomeView();
                navigate('home');
            }
        });
    }

    // Liked Songs Play All Button
    const likedPlayBtn = document.getElementById('liked-play-btn');
    if (likedPlayBtn) {
        likedPlayBtn.addEventListener('click', () => {
            playPlaylist('liked');
        });
    }

    // Now Playing Sidebar Panel Toggles
    if (elBtnNowPlaying && elNowPlayingPanel) {
        elBtnNowPlaying.addEventListener('click', () => {
            const appContainer = document.querySelector('.app-container');
            if (!appContainer) return;
            const isActive = appContainer.classList.toggle('panel-active');
            elBtnNowPlaying.classList.toggle('active', isActive);
            elNowPlayingPanel.style.display = isActive ? 'flex' : 'none';
        });
    }

    if (elCloseNowPlaying && elNowPlayingPanel) {
        elCloseNowPlaying.addEventListener('click', () => {
            const appContainer = document.querySelector('.app-container');
            if (appContainer) appContainer.classList.remove('panel-active');
            if (elBtnNowPlaying) elBtnNowPlaying.classList.remove('active');
            elNowPlayingPanel.style.display = 'none';
        });
    }

    // Queue Button - Toggles Spotify Queue View
    const btnQueue = document.getElementById('btn-queue');
    if (btnQueue) {
        btnQueue.addEventListener('click', () => {
            if (currentView === 'queue') {
                navBack();
            } else {
                navigate('queue');
            }
        });
    }

    // Queue Customization Controls
    const queueAddBtn = document.getElementById('queue-add-songs-btn');
    if (queueAddBtn) {
        queueAddBtn.addEventListener('click', openQueueAddModal);
    }

    const queueEmptyAddBtn = document.getElementById('queue-empty-add-btn');
    if (queueEmptyAddBtn) {
        queueEmptyAddBtn.addEventListener('click', openQueueAddModal);
    }

    const queueShuffleBtn = document.getElementById('queue-shuffle-btn');
    if (queueShuffleBtn) {
        queueShuffleBtn.addEventListener('click', shuffleUpcomingQueue);
    }

    const queueModalClose = document.getElementById('queue-add-modal-close');
    if (queueModalClose) {
        queueModalClose.addEventListener('click', closeQueueAddModal);
    }

    const queueModalDone = document.getElementById('queue-add-modal-done');
    if (queueModalDone) {
        queueModalDone.addEventListener('click', closeQueueAddModal);
    }

    const queueAddModal = document.getElementById('queue-add-modal');
    if (queueAddModal) {
        queueAddModal.addEventListener('click', (e) => {
            if (e.target === queueAddModal) closeQueueAddModal();
        });
    }

    const queueSearchInput = document.getElementById('queue-add-search-input');
    if (queueSearchInput) {
        const debouncedQueueSearch = debounce((val) => {
            renderQueueAddModalList(val);
        }, 250);

        queueSearchInput.addEventListener('input', (e) => {
            debouncedQueueSearch(e.target.value);
        });

        queueSearchInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                debouncedQueueSearch.flush();
            }
        });

        const queueForm = queueSearchInput.closest('form');
        if (queueForm) {
            queueForm.addEventListener('submit', (e) => {
                e.preventDefault();
                debouncedQueueSearch.flush();
            });
        }
    }

    // Fullscreen Logic
    const btnFullscreen = document.getElementById('btn-fullscreen');
    if (btnFullscreen) {
        btnFullscreen.addEventListener('click', () => {
            if (!document.fullscreenElement) {
                document.documentElement.requestFullscreen().catch(err => {
                    alert(`Error attempting to enable full-screen mode: ${err.message}`);
                });
            } else {
                if (document.exitFullscreen) document.exitFullscreen();
            }
        });
    }

    // Keyboard Shortcuts
    document.addEventListener('keydown', (e) => {
        if (e.code === 'Escape') {
            closeQueueAddModal();
        }
        if (['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
        if (e.code === 'Space') {
            e.preventDefault();
            togglePlay();
        } else if (e.code === 'ArrowRight') {
            e.preventDefault();
            if (audio) audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 5);
        } else if (e.code === 'ArrowLeft') {
            e.preventDefault();
            if (audio) audio.currentTime = Math.max(0, audio.currentTime - 5);
        } else if (e.code === 'ArrowUp') {
            e.preventDefault();
            volume = Math.min(1, volume + 0.1);
            isMuted = false;
            if (audio) audio.volume = volume;
            syncVolumeUI();
        } else if (e.code === 'ArrowDown') {
            e.preventDefault();
            volume = Math.max(0, volume - 0.1);
            if (volume === 0) isMuted = true;
            if (audio) audio.volume = volume;
            syncVolumeUI();
        } else if (e.code === 'KeyM') {
            e.preventDefault();
            if (elVolumeBtn) elVolumeBtn.click();
        } else if (e.code === 'KeyS') {
            e.preventDefault();
            toggleShuffle();
        }
    });

    // Home Quick Grid Cards
    document.querySelectorAll('.quick-card[data-song-index]').forEach(card => {
        card.addEventListener('click', () => {
            const idx = parseInt(card.getAttribute('data-song-index'), 10);
            playSongFromContext(idx, songs);
        });
    });

    document.querySelectorAll('.quick-card[data-playlist-id]').forEach(card => {
        card.addEventListener('click', (e) => {
            const playBtn = e.target.closest('.play-card-btn');
            const plId = card.getAttribute('data-playlist-id');
            if (playBtn) {
                e.stopPropagation();
                playPlaylist(plId);
            } else {
                if (plId === 'liked') {
                    navigate('liked');
                } else {
                    navigate('playlist', true, plId);
                }
            }
        });
    });

    // Home Top Tracks Dynamic Cards
    renderTopTracks();

    // Home Mood Boosters Playlist Cards
    document.querySelectorAll('#home-view .music-card[data-playlist-id]').forEach(card => {
        card.addEventListener('click', (e) => {
            const playBtn = e.target.closest('.play-card-btn');
            const plId = card.getAttribute('data-playlist-id');
            if (playBtn) {
                e.stopPropagation();
                playPlaylist(plId);
            } else {
                if (plId === 'liked') {
                    navigate('liked');
                } else {
                    navigate('playlist', true, plId);
                }
            }
        });
    });

    // Event delegation on library playlists grid for Liked Songs & custom cards
    const libGrid = document.getElementById('library-playlists-grid');
    if (libGrid) {
        libGrid.addEventListener('click', (e) => {
            const likedCard = e.target.closest('.liked-songs-playlist-card, [data-view="liked"]');
            if (likedCard) {
                e.stopPropagation();
                navigate('liked');
            }
        });
    }

    // --- Albums & Music Directors View Controls ---
    const optDirectors = document.getElementById('album-opt-directors');
    if (optDirectors) {
        optDirectors.addEventListener('click', () => {
            albumsMode = 'directors';
            selectedAlbumGroup = null;
            renderAlbumsView();
        });
    }

    const optMovies = document.getElementById('album-opt-movies');
    if (optMovies) {
        optMovies.addEventListener('click', () => {
            albumsMode = 'movies';
            selectedAlbumGroup = null;
            renderAlbumsView();
        });
    }

    const albumSortSelect = document.getElementById('albums-sort-select');
    if (albumSortSelect) {
        albumSortSelect.addEventListener('change', (e) => {
            albumsSortBy = e.target.value;
            renderAlbumsView();
        });
    }

    const albumFilterInput = document.getElementById('albums-filter-input');
    const albumFilterClear = document.getElementById('albums-filter-clear');
    if (albumFilterInput) {
        albumFilterInput.addEventListener('input', (e) => {
            albumsSearchQuery = e.target.value.trim().toLowerCase();
            if (albumFilterClear) {
                albumFilterClear.style.display = albumsSearchQuery ? 'flex' : 'none';
            }
            renderAlbumsView();
        });
    }
    if (albumFilterClear) {
        albumFilterClear.addEventListener('click', () => {
            if (albumFilterInput) albumFilterInput.value = '';
            albumsSearchQuery = '';
            albumFilterClear.style.display = 'none';
            renderAlbumsView();
            if (albumFilterInput) albumFilterInput.focus();
        });
    }

    const albumBackBtn = document.getElementById('album-detail-back-btn');
    if (albumBackBtn) {
        albumBackBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            closeAlbumDetail(false);
        });
    }

    const albumTracksSort = document.getElementById('album-tracks-sort');
    if (albumTracksSort) {
        albumTracksSort.addEventListener('change', (e) => {
            albumTracksSortBy = e.target.value;
            if (selectedAlbumGroup) {
                renderAlbumDetailView(selectedAlbumGroup);
            }
        });
    }
}

// --- 15. Range & Slider Handlers ---
function handleProgressSeek(e, targetBar = null) {
    const bar = targetBar || elProgressBar;
    if (!bar || !audio || !audio.duration) return;
    const rect = bar.getBoundingClientRect();
    const clientX = (e.touches && e.touches.length > 0) ? e.touches[0].clientX : e.clientX;
    let offsetX = clientX - rect.left;
    offsetX = Math.max(0, Math.min(offsetX, rect.width));
    const pct = offsetX / rect.width;

    if (elProgressFill) elProgressFill.style.width = `${pct * 100}%`;
    if (elProgressThumb) elProgressThumb.style.left = `${pct * 100}%`;

    const mFill = document.getElementById('mobile-progress-fill');
    const mThumb = document.getElementById('mobileProgressThumb');
    if (mFill) mFill.style.width = `${pct * 100}%`;
    if (mThumb) mThumb.style.left = `${pct * 100}%`;

    audio.currentTime = pct * audio.duration;
    if (elTimeCurrent) elTimeCurrent.textContent = formatTime(audio.currentTime);
    const mCurrent = document.getElementById('mobile-time-current');
    if (mCurrent) mCurrent.textContent = formatTime(audio.currentTime);

    // Sync any <input type="range"> seek bars
    document.querySelectorAll('input[type="range"].seek-bar, input[type="range"].seek-bar-input, #seek-bar, #mobile-seek-bar, .progress-track input[type="range"]').forEach(input => {
        input.value = audio.currentTime.toString();
    });
}

/**
 * Handles 'input' event when dragging a seek range slider
 */
function handleSeekInput(e) {
    if (!audio) return;
    isDraggingProgress = true;
    const seekTime = parseFloat(e.target.value);
    if (!isNaN(seekTime)) {
        audio.currentTime = seekTime;

        // Immediate timestamp update
        const formatted = formatTime(seekTime);
        if (elTimeCurrent) elTimeCurrent.textContent = formatted;
        const mCurrent = document.getElementById('mobile-time-current');
        if (mCurrent) mCurrent.textContent = formatted;

        const duration = audio.duration || parseFloat(e.target.max) || (currentQueue[currentSongIndex] && currentQueue[currentSongIndex].durationSec) || 0;
        if (duration > 0) {
            const pct = Math.min(100, Math.max(0, (seekTime / duration) * 100));
            if (elProgressFill) elProgressFill.style.width = `${pct}%`;
            if (elProgressThumb) elProgressThumb.style.left = `${pct}%`;

            const mFill = document.getElementById('mobile-progress-fill');
            const mThumb = document.getElementById('mobileProgressThumb');
            if (mFill) mFill.style.width = `${pct}%`;
            if (mThumb) mThumb.style.left = `${pct}%`;
        }

        // Keep other seek inputs in sync
        document.querySelectorAll('input[type="range"].seek-bar, input[type="range"].seek-bar-input, #seek-bar, #mobile-seek-bar, .progress-track input[type="range"]').forEach(input => {
            if (input !== e.target) input.value = seekTime.toString();
        });
    }
}

/**
 * Handles 'change' event when user commits seek range slider
 */
function handleSeekChange(e) {
    isDraggingProgress = false;
    const seekTime = parseFloat(e.target.value);
    if (!isNaN(seekTime) && audio) {
        audio.currentTime = seekTime;
    }
}

function handleVolumeSeek(e, targetBar = null) {
    const bar = targetBar || elVolumeBar;
    if (!bar) return;
    const rect = bar.getBoundingClientRect();
    if (rect.width === 0) return;
    const clientX = (e.touches && e.touches.length > 0) ? e.touches[0].clientX : e.clientX;
    let offsetX = clientX - rect.left;
    offsetX = Math.max(0, Math.min(offsetX, rect.width));
    const newVol = offsetX / rect.width;

    volume = newVol;
    if (volume > 0) {
        isMuted = false;
        previousVolume = volume;
    } else {
        isMuted = true;
    }

    if (audio) {
        audio.muted = isMuted;
        audio.volume = isMuted ? 0 : volume;
    }
    localStorage.setItem('mucify_volume', volume.toString());
    syncVolumeUI();
}

function syncVolumeUI() {
    const activeVol = isMuted ? 0 : volume;
    const pct = activeVol * 100;

    if (elVolumeFill) elVolumeFill.style.width = `${pct}%`;
    if (elVolumeThumb) elVolumeThumb.style.left = `${pct}%`;

    const mVolFill = document.getElementById('mobile-volume-fill');
    if (mVolFill) mVolFill.style.width = `${pct}%`;
    const mVolThumb = document.getElementById('mobileVolumeThumb');
    if (mVolThumb) mVolThumb.style.left = `${pct}%`;

    const muteBtn = elVolumeBtn || document.getElementById('btn-mute');
    if (muteBtn) {
        if (isMuted || activeVol === 0) {
            muteBtn.innerHTML = VOLUME_MUTED_SVG;
            muteBtn.setAttribute('title', 'Unmute');
            muteBtn.setAttribute('aria-label', 'Unmute');
        } else if (activeVol < 0.5) {
            muteBtn.innerHTML = VOLUME_LOW_SVG;
            muteBtn.setAttribute('title', 'Mute');
            muteBtn.setAttribute('aria-label', 'Mute');
        } else {
            muteBtn.innerHTML = VOLUME_HIGH_SVG;
            muteBtn.setAttribute('title', 'Mute');
            muteBtn.setAttribute('aria-label', 'Mute');
        }
    }

    const mMuteBtn = document.getElementById('mobile-btn-mute');
    if (mMuteBtn) {
        if (isMuted || activeVol === 0) {
            mMuteBtn.innerHTML = VOLUME_MUTED_SVG;
        } else if (activeVol < 0.5) {
            mMuteBtn.innerHTML = VOLUME_LOW_SVG;
        } else {
            mMuteBtn.innerHTML = VOLUME_HIGH_SVG;
        }
    }

    const miniVolFill = getMiniEl('mini-volume-fill');
    if (miniVolFill) miniVolFill.style.width = `${pct}%`;
    const miniVolThumb = getMiniEl('mini-volume-thumb');
    if (miniVolThumb) miniVolThumb.style.left = `${pct}%`;

    const miniMuteBtn = getMiniEl('mini-btn-volume');
    if (miniMuteBtn) {
        if (isMuted || activeVol === 0) {
            miniMuteBtn.innerHTML = VOLUME_MUTED_SVG;
            miniMuteBtn.setAttribute('title', 'Unmute');
        } else if (activeVol < 0.5) {
            miniMuteBtn.innerHTML = VOLUME_LOW_SVG;
            miniMuteBtn.setAttribute('title', 'Mute');
        } else {
            miniMuteBtn.innerHTML = VOLUME_HIGH_SVG;
            miniMuteBtn.setAttribute('title', 'Mute');
        }
    }
}

// --- 24. PWA, MediaSession & Mobile Native Features ---

function triggerHaptic(type = 'light') {
    if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
        try {
            if (type === 'light') {
                navigator.vibrate(12);
            } else if (type === 'medium') {
                navigator.vibrate(18);
            } else if (type === 'heavy') {
                navigator.vibrate([25, 30, 25]);
            }
        } catch (e) { }
    }
}

function getMimeTypeFromUrl(url) {
    if (!url) return 'image/png';
    const clean = url.split('?')[0].toLowerCase();
    if (clean.endsWith('.webp')) return 'image/webp';
    if (clean.endsWith('.png')) return 'image/png';
    if (clean.endsWith('.jpg') || clean.endsWith('.jpeg')) return 'image/jpeg';
    if (clean.endsWith('.gif')) return 'image/gif';
    if (clean.endsWith('.svg')) return 'image/svg+xml';
    return 'image/jpeg';
}

function getAbsoluteArtworkUrl(coverUrl) {
    if (!coverUrl) return new URL('assets/icons/icon-512.png', window.location.href).href;
    if (/^https?:\/\//i.test(coverUrl)) return coverUrl;
    try {
        return new URL(coverUrl, window.location.href).href;
    } catch (e) {
        return coverUrl;
    }
}

function initMediaSession() {
    if (!('mediaSession' in navigator)) return;
    if (window._mediaSessionHandlersSet) return;
    window._mediaSessionHandlersSet = true;

    const actionHandlers = [
        ['play', () => {
            playAudio();
            triggerHaptic('light');
        }],
        ['pause', () => {
            pauseAudio();
            triggerHaptic('light');
        }],
        ['previoustrack', () => {
            prevSong();
            triggerHaptic('light');
        }],
        ['nexttrack', () => {
            nextSong(false);
            triggerHaptic('light');
        }],
        ['seekto', (details) => {
            if (details.fastSeek && 'fastSeek' in audio) {
                audio.fastSeek(details.seekTime);
                return;
            }
            if (details.seekTime !== undefined && audio && audio.duration) {
                audio.currentTime = Math.min(Math.max(0, details.seekTime), audio.duration);
                updateMediaSessionPositionState(true);
            }
        }],
        ['seekbackward', (details) => {
            if (!audio) return;
            const skip = details.seekOffset || 10;
            audio.currentTime = Math.max(audio.currentTime - skip, 0);
            updateMediaSessionPositionState(true);
        }],
        ['seekforward', (details) => {
            if (!audio) return;
            const skip = details.seekOffset || 10;
            audio.currentTime = Math.min(audio.currentTime + skip, audio.duration || (audio.currentTime + skip));
            updateMediaSessionPositionState(true);
        }],
        ['stop', () => {
            pauseAudio();
            if (audio) audio.currentTime = 0;
            updateMediaSessionPositionState(true);
        }]
    ];

    actionHandlers.forEach(([action, handler]) => {
        try {
            navigator.mediaSession.setActionHandler(action, handler);
        } catch (e) {
            console.debug(`[MediaSession] Action "${action}" not supported on this device/browser:`, e);
        }
    });
}
function syncMediaSession(song) {
    if (!('mediaSession' in navigator) || !song) return;

    try {
        const absCover = getAbsoluteArtworkUrl(song.cover);
        const artworkType = getMimeTypeFromUrl(song.cover);

        navigator.mediaSession.metadata = new MediaMetadata({
            title: song.title || 'Unknown Title',
            artist: song.artist || 'Unknown Artist',
            album: song.album || 'Mucify Music',
            artwork: [
                { src: absCover, sizes: '96x96', type: artworkType },
                { src: absCover, sizes: '128x128', type: artworkType },
                { src: absCover, sizes: '192x192', type: artworkType },
                { src: absCover, sizes: '256x256', type: artworkType },
                { src: absCover, sizes: '384x384', type: artworkType },
                { src: absCover, sizes: '512x512', type: artworkType }
            ]
        });

        navigator.mediaSession.playbackState = (isPlaying || isChangingTrack || (audio && !audio.paused)) ? 'playing' : 'paused';

        initMediaSession();
        updateMediaSessionPositionState(true);

        // Note: Redundant Native Android MusicControls code successfully removed from here
    } catch (err) {
        console.warn('[MediaSession] Metadata update error:', err);
    }
}

// --- Native Android MusicControls Plugin Integration & Bridge ---
/**
 * Request notification permissions using @capacitor/local-notifications
 * Runs when the app initializes to enable media notifications on Android 13+ (POST_NOTIFICATIONS) and iOS.
 */
async function requestLocalNotificationPermissions() {
    try {
        const LocalNotifications = (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.LocalNotifications) ||
            (typeof window !== 'undefined' && window.LocalNotifications);

        if (LocalNotifications && typeof LocalNotifications.requestPermissions === 'function') {
            const result = await LocalNotifications.requestPermissions();
            console.log('[Mucify] @capacitor/local-notifications permission status:', result);
            return result;
        } else if (typeof Notification !== 'undefined' && 'requestPermission' in Notification) {
            if (Notification.permission === 'default') {
                const status = await Notification.requestPermission();
                console.log('[Mucify] Web Notification permission status:', status);
                return status;
            }
        }
    } catch (err) {
        console.warn('[Mucify] Notification permission request error:', err);
    }
}
window.requestLocalNotificationPermissions = requestLocalNotificationPermissions;

function setupMusicControlsBridge() {
    // 1. Request notification permission via @capacitor/local-notifications or Web Notification
    if (typeof requestLocalNotificationPermissions === 'function') {
        requestLocalNotificationPermissions();
    }

    // 2. Locate native Capacitor plugin
    const rawPlugin = (typeof window !== 'undefined' && window.CapacitorMusicControls) ||
        (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.CapacitorMusicControls);

    if (rawPlugin && (!window.MusicControls || !window.MusicControls._isBridge)) {
        window.MusicControls = {
            _isBridge: true,
            raw: rawPlugin,
            create: function (options, successCallback, errorCallback) {
                const opts = Object.assign({
                    isPlaying: true,
                    dismissable: true,
                    hasPrev: true,
                    hasNext: true,
                    hasClose: true
                }, options);

                return rawPlugin.create(opts)
                    .then((res) => {
                        console.log('[Native MusicControls] Notification created successfully');
                        if (typeof successCallback === 'function') successCallback(res);
                        return res;
                    })
                    .catch((err) => {
                        console.error('[Native MusicControls] create error:', err);
                        if (typeof errorCallback === 'function') errorCallback(err);
                    });
            },
            updateIsPlaying: function (isPlaying) {
                return rawPlugin.updateIsPlaying({ isPlaying: Boolean(isPlaying) })
                    .catch(err => console.warn('[Native MusicControls] updateIsPlaying error:', err));
            },
            updateDismissable: function (dismissable) {
                return rawPlugin.updateDismissable({ dismissable: Boolean(dismissable) })
                    .catch(err => console.warn('[Native MusicControls] updateDismissable error:', err));
            },
            destroy: function () {
                return rawPlugin.destroy()
                    .catch(err => console.warn('[Native MusicControls] destroy error:', err));
            },
            subscribe: function (fn) {
                document.addEventListener('controlsNotification', (event) => {
                    fn(event);
                });
            },
            listen: function () { },
            addListener: function (eventName, callback) {
                if (rawPlugin && typeof rawPlugin.addListener === 'function') {
                    try {
                        rawPlugin.addListener(eventName, callback);
                    } catch (e) { }
                }
                if (eventName === 'controlsNotification') {
                    document.addEventListener('controlsNotification', (event) => {
                        const info = { message: (event && event.message) || event, position: (event && event.position) || 0 };
                        callback(info);
                    });
                }
            }
        };
        console.log('[Mucify] CapacitorMusicControls bridged to window.MusicControls successfully.');
    }
}

function initNativeMusicControlsListener() {
    if (window._musicControlsListenerInitialized) return;
    window._musicControlsListenerInitialized = true;

    function handleControlsAction(action) {
        let message = action;
        if (action && typeof action === 'object') {
            message = action.message || action;
        }
        if (typeof message === 'string') {
            try {
                const parsed = JSON.parse(message);
                message = parsed.message || message;
            } catch (e) { }
        }

        switch (message) {
            case 'music-controls-play':
                playAudio();
                break;
            case 'music-controls-pause':
                pauseAudio();
                break;
            case 'music-controls-next':
                nextSong(false);
                break;
            case 'music-controls-previous':
                prevSong();
                break;
            case 'music-controls-destroy':
            case 'music-controls-close':
                pauseAudio();
                if (window.MusicControls && typeof window.MusicControls.destroy === 'function') {
                    window.MusicControls.destroy();
                }
                break;
            case 'music-controls-toggle-play-pause':
                togglePlay();
                break;
            case 'music-controls-headset-unplugged':
                pauseAudio();
                break;
            default:
                break;
        }
    }

    // Direct listener on MusicControls (controlsNotification)
    const targetControls = (typeof window !== 'undefined' && window.MusicControls) ||
        (typeof window !== 'undefined' && window.CapacitorMusicControls) ||
        (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.CapacitorMusicControls);

    if (targetControls && typeof targetControls.addListener === 'function') {
        try {
            targetControls.addListener('controlsNotification', (info) => {
                handleControlsAction(info);
            });
        } catch (e) { }
    }

    // Android Capacitor triggerJSEvent fallback on document
    document.addEventListener('controlsNotification', (event) => {
        handleControlsAction(event);
    });

    // Cordova legacy subscribe fallback
    if (window.MusicControls && typeof window.MusicControls.subscribe === 'function' && !window.MusicControls._isBridge) {
        try {
            window.MusicControls.subscribe(handleControlsAction);
            if (typeof window.MusicControls.listen === 'function') {
                window.MusicControls.listen();
            }
        } catch (err) { }
    }
}

let lastPositionStateUpdate = 0;
function updateMediaSessionPositionState(force = false) {
    if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function') return;
    const now = Date.now();
    if (!force && now - lastPositionStateUpdate < 900) return;
    lastPositionStateUpdate = now;

    if (audio && audio.duration && !isNaN(audio.duration) && isFinite(audio.duration) && audio.duration > 0) {
        try {
            navigator.mediaSession.setPositionState({
                duration: audio.duration,
                playbackRate: audio.playbackRate || 1.0,
                position: Math.min(Math.max(0, audio.currentTime || 0), audio.duration)
            });
        } catch (e) { }
    }
}

function initPwaAndMobileApp() {
    // 1. Register Service Worker for offline play & fast launching
    if ('serviceWorker' in navigator) {
        window.addEventListener('load', () => {
            navigator.serviceWorker.register('./sw.js').then((registration) => {
                console.log('[Mucify] ServiceWorker registered with scope:', registration.scope);
            }).catch((error) => {
                console.warn('[Mucify] ServiceWorker registration failed:', error);
            });
        });
    }

    // 2. Standalone Mode Detection
    const isStandalone = window.matchMedia('(display-mode: standalone)').matches ||
        navigator.standalone === true ||
        window.matchMedia('(display-mode: fullscreen)').matches;

    if (isStandalone) {
        document.body.classList.add('pwa-standalone');
    }

    // 3. PWA Install Prompt handling
    const banner = document.getElementById('mobile-install-banner');
    const bannerInstallBtn = document.getElementById('install-banner-btn');
    const bannerCloseBtn = document.getElementById('install-banner-close');

    const iosModal = document.getElementById('ios-install-modal');
    const iosBackdrop = document.getElementById('ios-install-modal-backdrop');
    const iosCloseBtn = document.getElementById('ios-modal-close-btn');
    const iosGotItBtn = document.getElementById('ios-modal-gotit-btn') || document.getElementById('modal-direct-download-btn') || document.querySelector('.ios-modal-gotit-btn');
    const modalStepsContainer = document.getElementById('install-modal-steps') || document.querySelector('.ios-modal-body');

    const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;

    function openInstallModal() {
        if (!iosModal || !iosBackdrop) return;

        const subTitle = document.querySelector('.ios-modal-sub');
        if (subTitle) {
            subTitle.textContent = 'Direct App Package Download';
        }

        if (modalStepsContainer) {
            modalStepsContainer.innerHTML = `
                <div style="text-align: center; padding: 12px 0;">
                    <p style="color: var(--text-muted); font-size: 13.5px; margin-bottom: 18px; line-height: 1.5;">
                        Download the Mucify mobile app directly to your device for instant offline music playback.
                    </p>
                    <a href="mucify.apk" download="mucify.apk" class="ios-modal-gotit-btn" style="display: flex; align-items: center; justify-content: center; gap: 8px; text-decoration: none;">
                        <i data-lucide="download"></i>
                        <span>Download Now (APK)</span>
                    </a>
                </div>
            `;
        }

        iosBackdrop.style.display = 'block';
        iosModal.style.display = 'block';
        if (window.lucide) lucide.createIcons();
        triggerHaptic('light');
    }

    function closeInstallModal() {
        if (iosModal && iosBackdrop) {
            iosBackdrop.style.display = 'none';
            iosModal.style.display = 'none';
        }
    }

    if (iosCloseBtn) iosCloseBtn.addEventListener('click', closeInstallModal);
    if (iosGotItBtn) iosGotItBtn.addEventListener('click', closeInstallModal);
    if (iosBackdrop) iosBackdrop.addEventListener('click', closeInstallModal);

    function triggerInstallFlow() {
        triggerHaptic('medium');
        if (deferredPwaPrompt) {
            deferredPwaPrompt.prompt();
            deferredPwaPrompt.userChoice.then((choiceResult) => {
                if (choiceResult.outcome === 'accepted') {
                    if (banner) banner.style.display = 'none';
                }
                deferredPwaPrompt = null;
            });
        } else {
            openInstallModal();
        }
    }

    const profileInstallBtn = document.getElementById('profile-install-btn');
    if (profileInstallBtn) {
        profileInstallBtn.addEventListener('click', () => {
            if (elProfileDropdown) elProfileDropdown.classList.remove('show');
            if (elProfileMenu) elProfileMenu.classList.remove('open');
            triggerHaptic('medium');
        });
    }

    window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        deferredPwaPrompt = e;
    });

    // 4. Offline / Online Status Indicator
    const offlineIndicator = document.getElementById('network-status-indicator');
    function updateOnlineStatus() {
        if (offlineIndicator) {
            if (!navigator.onLine) {
                offlineIndicator.style.display = 'flex';
                if (window.lucide) lucide.createIcons();
            } else {
                offlineIndicator.style.display = 'none';
            }
        }
    }
    window.addEventListener('online', updateOnlineStatus);
    window.addEventListener('offline', updateOnlineStatus);
    updateOnlineStatus();

    // 5. Prime audio context on first mobile touch gesture
    const unlockMobileAudio = () => {
        if (audio) {
            // Preload to bypass autoplay gesture locks
            audio.load();
        }
        document.removeEventListener('touchstart', unlockMobileAudio);
        document.removeEventListener('touchend', unlockMobileAudio);
        document.removeEventListener('click', unlockMobileAudio);
    };
    document.addEventListener('touchstart', unlockMobileAudio, { once: true, passive: true });
    document.addEventListener('touchend', unlockMobileAudio, { once: true, passive: true });
    document.addEventListener('click', unlockMobileAudio, { once: true });

    // 6. Mobile Full Player Artwork Left/Right Swipe for Next/Previous Song
    const mobileArtWrapper = document.querySelector('.mobile-player-art-section');
    if (mobileArtWrapper) {
        let artStartX = 0;
        let artStartY = 0;
        let artStartTime = 0;

        mobileArtWrapper.addEventListener('touchstart', (e) => {
            const t = e.touches[0];
            artStartX = t.clientX;
            artStartY = t.clientY;
            artStartTime = Date.now();
        }, { passive: true });

        mobileArtWrapper.addEventListener('touchend', (e) => {
            const t = e.changedTouches[0];
            const dx = t.clientX - artStartX;
            const dy = t.clientY - artStartY;
            const dt = Date.now() - artStartTime;

            // Horizontal swipe with minimal vertical drift
            if (Math.abs(dx) > 40 && Math.abs(dy) < 50 && dt < 450) {
                const artInner = document.querySelector('.mobile-player-art-wrapper');
                if (dx < 0) {
                    // Swiped Left -> Next Song
                    if (artInner) artInner.classList.add('slide-left');
                    setTimeout(() => {
                        nextSong();
                        triggerHaptic('medium');
                        if (artInner) artInner.classList.remove('slide-left');
                    }, 120);
                } else {
                    // Swiped Right -> Previous Song
                    if (artInner) artInner.classList.add('slide-right');
                    setTimeout(() => {
                        prevSong();
                        triggerHaptic('medium');
                        if (artInner) artInner.classList.remove('slide-right');
                    }, 120);
                }
            }
        }, { passive: true });
    }

    // 7. Native Mobile Hardware & Gesture "Back" Navigation handling
    window.addEventListener('popstate', (e) => {
        const accountModal = document.getElementById('account-modal');
        const fullPlayer = document.getElementById('mobile-full-player');
        const drawer = document.getElementById('mobile-drawer');
        const actionSheet = document.getElementById('mobile-action-sheet');
        const addSongsModal = document.getElementById('queue-add-modal') || document.getElementById('queue-add-songs-modal');

        const authScreen = document.getElementById('auth-screen');
        if (authScreen && authScreen.style.display !== 'none' && !authScreen.classList.contains('hidden') && (document.body.classList.contains('authenticated') || document.body.classList.contains('guest-mode'))) {
            if (typeof window.closeAuthGateway === 'function') {
                window.closeAuthGateway(true);
            } else {
                authScreen.classList.add('hidden');
                authScreen.style.display = 'none';
            }
            return;
        }

        if (accountModal && accountModal.style.display !== 'none') {
            closeAccountModal(true);
            return;
        }
        if (actionSheet && actionSheet.classList.contains('open')) {
            closeMobileActionSheet();
            return;
        }
        if (fullPlayer && fullPlayer.classList.contains('open')) {
            closeMobileFullPlayer();
            return;
        }
        if (drawer && drawer.classList.contains('open')) {
            closeMobileDrawer();
            return;
        }
        if (addSongsModal && addSongsModal.style.display !== 'none') {
            addSongsModal.style.display = 'none';
            return;
        }
        if (iosModal && iosModal.style.display !== 'none') {
            closeInstallModal();
            return;
        }

        // 5. Cleanly close Album detail view on mobile back button / swipe back gesture
        if (selectedAlbumGroup) {
            closeAlbumDetail(true);
            return;
        }

        // 6. Cleanly close Playlist view on mobile back button / swipe back gesture
        if (currentView === 'playlist' || currentView === 'liked') {
            closePlaylistView(true);
            return;
        }
    });

    // 8. Capacitor Android Hardware Back Button Integration
    try {
        const CapApp = window.Capacitor?.Plugins?.App;
        if (CapApp && typeof CapApp.addListener === 'function') {
            CapApp.addListener('backButton', ({ canGoBack }) => {
                const authScreen = document.getElementById('auth-screen');
                if (authScreen && authScreen.style.display !== 'none' && !authScreen.classList.contains('hidden') && (document.body.classList.contains('authenticated') || document.body.classList.contains('guest-mode'))) {
                    if (typeof window.closeAuthGateway === 'function') {
                        window.closeAuthGateway(false);
                    } else {
                        authScreen.classList.add('hidden');
                        authScreen.style.display = 'none';
                    }
                    return;
                }

                const accountModal = document.getElementById('account-modal');
                if (accountModal && accountModal.style.display !== 'none') {
                    closeAccountModal(false);
                    return;
                }
                const actionSheet = document.getElementById('mobile-action-sheet');
                if (actionSheet && actionSheet.classList.contains('open')) {
                    closeMobileActionSheet();
                    return;
                }
                const fullPlayer = document.getElementById('mobile-full-player');
                if (fullPlayer && fullPlayer.classList.contains('open')) {
                    closeMobileFullPlayer();
                    return;
                }
                const drawer = document.getElementById('mobile-drawer');
                if (drawer && drawer.classList.contains('open')) {
                    closeMobileDrawer();
                    return;
                }
                if (selectedAlbumGroup) {
                    closeAlbumDetail(true);
                    return;
                }
                if (currentView === 'playlist' || currentView === 'liked') {
                    closePlaylistView(false);
                    return;
                }
                if (canGoBack) {
                    window.history.back();
                } else {
                    CapApp.exitApp?.();
                }
            });
        }
    } catch (err) {
        console.warn('[Capacitor] App plugin backButton listener error:', err);
    }

    // 9. Mobile Bottom Navigation Bar Item Clicks
    document.querySelectorAll('.mobile-bottom-nav-item[data-view]').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            const view = btn.getAttribute('data-view');
            if (view) {
                navigate(view);
                if (typeof triggerHaptic === 'function') triggerHaptic('light');
            }
        });
    });

    // Refresh icons for dynamic or mobile navigation elements
    if (typeof lucide !== 'undefined' && typeof lucide.createIcons === 'function') {
        lucide.createIcons();
    }
}

// ============================================================================
// APPLICATION BOOTSTRAP (Bottom of app2.js)
// Guaranteed to run after all functions and state variables are fully in memory
// ============================================================================
if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => {
            initializeMucifyApp();
        });
    } else {
        initializeMucifyApp();
    }
}
