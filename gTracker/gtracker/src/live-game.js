/* ============================================================
   LIVE GAME
   Tracks an in-person cash game by chip denomination rather than
   free-typed dollar amounts, so the end-of-night count can be
   checked two independent ways:
     1) Dollar check — total cash-outs should equal total buy-ins.
        If not, the *bookkeeping* has an error somewhere.
     2) Chip check — every chip bought in should come back out at
        cash-out. If the dollar check passes but chips are still
        unaccounted for (or vice versa), a chip is physically
        missing rather than a number being mistyped.

   Data model (Firestore):
     games/{gameId}: { userId, status: 'active'|'completed', chipSet,
       players: [{ id, name, active, transactions: [
         { type: 'buyin'|'rebuy'|'cashout', amount, chips: [{color,count}], at }
       ] }], createdAt, completedAt }
     chipPresets/{presetId}: { userId, name, chipSet, createdAt }
   Both collections follow the same per-user ownership pattern as
   `sessions` and `hands` — see claude/firebase-setup.md.

   One game doc holds the whole game (players + every transaction) and
   is updated with plain updateDoc() writes of the full `players` array;
   at this scale (a handful of players, a live listener already open)
   that's simpler than a transactions subcollection and still gives
   every device watching this game a real-time view via onSnapshot.
   ============================================================ */
import { auth, db, collection, addDoc, updateDoc, deleteDoc, doc, query, where, onSnapshot, serverTimestamp } from './firebase.js';
import { fmtMoney } from './helpers.js';

const newGamePanel = document.getElementById('newGamePanel');
const chipPresetBar = document.getElementById('chipPresetBar');
const chipSetEditor = document.getElementById('chipSetEditor');
const addDenominationBtn = document.getElementById('addDenominationBtn');
const presetNameInput = document.getElementById('presetNameInput');
const savePresetBtn = document.getElementById('savePresetBtn');
const startGameBtn = document.getElementById('startGameBtn');
const startGameError = document.getElementById('startGameError');
const activeGamePanel = document.getElementById('activeGamePanel');
const gameTotalBuyIns = document.getElementById('gameTotalBuyIns');
const gameTotalCashedOut = document.getElementById('gameTotalCashedOut');
const gameOnTable = document.getElementById('gameOnTable');
const chipsInPlay = document.getElementById('chipsInPlay');
const playerList = document.getElementById('playerList');
const newPlayerName = document.getElementById('newPlayerName');
const addPlayerBtn = document.getElementById('addPlayerBtn');
const endGameBtn = document.getElementById('endGameBtn');
const endGameWarning = document.getElementById('endGameWarning');
const reconcilePanel = document.getElementById('reconcilePanel');
const gameHistoryList = document.getElementById('gameHistoryList');

// Chip counter dialog (shared by Buy-in, Rebuy and Cash Out)
const chipDialog = document.getElementById('chipDialog');
const chipDialogTitle = document.getElementById('chipDialogTitle');
const chipDialogRows = document.getElementById('chipDialogRows');
const chipDialogTotal = document.getElementById('chipDialogTotal');
const chipDialogError = document.getElementById('chipDialogError');
const chipDialogCancel = document.getElementById('chipDialogCancel');
const chipDialogConfirm = document.getElementById('chipDialogConfirm');
const chipDialogApplyAllRow = document.getElementById('chipDialogApplyAllRow');
const chipDialogApplyAll = document.getElementById('chipDialogApplyAll');
const chipDialogApplyAllLabel = document.getElementById('chipDialogApplyAllLabel');

const DEFAULT_CHIP_SET = [
  { color: 'White', hex: '#f5f5f0', value: 1 },
  { color: 'Red', hex: '#d1453a', value: 5 },
  { color: 'Green', hex: '#3f9142', value: 25 },
  { color: 'Black', hex: '#2b2b2b', value: 100 },
];

let unsubscribeGames = null;
let unsubscribeChipPresets = null;
let activeGame = null;        // the one in-progress game doc ({id, ...data}), or null
let completedGamesList = [];  // this user's finished games, newest first
let chipPresetsList = [];     // this user's saved chip-set presets ({id, name, chipSet})
let chipSetDraft = DEFAULT_CHIP_SET.map(d => ({ ...d })); // editable denominations for "Start a Live Game"

