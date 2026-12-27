import { Router } from 'express';
import { z } from 'zod';
import { db, requireRole } from '../lib';
export const admin = Router();
admin.use(requireRole('admin', 'super_admin'));
admin.use((req, res, next) => {
  res.on('finish', () => {
    if (req.method !== 'GET' && res.statusCode < 300)
      db.auditLog.create({ data: { actorId: res.locals.user.id, action: `${req.method} ${req.originalUrl}` } }).catch(console.error);
  });
  next();
});
const money = z.number().int().min(0);
const slug = z.string().regex(/^[a-z0-9-]+$/);
const category = z.object({ name: z.string().min(1), slug, image: z.string().url().nullish(), visible: z.boolean().optional(), sort: z.number().int().optional() });
const variant = z.object({ sku: z.string().min(1).nullish(), color: z.string().nullish(), size: z.string().nullish(), price: money, stock: z.number().int().min(0) });
const product = z.object({ name: z.string().min(1), slug, description: z.string().optional(), categoryId: z.string(), price: money,
  prevPrice: money.nullish(), images: z.array(z.string().url()).optional(), attributes: z.record(z.string()).optional(),
  status: z.enum(['draft', 'published', 'archived']).optional(), featured: z.boolean().optional() });
admin.post('/categories', async (req, res) => { res.status(201).json(await db.category.create({ data: category.parse(req.body) })); });
admin.patch('/categories/:id', async (req, res) => { res.json(await db.category.update({ where: { id: String(req.params.id) }, data: category.partial().parse(req.body) })); });
admin.get('/products', async (_req, res) => { res.json(await db.product.findMany({ include: { variants: true }, orderBy: { createdAt: 'desc' } })); });
admin.post('/products', async (req, res) => {
  const { variants, ...data } = product.extend({ variants: z.array(variant).min(1) }).parse(req.body);
  res.status(201).json(await db.product.create({ data: { ...data, variants: { create: variants } }, include: { variants: true } }));
});
admin.patch('/products/:id', async (req, res) => { res.json(await db.product.update({ where: { id: String(req.params.id) }, data: product.partial().parse(req.body) })); });
admin.delete('/products/:id', async (req, res) => {
  await db.product.update({ where: { id: String(req.params.id) }, data: { status: 'archived' } });
  res.status(204).end();
});
admin.post('/products/:id/variants', async (req, res) => { res.status(201).json(await db.variant.create({ data: { ...variant.parse(req.body), productId: String(req.params.id) } })); });
admin.patch('/variants/:id', async (req, res) => { res.json(await db.variant.update({ where: { id: String(req.params.id) }, data: variant.partial().parse(req.body) })); });
admin.put('/settings/:key', async (req, res) => {
  const key = z.enum(['brand', 'theme', 'homepage', 'features', 'seo']).parse(req.params.key);
  const value = z.union([z.record(z.any()), z.array(z.any())]).parse(req.body);
  res.json(await db.setting.upsert({ where: { key }, update: { value }, create: { key, value } }));
});
