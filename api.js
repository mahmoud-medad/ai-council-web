// Client-side API: the same routes the server build exposes, implemented against the
// in-memory + IndexedDB store. boot.js routes /api/* here instead of over the network.
import { state, db, now, uid, parseJson, rowToRoom, rowToMessage, rowToAgent, getSetting, setSetting, openStore } from './db.js';
import { Engine } from './engine.js';
import { PROVIDERS, DEFAULT_CATALOG, mergeCatalog } from './pricing.js';
import { testKey } from './providers.js';
import { Hub } from './hub.js';

export const hub = new Hub();
const catalog = mergeCatalog(getSetting('pricing_override', null));

function keyRow(provider) {
  return [...state.api_keys].filter((k) => k.provider === provider).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0] || null;
}

function keyStatus(provider) {
  const row = keyRow(provider);
  if (row) return { source: 'saved', hint: row.hint, id: row.id, savedAt: row.created_at, lastUsedAt: row.last_used_at || null };
  return { source: 'none' };
}

function getApiKey(provider) {
  const row = keyRow(provider);
  return row ? row.key : null;
}

export const engine = new Engine({ db, hub, getApiKey, catalog });

// ---------------- payload helpers ----------------
function roomPayload(roomId) {
  const room = rowToRoom(db.prepare('SELECT * FROM rooms WHERE id = ?').get(roomId));
  if (!room) return null;
  const agents = (room.participants || []).map((id) => rowToAgent(db.prepare('SELECT * FROM agents WHERE id = ?').get(id))).filter(Boolean);
  const messages = state.messages
    .filter((m) => m.room_id === roomId)
    .sort((a, b) => a.seq - b.seq)
    .slice(0, 2000)
    .map(rowToMessage);
  const passes = state.passes
    .filter((p) => p.room_id === roomId)
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
    .map((p) => ({ agent_id: p.agent_id, phase: p.phase, round: p.round, reason: p.reason, created_at: p.created_at }));
  const project = state.projects.find((p) => p.id === room.projectId) || null;
  const documents = [...state.documents]
    .filter((d) => d.room_id === roomId || (room.projectId && d.project_id === room.projectId))
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
    .map((d) => ({ id: d.id, filename: d.filename, size: d.size, created_at: d.created_at, chars: (d.text || '').length }));
  return {
    room,
    project: project ? { id: project.id, name: project.name, description: project.description, context: project.context } : null,
    agents,
    messages,
    passes,
    documents,
    run: engine.state(roomId),
    totals: totalsFor(messages)
  };
}

function totalsFor(messages) {
  let tokensIn = 0;
  let tokensOut = 0;
  let cost = 0;
  let known = 0;
  let unknown = 0;
  for (const m of messages) {
    tokensIn += m.tokensIn || 0;
    tokensOut += m.tokensOut || 0;
    if (m.costUsd != null) {
      cost += m.costUsd;
      known += 1;
    } else if (m.status === 'done') unknown += 1;
  }
  return { tokensIn, tokensOut, costUsd: cost, costKnown: known > 0, costUnknownMessages: unknown };
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderMarkdown(text) {
  let html = '';
  try {
    html = window.marked.parse(String(text || ''), { gfm: true, breaks: true, async: false });
  } catch {
    return `<p>${escapeHtml(text)}</p>`;
  }
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<(iframe|object|embed|link|meta)[\s\S]*?>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '');
}

