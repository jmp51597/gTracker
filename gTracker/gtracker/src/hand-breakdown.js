/* ============================================================
   HAND BREAKDOWN
   A self-contained poker hand replayer. State lives in a handful
   of plain JS variables (myHand, boardCards, opponentHand,
   handStreets); every mutation calls renderHandUI(), which
   rebuilds the dynamic parts of the DOM from that state — the
   same "rebuild from scratch on every change" approach used in
   sessions.js for the session list, just applied to more pieces.

   Cards are { rank, suit } objects. rank is one of
   2-9, 'T','J','Q','K','A'; suit is one of Hearts/Diamonds/Clubs/Spades.
   ============================================================ */
import { auth, db, collection, addDoc, deleteDoc, doc, query, where, onSnapshot, serverTimestamp } from './firebase.js';
import { fmtMoney } from './helpers.js';
import { switchTab } from './tabs.js';

const SUITS = ['Hearts', 'Diamonds', 'Clubs', 'Spades'];
const RANKS = ['2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A'];
const RANK_VALUES = RANKS.reduce((map, rank, i) => ({ ...map, [rank]: i + 2 }), {});
const SUIT_SYMBOLS = { Hearts: '♥', Diamonds: '♦', Spades: '♠', Clubs: '♣' };
const RED_SUITS = new Set(['Hearts', 'Diamonds']);
const STREETS = ['preflop', 'flop', 'turn', 'river'];
const STREET_LABELS = { preflop: 'Preflop', flop: 'Flop', turn: 'Turn', river: 'River' };
const AMOUNT_ACTIONS = new Set(['Bet', 'Raise', 'Call']);
const HAND_RANK_ORDER = [
  'High Card', 'One Pair', 'Two Pair', 'Three of a Kind', 'Straight',
  'Flush', 'Full House', 'Four of a Kind', 'Straight Flush', 'Royal Flush'
];

function buildDeck() {
  const deck = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      deck.push({ rank, suit });
    }
  }
  return deck;
}
const FULL_DECK = buildDeck();

