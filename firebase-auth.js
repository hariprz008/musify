/**
 * Mucify - Firebase Authentication Module
 * Supports:
 * - Google Sign-In (Gmail & Google Workspace) via GoogleAuthProvider
 * - Microsoft Sign-In (Outlook, Hotmail, Microsoft 365) via OAuthProvider('microsoft.com')
 * - Persistent Auth State across page refreshes via onAuthStateChanged
 * - Secure Sign-Out functionality
 */

// Import Firebase Modular SDK (v10) directly via official CDN (no bundler required)
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
    getAuth,
    signInWithPopup,
    signInWithRedirect,
    getRedirectResult,
    GoogleAuthProvider,
    OAuthProvider,
    signOut,
    onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
    getFirestore,
    doc,
    getDoc,
    setDoc,
    onSnapshot
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

// ============================================================================
// 1. FIREBASE CONFIGURATION
// Replace the placeholder values below with your credentials from the
// Firebase Console: Project Settings > General > "Your apps" (Web app)
// ============================================================================
const firebaseConfig = {
    apiKey: "AIzaSyAAvAXKxKXEYWPYHZCKX3K0Qys6Ht9uuzg",
    authDomain: "musify-b3961.firebaseapp.com",
    projectId: "musify-b3961",
    storageBucket: "musify-b3961.firebasestorage.app",
    messagingSenderId: "206469060284",
    appId: "1:206469060284:web:4d97a597fdda33bbafa2b9"
};

// Initialize Firebase App, Auth & Firestore services
const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

// ============================================================================
// 2. AUTHENTICATION PROVIDERS SETUP
// ============================================================================

// --- Google Auth Provider (Gmail) ---
const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({
    prompt: 'select_account' // Always prompt user to pick their Google account
});
googleProvider.addScope('profile');
googleProvider.addScope('email');

// --- Microsoft OAuth Provider (Outlook / Microsoft 365) ---
const microsoftProvider = new OAuthProvider('microsoft.com');
microsoftProvider.setCustomParameters({
    prompt: 'select_account',
    // 'tenant: common' allows personal Microsoft accounts (Outlook.com/Hotmail.com)
    // as well as corporate/educational work or school accounts.
    tenant: 'common'
});
microsoftProvider.addScope('user.read');
microsoftProvider.addScope('email');

// ============================================================================
// 3. DOM ELEMENTS
// ============================================================================
const authScreen = document.getElementById('auth-screen');
const authCard = document.querySelector('.auth-card');
const authButtons = document.querySelector('.auth-buttons');
const authLoadingState = document.getElementById('auth-loading-state');
const authErrorBanner = document.getElementById('auth-error-banner');
const authErrorText = document.getElementById('auth-error-text');

const btnLoginGoogle = document.getElementById('btn-login-google');
const btnLoginMicrosoft = document.getElementById('btn-login-microsoft');
const btnGuest = document.getElementById('btn-login-guest');
const btnLogout = document.getElementById('logout-btn');
const btnMobileDrawerLogout = document.getElementById('mobile-drawer-logout-btn');

// App Profile Elements
const profilePic = document.querySelector('.profile-pic');
const usernameSpan = document.querySelector('.username');
const ownerPic = document.querySelector('.owner-pic');
const ownerName = document.querySelector('.owner-name');
const profileDropdown = document.getElementById('profile-dropdown-menu');
const drawerUserEmail = document.getElementById('drawer-user-email');

// ============================================================================
// 4. AUTHENTICATION LOGIC
// ============================================================================

/**
 * Handle Sign In with Google
 * Uses signInWithPopup for maximum reliability on GitHub Pages, mobile browsers,
 * and PWA standalone windows without third-party cookie or redirect drop-off issues.
 */
