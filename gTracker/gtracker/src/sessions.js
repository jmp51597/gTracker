/* ============================================================
   SESSIONS TAB
   Log a poker/gambling session (date, game type, location,
   buy-in, cash-out, duration, notes), see a live history list
   and the four summary stat cards, all driven by a real-time
   Firestore listener scoped to the signed-in user.
   ============================================================ */
import {
  auth, db, collection, addDoc, deleteDoc, doc, query, where, onSnapshot,
  serverTimestamp, orderBy
} from './firebase.js';
import { fmtMoney } from './helpers.js';

const dateInput = document.getElementById('dateInput');
const gameTypeInput = document.getElementById('gameTypeInput');
const locationInput = document.getElementById('locationInput');
const buyInInput = document.getElementById('buyInInput');
const cashOutInput = document.getElementById('cashOutInput');
const durationInput = document.getElementById('durationInput');
const notesInput = document.getElementById('notesInput');
const addSessionBtn = document.getElementById('addSessionBtn');
const addError = document.getElementById('addError');
const sessionList = document.getElementById('sessionList');

const statSessions = document.getElementById('statSessions');
const statNet = document.getElementById('statNet');
const statAvg = document.getElementById('statAvg');
const statWinRate = document.getElementById('statWinRate');

let unsubscribeSessions = null; // holds the Firestore listener's cancel function

// Default the date field to today so most users don't have to touch it
dateInput.valueAsDate = new Date();

// ---- Add session ----
// Validates the form, then writes one document to the "sessions"
// collection in Firestore. Every doc is tagged with userId so Firestore's
// security rules (and the query below) can scope data to its owner.
addSessionBtn.addEventListener('click', async () => {
  addError.textContent = '';
  const user = auth.currentUser;
  if (!user) return; // shouldn't happen (button's only visible when signed in), just a safety check

  const buyIn = parseFloat(buyInInput.value);
  const cashOut = parseFloat(cashOutInput.value);
  const dateVal = dateInput.value;
  const location = locationInput.value.trim();

  if (!dateVal) { addError.textContent = 'Pick a date.'; return; }
  if (isNaN(buyIn) || isNaN(cashOut)) { addError.textContent = 'Enter numeric buy-in and cash-out.'; return; }

  const durationRaw = durationInput.value;
  const duration = durationRaw ? parseInt(durationRaw, 10) : null; // optional field

  try {
    addSessionBtn.disabled = true;                 // prevent double-submit while the write is in flight
    addSessionBtn.textContent = 'Adding…';
    await addDoc(collection(db, 'sessions'), {
      userId: user.uid,                            // ties this doc to the signed-in user
      date: dateVal,                                // stored as a plain "YYYY-MM-DD" string
      gameType: gameTypeInput.value,
      location: location || null,                   // empty string -> null, keeps the data tidy
      buyIn: buyIn,
      cashOut: cashOut,
      durationMinutes: duration,
      notes: notesInput.value.trim() || null,
      createdAt: serverTimestamp()                  // Firestore fills this in server-side
    });
    // Clear the form for the next entry (but leave game type as-is, and
    // reset the date back to today rather than blanking it)
    buyInInput.value = '';
    cashOutInput.value = '';
    durationInput.value = '';
    locationInput.value = '';
    notesInput.value = '';
    dateInput.valueAsDate = new Date();
    // No need to manually refresh the list/stats here — the onSnapshot
    // listener set up in subscribeToSessions() will pick up this new
    // document automatically and re-render.
  } catch (err) {
    addError.textContent = 'Could not save session. Try again.';
    console.error(err);
  } finally {
    addSessionBtn.disabled = false;
    addSessionBtn.textContent = 'Add session';
  }
});

