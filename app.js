// AI Council frontend: three-pane workspace, Arabic RTL default, live SSE updates.
import { t, setLang, getLang, applyI18n } from './i18n.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  boot: null,
  projectId: null,
  roomId: null,
  room: null,
  agents: [],
  messages: [],
  documents: [],
  totals: null,
  passes: [],
  agentStatus: new Map(),
  streaming: new Map(),
  es: null,
  tab: 'rooms',
  lang: 'ar',
  theme: 'dark',
  needsAuth: false
};

/* ------------------------------- utils ------------------------------- */

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function locale() {
  // Arabic labels with Latin digits: readable next to model ids and input fields.
  return getLang() === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB';
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
}

function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleDateString(locale(), { day: 'numeric', month: 'short' });
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString(locale());
}

function money(n) {
  if (n == null) return '—';
  if (n === 0) return '0';
  return `$${Number(n) < 0.01 ? Number(n).toFixed(4) : Number(n).toFixed(3)}`;
}

function toast(message, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  $('#toasts').appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 250);
  }, kind === 'error' ? 7000 : 3200);
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
  if (res.status === 401) {
    const data = await res.json().catch(() => ({}));
    if (data.needsAuth) {
      showLogin();
      throw new Error(t('login.hint'));
    }
  }
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
  return data;
}

/* ----------------------------- markdown ----------------------------- */

marked.setOptions({ gfm: true, breaks: true, headerIds: false, mangle: false });

function sanitize(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  tpl.content.querySelectorAll('script,style,iframe,object,embed,form,link,meta,svg,math').forEach((n) => n.remove());
  tpl.content.querySelectorAll('*').forEach((el) => {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || name === 'srcdoc') el.removeAttribute(attr.name);
      if ((name === 'href' || name === 'src') && /^\s*(javascript|data:text\/html)/i.test(attr.value)) el.removeAttribute(attr.name);
    }
    if (el.tagName === 'A') {
      el.setAttribute('target', '_blank');
      el.setAttribute('rel', 'noopener noreferrer');
    }
  });
  return tpl.innerHTML;
}

function md(text) {
  try {
    return sanitize(marked.parse(String(text || '')));
  } catch {
    return `<p>${esc(text)}</p>`;
  }
}

/* ------------------------------ boot ------------------------------- */

async function boot() {
  let data;
  try {
    data = await api('/api/bootstrap');
  } catch (err) {
    if (String(err.message).includes('password') || state.needsAuth) return;
    toast(err.message, 'error');
    return;
  }
  state.boot = data;
  state.lang = data.settings.language === 'en' ? 'en' : 'ar';
  state.theme = data.settings.theme || 'dark';
  setLang(state.lang);
  document.documentElement.dataset.theme = state.theme;
  $('#lang-toggle').textContent = state.lang === 'ar' ? 'EN' : 'ع';
  state.agents = data.agents;
  state.projectId = state.projectId || data.projects[0]?.id || null;
  applyI18n(document);
  renderProjectSelect();
  renderRoomList();
  renderProjectList();
  renderAgentLibrary();
  renderRoom();
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  const saved = localStorage.getItem('council.room');
  if (saved && !state.roomId && (data.rooms || []).some((r) => r.id === saved)) {
    await openRoom(saved);
  }
}

function showLogin() {
  state.needsAuth = true;
  $('#login').classList.remove('hidden');
  $('#app').classList.add('hidden');
}

/* ---------------------------- rendering ---------------------------- */

function projectRooms() {
  return (state.boot?.rooms || []).filter((r) => !state.projectId || r.projectId === state.projectId);
}

function renderProjectSelect() {
  const sel = $('#project-select');
  sel.innerHTML = (state.boot.projects || [])
    .map((p) => `<option value="${esc(p.id)}" ${p.id === state.projectId ? 'selected' : ''}>${esc(p.name)}</option>`)
    .join('');
}

function statusDot(status) {
  const cls = ['running', 'paused', 'done', 'error', 'stopped'].includes(status) ? status : '';
  return `<span class="dot ${cls}"></span>`;
}

function renderRoomList() {
  const list = $('#room-list');
  const rooms = projectRooms();
  if (!rooms.length) {
    list.innerHTML = `<p class="hint">${getLang() === 'ar' ? 'لا نقاشات بعد.' : 'No discussions yet.'}</p>`;
    return;
  }
  list.innerHTML = rooms
    .map(
      (r) => `<button class="room-item ${r.id === state.roomId ? 'active' : ''}" data-room="${esc(r.id)}">
        <span class="rt">${esc(r.title)}</span>
        <span class="rm">${statusDot(r.status)}<span>${esc(t(`status.${r.status}`))}</span><span>·</span><span>${fmtDate(r.updatedAt)}</span>${
        r.hasReport ? '<span class="pill ok" style="padding:0 6px;font-size:9.5px">تقرير</span>' : ''
      }</span>
      </button>`
    )
    .join('');
  $$('#room-list .room-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      openRoom(btn.dataset.room);
      $('#left-sidebar').classList.remove('open');
    });
  });
}

function renderProjectList() {
  const list = $('#project-list');
  list.innerHTML = (state.boot.projects || [])
    .map(
      (p) => `<div class="project-item ${p.id === state.projectId ? 'active' : ''}" data-project="${esc(p.id)}">
        <span class="rt">${esc(p.name)}</span>
        <span class="rm">${esc((p.context || p.description || '').slice(0, 70) || '—')}</span>
      </div>`
    )
    .join('');
  $$('#project-list .project-item').forEach((el) => {
    el.addEventListener('click', () => {
      state.projectId = el.dataset.project;
      renderProjectSelect();
      renderProjectList();
      renderRoomList();
    });
    el.addEventListener('dblclick', () => openProjectModal(el.dataset.project));
  });
}

function providerLabelOf(p) {
  if (!p) return '';
  return state.lang === 'en' ? p.labelEn || p.label : p.label;
}

function providerLabel(id) {
  const p = state.boot?.providers.find((x) => x.id === id);
  return p ? providerLabelOf(p) : id;
}