function shuffleDeck(deck) {
  const shuffled = [...deck];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    ;[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

function suitSymbol(suit) { return SUIT_SYMBOLS[suit] || '?'; }
function cardKey(card) { return card ? `${card.rank}-${card.suit}` : ''; }
function parseCardKey(key) { const [rank, suit] = key.split('-'); return { rank, suit }; }
function emptyStreets() { return { preflop: [], flop: [], turn: [], river: [] }; }

// Sorts ranks numerically (2-10, J=11, Q=12, K=13, A=14) — needed for straight checking.
function getRankValues(cards) {
  return cards.map(card => RANK_VALUES[card.rank] || Number(card.rank) || 0);
}
function getRankCounts(cards) {
  const counts = {};
  cards.forEach(card => { counts[card.rank] = (counts[card.rank] || 0) + 1; });
  return counts;
}
function isFlush(cards) {
  const suitCounts = {};
  cards.forEach(card => { suitCounts[card.suit] = (suitCounts[card.suit] || 0) + 1; });
  return Object.values(suitCounts).some(count => count >= 5);
}
function isStraight(cards) {
  const values = [...new Set(getRankValues(cards))].sort((a, b) => a - b);
  if (values.includes(14)) values.unshift(1); // Ace can also play low (A-2-3-4-5)
  let run = 1;
  for (let i = 1; i < values.length; i++) {
    if (values[i] === values[i - 1] + 1) {
      run++;
      if (run >= 5) return true;
    } else if (values[i] !== values[i - 1]) {
      run = 1;
    }
  }
  return false;
}
function getStraightFlushRank(cards) {
  const bySuit = {};
  cards.forEach(card => {
    if (!bySuit[card.suit]) bySuit[card.suit] = [];
    bySuit[card.suit].push(card);
  });
  for (const group of Object.values(bySuit)) {
    if (group.length < 5 || !isStraight(group)) continue;
    const values = new Set(getRankValues(group));
    if ([10, 11, 12, 13, 14].every(v => values.has(v))) return 'Royal Flush';
    return 'Straight Flush';
  }
  return null;
}
// cards: all cards available to a player (hole cards + board). Returns the
// name of the best 5-card hand ("Royal Flush", "Full House", etc.).
function evaluatePokerHand(cards) {
  if (!cards || cards.length < 5) return 'Not enough cards';
  const straightFlush = getStraightFlushRank(cards);
  if (straightFlush) return straightFlush;
  const counts = Object.values(getRankCounts(cards)).sort((a, b) => b - a);
  if (counts[0] === 4) return 'Four of a Kind';
  if (counts[0] === 3 && counts[1] >= 2) return 'Full House';
  if (isFlush(cards)) return 'Flush';
  if (isStraight(cards)) return 'Straight';
  if (counts[0] === 3) return 'Three of a Kind';
  if (counts[0] === 2 && counts[1] === 2) return 'Two Pair';
  if (counts[0] === 2) return 'One Pair';
  return 'High Card';
}
// Compares two hand names by rank only (no kicker comparison).
function compareHands(mine, theirs) {
  if (!mine || !theirs) return null;
  const diff = HAND_RANK_ORDER.indexOf(mine) - HAND_RANK_ORDER.indexOf(theirs);
  if (diff > 0) return 'you';
  if (diff < 0) return 'opponent';
  return 'tie';
}
function findFold(streets) {
  for (const street of STREETS) {
    const fold = streets[street].find(action => action.type === 'Fold');
    if (fold) return { street, player: fold.player };
  }
  return null;
}
function potFromStreets(streets) {
  return STREETS.reduce((sum, street) => {
    return sum + streets[street].reduce((streetSum, action) => streetSum + (action.amount || 0), 0);
  }, 0);
}

// Pot odds: how good a price the player facing the most recent bet/raise
// is getting on a call, expressed as "pot : call" and as the equity
// (win %) needed for that call to break even.
//
// This is a simple log, not a strict turn-by-turn engine, so "the
// decision on the table right now" is inferred as: the very last action
// recorded across all streets (in street order). If that action is a Bet
// or Raise, the *other* player is the one facing a call; a Check, Call,
// or Fold means nothing is currently owed, so there's no odds to show.
// `pot` is the running pot total (potFromStreets), which already
// includes the outstanding bet — it does not yet include the call itself.
function computePotOdds(streets, pot) {
  if (findFold(streets)) return null; // hand's already over, no decision pending

  let lastAction = null;
  for (const street of STREETS) {
    const actions = streets[street];
    if (actions.length) lastAction = actions[actions.length - 1];
  }
  if (!lastAction) return null;
  if (lastAction.type !== 'Bet' && lastAction.type !== 'Raise') return null;
  const callAmount = lastAction.amount || 0;
  if (callAmount <= 0) return null;

  const caller = lastAction.player === 'you' ? 'opponent' : 'you'; // whoever didn't make the bet owes the call
  const potAfterCall = pot + callAmount; // total pot once the call is made
  const equityNeeded = (callAmount / potAfterCall) * 100; // % equity required to break even on a call
  const ratio = pot / callAmount; // "pot-to-call" ratio, e.g. 3 means "3 to 1"

  return { caller, callAmount, pot, potAfterCall, equityNeeded, ratio };
}

// Shared text formatter used by both the live tool (renderHandUI) and the
// Saved Hands list (renderSavedHands), so a saved hand's pot odds read
// exactly the way they did at save time.
function formatPotOddsText(potOdds) {
  const ratioDecimals = Number.isInteger(potOdds.ratio) ? 0 : 1;
  const ratioText = `${potOdds.ratio.toFixed(ratioDecimals)} : 1`;
  const whoText = potOdds.caller === 'you' ? 'You' : 'Opponent';
  return `Pot Odds — ${whoText} facing ${ratioText}: call ${fmtMoney(potOdds.callAmount)} to win `
    + `${fmtMoney(potOdds.potAfterCall)} (needs ${potOdds.equityNeeded.toFixed(1)}% equity to break even)`;
}

// ---- Hand Breakdown state ----
let myHand = [null, null];
let boardCards = [null, null, null, null, null];
let opponentHand = [null, null];
let handStreets = emptyStreets();
let savedHands = []; // loaded live from Firestore, see subscribeToHands()
let unsubscribeHands = null;

function usedCardKeys() {
  const keys = new Set();
  ;[...myHand, ...boardCards, ...opponentHand].forEach(card => { if (card) keys.add(cardKey(card)); });
  return keys;
}

// Builds the <option> list for one card <select>, disabling any card
// that's already placed elsewhere (except the one currently selected here).
function buildCardOptionsHTML(currentKey, usedKeys) {
  let html = `<option value="">--</option>`;
  for (const card of FULL_DECK) {
    const key = cardKey(card);
    const disabled = usedKeys.has(key) && key !== currentKey ? 'disabled' : '';
    const selected = key === currentKey ? 'selected' : '';
    html += `<option value="${key}" ${disabled} ${selected}>${card.rank}${suitSymbol(card.suit)}</option>`;
  }
  return html;
}

// Renders one row of card slots (a <select> + the face card once chosen)
// into containerEl, wiring each select's change handler to onChangeAt.
function renderCardGroup(containerEl, cards, onChangeAt) {
  const usedKeys = usedCardKeys();
  containerEl.innerHTML = '';
  cards.forEach((card, i) => {
    const slot = document.createElement('div');
    slot.className = 'card-slot';
    const select = document.createElement('select');
    select.className = 'card-select';
    select.innerHTML = buildCardOptionsHTML(cardKey(card), usedKeys);
    select.addEventListener('change', (e) => {
      const val = e.target.value;
      onChangeAt(i, val ? parseCardKey(val) : null);
    });
    slot.appendChild(select);
    if (card) {
      const cardEl = document.createElement('div');
      cardEl.className = 'poker-card ' + (RED_SUITS.has(card.suit) ? 'suit-red' : 'suit-black');
      cardEl.innerHTML = `${card.rank}<span class="suit">${suitSymbol(card.suit)}</span>`;
      slot.appendChild(cardEl);
    }
    containerEl.appendChild(slot);
  });
}

function updateMyHandAt(i, card) { myHand[i] = card; renderHandUI(); }
function updateBoardAt(i, card) { boardCards[i] = card; renderHandUI(); }
function updateOpponentHandAt(i, card) { opponentHand[i] = card; renderHandUI(); }

function renderActionList(street) {
  const el = document.getElementById(`actions-${street}`);
  const actions = handStreets[street];
  if (!actions.length) {
    el.innerHTML = '<p class="empty-state">No action yet</p>';
    return;
  }
  el.innerHTML = '';
  const ul = document.createElement('ul');
  ul.className = 'action-list-items';
  actions.forEach((action, i) => {
    const li = document.createElement('li');
    li.className = 'action-row';
    const amountHTML = AMOUNT_ACTIONS.has(action.type) ? `<span class="action-amount">$${action.amount.toFixed(2)}</span>` : '';
    li.innerHTML = `
      <span class="action-player">${action.player === 'you' ? 'You' : 'Opponent'}</span>
      <span class="action-type">${action.type}</span>
      ${amountHTML}
      <button type="button" class="action-remove" data-street="${street}" data-index="${i}">×</button>
    `;
    ul.appendChild(li);
  });
  el.appendChild(ul);
  el.querySelectorAll('.action-remove').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const s = e.currentTarget.getAttribute('data-street');
      const idx = parseInt(e.currentTarget.getAttribute('data-index'), 10);
      handStreets[s].splice(idx, 1);
      renderHandUI();
    });
  });
}

