import { Router } from 'express';
import { z } from 'zod';
import { db, requireRole, salesByProduct, setting, defaultAutomations, Fail } from '../lib';
export const admin = Router();
admin.use(requireRole('admin', 'super_admin'));
admin.use((req, res, next) => {
  const action = `${req.method} ${req.originalUrl}`;
  res.on('finish', () => {
    if (req.method !== 'GET' && res.statusCode < 300 && !req.originalUrl.endsWith('/read'))
      db.auditLog.create({ data: { actorId: res.locals.user.id, action } }).catch(console.error);
  });
  next();
});
const money = z.number().int().min(0);
const slug = z.string().regex(/^[a-z0-9-]+$/);
const category = z.object({ name: z.string().min(1), slug, desc: z.string().nullish(), image: z.string().url().nullish(), visible: z.boolean().optional(), sort: z.number().int().optional() });
const variant = z.object({ id: z.string().optional(), sku: z.string().nullish(), color: z.string().nullish(), size: z.string().nullish(), price: money, stock: z.number().int().min(0) });
const product = z.object({ name: z.string().min(1), slug, description: z.string().optional(), categoryId: z.string(), price: money,
  prevPrice: money.nullish(), images: z.array(z.string().url()).optional(), attributes: z.record(z.string()).optional(),
  status: z.enum(['draft', 'published', 'archived']).optional(), featured: z.boolean().optional() });

admin.get('/categories', async (_req, res) => { res.json(await db.category.findMany({ orderBy: { sort: 'asc' } })); });
admin.post('/categories', async (req, res) => { res.status(201).json(await db.category.create({ data: category.parse(req.body) })); });
admin.patch('/categories/:id', async (req, res) => { res.json(await db.category.update({ where: { id: String(req.params.id) }, data: category.partial().parse(req.body) })); });
admin.delete('/categories/:id', async (req, res) => {
  const id = String(req.params.id);
  if (await db.product.count({ where: { categoryId: id } })) throw new Fail('Move or delete the products in this category first (archived ones too)', 409);
  await db.category.delete({ where: { id } });
  res.sendStatus(204);
});

admin.get('/products', async (_req, res) => {
  const [list, sales] = await Promise.all([db.product.findMany({ include: { variants: true }, orderBy: { createdAt: 'desc' } }), salesByProduct()]);
  res.json(list.map(p => ({ ...p, sales: sales.get(p.id) ?? 0 })));
});
admin.post('/products', async (req, res) => {
  const { variants, ...data } = product.extend({ variants: z.array(variant).min(1) }).parse(req.body);
  res.status(201).json(await db.product.create({ data: { ...data, variants: { create: variants.map(({ id, ...v }) => v) } }, include: { variants: true } }));
});
// Sending "variants" replaces the whole list: known ids are updated, new ones added, missing ones removed
admin.patch('/products/:id', async (req, res) => {
  const id = String(req.params.id);
  const { variants, ...data } = product.partial().extend({ variants: z.array(variant).min(1).optional() }).parse(req.body);
  await db.$transaction(async tx => {
    await tx.product.update({ where: { id }, data });
    if (!variants) return;
    const old = await tx.variant.findMany({ where: { productId: id } });
    const keep = new Set(variants.map(v => v.id));
    for (const o of old.filter(o => !keep.has(o.id))) {
      if (o.reserved > 0) throw new Fail('A variant with an unpaid order cannot be removed yet', 409);
      await tx.variant.delete({ where: { id: o.id } });
    }
    for (const { id: vid, ...v } of variants) {
      if (old.some(o => o.id === vid)) await tx.variant.update({ where: { id: vid }, data: v });
      else await tx.variant.create({ data: { ...v, productId: id } });
    }
  });
  res.json(await db.product.findUnique({ where: { id }, include: { variants: true } }));
});
// Products are archived, not erased, so past orders stay intact
admin.delete('/products/:id', async (req, res) => {
  await db.product.update({ where: { id: String(req.params.id) }, data: { status: 'archived' } });
  res.status(204).end();
});
admin.post('/variants/:id/stock', async (req, res) => {
  const { delta } = z.object({ delta: z.number().int() }).parse(req.body);
  const id = String(req.params.id);
  const v = await db.variant.findUnique({ where: { id } });
  if (!v) throw new Fail('Variant not found', 404);
  res.json(await db.variant.update({ where: { id }, data: { stock: Math.max(v.reserved, v.stock + delta) } }));
});

admin.put('/settings/:key', async (req, res) => {
  const key = z.enum(['brand', 'theme', 'homepage', 'features', 'seo', 'checkout', 'payments']).parse(req.params.key);
  const value = z.union([z.record(z.any()), z.array(z.any())]).parse(req.body);
  res.json(await db.setting.upsert({ where: { key }, update: { value }, create: { key, value } }));
});
admin.get('/automations', async (_req, res) => { res.json(await setting('automations', defaultAutomations)); });
admin.patch('/automations/:id', async (req, res) => {
  const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
  const list = await setting('automations', defaultAutomations);
  const a = list.find(x => x.id === req.params.id);
  if (!a) throw new Fail('Automation not found', 404);
  a.enabled = enabled;
  await db.setting.upsert({ where: { key: 'automations' }, update: { value: list }, create: { key: 'automations', value: list } });
  res.json(a);
});
admin.get('/audit', async (_req, res) => { res.json(await db.auditLog.findMany({ orderBy: { createdAt: 'desc' }, take: 8 })); });
