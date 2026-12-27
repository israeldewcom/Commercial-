import { PrismaClient, Role } from '@prisma/client';
import { Request, RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
export const db = new PrismaClient();
const secret = process.env.JWT_SECRET ?? '';
if (secret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');
export class Fail extends Error { constructor(message: string, public status = 400) { super(message); } }
export const signAccess = (id: string) => jwt.sign({ sub: id }, secret, { expiresIn: '15m' });

// Returns the signed-in user id, undefined for guests, and 401 for a bad or expired token
export const userIdFrom = (req: Request): string | undefined => {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return undefined;
  try { return String((jwt.verify(token, secret, { algorithms: ['HS256'] }) as jwt.JwtPayload).sub); }
  catch { throw new Fail('Please sign in again', 401); }
};

export const requireRole = (...roles: Role[]): RequestHandler => async (req, res, next) => {
  const id = userIdFrom(req);
  const user = id ? await db.user.findUnique({ where: { id } }) : null;
  if (!user) { res.status(401).json({ error: 'Please sign in' }); return; }
  if (roles.length && !roles.includes(user.role)) { res.status(403).json({ error: 'Not allowed' }); return; }
  res.locals.user = user;
  next();
};

export async function setting<T>(key: string, fallback: T): Promise<T> {
  const row = await db.setting.findUnique({ where: { key } });
  return (row?.value as T) ?? fallback;
}

export async function feature(name: string) {
  return (await setting<Record<string, boolean>>('features', {}))[name] !== false;
}

export const ADMIN = 'admin';
export const notify = (userId: string, type: string, text: string) => db.notification.create({ data: { userId, type, text } });

export type Automation = { id: string; name: string; trigger: string; actions: string[]; enabled: boolean; runs: number; lastRun: number | null };
export const defaultAutomations: Automation[] = [
  { id: 'auto_1', name: 'New order notification', trigger: 'order.created', actions: ['notify_admin', 'notify_customer'], enabled: true, runs: 0, lastRun: null },
  { id: 'auto_2', name: 'Low stock alert', trigger: 'inventory.low', actions: ['notify_admin'], enabled: true, runs: 0, lastRun: null },
  { id: 'auto_3', name: 'Payment confirmed', trigger: 'payment.confirmed', actions: ['notify_customer'], enabled: true, runs: 0, lastRun: null },
];

export async function fire(trigger: string, ctx: { userId?: string | null; adminText?: string; customerText?: string }) {
  try {
    const list = await setting<Automation[]>('automations', defaultAutomations);
    for (const a of list.filter(x => x.enabled && x.trigger === trigger)) {
      if (a.actions.includes('notify_admin') && ctx.adminText) await notify(ADMIN, 'automation', ctx.adminText);
      if (a.actions.includes('notify_customer') && ctx.userId && ctx.customerText) await notify(ctx.userId, 'order', ctx.customerText);
      a.runs++; a.lastRun = Date.now();
    }
    await db.setting.upsert({ where: { key: 'automations' }, update: { value: list }, create: { key: 'automations', value: list } });
  } catch (e) { console.error('Automation failed', trigger, e); }
}

// Units sold per product, from paid orders
export async function salesByProduct() {
  const rows = await db.orderItem.groupBy({ by: ['productId'], where: { order: { paymentStatus: 'paid' } }, _sum: { qty: true } });
  return new Map(rows.map(r => [r.productId, r._sum.qty ?? 0]));
}