export async function loginWithGoogle() {
    if (isPlaceholderConfig()) {
        const msg = "⚠️ Please configure your real Firebase keys in firebase-auth.js before signing in.";
        showAuthError(msg);
        alert(msg);
        return;
    }

    setButtonLoading(btnLoginGoogle, true, 'Connecting Google...');
    hideAuthError();

    try {
        console.log('[Mucify Auth] Initiating Google sign-in with popup...');
        const userCredential = await signInWithPopup(auth, googleProvider);
        console.log('[Mucify Auth] ✅ Google Sign-In Successful:', userCredential.user?.displayName, userCredential.user?.email);

        // Immediate UI access while onAuthStateChanged binds Firestore
        if (authScreen) {
            authScreen.classList.add('hidden');
            authScreen.style.display = 'none';
        }
        document.body.classList.remove('not-authenticated');
        document.body.classList.remove('guest-mode');
        document.body.classList.add('authenticated');
    } catch (error) {
        console.error('[Mucify Auth] ❌ Google Sign-In Error:', error.code, error.message, error);
        alert(`Google Sign-In Error:\nCode: ${error.code}\nMessage: ${error.message}`);
        handleAuthError(error);
    } finally {
        setButtonLoading(btnLoginGoogle, false, 'Sign in with Google');
    }
}

/**
 * Handle Sign In with Microsoft (Outlook / Hotmail)
 * Uses signInWithPopup to avoid redirect storage-access blocks on GitHub Pages.
 */
export async function loginWithMicrosoft() {
    if (isPlaceholderConfig()) {
        const msg = "⚠️ Please configure your real Firebase keys in firebase-auth.js before signing in.";
        showAuthError(msg);
        alert(msg);
        return;
    }

    setButtonLoading(btnLoginMicrosoft, true, 'Connecting Microsoft...');
    hideAuthError();

    try {
        console.log('[Mucify Auth] Initiating Microsoft sign-in with popup...');
        const userCredential = await signInWithPopup(auth, microsoftProvider);
        console.log('[Mucify Auth] ✅ Microsoft Sign-In Successful:', userCredential.user?.displayName, userCredential.user?.email);

        // Immediate UI access while onAuthStateChanged binds Firestore
        if (authScreen) {
            authScreen.classList.add('hidden');
            authScreen.style.display = 'none';
        }
        document.body.classList.remove('not-authenticated');
        document.body.classList.remove('guest-mode');
        document.body.classList.add('authenticated');
    } catch (error) {
        console.error('[Mucify Auth] ❌ Microsoft Sign-In Error:', error.code, error.message, error);
        alert(`Microsoft Sign-In Error:\nCode: ${error.code}\nMessage: ${error.message}`);
        handleAuthError(error);
    } finally {
        setButtonLoading(btnLoginMicrosoft, false, 'Sign in with Microsoft');
    }
}

/**
 * Handle Sign Out
 */
export async function logoutUser() {
    try {
        if (userDocUnsubscribe) {
            userDocUnsubscribe();
            userDocUnsubscribe = null;
        }
        // Pause any running audio before logout
        pauseAllAudios();

        await signOut(auth);

        // Reset local data so next user starts clean
        if (typeof window.resetMucifyDataOnLogout === 'function') {
            window.resetMucifyDataOnLogout();
        }

        console.log('[Mucify Auth] 🔒 User successfully logged out.');
    } catch (error) {
        console.error('[Mucify Auth] ❌ Sign-out error:', error);
        alert('Sign-out failed: ' + error.message);
    }
}

// ============================================================================
// 5. FIRESTORE DATABASE BINDING (Playlists & Liked Songs)
// ============================================================================
let userDocUnsubscribe = null;
let savePlaylistsTimer = null;

/**
 * Loads user-specific liked songs and playlists directly from Firestore
 * Document path: users/{userId}
 */
export async function loadUserDataFromFirestore(userId) {
    if (!userId || isPlaceholderConfig()) return;

    try {
        const userDocRef = doc(db, "users", userId);
        const docSnap = await getDoc(userDocRef);

        if (docSnap.exists()) {
            const data = docSnap.data();
            console.log('[Mucify DB] 📥 User data retrieved from Firestore:', {
                likedCount: Array.isArray(data.likedSongIds) ? data.likedSongIds.length : 0,
                playlists: Object.keys(data.playlists || {})
            });

            // Hydrate local player with cloud data
            if (typeof window.setMucifyData === 'function') {
                window.setMucifyData(data.likedSongIds || [], data.playlists || null);
            }
        } else {
            console.log('[Mucify DB] 🆕 First login detected. Initializing user document in Firestore...');
            const localData = typeof window.getMucifyData === 'function'
                ? window.getMucifyData()
                : { likedSongIds: [], playlists: null };

            await setDoc(userDocRef, {
                uid: userId,
                email: auth.currentUser?.email || '',
                displayName: auth.currentUser?.displayName || '',
                likedSongIds: localData.likedSongIds || [],
                playlists: localData.playlists || {},
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString()
            }, { merge: true });
        }

        // Active real-time listener for seamless synchronization across tabs / devices
        if (userDocUnsubscribe) userDocUnsubscribe();
        userDocUnsubscribe = onSnapshot(userDocRef, (snapshot) => {
            if (snapshot.exists() && !snapshot.metadata.hasPendingWrites) {
                const cloudData = snapshot.data();
                if (typeof window.setMucifyData === 'function') {
                    window.setMucifyData(cloudData.likedSongIds || [], cloudData.playlists || null);
                }
            }
        });

    } catch (err) {
        console.error('[Mucify DB] ❌ Failed to load user data from Firestore:', err);
    }
}