function addAction(street, action) {
  handStreets[street].push({ id: `${Date.now()}-${Math.round(Math.random() * 1e6)}`, ...action });
  renderHandUI();
}

// Wire up each street's "Add" button + amount-field show/hide, once, on load.
STREETS.forEach(street => {
  const typeSelect = document.getElementById(`actionType-${street}`);
  const amountInput = document.getElementById(`actionAmount-${street}`);
  function syncAmountVisibility() {
    amountInput.style.display = AMOUNT_ACTIONS.has(typeSelect.value) ? '' : 'none';
  }
  typeSelect.addEventListener('change', syncAmountVisibility);
  syncAmountVisibility();

  document.querySelector(`.add-action-btn[data-street="${street}"]`).addEventListener('click', () => {
    const player = document.getElementById(`actionPlayer-${street}`).value;
    const type = typeSelect.value;
    const needsAmount = AMOUNT_ACTIONS.has(type);
    const amount = needsAmount ? (parseFloat(amountInput.value) || 0) : 0;
    addAction(street, { player, type, amount });
    amountInput.value = '';
  });
});

function handleRandomDeal() {
  const deck = shuffleDeck(buildDeck());
  myHand = deck.slice(0, 2);
  opponentHand = deck.slice(2, 4);
  boardCards = deck.slice(4, 9);
  renderHandUI();
}
function handleClearCards() {
  myHand = [null, null];
  boardCards = [null, null, null, null, null];
  opponentHand = [null, null];
  renderHandUI();
}
function handleResetAll() {
  handleClearCards();
  handStreets = emptyStreets();
  renderHandUI();
}