// ---- Live session list + stats ----
// Sets up a real-time Firestore listener scoped to one user's sessions,
// newest first. Every time data changes (a session is added or deleted,
// from this tab or any other device signed into the same account) this
// callback re-runs and both the list and the stat cards refresh.
//
// Note: filtering by userId AND sorting by date at the same time requires
// a Firestore composite index (userId asc, date desc) — that index was
// created once in the Firebase console and doesn't need to be touched
// again unless the query shape changes.
export function subscribeToSessions(uid) {
  if (unsubscribeSessions) unsubscribeSessions(); // drop any previous listener first (e.g. on user switch)
  const q = query(collection(db, 'sessions'), where('userId', '==', uid), orderBy('date', 'desc'));
  unsubscribeSessions = onSnapshot(q, (snap) => {
    const sessions = [];
    snap.forEach(d => sessions.push({ id: d.id, ...d.data() })); // doc.id isn't part of doc.data(), so add it in
    renderSessions(sessions);
    renderStats(sessions);
  }, (err) => {
    console.error(err);
  });
}

export function stopSessionsListener() {
  if (unsubscribeSessions) { unsubscribeSessions(); unsubscribeSessions = null; }
}

// Recomputes the 4 top summary numbers from the full session list.
// This runs client-side on every snapshot rather than being stored in
// Firestore, so it's always consistent with whatever's currently loaded.
function renderStats(sessions) {
  const count = sessions.length;
  const net = sessions.reduce((sum, s) => sum + (s.cashOut - s.buyIn), 0);
  const avg = count ? net / count : 0;
  const wins = sessions.filter(s => (s.cashOut - s.buyIn) > 0).length;
  const winRate = count ? Math.round((wins / count) * 100) : 0;

  statSessions.textContent = count;
  statNet.textContent = fmtMoney(net);
  statNet.className = 'val ' + (net > 0 ? 'win-val' : net < 0 ? 'loss-val' : ''); // green/red/neutral
  statAvg.textContent = fmtMoney(avg);
  statAvg.className = 'val ' + (avg > 0 ? 'win-val' : avg < 0 ? 'loss-val' : '');
  statWinRate.textContent = winRate + '%';
}

// Rebuilds the History list from scratch every time the data changes.
// Simple to reason about at this scale (a handful of users, at most a
// few hundred sessions each) — no need for more elaborate DOM diffing.
function renderSessions(sessions) {
  if (!sessions.length) {
    sessionList.innerHTML = '<div class="empty-state">No sessions yet — log your first one above.</div>';
    return;
  }
  sessionList.innerHTML = ''; // clear previous render before re-adding all rows
  for (const s of sessions) {
    const net = s.cashOut - s.buyIn;
    const item = document.createElement('div');
    item.className = 'session-item';
    // "date" is stored as "YYYY-MM-DD"; appending T00:00:00 makes JS parse
    // it as local midnight instead of UTC midnight, avoiding an off-by-one-day
    // display bug for users west of UTC.
    const dateDisplay = new Date(s.date + 'T00:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    const durText = s.durationMinutes ? ` · ${s.durationMinutes}m` : '';
    const locText = s.location ? ` · ${s.location}` : '';
    item.innerHTML = `
      <div class="meta">
        <div class="top">${s.gameType}${locText}</div>
        <div class="bottom">${dateDisplay}${durText}</div>
      </div>
      <div class="amt ${net > 0 ? 'win-val' : net < 0 ? 'loss-val' : ''}">${fmtMoney(net)}</div>
      <button class="del" title="Delete" data-id="${s.id}">✕</button>
    `;
    // Wire up this row's delete button. Done per-row (rather than one
    // listener on the whole list) since the whole list is rebuilt on
    // every render anyway.
    item.querySelector('.del').addEventListener('click', async (e) => {
      const id = e.currentTarget.getAttribute('data-id');
      try {
        await deleteDoc(doc(db, 'sessions', id));
        // No manual re-render needed here either — deleting the doc
        // triggers the onSnapshot listener, which re-renders everything.
      } catch (err) {
        console.error(err);
      }
    });
    sessionList.appendChild(item);
  }
}
