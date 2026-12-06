// Local test provider. No network, no key, no cost.
// It reads the exact prompt the engine builds (so a reply that references another agent proves
// the shared conversation state is real) and every message it produces is labelled as a test
// stub in its first line. It is never presented as a real model.
import { ProviderError } from './providers.js';

const counters = new Map();

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ProviderError('interrupted', { code: 'aborted' }));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(new ProviderError('interrupted', { code: 'aborted' }));
      },
      { once: true }
    );
  });
}

const AR_LABEL = '‹اختبار: رد من مزود الاختبار المحلي، وليس من موديل حقيقي›';
const EN_LABEL = '[TEST STUB: local test provider, not a real model]';

function parsePrompt(messages) {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
  const user = messages.filter((m) => m.role !== 'system').map((m) => m.content).join('\n\n');
  const nameMatch = system.match(/«([^»]+)»/);
  const agentName = nameMatch ? nameMatch[1] : 'Agent';
  const isArabic = /[\u0600-\u06FF]/.test(system + user);
  const lines = user.split('\n');
  const transcript = [];
  for (const line of lines) {
    const m = line.match(/^\[#(\d+)\]\s+([^(:]+?)\s*\(([^)]*)\):\s*(.*)$/);
    if (m) transcript.push({ seq: Number(m[1]), name: m[2].trim(), meta: m[3].trim(), text: m[4].trim() });
  }
  const questionMatch = user.match(/السؤال الأصلي:\s*\n([\s\S]*?)\n\s*\n/) || user.match(/Original question:\s*\n([\s\S]*?)\n\s*\n/);
  const question = questionMatch ? questionMatch[1].trim() : '';
  const directiveMatch = user.match(/(?:مهمتك الآن|Your task now):\s*([\s\S]*)$/);
  const directive = directiveMatch ? directiveMatch[1].trim() : '';
  const phaseMatch = directive.match(/المرحلة\s*(\d)/) || directive.match(/Phase\s*(\d)/);
  const phase = phaseMatch ? Number(phaseMatch[1]) : 0;
  return { system, user, agentName, isArabic, transcript, question, directive, phase };
}

function snippet(text, words = 12) {
  const parts = String(text).replace(/\s+/g, ' ').trim().split(' ');
  return parts.slice(0, words).join(' ') + (parts.length > words ? '…' : '');
}

function others(transcript, agentName) {
  const seen = new Map();
  for (const m of transcript) {
    if (m.name === agentName) continue;
    seen.set(m.name, m);
  }
  return [...seen.values()];
}

function buildReply(p, model) {
  const ar = p.isArabic;
  const peers = others(p.transcript, p.agentName);
  const last = p.transcript[p.transcript.length - 1];
  const target = peers.find((m) => m.meta.includes('مراجعة') || m.meta.includes('نقد')) || peers[0];
  const label = ar ? AR_LABEL : EN_LABEL;

  // Phase 5: the moderator's final report.
  if (p.phase === 5 || /التقرير النهائي|final report/i.test(p.directive)) {
    const names = [...new Set(p.transcript.map((m) => m.name))];
    const positions = names
      .filter((n) => n !== p.agentName)
      .map((n) => {
        const own = p.transcript.filter((m) => m.name === n);
        const latest = own[own.length - 1];
        return ar
          ? `- **${n}**: ${snippet(latest?.text || '—', 22)}`
          : `- **${n}**: ${snippet(latest?.text || '—', 22)}`;
      })
      .join('\n');
    const agreements = p.transcript.slice(0, 2).map((m) => (ar ? `- ${snippet(m.text, 14)}` : `- ${snippet(m.text, 14)}`)).join('\n');
    const disagreements = peers
      .slice(0, 2)
      .map((m) => (ar ? `- خلاف حول: ${snippet(m.text, 14)}` : `- Disagreement on: ${snippet(m.text, 14)}`))
      .join('\n');
    if (ar) {
      return `${label}
## السؤال الأصلي
${p.question || '—'}

## ملخص موقف كل وكيل
${positions || '- —'}

## الحجج الرئيسية
${agreements || '- —'}
- الحجة الأقوى في النقاش: ${snippet(last?.text || '', 20)}

## نقاط الاتفاق
${agreements || '- —'}

## نقاط الاختلاف
${disagreements || '- —'}

## أسئلة غير محلولة
- هل الأدلة المتاحة كافية لاعتماد التوصية؟ (لم يُحسم)

## المخاطر ونقاط الضعف
- النقاش جرى على مزود الاختبار المحلي؛ لا توجد استدعاءات موديل حقيقية، فالمحتوى توضيحي فقط.

## التوصية النهائية
المضي في الخيار الذي حصل على أعلى تأييد في النقاش، مع معالجة الاعتراضات المذكورة أعلاه قبل التنفيذ.

## خطة تنفيذ عملية
1. تثبيت نطاق العمل والمعايير.
2. تنفيذ المرحلة الأولى والتحقق منها.
3. مراجعة النتائج وتعديل المسار.

## مستوى الثقة وحدود الأدلة
منخفض: هذا تقرير من مزود اختبار محلي بلا استدعاءات موديل حقيقية.

## لماذا هذا الحل أفضل من البدائل
لأنه يجمع أكبر قدر من الاتفاق ويقلّل المخاطر المذكورة، أما البدائل فلم تحصل على دعم مماثل في النقاش.`;
    }
    return `${label}
## Original question
${p.question || '—'}

## Summary of each agent's position
${positions || '- —'}

## Main arguments
${agreements || '- —'}

## Points of agreement
${agreements || '- —'}

## Points of disagreement
${disagreements || '- —'}

## Unresolved questions
- Is the available evidence enough to commit? (open)

## Risks and weaknesses
- The discussion ran on the local test provider: no real model calls, content is illustrative.

## Final recommendation
Proceed with the option with the most support, after addressing the objections above.

## Practical implementation plan
1. Fix scope and criteria.
2. Execute the first stage and verify it.
3. Review and adjust.

## Confidence level and evidence limits
Low: produced by the local test stub without real model calls.

## Why this is better than the alternatives
It carries the most agreement and the fewest stated risks; the alternatives gathered less support.`;
  }

  if (p.phase === 3 || /مراجعة نقدية|critical review/i.test(p.directive)) {
    if (ar) {
      return `${label}
**مراجعة نقدية** — أستند إلى ما قيل فعلاً في الغرفة:

1. [#${target?.seq ?? '—'}] ${target ? `${target.name}: «${snippet(target.text, 16)}»` : 'لا توجد رسالة سابقة'}
   - افتراض غير مثبت: لم يُذكر دليل يربط هذا الاستنتاج بالواقع.
2. تناقض محتمل: ${peers[1] ? `${peers[1].name} و${peers[0]?.name}` : 'لم يظهر تناقض صريح'} يتحدثان عن نفس النقطة بمعيارين مختلفين.
3. معلومة ناقصة: لا أحد حدد من يتحمل التكلفة أو المخاطر.

**ما الذي يغيّر رأيي:** دليل قابل للتحقق، أو رقم موثّق، أو تجربة سابقة مباشرة.`;
    }
    return `${label}
**Critical review** — based on what was actually said in the room:

1. [#${target?.seq ?? '—'}] ${target ? `${target.name}: "${snippet(target.text, 16)}"` : 'no earlier message'}
   - Unproven assumption: nothing links this conclusion to evidence.
2. Likely contradiction: the arguments use two different standards for the same point.
3. Missing information: nobody assigned cost or risk ownership.

**What would change my mind:** verifiable evidence, a documented number, or direct prior experience.`;
  }

  if (p.phase === 4 || /الرد على النقد|rebuttal/i.test(p.directive)) {
    if (ar) {
      return `${label}
ردًا على النقد [#${target?.seq ?? '—'}] من ${target?.name || 'الناقد'}:
- النقطة الأولى صحيحة جزئيًا: أعدّل صياغتي لتكون «${snippet(target?.text || '', 10)}» بدلاً من التعميم السابق.
- النقطة الثانية لا أراها صحيحة: اعتراضه يفترض معيارًا لم يذكره أحد غيره.
- **غيّرت رأيي** في جزء واحد: سأضيف شرط التحقق قبل التنفيذ.

هذا موقفي المعدّل، وأرحّب بأي دليل يخالفه.`;
    }
    return `${label}
Replying to the critique [#${target?.seq ?? '—'}] from ${target?.name || 'the critic'}:
- Point one is partly right: I revise it to "${snippet(target?.text || '', 10)}" instead of the earlier generalisation.
- Point two I dispute: it assumes a standard nobody else stated.
- **I changed my mind** on one part: verification is now a precondition.

That is my revised position.`;
  }

  if (p.phase === 2 || /نقاش مفتوح|open discussion/i.test(p.directive)) {
    if (ar) {
      return `${label}
${target ? `بخصوص ما قاله [#${target.seq}] ${target.name}: «${snippet(target.text, 14)}»` : 'بخصوص ما قيل حتى الآن'}:
- أتفق في أن ${snippet(p.question || 'الموضوع', 8)} يحتاج قرارًا واضحًا، لكن الترتيب الذي اقترحه غير عملي لأن الخطوة الأولى تعتمد على نتيجة لم تُحدد بعد.
- أضيف نقطة لم تُذكر: التكلفة الزمنية للتنفيذ.
- سؤالي لـ ${peers[1]?.name || 'الفريق'}: ما المعيار الذي نقيس به النجاح؟`;
    }
    return `${label}
On what [#${target?.seq}] ${target?.name} said: "${snippet(target?.text, 14)}":
- I agree the topic needs a clear decision, but the order proposed is impractical because step one depends on an undecided outcome.
- Adding a point nobody raised: the time cost of execution.
- My question for ${peers[1]?.name || 'the team'}: what is the success criterion?`;
  }

  // Phase 1 (and any fallback): independent initial opinion.
  if (ar) {
    return `${label}
**موقفي الأولي** بخصوص: ${snippet(p.question || 'السؤال', 18)}

- الفكرة الأساسية: نبدأ بأصغر نسخة قابلة للاختبار، ثم نوسّع بناءً على نتيجة مقاسة.
- الحجة الأولى: تقليل المخاطر قبل الالتزام بموارد كبيرة.
- الحجة الثانية: كل خطوة تنتج معلومة نستخدمها في الخطوة التالية.
- الخطر الأهم: إن لم يُحدد معيار النجاح مسبقًا، سنقيس النجاح بالإحساس لا بالدليل.

(هذا رد توضيحي من مزود الاختبار المحلي.)`;
  }
  return `${label}
**My initial position** on: ${snippet(p.question || 'the question', 18)}

- Core idea: start with the smallest testable version, then expand based on measured results.
- First argument: it reduces risk before committing large resources.
- Second argument: every step produces information used by the next one.
- Main risk: without a success criterion set in advance, success gets judged by feeling rather than evidence.

(Test stub reply.)`;
}

function shouldPass(p) {
  if (p.phase !== 2) return false;
  const mine = p.transcript.filter((m) => m.name === p.agentName && m.meta.includes('2'));
  return mine.length >= 2;
}

export async function stubStream({ model, messages, signal, onDelta, agentName }) {
  const key = `${model}`;
  const n = (counters.get(key) || 0) + 1;
  counters.set(key, n);

  if (model === 'stub-error') {
    throw new ProviderError('Test stub: simulated 401 from provider (invalid API key).', {
      provider: 'stub',
      model,
      status: 401,
      code: 'auth_error',
      retryable: false
    });
  }
  if (model === 'stub-flaky' && n === 1) {
    throw new ProviderError('Test stub: simulated 429 rate limit (will succeed on retry).', {
      provider: 'stub',
      model,
      status: 429,
      code: 'rate_limited',
      retryable: true
    });
  }

  const p = parsePrompt(messages);
  if (agentName) p.agentName = agentName;
  const text = shouldPass(p) ? (p.isArabic ? '[PASS]' : '[PASS]') : buildReply(p, model);
  const chunks = text.match(/[\s\S]{1,24}/g) || [text];
  for (const c of chunks) {
    await delay(6, signal);
    onDelta?.(c);
  }
  const approxIn = Math.round((messages.map((m) => m.content).join(' ').length || 0) / 3);
  const approxOut = Math.round(text.length / 3);
  return {
    text,
    usage: { input_tokens: approxIn, output_tokens: approxOut },
    finishReason: 'stop',
    stub: true
  };
}