function markdownFor(roomId) {
  const payload = roomPayload(roomId);
  if (!payload) return null;
  const { room, agents, messages } = payload;
  const byId = new Map(messages.map((m) => [m.id, m]));
  const lines = [];
  lines.push(`# ${room.title}`);
  lines.push('');
  lines.push(`- ${room.language === 'en' ? 'Question' : 'السؤال'}: ${room.question}`);
  lines.push(`- ${room.language === 'en' ? 'Created' : 'تاريخ الإنشاء'}: ${room.createdAt}`);
  lines.push(`- ${room.language === 'en' ? 'Agents' : 'الوكلاء'}: ${agents.map((a) => a.name).join(', ')}`);
  lines.push(`- ${room.language === 'en' ? 'Status' : 'الحالة'}: ${room.status}`);
  lines.push('');
  lines.push('---');
  lines.push('');
  for (const m of messages) {
    if (m.status !== 'done' && m.status !== 'error') continue;
    const label =
      m.authorType === 'user' ? (room.language === 'en' ? 'User' : 'المستخدم') : `${m.authorName}${m.phase ? ` · ${m.phase}` : ''}`;
    lines.push(`### [#${m.seq}] ${label}`);
    lines.push('');
    lines.push(m.status === 'error' ? `> ⚠️ ${m.error || 'error'}` : m.content);
    lines.push('');
    const reply = m.replyToId ? byId.get(m.replyToId) : null;
    if (reply) lines.push(`_${room.language === 'en' ? 'Replying to' : 'ردًا على'} [#${reply.seq}] ${reply.authorName}_`);
    lines.push('');
  }
  if (room.reportMd) {
    lines.push('---');
    lines.push('');
    lines.push(room.reportMd);
  }
  return lines.join('\n');
}

function reportHtml(roomId) {
  const payload = roomPayload(roomId);
  if (!payload) return null;
  const { room, agents, messages } = payload;
  const dir = room.language === 'en' ? 'ltr' : 'rtl';
  const lang = room.language === 'en' ? 'en' : 'ar';
  const phaseNames = {
    1: { ar: 'تفكير مستقل', en: 'Independent thinking' },
    2: { ar: 'نقاش مفتوح', en: 'Open discussion' },
    3: { ar: 'مراجعة نقدية', en: 'Critical review' },
    4: { ar: 'رد على النقد', en: 'Rebuttal' },
    5: { ar: 'قرار نهائي', en: 'Final decision' }
  };
  const body = messages
    .filter((m) => m.status === 'done' || m.status === 'error')
    .map((m) => {
      const who = m.authorType === 'user' ? (lang === 'en' ? 'User' : 'المستخدم') : m.authorName;
      const content = m.status === 'error' ? `<p class="err">⚠︎ ${escapeHtml(m.error)}</p>` : `<div class="md">${renderMarkdown(m.content)}</div>`;
      return `<section class="msg"><h3>[#${m.seq}] ${escapeHtml(who)} <span class="meta">${escapeHtml(
        m.phase ? phaseNames[m.phase]?.[lang] || '' : ''
      )}</span></h3>${content}</section>`;
    })
    .join('\n');
  return `<!doctype html><html dir="${dir}" lang="${lang}"><head><meta charset="utf-8">
<title>${escapeHtml(room.title)}</title>
<style>
  @page { size: A4; margin: 18mm 16mm; }
  body { font-family: "Noto Sans Arabic", "Noto Kufi Arabic", "DejaVu Sans", sans-serif; color: #111827; line-height: 1.7; font-size: 11.5pt; }
  h1 { font-size: 20pt; margin: 0 0 6px; }
  h2 { font-size: 14pt; margin: 22px 0 8px; border-bottom: 1px solid #d1d5db; padding-bottom: 4px; }
  h3 { font-size: 11pt; margin: 14px 0 4px; color: #374151; }
  .meta { color: #6b7280; font-weight: 400; font-size: 9pt; }
  .md { font-family: inherit; margin: 0; }
  .md h2 { font-size: 12.5pt; margin: 14px 0 4px; border: 0; padding: 0; }
  .md h3 { font-size: 11.5pt; margin: 10px 0 3px; color: #111827; }
  .md ul, .md ol { margin: 4px 0; padding-inline-start: 18px; }
  .md li { margin: 2px 0; }
  .md p { margin: 4px 0; }
  .md table { width: 100%; border-collapse: collapse; margin: 6px 0; font-size: 9.5pt; }
  .md th, .md td { border: 1px solid #d1d5db; padding: 4px 6px; text-align: start; }
  .md code { font-family: "DejaVu Sans Mono", monospace; background: #f3f4f6; padding: 0 3px; border-radius: 3px; font-size: 9pt; }
  .md pre { background: #f8fafc; border: 1px solid #e5e7eb; padding: 8px; border-radius: 6px; direction: ltr; text-align: left; overflow-wrap: anywhere; }
  .md blockquote { margin: 4px 0; padding-inline-start: 10px; border-inline-start: 3px solid #d1d5db; color: #4b5563; }
  .err { color: #b91c1c; }
  .head { color: #4b5563; font-size: 10pt; margin-bottom: 16px; }
  .report { margin-top: 20px; padding-top: 8px; border-top: 2px solid #111827; }
</style></head><body>
<h1>${escapeHtml(room.title)}</h1>
<div class="head">${escapeHtml(room.question)}<br>${escapeHtml(agents.map((a) => a.name).join(' · '))}</div>
${room.reportMd ? `<div class="report"><h2>${lang === 'en' ? 'Final report' : 'التقرير النهائي'}</h2><div class="md">${renderMarkdown(room.reportMd)}</div></div>` : ''}
<h2>${room.language === 'en' ? 'Full transcript' : 'المحادثة الكاملة'}</h2>
${body}
</body></html>`;
}