/**
 * Persists playlists to Firestore under users/{userId}
 */
export async function savePlaylistsToFirestore(playlists) {
    const user = auth.currentUser;
    if (!user || isPlaceholderConfig()) return;

    clearTimeout(savePlaylistsTimer);
    savePlaylistsTimer = setTimeout(async () => {
        try {
            const userDocRef = doc(db, "users", user.uid);
            await setDoc(userDocRef, {
                playlists: playlists,
                updatedAt: new Date().toISOString()
            }, { merge: true });
            console.log('[Mucify DB] ☁️ Playlists saved to Cloud Firestore for user:', user.uid);
        } catch (err) {
            console.warn('[Mucify DB] ⚠️ Failed to sync playlists to Firestore:', err);
        }
    }, 350);
}

/**
 * Persists liked songs array to Firestore under users/{userId}
 */
export async function saveLikedSongsToFirestore(likedSongIds) {
    const user = auth.currentUser;
    if (!user || isPlaceholderConfig()) return;

    try {
        const userDocRef = doc(db, "users", user.uid);
        await setDoc(userDocRef, {
            likedSongIds: likedSongIds,
            updatedAt: new Date().toISOString()
        }, { merge: true });
        console.log('[Mucify DB] ☁️ Liked songs saved to Cloud Firestore for user:', user.uid);
    } catch (err) {
        console.warn('[Mucify DB] ⚠️ Failed to sync liked songs to Firestore:', err);
    }
}

// ============================================================================
// 6. STATE MANAGEMENT (onAuthStateChanged)
// Detects if user is already logged in on page load / refresh
// ============================================================================
onAuthStateChanged(auth, (user) => {
    // Hide initial auth checking indicator
    if (authLoadingState) authLoadingState.style.display = 'none';

    if (user) {
        // User is currently authenticated
        const displayName = user.displayName || (user.email ? user.email.split('@')[0] : 'Music Fan');
        const email = user.email || 'No email attached';
        const photoURL = user.photoURL || `https://ui-avatars.com/api/?name=${encodeURIComponent(displayName)}&background=1db954&color=fff&bold=true`;

        console.log(`[Mucify Auth] Session active for: ${displayName} (${email}) [UID: ${user.uid}]`);

        // 1. Update UI user elements in header and playlists
        updateUserUI(displayName, email, photoURL);

        // 2. Load and bind user-specific data from Firestore database
        loadUserDataFromFirestore(user.uid);

        // 3. Grant access: Hide login screen, reveal application
        document.body.classList.remove('not-authenticated');
        document.body.classList.remove('guest-mode');
        document.body.classList.add('authenticated');
        toggleAuthNavButtons(true);

        if (authScreen) {
            authScreen.classList.add('hidden');
            authScreen.style.display = 'none';
            authScreen.style.opacity = '0';
            authScreen.style.visibility = 'hidden';
            authScreen.style.pointerEvents = 'none';
        }

        // Close any lingering modal overlays and navigation drawers
        const accountModal = document.getElementById('account-modal');
        if (accountModal) accountModal.style.display = 'none';
        const drawer = document.getElementById('mobile-drawer');
        const backdrop = document.getElementById('mobile-drawer-backdrop');
        if (drawer) drawer.classList.remove('open');
        if (backdrop) backdrop.classList.remove('open');
        const dropdown = document.getElementById('profile-dropdown-menu');
        if (dropdown) dropdown.classList.remove('show');
        const profileMenu = document.querySelector('.profile-menu');
        if (profileMenu) profileMenu.classList.remove('open');

        // Clean up #auth URL hash if present
        if (window.location.hash === '#auth') {
            try {
                history.replaceState(null, '', window.location.pathname + window.location.search);
            } catch (e) { }
        }

        setButtonLoading(btnLoginGoogle, false, 'Sign in with Google');
        setButtonLoading(btnLoginMicrosoft, false, 'Sign in with Microsoft');
    } else {
        // User is NOT logged in: Lock application and present login UI
        console.log('[Mucify Auth] No active user session detected.');

        if (userDocUnsubscribe) {
            userDocUnsubscribe();
            userDocUnsubscribe = null;
        }

        if (typeof window.resetMucifyDataOnLogout === 'function') {
            window.resetMucifyDataOnLogout();
        }

        document.body.classList.remove('authenticated');
        document.body.classList.add('not-authenticated');
        toggleAuthNavButtons(false);

        if (authButtons) authButtons.style.display = 'flex';
        openAuthGateway();
    }
});