// ---- Chip-set editor (used in the "Start a Live Game" panel) ----
function renderChipSetEditor() {
  chipSetEditor.innerHTML = '';
  chipSetDraft.forEach((denom, i) => {
    const row = document.createElement('div');
    row.className = 'chip-set-row';
    row.innerHTML = `
      <input type="color" value="${denom.hex}" data-i="${i}" data-field="hex" title="Chip color" />
      <input type="text" value="${denom.color}" placeholder="Color name" data-i="${i}" data-field="color" />
      <input type="number" value="${denom.value}" min="0" step="0.01" placeholder="$ value" data-i="${i}" data-field="value" />
      <button type="button" class="remove-denom" data-i="${i}" title="Remove denomination">✕</button>
    `;
    chipSetEditor.appendChild(row);
  });
  chipSetEditor.querySelectorAll('input').forEach(input => {
    input.addEventListener('input', (e) => {
      const i = parseInt(e.target.getAttribute('data-i'), 10);
      const field = e.target.getAttribute('data-field');
      chipSetDraft[i][field] = field === 'value' ? (parseFloat(e.target.value) || 0) : e.target.value;
    });
  });
  chipSetEditor.querySelectorAll('.remove-denom').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const i = parseInt(e.currentTarget.getAttribute('data-i'), 10);
      chipSetDraft.splice(i, 1);
      renderChipSetEditor();
    });
  });
}
addDenominationBtn.addEventListener('click', () => {
  chipSetDraft.push({ color: '', hex: '#888888', value: 0 });
  renderChipSetEditor();
});
renderChipSetEditor(); // initial paint, before any sign-in/data arrives

// Strips blank rows and coerces types; used before both starting a game
// and saving a preset, so both get the same validated shape.
function cleanChipSet(draft) {
  return draft
    .map(d => ({ color: (d.color || '').trim(), hex: d.hex || '#888888', value: parseFloat(d.value) || 0 }))
    .filter(d => d.color && d.value > 0);
}

// ---- Saved chip-set presets ("if it's a game you play at often") ----
// Stored in Firestore (not just localStorage) so a preset saved on one
// device shows up on another, the same as sessions/hands.
export function subscribeToChipPresets(uid) {
  if (unsubscribeChipPresets) unsubscribeChipPresets();
  const q = query(collection(db, 'chipPresets'), where('userId', '==', uid));
  unsubscribeChipPresets = onSnapshot(q, (snap) => {
    chipPresetsList = [];
    snap.forEach(d => chipPresetsList.push({ id: d.id, ...d.data() }));
    chipPresetsList.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    renderChipPresetBar();
  }, (err) => console.error(err));
}

export function stopChipPresetsListener() {
  if (unsubscribeChipPresets) { unsubscribeChipPresets(); unsubscribeChipPresets = null; }
}

function renderChipPresetBar() {
  if (!chipPresetsList.length) {
    chipPresetBar.innerHTML = '';
    return;
  }
  chipPresetBar.innerHTML = '';
  chipPresetsList.forEach(preset => {
    const pill = document.createElement('span');
    pill.className = 'chip-preset-pill';
    pill.innerHTML = `<span class="preset-name">${preset.name}</span><button type="button" class="del-preset" data-id="${preset.id}" title="Delete this saved chip set">✕</button>`;
    pill.querySelector('.preset-name').addEventListener('click', () => {
      chipSetDraft = (preset.chipSet || []).map(d => ({ ...d }));
      if (!chipSetDraft.length) chipSetDraft = DEFAULT_CHIP_SET.map(d => ({ ...d }));
      renderChipSetEditor();
    });
    pill.querySelector('.del-preset').addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await deleteDoc(doc(db, 'chipPresets', preset.id));
      } catch (err) { console.error(err); }
    });
    chipPresetBar.appendChild(pill);
  });
}

