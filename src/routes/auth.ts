import { Router, Response } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { db, signAccess, requireRole, feature, fire, Fail } from '../lib';
export const auth = Router();
const limit = rateLimit({ windowMs: 15 * 60_000, limit: 20 });
const hash = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
// Set COOKIE_SAMESITE=none when the shop and the API are on different sites (needs HTTPS)
const sameSite = process.env.COOKIE_SAMESITE === 'none' ? 'none' as const : 'strict' as const;
const cookie = { httpOnly: true, secure: sameSite === 'none' || process.env.NODE_ENV === 'production', sameSite, path: '/api/v1/auth' };
const email = z.string().trim().toLowerCase().email();
type U = { id: string; email: string; name: string; role: string; phone: string | null; createdAt: Date };
const pub = (u: U) => ({ id: u.id, email: u.email, name: u.name, role: u.role, phone: u.phone, createdAt: u.createdAt });
async function startSession(res: Response, user: U) {
  const token = crypto.randomBytes(48).toString('hex');
  const maxAge = 30 * 86_400_000;
  await db.session.create({ data: { userId: user.id, tokenHash: hash(token), expiresAt: new Date(Date.now() + maxAge) } });
  res.cookie('rt', token, { ...cookie, maxAge }).json({ user: pub(user), accessToken: signAccess(user.id) });
}
auth.post('/register', limit, async (req, res) => {
  if (!(await feature('registration'))) throw new Fail('Registration is closed', 403);
  const b = z.object({ name: z.string().trim().min(2), email, password: z.string().min(8).max(72) }).parse(req.body);
  const user = await db.user.create({ data: { name: b.name, email: b.email, passwordHash: await bcrypt.hash(b.password, 12) } });
  await fire('customer.registered', { userId: user.id });
  await startSession(res, user);
});
auth.post('/login', limit, async (req, res) => {
  const b = z.object({ email, password: z.string().max(72) }).parse(req.body);
  const user = await db.user.findUnique({ where: { email: b.email } });
  if (!user || !(await bcrypt.compare(b.password, user.passwordHash))) { res.status(401).json({ error: 'Wrong email or password' }); return; }
  await startSession(res, user);
});
auth.post('/refresh', async (req, res) => {
  const tokenHash = hash(String(req.cookies.rt ?? ''));
  const s = await db.session.findUnique({ where: { tokenHash }, include: { user: true } });
  const used = s ? await db.session.deleteMany({ where: { id: s.id } }) : { count: 0 };
  if (!s || !used.count || s.expiresAt < new Date()) { res.status(401).json({ error: 'Session expired' }); return; }
  await startSession(res, s.user);
});
auth.post('/logout', async (req, res) => {
  await db.session.deleteMany({ where: { tokenHash: hash(String(req.cookies.rt ?? '')) } });
  res.clearCookie('rt', cookie).status(204).end();
});
auth.get('/me', requireRole(), (_req, res) => { res.json(pub(res.locals.user)); });
auth.patch('/me', limit, requireRole(), async (req, res) => {
  const data = z.object({ name: z.string().trim().min(2).optional(), email: email.optional(), phone: z.string().trim().max(30).nullish() }).parse(req.body);
  res.json(pub(await db.user.update({ where: { id: res.locals.user.id }, data })));
});