// ---------------- routes ----------------
const routes = [];
const route = (method, pattern, handler) => routes.push({ method, pattern, handler });

route('GET', /^\/api\/bootstrap$/, async () => {
  const projects = [...state.projects].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  const agents = [...state.agents]
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || String(a.created_at).localeCompare(String(b.created_at)))
    .map(rowToAgent);
  const rooms = [...state.rooms]
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
    .slice(0, 100)
    .map(rowToRoom)
    .map((r) => ({
      id: r.id,
      projectId: r.projectId,
      title: r.title,
      status: r.status,
      phase: r.phase,
      round: r.round,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      hasReport: Boolean(r.reportMd)
    }));
  return {
    status: 200,
    json: {
      projects,
      agents,
      rooms,
      providers: PROVIDERS.map((p) => ({ ...p, key: p.isStub || !p.needsKey ? { source: 'none' } : keyStatus(p.id) })),
      catalog,
      settings: { language: getSetting('language', 'ar'), theme: getSetting('theme', 'dark') },
      needsAuth: false,
      running: [...engine.controls.values()].filter((c) => c.running).map((c) => c.roomId),
      pricingNote: 'Costs are estimates from a bundled price table (editable in Settings). Unknown models show no cost.'
    }
  };
});

route('POST', /^\/api\/login$/, async () => ({ status: 200, json: { ok: true } }));

route('GET', /^\/api\/rooms$/, async (_m, _p, _b, url) => {
  const projectId = url.searchParams.get('projectId');
  const rooms = [...state.rooms]
    .filter((r) => !projectId || r.project_id === projectId)
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
    .slice(0, 100)
    .map(rowToRoom);
  return { status: 200, json: { rooms } };
});

route('POST', /^\/api\/rooms$/, async (_m, _p, body) => {
  const projectId = body.projectId || getSetting('default_project', null);
  if (!projectId) return { status: 400, json: { error: 'projectId required' } };
  const t = now();
  const id = uid('room');
  const participants = Array.isArray(body.participantIds) && body.participantIds.length
    ? body.participantIds
    : [...state.agents].sort((a, b) => (a.position ?? 0) - (b.position ?? 0)).slice(0, 4).map((a) => a.id);
  const config = {
    rounds: Math.min(10, Math.max(1, Number(body.rounds) || 2)),
    maxTurns: Math.min(120, Math.max(6, Number(body.maxTurns) || 40))
  };
  db.prepare(
    'INSERT INTO rooms (id,project_id,title,question,language,status,phase,round,config,participants,report_md,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).run(
    id,
    projectId,
    String(body.title || '').trim() || (body.question ? String(body.question).slice(0, 60) : 'نقاش جديد'),
    String(body.question || ''),
    body.language === 'en' ? 'en' : 'ar',
    'idle',
    0,
    0,
    JSON.stringify(config),
    JSON.stringify(participants),
    null,
    t,
    t
  );
  return { status: 201, json: roomPayload(id) };
});