savePresetBtn.addEventListener('click', async () => {
  startGameError.textContent = '';
  const user = auth.currentUser;
  if (!user) return;
  const name = presetNameInput.value.trim();
  const cleanSet = cleanChipSet(chipSetDraft);
  if (!name) { startGameError.textContent = 'Name this chip set before saving it.'; return; }
  if (!cleanSet.length) { startGameError.textContent = 'Add at least one chip denomination with a name and a value greater than $0.'; return; }
  try {
    savePresetBtn.disabled = true;
    savePresetBtn.textContent = 'Saving…';
    await addDoc(collection(db, 'chipPresets'), {
      userId: user.uid,
      name,
      chipSet: cleanSet,
      createdAt: serverTimestamp(),
    });
    presetNameInput.value = '';
    // The new pill appears automatically via the onSnapshot listener above.
  } catch (err) {
    startGameError.textContent = 'Could not save chip set. Try again.';
    console.error(err);
  } finally {
    savePresetBtn.disabled = false;
    savePresetBtn.textContent = 'Save chip set';
  }
});

// ---- Start a new game ----
startGameBtn.addEventListener('click', async () => {
  startGameError.textContent = '';
  const user = auth.currentUser;
  if (!user) return;
  const cleanSet = cleanChipSet(chipSetDraft);
  if (!cleanSet.length) {
    startGameError.textContent = 'Add at least one chip denomination with a name and a value greater than $0.';
    return;
  }
  try {
    startGameBtn.disabled = true;
    startGameBtn.textContent = 'Starting…';
    await addDoc(collection(db, 'games'), {
      userId: user.uid,
      status: 'active',
      chipSet: cleanSet,
      players: [],
      createdAt: serverTimestamp(),
      completedAt: null,
    });
    // subscribeToGames() below will see the new active game and switch panels automatically.
  } catch (err) {
    startGameError.textContent = 'Could not start game. Try again.';
    console.error(err);
  } finally {
    startGameBtn.disabled = false;
    startGameBtn.textContent = 'Start Game';
  }
});

// ---- Live listener: this user's active game + completed history ----
// Deliberately queries by userId only (no orderBy), same reasoning as
// subscribeToHands() in hand-breakdown.js — avoids needing a composite
// index, and a single user's game count is small enough to sort client-side.
export function subscribeToGames(uid) {
  if (unsubscribeGames) unsubscribeGames();
  const q = query(collection(db, 'games'), where('userId', '==', uid));
  unsubscribeGames = onSnapshot(q, (snap) => {
    const all = [];
    snap.forEach(d => all.push({ id: d.id, ...d.data() }));
    activeGame = all.find(g => g.status === 'active') || null;
    completedGamesList = all.filter(g => g.status === 'completed');
    completedGamesList.sort((a, b) => {
      const at = a.completedAt && a.completedAt.toMillis ? a.completedAt.toMillis() : 0;
      const bt = b.completedAt && b.completedAt.toMillis ? b.completedAt.toMillis() : 0;
      return bt - at;
    });
    renderGamesTab();
  }, (err) => console.error(err));
}

export function stopGamesListener() {
  if (unsubscribeGames) { unsubscribeGames(); unsubscribeGames = null; }
}

function renderGamesTab() {
  const hasActive = !!activeGame;
  newGamePanel.style.display = hasActive ? 'none' : 'block';
  activeGamePanel.style.display = hasActive ? 'block' : 'none';
  if (hasActive) {
    renderActiveGame(activeGame);
    reconcilePanel.style.display = 'none'; // hide any previous reconciliation once a new game is active
  }
  renderGameHistory(completedGamesList);
}

// ---- Totals (computed client-side from the raw transactions, same
// "recompute on every render" approach as renderStats() in sessions.js) ----
function playerTotals(player) {
  let totalIn = 0, totalOut = 0;
  (player.transactions || []).forEach(t => {
    if (t.type === 'buyin' || t.type === 'rebuy') totalIn += t.amount;
    if (t.type === 'cashout') totalOut += t.amount;
  });
  return { totalIn, totalOut, net: totalOut - totalIn };
}