document.getElementById('randomDealBtn').addEventListener('click', handleRandomDeal);
document.getElementById('clearCardsBtn').addEventListener('click', handleClearCards);
document.getElementById('resetAllBtn').addEventListener('click', handleResetAll);
document.getElementById('saveHandBtn').addEventListener('click', saveCurrentHand);

// Works out the pot total and, once there's enough on the table to say
// something, a plain-English outcome line (who folded / who won showdown).
function computeOutcome() {
  const filledBoard = boardCards.filter(Boolean);
  const filledMyHand = myHand.filter(Boolean);
  const filledOpponentHand = opponentHand.filter(Boolean);

  const myResult = (filledMyHand.length === 2 && filledBoard.length >= 3)
    ? evaluatePokerHand([...filledMyHand, ...filledBoard]) : null;
  const opponentResult = (filledOpponentHand.length === 2 && filledBoard.length >= 3)
    ? evaluatePokerHand([...filledOpponentHand, ...filledBoard]) : null;

  const fold = findFold(handStreets);
  const pot = potFromStreets(handStreets);
  const potOdds = computePotOdds(handStreets, pot);

  let outcome = null;
  if (fold) {
    const winner = fold.player === 'you' ? 'Opponent' : 'You';
    const folder = fold.player === 'you' ? 'You' : 'Opponent';
    outcome = `${winner} win${winner === 'You' ? '' : 's'} — ${folder} folded on the ${STREET_LABELS[fold.street]}.`;
  } else if (myResult && opponentResult) {
    const winner = compareHands(myResult, opponentResult);
    if (winner === 'tie') {
      outcome = `Split pot — both hold ${myResult} (kickers not compared).`;
    } else {
      const winnerLabel = winner === 'you' ? 'You win' : 'Opponent wins';
      const winnerHand = winner === 'you' ? myResult : opponentResult;
      const loserHand = winner === 'you' ? opponentResult : myResult;
      outcome = `${winnerLabel} — ${winnerHand} beats ${loserHand}.`;
    }
  } else if (myResult) {
    outcome = `Your hand: ${myResult}. Opponent cards unknown — no showdown comparison.`;
  }
  return { pot, outcome, potOdds };
}

// Rebuilds every dynamic piece of the Hand Breakdown tab from current state.
function renderHandUI() {
  renderCardGroup(document.getElementById('myHandGroup'), myHand, updateMyHandAt);
  renderCardGroup(document.getElementById('flopGroup'), boardCards.slice(0, 3), (i, c) => updateBoardAt(i, c));
  renderCardGroup(document.getElementById('turnGroup'), boardCards.slice(3, 4), (i, c) => updateBoardAt(3 + i, c));
  renderCardGroup(document.getElementById('riverGroup'), boardCards.slice(4, 5), (i, c) => updateBoardAt(4 + i, c));
  renderCardGroup(document.getElementById('opponentHandGroup'), opponentHand, updateOpponentHandAt);
  STREETS.forEach(renderActionList);

  const { pot, outcome, potOdds } = computeOutcome();
  document.getElementById('potSummary').textContent = `Pot: ${fmtMoney(pot)}`;
  const potOddsEl = document.getElementById('potOdds');
  if (potOdds) {
    potOddsEl.textContent = formatPotOddsText(potOdds);
    potOddsEl.style.display = '';
  } else {
    potOddsEl.style.display = 'none';
  }
  const resultEl = document.getElementById('handResult');
  if (outcome) {
    resultEl.textContent = outcome;
    resultEl.style.display = '';
  } else {
    resultEl.style.display = 'none';
  }
}

