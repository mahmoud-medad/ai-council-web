// Discussion engine: the five phases, real sequential orchestration, guards, and control
// (pause / resume / stop / interrupt). One run per room at a time.
import { now, uid, nextSeq, rowToRoom, rowToMessage, rowToAgent, parseJson } from './db.js';
import { streamChat, ProviderError } from './providers.js';
import { estimateCost } from './pricing.js';

const PASS_RE = /^\s*(\[PASS\]|\[pass\]|\[تخطي\]|\[تخطّي\]|PASS|pass)\s*\.?\s*$/;
const PHASE_LABELS = {
  1: { ar: 'تفكير مستقل', en: 'Independent thinking' },
  2: { ar: 'نقاش مفتوح', en: 'Open discussion' },
  3: { ar: 'مراجعة نقدية', en: 'Critical review' },
  4: { ar: 'رد على النقد', en: 'Rebuttal' },
  5: { ar: 'قرار نهائي', en: 'Final deliberation' }
};

class StopSignal extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

function clamp(n, lo, hi) {
  const v = Number(n);
  if (!Number.isFinite(v)) return lo;
  return Math.min(hi, Math.max(lo, Math.round(v)));
}

function normalize(text) {
  return String(text)
    .toLowerCase()
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function jaccard(a, b) {
  const A = new Set(normalize(a).split(' ').filter((w) => w.length > 2));
  const B = new Set(normalize(b).split(' ').filter((w) => w.length > 2));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter += 1;
  return inter / (A.size + B.size - inter);
}

function oneLine(text, max = 1200) {
  const s = String(text || '').replace(/\r/g, '').replace(/\n+/g, ' / ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export class Engine {
  constructor({ db, hub, getApiKey, catalog }) {
    this.db = db;
    this.hub = hub;
    this.getApiKey = getApiKey;
    this.catalog = catalog;
    this.controls = new Map();
  }

  control(roomId) {
    if (!this.controls.has(roomId)) {
      this.controls.set(roomId, {
        roomId,
        paused: false,
        stopped: false,
        running: false,
        abort: null,
        turns: 0,
        startedAt: null,
        wake: null
      });
    }
    return this.controls.get(roomId);
  }

  state(roomId) {
    const c = this.controls.get(roomId);
    if (!c) return { running: false, paused: false, turns: 0 };
    return { running: c.running, paused: c.paused, stopped: c.stopped, turns: c.turns, startedAt: c.startedAt };
  }

  pause(roomId) {
    const c = this.control(roomId);
    if (!c.running) return false;
    c.paused = true;
    this.setRoomStatus(roomId, 'paused');
    this.hub.broadcast(roomId, 'run.paused', {});
    return true;
  }

  resume(roomId) {
    const c = this.control(roomId);
    if (!c.running || !c.paused) return false;
    c.paused = false;
    this.setRoomStatus(roomId, 'running');
    this.hub.broadcast(roomId, 'run.resumed', {});
    if (c.wake) {
      const w = c.wake;
      c.wake = null;
      w();
    }
    return true;
  }

  stop(roomId, reason = 'stopped by user') {
    const c = this.control(roomId);
    if (!c.running) return false;
    c.stopped = true;
    c.stopReason = reason;
    if (c.abort) c.abort.abort();
    if (c.wake) {
      const w = c.wake;
      c.wake = null;
      w();
    }
    return true;
  }

  interrupt(roomId) {
    const c = this.control(roomId);
    if (!c.running || !c.abort) return false;
    c.abort.abort();
    return true;
  }

  setRoomStatus(roomId, status, extra = {}) {
    const sets = ['status = ?', 'updated_at = ?'];
    const vals = [status, now()];
    if (extra.phase != null) {
      sets.push('phase = ?');
      vals.push(extra.phase);
    }
    if (extra.round != null) {
      sets.push('round = ?');
      vals.push(extra.round);
    }
    vals.push(roomId);
    this.db.prepare(`UPDATE rooms SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }

  async checkpoint(roomId) {
    const c = this.control(roomId);
    if (c.stopped) throw new StopSignal(c.stopReason || 'stopped');
    while (c.paused) {
      await new Promise((resolve) => {
        c.wake = resolve;
      });
      if (c.stopped) throw new StopSignal(c.stopReason || 'stopped');
    }
  }

  loadRoom(roomId) {
    const row = this.db.prepare('SELECT * FROM rooms WHERE id = ?').get(roomId);
    return rowToRoom(row);
  }

  loadAgents(room) {
    const ids = room.participants || [];
    const agents = ids
      .map((id) => rowToAgent(this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id)))
      .filter(Boolean);
    if (agents.length) return agents;
    // fall back to the global agent library (oldest first)
    return this.db
      .prepare('SELECT * FROM agents ORDER BY position ASC, created_at ASC LIMIT 8')
      .all()
      .map(rowToAgent);
  }

  projectContext(room) {
    const project = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(room.projectId);
    const docs = this.db
      .prepare(
        `SELECT filename, text FROM documents WHERE (room_id = ? OR project_id = ?) ORDER BY created_at DESC LIMIT 5`
      )
      .all(room.id, room.projectId);
    return { project: project || null, docs };
  }

  insertMessage(fields) {
    const seq = nextSeq(this.db, fields.roomId);
    const id = fields.id || uid('msg');
    this.db
      .prepare(
        `INSERT INTO messages (id,room_id,seq,author_type,agent_id,author_name,content,phase,round,reply_to_id,mentions,provider,model,tokens_in,tokens_out,cost_usd,status,error,error_code,created_at,finished_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        id,
        fields.roomId,
        seq,
        fields.authorType,
        fields.agentId || null,
        fields.authorName || '',
        fields.content || '',
        fields.phase ?? null,
        fields.round ?? null,
        fields.replyToId || null,
        JSON.stringify(fields.mentions || []),
        fields.provider || null,
        fields.model || null,
        fields.tokensIn || 0,
        fields.tokensOut || 0,
        fields.costUsd ?? null,
        fields.status || 'done',
        fields.error || null,
        fields.errorCode || null,
        now(),
        fields.status === 'streaming' ? null : now()
      );
    return rowToMessage(this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id));
  }

  updateMessage(id, patch) {
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(patch)) {
      sets.push(`${k} = ?`);
      vals.push(v);
    }
    vals.push(id);
    this.db.prepare(`UPDATE messages SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    return rowToMessage(this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id));
  }

  transcript(roomId, { phase, excludeAgentId = null, onlyUser = false, limit = 40 } = {}) {
    let rows = this.db
      .prepare(`SELECT * FROM messages WHERE room_id = ? AND status = 'done' ORDER BY seq ASC`)
      .all(roomId)
      .map(rowToMessage);
    if (onlyUser) rows = rows.filter((m) => m.authorType === 'user');
    if (excludeAgentId) rows = rows.filter((m) => m.agentId !== excludeAgentId);
    if (phase === 1) rows = rows.filter((m) => m.authorType === 'user');
    if (rows.length > limit) rows = rows.slice(-limit);
    return rows;
  }

  formatTranscript(messages, lang) {
    const label = (m) => {
      const pl = PHASE_LABELS[m.phase] ? PHASE_LABELS[m.phase][lang] : '';
      const who = m.authorType === 'user' ? (lang === 'ar' ? 'المستخدم' : 'User') : m.authorName;
      return `${who}${pl ? ` (${pl})` : ''}`;
    };
    return messages.map((m) => `[#${m.seq}] ${label(m)}: ${oneLine(m.content)}`).join('\n');
  }

  buildPrompt({ room, agent, phase, round, rounds, directive, transcript, projectCtx }) {
    const lang = room.language === 'en' ? 'en' : 'ar';
    const rules =
      lang === 'ar'
        ? [
            'قواعد الغرفة:',
            '- اكتب بالعربية، بإيجاز وتركيز (٤-٨ أسطر أو نقاط قصيرة).',
            '- اقرأ الرسائل السابقة واستشهد برقم الرسالة مثل [#12] عند الرد على أحد.',
            '- يمكنك مناقشة وكيل آخر باسمه، أو الاعتراض عليه، أو سؤاله سؤالًا مباشرًا.',
            '- إن اقتنعت بغيره فغيّر رأيك وقل صراحة «غيّرت رأيي» مع السبب.',
            '- لا تكرر ما قيل. إن لم يكن لديك ما تضيفه الآن فاكتب فقط: [PASS]',
            '- لا تخترع مصادر أو أرقامًا. قل «لا أعرف» أو «يحتاج تحققًا» عند الشك.',
            '- استخدم Markdown عند الحاجة (قوائم، جداول، أكواد).'
          ].join('\n')
        : [
            'Room rules:',
            '- Write in English, concise (4-8 lines or short bullets).',
            '- Read earlier messages and cite message numbers like [#12] when replying.',
            '- You may address another agent by name, challenge them, or ask them a direct question.',
            '- If you are persuaded, change your position and say "I changed my mind" with the reason.',
            '- Do not repeat what was said. If you have nothing to add, reply with exactly: [PASS]',
            '- Never invent sources or numbers. Say "I do not know" or "needs verification" when unsure.',
            '- Use Markdown when useful (lists, tables, code).'
          ].join('\n');

    const persona =
      lang === 'ar'
        ? `أنت «${agent.name}» (${agent.roleLabel || agent.role}).\n${agent.instructions}\n\n${rules}`
        : `You are "${agent.name}" (${agent.roleLabel || agent.role}).\n${agent.instructions}\n\n${rules}`;

    const parts = [];
    parts.push(lang === 'ar' ? 'السؤال الأصلي:' : 'Original question:');
    parts.push(room.question || (lang === 'ar' ? '(لم يُكتب سؤال)' : '(no question given)'));
    parts.push('');
    if (projectCtx.project && (projectCtx.project.context || projectCtx.project.description)) {
      parts.push(lang === 'ar' ? 'سياق المشروع:' : 'Project context:');
      parts.push(`${projectCtx.project.name}: ${projectCtx.project.context || projectCtx.project.description}`);
      parts.push('');
    }
    if (projectCtx.docs.length) {
      parts.push(lang === 'ar' ? 'مستندات المشروع (مقتطفات):' : 'Project documents (excerpts):');
      for (const d of projectCtx.docs) {
        parts.push(`--- ${d.filename} ---`);
        parts.push(String(d.text || '').slice(0, 2500));
      }
      parts.push('');
    }
    if (transcript.length) {
      parts.push(lang === 'ar' ? 'المحادثة المشتركة (مرقّمة):' : 'Shared conversation (numbered):');
      parts.push(this.formatTranscript(transcript, lang));
      parts.push('');
    } else {
      parts.push(lang === 'ar' ? '(لا توجد رسائل سابقة)' : '(no earlier messages)');
      parts.push('');
    }
    parts.push(lang === 'ar' ? `مهمتك الآن: ${directive}` : `Your task now: ${directive}`);
    return [
      { role: 'system', content: persona },
      { role: 'user', content: parts.join('\n') }
    ];
  }

  directiveFor({ phase, round, rounds, lang, critiqueSeq, critiqueAuthor }) {
    if (lang === 'ar') {
      switch (phase) {
        case 1:
          return 'المرحلة 1 — تفكير مستقل: هذه أول مشاركة لك ولن ترى ردود الآخرين. اكتب موقفك الأولي: موقفك في سطرين، ثم أهم حجتين، ثم أكبر خطر تراه.';
        case 2:
          return `المرحلة 2 — نقاش مفتوح (الجولة ${round} من ${rounds}): اقرأ ما قاله الآخرون وردّ على نقطة محددة برقم رسالتها. اعترض أو اسأل أو صحّح خطأً. لا تكرر ما قيل. إن لم يكن لديك ما تضيفه اكتب [PASS].`;
        case 3:
          return 'المرحلة 3 — مراجعة نقدية: حدد التناقضات والمعلومات الناقصة والحجج الضعيفة، بالاستشهاد بأرقام الرسائل. اذكر صراحةً ما الدليل الذي يغيّر رأيك.';
        case 4:
          return `المرحلة 4 — الرد على النقد: ردّ على المراجعة النقدية [#${critiqueSeq}] من ${critiqueAuthor} تحديدًا: ما تقبله، وما ترفضه ولماذا، وما تعدّله في موقفك. إن تغيّر رأيك قل ذلك صراحة.`;
        case 5:
          return [
            'المرحلة 5 — القرار النهائي: اكتب التقرير النهائي كاملًا بالعناوين التالية بالضبط وبالترتيب:',
            '## السؤال الأصلي',
            '## ملخص موقف كل وكيل',
            '## الحجج الرئيسية',
            '## نقاط الاتفاق',
            '## نقاط الاختلاف',
            '## أسئلة غير محلولة',
            '## المخاطر ونقاط الضعف',
            '## التوصية النهائية',
            '## خطة تنفيذ عملية',
            '## مستوى الثقة وحدود الأدلة',
            '## لماذا هذا الحل أفضل من البدائل',
            'استخدم فقط ما قيل فعلاً في النقاش، واذكر أسماء الوكلاء. لا تخترع مصادر.'
          ].join('\n');
        default:
          return 'أضف ما تراه مفيدًا.';
      }
    }
    switch (phase) {
      case 1:
        return 'Phase 1 - independent thinking: this is your first message and you cannot see other replies. State your position in two lines, your two strongest arguments, and the biggest risk you see.';
      case 2:
        return `Phase 2 - open discussion (round ${round} of ${rounds}): read what others said and reply to one specific point by its message number. Challenge, ask, or correct. Do not repeat. If you have nothing to add, reply [PASS].`;
      case 3:
        return 'Phase 3 - critical review: identify contradictions, missing information and weak arguments, citing message numbers. State plainly what evidence would change your mind.';
      case 4:
        return `Phase 4 - rebuttal: respond to the critical review [#${critiqueSeq}] by ${critiqueAuthor}: what you accept, what you reject and why, what you revise. Say so if you changed your mind.`;
      case 5:
        return [
          'Phase 5 - final deliberation: write the complete final report with exactly these headings, in order:',
          '## Original question',
          "## Summary of each agent's position",
          '## Main arguments',
          '## Points of agreement',
          '## Points of disagreement',
          '## Unresolved questions',
          '## Risks and weaknesses',
          '## Final recommendation',
          '## Practical implementation plan',
          '## Confidence level and evidence limits',
          '## Why this is better than the alternatives',
          'Use only what was actually said in the discussion, name the agents, and invent no sources.'
        ].join('\n');
      default:
        return 'Add anything useful.';
    }
  }

  async runTurn({ room, agent, phase, round, directive, replyToId = null, transcript, projectCtx, rounds }) {
    const ctl = this.control(room.id);
    await this.checkpoint(room.id);
    if (ctl.turns >= (room.config.maxTurns || 40)) throw new StopSignal('turn budget reached');
    ctl.turns += 1;

    const lang = room.language === 'en' ? 'en' : 'ar';
    this.hub.broadcast(room.id, 'agent.status', { agentId: agent.id, status: 'thinking', phase, round });
    const messages = this.buildPrompt({ room, agent, phase, round, rounds, directive, transcript, projectCtx });

    let message = this.insertMessage({
      roomId: room.id,
      authorType: agent.isModerator ? 'moderator' : 'agent',
      agentId: agent.id,
      authorName: agent.name,
      content: '',
      phase,
      round,
      replyToId,
      provider: agent.provider,
      model: agent.model,
      status: 'streaming'
    });
    this.hub.broadcast(room.id, 'message.start', { message });

    const ac = new AbortController();
    ctl.abort = ac;
    let buffer = '';
    let accum = '';
    let lastFlush = 0;
    const flush = (force) => {
      const t = Date.now();
      if (!force && t - lastFlush < 80) return;
      lastFlush = t;
      this.hub.broadcast(room.id, 'message.delta', { id: message.id, delta: buffer });
      buffer = '';
    };

    try {
      const apiKey = agent.provider === 'stub' ? null : await this.getApiKey(agent.provider);
      const res = await streamChat({
        provider: agent.provider,
        model: agent.model,
        apiKey,
        baseUrl: agent.baseUrl,
        messages,
        temperature: agent.temperature,
        maxTokens: agent.maxTokens,
        signal: ac.signal,
        agentName: agent.name,
        onDelta: (d) => {
          buffer += d;
          accum += d;
          flush(false);
        }
      });
      flush(true);
      const text = String(res.text || '').trim();

      if (!text) {
        message = this.updateMessage(message.id, {
          status: 'error',
          error: lang === 'ar' ? 'المزود رجع ردًا فارغًا.' : 'Provider returned an empty reply.',
          error_code: 'empty_response',
          finished_at: now()
        });
        this.hub.broadcast(room.id, 'message.error', { message });
        this.hub.broadcast(room.id, 'agent.status', { agentId: agent.id, status: 'error', phase, round });
        return { message, passed: false, failed: true };
      }

      if (PASS_RE.test(text)) {
        message = this.updateMessage(message.id, { status: 'skipped', content: '', finished_at: now() });
        this.db
          .prepare('INSERT INTO passes (id,room_id,agent_id,phase,round,reason,created_at) VALUES (?,?,?,?,?,?,?)')
          .run(uid('pass'), room.id, agent.id, phase, round, 'agent had nothing to add', now());
        this.hub.broadcast(room.id, 'message.skipped', { message });
        this.hub.broadcast(room.id, 'agent.status', { agentId: agent.id, status: 'idle', phase, round });
        return { message, passed: true, failed: false };
      }

      const cost = estimateCost(this.catalog, agent.provider, agent.model, res.usage);
      const mentions = this.findMentions(text, room, agent);
      message = this.updateMessage(message.id, {
        content: text,
        status: 'done',
        tokens_in: res.usage?.input_tokens || 0,
        tokens_out: res.usage?.output_tokens || 0,
        cost_usd: cost,
        mentions: JSON.stringify(mentions),
        finished_at: now()
      });
      this.hub.broadcast(room.id, 'message.done', { message });
      this.hub.broadcast(room.id, 'agent.status', {
        agentId: agent.id,
        status: phase === 5 ? 'finished' : 'idle',
        phase,
        round
      });
      return { message, passed: false, failed: false };
    } catch (err) {
      flush(true);
      const aborted = err instanceof ProviderError && err.code === 'aborted';
      const info = err instanceof ProviderError ? err.toJSON() : { message: err.message, code: 'engine_error' };
      message = this.updateMessage(message.id, {
        status: aborted ? 'interrupted' : 'error',
        content: accum.slice(0, 20000),
        error: aborted
          ? lang === 'ar'
            ? 'تم إيقاف هذا الرد بناءً على طلب المستخدم.'
            : 'This reply was interrupted by the user.'
          : `${info.code}: ${info.message}`,
        error_code: info.code || 'error',
        finished_at: now()
      });
      this.hub.broadcast(room.id, 'message.error', { message, provider: agent.provider, model: agent.model });
      this.hub.broadcast(room.id, 'agent.status', { agentId: agent.id, status: 'error', phase, round });
      return { message, passed: false, failed: true, aborted };
    } finally {
      ctl.abort = null;
    }
  }

  findMentions(text, room, self) {
    const agents = this.loadAgents(room);
    const found = [];
    for (const a of agents) {
      if (a.id === self.id) continue;
      if (text.includes(`@${a.name}`) || text.includes(a.name)) found.push(a.name);
    }
    return [...new Set(found)];
  }

  isRepetitive(text, roomId) {
    const recent = this.db
      .prepare(`SELECT content FROM messages WHERE room_id = ? AND status = 'done' AND author_type != 'user' ORDER BY seq DESC LIMIT 6`)
      .all(roomId);
    return recent.some((r) => jaccard(text, r.content) > 0.82);
  }

  async start(roomId) {
    const c = this.control(roomId);
    if (c.running) return { ok: false, error: 'a discussion is already running in this room' };
    const room = this.loadRoom(roomId);
    if (!room) return { ok: false, error: 'room not found' };
    c.running = true;
    c.stopped = false;
    c.paused = false;
    c.turns = 0;
    c.startedAt = now();
    c.stopReason = null;
    this.run(roomId).catch((err) => {
      // The run loop reports its own failures; this is the last line of defence.
      this.hub.broadcast(roomId, 'run.error', { message: err?.message || String(err) });
      this.setRoomStatus(roomId, 'error');
    }).finally(() => {
      c.running = false;
      c.paused = false;
      this.controls.set(roomId, c);
    });
    return { ok: true };
  }

  async run(roomId) {
    const room = this.loadRoom(roomId);
    const lang = room.language === 'en' ? 'en' : 'ar';
    const config = {
      rounds: clamp(room.config.rounds ?? 2, 1, 10),
      maxTurns: clamp(room.config.maxTurns ?? 40, 6, 120)
    };
    const agents = this.loadAgents(room);
    const moderator = agents.find((a) => a.isModerator) || agents[agents.length - 1];
    const members = agents.filter((a) => a.id !== moderator?.id);
    if (!moderator) {
      this.setRoomStatus(roomId, 'error');
      this.hub.broadcast(roomId, 'run.error', {
        message: lang === 'ar' ? 'لا يوجد منسق في الغرفة.' : 'This room has no moderator.'
      });
      return;
    }
    if (!members.length) {
      this.setRoomStatus(roomId, 'error');
      this.hub.broadcast(roomId, 'run.error', {
        message: lang === 'ar' ? 'أضف وكيلًا واحدًا على الأقل غير المنسق.' : 'Add at least one non-moderator agent.'
      });
      return;
    }

    const planned = members.length + config.rounds * members.length + 1 + members.length + 1;
    let effectiveRounds = config.rounds;
    if (planned > config.maxTurns) {
      effectiveRounds = Math.max(1, Math.floor((config.maxTurns - members.length - 2) / Math.max(1, members.length)));
      this.hub.broadcast(roomId, 'run.note', {
        message:
          lang === 'ar'
            ? `تم تقليل الجولات إلى ${effectiveRounds} لتبقى داخل سقف ${config.maxTurns} دورًا.`
            : `Rounds reduced to ${effectiveRounds} to stay within the ${config.maxTurns}-turn cap.`
      });
    }

    const projectCtx = this.projectContext(room);
    this.setRoomStatus(roomId, 'running', { phase: 1, round: 0 });
    this.hub.broadcast(roomId, 'run.started', {
      config: { ...config, rounds: effectiveRounds },
      members: members.map((m) => ({ id: m.id, name: m.name, role: m.role })),
      moderator: { id: moderator.id, name: moderator.name }
    });

    let consecutiveFailures = 0;
    const speak = async (agent, phase, round, directive, opts = {}) => {
      const transcript = opts.transcript ?? this.transcript(roomId, { phase, excludeAgentId: opts.excludeAgentId || null, limit: 40 });
      const res = await this.runTurn({
        room,
        agent,
        phase,
        round,
        directive,
        replyToId: opts.replyToId || null,
        transcript,
        projectCtx,
        rounds: effectiveRounds
      });
      if (res.failed) consecutiveFailures += 1;
      else consecutiveFailures = 0;
      if (consecutiveFailures >= 2) {
        throw new StopSignal(
          lang === 'ar'
            ? 'توقف النقاش بعد فشل استدعاءين متتاليين للموديل — راجع المفاتيح والإعدادات.'
            : 'Stopped after two consecutive model-call failures - check keys and settings.'
        );
      }
      return res;
    };

    const setPhase = (phase, round = 0) => {
      this.setRoomStatus(roomId, 'running', { phase, round });
      this.hub.broadcast(roomId, 'phase', {
        phase,
        round,
        rounds: effectiveRounds,
        label: PHASE_LABELS[phase]?.[lang] || ''
      });
    };

    try {
      // ---------- Phase 1: independent thinking ----------
      setPhase(1, 0);
      for (const agent of members) {
        await speak(agent, 1, 0, this.directiveFor({ phase: 1, lang }), { transcript: this.transcript(roomId, { phase: 1 }) });
      }

      // ---------- Phase 2: open discussion ----------
      let converged = false;
      const passStreak = new Map();
      for (let round = 1; round <= effectiveRounds && !converged; round += 1) {
        setPhase(2, round);
        const order = members.slice((round - 1) % members.length).concat(members.slice(0, (round - 1) % members.length));
        let spoke = 0;
        for (const agent of order) {
          await this.checkpoint(roomId);
          if ((passStreak.get(agent.id) || 0) >= 2) continue;
          const directive = this.directiveFor({ phase: 2, round, rounds: effectiveRounds, lang });
          let res = await speak(agent, 2, round, directive);
          if (!res.passed && !res.failed && this.isRepetitive(res.message.content, roomId)) {
            const retry = await this.runTurn({
              room,
              agent,
              phase: 2,
              round,
              directive: `${directive}\n\n${
                lang === 'ar'
                  ? 'تنبيه: ردك السابق كرر ما قيل. أضف نقطة جديدة أو اكتب [PASS].'
                  : 'Note: your previous reply repeated earlier points. Add something new or reply [PASS].'
              }`,
              replyToId: null,
              transcript: this.transcript(roomId, { phase: 2, limit: 40 }),
              projectCtx,
              rounds: effectiveRounds
            });
            if (retry.message?.status === 'done') {
              this.updateMessage(res.message.id, { status: 'skipped', content: '', error_code: 'repetition', error: 'repetitive draft replaced', finished_at: now() });
              this.hub.broadcast(roomId, 'message.skipped', { message: { id: res.message.id } });
              res = retry;
            }
          }
          if (res.passed) passStreak.set(agent.id, (passStreak.get(agent.id) || 0) + 1);
          else if (res.message?.status === 'done') {
            passStreak.set(agent.id, 0);
            spoke += 1;
          }
        }
        if (spoke === 0) {
          converged = true;
          this.hub.broadcast(roomId, 'run.note', {
            message:
              lang === 'ar'
                ? 'لم يضف أحد شيئًا جديدًا في هذه الجولة، فانتقلنا للمراجعة النقدية.'
                : 'Nobody added anything new this round, moving to critical review.'
          });
        }
        // Moderator steering after each round
        await speak(
          moderator,
          2,
          round,
          lang === 'ar'
            ? `توجيه المنسق (بعد الجولة ${round}): حدد باختصار ما تم حسمه، وما بقي خلافًا، ومن يجب أن يجيب بعد ذلك. لا تكرر كلام الآخرين.`
            : `Moderator steer (after round ${round}): state briefly what is settled, what is still contested, and who should answer next. Do not repeat others.`
        );
      }

      // ---------- Phase 3: critical review ----------
      setPhase(3, effectiveRounds);
      const critic = members.find((m) => m.role === 'critic') || members[2] || members[0];
      const critique = await speak(critic, 3, effectiveRounds, this.directiveFor({ phase: 3, lang }));
      const critiqueSeq = critique.message?.seq;

      // ---------- Phase 4: rebuttal ----------
      setPhase(4, effectiveRounds);
      for (const agent of members.filter((m) => m.id !== critic.id)) {
        await this.checkpoint(roomId);
        await speak(
          agent,
          4,
          effectiveRounds,
          this.directiveFor({ phase: 4, lang, critiqueSeq, critiqueAuthor: critic.name }),
          { replyToId: critique.message?.id || null }
        );
      }

      // ---------- Phase 5: final deliberation ----------
      setPhase(5, effectiveRounds);
      const finalRes = await speak(moderator, 5, effectiveRounds, this.directiveFor({ phase: 5, lang }));
      if (finalRes.message?.status === 'done') {
        this.db.prepare('UPDATE rooms SET report_md = ?, updated_at = ? WHERE id = ?').run(finalRes.message.content, now(), roomId);
        this.hub.broadcast(roomId, 'report.ready', { messageId: finalRes.message.id });
      }

      this.setRoomStatus(roomId, 'done');
      this.hub.broadcast(roomId, 'run.done', { turns: this.control(roomId).turns });
    } catch (err) {
      if (err instanceof StopSignal) {
        const stopped = this.control(roomId).stopReason || 'stopped';
        const budget = /budget/.test(err.reason || '');
        this.setRoomStatus(roomId, budget ? 'done' : 'stopped');
        this.hub.broadcast(roomId, budget ? 'run.done' : 'run.stopped', {
          reason: err.reason,
          message:
            lang === 'ar'
              ? budget
                ? 'انتهى سقف الأدوار المسموح.'
                : `أُوقف النقاش: ${err.reason}`
              : budget
                ? 'Turn budget reached.'
                : `Discussion stopped: ${err.reason}`
        });
      } else {
        console.error('[engine]', err && (err.stack || err.message || err));
        this.setRoomStatus(roomId, 'error');
        this.hub.broadcast(roomId, 'run.error', { message: err?.message || String(err) });
      }
    }
  }
}