function gameTotals(game) {
  let totalBuyIns = 0, totalCashedOut = 0;
  (game.players || []).forEach(p => {
    const { totalIn, totalOut } = playerTotals(p);
    totalBuyIns += totalIn;
    totalCashedOut += totalOut;
  });
  return { totalBuyIns, totalCashedOut, onTable: totalBuyIns - totalCashedOut };
}

// Chips currently on the table, by color: every buy-in/rebuy chip adds,
// every cash-out chip subtracts. Tracked independently of the dollar
// totals above — this is the number that catches a physically missing
// (or extra) chip even when the dollar math happens to balance.
function chipsInPlayByColor(game) {
  const totals = {};
  (game.players || []).forEach(p => {
    (p.transactions || []).forEach(t => {
      const sign = t.type === 'cashout' ? -1 : 1;
      (t.chips || []).forEach(c => {
        totals[c.color] = (totals[c.color] || 0) + sign * c.count;
      });
    });
  });
  return totals;
}

function renderActiveGame(game) {
  const totals = gameTotals(game);
  gameTotalBuyIns.textContent = fmtMoney(totals.totalBuyIns);
  gameTotalCashedOut.textContent = fmtMoney(totals.totalCashedOut);
  gameOnTable.textContent = fmtMoney(totals.onTable);

  const byColor = chipsInPlayByColor(game);
  chipsInPlay.innerHTML = (game.chipSet || []).map(d => {
    const count = byColor[d.color] || 0;
    return `<span class="chip-pill"><span class="swatch" style="background:${d.hex}"></span>${count} × ${d.color} ($${d.value})</span>`;
  }).join('');

  playerList.innerHTML = '';
  if (!game.players.length) {
    playerList.innerHTML = '<div class="empty-state">No players yet — add one below.</div>';
  }
  game.players.forEach(p => {
    const { totalIn, net } = playerTotals(p);
    const cashedOut = p.active === false;
    const row = document.createElement('div');
    row.className = 'player-row' + (cashedOut ? ' cashed-out' : '');
    row.innerHTML = `
      <div class="player-meta">
        <div class="player-name">${p.name}</div>
        <div class="player-sub">Buy-in: ${fmtMoney(totalIn)}${cashedOut ? ' · Cashed out' : ''}</div>
      </div>
      <div class="player-net ${net > 0 ? 'win-val' : net < 0 ? 'loss-val' : ''}">${cashedOut ? fmtMoney(net) : '—'}</div>
      <div class="player-actions">
        ${cashedOut ? '' : `<button type="button" class="buyin-btn" data-id="${p.id}">${totalIn > 0 ? 'Rebuy' : 'Buy-in'}</button>`}
        ${cashedOut ? '' : `<button type="button" class="cashout-btn" data-id="${p.id}">Cash Out</button>`}
      </div>
    `;
    playerList.appendChild(row);
  });
  playerList.querySelectorAll('.buyin-btn').forEach(btn => {
    btn.addEventListener('click', (e) => openBuyInDialog(e.currentTarget.getAttribute('data-id')));
  });
  playerList.querySelectorAll('.cashout-btn').forEach(btn => {
    btn.addEventListener('click', (e) => openCashOutDialog(e.currentTarget.getAttribute('data-id')));
  });
}

addPlayerBtn.addEventListener('click', async () => {
  const name = newPlayerName.value.trim();
  if (!name || !activeGame) return;
  const newPlayer = { id: `p-${Date.now()}-${Math.round(Math.random() * 1e6)}`, name, active: true, transactions: [] };
  const updatedPlayers = [...activeGame.players, newPlayer];
  try {
    await updateDoc(doc(db, 'games', activeGame.id), { players: updatedPlayers });
    newPlayerName.value = '';
  } catch (err) {
    console.error(err);
  }
});
newPlayerName.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') addPlayerBtn.click();
});

// ---- Shared chip-counting dialog (Buy-in, Rebuy, Cash Out) ----
// A single <dialog>, repopulated on each open — see the three call sites
// below rather than three near-identical dialogs.
let chipDialogContext = null; // { minAmount, getResult, onConfirm } for whichever action is open

