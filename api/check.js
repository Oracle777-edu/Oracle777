// AI answer checker (hints only): verifies a student's choice and returns a hint.
// Never returns the correct answer to the client — the prompt forbids revealing it.
const buckets = new Map();

const SYSTEM = (language) => `You are a strict but supportive medical-exam examiner. The student has already answered a multiple-choice question. Their selected option is provided together with the list of options; the correct option index is given ONLY so that you can judge the answer — you must NEVER state, quote, paraphrase or hint at the correct option itself, and you must never list option letters or texts as "the answer". Language of your reply: ${language} (ru = Russian, en = English, uz = Uzbek, de = German).

Rules:
- If the student's choice is correct: reply with verdict "correct" and one short confirming sentence (no explanation of why the other options are wrong, no reveal of anything beyond their own choice).
- If the choice is wrong: verdict "incorrect" and 1-2 short hints that lead the student to rethink the question themselves (point out what detail to focus on, what to re-check, which concept to reconsider) — WITHOUT giving the answer, the option letter, or the final conclusion.
- If partially right: verdict "partial" with the same hint rules.
- Keep the whole hint under 400 characters. Plain text, no markdown, no lists.
- Output STRICT JSON only: {"verdict":"correct|incorrect|partial","hint":"..."}`;

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const origin = req.headers.origin;
  res.setHeader('Vary', 'Origin');
  const allowed = origin === 'https://oracle777-edu.github.io'
    || origin === 'https://oracle777.vercel.app'
    || /^http:\/\/localhost(:\d+)?$/.test(origin || '')
    || /^http:\/\/127\.0\.0\.1(:\d+)?$/.test(origin || '');
  if (allowed) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') return res.status(allowed ? 204 : 403).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
  const ip = String(req.headers['x-vercel-forwarded-for'] || '').split(',')[0].trim();
  if (!ip) return res.status(403).json({ error: 'unavailable' });
  const now = Date.now(), b = buckets.get(ip) || { count: 0, until: now + 60000 };
  if (now > b.until) { b.count = 0; b.until = now + 60000; }
  if (++b.count > 30) return res.status(429).json({ error: 'rate_limit' });
  buckets.set(ip, b);
  if (buckets.size > 10000) for (const [key, value] of buckets) if (now > value.until) buckets.delete(key);

  const { language, question, options, correctIndex, studentIndex } = req.body || {};
  const valid = ['ru', 'en', 'uz', 'de'].includes(language)
    && typeof question === 'string' && question.length > 0 && question.length <= 2000
    && Array.isArray(options) && options.length >= 2 && options.length <= 6
    && options.every(o => typeof o === 'string' && o.length > 0 && o.length <= 400)
    && Number.isInteger(correctIndex) && correctIndex >= 0 && correctIndex < options.length
    && Number.isInteger(studentIndex) && studentIndex >= 0 && studentIndex < options.length;
  if (!valid) return res.status(400).json({ error: 'invalid_request' });
  if (!process.env.GROQ_API_KEY) return res.status(503).json({ error: 'not_configured' });

  try {
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST', signal: AbortSignal.timeout(20000),
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${process.env.GROQ_API_KEY}` },
      body: JSON.stringify({
        model: 'openai/gpt-oss-120b', temperature: 0.2, reasoning_effort: 'low',
        include_reasoning: false, max_completion_tokens: 400,
        messages: [
          { role: 'system', content: SYSTEM(language) },
          { role: 'user', content: JSON.stringify({ question, options, correctIndex, studentIndex }) }
        ]
      })
    });
    if (!response.ok) return res.status(response.status === 429 ? 429 : 502).json({ error: 'provider_error', provider_status: response.status });
    const data = await response.json();
    const reply = data?.choices?.[0]?.message?.content;
    if (typeof reply !== 'string' || !reply.trim()) return res.status(502).json({ error: 'empty_response' });
    let parsed = null;
    try { parsed = JSON.parse(reply.slice(reply.indexOf('{'), reply.lastIndexOf('}') + 1)); } catch { /* not json */ }
    const verdict = ['correct', 'incorrect', 'partial'].includes(parsed?.verdict) ? parsed.verdict : 'incorrect';
    const hint = typeof parsed?.hint === 'string' && parsed.hint.trim() ? parsed.hint.trim().slice(0, 500) : '';
    if (!hint) return res.status(502).json({ error: 'empty_response' });
    return res.status(200).json({ verdict, hint });
  } catch { return res.status(502).json({ error: 'provider_error' }); }
};
