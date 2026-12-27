import { Router, Response } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { db, signAccess, requireRole } from '../lib';
export const auth = Router();
const limit = rateLimit({ windowMs: 15 * 60_000, limit: 20 });
const hash = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
const cookie = { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict' as const, path: '/api/v1/auth' };
const email = z.string().trim().toLowerCase().email();
const pub = (u: { id: string; email: string; name: string; role: string }) => ({ id: u.id, email: u.email, name: u.name, role: u.role });
async function startSession(res: Response, user: Parameters<typeof pub>[0]) {
  const token = crypto.randomBytes(48).toString('hex');
  const maxAge = 30 * 86_400_000;
  await db.session.create({ data: { userId: user.id, tokenHash: hash(token), expiresAt: new Date(Date.now() + maxAge) } });
  res.cookie('rt', token, { ...cookie, maxAge }).json({ user: pub(user), accessToken: signAccess(user.id) });
}
auth.post('/register', limit, async (req, res) => {
  const b = z.object({ name: z.string().trim().min(2), email, password: z.string().min(8).max(72) }).parse(req.body);
  const user = await db.user.create({ data: { name: b.name, email: b.email, passwordHash: await bcrypt.hash(b.password, 12) } });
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
