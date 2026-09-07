/* ============================================================
   ENTRY POINT
   Wires the auth screen (sign in/up, Google sign-in, sign out)
   and the top-level onAuthStateChanged listener that shows/hides
   the app and starts/stops each tab's Firestore listeners. The
   tabs themselves (tabs.js, sessions.js, hand-breakdown.js,
   live-game.js) wire up their own DOM on import below.
   ============================================================ */
import {
  auth, googleProvider, onAuthStateChanged, signInWithEmailAndPassword,
  createUserWithEmailAndPassword, signInWithPopup, signOut
} from './firebase.js';

import './tabs.js';
import { subscribeToSessions, stopSessionsListener } from './sessions.js';
import { subscribeToHands, stopHandsListener } from './hand-breakdown.js';
import { subscribeToGames, stopGamesListener, subscribeToChipPresets, stopChipPresetsListener } from './live-game.js';

// ---- Elements ----
const authScreen = document.getElementById('authScreen');
const appScreen = document.getElementById('appScreen');
const userBar = document.getElementById('userBar');
const authTitle = document.getElementById('authTitle');
const authToggleText = document.getElementById('authToggleText');
const authToggleLink = document.getElementById('authToggleLink');
const authError = document.getElementById('authError');
const emailInput = document.getElementById('emailInput');
const passwordInput = document.getElementById('passwordInput');
const emailAuthBtn = document.getElementById('emailAuthBtn');
const googleBtn = document.getElementById('googleBtn');

let isSignUpMode = false; // false = "Sign in" form, true = "Create an account" form

// ---- Auth mode toggle ----
// Clicking "Sign up" / "Sign in" flips the form between the two modes by
// relabeling the title, button and this link's text — it's the same
// fields underneath, just different labels and which Firebase call gets
// made on submit (see emailAuthBtn's handler below).
authToggleLink.addEventListener('click', () => {
  isSignUpMode = !isSignUpMode;
  authTitle.textContent = isSignUpMode ? 'Create an account' : 'Sign in';
  emailAuthBtn.textContent = isSignUpMode ? 'Sign up' : 'Sign in';
  authToggleText.textContent = isSignUpMode ? 'Already have an account? ' : "Don't have an account? ";
  authToggleLink.textContent = isSignUpMode ? 'Sign in' : 'Sign up';
  authError.textContent = '';
});

// Email/password submit — calls whichever Firebase Auth function matches
// the current mode. onAuthStateChanged (below) reacts to the result, so
// this handler doesn't need to do anything on success.
emailAuthBtn.addEventListener('click', async () => {
  authError.textContent = '';
  const email = emailInput.value.trim();
  const password = passwordInput.value;
  if (!email || !password) {
    authError.textContent = 'Enter an email and password.';
    return;
  }
  try {
    if (isSignUpMode) {
      await createUserWithEmailAndPassword(auth, email, password);
    } else {
      await signInWithEmailAndPassword(auth, email, password);
    }
  } catch (err) {
    authError.textContent = friendlyAuthError(err);
  }
});

// Google sign-in — opens Google's popup, Firebase handles the OAuth flow
googleBtn.addEventListener('click', async () => {
  authError.textContent = '';
  try {
    await signInWithPopup(auth, googleProvider);
  } catch (err) {
    authError.textContent = friendlyAuthError(err);
  }
});

// Firebase Auth errors come back as machine-readable codes like
// "auth/wrong-password" — this translates the common ones into plain
// English instead of showing the raw code to the user.
function friendlyAuthError(err) {
  const code = err.code || '';
  if (code.includes('wrong-password') || code.includes('invalid-credential')) return 'Incorrect email or password.';
  if (code.includes('user-not-found')) return 'No account with that email.';
  if (code.includes('email-already-in-use')) return 'An account already exists with that email.';
  if (code.includes('weak-password')) return 'Password should be at least 6 characters.';
  if (code.includes('invalid-email')) return 'That email address looks invalid.';
  return 'Something went wrong. Please try again.';
}

// ---- Auth state ----
// This fires immediately on page load (with whatever the cached signed-in
// user is, or null) and again every time sign-in/sign-out happens. It's
// the single source of truth for "which screen should be visible."
onAuthStateChanged(auth, (user) => {
  if (user) {
    // Signed in: show the app, hide the auth form, populate the user bar,
    // and start listening for this user's session + hand + live-game data.
    authScreen.style.display = 'none';
    appScreen.style.display = 'block';
    const name = user.displayName || user.email; // Google accounts have a display name; email accounts don't
    userBar.innerHTML = `<span>${name}</span><button id="signOutBtn">Sign out</button>`;
    document.getElementById('signOutBtn').addEventListener('click', () => signOut(auth));
    subscribeToSessions(user.uid);
    subscribeToHands(user.uid);
    subscribeToGames(user.uid);
    subscribeToChipPresets(user.uid);
  } else {
    // Signed out: show the auth form, hide the app, and stop listening
    // for session/hand/game data (no point paying for reads nobody can see).
    authScreen.style.display = 'block';
    appScreen.style.display = 'none';
    userBar.innerHTML = '';
    stopSessionsListener();
    stopHandsListener();
    stopGamesListener();
    stopChipPresetsListener();
  }
});

// ---- PWA: service worker registration ----
// Caches same-origin static assets so the app opens instantly and mostly
// works offline. Firestore/Auth calls are untouched — see public/sw.js.
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(err => {
      console.warn('Service worker registration failed:', err);
    });
  });
}
