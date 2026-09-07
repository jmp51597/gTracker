/* ============================================================
   FIREBASE SETUP
   The only file that talks to the Firebase CDN directly — every
   other module imports what it needs (auth, db, and any SDK
   functions) from here instead of importing the CDN URLs itself.
   That keeps the "external CDN, not bundled" exception (see
   vite.config.js's rollupOptions.external) contained to one file.
   ============================================================ */
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth, onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword,
  GoogleAuthProvider, signInWithPopup, signOut
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore, collection, addDoc, updateDoc, deleteDoc, doc, query, where, onSnapshot,
  serverTimestamp, orderBy
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

// Public per-project config for the gtracker Firebase project.
// This is safe to have visible in client-side code — it just tells the SDK
// which Firebase project to talk to. It is NOT a secret: the real access
// control is enforced server-side by Firestore security rules (each user
// can only read/write documents where userId == their own auth uid) and
// this key is additionally restricted in Google Cloud Console to only
// work from gtracker's own hosting domains.
const firebaseConfig = {
  apiKey: "AIzaSyB0go8kz3Nbkv7wwBlZCh67iWHEWj8aPGE",
  authDomain: "gtracker-60774.firebaseapp.com",
  projectId: "gtracker-60774",
  storageBucket: "gtracker-60774.firebasestorage.app",
  messagingSenderId: "366504781967",
  appId: "1:366504781967:web:0cb9e1c5f133f49df1e8fa"
};

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);       // handles sign in/up/out and "who's logged in"
export const db = getFirestore(app);    // the database that stores session/hand/game data
export const googleProvider = new GoogleAuthProvider();

// Re-exported so feature modules can do `import { auth, db, collection, ... } from './firebase.js'`
// without ever importing from the gstatic CDN themselves.
export {
  onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword,
  signInWithPopup, signOut,
  collection, addDoc, updateDoc, deleteDoc, doc, query, where, onSnapshot,
  serverTimestamp, orderBy,
};