// applyAllLabel: when set, shows an "apply to all" checkbox with that text;
// whether it was ticked comes back to onConfirm as `applyToAll`.
// initialChips: optional [{color,count}] to pre-fill the steppers with.
function openChipDialog({ title, chipSet, confirmLabel, minAmount = 0, applyAllLabel = null, initialChips = null, onConfirm }) {
  chipDialogTitle.textContent = title;
  chipDialogError.textContent = '';
  chipDialogConfirm.textContent = confirmLabel || 'Confirm';
  const counts = chipSet.map(d => {
    const match = (initialChips || []).find(c => c.color === d.color);
    return match ? match.count : 0;
  });
  chipDialogApplyAll.checked = false;
  chipDialogApplyAllRow.hidden = !applyAllLabel;
  chipDialogApplyAllLabel.textContent = applyAllLabel || '';

  function renderRows() {
    chipDialogRows.innerHTML = '';
    let total = 0;
    chipSet.forEach((d, i) => {
      total += counts[i] * d.value;
      const row = document.createElement('div');
      row.className = 'chip-dialog-row';
      row.innerHTML = `
        <span class="swatch" style="background:${d.hex}"></span>
        <span class="denom-label">${d.color} ($${d.value})</span>
        <span class="stepper">
          <button type="button" class="step-down" data-i="${i}">−</button>
          <input type="number" min="0" step="1" value="${counts[i]}" data-i="${i}" />
          <button type="button" class="step-up" data-i="${i}">+</button>
        </span>
        <span class="row-subtotal">${fmtMoney(counts[i] * d.value)}</span>
      `;
      chipDialogRows.appendChild(row);
    });
    chipDialogTotal.textContent = fmtMoney(total);
    chipDialogRows.querySelectorAll('.step-down').forEach(b => b.addEventListener('click', (e) => {
      const i = parseInt(e.currentTarget.getAttribute('data-i'), 10);
      counts[i] = Math.max(0, counts[i] - 1);
      renderRows();
    }));
    chipDialogRows.querySelectorAll('.step-up').forEach(b => b.addEventListener('click', (e) => {
      const i = parseInt(e.currentTarget.getAttribute('data-i'), 10);
      counts[i] = counts[i] + 1;
      renderRows();
    }));
    chipDialogRows.querySelectorAll('input[type="number"]').forEach(inp => inp.addEventListener('input', (e) => {
      const i = parseInt(e.currentTarget.getAttribute('data-i'), 10);
      counts[i] = Math.max(0, parseInt(e.currentTarget.value, 10) || 0);
      renderRows();
    }));
  }
  renderRows();

  chipDialogContext = {
    minAmount,
    getResult: () => {
      const total = chipSet.reduce((sum, d, i) => sum + counts[i] * d.value, 0);
      const chips = chipSet.map((d, i) => ({ color: d.color, count: counts[i] })).filter(c => c.count > 0);
      return { chips, amount: total, applyToAll: !chipDialogApplyAllRow.hidden && chipDialogApplyAll.checked };
    },
    onConfirm,
  };
  chipDialog.showModal();
}

chipDialogCancel.addEventListener('click', () => {
  chipDialogError.textContent = '';
  chipDialog.close();
});
chipDialogConfirm.addEventListener('click', async () => {
  if (!chipDialogContext) { chipDialog.close(); return; }
  const result = chipDialogContext.getResult();
  if (result.amount < chipDialogContext.minAmount) {
    chipDialogError.textContent = `Enter at least ${fmtMoney(chipDialogContext.minAmount)} in chips.`;
    return;
  }
  chipDialogError.textContent = '';
  await chipDialogContext.onConfirm(result);
  chipDialog.close();
});

