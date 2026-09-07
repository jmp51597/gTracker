/* ============================================================
   TAB SWITCHING
   Sessions, Hand Breakdown and Live Game are three independent
   panels sharing one signed-in app screen; only one is visible
   at a time. Exported so other modules (e.g. Hand Breakdown's
   "Load" button) can jump to a specific tab.
   ============================================================ */

const tabSessionsBtn = document.getElementById('tabSessionsBtn');
const tabHandBtn = document.getElementById('tabHandBtn');
const tabGamesBtn = document.getElementById('tabGamesBtn');
const sessionsTab = document.getElementById('sessionsTab');
const handTab = document.getElementById('handTab');
const gamesTab = document.getElementById('gamesTab');

export function switchTab(tab) {
  sessionsTab.style.display = tab === 'sessions' ? 'block' : 'none';
  handTab.style.display = tab === 'hand' ? 'block' : 'none';
  gamesTab.style.display = tab === 'games' ? 'block' : 'none';
  tabSessionsBtn.classList.toggle('active', tab === 'sessions');
  tabHandBtn.classList.toggle('active', tab === 'hand');
  tabGamesBtn.classList.toggle('active', tab === 'games');
}

tabSessionsBtn.addEventListener('click', () => switchTab('sessions'));
tabHandBtn.addEventListener('click', () => switchTab('hand'));
tabGamesBtn.addEventListener('click', () => switchTab('games'));