function renderAgentLibrary() {
  const list = $('#agent-library');
  list.innerHTML = state.agents
    .map(
      (a) => `<div class="agent-item" data-agent="${esc(a.id)}">
        ${avatarHtml(a, a.name)}
        <span>
          <span class="an">${esc(a.avatar || '')} ${esc(a.name)}${a.isModerator ? ' ★' : ''}</span>
          <span class="ar">${esc(a.roleLabel || a.role)} · ${esc(providerLabel(a.provider))} · ${esc(a.model)}</span>
        </span>
      </div>`
    )
    .join('');
  $$('#agent-library .agent-item').forEach((el) => el.addEventListener('click', () => openAgentModal(el.dataset.agent)));
}

function currentRoom() {
  return state.room;
}

function roomStatusLabel(status) {
  return t(`status.${status}`);
}

function renderRoom() {
  const room = currentRoom();
  const messagesEl = $('#messages');
  if (!room) {
    $('#room-title').textContent = t('room.none');
    $('#room-meta').innerHTML = '';
    $('#room-controls').innerHTML = '';
    $('#participants').innerHTML = '';
    $('#phase-rail').innerHTML = '';
    $('#progress-meta').innerHTML = '';
    $('#stats').innerHTML = '';
    $('#stub-banner').classList.add('hidden');
    $('#open-report').disabled = true;
    messagesEl.innerHTML = `
      <div class="empty-state" id="empty-state">
        <div class="empty-mark">🏛️</div>
        <h2>${esc(t('empty.title'))}</h2>
        <p class="muted">${esc(t('empty.body'))}</p>
      </div>`;
    $('#start-btn').classList.remove('hidden');
    $('#send-btn').classList.add('hidden');
    return;
  }

  $('#room-title').textContent = room.title;
  const participants = state.agents;
  const stub = participants.some((a) => a.provider === 'stub');
  const free = participants.some((a) => a.provider === 'free');
  const banner = $('#stub-banner');
  if (stub) {
    banner.textContent = t('room.stubWarning');
    banner.classList.remove('hidden');
  } else if (free) {
    banner.textContent = t('room.freeWarning');
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }
  const docs = state.documents?.length || 0;
  $('#room-meta').innerHTML = `
    <span class="pill ${room.status === 'running' ? 'accent' : room.status === 'error' ? 'danger' : room.status === 'done' ? 'ok' : ''}">${esc(roomStatusLabel(room.status))}</span>
    ${room.phase ? `<span class="pill">${esc(t(`phase.${room.phase}`))}${room.round ? ` · ${esc(t('misc.round'))} ${fmtNum(room.round)}` : ''}</span>` : ''}
    <span>${fmtNum(participants.length)} ${esc(t('right.agents'))}</span>
    <span>·</span><span>${esc(room.language === 'en' ? 'EN' : 'AR')}</span>
    ${docs ? `<span>·</span><span>${fmtNum(docs)} ${esc(t('project.docs'))}</span>` : ''}
    ${room.question ? `<span>·</span><span title="${esc(room.question)}">${esc(room.question.slice(0, 90))}${room.question.length > 90 ? '…' : ''}</span>` : ''}`;

  const statusPill = $('#run-status');
  if (statusPill) statusPill.textContent = roomStatusLabel(room.status);
  renderControls();
  renderParticipants();
  renderPhases();
  renderStats();
  $('#open-report').disabled = !room.reportMd;

  if (!state.messages.length) {
    messagesEl.innerHTML = `
      <div class="empty-state" id="empty-state">
        <div class="empty-mark">🏛️</div>
        <h2>${esc(t('empty.title'))}</h2>
        <p class="muted">${esc(t('empty.body'))}</p>
      </div>`;
  } else {
    renderMessages();
  }
  renderComposerState();
}

function renderControls() {
  const room = currentRoom();
  const box = $('#room-controls');
  if (!room) {
    box.innerHTML = '';
    return;
  }
  const btn = (id, label, cls = 'btn ghost sm') => `<button class="${cls}" data-action="${id}">${esc(label)}</button>`;
  let html = '';
  if (room.status === 'running') {
    html = btn('pause', t('btn.pause')) + btn('interrupt', t('btn.interrupt')) + btn('stop', t('btn.stop'), 'btn danger sm');
  } else if (room.status === 'paused') {
    html = btn('resume', t('btn.resume'), 'btn primary sm') + btn('stop', t('btn.stop'), 'btn danger sm');
  } else if (room.status === 'done') {
    html = btn('start', t('btn.continue'), 'btn primary sm');
  } else if (room.status === 'stopped' || room.status === 'error') {
    html = btn('start', t('btn.retry'), 'btn primary sm');
  } else {
    html = btn('start', t('btn.start'), 'btn primary sm');
  }
  html += `<button class="btn ghost sm" data-action="delete-room">${esc(t('btn.delete'))}</button>`;
  box.innerHTML = html;
  $$('[data-action]', box).forEach((b) => b.addEventListener('click', () => roomAction(b.dataset.action)));
}

function renderParticipants() {
  const box = $('#participants');
  const room = currentRoom();
  if (!room) {
    box.innerHTML = '';
    return;
  }
  box.innerHTML = state.agents
    .map((a) => {
      const status = state.agentStatus.get(a.id) || 'idle';
      return `<div class="participant" data-agent="${esc(a.id)}">
        ${avatarHtml(a, a.name, 'sm')}
        <span>
          <span class="pn">${esc(a.name)}${a.isModerator ? ' ★' : ''}</span><br>
          <span class="pr">${esc(providerLabel(a.provider))} · ${esc(a.model)}</span>
        </span>
        <span class="ps ${status}">${esc(t(`agent.${status}`))}</span>
      </div>`;
    })
    .join('');
}

function renderPhases() {
  const room = currentRoom();
  const rail = $('#phase-rail');
  if (!room) {
    rail.innerHTML = '';
    $('#progress-meta').innerHTML = '';
    return;
  }
  const active = room.phase || 0;
  rail.innerHTML = [1, 2, 3, 4, 5]
    .map((p) => {
      const cls = room.status === 'done' || p < active ? 'done' : p === active ? 'active' : '';
      return `<li class="${cls}"><span class="num">${p}</span><span>${esc(t(`phase.${p}`))}</span></li>`;
    })
    .join('');
  const totals = state.totals || {};
  const rounds = room.config?.rounds ?? 2;
  $('#progress-meta').innerHTML = `
    <span>${esc(t('misc.round'))} ${fmtNum(room.round || 0)}/${fmtNum(rounds)}</span>
    <span>${fmtNum(state.messages.filter((m) => m.status === 'done').length)} ${esc(t('stat.messages'))}</span>
    ${state.passes.length ? `<span>${fmtNum(state.passes.length)} ${esc(t('misc.passes'))}</span>` : ''}
    <span>${esc(t('composer.maxTurns'))} ${fmtNum(room.config?.maxTurns ?? 40)}</span>`;
}

