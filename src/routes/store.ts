import { Router } from 'express';
import { Prisma } from '@prisma/client';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { db, salesByProduct } from '../lib';
export const store = Router();
const variants = { select: { id: true, sku: true, color: true, size: true, price: true, stock: true, reserved: true } };
const CONFIG = ['brand', 'theme', 'homepage', 'features', 'seo', 'checkout', 'payments'];
// Show available stock only
const view = <T extends { id: string; variants: { stock: number; reserved: number }[] }>(p: T, sales: Map<string | null, number>) =>
  ({ ...p, sales: sales.get(p.id) ?? 0, variants: p.variants.map(({ reserved, ...v }) => ({ ...v, stock: Math.max(0, v.stock - reserved) })) });
store.get('/store/config', async (_req, res) => {
  const rows = await db.setting.findMany({ where: { key: { in: CONFIG } } });
  res.json(Object.fromEntries(rows.map(r => [r.key, r.value])));
});
store.get('/categories', async (_req, res) => {
  res.json(await db.category.findMany({ where: { visible: true }, orderBy: { sort: 'asc' } }));
});
store.get('/products', async (req, res) => {
  const q = z.object({ search: z.string().optional(), category: z.string().optional(), featured: z.enum(['true']).optional(),
    sort: z.enum(['new', 'price_asc', 'price_desc']).default('new'), page: z.coerce.number().int().min(1).default(1) }).parse(req.query);
  const where: Prisma.ProductWhereInput = {
    status: 'published',
    ...(q.search && { name: { contains: q.search, mode: 'insensitive' } }),
    ...(q.category && { category: { slug: q.category } }),
    ...(q.featured && { featured: true }),
  };
  const orderBy: Prisma.ProductOrderByWithRelationInput = q.sort === 'new' ? { createdAt: 'desc' } : { price: q.sort === 'price_asc' ? 'asc' : 'desc' };
  const [items, total, sales] = await Promise.all([
    db.product.findMany({ where, orderBy, skip: (q.page - 1) * 20, take: 20, include: { variants } }),
    db.product.count({ where }),
    salesByProduct(),
  ]);
  res.json({ items: items.map(p => view(p, sales)), total, page: q.page });
});
store.get('/products/:slug', async (req, res) => {
  const p = await db.product.findFirst({ where: { slug: String(req.params.slug), status: 'published' }, include: { variants } });
  if (!p) { res.status(404).json({ error: 'Product not found' }); return; }
  res.json(view(p, await salesByProduct()));
});
store.post('/products/:id/view', rateLimit({ windowMs: 60_000, limit: 60 }), async (req, res) => {
  const p = await db.product.findFirst({ where: { id: String(req.params.id), status: 'published' } });
  if (p) await db.product.update({ where: { id: p.id }, data: { views: (p.views ?? 0) + 1 } });
  res.sendStatus(204);
});