route('GET', /^\/api\/rooms\/([^/]+)$/, async (_m, params) => {
  const payload = roomPayload(params[0]);
  return payload ? { status: 200, json: payload } : { status: 404, json: { error: 'room not found' } };
});

route('PATCH', /^\/api\/rooms\/([^/]+)$/, async (_m, params, body) => {
  const room = db.prepare('SELECT * FROM rooms WHERE id = ?').get(params[0]);
  if (!room) return { status: 404, json: { error: 'room not found' } };
  const sets = [];
  const vals = [];
  if (typeof body.title === 'string') {
    sets.push('title = ?');
    vals.push(body.title);
  }
  if (typeof body.question === 'string') {
    sets.push('question = ?');
    vals.push(body.question);
  }
  if (body.language === 'ar' || body.language === 'en') {
    sets.push('language = ?');
    vals.push(body.language);
  }
  if (Array.isArray(body.participantIds)) {
    sets.push('participants = ?');
    vals.push(JSON.stringify(body.participantIds));
  }
  if (body.rounds != null || body.maxTurns != null) {
    const cfg = parseJson(room.config, {});
    if (body.rounds != null) cfg.rounds = Math.min(10, Math.max(1, Number(body.rounds) || 1));
    if (body.maxTurns != null) cfg.maxTurns = Math.min(120, Math.max(6, Number(body.maxTurns) || 40));
    sets.push('config = ?');
    vals.push(JSON.stringify(cfg));
  }
  if (!sets.length) return { status: 400, json: { error: 'nothing to update' } };
  sets.push('updated_at = ?');
  vals.push(now(), params[0]);
  db.prepare(`UPDATE rooms SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  return { status: 200, json: roomPayload(params[0]) };
});

route('DELETE', /^\/api\/rooms\/([^/]+)$/, async (_m, params) => {
  const id = params[0];
  engine.stop(id, 'room deleted');
  for (const table of ['messages', 'passes', 'documents']) {
    state[table] = state[table].filter((r) => r.room_id !== id);
  }
  db.prepare('DELETE FROM rooms WHERE id = ?').run(id);
  return { status: 200, json: { ok: true } };
});

route('POST', /^\/api\/rooms\/([^/]+)\/(start|pause|resume|stop|interrupt)$/, async (_m, params) => {
  const [roomId, action] = params;
  if (!db.prepare('SELECT * FROM rooms WHERE id = ?').get(roomId)) return { status: 404, json: { error: 'room not found' } };
  if (action === 'start') {
    const out = await engine.start(roomId);
    if (!out.ok) return { status: 409, json: { error: out.error } };
    return { status: 200, json: { ok: true, run: engine.state(roomId) } };
  }
  if (action === 'pause') return { status: 200, json: { ok: engine.pause(roomId) } };
  if (action === 'resume') return { status: 200, json: { ok: engine.resume(roomId) } };
  if (action === 'stop') return { status: 200, json: { ok: engine.stop(roomId) } };
  if (action === 'interrupt') return { status: 200, json: { ok: engine.interrupt(roomId) } };
  return { status: 400, json: { error: 'unknown action' } };
});

route('POST', /^\/api\/rooms\/([^/]+)\/messages$/, async (_m, params, body) => {
  const roomId = params[0];
  const room = db.prepare('SELECT * FROM rooms WHERE id = ?').get(roomId);
  if (!room) return { status: 404, json: { error: 'room not found' } };
  const content = String(body.content || '').trim();
  if (!content) return { status: 400, json: { error: 'content required' } };
  const msg = engine.insertMessage({
    roomId,
    authorType: 'user',
    authorName: 'المستخدم',
    content,
    phase: room.phase || null,
    round: room.round || null,
    status: 'done'
  });
  db.prepare('UPDATE rooms SET updated_at = ? WHERE id = ?').run(now(), roomId);
  hub.broadcast(roomId, 'message.done', { message: msg });
  return { status: 201, json: { message: msg } };
});

route('GET', /^\/api\/rooms\/([^/]+)\/report\.html$/, async (_m, params) => {
  const html = reportHtml(params[0]);
  return html ? { status: 200, html } : { status: 404, json: { error: 'room not found' } };
});

route('GET', /^\/api\/rooms\/([^/]+)\/export\.md$/, async (_m, params) => {
  const md = markdownFor(params[0]);
  return md ? { status: 200, text: md, filename: `council-${params[0].slice(-6)}.md` } : { status: 404, json: { error: 'room not found' } };
});

route('GET', /^\/api\/rooms\/([^/]+)\/export\.pdf$/, async () => ({
  status: 503,
  json: {
    error: 'pdf_unavailable',
    message: 'The browser-only build prints to PDF through the browser print dialog.'
  }
}));

route('GET', /^\/api\/agents$/, async () => ({
  status: 200,
  json: {
    agents: [...state.agents]
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || String(a.created_at).localeCompare(String(b.created_at)))
      .map(rowToAgent)
  }
}));

route('POST', /^\/api\/agents$/, async (_m, _p, body) => {
  const t = now();
  const id = uid('agt');
  db.prepare(
    'INSERT INTO agents (id,name,role,role_label,avatar,color,instructions,provider,base_url,model,temperature,max_tokens,is_moderator,position,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).run(
    id,
    String(body.name || 'وكيل جديد').slice(0, 60),
    String(body.role || 'member'),
    String(body.roleLabel || body.role || 'Member'),
    String(body.avatar || '🤖').slice(0, 4),
    String(body.color || '#6366f1'),
    String(body.instructions || ''),
    String(body.provider || 'stub'),
    String(body.baseUrl || ''),
    String(body.model || 'stub-fast'),
    Number(body.temperature ?? 0.7),
    Math.min(4000, Math.max(100, Number(body.maxTokens ?? 700))),
    body.isModerator ? 1 : 0,
    state.agents.length,
    t,
    t
  );
  return { status: 201, json: { agent: rowToAgent(db.prepare('SELECT * FROM agents WHERE id = ?').get(id)) } };
});

route('PATCH', /^\/api\/agents\/([^/]+)$/, async (_m, params, body) => {
  const row = db.prepare('SELECT * FROM agents WHERE id = ?').get(params[0]);
  if (!row) return { status: 404, json: { error: 'agent not found' } };
  const map = {
    name: 'name',
    role: 'role',
    roleLabel: 'role_label',
    avatar: 'avatar',
    color: 'color',
    instructions: 'instructions',
    provider: 'provider',
    baseUrl: 'base_url',
    model: 'model',
    temperature: 'temperature',
    maxTokens: 'max_tokens',
    isModerator: 'is_moderator',
    position: 'position'
  };
  const sets = [];
  const vals = [];
  for (const [k, col] of Object.entries(map)) {
    if (body[k] === undefined) continue;
    sets.push(`${col} = ?`);
    vals.push(k === 'isModerator' ? (body[k] ? 1 : 0) : body[k]);
  }
  if (!sets.length) return { status: 400, json: { error: 'nothing to update' } };
  sets.push('updated_at = ?');
  vals.push(now(), params[0]);
  db.prepare(`UPDATE agents SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  return { status: 200, json: { agent: rowToAgent(db.prepare('SELECT * FROM agents WHERE id = ?').get(params[0])) } };
});

route('DELETE', /^\/api\/agents\/([^/]+)$/, async (_m, params) => {
  const id = params[0];
  db.prepare('DELETE FROM agents WHERE id = ?').run(id);
  for (const r of [...state.rooms]) {
    const list = parseJson(r.participants, []);
    if (list.includes(id)) db.prepare('UPDATE rooms SET participants = ? WHERE id = ?').run(JSON.stringify(list.filter((x) => x !== id)), r.id);
  }
  return { status: 200, json: { ok: true } };
});

route('POST', /^\/api\/projects$/, async (_m, _p, body) => {
  const t = now();
  const id = uid('prj');
  db.prepare('INSERT INTO projects (id,name,description,context,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(
    id,
    String(body.name || 'مشروع').slice(0, 80),
    String(body.description || ''),
    String(body.context || ''),
    t,
    t
  );
  return { status: 201, json: { project: db.prepare('SELECT * FROM projects WHERE id = ?').get(id) } };
});

route('PATCH', /^\/api\/projects\/([^/]+)$/, async (_m, params, body) => {
  const sets = [];
  const vals = [];
  for (const k of ['name', 'description', 'context']) {
    if (typeof body[k] === 'string') {
      sets.push(`${k} = ?`);
      vals.push(body[k]);
    }
  }
  if (!sets.length) return { status: 400, json: { error: 'nothing to update' } };
  sets.push('updated_at = ?');
  vals.push(now(), params[0]);
  db.prepare(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  return { status: 200, json: { project: db.prepare('SELECT * FROM projects WHERE id = ?').get(params[0]) } };
});

route('DELETE', /^\/api\/projects\/([^/]+)$/, async (_m, params) => {
  const projectId = params[0];
  for (const r of state.rooms.filter((x) => x.project_id === projectId)) {
    engine.stop(r.id, 'project deleted');
    for (const table of ['messages', 'passes']) state[table] = state[table].filter((x) => x.room_id !== r.id);
  }
  state.rooms = state.rooms.filter((r) => r.project_id !== projectId);
  state.documents = state.documents.filter((d) => d.project_id !== projectId);
  db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
  return { status: 200, json: { ok: true } };
});

route('GET', /^\/api\/keys$/, async () => ({
  status: 200,
  json: {
    keys: [...state.api_keys]
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .map((r) => ({ id: r.id, provider: r.provider, label: r.label, hint: r.hint, createdAt: r.created_at, lastUsedAt: r.last_used_at || null })),
    env: []
  }
}));

route('POST', /^\/api\/keys$/, async (_m, _p, body) => {
  const provider = String(body.provider || '');
  const key = String(body.key || '').trim();
  if (!PROVIDERS.some((p) => p.id === provider)) return { status: 400, json: { error: 'unknown provider' } };
  if (key.length < 8) return { status: 400, json: { error: 'key looks too short' } };
  const id = uid('key');
  db.prepare('INSERT INTO api_keys (id,provider,label,key,hint,created_at,last_used_at) VALUES (?,?,?,?,?,?,?)').run(
    id,
    provider,
    String(body.label || ''),
    key,
    `…${key.slice(-4)}`,
    now(),
    null
  );
  return { status: 201, json: { ok: true, id, hint: `…${key.slice(-4)}` } };
});

route('DELETE', /^\/api\/keys\/([^/]+)$/, async (_m, params) => {
  db.prepare('DELETE FROM api_keys WHERE id = ?').run(params[0]);
  return { status: 200, json: { ok: true } };
});

route('POST', /^\/api\/keys\/([^/]+)\/test$/, async (_m, params) => {
  const row = db.prepare('SELECT * FROM api_keys WHERE id = ?').get(params[0]);
  if (!row) return { status: 404, json: { error: 'key not found' } };
  try {
    const out = await testKey({ provider: row.provider, apiKey: row.key });
    return { status: 200, json: out };
  } catch (err) {
    return { status: 400, json: { ok: false, error: err.message, code: err.code || 'error' } };
  }
});

route('POST', /^\/api\/documents$/, async (_m, _p, body) => {
  const filename = String(body.filename || 'document.txt').slice(0, 200);
  const b64 = String(body.data || '');
  if (!b64) return { status: 400, json: { error: 'data required' } };
  let text = '';
  const lower = filename.toLowerCase();
  if (lower.endsWith('.pdf')) {
    return {
      status: 422,
      json: {
        error: 'pdf_text_unavailable',
        message: 'The browser-only build cannot read PDFs. Paste the text instead.'
      }
    };
  }
  if (/\.(txt|md|markdown|csv|json|html?|xml|log)$/i.test(lower)) {
    try {
      const bin = atob(b64);
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      text = new TextDecoder('utf-8').decode(bytes);
    } catch {
      text = '';
    }
  } else {
    return { status: 415, json: { error: 'unsupported_type', message: 'Supported in the browser build: txt, md, csv, json.' } };
  }
  const id = uid('doc');
  const size = Math.floor((b64.length * 3) / 4);
  db.prepare('INSERT INTO documents (id,project_id,room_id,filename,mime,size,text,created_at) VALUES (?,?,?,?,?,?,?,?)').run(
    id,
    body.projectId || null,
    body.roomId || null,
    filename,
    String(body.mime || ''),
    size,
    text.slice(0, 400000),
    now()
  );
  return { status: 201, json: { document: { id, filename, size, chars: text.length } } };
});

route('DELETE', /^\/api\/documents\/([^/]+)$/, async (_m, params) => {
  db.prepare('DELETE FROM documents WHERE id = ?').run(params[0]);
  return { status: 200, json: { ok: true } };
});

route('GET', /^\/api\/search$/, async (_m, _p, _b, url) => {
  const q = (url.searchParams.get('q') || '').trim();
  if (!q) return { status: 200, json: { results: [] } };
  const needle = q.toLowerCase();
  const results = [];
  for (const m of state.messages) {
    const room = state.rooms.find((r) => r.id === m.room_id);
    if (!room) continue;
    const haystack = `${m.content || ''} ${room.title || ''} ${room.question || ''}`.toLowerCase();
    if (!haystack.includes(needle)) continue;
    const idx = String(m.content || '').toLowerCase().indexOf(needle);
    const start = Math.max(0, idx - 60);
    results.push({
      messageId: m.id,
      roomId: m.room_id,
      roomTitle: room.title,
      seq: m.seq,
      authorName: m.author_name,
      snippet: (start > 0 ? '…' : '') + String(m.content || '').slice(start, start + 220),
      createdAt: m.created_at
    });
  }
  results.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return { status: 200, json: { results: results.slice(0, 60) } };
});

route('POST', /^\/api\/settings$/, async (_m, _p, body) => {
  for (const k of ['language', 'theme']) if (body[k] !== undefined) setSetting(k, body[k]);
  return { status: 200, json: { settings: { language: getSetting('language', 'ar'), theme: getSetting('theme', 'dark') } } };
});

route('GET', /^\/api\/pricing$/, async () => ({
  status: 200,
  json: { catalog, note: 'USD per 1M tokens, approximate. Unknown models report no cost.' }
}));

export async function handle(method, pathname, body = {}) {
  const url = new URL(pathname, location.href);
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = r.pattern.exec(url.pathname);
    if (!m) continue;
    try {
      return await r.handler(method, m.slice(1), body, url);
    } catch (err) {
      console.error('[api]', pathname, err);
      return { status: 500, json: { error: 'client_error', message: err.message } };
    }
  }
  return { status: 404, json: { error: 'not found' } };
}

export { openStore };
