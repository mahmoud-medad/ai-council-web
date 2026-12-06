// Browser data layer.
// Rows keep the same snake_case shape as the SQLite build, live in memory for synchronous
// reads, and are persisted to IndexedDB on every write. prepare() understands only the
// handful of statements the engine uses, which keeps the engine itself identical.

export const now = () => new Date().toISOString();
export const uid = (prefix) => `${prefix}-${crypto.randomUUID()}`;

export function parseJson(text, fallback) {
  if (text == null) return fallback;
  if (typeof text !== 'string') return text;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

const TABLES = ['projects', 'agents', 'rooms', 'messages', 'passes', 'documents', 'api_keys', 'settings', 'events'];
const KEY_OF = { settings: 'key' };
const keyOf = (t) => KEY_OF[t] || 'id';

export const state = {};
for (const t of TABLES) state[t] = [];

let idb = null;
let writeChain = Promise.resolve();
function enqueue(fn) {
  writeChain = writeChain.then(fn).catch((err) => console.error('[store]', err));
}

function openIdb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('ai-council', 1);
    req.onupgradeneeded = () => {
      const database = req.result;
      for (const t of TABLES) {
        if (!database.objectStoreNames.contains(t)) database.createObjectStore(t, { keyPath: keyOf(t) });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function openStore() {
  idb = await openIdb();
  for (const t of TABLES) {
    const rows = await new Promise((resolve, reject) => {
      const tx = idb.transaction(t, 'readonly');
      const rq = tx.objectStore(t).getAll();
      rq.onsuccess = () => resolve(rq.result || []);
      rq.onerror = () => reject(rq.error);
    });
    state[t] = rows;
  }
  seed();
}

function put(table, row) {
  const k = keyOf(table);
  const list = state[table];
  const i = list.findIndex((r) => r[k] === row[k]);
  if (i >= 0) list[i] = row;
  else list.push(row);
  if (idb) {
    enqueue(
      () =>
        new Promise((resolve, reject) => {
          const tx = idb.transaction(table, 'readwrite');
          tx.objectStore(table).put(JSON.parse(JSON.stringify(row)));
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        })
    );
  }
  return row;
}

function drop(table, key) {
  const k = keyOf(table);
  state[table] = state[table].filter((r) => r[k] !== key);
  if (idb) {
    enqueue(
      () =>
        new Promise((resolve, reject) => {
          const tx = idb.transaction(table, 'readwrite');
          tx.objectStore(table).delete(key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        })
    );
  }
}

function find(table, key) {
  const k = keyOf(table);
  return state[table].find((r) => r[k] === key) || null;
}

// ---- the small SQL surface the engine uses ----
function prepare(sql) {
  const q = String(sql).replace(/\s+/g, ' ').trim();
  let m;

  if ((m = /^INSERT INTO (\w+) \(([^)]+)\) VALUES \(([^)]+)\)$/i.exec(q))) {
    const table = m[1];
    const cols = m[2].split(',').map((c) => c.trim());
    return {
      run: (...vals) => {
        const row = {};
        cols.forEach((c, i) => {
          row[c] = vals[i];
        });
        put(table, row);
        return { changes: 1 };
      }
    };
  }

  if ((m = /^UPDATE (\w+) SET (.+) WHERE id = \?$/i.exec(q))) {
    const table = m[1];
    const cols = m[2].split(',').map((s) => s.split('=')[0].trim());
    return {
      run: (...vals) => {
        const id = vals[vals.length - 1];
        const row = find(table, id);
        if (!row) return { changes: 0 };
        cols.forEach((c, i) => {
          row[c] = vals[i];
        });
        put(table, row);
        return { changes: 1 };
      }
    };
  }

  if ((m = /^DELETE FROM (\w+) WHERE id = \?$/i.exec(q))) {
    const table = m[1];
    return {
      run: (id) => {
        drop(table, id);
        return { changes: 1 };
      }
    };
  }

  if ((m = /^SELECT \* FROM (\w+) WHERE id = \?$/i.exec(q))) {
    const table = m[1];
    return { get: (id) => find(table, id) };
  }

  if (/^SELECT COALESCE\(MAX\(seq\),0\) AS m FROM messages WHERE room_id = \?$/i.test(q)) {
    return {
      get: (roomId) =>
        state.messages
          .filter((x) => x.room_id === roomId)
          .reduce((acc, x) => Math.max(acc, Number(x.seq) || 0), 0)
          ? {
              m: state.messages
                .filter((x) => x.room_id === roomId)
                .reduce((acc, x) => Math.max(acc, Number(x.seq) || 0), 0)
            }
          : { m: 0 }
    };
  }

  if ((m = /^SELECT \* FROM agents ORDER BY position ASC, created_at ASC LIMIT (\d+)$/i.exec(q))) {
    return {
      all: () =>
        [...state.agents]
          .sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || String(a.created_at).localeCompare(String(b.created_at)))
          .slice(0, Number(m[1]))
    };
  }

  if (
    (m = /^SELECT filename, text FROM documents WHERE \(room_id = \? OR project_id = \?\) ORDER BY created_at DESC LIMIT (\d+)$/i.exec(
      q
    ))
  ) {
    return {
      all: (roomId, projectId) =>
        [...state.documents]
          .filter((d) => d.room_id === roomId || (projectId && d.project_id === projectId))
          .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
          .slice(0, Number(m[3]))
          .map((d) => ({ filename: d.filename, text: d.text }))
    };
  }

  if (
    /^SELECT content FROM messages WHERE room_id = \? AND status = 'done' AND author_type != 'user' ORDER BY seq DESC LIMIT \d+$/i.test(q)
  ) {
    const limit = Number(q.match(/LIMIT (\d+)$/i)[1]);
    return {
      all: (roomId) =>
        [...state.messages]
          .filter((m) => m.room_id === roomId && m.status === 'done' && m.author_type !== 'user')
          .sort((a, b) => b.seq - a.seq)
          .slice(0, limit)
          .map((m) => ({ content: m.content }))
    };
  }

  if (/^SELECT \* FROM messages WHERE room_id = \? AND status = 'done' ORDER BY seq ASC$/i.test(q)) {
    return {
      all: (roomId) =>
        [...state.messages].filter((x) => x.room_id === roomId && x.status === 'done').sort((a, b) => a.seq - b.seq)
    };
  }

  throw new Error(`unsupported statement in the browser store: ${q}`);
}

export const db = { prepare };

export function getSetting(key, fallback = null) {
  const row = find('settings', key);
  return row ? row.value : fallback;
}

export function setSetting(key, value) {
  put('settings', { key, value });
  return value;
}

export function nextSeq(_db, roomId) {
  const max = state.messages
    .filter((m) => m.room_id === roomId)
    .reduce((acc, m) => Math.max(acc, Number(m.seq) || 0), 0);
  return max + 1;
}

export function rowToAgent(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    roleLabel: row.role_label,
    avatar: row.avatar,
    color: row.color,
    instructions: row.instructions,
    provider: row.provider,
    baseUrl: row.base_url || '',
    model: row.model,
    temperature: row.temperature,
    maxTokens: row.max_tokens,
    isModerator: Boolean(row.is_moderator),
    position: row.position,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function rowToMessage(row) {
  if (!row) return null;
  return {
    id: row.id,
    roomId: row.room_id,
    seq: row.seq,
    authorType: row.author_type,
    agentId: row.agent_id,
    authorName: row.author_name,
    content: row.content,
    phase: row.phase,
    round: row.round,
    replyToId: row.reply_to_id,
    mentions: parseJson(row.mentions, []),
    provider: row.provider,
    baseUrl: row.base_url || '',
    model: row.model,
    tokensIn: row.tokens_in,
    tokensOut: row.tokens_out,
    costUsd: row.cost_usd,
    status: row.status,
    error: row.error,
    errorCode: row.error_code,
    createdAt: row.created_at,
    finishedAt: row.finished_at
  };
}

export function rowToRoom(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    question: row.question,
    language: row.language,
    status: row.status,
    phase: row.phase,
    round: row.round,
    config: parseJson(row.config, {}),
    participants: parseJson(row.participants, []),
    reportMd: row.report_md,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

const DEFAULT_AGENTS = [
  {
    name: 'باحث',
    role: 'researcher',
    role_label: 'Researcher',
    avatar: '🔎',
    color: '#0ea5e9',
    instructions:
      'أنت الباحث. مهمتك جمع الحقائق والأدلة والأرقام والمصادر المتاحة في سياق المشروع والمحادثة. افصل بوضوح بين ما هو مؤكد وما هو غير مؤكد، واذكر عندما تكون المعلومة غير موثوقة أو تحتاج تحققًا. لا تخترع أرقامًا أو مراجع.',
    temperature: 0.4
  },
  {
    name: 'معارض وناقد',
    role: 'critic',
    role_label: 'Critic',
    avatar: '🧨',
    color: '#ef4444',
    instructions:
      'أنت المعارض والناقد. مهمتك اختبار الافتراضات وكشف نقاط الضعف والتناقضات والثغرات في الحجج. اذكر الرسالة التي تنقدها برقمها. لا ترفض لمجرد الرفض: كل اعتراض يجب أن يوضح ما الذي سيتغير لو كان صحيحًا، وما الدليل الذي يقنعك.',
    temperature: 0.5
  },
  {
    name: 'خبير حلول',
    role: 'strategist',
    role_label: 'Strategist',
    avatar: '🧭',
    color: '#10b981',
    instructions:
      'أنت خبير الحلول. مهمتك التفكير في التنفيذ العملي والنتائج بعيدة المدى: الخطوات، الموارد، الترتيب، ما قد يسوء لاحقًا، وكيف نعرف أننا نجحنا. اربط كل توصية بخطوة تنفيذية واضحة، واقترح بدائل قابلة للتطبيق عندما تفشل الفكرة الأولى.',
    temperature: 0.65
  },
  {
    name: 'مدير النقاش',
    role: 'moderator',
    role_label: 'Moderator',
    avatar: '🎯',
    color: '#111827',
    instructions:
      'أنت مدير النقاش وصاحب القرار النهائي. مهمتك إدارة الحوار: توجيه الأسئلة لمن عنده الإجابة، منع التكرار، كشف النقاط غير المحسومة، ثم صياغة القرار النهائي بعدالة مع تبرير الاختيار. لا تفرض رأيك، ولخّص بإنصاف حتى الآراء المخالفة لك.',
    temperature: 0.4,
    is_moderator: 1
  }
];

function seed() {
  if (state.agents.length) return;
  const t = now();
  const seedProvider = (typeof window !== 'undefined' && window.__seedProvider) || 'free';
  const seedModel = seedProvider === 'stub' ? 'stub-fast' : 'openai';
  const projectId = uid('prj');
  put('projects', { id: projectId, name: 'عام', description: 'المشروع الافتراضي', context: '', created_at: t, updated_at: t });
  setSetting('default_project', projectId);
  DEFAULT_AGENTS.forEach((a, i) => {
    put('agents', {
      id: uid('agt'),
      name: a.name,
      role: a.role,
      role_label: a.role_label,
      avatar: a.avatar,
      color: a.color,
      instructions: a.instructions,
      provider: seedProvider,
      base_url: '',
      model: seedModel,
      temperature: a.temperature ?? 0.7,
      max_tokens: 700,
      is_moderator: a.is_moderator ? 1 : 0,
      position: i,
      created_at: t,
      updated_at: t
    });
  });
}