export function toggleAuthNavButtons(isLoggedIn) {
    const btnLogout = document.getElementById('logout-btn');
    const btnLoginNav = document.getElementById('login-nav-btn');
    const btnMobileLogout = document.getElementById('mobile-drawer-logout-btn');
    const btnMobileLogin = document.getElementById('mobile-drawer-login-btn');
    const btnAccountLogin = document.getElementById('account-modal-login-btn');

    if (btnLogout) btnLogout.style.display = isLoggedIn ? 'flex' : 'none';
    if (btnLoginNav) btnLoginNav.style.display = isLoggedIn ? 'none' : 'flex';
    if (btnMobileLogout) btnMobileLogout.style.display = isLoggedIn ? 'flex' : 'none';
    if (btnMobileLogin) btnMobileLogin.style.display = isLoggedIn ? 'none' : 'flex';
    if (btnAccountLogin) btnAccountLogin.style.display = isLoggedIn ? 'none' : 'inline-block';
}
window.toggleAuthNavButtons = toggleAuthNavButtons;

// ============================================================================
// 6. UI HELPERS & EVENT LISTENERS
// ============================================================================

/**
 * Update Header and Profile UI with logged-in user information
 */
function updateUserUI(displayName, email, photoURL) {
    document.querySelectorAll('.username').forEach(el => {
        el.textContent = displayName;
        el.title = email;
    });

    document.querySelectorAll('.profile-pic').forEach(el => {
        el.src = photoURL;
        el.alt = displayName;
    });

    if (ownerName) {
        ownerName.textContent = displayName;
    }
    if (ownerPic) {
        ownerPic.src = photoURL;
        ownerPic.alt = displayName;
    }

    const drawerEmail = document.getElementById('drawer-user-email');
    if (drawerEmail) {
        drawerEmail.textContent = email;
    }

    // Add or update user email pill in profile dropdown
    if (profileDropdown) {
        let emailEl = profileDropdown.querySelector('.profile-dropdown-user-email');
        if (!emailEl) {
            emailEl = document.createElement('div');
            emailEl.className = 'profile-dropdown-user-email';
            profileDropdown.insertBefore(emailEl, profileDropdown.firstChild);
        }
        emailEl.textContent = email;
    }
}

/**
 * Pause all audio elements when user logs out
 */
function pauseAllAudios() {
    try {
        const audioElements = document.querySelectorAll('audio');
        audioElements.forEach(audio => {
            try { audio.pause(); } catch (e) { }
        });
        // Click play/pause button if player is running
        const playBtn = document.getElementById('play-btn');
        if (playBtn && playBtn.classList.contains('playing')) {
            playBtn.click();
        }
    } catch (e) {
        console.warn('[Mucify Auth] Error pausing audio on logout:', e);
    }
}

/**
 * Check if the developer hasn't replaced the placeholder credentials
 */
function isPlaceholderConfig() {
    return !firebaseConfig.apiKey || firebaseConfig.apiKey === "YOUR_API_KEY";
}

/**
 * Button loading spinner state toggle
 */
