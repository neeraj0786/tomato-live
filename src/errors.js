// One error format everywhere: { error: { code, message, details? } }.
class ApiError extends Error {
  constructor(status, code, message, details) { super(message); this.status = status; this.code = code; this.details = details; }
}
const send = (res, e) => {
  if (e instanceof ApiError) return res.status(e.status).json({ error: { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) } });
  if (e?.name === 'ZodError') return res.status(400).json({ error: { code: 'VALIDATION', message: 'Invalid input', details: e.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) } });
  console.error('[error]', e);
  return res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong' } });
};
const route = (fn) => async (req, res) => { try { const out = await fn(req, res); if (!res.headersSent) res.status(out?.__status || 200).json(out?.__body ?? out); } catch (e) { send(res, e); } };
module.exports = { ApiError, send, route };
