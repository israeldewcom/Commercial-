import { Router, RequestHandler } from 'express';
import crypto from 'crypto';
import rateLimit from 'express-rate-limit';
import { Prisma, Order } from '@prisma/client';
import { z } from 'zod';
import { db, requireRole, userIdFrom, setting, fire, notify, Fail } from '../lib';
export const sales = Router();
type Tx = Prisma.TransactionClient;
const key = () => { const k = process.env.PAYSTACK_SECRET_KEY; if (!k) throw new Fail('Payments are not configured', 503); return k; };
async function paystack(path: string, body?: object): Promise<any> {
  const r = await fetch(`https://api.paystack.co/transaction/${path}`, {
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    headers: { Authorization: `Bearer ${key()}`, 'Content-Type': 'application/json' },
  });
  const j: any = await r.json();
  if (!r.ok || !j.status) throw new Fail('Payment provider error', 502);
  return j.data;
}
const basket = z.object({
  items: z.array(z.object({ variantId: z.string(), qty: z.number().int().min(1).max(100) })).min(1).max(50),
  zoneId: z.string(), couponCode: z.string().trim().toUpperCase().optional(),
});
async function price(b: z.infer<typeof basket>) {
  const qtys = new Map<string, number>();
  b.items.forEach(i => qtys.set(i.variantId, (qtys.get(i.variantId) ?? 0) + i.qty));
  const found = await db.variant.findMany({ where: { id: { in: [...qtys.keys()] }, product: { status: 'published' } }, include: { product: true } });
  if (found.length !== qtys.size) throw new Fail('An item is no longer available');
  const items = found.map(v => ({ variantId: v.id, productId: v.productId, name: v.product.name, price: v.price, qty: qtys.get(v.id)!,
    variant: [v.color, v.size].filter(Boolean).join(' '), image: v.product.images[0] ?? null }));
  const zone = await db.zone.findFirst({ where: { id: b.zoneId, active: true } });
  if (!zone) throw new Fail('Choose a delivery area');
  const subtotal = items.reduce((s, i) => s + i.price * i.qty, 0);
  let delivery = zone.freeThreshold !== null && subtotal >= zone.freeThreshold ? 0 : zone.fee;
  let discount = 0;
  if (b.couponCode) {
    const c = await db.coupon.findUnique({ where: { code: b.couponCode } });
    if (!c || !c.active || (c.expiresAt && c.expiresAt < new Date()) || subtotal < c.minOrder || (c.usageLimit !== null && c.used >= c.usageLimit))
      throw new Fail('This coupon cannot be used');
    if (c.type === 'percent') discount = Math.round(subtotal * c.value / 100);
    if (c.type === 'fixed') discount = Math.min(c.value, subtotal);
    if (c.type === 'free_delivery') delivery = 0;
  }
  return { items, zone: zone.name, couponCode: b.couponCode, subtotal, discount, delivery, total: subtotal - discount + delivery };
}
// Undo stock and coupon holds for an order that was never paid
async function release(tx: Tx, orderId: string) {
  const o = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } });
  for (const i of o.items) await tx.variant.updateMany({ where: { id: i.variantId }, data: { reserved: { decrement: i.qty } } });
  if (o.couponCode) await tx.coupon.updateMany({ where: { code: o.couponCode }, data: { used: { decrement: 1 } } });
}
async function cancelUnpaid(id: string) {
  await db.$transaction(async tx => {
    const r = await tx.order.updateMany({ where: { id, status: 'pending' }, data: { status: 'cancelled', paymentStatus: 'failed' } });
    if (r.count) await release(tx, id);
  });
}
export async function expireOrders() {
  const old = await db.order.findMany({ where: { status: 'pending', createdAt: { lt: new Date(Date.now() - 30 * 60_000) } } });
  for (const o of old) await cancelUnpaid(o.id);
}
async function markPaid(reference: string, amount: number, currency: string) {
  const o = await db.order.findUnique({ where: { reference }, include: { items: true } });
  if (!o) return;
  if (amount !== o.total || currency !== 'NGN') { console.error('Payment mismatch', reference); return; }
  let fresh = false;
  await db.$transaction(async tx => {
    const r = await tx.order.updateMany({ where: { id: o.id, status: 'pending' }, data: { status: 'processing', paymentStatus: 'paid' } });
    fresh = r.count > 0;
    if (r.count) {
      for (const i of o.items) await tx.variant.updateMany({ where: { id: i.variantId }, data: { stock: { decrement: i.qty }, reserved: { decrement: i.qty } } });
    } else {
      // Paid after expiry: stays cancelled and shows as paid, so it needs a refund
      await tx.order.updateMany({ where: { id: o.id, status: 'cancelled', paymentStatus: 'failed' }, data: { paymentStatus: 'paid' } });
    }
  });
  if (!fresh) return;
  const number = view(o).number;
  await fire('order.created', { userId: o.userId, adminText: `New order ${number}`, customerText: `We received your order ${number}` });
  await fire('payment.confirmed', { userId: o.userId, customerText: `Payment confirmed for order ${number}` });
  await lowStock(o.items.map(i => i.variantId));
}
async function lowStock(ids: string[]) {
  const low = await db.variant.findMany({ where: { id: { in: ids }, stock: { lte: 5 } }, include: { product: true } });
  for (const v of low) await fire('inventory.low', { adminText: `Low stock: ${v.product.name} (${v.stock} left)` });
}
export const webhook: RequestHandler = async (req, res) => {
  const expected = crypto.createHmac('sha512', key()).update(req.body).digest();
  const given = Buffer.from(String(req.headers['x-paystack-signature'] ?? ''), 'hex');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) { res.sendStatus(401); return; }
  const e = JSON.parse(req.body.toString());
  if (e.event === 'charge.success') await markPaid(e.data.reference, e.data.amount, e.data.currency);
  res.sendStatus(200);
};
const view = (o: Order & { items?: unknown[] }) => ({ ...o, number: `ORD-${String(o.seq).padStart(6, '0')}` });
sales.get('/zones', async (_req, res) => { res.json(await db.zone.findMany({ where: { active: true } })); });
sales.post('/checkout/quote', async (req, res) => { res.json(await price(basket.parse(req.body))); });
sales.post('/checkout', rateLimit({ windowMs: 15 * 60_000, limit: 20 }), async (req, res) => {
  const b = basket.extend({ name: z.string().min(2), email: z.string().email(), phone: z.string().default(''), address: z.string().min(5),
    method: z.enum(['paystack', 'cod']).default('paystack') }).parse(req.body);
  const userId = userIdFrom(req);
  const rules = await setting<{ guestCheckout?: boolean; requirePhone?: boolean }>('checkout', {});
  const features = await setting<{ guestCheckout?: boolean }>('features', {});
  const methods = await setting<{ paystackEnabled?: boolean; codEnabled?: boolean }>('payments', {});
  if (!userId && (rules.guestCheckout === false || features.guestCheckout === false)) throw new Fail('Please sign in to check out', 401);
  if (rules.requirePhone !== false && b.phone.trim().length < 7) throw new Fail('Enter your phone number');
  const cod = b.method === 'cod';
  if (cod ? methods.codEnabled !== true : methods.paystackEnabled === false) throw new Fail('That payment method is not available');
  if (!cod) key();
  const { items, ...totals } = await price(b);
  if (!cod && totals.total < 100) throw new Fail('Order total is too low to pay online');
  const token = crypto.randomBytes(24).toString('hex');
  const { value: seq } = await db.counter.upsert({ where: { name: 'order' }, update: { value: { increment: 1 } }, create: { name: 'order', value: 1 } });
  const order = await db.$transaction(async tx => {
    for (const i of items) {
      // Only update if nobody changed the stock since we read it
      const v = await tx.variant.findUnique({ where: { id: i.variantId } });
      const r = v && v.stock - v.reserved >= i.qty
        ? await tx.variant.updateMany({ where: { id: v.id, stock: v.stock, reserved: v.reserved },
            data: cod ? { stock: { decrement: i.qty } } : { reserved: { increment: i.qty } } })
        : { count: 0 };
      if (!r.count) throw new Fail(`Not enough stock for ${i.name}`, 409);
    }
    if (totals.couponCode) {
      const c = await tx.coupon.findUnique({ where: { code: totals.couponCode } });
      const r = c && (c.usageLimit === null || c.used < c.usageLimit)
        ? await tx.coupon.updateMany({ where: { code: c.code, used: c.used }, data: { used: { increment: 1 } } })
        : { count: 0 };
      if (!r.count) throw new Fail('This coupon has been used up', 409);
    }
    return tx.order.create({ data: { ...totals, seq, userId, name: b.name, email: b.email, phone: b.phone, address: b.address,
      paymentMethod: b.method, ...(cod && { status: 'processing', paymentStatus: 'cod' }),
      token, reference: `pay_${crypto.randomBytes(12).toString('hex')}`, items: { create: items } } });
  });
  if (cod) {
    const number = view(order).number;
    await fire('order.created', { userId, adminText: `New cash on delivery order ${number}`, customerText: `We received your order ${number}` });
    await lowStock(items.map(i => i.variantId));
    res.status(201).json({ trackingToken: token });
    return;
  }
  try {
    const pay = await paystack('initialize', { email: order.email, amount: order.total, currency: 'NGN', reference: order.reference,
      callback_url: `${process.env.FRONTEND_URL}?track=${token}` });
    res.status(201).json({ paymentUrl: pay.authorization_url, reference: order.reference, trackingToken: token });
  } catch (e) { await cancelUnpaid(order.id); throw e; }
});
sales.get('/payments/verify/:reference', async (req, res) => {
  const ref = String(req.params.reference);
  if (!(await db.order.findUnique({ where: { reference: ref } }))) throw new Fail('Payment not found', 404);
  const d = await paystack(`verify/${encodeURIComponent(ref)}`);
  if (d.status === 'success') await markPaid(ref, d.amount, d.currency);
  const o = await db.order.findUniqueOrThrow({ where: { reference: ref } });
  res.json({ status: o.status, paymentStatus: o.paymentStatus });
});
sales.get('/track/:token', async (req, res) => {
  const o = await db.order.findUnique({ where: { token: String(req.params.token) }, include: { items: true } });
  if (!o) throw new Fail('Order not found', 404);
  const v = view(o);
  res.json({ number: v.number, status: v.status, paymentStatus: v.paymentStatus, total: v.total, createdAt: v.createdAt, items: v.items });
});
sales.get('/orders', requireRole(), async (_req, res) => {
  res.json((await db.order.findMany({ where: { userId: res.locals.user.id }, include: { items: true }, orderBy: { seq: 'desc' } })).map(view));
});
export const salesAdmin = Router();
salesAdmin.get('/orders', async (_req, res) => { res.json((await db.order.findMany({ include: { items: true }, orderBy: { seq: 'desc' }, take: 200 })).map(view)); });
salesAdmin.patch('/orders/:id/status', async (req, res) => {
  const { status } = z.object({ status: z.enum(['dispatched', 'delivered', 'cancelled']) }).parse(req.body);
  const o = await db.order.findUnique({ where: { id: String(req.params.id) }, include: { items: true } });
  if (!o) throw new Fail('Order not found', 404);
  const allowed: Record<string, string[]> = { pending: ['cancelled'], processing: ['dispatched', 'cancelled'], dispatched: ['delivered'] };
  if (!allowed[o.status]?.includes(status)) throw new Fail(`Cannot change ${o.status} to ${status}`);
  if (o.status === 'pending') await cancelUnpaid(o.id);
  else await db.$transaction(async tx => {
    const paymentStatus = o.paymentStatus !== 'cod' ? undefined : status === 'delivered' ? 'paid' : status === 'cancelled' ? 'failed' : undefined;
    const r = await tx.order.updateMany({ where: { id: o.id, status: o.status }, data: { status, paymentStatus } });
    if (!r.count) throw new Fail('Order changed, please reload', 409);
    if (status === 'cancelled') for (const i of o.items) await tx.variant.updateMany({ where: { id: i.variantId }, data: { stock: { increment: i.qty } } });
  });
  if (o.userId) await notify(o.userId, 'order', `Your order ${view(o).number} is now ${status}`);
  res.json({ ok: true });
});
// Records a refund you have already made in the Paystack dashboard
salesAdmin.post('/orders/:id/refunded', async (req, res) => {
  const r = await db.order.updateMany({ where: { id: String(req.params.id), status: 'cancelled', paymentStatus: 'paid' }, data: { paymentStatus: 'refunded' } });
  if (!r.count) throw new Fail('Only a paid, cancelled order can be marked refunded');
  res.json({ ok: true });
});
const money = z.number().int().min(0);
const zone = z.object({ name: z.string().min(1), cities: z.array(z.string()).optional(), fee: money, freeThreshold: money.nullish(), eta: z.string(), active: z.boolean().optional() });
const couponFields = z.object({ code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{3,30}$/), type: z.enum(['percent', 'fixed', 'free_delivery']), value: money,
  minOrder: money.optional(), usageLimit: z.number().int().min(1).nullish(), expiresAt: z.coerce.date().nullish(), active: z.boolean().optional() });