function setButtonLoading(button, isLoading, text) {
    if (!button) return;
    const label = button.querySelector('.auth-btn-label');
    const spinner = button.querySelector('.auth-spinner');
    button.disabled = isLoading;

    if (isLoading) {
        if (spinner) spinner.style.display = 'inline-block';
        if (label && text) label.textContent = text;
    } else {
        if (spinner) spinner.style.display = 'none';
        if (label && text) label.textContent = text;
    }
}

/**
 * Display readable error messages to the user
 */
function showAuthError(message) {
    if (!authErrorBanner || !authErrorText) return;
    authErrorText.textContent = message;
    authErrorBanner.style.display = 'flex';
}

function hideAuthError() {
    if (!authErrorBanner) return;
    authErrorBanner.style.display = 'none';
}

/**
 * Map Firebase Auth error codes to user-friendly messages
 */
function handleAuthError(error) {
    console.error('[Mucify Auth] ❌ Detailed Auth Error:', error?.code, error?.message, error);
    let message = 'An unexpected error occurred. Please try again.';

    switch (error?.code) {
        case 'auth/popup-closed-by-user':
            message = 'The sign-in window was closed before completion. Please try again.';
            break;
        case 'auth/cancelled-popup-request':
            message = 'Multiple popup requests opened. Only the latest is handled.';
            break;
        case 'auth/popup-blocked':
            message = 'The sign-in popup was blocked by your browser. Please allow popups for this site.';
            break;
        case 'auth/invalid-api-key':
        case 'auth/api-key-not-valid':
            message = 'Invalid Firebase API Key. Please update your firebaseConfig in firebase-auth.js.';
            break;
        case 'auth/unauthorized-domain': {
            const currentHost = window.location.hostname || 'file:// (local file)';
            const port = window.location.port ? `:${window.location.port}` : '';
            message = `Domain "${currentHost}" is not authorized. In Firebase Console > Authentication > Settings > Authorized domains, add "${currentHost}", or open this app at "http://localhost${port}".`;
            break;
        }
        case 'auth/operation-not-allowed':
            message = 'This sign-in provider is not enabled in Firebase Console (Authentication > Sign-in method). Please enable Google Sign-In.';
            break;
        case 'auth/account-exists-with-different-credential':
            message = 'An account already exists with this email using a different sign-in method.';
            break;
        default:
            message = error?.code ? `[${error.code}]: ${error.message || message}` : (error?.message || message);
    }

    setButtonLoading(btnLoginGoogle, false, 'Sign in with Google');
    setButtonLoading(btnLoginMicrosoft, false, 'Sign in with Microsoft');
    showAuthError(message);
}

// ============================================================================
// 7. INITIALIZATION & EVENT BINDINGS
// ============================================================================
function checkConfigOnStartup() {
    // Re-trigger Lucide icon generation for newly mounted auth UI if lucide is present
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
        window.lucide.createIcons();
    }

    // Catch returning users from redirect login (e.g. on mobile devices)
    getRedirectResult(auth)
        .then((result) => {
            if (result && result.user) {
                console.log('[Mucify Auth] ✅ Redirect login verified for:', result.user.displayName);
            }
        })
        .catch((error) => {
            console.error('[Mucify Auth] ❌ Redirect login failed:', error);
            handleAuthError(error);
        });

    // If placeholders are still present, display friendly onboarding reminder
    if (isPlaceholderConfig()) {
        showAuthError("⚠️ Setup required: Replace the placeholder firebaseConfig keys in 'firebase-auth.js' with your project keys from Firebase Console.");
        if (authLoadingState) authLoadingState.style.display = 'none';
        if (authButtons) authButtons.style.display = 'flex';
    }
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', checkConfigOnStartup);
} else {
    checkConfigOnStartup();
}

if (btnLoginGoogle) {
    btnLoginGoogle.addEventListener('click', (e) => {
        e.preventDefault();
        loginWithGoogle();
    });
}

if (btnLoginMicrosoft) {
    btnLoginMicrosoft.addEventListener('click', (e) => {
        e.preventDefault();
        loginWithMicrosoft();
    });
}

if (btnGuest) {
    btnGuest.addEventListener('click', (e) => {
        e.preventDefault();
        console.log('[Mucify Auth] User bypassed to guest mode.');
        document.body.classList.remove('not-authenticated');
        document.body.classList.add('authenticated');
        document.body.classList.add('guest-mode');
        toggleAuthNavButtons(false);
        closeAuthGateway();
    });
}

