(async () => {

'use strict';

const setupDefaults = {
  names: ['Boasts A. Lot', 'Loves D. Tin'],
  referee: 'Knows O. Rules',
  video_ref: 'Gone Z. Sleep',
  breakSeconds: 120,
};

const reasons = {
  normal: 'Normal', winner: 'Winner', stroke: 'Stroke', no_let: 'No let', unforced_error: 'Error (unforced)',
};
const penalties = {
  conduct_stroke: 'Conduct stroke', conduct_game: 'Conduct game', conduct_match: 'Conduct match',
};
const undoable = new Set(['point', 'let', ...Object.keys(penalties)]);
const alternate = side => side === 'right' ? 'left' : 'right';
const id = () => globalThis.crypto.randomUUID?.()
  ?? Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');

function append(events, entries, time) {
  const result = [...events];
  for (const entry of entries) {
    const event = {
      schema_version: 2,
      match_id: result[0]?.match_id ?? entry.match_id,
      event_id: entry.event_id ?? id(),
      sequence: result.length + 1,
      occurred_at: time,
      ...entry,
    };
    result.push(event);
    if (event.event_type !== 'match_started') {
      const snapshot = scoreSnapshot(result);
      event.score_after = snapshot.points;
      event.score_game_number = snapshot.gameNumber;
    }
  }
  return result;
}

function createMatch({
  names, colors, referee, video_ref, bestOf = 5, openingSide = null, breakSeconds = setupDefaults.breakSeconds, mode = 'quick',
}, time = new Date().toISOString()) {
  const players = names.map((name, index) => ({
    id: id(), name: name.trim() || setupDefaults.names[index], color: colors[index],
    side: index === 0 ? 'left' : 'right', label: index === 0 ? 'A' : 'B',
  }));
  if (players.length !== 2 || players.some(player => !player.name) || ![3, 5].includes(bestOf) || ![0, 1, null].includes(openingSide)) {
    throw new Error('Check the player names, match format, and service toss.');
  }
  if (!Number.isSafeInteger(breakSeconds * 1000) || !Number.isInteger(breakSeconds) || breakSeconds < 0) {
    throw new Error('Enter a valid break duration.');
  }
  const server_id = players[openingSide]?.id ?? null;
  return append([], [
    {
      event_type: 'match_started', match_id: id(), players, best_of: bestOf, server_id, mode, break_seconds: breakSeconds,
      referee: referee?.trim() || setupDefaults.referee,
      video_ref: video_ref?.trim() || setupDefaults.video_ref,
    },
    { event_type: 'game_started', game_number: 1, server_id, service_side: server_id ? 'right' : null },
  ], time);
}

function replay(events) {
  const ordered = [...events].sort((a, b) => a.sequence - b.sequence);
  const first = ordered[0];
  const undone = new Set(ordered.filter(event => event.event_type === 'undo')
    .flatMap(event => [event.target_event_id, ...event.invalidated_event_ids]));
  const state = {
    id: first.match_id, startedAt: first.occurred_at, finishedAt: null, gameStartedAt: null, players: first.players.map((player, index) => ({ ...player, label: player.label ?? (index === 0 ? 'A' : 'B') })), bestOf: first.best_of,
    referee: first.referee, video_ref: first.video_ref,
    breakSeconds: first.break_seconds ?? setupDefaults.breakSeconds,
    mode: first.mode, status: 'active', gameNumber: 1, server: first.server_id, points: [0, 0],
    serviceSide: 'right', nextServiceSide: 'right', games: [], rallies: 0, wins: [0, 0], winner: null, finishMethod: null, undone, target: null,
  };
  for (const event of ordered) {
    if (undone.has(event.event_id)) continue;
    switch (event.event_type) {
      case 'game_started':
        state.gameNumber = event.game_number;
        state.gameStartedAt = event.occurred_at;
        state.status = 'active';
        state.points = [0, 0];
        state.rallies = 0;
        state.server = event.server_id;
        state.serviceSide = state.nextServiceSide;
        state.nextServiceSide = 'right';
        break;
      case 'point':
      case 'conduct_stroke': {
        const winner = event.player_id ?? event.beneficiary_id;
        state.points[sideOf(state, winner)] += 1;
        if (event.timing !== 'between_rallies') {
          state.serviceSide = state.server === winner ? alternate(state.serviceSide) : 'right';
          state.server = winner;
          state.rallies += 1;
        }
        break;
      }
      case 'service_side_changed':
        if (event.service_phase === 'upcoming') state.nextServiceSide = event.new_service_side;
        else if (state.server === event.player_id && state.gameNumber === event.game_number) {
          state.serviceSide = event.new_service_side;
        }
        break;
      case 'let':
        state.rallies += 1;
        break;
      case 'game_finished':
        state.games.push({
          ...event,
          durationMs: state.gameStartedAt && state.gameNumber === event.game_number
            ? Math.max(0, Date.parse(event.occurred_at) - Date.parse(state.gameStartedAt)) : 0,
        });
        state.wins[sideOf(state, event.winner_id)] += 1;
        state.points = [...event.points];
        state.gameNumber = event.game_number;
        state.status = 'between';
        state.nextServiceSide = 'right';
        break;
      case 'match_finished':
        state.status = 'finished';
        state.finishedAt = event.occurred_at;
        state.winner = event.winner_id;
        state.finishMethod = event.finish_method;
        break;
      case 'player_name_changed':
        state.players[sideOf(state, event.player_id)].name = event.new_name;
        break;
      case 'player_color_changed':
        state.players[sideOf(state, event.player_id)].color = event.new_color;
        break;
      case 'scoring_mode_changed':
        state.mode = event.new_mode;
        break;
      default:
        break;
    }
    if (undoable.has(event.event_type)) state.target = event;
  }
  return state;
}

// Old records are replayed only when a stored score snapshot is unavailable.
function scoreSnapshot(events) {
  const event = events.at(-1);
  if (event.score_after) return { points: event.score_after, gameNumber: event.score_game_number };
  const state = replay(events);
  if (event.event_type === 'conduct_game' && event.game_number > state.gameNumber) {
    return { points: [0, 0], gameNumber: event.game_number };
  }
  return { points: [...state.points], gameNumber: state.gameNumber };
}

const sideOf = (state, playerId) => state.players.findIndex(player => player.id === playerId);

function applyAction(events, action, time = new Date().toISOString()) {
  const state = replay(events);
  const { type, playerId } = action;
  const index = sideOf(state, playerId);
  const game = { game_number: state.gameNumber };

  if (type === 'undo') {
    if (!state.target) return events;
    const target = state.target;
    const invalidated = new Set([target.event_id]);
    for (const event of events) {
      if (!state.undone.has(event.event_id)
        && (invalidated.has(event.caused_by_event_id) || invalidated.has(event.preceding_game_finish_id))) {
        invalidated.add(event.event_id);
      }
    }
    invalidated.delete(target.event_id);
    const event = {
      event_type: 'undo', game_number: target.game_number, target_event_id: target.event_id,
      invalidated_event_ids: [...invalidated],
    };
    const next = append(events, [event], time);
    next.at(-1).restored_points = next.at(-1).score_after;
    return next;
  }

  if (type === 'edit_players') {
    const changes = state.players.flatMap((player, side) => {
      const name = action.names[side].trim();
      const color = action.colors[side];
      if (!name) throw new Error('Enter a name for each player.');
      const entries = [];
      if (name !== player.name) entries.push({
        event_type: 'player_name_changed', player_id: player.id, previous_name: player.name, new_name: name,
      });
      if (color !== player.color) entries.push({
        event_type: 'player_color_changed', player_id: player.id, previous_color: player.color, new_color: color,
      });
      return entries;
    });
    return changes.length ? append(events, changes, time) : events;
  }

  if (type === 'mode' && ['quick', 'detailed'].includes(action.mode) && action.mode !== state.mode) {
    return append(events, [{ event_type: 'scoring_mode_changed', previous_mode: state.mode, new_mode: action.mode, ...game }], time);
  }

  if (type === 'toggle_service_side' && (state.status === 'between' || (state.status === 'active' && state.server))) {
    const upcoming = state.status === 'between';
    const previous = upcoming ? state.nextServiceSide : state.serviceSide;
    const next = action.side ?? alternate(previous);
    if (!['left', 'right'].includes(next) || next === previous) return events;
    return append(events, [{
      event_type: 'service_side_changed', game_number: state.gameNumber + Number(upcoming),
      player_id: upcoming ? state.games.at(-1).winner_id : state.server,
      service_phase: upcoming ? 'upcoming' : 'active',
      previous_service_side: previous, new_service_side: next,
      ...(upcoming ? { preceding_game_finish_id: state.games.at(-1).event_id } : {}),
    }], time);
  }

  if (type === 'next_game' && state.status === 'between') {
    const last = state.games.at(-1);
    return append(events, [{
      event_type: 'game_started', game_number: last.game_number + 1,
      server_id: last.winner_id, service_side: state.nextServiceSide, preceding_game_finish_id: last.event_id,
    }], time);
  }

  if (index < 0 || state.status === 'finished') return events;
  if (type === 'let' && state.status === 'active') {
    return append(events, [{ event_type: 'let', player_id: playerId, ...game }], time);
  }

  const conduct = Object.hasOwn(penalties, type);
  const scoringPoint = type === 'point' || type === 'conduct_stroke';
  if (scoringPoint && state.status !== 'active') return events;
  if (type === 'point' && (state.mode === 'quick' ? action.reason != null : !Object.hasOwn(reasons, action.reason))) {
    throw new Error('Choose how the rally ended.');
  }
  if (!conduct && !scoringPoint) return events;

  const recipient = conduct ? state.players[1 - index].id : playerId;
  const recipientIndex = sideOf(state, recipient);
  const gameNumber = state.gameNumber + (state.status === 'between' && type === 'conduct_game' ? 1 : 0);
  const entry = { event_type: type, event_id: id(), game_number: gameNumber };
  if (conduct) {
    entry.penalized_player_id = playerId;
    entry.beneficiary_id = recipient;
    if (type === 'conduct_stroke') {
      entry.timing = action.timing === 'between_rallies' ? 'between_rallies' : 'during_rally';
      if (entry.timing === 'during_rally') {
        entry.service_side = state.server ? state.serviceSide : null;
        entry.server_id = state.server;
      }
    }
  } else {
    entry.player_id = recipient;
    entry.reason = action.reason ?? null;
    entry.service_side = state.server ? state.serviceSide : null;
    entry.server_id = state.server;
  }

  const entries = [entry];
  const points = state.status === 'between' && type === 'conduct_game' ? [0, 0] : [...state.points];
  const wins = [...state.wins];
  if (scoringPoint) points[recipientIndex] += 1;
  const wonGame = type === 'conduct_game'
    || (scoringPoint && points[recipientIndex] >= 11 && points[recipientIndex] - points[1 - recipientIndex] >= 2);
  if (wonGame) {
    entries.push({
      event_type: 'game_finished', event_id: id(), game_number: gameNumber, winner_id: recipient,
      finish_method: type === 'conduct_game' ? type : 'points', points, caused_by_event_id: entry.event_id,
      award_before_play: type === 'conduct_game' && (state.status === 'between' || (state.rallies === 0 && points.every(point => point === 0))),
    });
    wins[recipientIndex] += 1;
  }
  if (type === 'conduct_match' || wins[recipientIndex] === Math.ceil(state.bestOf / 2)) {
    entries.push({
      event_type: 'match_finished', game_number: gameNumber, winner_id: recipient, games_won: wins,
      finish_method: type === 'conduct_match' ? type : 'games',
      caused_by_event_id: wonGame ? entries.at(-1).event_id : entry.event_id,
    });
  }

  return append(events, entries, time);
}

const csvColumns = [
  'schema_version', 'match_id', 'event_id', 'sequence', 'occurred_at', 'event_type', 'game_number',
  'players', 'best_of', 'server_id', 'mode', 'preceding_game_finish_id', 'player_id', 'reason',
  'penalized_player_id', 'beneficiary_id', 'timing', 'winner_id', 'finish_method', 'points', 'games_won', 'award_before_play',
  'caused_by_event_id', 'previous_color', 'new_color', 'previous_name', 'new_name', 'previous_mode', 'new_mode',
  'target_event_id', 'invalidated_event_ids', 'restored_points', 'service_side', 'service_phase',
  'previous_service_side', 'new_service_side', 'score_after', 'score_game_number', 'referee', 'video_ref', 'break_seconds',
];
const csvCell = (value) => value === undefined ? '' : '"' + JSON.stringify(value).replaceAll('"', '""') + '"';

function exportMatch(events, format) {
  if (format === 'jsonl') return events.map(event => JSON.stringify(event)).join('\n') + '\n';
  return [csvColumns.join(','), ...events.map(event => csvColumns.map(column => csvCell(event[column])).join(','))].join('\r\n') + '\r\n';
}

function describe(event, name) {
  switch (event.event_type) {
    case 'point':
      return 'Point to ' + name(event.player_id) + (event.reason ? ' · ' + (reasons[event.reason] ?? 'Opponent error') : '')
        + (event.service_side ? ' · Last serve: ' + event.service_side : '');
    case 'service_side_changed':
      return 'Serve side for ' + name(event.player_id) + ' · ' + event.previous_service_side
        + ' → ' + event.new_service_side + (event.service_phase === 'upcoming' ? ' · Next game' : '');
    case 'let':
      return 'Let awarded to ' + name(event.player_id);
    case 'game_started':
      return 'Game ' + event.game_number + ' started · ' + (event.server_id ? name(event.server_id) + ' serving' : 'Opening server unspecified');
    case 'game_finished':
      return 'Game ' + event.game_number + ' to ' + name(event.winner_id) + ' · ' + event.points.join('–')
        + (event.finish_method === 'conduct_game' ? ' · Awarded' : '');
    case 'match_finished':
      return 'Match to ' + name(event.winner_id) + (event.finish_method === 'conduct_match' ? ' · Awarded' : '');
    case 'player_color_changed':
      return 'Shirt color for ' + name(event.player_id) + ' · ' + (event.new_color ?? 'Cleared');
    case 'player_name_changed':
      return 'Name changed · ' + name(event.player_id) + ' to ' + event.new_name;
    case 'scoring_mode_changed':
      return (event.new_mode === 'quick' ? 'Quick' : 'Detailed') + ' scoring selected';
    case 'undo':
      return 'Undo · Score restored to ' + event.restored_points.join('–');
    case 'match_started':
      return 'Match started · Best of ' + event.best_of + ' · ' + event.players.map(player => name(player.id)).join(' vs ')
        + (event.server_id ? ' · Service toss won by ' + name(event.server_id) : ' · Service toss unspecified');
    default:
      return penalties[event.event_type] + ' against ' + name(event.penalized_player_id)
        + ' · Awarded to ' + name(event.beneficiary_id)
        + (event.service_side ? ' · Last serve: ' + event.service_side : '');
  }
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('squash-scorer', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('matches', { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Local database is blocked by another tab.'));
  });
}

function openFileStore() {
  const key = 'squash-scorer-local-v1';
  let records = [];
  let storage;
  try {
    storage = globalThis.localStorage;
    const existing = storage.getItem(key);
    if (existing) records = JSON.parse(existing);
    else storage.setItem(key, '[]');
  } catch {
    storage = undefined;
  }
  return { fileStore: { key, storage, records } };
}

function readMatches(db) {
  if (db.fileStore) {
    const { key, storage, records } = db.fileStore;
    return Promise.resolve(storage ? JSON.parse(storage.getItem(key) ?? '[]') : records);
  }
  return new Promise((resolve, reject) => {
    const request = db.transaction('matches').objectStore('matches').getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function writeMatch(db, events, expectedLength) {
  if (db.fileStore) {
    const records = await readMatches(db);
    const id = events[0].match_id;
    const current = records.find(record => record.id === id);
    if ((current?.events.length ?? 0) !== expectedLength) {
      throw new Error('This match changed in another tab. Reopen it to continue.');
    }
    const updated = records.filter(record => record.id !== id).concat({ id, events });
    db.fileStore.storage?.setItem(db.fileStore.key, JSON.stringify(updated));
    db.fileStore.records = updated;
    return;
  }
  return new Promise((resolve, reject) => {
    const tx = db.transaction('matches', 'readwrite');
    const store = tx.objectStore('matches');
    const id = events[0].match_id;
    const request = store.get(id);
    let problem;
    request.onsuccess = () => {
      if ((request.result?.events.length ?? 0) !== expectedLength) {
        problem = new Error('This match changed in another tab. Reopen it to continue.');
        tx.abort();
        return;
      }
      store.put({ id, events });
    };
    tx.oncomplete = resolve;
    tx.onabort = () => reject(problem ?? tx.error ?? new Error('Could not save. Try again.'));
  });
}


async function removeMatch(db, id) {
  if (db.fileStore) {
    const remaining = (await readMatches(db)).filter(record => record.id !== id);
    db.fileStore.storage?.setItem(db.fileStore.key, JSON.stringify(remaining));
    db.fileStore.records = remaining;
    return;
  }
  await new Promise((resolve, reject) => {
    const tx = db.transaction('matches', 'readwrite');
    tx.objectStore('matches').delete(id);
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error ?? new Error('Could not remove this match.'));
  });
}


const app = document.querySelector('#app');
const topbar = document.querySelector('#topbar');
const localFile = location.protocol === 'file:';
const dialog = document.querySelector('#dialog');
const notice = document.querySelector('#status');
const scoreStatus = document.querySelector('#score-announcer');
const reasonGroups = [['normal'], ['winner', 'stroke'], ['no_let', 'unforced_error']];
const playerLabel = side => 'Player ' + (Number(side) + 1);
const historyLabel = side => 'P' + (side + 1);
const pickerLabel = (player, side) => playerLabel(side) + ' · ' + player.name;
const officialLabels = { referee: 'Referee', video_ref: 'Video Ref' };
const presets = {
  White: '#FFFFFF', Black: '#121212', Gray: '#787F88', Red: '#D74B4B', Orange: '#E78B45',
  Yellow: '#ECC758', Green: '#64B36B', Blue: '#548DDB', Purple: '#9B73CF', Pink: '#E579A6',
};
const customPalette = [
  '#FFFFFF', '#CFD8DC', '#607D8B', '#263238', '#121212', '#795548',
  '#F8BBD0', '#EC4899', '#E53935', '#9D174D', '#FB923C', '#F59E0B',
  '#FDE047', '#84CC16', '#22C55E', '#047857', '#14B8A6', '#0891B2',
  '#7DD3FC', '#3B82F6', '#1E40AF', '#C4B5FD', '#8B5CF6', '#6B21A8',
];
const html = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[character]));
const checkColor = value => /^#[\da-f]{6}$/i.test(value ?? '') ? value : null;
const timeLabel = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
const dateLabel = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const brandIcon = '<img class="brand-glyph" src="./icon-192.png" width="32" height="32" alt="">';
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
let records = [];
let selectedId = null;
let db;
let saving = false;
let installPrompt;
let ready = false;
let focusOrigin;
let offlineOpen = false;
let pendingConduct;
let rallyMenu;
let actionAnchor;
let removedMatch;
let noticeTimeout;
const savedMatchNoticeMs = 5000;
let historyMatchId;
let savedActions;
let initialized = false;

const selected = () => records.find(record => record.id === selectedId);
const label = (state, id) => {
  const player = state.players.find(entry => entry.id === id);
  if (!player) return 'Player';
  return state.players.some(entry => entry.id !== id && entry.name === player.name)
    ? player.name + ' (' + playerLabel(state.players.indexOf(player)) + ')' : player.name;
};
const announce = (message, { offerRestore = false, dismissAfter = 0 } = {}) => {
  clearTimeout(noticeTimeout);
  notice.textContent = message;
  notice.hidden = !message;
  if (offerRestore) {
    notice.insertAdjacentHTML('beforeend', ' ' + button('restore-saved', 'undo', 'notice-undo',
      ' aria-label="Undo removal"'));
  } else {
    removedMatch = undefined;
  }
  if (dismissAfter) noticeTimeout = setTimeout(() => announce(''), dismissAfter);
};
function duration(milliseconds) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(value => String(value).padStart(2, '0')).join(':');
}

function updateTimers() {
  for (const timer of app.querySelectorAll('[data-break-deadline]')) {
    const seconds = Math.max(0, Math.ceil((Number(timer.dataset.breakDeadline) - Date.now()) / 1000));
    const formatted = duration(seconds * 1000);
    if (timer.textContent !== formatted) timer.textContent = formatted;
    timer.toggleAttribute('data-break-expired', seconds === 0);
  }
  for (const timer of app.querySelectorAll('[data-clock]')) {
    const elapsed = timer.dataset.duration !== '' ? Number(timer.dataset.duration)
      : Date.now() - Date.parse(timer.dataset.started);
    const formatted = duration(elapsed);
    if (timer.textContent !== formatted) timer.textContent = formatted;
  }
}

function breakEntry(seconds) {
  return Math.floor(seconds / 60) + ' min ' + (seconds % 60) + ' sec';
}

function parseBreakEntry(value) {
  const entry = value.trim();
  const fields = /^(\d+)\s*min(?:\s+(\d+)\s*sec)?$/i.exec(entry) ?? /^(\d+):(\d{1,2})$/.exec(entry);
  const secondsOnly = /^(\d+)(?:\s*sec)?$/i.exec(entry);
  const seconds = fields ? Number(fields[1]) * 60 + Number(fields[2] ?? 0) : Number(secondsOnly?.[1]);
  return Number.isSafeInteger(seconds * 1000) ? seconds : null;
}

function describeBreakEntry(field, seconds) {
  field.setAttribute('aria-valuenow', String(seconds));
  field.setAttribute('aria-valuetext', breakEntry(seconds));
}

function stepBreakEntry(field, step) {
  const current = parseBreakEntry(field.value) ?? Number(field.getAttribute('aria-valuenow'));
  const next = Math.max(0, current + step);
  if (!Number.isSafeInteger(next * 1000)) return;
  field.value = breakEntry(next);
  describeBreakEntry(field, next);
}

function clock(title, started, fixedDuration) {
  return '<span class="elapsed">' + title + ' <span role="timer" aria-label="' + title +
    '" data-clock data-started="' + html(started) + '" data-duration="' + html(fixedDuration) + '">' +
    duration(fixedDuration ?? 0) + '</span></span>';
}

const localDate = value => '<time datetime="' + html(value) + '">' + html(dateLabel.format(new Date(value))) + '</time>';
const swatch = value => checkColor(value) ? '<i class="swatch" style="--shirt:' + value + '" aria-hidden="true"></i>' : '';
const attrs = (action, key) => ' data-action="' + action + '" data-key="' + (key ?? action) + '"';
const button = (action, text, className = 'button', extra = '', key = action) => '<button type="button" class="' + className + '"' + attrs(action, key) + extra + '>' + text + '</button>';

function fullscreenControl() {
  const active = !!document.fullscreenElement;
  const title = active ? 'Exit full screen' : 'Enter full screen';
  const path = active
    ? 'M8 3v3a2 2 0 0 1-2 2H3M21 8h-3a2 2 0 0 1-2-2V3M3 16h3a2 2 0 0 1 2 2v3M16 21v-3a2 2 0 0 1 2-2h3'
    : 'M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3';
  const icon = '<svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" ' +
    'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="' +
    path + '"/></svg>';
  return { title, icon };
}

function fullscreenButton(exitOnly = false) {
  const { title, icon } = fullscreenControl();
  const visibility = exitOnly ? ' data-exit-only' + (document.fullscreenElement ? '' : ' hidden') : '';
  return button('fullscreen', icon, 'button icon-button fullscreen-button',
    ' aria-label="' + title + '" title="' + title + '"' + visibility);
}

function matchMenu(state) {
  const toggle = button('match-menu',
    '<span class="menu-icon" aria-hidden="true">•••</span><span class="sr-only">Match menu</span>',
    'button icon-button match-menu-button', ' aria-expanded="false" aria-controls="match-menu-panel"');
  const newMatch = state.status === 'finished' ? '' : button('start-fresh-match', 'New match', 'button choice');
  return '<div class="nav-actions">' + fullscreenButton() + toggle +
    '<div id="match-menu-panel" class="match-menu-panel" aria-label="Match menu options" role="group" hidden>' +
    newMatch + button('edit', 'Player details', 'button choice') +
    button('history', 'Match history and export', 'button choice') + '</div></div>';
}

function setMatchMenu(open, focusToggle = false) {
  const panel = topbar.querySelector('#match-menu-panel');
  if (!panel || panel.hidden === !open) return;
  const toggle = topbar.querySelector('[data-action="match-menu"]');
  panel.hidden = !open;
  toggle.setAttribute('aria-expanded', String(open));
  if (focusToggle) toggle.focus({ preventScroll: true });
}

async function changeFullscreen({ automatic = false } = {}) {
  const active = !!document.fullscreenElement;
  if (automatic && (active || !matchMedia('(pointer: coarse) and (hover: none)').matches || standalone())) return;
  try {
    if (active) {
      await document.exitFullscreen();
    } else if (document.fullscreenEnabled && typeof document.documentElement.requestFullscreen === 'function') {
      await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
    } else if (!automatic) {
      announce('Full screen is unavailable in this browser.');
    }
  } catch {
    if (!automatic) announce('Could not change full-screen mode.');
  }
}

document.addEventListener('fullscreenchange', () => {
  const control = topbar.querySelector('[data-action="fullscreen"]');
  if (!control) return;
  const { title, icon } = fullscreenControl();
  control.innerHTML = icon;
  control.setAttribute('aria-label', title);
  control.setAttribute('title', title);
  if (control.dataset.exitOnly !== undefined) {
    const wasFocused = document.activeElement === control;
    control.hidden = !document.fullscreenElement;
    if (control.hidden && wasFocused) topbar.querySelector('.brand')?.focus({ preventScroll: true });
  }
});

function homeHeaderAction() {
  if (localFile) return '<span class="local-file">Running locally</span>';
  if (standalone()) return '';
  const icon = '<svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" ' +
    'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>' +
    '<path d="M7 10l5 5 5-5"/><path d="M12 15V3"/></svg>';
  return button('offline', icon, 'button icon-button install-button',
    ' aria-label="Install for offline use" title="Install for offline use"');
}

function render() {
  const focused = document.activeElement;
  const key = rallyMenu?.panel.contains(focused) ? rallyMenu.control.dataset.key : focused?.dataset.key;
  closeRallyMenu();
  const current = selected();
  const state = current && replay(current.events);
  const inProgress = !!state && state.status !== 'finished';
  document.documentElement.classList.toggle('match-in-progress', inProgress);
  document.body.classList.toggle('match-open', !!current);
  topbar.innerHTML = '<nav class="nav-shell" aria-label="Main">' +
    button('home', brandIcon + '<span>Squash (sport, not veggie) Scorer</span>', 'brand') +
    (state ? matchMenu(state) : '<div class="nav-actions">' + fullscreenButton(true) + homeHeaderAction() + '</div>') + '</nav>' +
    (db.fileStore && !db.fileStore.storage
      ? '<p class="storage-warning">This browser blocks storage for local files. Export your match before closing this page.</p>'
      : '');
  savedActions = undefined;
  app.innerHTML = state ? scoreScreen(state) : homeScreen();
  if (state) updateTimers();
  const summary = state ? state.players.map((player, index) => label(state, player.id) + ' ' + state.points[index]).join(', ') : '';
  if (summary !== scoreStatus.textContent) scoreStatus.textContent = summary;
  app.removeAttribute('aria-busy');
  if (key && !dialog.open) document.querySelector('[data-key="' + CSS.escape(key) + '"]')?.focus({ preventScroll: true });
}

function homeScreen() {
  const ordered = [...records].sort((a, b) => b.events[0].occurred_at.localeCompare(a.events[0].occurred_at));
  const saved = ordered.map(record => ({ record, state: replay(record.events) }));
  return '<section class="hero" aria-labelledby="home-title"><div class="hero-copy">' +
    '<h1 id="home-title">Squash*<br><em>Scorer</em></h1>' +
    '<p>An automated scoring system for squash.<br><small>* The sport, not the vegetable.</small></p>' +
    '<div class="hero-actions">' + button('setup', 'New match', 'button primary hero-button') +
    '</div></div><div class="hero-art" aria-hidden="true"><img src="./court-art.png" alt="" width="1254" height="1254"></div></section>' +
    '<section id="saved-matches" class="saved saved-card" tabindex="-1" aria-labelledby="saved-title"><div class="section-head"><h2 id="saved-title">Matches scored</h2>' +
    '<span class="device-label"><i aria-hidden="true"></i>On this device</span></div>' +
    (saved.length ? '<div class="saved-list' + (saved.length > 2 ? ' scroll-matches' : '') + '">' + saved.map(({ record, state }) => {
      const matchStatus = state.winner ? 'Winner: ' + label(state, state.winner) : 'In progress';
      const players = state.players.map(player => player.name).join(' vs ');
      const matchId = ' data-id="' + record.id + '"';
      return '<article class="saved-item"' + attrs('open-match', 'open-' + record.id) + matchId + '>' +
        '<div class="saved-summary"><span><strong>' + html(players) + '</strong><small>' + localDate(record.events[0].occurred_at) + '</small></span>' +
        '<span class="saved-result"><strong>' + state.wins.join('–') + '</strong><small>' + html(matchStatus) + '</small></span></div>' +
        '<div class="saved-actions">' + savedMatchButtons(record.id, players) + '</div></article>';
    }).join('') + '</div>' : '<div class="empty">Matches you score will appear here.</div>') + '</section>' +
    '<footer class="home-footer">' + (!localFile && standalone()
      ? '<span class="offline-footer-status">' + (ready ? 'Available offline' : 'Preparing offline files…') + '</span>'
      : '') +
    '<span class="license-note">This work is licensed under the <a href="./LICENSE.txt">MIT License</a>.</span></footer>';
}

function savedMatchButtons(id, players) {
  const actions = [['open-match', 'Resume'], ['saved-export', 'Export'], ['saved-remove', 'Remove']];
  return actions.map(([action, title]) => button(action, title, 'button saved-action',
    ' data-id="' + html(id) + '" aria-label="' + html(title + ' ' + players) + '"', action + '-' + id)).join('');
}

function exportButtons(extra = '', className = 'button') {
  return button('export-text', 'Plain Text', className, extra) + button('export-csv', 'CSV', className, extra) +
    button('export-jsonl', 'JSON Lines', className, extra);
}

function closeSavedActions(restoreFocus = false) {
  if (!savedActions) return;
  const { row, original, action } = savedActions;
  row.innerHTML = original;
  savedActions = undefined;
  if (restoreFocus) row.querySelector('[data-action="' + action + '"]').focus({ preventScroll: true });
}

function openSavedActions(control, action, id) {
  const row = control.closest('.saved-actions');
  savedActions = { row, original: row.innerHTML, action };
  const dataId = ' data-id="' + html(id) + '"';
  const cancel = button('saved-cancel', 'Cancel', 'button saved-action');
  row.innerHTML = action === 'saved-export'
    ? '<div class="saved-inline" role="group" aria-label="Export formats">' +
      exportButtons(dataId, 'button saved-action') +
      button('saved-cancel', '×', 'button saved-action', ' aria-label="Close export options"') + '</div>'
    : '<div class="saved-inline" role="group" aria-label="Remove saved match">' +
      '<span>Remove this match?</span>' + button('confirm-remove', 'Remove', 'button warning saved-action', dataId) + cancel + '</div>';
  row.querySelector(action === 'saved-remove' ? '[data-action="saved-cancel"]' : 'button').focus({ preventScroll: true });
}

function gameTime(milliseconds, compact = false) {
  const total = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const seconds = total % 60;
  if (compact) return (hours ? hours + ' h ' : '') + minutes + ' m ' + seconds + ' s';
  return '<span class="game-duration"><span>' + (hours ? hours + ' h' : '') +
    '</span><span>' + minutes + ' m</span><span>' + seconds + ' s</span></span>';
}

function completedGames(state) {
  if (!state.games.length) return '';
  return '<table class="games" aria-label="Completed games"><thead><tr><th scope="col">Game</th>' +
    state.players.map(player => '<th scope="col" class="table-player"><span>' + html(label(state, player.id)) + '</span></th>').join('') +
    '<th scope="col" class="game-time">Time</th></tr></thead><tbody>' + state.games.map(game => {
      const awarded = game.finish_method === 'conduct_game';
      return '<tr' + (awarded ? ' class="awarded-game"' : '') + '><th scope="row">' + game.game_number + '</th>' +
        game.points.map(points => '<td>' + (game.award_before_play ? '–' : points) + '</td>').join('') +
        '<td class="game-time">' + gameTime(game.durationMs) + '</td></tr>' +
        (awarded ? '<tr class="award-row"><td colspan="4">Awarded to ' + html(label(state, game.winner_id)) + '</td></tr>' : '');
    }).join('') + '</tbody></table>';
}

function compactGames(state) {
  if (!state.games.length) return '';
  return '<ul class="compact-games" aria-label="Completed games">' + state.games.map(game =>
      '<li><span>Game ' + game.game_number + '</span><span>' +
      (game.award_before_play ? '— – —' : game.points.join(' – ')) + '</span><span>' + gameTime(game.durationMs, true) +
      '</span>' + (game.finish_method === 'conduct_game'
        ? '<small>Awarded to ' + html(label(state, game.winner_id)) + '</small>' : '') + '</li>'
    ).join('') + '</ul>';
}

function scoreScreen(state) {
  const finished = state.status === 'finished';
  const active = state.status === 'active';
  const detailed = state.mode === 'detailed';
  const serverId = active ? state.server : state.games.at(-1)?.winner_id;
  const serveSide = active ? state.serviceSide : state.nextServiceSide;

  const playerPanel = (player, index) => {
    const serving = !finished && serverId === player.id;
    const points = '<strong class="point-count">' + state.points[index] + '</strong>';
    const target = active ? '<button type="button" class="point-target"' + attrs('point', 'point-' + index) +
      ' data-side="' + index + '" aria-label="' + html('Point to ' + label(state, player.id) + ', current score ' +
        state.points[index] + (serving ? ', serving ' + serveSide : '')) + '">' + points + '</button>' :
      '<div class="point-target">' + points + '</div>';
    const sideControls = ['left', 'right'].map(side =>
      '<button type="button" class="side-button"' + attrs('service-side', 'service-' + side) +
      ' data-service-side="' + side + '" aria-pressed="' + (serveSide === side) + '">' +
      (side === 'left' ? 'Left' : 'Right') + '</button>').join('');
    return '<div class="player-card player-' + player.side + (serving ? ' is-serving' : '') + '">' +
      '<div class="player-name" title="' + html(player.name) + '">' + swatch(player.color) +
      '<span>' + html(player.name) + '</span></div><div class="serve-slot">' +
      '<strong class="games-won" aria-label="' + state.wins[index] + ' games won" title="Games won">' +
      state.wins[index] + '</strong>' +
      (serving ? '<div class="serve-setting"><span>Serve side</span><div class="side-toggle" role="group" aria-label="' +
        html(label(state, player.id) + (active ? ' serving side' : ' starting side next game')) + '">' +
        sideControls + '</div></div>' : '') + '</div>' + target + '</div>';
  };
  const undoDescription = state.target
    ? (state.target.event_type.startsWith('conduct_')
      ? penalties[state.target.event_type] + ' against ' + label(state, state.target.penalized_player_id)
      : describe(state.target, id => label(state, id)).split(' · ')[0])
    : 'Nothing to undo';

  const winnerIndex = state.players.findIndex(player => player.id === state.winner);
  const result = finished ? label(state, state.winner) + ' won' : '';
  const gameTally = finished ? state.wins[winnerIndex] + '–' + state.wins[1 - winnerIndex] : '';
  const resultTally = gameTally + (state.finishMethod === 'conduct_match' ? ' · Conduct' : '');
  const status = finished ? result + ' ' + resultTally : 'Game ' + state.gameNumber + ' · Best of ' + state.bestOf;
  const statusText = finished ? '<span class="result-winner">' + html(result) +
    '</span><span class="result-tally"> ' + html(resultTally) + '</span>' : html(status);
  const matchDuration = finished ? Date.parse(state.finishedAt) - Date.parse(state.startedAt) : null;
  const lastGame = state.games.at(-1);
  const currentGameDuration = active ? null : finished && lastGame?.game_number !== state.gameNumber
    ? Math.max(0, Date.parse(state.finishedAt) - Date.parse(state.gameStartedAt)) : (lastGame?.durationMs ?? 0);
  const countdown = state.status === 'between'
    ? '<span class="elapsed break-clock">Break <span role="timer" aria-label="Break remaining" data-break-deadline="' +
      (Date.parse(lastGame.occurred_at) + state.breakSeconds * 1000) + '">' + duration(state.breakSeconds * 1000) + '</span></span>'
    : '';
  const info = '<div class="match-info"><h1 class="sr-only">' + html(result || 'Match scoreboard') +
    '</h1><div class="match-meta' + (finished ? ' final-result' : '') + '" title="' +
    html(status) + '">' + statusText + '</div>' +
    '<div class="match-metrics">' +
    clock('Match', state.startedAt, matchDuration) + clock('Game', state.gameStartedAt, currentGameDuration) +
    countdown + '</div></div>';

  const controls = '<div class="score-controls"><div class="rally-actions">' +
    '<div class="mode-control"><span id="detail-label">Detailed scoring</span><div class="side-toggle" role="group" aria-labelledby="detail-label">' +
    button('mode', 'Off', 'side-button', ' data-mode="quick" aria-pressed="' + !detailed + '"' + (finished ? ' disabled' : ''), 'mode-off') +
    button('mode', 'On', 'side-button', ' data-mode="detailed" aria-pressed="' + detailed + '"' + (finished ? ' disabled' : ''), 'mode-on') +
    '</div></div><span class="control-separator" aria-hidden="true"></span>' +
    rallyControl('let', 'Let', active && detailed) + '<span class="control-separator" aria-hidden="true"></span>' +
    rallyControl('conduct', 'Conduct', !finished) + '</div>' +
    '<div class="undo-row"><div class="undo-group">' +
    button('undo', 'Undo', 'button undo-button', ' aria-describedby="undo-description"' + (state.target ? '' : ' disabled')) +
    '<span id="undo-description">' + html(undoDescription) + '</span></div>' +
    (active ? '' : finished ? button('new-match', 'New match', 'button primary next-button') :
      button('next-game', 'Start next game', 'button primary next-button')) + '</div></div>';

  return '<section class="scoreboard' + (state.status === 'between' ? ' between-games' : finished ? ' match-finished' : '') + '" aria-label="Live score">' +
    '<div class="score-center">' + info + compactGames(state) + '</div>' + playerPanel(state.players[0], 0) + playerPanel(state.players[1], 1) + controls +
    '<div class="game-list">' + completedGames(state) + '</div></section>';
}

function rallyControl(action, title, enabled) {
  const id = action + '-panel';
  return '<div class="rally-control rally-control-' + action + '">' +
    button(action, title, 'button rally-toggle', ' aria-expanded="false" aria-controls="' + id + '"' + (enabled ? '' : ' disabled')) +
    '<div id="' + id + '" class="rally-panel" role="group" aria-labelledby="' + id + '-title" hidden></div></div>';
}

function closeRallyMenu(focusToggle = false) {
  if (!rallyMenu) return;
  const { control, panel } = rallyMenu;
  rallyMenu = undefined;
  pendingConduct = undefined;
  panel.hidden = true;
  panel.innerHTML = '';
  control.setAttribute('aria-expanded', 'false');
  if (focusToggle) control.focus({ preventScroll: true });
}

function positionRallyMenu() {
  if (!rallyMenu) return;
  const { control, panel } = rallyMenu;
  const box = control.getBoundingClientRect();
  const below = innerHeight - box.bottom - 8;
  const above = box.top - 8;
  panel.style.removeProperty('--rally-space');
  const placeAbove = panel.scrollHeight > below && above > below;
  panel.classList.toggle('rally-above', placeAbove);
  panel.style.setProperty('--rally-space', Math.max(44, placeAbove ? above : below) + 'px');
}

function toggleRallyMenu(control, state) {
  const wasOpen = rallyMenu?.control === control;
  closeRallyMenu();
  if (wasOpen) return;

  const panel = control.nextElementSibling;
  const conduct = control.dataset.action === 'conduct';
  const heading = conduct ? 'Conduct penalty' : 'Let awarded to';
  if (conduct) pendingConduct = {};
  panel.innerHTML = '<h2 id="' + panel.id + '-title">' + heading + '</h2>' +
    (conduct ? conductChoices(state) : '<div class="choices paired">' + state.players.map((player, index) =>
      button('let-player', html(player.name), 'button choice', ' data-side="' + index + '"')).join('') + '</div>');
  rallyMenu = { control, panel };
  panel.hidden = false;
  control.setAttribute('aria-expanded', 'true');
  positionRallyMenu();
}

function closeDialog() {
  if (dialog.open) dialog.close();
}

function openDialog(title, contents, className = '', headingDetails = '') {
  offlineOpen = false;
  actionAnchor = undefined;
  dialog.style.removeProperty('left');
  dialog.style.removeProperty('top');
  if (!dialog.open) focusOrigin = document.activeElement?.dataset.key;
  dialog.className = className;
  dialog.innerHTML = '<div class="dialog-top"><div class="dialog-heading"><h2 id="dialog-title">' +
    html(title) + '</h2>' + headingDetails + '</div>' +
    button('close', '<span aria-hidden="true">×</span><span class="sr-only">Close</span>', 'button icon-button close-button') +
    '</div><div class="dialog-content">' + contents + '</div>';
  if (!dialog.open) dialog.showModal();
  (dialog.querySelector('[data-initial]') ?? dialog.querySelector('[data-action="close"]')).focus({ preventScroll: true });
}

function anchorDialog(control, event, selector) {
  const box = control.getBoundingClientRect();
  const position = event.detail
    ? [(event.clientX - box.left) / box.width, (event.clientY - box.top) / box.height] : [.5, .5];
  actionAnchor = { control, position, selector };
  dialog.classList.add('anchored-dialog');
  positionDialog();
}

function positionDialog() {
  if (!dialog.open || !actionAnchor) return;
  const { control, position, selector } = actionAnchor;
  const box = control.getBoundingClientRect();
  const x = box.left + box.width * position[0];
  const y = box.top + box.height * position[1];
  const target = dialog.querySelector(selector);
  const gap = 4;
  const clamp = (value, limit) => Math.max(gap, Math.min(value, limit - gap));
  dialog.classList.remove('anchor-flipped');
  let dialogBox = dialog.getBoundingClientRect();
  let targetBox = target.getBoundingClientRect();
  const offset = () => targetBox.top - dialogBox.top + targetBox.height / 2;
  if (selector === '.default-reason button' && y - offset() + dialogBox.height > innerHeight - gap) {
    dialog.classList.add('anchor-flipped');
    dialogBox = dialog.getBoundingClientRect();
    targetBox = target.getBoundingClientRect();
    if (y - offset() < gap) {
      dialog.classList.remove('anchor-flipped');
      dialogBox = dialog.getBoundingClientRect();
      targetBox = target.getBoundingClientRect();
    }
  }
  dialog.style.left = clamp(x - (targetBox.left - dialogBox.left + targetBox.width / 2), innerWidth - dialogBox.width) + 'px';
  dialog.style.top = clamp(y - offset(), innerHeight - dialogBox.height) + 'px';
}

window.addEventListener('resize', () => {
  positionDialog();
  positionRallyMenu();
});

dialog.addEventListener('close', () => {
  offlineOpen = false;
  actionAnchor = undefined;
  historyMatchId = undefined;
  const source = focusOrigin && document.querySelector('[data-key="' + CSS.escape(focusOrigin) + '"]');
  (source && !source.disabled ? source : app.querySelector('button:not(:disabled)') ?? topbar.querySelector('button'))
    ?.focus({ preventScroll: true });
});

function colorSelection(color, hex = false) {
  const name = Object.keys(presets).find(name => presets[name] === color);
  return '<span class="color-square" style="--shirt:' + (checkColor(color) ?? 'transparent') + '" aria-hidden="true"></span>' +
    (hex ? color : (name ?? (color || 'None')));
}

function colorFields(side, color) {
  const choices = ['', ...Object.values(presets)];
  return '<div class="color-field" data-color-field="' + side + '"><span class="shirt-label">Shirt color</span>' +
    '<input type="hidden" name="shirt-' + side + '" value="' + (checkColor(color) ?? '') + '">' +
    '<div class="custom-confirm" role="group" aria-label="Custom shirt color for ' + playerLabel(side) + '" hidden>' +
    '<div class="custom-heading"><span class="color-square custom-preview" aria-hidden="true"></span>' +
    '<input type="text" data-hex aria-label="Hex color" maxlength="7" spellcheck="false" autocomplete="off">' +
    '</div><div class="custom-palette" role="group" aria-label="Color palette">' +
    customPalette.map(hex => button('shirt-swatch', '', 'palette-swatch',
      ' data-side="' + side + '" data-color-value="' + hex + '" style="--shirt:' + hex + '" aria-label="Pick ' + hex + '" aria-pressed="false"')).join('') +
    '</div></div>' +
    '<details class="setup-select color-select"><summary aria-label="Shirt color for ' + playerLabel(side) + '">' + colorSelection(color) + '</summary>' +
    '<div class="setup-choice-list">' + choices.map(value => button('shirt-preset', colorSelection(value), 'setup-choice',
      ' data-side="' + side + '" data-color-value="' + value + '"')).join('') +
    button('shirt-custom', '<span class="color-square custom-square" aria-hidden="true"></span>Custom', 'setup-choice',
      ' data-side="' + side + '"') + '</div></details></div>';
}

function syncColorPicker(picker, value) {
  picker.querySelector('[data-hex]').value = value;
  const valid = checkColor(value)?.toUpperCase();
  if (valid) picker.querySelector('.custom-preview').style.setProperty('--shirt', valid);
  picker.querySelectorAll('.palette-swatch').forEach(swatch => {
    swatch.setAttribute('aria-pressed', String(swatch.dataset.colorValue === valid));
  });
}

function setShirtColor(side, value, hex = false) {
  const field = dialog.querySelector('[data-color-field="' + side + '"]');
  const selection = field.querySelector('details');
  field.querySelector('[name="shirt-' + side + '"]').value = value;
  selection.querySelector('summary').innerHTML = colorSelection(value, hex);
  field.querySelector('.custom-confirm').hidden = true;
  selection.open = false;
  selection.querySelector('summary').focus({ preventScroll: true });
}

function openSetup(state, editing = false) {
  const fields = [0, 1].map(side => {
    const player = state?.players[side];
    return '<fieldset class="player-field"><legend>' + playerLabel(side) + '</legend>' +
      '<label>Name<input type="text" name="name-' + side + '" aria-label="' + playerLabel(side) +
      '" maxlength="80" autocomplete="off"' + (editing ? ' required' : ' placeholder="' + setupDefaults.names[side] + '"') +
      ' value="' + html(player?.name) + '"' + (side === 0 ? ' data-initial' : '') + '></label>' + colorFields(side, player?.color) +
      (editing ? '' : '<label class="toss-choice"><input type="checkbox" name="server" value="' + side +
        '" aria-label="Toss winner for ' + playerLabel(side) + '">Toss winner</label>') +
      '</fieldset>';
  }).join('');
  const officials = editing ? '' : '<fieldset class="official-fields"><legend>Match officials</legend>' +
    '<div class="form-players">' + Object.entries(officialLabels).map(([key, title]) =>
      '<label>' + title + '<input type="text" name="' + key + '" maxlength="80" autocomplete="off" placeholder="' +
      setupDefaults[key] + '" value="' + html(state?.[key]) + '"></label>').join('') + '</div></fieldset>';
  const breakSeconds = state?.breakSeconds ?? setupDefaults.breakSeconds;
  const options = editing ? '' : '<div class="setup-options"><div class="format-option">' +
    '<span id="match-format-label" class="shirt-label">Match format</span>' +
    '<input type="hidden" name="best-of" value="5">' +
    '<details class="setup-select format-select"><summary aria-labelledby="match-format-label match-format-value">' +
    '<span id="match-format-value">Best of 5</span></summary>' +
    '<div class="setup-choice-list" role="group" aria-labelledby="match-format-label">' +
    [5, 3].map(bestOf => button('match-format', 'Best of ' + bestOf, 'setup-choice',
      ' data-best-of="' + bestOf + '" aria-pressed="' + (bestOf === 5) + '"')).join('') + '</div></details></div>' +
    '<div class="break-option"><label for="break-interval">Break between games</label>' +
    '<div class="break-entry"><input id="break-interval" type="text" name="break-interval" role="spinbutton" ' +
    'aria-valuemin="0" aria-valuenow="' + breakSeconds + '" aria-valuetext="' + breakEntry(breakSeconds) +
    '" value="' + breakEntry(breakSeconds) + '" autocomplete="off" spellcheck="false" required>' +
    '<div class="break-arrows">' +
    button('step-break', '<span aria-hidden="true">▴</span>', 'break-arrow', ' data-step="15" aria-label="Increase break by 15 seconds"') +
    button('step-break', '<span aria-hidden="true">▾</span>', 'break-arrow', ' data-step="-15" aria-label="Decrease break by 15 seconds"') +
    '</div></div></div></div>';
  const tossField = editing ? '' :
    '<p id="toss-error" class="form-error toss-error" role="alert" aria-hidden="true">Who won the toss?</p>';
  openDialog(editing ? 'Player details' : 'New match',
    '<form id="match-form" data-form="' + (editing ? 'edit' : 'create') + '">' +
    '<div class="form-players">' + fields + '</div>' + tossField + officials + options +
    '<p class="form-error submission-error" role="alert" hidden></p><div class="form-actions"><button class="button primary" type="submit">' +
    (editing ? 'Save changes' : 'Start match') + '</button></div></form>', 'setup-dialog');
}

function historyEntries(record, state) {
  const summaries = new Map();
  const historicalNames = new Map();
  return record.events.map((event, index) => {
    if (event.event_type === 'match_started') {
      event.players.forEach((player, index) => historicalNames.set(player.id, {
        ...player, label: historyLabel(index),
      }));
    }
    const name = id => {
      const player = historicalNames.get(id);
      if (!player) return 'Player';
      return player.label + ' · ' + player.name;
    };
    const isRallyPoint = event.event_type === 'point' ||
      (event.event_type === 'conduct_stroke' && event.timing !== 'between_rallies');
    const before = isRallyPoint && event.service_side === undefined ? replay(record.events.slice(0, index)) : null;
    const displayEvent = before?.server ? { ...event, service_side: before.serviceSide } : event;
    const summary = describe(displayEvent, name) + (event.event_type === 'undo'
      ? ' · ' + summaries.get(event.target_event_id) : '');
    summaries.set(event.event_id, summary);
    if (event.event_type === 'player_name_changed') {
      historicalNames.set(event.player_id, { ...historicalNames.get(event.player_id), name: event.new_name });
    }
    const score = event.event_type === 'match_started' ? null : scoreSnapshot(record.events.slice(0, index + 1));
    const scoreText = score ? 'Game ' + score.gameNumber + ' · P1 ' + score.points[0] + '–' + score.points[1] + ' P2' : '';
    return { summary, scoreText, time: event.occurred_at, undone: state.undone.has(event.event_id) };
  }).reverse();
}

function historyTitle(state) {
  return state.players.map((player, index) => {
    const color = checkColor(player.color);
    return historyLabel(index) + ' · ' + player.name + (color ? ' (' + color.toUpperCase() + ')' : '');
  }).join(' vs ');
}

function historyOfficials(state) {
  return Object.entries(officialLabels).filter(([key]) => state[key])
    .map(([key, title]) => title + ': ' + state[key]).join(' · ');
}

function openHistory(record, state) {
  historyMatchId = record.id;
  const rows = historyEntries(record, state).map(({ summary, scoreText, time, undone }) =>
    '<li><div><strong>' + html(summary) + '</strong> ' + (undone ? '<span class="undone">Undone</span>' : '') +
    '</div><div class="event-meta"><time datetime="' + html(time) + '">' +
    html(timeLabel.format(new Date(time))) + '</time>' +
    (scoreText ? '<span class="event-score">' + html(scoreText) + '</span>' : '') + '</div></li>').join('');
  const officials = historyOfficials(state);
  const headingDetails = '<p class="history-players">' + html(historyTitle(state)) + '</p>' +
    (officials ? '<p class="history-officials">' + html(officials) + '</p>' : '');
  openDialog('Match history', '<section class="history-exports" aria-labelledby="history-export-title">' +
    '<h3 id="history-export-title">Export</h3><div class="export-actions">' +
    exportButtons() +
    '</div></section><ol class="event-list">' + rows + '</ol>', 'history-dialog', headingDetails);
}

function plainTextHistory(record) {
  const state = replay(record.events);
  const officials = historyOfficials(state);
  const lines = historyEntries(record, state).reverse().map(({ summary, scoreText, time, undone }) =>
    timeLabel.format(new Date(time)) + ' | ' + summary + (scoreText ? ' | ' + scoreText : '') + (undone ? ' [Undone]' : ''));
  return ['Squash match history', historyTitle(state), ...(officials ? [officials] : []), '', ...lines, ''].join('\n');
}

function offlinePanel() {
  const ios = /iP(hone|ad|od)/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const instructions = ios ? 'In Safari, open Share, choose Add to Home Screen, then open the scorer once while online.'
    : 'Look for Install app or Add to Home Screen in your browser menu.';
  return '<p class="offline-state"><i></i>' + (ready ? 'Ready to use offline in this browser.' : 'Offline files are not ready yet. Open this page online to finish preparing them.') +
    '</p><p>' + html(installPrompt ? 'Install the scorer to open it from your home screen or app launcher.' : instructions) + '</p>' +
    (ios ? '<p>On Apple devices, any matches already saved in Safari may remain in Safari.</p>' : '') +
    '<p>You can keep using the website in your browser.</p>' +
    (installPrompt ? button('native-install', 'Install', 'button primary') : '');
}

function openOffline() {
  openDialog('Install for offline use', offlinePanel(), 'small-dialog');
  offlineOpen = true;
}

function conductChoices(state) {
  const options = Object.entries(penalties).map(([type, title]) =>
    button('conduct-type', title, 'button choice', ' data-type="' + type + '" aria-pressed="false"' +
      (state.status !== 'active' && type === 'conduct_stroke' ? ' disabled' : ''))).join('');
  return '<div class="conduct-list"><fieldset class="conduct-who"><legend>Player</legend><div class="choices paired">' +
    state.players.map((player, index) => button('conduct-player', html(pickerLabel(player, index)), 'button choice',
      ' data-side="' + index + '" aria-pressed="false"')).join('') +
    '</div></fieldset><fieldset id="conduct-penalties" disabled><legend>Penalty</legend><div class="choices conduct-options">' + options +
    '</div></fieldset><div class="conduct-submit"><span id="conduct-award" aria-live="polite"></span>' +
    button('confirm-conduct', 'Confirm', 'button warning conduct-confirm', ' disabled') + '</div></div>';
}

function updateConduct(state) {
  const { side, type } = pendingConduct;
  const { panel } = rallyMenu;
  panel.querySelector('#conduct-penalties').disabled = side === undefined;
  for (const control of panel.querySelectorAll('[data-action="conduct-player"]')) {
    control.setAttribute('aria-pressed', String(Number(control.dataset.side) === side));
  }
  for (const control of panel.querySelectorAll('[data-action="conduct-type"]')) {
    control.setAttribute('aria-pressed', String(control.dataset.type === type));
  }
  panel.querySelector('[data-action="confirm-conduct"]').disabled = !type;
  const subject = type === 'conduct_stroke' ? 'Point' : type === 'conduct_game'
    ? (state.status === 'between' ? 'Next game' : 'Game') : 'Match';
  panel.querySelector('#conduct-award').textContent = type
    ? subject + ' awarded to ' + label(state, state.players[1 - side].id) : '';
}

async function save(events, before) {
  if (saving) return false;
  saving = true;
  app.setAttribute('aria-busy', 'true');
  try {
    await writeMatch(db, events, before);
    const id = events[0].match_id;
    records = records.filter(record => record.id !== id).concat({ id, events });
    selectedId = id;
    announce('');
    return true;
  } catch (error) {
    announce(error?.message || 'Unable to save. Check browser storage and try again.');
    if (String(error?.message).includes('another tab')) {
      try { records = await readMatches(db); } catch { /* Keep the prior view when the read fails. */ }
    }
    return false;
  } finally {
    saving = false;
    render();
  }
}

async function commit(action) {
  const record = selected();
  if (!record || saving) return;
  try {
    const events = applyAction(record.events, action);
    if (events === record.events || await save(events, record.events.length)) closeDialog();
  } catch (error) {
    announce(error.message);
  }
}

function download(record, format) {
  const mime = { jsonl: 'application/x-ndjson', csv: 'text/csv', txt: 'text/plain' };
  const content = format === 'txt' ? plainTextHistory(record) : exportMatch(record.events, format);
  const blob = new Blob([content], { type: mime[format] + ';charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'squash-' + record.events[0].occurred_at.slice(0, 10) + '-' + record.id.slice(0, 8) + '.' + format;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

document.addEventListener('click', async event => {
  const control = event.target.closest('[data-action]');
  if (!initialized || saving) return;
  const action = control?.dataset.action;
  if (rallyMenu && !event.target.closest('.rally-control')) closeRallyMenu();
  if (action === 'match-menu') {
    setMatchMenu(control.getAttribute('aria-expanded') !== 'true');
    return;
  }
  const clickedMenuAction = !!control?.closest('#match-menu-panel');
  if (clickedMenuAction || !event.target.closest('.nav-actions')) setMatchMenu(false, clickedMenuAction);
  const savedRow = event.target.closest('.saved-actions');
  if (savedActions && savedRow !== savedActions.row) closeSavedActions();
  if (!control || (savedRow && control === savedRow.closest('.saved-item'))) return;
  const { id, side, type, reason, colorValue } = control.dataset;
  const savedMatch = id && records.find(record => record.id === id);
  const record = selected();
  const state = record && replay(record.events);
  const player = state?.players[Number(side)];
  switch (action) {
    case 'fullscreen':
      if (control.dataset.exitOnly === undefined || document.fullscreenElement) await changeFullscreen();
      break;
    case 'home':
      selectedId = null;
      render();
      break;
    case 'open-match':
      if (!savedMatch) break;
      if (replay(savedMatch.events).status !== 'finished') changeFullscreen({ automatic: true });
      selectedId = id;
      render();
      window.scrollTo(0, 0);
      app.querySelector('button.point-target')?.focus({ preventScroll: true });
      break;
    case 'saved-export':
    case 'saved-remove':
      if (savedMatch) openSavedActions(control, action, id);
      break;
    case 'saved-cancel':
      closeSavedActions(true);
      break;
    case 'confirm-remove':
      if (!savedMatch) break;
      saving = true;
      try {
        await removeMatch(db, id);
        records = records.filter(record => record.id !== id);
        removedMatch = savedMatch;
        announce('Saved match removed.', { offerRestore: true, dismissAfter: savedMatchNoticeMs });
      } catch (error) {
        announce(error.message || 'Could not remove this match.');
      } finally {
        saving = false;
        render();
      }
      break;
    case 'restore-saved': {
      if (!removedMatch) break;
      const restore = removedMatch;
      saving = true;
      try {
        await writeMatch(db, restore.events, 0);
        records = records.concat(restore);
        announce('Saved match restored.', { dismissAfter: savedMatchNoticeMs });
      } catch (error) {
        removedMatch = restore;
        announce(error.message || 'Could not restore this match.', { offerRestore: true, dismissAfter: savedMatchNoticeMs });
      } finally {
        saving = false;
        render();
      }
      break;
    }
    case 'setup':
    case 'start-fresh-match':
      openSetup();
      break;
    case 'edit':
      openSetup(state, true);
      break;
    case 'new-match':
      openSetup(state);
      break;
    case 'close':
      closeDialog();
      break;
    case 'point':
      if (state.mode === 'quick') {
        await commit({ type: 'point', playerId: player.id });
      } else {
        const options = reasonGroups.map((group, index) => '<div class="reason-bin' +
          (index === 0 ? ' default-reason' : '') + '" role="group" aria-label="' +
          ['Normal conclusion', 'Winner or stroke', 'No let or unforced error'][index] + '">' +
          group.map(value => button('point-reason', reasons[value], 'button choice',
            ' data-side="' + side + '" data-reason="' + value + '"' + (index === 0 ? ' data-initial' : ''))).join('') + '</div>').join('');
        openDialog('Point to ' + label(state, player.id), '<div class="reason-bins">' + options + '</div>',
          'small-dialog reason-dialog');
        anchorDialog(control, event, '.default-reason button');
      }
      break;
    case 'point-reason':
      await commit({ type: 'point', playerId: player.id, reason });
      break;
    case 'mode':
      await commit({ type: 'mode', mode: control.dataset.mode });
      break;
    case 'service-side':
      await commit({ type: 'toggle_service_side', side: control.dataset.serviceSide });
      break;
    case 'undo':
      await commit({ type: 'undo' });
      break;
    case 'next-game':
      await commit({ type: 'next_game' });
      break;
    case 'let':
      if (state.mode === 'detailed' && state.status === 'active') toggleRallyMenu(control, state);
      break;
    case 'let-player':
      await commit({ type: 'let', playerId: player.id });
      break;
    case 'history':
      openHistory(record, state);
      break;
    case 'conduct':
      if (state.status !== 'finished') toggleRallyMenu(control, state);
      break;
    case 'conduct-player':
      pendingConduct.side = Number(side);
      updateConduct(state);
      break;
    case 'conduct-type':
      pendingConduct.type = type;
      updateConduct(state);
      break;
    case 'match-format': {
      const selection = control.closest('details');
      control.form.elements.namedItem('best-of').value = control.dataset.bestOf;
      selection.querySelector('#match-format-value').textContent = control.textContent;
      for (const option of selection.querySelectorAll('[data-best-of]')) {
        option.setAttribute('aria-pressed', String(option === control));
      }
      selection.open = false;
      selection.querySelector('summary').focus({ preventScroll: true });
      break;
    }
    case 'shirt-preset':
      setShirtColor(side, colorValue);
      break;
    case 'shirt-custom': {
      const field = control.closest('[data-color-field]');
      const picker = field.querySelector('.custom-confirm');
      field.querySelector('details').open = false;
      syncColorPicker(picker, field.querySelector('input[type="hidden"]').value || '#BDEDB4');
      picker.hidden = false;
      picker.querySelector('.palette-swatch').focus({ preventScroll: true });
      break;
    }
    case 'shirt-swatch':
      setShirtColor(side, colorValue, true);
      break;
    case 'step-break':
      stepBreakEntry(control.form.elements.namedItem('break-interval'), Number(control.dataset.step));
      break;
    case 'confirm-conduct':
      await commit({
        type: pendingConduct.type, playerId: state.players[pendingConduct.side].id,
      });
      break;
    case 'export-jsonl':
    case 'export-csv':
    case 'export-text': {
      const historyMatch = savedMatch ?? records.find(entry => entry.id === historyMatchId);
      if (historyMatch) download(historyMatch, { 'export-jsonl': 'jsonl', 'export-csv': 'csv', 'export-text': 'txt' }[action]);
      if (savedMatch) closeSavedActions(true);
      break;
    }
    case 'offline':
      openOffline();
      break;
    case 'native-install': {
      const prompt = installPrompt;
      if (!prompt) break;
      installPrompt = undefined;
      try {
        await prompt.prompt();
        await prompt.userChoice;
      } catch { /* The browser may withdraw the install prompt. */ }
      if (dialog.open && offlineOpen) openOffline();
      break;
    }
    default:
      break;
  }
});

document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && savedActions) {
    event.preventDefault();
    closeSavedActions(true);
    return;
  }
  if (event.key === 'Escape' && rallyMenu) {
    event.preventDefault();
    closeRallyMenu(true);
    return;
  }
  if (event.key === 'Escape' && topbar.querySelector('#match-menu-panel:not([hidden])')) {
    event.preventDefault();
    setMatchMenu(false, true);
    return;
  }
  const selection = event.key === 'Escape' && event.target.closest('.setup-select[open]');
  if (selection) {
    event.preventDefault();
    selection.open = false;
    selection.querySelector('summary').focus({ preventScroll: true });
    return;
  }
  if (event.target.id === 'break-interval' && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
    event.preventDefault();
    stepBreakEntry(event.target, event.key === 'ArrowUp' ? 15 : -15);
    return;
  }
  const picker = event.target.closest('.custom-confirm');
  if (picker && event.key === 'Escape') {
    event.preventDefault();
    picker.hidden = true;
    picker.closest('.color-field').querySelector('summary').focus();
  }
  if (picker && event.target.hasAttribute('data-hex') && event.key === 'Enter') {
    event.preventDefault();
    const value = checkColor(event.target.value);
    if (value) setShirtColor(picker.closest('[data-color-field]').dataset.colorField, value.toUpperCase(), true);
  }
  if (event.repeat && ['Enter', ' '].includes(event.key) && event.target.closest('button')) event.preventDefault();
});

dialog.addEventListener('click', event => {
  for (const picker of dialog.querySelectorAll('.custom-confirm:not([hidden])')) {
    if (!picker.closest('.color-field').contains(event.target)) picker.hidden = true;
  }
  for (const selection of dialog.querySelectorAll('.setup-select[open]')) {
    if (!selection.contains(event.target)) selection.open = false;
  }
});

dialog.addEventListener('change', event => {
  const field = event.target;
  if (field.name === 'server') {
    if (field.checked) {
      for (const toss of field.form.querySelectorAll('[name="server"]')) {
        toss.checked = toss === field;
      }
    }
    field.form.querySelector('#toss-error').setAttribute('aria-hidden', 'true');
    delete field.form.dataset.tossPrompted;
  }
  if (field.id === 'break-interval') {
    const seconds = parseBreakEntry(field.value);
    if (seconds !== null) field.value = breakEntry(seconds);
  }
});

dialog.addEventListener('input', event => {
  if (event.target.id === 'break-interval') {
    const seconds = parseBreakEntry(event.target.value);
    if (seconds !== null) describeBreakEntry(event.target, seconds);
  }
  if (event.target.hasAttribute('data-hex')) {
    syncColorPicker(event.target.closest('.custom-confirm'), event.target.value);
  }
});

dialog.addEventListener('submit', async event => {
  event.preventDefault();
  if (saving) return;
  const form = event.target;
  const data = new FormData(form);
  const error = form.querySelector('.submission-error');
  const names = [0, 1].map(index => data.get('name-' + index).trim());
  const colors = [0, 1].map(index => checkColor(data.get('shirt-' + index))?.toUpperCase() ?? null);
  if (form.dataset.form === 'edit' && names.some(name => !name)) {
    error.textContent = 'Enter a nonblank name for each player.';
    error.hidden = false;
    return;
  }
  if (form.dataset.form === 'edit') {
    await commit({ type: 'edit_players', names, colors });
    return;
  }
  try {
    const breakSeconds = parseBreakEntry(data.get('break-interval'));
    if (breakSeconds === null) {
      error.textContent = 'Enter minutes and seconds, e.g., 2 min 0 sec.';
      error.hidden = false;
      form.elements.namedItem('break-interval').focus();
      return;
    }
    error.hidden = true;
    const toss = data.get('server');
    if (toss === null && !form.dataset.tossPrompted) {
      form.dataset.tossPrompted = 'true';
      form.querySelector('#toss-error').setAttribute('aria-hidden', 'false');
      return;
    }
    const events = createMatch({
      names, colors, referee: data.get('referee'), video_ref: data.get('video_ref'),
      bestOf: Number(data.get('best-of')), openingSide: toss === null ? null : Number(toss),
      breakSeconds,
    });
    changeFullscreen({ automatic: true });
    if (await save(events, 0)) closeDialog();
  } catch (problem) {
    error.textContent = problem.message;
    error.hidden = false;
  }
});

window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  installPrompt = event;
  if (offlineOpen) openOffline();
});
window.addEventListener('appinstalled', () => {
  installPrompt = undefined;
  render();
  if (offlineOpen) closeDialog();
});