const okPercent = (c: { type?: string; value?: number }) => c.type !== 'percent' || (c.value ?? 0) <= 100;
const coupon = couponFields.refine(okPercent, 'Percent cannot exceed 100');
salesAdmin.get('/zones', async (_req, res) => { res.json(await db.zone.findMany()); });
salesAdmin.post('/zones', async (req, res) => { res.status(201).json(await db.zone.create({ data: zone.parse(req.body) })); });
salesAdmin.patch('/zones/:id', async (req, res) => { res.json(await db.zone.update({ where: { id: String(req.params.id) }, data: zone.partial().parse(req.body) })); });
salesAdmin.get('/coupons', async (_req, res) => { res.json(await db.coupon.findMany()); });
salesAdmin.post('/coupons', async (req, res) => { res.status(201).json(await db.coupon.create({ data: coupon.parse(req.body) })); });
salesAdmin.patch('/coupons/:code', async (req, res) => {
  const code = String(req.params.code);
  const old = await db.coupon.findUnique({ where: { code } });
  if (!old) throw new Fail('Coupon not found', 404);
  const { code: _ignored, ...data } = couponFields.partial().parse(req.body);
  if (!okPercent({ type: data.type ?? old.type, value: data.value ?? old.value })) throw new Fail('Percent cannot exceed 100');
  res.json(await db.coupon.update({ where: { code }, data }));
});
salesAdmin.delete('/coupons/:code', async (req, res) => { await db.coupon.delete({ where: { code: String(req.params.code) } }); res.sendStatus(204); });
salesAdmin.delete('/zones/:id', async (req, res) => { await db.zone.delete({ where: { id: String(req.params.id) } }); res.sendStatus(204); });