// Safety fallback: Ensure buttons become interactive even if auth resolution is delayed on mobile/slow networks
setTimeout(() => {
    if (authLoadingState && authLoadingState.style.display !== 'none' && !auth.currentUser) {
        authLoadingState.style.display = 'none';
        if (authButtons) authButtons.style.display = 'flex';
    }
}, 1800);

if (btnLogout) {
    btnLogout.addEventListener('click', (e) => {
        e.preventDefault();
        logoutUser();
    });
}

if (btnMobileDrawerLogout) {
    btnMobileDrawerLogout.addEventListener('click', (e) => {
        e.preventDefault();
        logoutUser();
    });
}

const btnLoginNav = document.getElementById('login-nav-btn');
const btnMobileDrawerLogin = document.getElementById('mobile-drawer-login-btn');

export function openAuthGateway() {
    if (authScreen) {
        authScreen.classList.remove('hidden');
        authScreen.style.display = 'flex';
        authScreen.style.opacity = '1';
        authScreen.style.visibility = 'visible';
        authScreen.style.pointerEvents = 'auto';
    }
    if (authLoadingState) authLoadingState.style.display = 'none';
    if (authButtons) authButtons.style.display = 'flex';
    if (authErrorBanner) authErrorBanner.style.display = 'none';

    const authCloseBtn = document.getElementById('auth-screen-close-btn');
    if (authCloseBtn) authCloseBtn.style.display = 'flex';

    const drawer = document.getElementById('mobile-drawer');
    const backdrop = document.getElementById('mobile-drawer-backdrop');
    if (drawer) drawer.classList.remove('open');
    if (backdrop) backdrop.classList.remove('open');
    const dropdown = document.getElementById('profile-dropdown-menu');
    if (dropdown) dropdown.classList.remove('show');
    const profileMenu = document.querySelector('.profile-menu');
    if (profileMenu) profileMenu.classList.remove('open');

    const accountModal = document.getElementById('account-modal');
    if (accountModal) accountModal.style.display = 'none';

    try {
        if (window.history.state?.modal !== 'auth') {
            window.history.pushState({ modal: 'auth' }, '', '#auth');
        }
    } catch (e) { }

    if (typeof lucide !== 'undefined' && typeof lucide.createIcons === 'function') {
        lucide.createIcons();
    }
}

export function closeAuthGateway(fromPopState = false) {
    if (authScreen) {
        authScreen.classList.add('hidden');
        authScreen.style.display = 'none';
    }
    if (!fromPopState && window.history.state?.modal === 'auth') {
        try {
            window.history.back();
        } catch (e) { }
    }
    if (document.body.classList.contains('not-authenticated')) {
        document.body.classList.remove('not-authenticated');
        document.body.classList.add('authenticated');
        document.body.classList.add('guest-mode');
        toggleAuthNavButtons(false);
    }
}
window.openAuthGateway = openAuthGateway;
window.closeAuthGateway = closeAuthGateway;

if (btnLoginNav) {
    btnLoginNav.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openAuthGateway();
    });
}

if (btnMobileDrawerLogin) {
    btnMobileDrawerLogin.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openAuthGateway();
    });
}

const authCloseBtn = document.getElementById('auth-screen-close-btn');
if (authCloseBtn) {
    authCloseBtn.addEventListener('click', (e) => {
        e.preventDefault();
        closeAuthGateway();
    });
}

if (authScreen) {
    authScreen.addEventListener('click', (e) => {
        if (e.target === authScreen && (document.body.classList.contains('authenticated') || document.body.classList.contains('guest-mode'))) {
            closeAuthGateway();
        }
    });
}

// Expose auth & database utilities on window for debugging and interoperability
window.MucifyAuth = {
    auth,
    loginWithGoogle,
    loginWithMicrosoft,
    logoutUser,
    openAuthGateway,
    closeAuthGateway,
    toggleAuthNavButtons,
    get currentUser() {
        return auth.currentUser;
    }
};

window.MucifyDB = {
    db,
    loadUserData: loadUserDataFromFirestore,
    savePlaylists: savePlaylistsToFirestore,
    saveLikedSongs: saveLikedSongsToFirestore
};