function renderStats() {
  const totals = state.totals || { tokensIn: 0, tokensOut: 0, costUsd: 0, costKnown: false, costUnknownMessages: 0 };
  const tokens = (totals.tokensIn || 0) + (totals.tokensOut || 0);
  $('#stats').innerHTML = `
    <div class="stat"><b>${fmtNum(state.messages.filter((m) => m.status === 'done').length)}</b><span>${esc(t('stat.messages'))}</span></div>
    <div class="stat"><b>${fmtNum(tokens)}</b><span>${esc(t('stat.tokens'))}</span></div>
    <div class="stat"><b>${totals.costKnown ? money(totals.costUsd) : '—'}</b><span>${esc(t('stat.cost'))}</span></div>
    <div class="stat"><b>${fmtNum(state.passes.length)}</b><span>${esc(t('misc.passes'))}</span></div>`;
}

function agentById(id) {
  return state.agents.find((a) => a.id === id) || null;
}

// Initials keep the avatar readable even where emoji fonts are missing; the emoji rides along
// as a small badge.
function avatarHtml(agent, fallbackName, size = '') {
  const name = agent?.name || fallbackName || '?';
  const initial = [...name.trim()][0] || '?';
  const color = agent?.color || '#6366f1';
  return `<span class="avatar ${size}" style="--c:${esc(color)}"><b>${esc(initial)}</b></span>`;
}

function messageElement(m) {
  const isUser = m.authorType === 'user';
  const agent = m.agentId ? agentById(m.agentId) : null;
  const name = isUser ? t('composer.userName') : m.authorName || agent?.name || '—';
  const phaseChip = m.phase ? `<span class="phase-chip">${esc(t(`phase.${m.phase}`))}</span>` : '';
  const stubBadge = m.provider === 'stub' ? `<span class="badge-stub">${esc(t('misc.stub'))}</span>` : '';
  const replyTarget = m.replyToId ? state.messages.find((x) => x.id === m.replyToId) : null;
  const replyRef = replyTarget
    ? `<div class="reply-ref">↳ ${esc(t('reply.to'))} [#${replyTarget.seq}] ${esc(replyTarget.authorName || t('composer.userName'))}</div>`
    : '';
  const footBits = [];
  if (!isUser && m.model) footBits.push(`${esc(m.provider)}/${esc(m.model)}`);
  if (m.status !== 'streaming') {
    if (m.tokensIn || m.tokensOut) footBits.push(`${fmtNum((m.tokensIn || 0) + (m.tokensOut || 0))} tok`);
    if (m.costUsd != null) footBits.push(money(m.costUsd));
  }

  const card =
    m.status === 'error' || m.status === 'interrupted'
      ? `<div class="card"><div class="err-line"><span>⚠︎</span><span>${esc(m.error || t('error.provider'))}</span></div></div>`
      : `<div class="card"><div class="md">${m.status === 'streaming' && !m.content ? '' : md(m.content)}</div></div>`;

  return `<article class="msg ${isUser ? 'user' : ''} ${agent?.isModerator ? 'mod' : ''} phase-${m.phase || 0} ${
    m.status === 'streaming' ? 'streaming' : ''
  } ${m.status === 'error' || m.status === 'interrupted' ? 'error' : ''}" data-id="${esc(m.id)}" data-seq="${m.seq}">
    ${avatarHtml(agent, name)}
    <div class="body">
      <div class="head">
        <span class="name">${esc(name)}</span>
        ${agent && !isUser ? `<span class="role">${esc(agent.roleLabel || agent.role)}</span>` : ''}
        ${phaseChip}${stubBadge}
        <span class="time">${fmtTime(m.createdAt)}</span>
      </div>
      ${replyRef}
      ${card}
      ${footBits.length ? `<div class="foot">${footBits.join(' · ')}</div>` : ''}
    </div>
  </article>`;
}

function renderMessages() {
  const box = $('#messages');
  box.innerHTML = state.messages.map(messageElement).join('');
  scrollToBottom(true);
}

function scrollToBottom(force = false) {
  const box = $('#messages');
  if (!box) return;
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 220;
  if (force || near) box.scrollTop = box.scrollHeight;
}

function upsertMessage(m) {
  const idx = state.messages.findIndex((x) => x.id === m.id);
  if (idx >= 0) state.messages[idx] = { ...state.messages[idx], ...m };
  else state.messages.push(m);
  const box = $('#messages');
  const empty = $('#empty-state');
  if (empty) empty.remove();
  const existing = box.querySelector(`[data-id="${CSS.escape(m.id)}"]`);
  const html = messageElement(state.messages.find((x) => x.id === m.id));
  if (existing) {
    const wasNear = box.scrollHeight - box.scrollTop - box.clientHeight < 220;
    existing.outerHTML = html;
    if (wasNear) scrollToBottom(true);
  } else {
    box.insertAdjacentHTML('beforeend', html);
    scrollToBottom();
  }
}

function removeMessage(id) {
  state.messages = state.messages.filter((m) => m.id !== id);
  const el = $(`#messages [data-id="${CSS.escape(id)}"]`);
  if (el) el.remove();
}

function renderTyping() {
  const bar = $('#typing-bar');
  const active = [...state.agentStatus.entries()].filter(([, s]) => s === 'thinking' || s === 'responding');
  if (!active.length || !currentRoom()) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }
  const names = active.map(([id]) => agentById(id)?.name || '—');
  const label = active[0][1] === 'thinking' ? t('agent.thinking') : t('agent.responding');
  bar.classList.remove('hidden');
  bar.innerHTML = `<span class="typing-dots"><i></i><i></i><i></i></span><span>${esc(names.join('، '))} — ${esc(label)}…</span>`;
}