function openBuyInDialog(playerId) {
  if (!activeGame) return;
  const player = activeGame.players.find(p => p.id === playerId);
  if (!player) return;
  const hasBoughtIn = (p) => (p.transactions || []).some(t => t.type === 'buyin' || t.type === 'rebuy');
  const isFirst = !hasBoughtIn(player);

  // "Apply to all": on a first buy-in, offer to give the same chip stack to
  // every other active player who hasn't bought in yet, so a standard
  // buy-in only has to be counted once.
  const othersWithoutBuyIn = isFirst
    ? activeGame.players.filter(p => p.id !== playerId && p.active !== false && !hasBoughtIn(p))
    : [];
  const applyAllLabel = othersWithoutBuyIn.length
    ? `Apply to all players without a buy-in (${othersWithoutBuyIn.length} more: ${othersWithoutBuyIn.map(p => p.name).join(', ')})`
    : null;

  // Pre-fill a first buy-in with the most recent first buy-in at this game,
  // so a player who joins late usually just needs "Confirm".
  let initialChips = null;
  if (isFirst) {
    let latest = null;
    activeGame.players.forEach(p => (p.transactions || []).forEach(t => {
      if (t.type === 'buyin' && (!latest || t.at > latest.at)) latest = t;
    }));
    if (latest) initialChips = latest.chips;
  }

  openChipDialog({
    title: `${isFirst ? 'Buy-in' : 'Rebuy'} — ${player.name}`,
    chipSet: activeGame.chipSet,
    confirmLabel: isFirst ? 'Confirm Buy-in' : 'Confirm Rebuy',
    minAmount: 0.01, // a buy-in of $0 doesn't mean anything — require at least one chip
    applyAllLabel,
    initialChips,
    onConfirm: async ({ chips, amount, applyToAll }) => {
      const at = new Date().toISOString();
      const targetIds = new Set([playerId]);
      if (applyToAll) othersWithoutBuyIn.forEach(p => targetIds.add(p.id));
      const updatedPlayers = activeGame.players.map(p => targetIds.has(p.id)
        ? { ...p, transactions: [...(p.transactions || []), { type: isFirst ? 'buyin' : 'rebuy', amount, chips: chips.map(c => ({ ...c })), at }] }
        : p);
      try {
        await updateDoc(doc(db, 'games', activeGame.id), { players: updatedPlayers });
      } catch (err) { console.error(err); }
    },
  });
}

function openCashOutDialog(playerId) {
  if (!activeGame) return;
  const player = activeGame.players.find(p => p.id === playerId);
  if (!player) return;
  openChipDialog({
    title: `Cash Out — ${player.name}`,
    chipSet: activeGame.chipSet,
    confirmLabel: 'Confirm Cash-out',
    minAmount: 0, // $0 is valid — a player who busted out has nothing to cash
    onConfirm: async ({ chips, amount }) => {
      const tx = { type: 'cashout', amount, chips, at: new Date().toISOString() };
      const updatedPlayers = activeGame.players.map(p => p.id === playerId
        ? { ...p, active: false, transactions: [...(p.transactions || []), tx] }
        : p);
      try {
        await updateDoc(doc(db, 'games', activeGame.id), { players: updatedPlayers });
      } catch (err) { console.error(err); }
    },
  });
}

// ---- End game + reconciliation ----
endGameBtn.addEventListener('click', async () => {
  endGameWarning.textContent = '';
  if (!activeGame) return;
  const stillIn = activeGame.players.filter(p => p.active !== false);
  if (stillIn.length) {
    endGameWarning.textContent = `${stillIn.length} player(s) haven't cashed out yet: ${stillIn.map(p => p.name).join(', ')}. Cash everyone out before ending the game.`;
    return;
  }
  try {
    endGameBtn.disabled = true;
    await updateDoc(doc(db, 'games', activeGame.id), {
      status: 'completed',
      completedAt: serverTimestamp(),
    });
    // Show the reconciliation immediately using what we just wrote, rather
    // than waiting on the round-trip snapshot update.
    renderReconciliation({ ...activeGame, status: 'completed' });
  } catch (err) {
    endGameWarning.textContent = 'Could not end game. Try again.';
    console.error(err);
  } finally {
    endGameBtn.disabled = false;
  }
});