// ---- Save / load hands (Firestore, same per-user pattern as sessions) ----
async function saveCurrentHand() {
  const user = auth.currentUser;
  if (!user) return;
  const { pot, outcome, potOdds } = computeOutcome();
  const saveBtn = document.getElementById('saveHandBtn');
  try {
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving…';
    await addDoc(collection(db, 'hands'), {
      userId: user.uid,
      myHand,
      boardCards,
      opponentHand,
      streets: handStreets,
      pot,
      outcome: outcome || null,
      potOdds: potOdds || null,         // snapshot of the pot odds at save time (see formatPotOddsText)
      date: new Date().toISOString(),   // used for client-side sorting of the saved-hands list
      createdAt: serverTimestamp()
    });
    // No manual re-render needed — the onSnapshot listener in
    // subscribeToHands() below picks up the new doc automatically.
  } catch (err) {
    console.error(err);
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = 'Save Hand';
  }
}

function loadHand(hand) {
  myHand = hand.myHand || [null, null];
  boardCards = hand.boardCards || [null, null, null, null, null];
  opponentHand = hand.opponentHand || [null, null];
  handStreets = hand.streets || emptyStreets();
  renderHandUI();
  switchTab('hand');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function staticCardsHTML(cards) {
  const filled = (cards || []).filter(Boolean);
  if (!filled.length) return '<span class="empty-state">—</span>';
  return filled
    .map(c => `<span class="mini-card ${RED_SUITS.has(c.suit) ? 'suit-red' : 'suit-black'}">${c.rank}${suitSymbol(c.suit)}</span>`)
    .join('');
}

// Rebuilds the "Saved Hands" list from scratch every time the data changes,
// same approach as renderSessions() in sessions.js.
function renderSavedHands() {
  const el = document.getElementById('savedHandsList');
  if (!savedHands.length) {
    el.innerHTML = '<div class="empty-state">No saved hands yet.</div>';
    return;
  }
  el.innerHTML = '';
  for (const hand of savedHands) {
    const row = document.createElement('div');
    row.className = 'saved-hand-row';
    const dateDisplay = hand.date ? new Date(hand.date).toLocaleString() : '';
    row.innerHTML = `
      <div class="saved-hand-main">
        <div class="static-cards">${staticCardsHTML(hand.myHand)}</div>
        <span class="saved-hand-date">${dateDisplay}</span>
      </div>
      <div class="saved-hand-board static-cards">${staticCardsHTML(hand.boardCards)}</div>
      <div class="saved-hand-outcome">${hand.outcome || 'Hand in progress'}</div>
      <div class="saved-hand-pot">Pot: ${fmtMoney(hand.pot || 0)}</div>
      ${hand.potOdds ? `<div class="saved-hand-pot-odds">${formatPotOddsText(hand.potOdds)}</div>` : ''}
      <div class="saved-hand-actions">
        <button type="button" class="load-hand-btn" data-id="${hand.id}">Load</button>
        <button type="button" class="del-hand-btn" data-id="${hand.id}">Delete</button>
      </div>
    `;
    el.appendChild(row);
  }
  el.querySelectorAll('.load-hand-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const id = e.currentTarget.getAttribute('data-id');
      const hand = savedHands.find(h => h.id === id);
      if (hand) loadHand(hand);
    });
  });
  el.querySelectorAll('.del-hand-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      const id = e.currentTarget.getAttribute('data-id');
      try {
        await deleteDoc(doc(db, 'hands', id));
        // Deletion re-renders automatically via the onSnapshot listener below.
      } catch (err) {
        console.error(err);
      }
    });
  });
}

// Live Firestore listener for this user's saved hands. Deliberately queries
// by userId only (no orderBy) so it doesn't need its own composite index —
// the small per-user result set is sorted client-side by date instead.
export function subscribeToHands(uid) {
  if (unsubscribeHands) unsubscribeHands();
  const q = query(collection(db, 'hands'), where('userId', '==', uid));
  unsubscribeHands = onSnapshot(q, (snap) => {
    savedHands = [];
    snap.forEach(d => savedHands.push({ id: d.id, ...d.data() }));
    savedHands.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    renderSavedHands();
  }, (err) => {
    console.error(err);
  });
}

export function stopHandsListener() {
  if (unsubscribeHands) { unsubscribeHands(); unsubscribeHands = null; }
}

// Initial paint of the Hand Breakdown tab (empty card selects, "No action
// yet", $0.00 pot) so it looks right even before any sign-in/data arrives.
renderHandUI();