function renderComposerState() {
  const room = currentRoom();
  const startBtn = $('#start-btn');
  const sendBtn = $('#send-btn');
  if (!room) {
    startBtn.classList.remove('hidden');
    startBtn.textContent = t('composer.start');
    sendBtn.classList.add('hidden');
    return;
  }
  const canStart = ['idle', 'done', 'stopped', 'error'].includes(room.status);
  const canSend = ['running', 'paused', 'done', 'stopped', 'error'].includes(room.status);
  startBtn.classList.toggle('hidden', !canStart);
  startBtn.textContent = room.status === 'done' ? t('btn.continue') : room.status === 'idle' ? t('composer.start') : t('btn.retry');
  sendBtn.classList.toggle('hidden', !canSend);
  if (room.config) {
    $('#rounds-range').value = room.config.rounds ?? 2;
    $('#rounds-value').textContent = room.config.rounds ?? 2;
    $('#maxturns-input').value = room.config.maxTurns ?? 40;
  }
}

/* ---------------------------- room actions ---------------------------- */

async function openRoom(roomId) {
  try {
    const payload = await api(`/api/rooms/${roomId}`);
    state.roomId = roomId;
    state.room = payload.room;
    state.projectId = payload.room.projectId || state.projectId;
    try {
      localStorage.setItem('council.room', roomId);
    } catch {
      /* private mode */
    }
    state.agents = payload.agents;
    state.messages = payload.messages.filter((m) => m.status !== 'skipped');
    state.passes = payload.passes || [];
    state.documents = payload.documents || [];
    state.totals = payload.totals;
    state.agentStatus = new Map();
    state.streaming.clear();
    if (payload.room.language === 'en' && getLang() !== 'en') {
      state.lang = 'en';
      setLang('en');
      applyI18n(document);
      $('#lang-toggle').textContent = 'ع';
    }
    renderProjectSelect();
    renderProjectList();
    renderRoom();
    renderRoomList();
    connectSSE(roomId);
    if (payload.run?.running) toast(t('status.running'));
  } catch (err) {
    toast(err.message, 'error');
  }
}

function connectSSE(roomId) {
  if (state.es) {
    state.es.close();
    state.es = null;
  }
  const es = new EventSource(`/api/rooms/${roomId}/stream`);
  state.es = es;
  es.onmessage = (ev) => {
    let data;
    try {
      data = JSON.parse(ev.data);
    } catch {
      return;
    }
    handleEvent(data.type, data.payload);
  };
  es.onerror = () => {
    /* EventSource reconnects on its own */
  };
}

function handleEvent(type, p) {
  switch (type) {
    case 'message.start':
      state.agentStatus.set(p.message.agentId, 'responding');
      upsertMessage({ ...p.message, content: '' });
      renderParticipants();
      renderTyping();
      break;
    case 'message.delta': {
      const m = state.messages.find((x) => x.id === p.id);
      if (!m) break;
      m.content = (m.content || '') + p.delta;
      const el = $(`#messages [data-id="${CSS.escape(p.id)}"] .md`);
      if (el) {
        el.innerHTML = md(m.content);
        scrollToBottom();
      }
      break;
    }
    case 'message.done': {
      const m = p.message;
      upsertMessage(m);
      if (m.agentId) state.agentStatus.set(m.agentId, 'idle');
      renderParticipants();
      renderTyping();
      renderStats();
      break;
    }
    case 'message.error':
      upsertMessage(p.message);
      if (p.message.agentId) state.agentStatus.set(p.message.agentId, 'error');
      renderParticipants();
      renderTyping();
      break;
    case 'message.skipped':
      removeMessage(p.message.id);
      if (p.message.agentId) state.agentStatus.set(p.message.agentId, 'idle');
      renderTyping();
      break;
    case 'agent.status':
      state.agentStatus.set(p.agentId, p.status);
      renderParticipants();
      renderTyping();
      break;
    case 'phase':
      if (state.room) {
        state.room.phase = p.phase;
        state.room.round = p.round;
      }
      renderPhases();
      renderRoomMetaOnly();
      break;
    case 'run.started':
      if (state.room) state.room.status = 'running';
      renderRoom();
      toast(t('toast.started'), 'ok');
      break;
    case 'run.paused':
      if (state.room) state.room.status = 'paused';
      renderRoom();
      break;
    case 'run.resumed':
      if (state.room) state.room.status = 'running';
      renderRoom();
      break;
    case 'run.stopped':
      if (state.room) state.room.status = 'stopped';
      renderRoom();
      if (p.message) toast(p.message, 'error');
      break;
    case 'run.error':
      if (state.room) state.room.status = 'error';
      renderRoom();
      toast(p.message || 'error', 'error');
      break;
    case 'run.note':
      toast(p.message);
      break;
    case 'run.done':
      refreshRoom();
      break;
    case 'report.ready':
      refreshRoom();
      toast(getLang() === 'ar' ? 'التقرير النهائي جاهز.' : 'The final report is ready.', 'ok');
      break;
    default:
      break;
  }
}

function renderRoomMetaOnly() {
  const room = currentRoom();
  if (!room) return;
  const pills = $('#room-meta').querySelectorAll('.pill');
  if (pills[1] && room.phase) {
    pills[1].textContent = `${t(`phase.${room.phase}`)}${room.round ? ` · ${t('misc.round')} ${room.round}` : ''}`;
  }
}