// Minimal-transfer settle-up: nets every player's buy-ins vs. cash-out,
// then greedily matches the biggest debtor against the biggest creditor
// until everyone's at $0 — fewer Venmo transfers than "everyone pays the
// house, the house pays everyone."
function settleUp(players) {
  const nets = (players || []).map(p => ({ name: p.name, net: playerTotals(p).net }));
  const creditors = nets.filter(p => p.net > 0.005).map(p => ({ ...p })).sort((a, b) => b.net - a.net);
  const debtors = nets.filter(p => p.net < -0.005).map(p => ({ name: p.name, net: -p.net })).sort((a, b) => b.net - a.net);
  const transfers = [];
  let ci = 0, di = 0;
  while (ci < creditors.length && di < debtors.length) {
    const amount = Math.min(creditors[ci].net, debtors[di].net);
    transfers.push({ from: debtors[di].name, to: creditors[ci].name, amount });
    creditors[ci].net -= amount;
    debtors[di].net -= amount;
    if (creditors[ci].net < 0.005) ci++;
    if (debtors[di].net < 0.005) di++;
  }
  return transfers;
}

// Renders the dollar check, the chip check, and a settle-up list for one
// game — used both right after ending the active game and when a past
// game is clicked in the history list below.
function renderReconciliation(game) {
  const totals = gameTotals(game);
  const diff = totals.totalBuyIns - totals.totalCashedOut;
  const balanced = Math.abs(diff) < 0.005;

  const chipDiff = chipsInPlayByColor(game); // should be 0 for every color once everyone's cashed out
  const chipDiffEntries = Object.entries(chipDiff).filter(([, v]) => v !== 0);

  const settle = settleUp(game.players);

  reconcilePanel.style.display = 'block';
  reconcilePanel.innerHTML = `
    <h2>Reconciliation</h2>
    <div class="reconcile-status ${balanced ? 'balanced' : 'off'}">
      ${balanced
        ? '✓ Balanced — every dollar is accounted for.'
        : `⚠ Off by ${fmtMoney(Math.abs(diff))} — ${diff > 0 ? 'less was cashed out than bought in' : 'more was cashed out than bought in'}. Recount the chips.`}
    </div>
    <div class="reconcile-grid">
      <div class="stat-card"><div class="val">${fmtMoney(totals.totalBuyIns)}</div><div class="lbl">Total Buy-ins</div></div>
      <div class="stat-card"><div class="val">${fmtMoney(totals.totalCashedOut)}</div><div class="lbl">Total Cash-outs</div></div>
      <div class="stat-card"><div class="val ${balanced ? '' : 'loss-val'}">${fmtMoney(diff)}</div><div class="lbl">Difference</div></div>
    </div>
    ${chipDiffEntries.length ? `
      <div class="reconcile-section-label">Chip count check — chips still unaccounted for</div>
      <div class="chips-in-play">${chipDiffEntries.map(([color, v]) => `<span class="chip-pill">${color}: ${v > 0 ? '+' : ''}${v}</span>`).join('')}</div>
    ` : ''}
    <div class="reconcile-section-label">Settle Up</div>
    <div class="settle-list">
      ${settle.length ? settle.map(s => `<div class="settle-row"><span>${s.from} → ${s.to}</span><span>${fmtMoney(s.amount)}</span></div>`).join('') : '<div class="empty-state">Nothing to settle.</div>'}
    </div>
  `;
}

function renderGameHistory(games) {
  if (!games.length) {
    gameHistoryList.innerHTML = '<div class="empty-state">No completed games yet.</div>';
    return;
  }
  gameHistoryList.innerHTML = '';
  games.forEach(g => {
    const totals = gameTotals(g);
    const dateDisplay = (g.completedAt && g.completedAt.toDate)
      ? g.completedAt.toDate().toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
      : '';
    const diff = totals.totalBuyIns - totals.totalCashedOut;
    const balanced = Math.abs(diff) < 0.005;
    const row = document.createElement('div');
    row.className = 'game-history-row';
    row.innerHTML = `
      <div class="meta">
        <div class="top">${(g.players || []).length} players · ${fmtMoney(totals.totalBuyIns)} on the table</div>
        <div class="bottom">${dateDisplay}${balanced ? ' · Balanced' : ` · Off by ${fmtMoney(Math.abs(diff))}`}</div>
      </div>
      <span class="${balanced ? 'win-val' : 'loss-val'}">${balanced ? '✓' : '⚠'}</span>
    `;
    row.addEventListener('click', () => {
      renderReconciliation(g);
      reconcilePanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    gameHistoryList.appendChild(row);
  });
}
