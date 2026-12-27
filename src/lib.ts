import { PrismaClient, Role } from '@prisma/client';
import { RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
export const db = new PrismaClient();
const secret = process.env.JWT_SECRET ?? '';
if (secret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');
export const signAccess = (id: string) => jwt.sign({ sub: id }, secret, { expiresIn: '15m' });
export const requireRole = (...roles: Role[]): RequestHandler => async (req, res, next) => {
  let id: string;
  try {
    const token = req.headers.authorization?.replace('Bearer ', '') ?? '';
    id = String((jwt.verify(token, secret, { algorithms: ['HS256'] }) as jwt.JwtPayload).sub);
  } catch { res.status(401).json({ error: 'Please sign in' }); return; }
  const user = await db.user.findUnique({ where: { id } });
  if (!user) { res.status(401).json({ error: 'Please sign in' }); return; }
  if (roles.length && !roles.includes(user.role)) { res.status(403).json({ error: 'Not allowed' }); return; }
  res.locals.user = user;
  next();
};