async function offlineSetup() {
  if (localFile || !('serviceWorker' in navigator)) return;
  try {
    await navigator.serviceWorker.register('./sw.js');
    const registration = await navigator.serviceWorker.ready;
    const channel = new MessageChannel();
    channel.port1.onmessage = ({ data }) => {
      ready = data.type === 'OFFLINE_READY';
      if (offlineOpen) openOffline();
      if (standalone() && !selectedId) render();
      channel.port1.close();
    };
    registration.active.postMessage({ type: 'CHECK_CACHE' }, [channel.port2]);
  } catch { /* Online scoring remains available if offline setup is unsupported. */ }
}

try {
  try {
    db = await openDatabase();
    records = await readMatches(db);
  } catch (error) {
    if (!localFile) throw error;
    db = openFileStore();
    records = await readMatches(db);
  }
  initialized = true;
  render();
  if (typeof window.setInterval === 'function') window.setInterval(updateTimers, 1000);
  void offlineSetup();
} catch {
  app.removeAttribute('aria-busy');
  app.innerHTML = '<section class="empty"><h1>Scorer could not open</h1><p>Allow local browser storage, then reload this page to try again.</p></section>';
}

})().catch(error => {

  console.error(error);

  document.querySelector("#app").textContent = "Could not start the scorer. Try opening it in a current browser.";

});