async function refreshRoom() {
  if (!state.roomId) return;
  try {
    const payload = await api(`/api/rooms/${state.roomId}`);
    state.room = payload.room;
    state.messages = payload.messages.filter((m) => m.status !== 'skipped');
    state.passes = payload.passes || [];
    state.documents = payload.documents || [];
    state.totals = payload.totals;
    renderRoom();
    renderRoomList();
    renderStats();
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function roomAction(action) {
  const room = currentRoom();
  if (!room) return;
  try {
    if (action === 'start') {
      const text = $('#composer-input').value.trim();
      if (!room.question && text) {
        await api(`/api/rooms/${room.id}`, { method: 'PATCH', body: { question: text } });
        $('#composer-input').value = '';
      } else if (text) {
        await api(`/api/rooms/${room.id}/messages`, { method: 'POST', body: { content: text } });
        $('#composer-input').value = '';
      }
      const rounds = Number($('#rounds-range').value);
      const maxTurns = Number($('#maxturns-input').value);
      await api(`/api/rooms/${room.id}`, { method: 'PATCH', body: { rounds, maxTurns } });
      await api(`/api/rooms/${room.id}/start`, { method: 'POST' });
      return;
    }
    if (action === 'export-md') {
      const res = await fetch(`/api/rooms/${room.id}/export.md`);
      const text = await res.text();
      const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `council-${room.id.slice(-6)}.md`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      return;
    }
    if (action === 'export-pdf') {
      const res = await fetch(`/api/rooms/${room.id}/report.html`);
      if (!res.ok) {
        toast('Report unavailable', 'error');
        return;
      }
      const html = await res.text();
      const win = window.open('', '_blank');
      if (!win) {
        toast('Allow pop-ups to print the report', 'error');
        return;
      }
      win.document.open();
      win.document.write(html);
      win.document.close();
      setTimeout(() => {
        try {
          win.focus();
          win.print();
        } catch {
          /* the user can still print from the opened tab */
        }
      }, 500);
      return;
    }
    if (action === 'delete-room') {
      if (!confirm(t('confirm.deleteRoom'))) return;
      await api(`/api/rooms/${room.id}`, { method: 'DELETE' });
      state.roomId = null;
      state.room = null;
      state.messages = [];
      try {
        localStorage.removeItem('council.room');
      } catch {
        /* ignore */
      }
      if (state.es) state.es.close();
      await refreshBootstrap();
      toast(t('toast.deleted'), 'ok');
      return;
    }
    await api(`/api/rooms/${room.id}/${action}`, { method: 'POST' });
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function refreshBootstrap() {
  const data = await api('/api/bootstrap');
  state.boot = data;
  state.agents = data.agents;
  renderRoomList();
  renderProjectList();
  renderAgentLibrary();
  renderRoom();
}

/* ------------------------------ composer ----------------------------- */

async function submitComposer() {
  const input = $('#composer-input');
  const text = input.value.trim();
  const room = currentRoom();
  if (!text && room) return;
  if (!room) {
    await createRoomFromComposer(text);
    return;
  }
  if (room.status === 'idle') {
    await roomAction('start');
    return;
  }
  if (!text) return;
  try {
    const out = await api(`/api/rooms/${room.id}/messages`, { method: 'POST', body: { content: text } });
    input.value = '';
    input.style.height = 'auto';
    upsertMessage(out.message);
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function createRoomFromComposer(text) {
  if (!text) {
    toast(getLang() === 'ar' ? 'اكتب الموضوع أولًا.' : 'Write the topic first.');
    return;
  }
  const projectId = state.projectId || state.boot.projects[0]?.id;
  try {
    const payload = await api('/api/rooms', {
      method: 'POST',
      body: {
        projectId,
        title: text.slice(0, 70),
        question: text,
        participantIds: state.agents.map((a) => a.id),
        rounds: Number($('#rounds-range').value),
        maxTurns: Number($('#maxturns-input').value),
        language: getLang()
      }
    });
    $('#composer-input').value = '';
    await refreshBootstrap();
    await openRoom(payload.room.id);
    await api(`/api/rooms/${payload.room.id}/start`, { method: 'POST' });
  } catch (err) {
    toast(err.message, 'error');
  }
}

/* ------------------------------- modals ------------------------------ */

function openModal(title, bodyHtml, footHtml) {
  $('#modal-title').textContent = title;
  $('#modal-body').innerHTML = bodyHtml;
  $('#modal-foot').innerHTML = footHtml || '';
  $('#modal-root').classList.remove('hidden');
}
function closeModal() {
  $('#modal-root').classList.add('hidden');
}

function openDrawer(title, html) {
  $('#drawer-title').textContent = title;
  $('#drawer-body').innerHTML = html;
  $('#drawer-root').classList.remove('hidden');
}
function closeDrawer() {
  $('#drawer-root').classList.add('hidden');
}

function openNewRoomModal() {
  const agents = state.agents;
  const body = `
    <div class="field"><span>${esc(t('newRoom.name'))}</span>
      <input id="nr-title" type="text" placeholder="${esc(t('newRoom.topic'))}">
    </div>
    <div class="field"><span>${esc(t('newRoom.topic'))}</span>
      <textarea id="nr-question" rows="4" placeholder="${esc(t('newRoom.topicPlaceholder'))}"></textarea>
    </div>
    <div class="field"><span>${esc(t('newRoom.participants'))}</span>
      <div class="chip-list" id="nr-agents">
        ${agents
          .map(
            (a) => `<button type="button" class="chip on" data-agent="${esc(a.id)}">${esc(a.avatar)} ${esc(a.name)}${
              a.isModerator ? ' ★' : ''
            }</button>`
          )
          .join('')}
      </div>
    </div>
    <div class="row">
      <label class="field grow"><span>${esc(t('composer.rounds'))}</span>
        <input id="nr-rounds" type="range" min="1" max="10" value="2">
      </label>
      <label class="field"><span>${esc(t('composer.maxTurns'))}</span>
        <input id="nr-maxturns" type="number" class="num" min="6" max="120" value="40">
      </label>
    </div>`;
  const foot = `<button class="btn ghost" data-close-modal>${esc(t('btn.cancel'))}</button>
    <button class="btn" id="nr-create">${esc(t('newRoom.createOnly'))}</button>
    <button class="btn primary" id="nr-create-start">${esc(t('newRoom.create'))}</button>`;
  openModal(t('newRoom.title'), body, foot);
  $$('#nr-agents .chip').forEach((chip) =>
    chip.addEventListener('click', () => chip.classList.toggle('on'))
  );
  const create = async (start) => {
    const question = $('#nr-question').value.trim();
    if (!question) return toast(getLang() === 'ar' ? 'اكتب الموضوع.' : 'Write the topic.', 'error');
    const participantIds = $$('#nr-agents .chip.on').map((c) => c.dataset.agent);
    if (participantIds.length < 2) return toast(getLang() === 'ar' ? 'اختر وكيلين على الأقل.' : 'Pick at least two agents.', 'error');
    try {
      const payload = await api('/api/rooms', {
        method: 'POST',
        body: {
          projectId: state.projectId,
          title: $('#nr-title').value.trim() || question.slice(0, 70),
          question,
          participantIds,
          rounds: Number($('#nr-rounds').value),
          maxTurns: Number($('#nr-maxturns').value),
          language: getLang()
        }
      });
      closeModal();
      await refreshBootstrap();
      await openRoom(payload.room.id);
      if (start) await api(`/api/rooms/${payload.room.id}/start`, { method: 'POST' });
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  $('#nr-create').addEventListener('click', () => create(false));
  $('#nr-create-start').addEventListener('click', () => create(true));
}

const ROLE_PRESETS = [
  { role: 'researcher', roleLabel: 'Researcher', name: 'باحث', avatar: '🔎', color: '#0ea5e9' },
  { role: 'critic', roleLabel: 'Critic', name: 'معارض وناقد', avatar: '🧨', color: '#ef4444' },
  { role: 'strategist', roleLabel: 'Strategist', name: 'خبير حلول', avatar: '🧭', color: '#10b981' },
  { role: 'analyst', roleLabel: 'Analyst', name: 'محلل', avatar: '📊', color: '#8b5cf6' },
  { role: 'specialist', roleLabel: 'Specialist', name: 'متخصص', avatar: '🎓', color: '#f59e0b' },
  { role: 'moderator', roleLabel: 'Moderator', name: 'مدير النقاش', avatar: '🎯', color: '#111827' }
];

function openAgentModal(agentId) {
  const agent = agentId ? state.agents.find((a) => a.id === agentId) : null;
  const catalog = state.boot.catalog || {};
  const providers = state.boot.providers || [];
  const body = `
    <div class="preset-row">
      ${ROLE_PRESETS.map((p) => `<button type="button" class="btn ghost xs" data-preset="${esc(p.role)}">${esc(p.avatar)} ${esc(p.name)}</button>`).join('')}
    </div>
    <div class="row">
      <label class="field grow"><span>${esc(t('agent.name'))}</span><input id="ag-name" type="text" value="${esc(agent?.name || '')}"></label>
      <label class="field" style="width:96px"><span>${esc(t('agent.avatar'))}</span><input id="ag-avatar" type="text" value="${esc(agent?.avatar || '🤖')}"></label>
    </div>
    <div class="row">
      <label class="field grow"><span>${esc(t('agent.role'))}</span>
        <input id="ag-role" type="text" value="${esc(agent?.roleLabel || agent?.role || '')}">
      </label>
      <label class="field" style="width:120px"><span>${esc(t('agent.temperature'))}</span>
        <input id="ag-temp" type="number" step="0.1" min="0" max="2" class="num" value="${esc(agent?.temperature ?? 0.7)}">
      </label>
    </div>
    <div class="field"><span>${esc(t('agent.instructions'))}</span>
      <textarea id="ag-instructions" rows="6">${esc(agent?.instructions || '')}</textarea>
    </div>
    <div class="row">
      <label class="field grow"><span>${esc(t('agent.provider'))}</span>
        <select id="ag-provider" class="select">
          ${providers.map((p) => `<option value="${esc(p.id)}" ${agent?.provider === p.id ? 'selected' : ''}>${esc(providerLabelOf(p))}</option>`).join('')}
        </select>
      </label>
      <label class="field grow"><span>${esc(t('agent.model'))}</span>
        <select id="ag-model" class="select"></select>
      </label>
    </div>
    <div class="row">
      <label class="field grow"><span>${esc(t('agent.modelCustom'))}</span>
        <input id="ag-model-custom" type="text" value="${esc(agent?.model || '')}" placeholder="gpt-4o-mini">
      </label>
      <label class="field grow"><span>${esc(t('agent.baseUrl'))}</span>
        <input id="ag-baseurl" type="text" value="${esc(agent?.baseUrl || '')}" placeholder="https://api.example.com/v1">
      </label>
    </div>
    <div class="row">
      <label class="field" style="width:140px"><span>${esc(t('agent.maxTokens'))}</span>
        <input id="ag-maxtokens" type="number" class="num" min="100" max="4000" step="50" value="${esc(agent?.maxTokens ?? 700)}">
      </label>
      <label class="row" style="gap:6px;align-items:center;margin-top:18px">
        <input id="ag-moderator" type="checkbox" ${agent?.isModerator ? 'checked' : ''} style="width:auto">
        <span style="font-size:12.5px">${esc(t('agent.moderator'))}</span>
      </label>
    </div>`;
  const foot = `${agent ? `<button class="btn danger" id="ag-delete">${esc(t('btn.delete'))}</button>` : ''}
    <button class="btn ghost" data-close-modal>${esc(t('btn.cancel'))}</button>
    <button class="btn primary" id="ag-save">${esc(t('btn.save'))}</button>`;
  openModal(agent ? t('agent.editTitle') : t('agent.newTitle'), body, foot);

  const providerSel = $('#ag-provider');
  const modelSel = $('#ag-model');
  const fillModels = () => {
    const provider = providerSel.value;
    const models = catalog[provider] || [];
    modelSel.innerHTML = models
      .map((m) => `<option value="${esc(m.id)}" ${agent?.model === m.id ? 'selected' : ''}>${esc(m.label)}${m.free ? ' (free)' : ''}</option>`)
      .join('');
    if (!models.length) modelSel.innerHTML = `<option value="">—</option>`;
  };
  providerSel.addEventListener('change', fillModels);
  fillModels();

  $$('[data-preset]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const p = ROLE_PRESETS.find((x) => x.role === btn.dataset.preset);
      $('#ag-name').value = p.name;
      $('#ag-avatar').value = p.avatar;
      $('#ag-role').value = p.roleLabel;
      $('#ag-moderator').checked = p.role === 'moderator';
    })
  );

  $('#ag-save').addEventListener('click', async () => {
    const payload = {
      name: $('#ag-name').value.trim() || 'وكيل',
      avatar: $('#ag-avatar').value.trim() || '🤖',
      role: (agent?.role || 'member').toLowerCase(),
      roleLabel: $('#ag-role').value.trim() || 'Member',
      instructions: $('#ag-instructions').value,
      provider: providerSel.value,
      baseUrl: $('#ag-baseurl').value.trim(),
      model: $('#ag-model-custom').value.trim() || modelSel.value || 'stub-fast',
      temperature: Number($('#ag-temp').value),
      maxTokens: Number($('#ag-maxtokens').value),
      isModerator: $('#ag-moderator').checked
    };
    try {
      if (agent) await api(`/api/agents/${agent.id}`, { method: 'PATCH', body: payload });
      else await api('/api/agents', { method: 'POST', body: payload });
      closeModal();
      await refreshBootstrap();
      if (state.roomId) await refreshRoom();
      toast(t('toast.saved'), 'ok');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  if (agent) {
    $('#ag-delete').addEventListener('click', async () => {
      if (!confirm(t('confirm.deleteAgent'))) return;
      try {
        await api(`/api/agents/${agent.id}`, { method: 'DELETE' });
        closeModal();
        await refreshBootstrap();
        toast(t('toast.deleted'), 'ok');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }
}

function openProjectModal(projectId) {
  const project = projectId ? state.boot.projects.find((p) => p.id === projectId) : null;
  const docs = (state.documents || []).filter((d) => project && d.project_id === project.id);
  const body = `
    <div class="field"><span>${esc(t('project.name'))}</span><input id="pr-name" type="text" value="${esc(project?.name || '')}"></div>
    <div class="field"><span>${esc(t('project.description'))}</span><input id="pr-desc" type="text" value="${esc(project?.description || '')}"></div>
    <div class="field"><span>${esc(t('project.context'))}</span><textarea id="pr-context" rows="5">${esc(project?.context || '')}</textarea></div>
    <div class="field"><span>${esc(t('project.docs'))}</span>
      <div class="hint">${esc(t('docs.note'))}</div>
      <div class="row" style="margin-top:8px">
        <button class="btn ghost sm" id="pr-upload">📎 ${esc(t('docs.upload'))}</button>
        <span class="muted tiny" id="pr-doc-count">${fmtNum(docs.length)}</span>
      </div>
    </div>`;
  const foot = `<button class="btn ghost" data-close-modal>${esc(t('btn.cancel'))}</button>
    <button class="btn primary" id="pr-save">${esc(t('btn.save'))}</button>`;
  openModal(project ? t('project.editTitle') : t('project.newTitle'), body, foot);
  $('#pr-upload').addEventListener('click', () => {
    const input = $('#file-input');
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      const buf = await file.arrayBuffer();
      let binary = '';
      const bytes = new Uint8Array(buf);
      for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
      try {
        await api('/api/documents', {
          method: 'POST',
          body: {
            projectId: project?.id || state.projectId,
            roomId: state.roomId,
            filename: file.name,
            mime: file.type,
            data: btoa(binary)
          }
        });
        toast(t('toast.uploaded'), 'ok');
        if (state.roomId) await refreshRoom();
      } catch (err) {
        toast(err.message, 'error');
      }
      input.value = '';
    };
    input.click();
  });
  $('#pr-save').addEventListener('click', async () => {
    const payload = {
      name: $('#pr-name').value.trim() || 'مشروع',
      description: $('#pr-desc').value,
      context: $('#pr-context').value
    };
    try {
      if (project) await api(`/api/projects/${project.id}`, { method: 'PATCH', body: payload });
      else {
        const out = await api('/api/projects', { method: 'POST', body: payload });
        state.projectId = out.project.id;
      }
      closeModal();
      await refreshBootstrap();
      renderProjectSelect();
      toast(t('toast.saved'), 'ok');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}

function openSettingsModal() {
  const providers = (state.boot.providers || []).filter((p) => !p.isStub && !p.isFree);
  const body = `
    <div class="field"><span>${esc(t('settings.keys'))}</span>
      <div class="hint">${esc(t('settings.keysNote'))}</div>
      <div id="keys-list">
        ${providers
          .map((p) => {
            const st = p.key?.source;
            const label = st === 'saved' ? `${t('settings.saved')} ${p.key.hint || ''}` : st === 'env' ? t('settings.env') : t('settings.none');
            return `<div class="key-row" data-provider="${esc(p.id)}">
              <div><b style="font-size:12.5px">${esc(p.label)}</b><div class="muted tiny">${esc(label)}</div></div>
              <input type="password" placeholder="sk-…" data-key-input="${esc(p.id)}" style="max-width:200px">
              <div class="row" style="gap:4px">
                <button class="btn ghost xs" data-key-save="${esc(p.id)}">${esc(t('settings.addKey'))}</button>
                ${st === 'saved' ? `<button class="btn ghost xs" data-key-test="${esc(p.id)}">${esc(t('settings.testKey'))}</button>` : ''}
              </div>
            </div>`;
          })
          .join('')}
      </div>
    </div>
    <div class="row">
      <label class="field grow"><span>${esc(t('settings.language'))}</span>
        <select id="set-lang" class="select">
          <option value="ar" ${state.lang === 'ar' ? 'selected' : ''}>العربية</option>
          <option value="en" ${state.lang === 'en' ? 'selected' : ''}>English</option>
        </select>
      </label>
      <label class="field grow"><span>${esc(t('settings.theme'))}</span>
        <select id="set-theme" class="select">
          <option value="dark" ${state.theme === 'dark' ? 'selected' : ''}>Dark</option>
          <option value="light" ${state.theme === 'light' ? 'selected' : ''}>Light</option>
        </select>
      </label>
    </div>
    <div class="field"><span>${esc(t('settings.about'))}</span>
      <p class="muted tiny">${esc(state.boot.pricingNote || '')}</p>
    </div>`;
  openModal(t('settings.title'), body, `<button class="btn primary" data-close-modal>${esc(t('btn.close'))}</button>`);

  $$('[data-key-save]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const provider = btn.dataset.keySave;
      const input = $(`[data-key-input="${provider}"]`);
      const key = input.value.trim();
      if (!key) return;
      try {
        await api('/api/keys', { method: 'POST', body: { provider, key } });
        input.value = '';
        toast(t('toast.saved'), 'ok');
        await refreshBootstrap();
        openSettingsModal();
      } catch (err) {
        toast(err.message, 'error');
      }
    })
  );
  $$('[data-key-test]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const provider = btn.dataset.keyTest;
      const keys = await api('/api/keys');
      const row = keys.keys.find((k) => k.provider === provider);
      if (!row) return toast(t('settings.none'), 'error');
      try {
        const out = await api(`/api/keys/${row.id}/test`, { method: 'POST', body: {} });
        toast(out.message || 'ok', 'ok');
      } catch (err) {
        toast(err.message, 'error');
      }
    })
  );
  $('#set-lang').addEventListener('change', async (e) => {
    state.lang = setLang(e.target.value);
    applyI18n(document);
    $('#lang-toggle').textContent = state.lang === 'ar' ? 'EN' : 'ع';
    await api('/api/settings', { method: 'POST', body: { language: state.lang } }).catch(() => {});
    renderRoom();
    renderRoomList();
    renderAgentLibrary();
    closeModal();
  });
  $('#set-theme').addEventListener('change', async (e) => {
    state.theme = e.target.value;
    document.documentElement.dataset.theme = state.theme;
      await api('/api/settings', { method: 'POST', body: { theme: state.theme } }).catch(() => {});
  });
}

function openReport() {
  const room = currentRoom();
  if (!room?.reportMd) {
    toast(t('toast.noReport'), 'error');
    return;
  }
  openDrawer(t('right.report'), `<div class="md">${md(room.reportMd)}</div>`);
}

/* ------------------------------- search ------------------------------ */

let searchTimer = null;
function wireSearch() {
  const input = $('#search-input');
  const box = $('#search-results');
  input.addEventListener('input', () => {
    clearTimeout(searchTimer);
    const q = input.value.trim();
    if (!q) {
      box.classList.add('hidden');
      return;
    }
    searchTimer = setTimeout(async () => {
      try {
        const out = await api(`/api/search?q=${encodeURIComponent(q)}`);
        if (!out.results.length) {
          box.innerHTML = `<div class="search-hit"><span class="sh-s">${esc(t('search.empty'))}</span></div>`;
        } else {
          box.innerHTML = out.results
            .map(
              (r) => `<div class="search-hit" data-room="${esc(r.roomId)}" data-seq="${r.seq}">
                <span class="sh-t">${esc(r.roomTitle)} · [#${r.seq}] ${esc(r.authorName || '')}</span>
                <span class="sh-s">${esc(r.snippet)}</span>
              </div>`
            )
            .join('');
        }
        box.classList.remove('hidden');
        $$('.search-hit[data-room]', box).forEach((hit) =>
          hit.addEventListener('click', async () => {
            box.classList.add('hidden');
            input.value = '';
            await openRoom(hit.dataset.room);
            const el = $(`#messages [data-seq="${hit.dataset.seq}"]`);
            if (el) {
              el.scrollIntoView({ behavior: 'smooth', block: 'center' });
              el.style.outline = '2px solid var(--accent)';
              setTimeout(() => {
                el.style.outline = '';
              }, 1600);
            }
          })
        );
      } catch (err) {
        box.innerHTML = `<div class="search-hit"><span class="sh-s">${esc(err.message)}</span></div>`;
        box.classList.remove('hidden');
      }
    }, 250);
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.topbar-search')) box.classList.add('hidden');
  });
}

/* ------------------------------ wiring ------------------------------ */

function wire() {
  $('#lang-toggle').addEventListener('click', async () => {
    state.lang = setLang(getLang() === 'ar' ? 'en' : 'ar');
    applyI18n(document);
    $('#lang-toggle').textContent = state.lang === 'ar' ? 'EN' : 'ع';
    await api('/api/settings', { method: 'POST', body: { language: state.lang } }).catch(() => {});
    renderRoom();
    renderRoomList();
    renderAgentLibrary();
  });
  $('#theme-toggle').addEventListener('click', async () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = state.theme;
      await api('/api/settings', { method: 'POST', body: { theme: state.theme } }).catch(() => {});
  });
  $('#project-select').addEventListener('change', (e) => {
    state.projectId = e.target.value;
    renderRoomList();
    renderProjectList();
  });
  $$('.side-tabs .tab').forEach((tab) =>
    tab.addEventListener('click', () => {
      $$('.side-tabs .tab').forEach((x) => x.classList.remove('active'));
      tab.classList.add('active');
      state.tab = tab.dataset.tab;
      ['rooms', 'projects', 'agents'].forEach((name) =>
        $(`#panel-${name}`).classList.toggle('hidden', name !== state.tab)
      );
    })
  );
  $('#new-room-btn').addEventListener('click', openNewRoomModal);
  $('#new-agent-btn').addEventListener('click', () => openAgentModal(null));
  $('#new-project-btn').addEventListener('click', () => openProjectModal(null));
  $('#open-settings').addEventListener('click', openSettingsModal);
  $('#open-report').addEventListener('click', openReport);
  $('#manage-agents').addEventListener('click', () => {
    const first = state.agents[0];
    if (first) openAgentModal(first.id);
  });
  $('#start-btn').addEventListener('click', () => (currentRoom() ? roomAction('start') : submitComposer()));
  $('#send-btn').addEventListener('click', submitComposer);
  $('#copy-report').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(currentRoom()?.reportMd || '');
      toast(t('toast.copied'), 'ok');
    } catch {
      toast('copy failed', 'error');
    }
  });
  $('#print-report').addEventListener('click', () => window.print());
  $('#export-md').addEventListener('click', () => roomAction('export-md'));
  $('#export-pdf').addEventListener('click', () => roomAction('export-pdf'));
  $('#attach-btn').addEventListener('click', () => {
    const input = $('#file-input');
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = '';
      for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
      try {
        await api('/api/documents', {
          method: 'POST',
          body: {
            projectId: state.projectId,
            roomId: state.roomId,
            filename: file.name,
            mime: file.type,
            data: btoa(binary)
          }
        });
        toast(t('toast.uploaded'), 'ok');
        if (state.roomId) await refreshRoom();
      } catch (err) {
        toast(err.message, 'error');
      }
      input.value = '';
    };
    input.click();
  });

  const input = $('#composer-input');
  input.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(160, input.scrollHeight)}px`;
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submitComposer();
    }
  });
  $('#rounds-range').addEventListener('input', (e) => {
    $('#rounds-value').textContent = e.target.value;
  });

  $$('[data-close-modal]').forEach((el) => el.addEventListener('click', closeModal));
  $$('[data-close-drawer]').forEach((el) => el.addEventListener('click', closeDrawer));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeModal();
      closeDrawer();
    }
  });

  $('#toggle-left').addEventListener('click', () => $('#left-sidebar').classList.toggle('open'));
  $('#toggle-right').addEventListener('click', () => $('#right-sidebar').classList.toggle('open'));

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const password = $('#login-password').value;
    try {
      await api('/api/login', { method: 'POST', body: { password } });
      $('#login-error').textContent = '';
      await boot();
    } catch {
      $('#login-error').textContent = t('login.wrong');
    }
  });

  wireSearch();
}

/* ------------------------------- start ------------------------------- */

wire();
applyI18n(document);
boot();
