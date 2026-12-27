import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { db, requireRole } from '../lib';
import { Fail } from './sales';
export const engage = Router();
export const engageAdmin = Router();
const me = requireRole();
const slow = rateLimit({ windowMs: 60_000, limit: 20 });
const text = z.string().trim().min(1).max(1000);
const slug = z.string().regex(/^[a-z0-9-]+$/);
const names = { select: { id: true, name: true } };
const live = async (id: string) => {
  if (!(await db.product.findFirst({ where: { id, status: 'published' } }))) throw new Fail('Product not found', 404);
  return id;
};
engage.get('/wishlist', me, async (_q, res) => {
  const rows = await db.wishlist.findMany({ where: { userId: res.locals.user.id } });
  res.json(await db.product.findMany({ where: { id: { in: rows.map(r => r.productId) }, status: 'published' } }));
});
engage.put('/wishlist/:id', me, async (req, res) => {
  const data = { userId: res.locals.user.id, productId: await live(String(req.params.id)) };
  await db.wishlist.upsert({ where: { userId_productId: data }, update: {}, create: data });
  res.sendStatus(204);
});
engage.delete('/wishlist/:id', me, async (req, res) => {
  await db.wishlist.deleteMany({ where: { userId: res.locals.user.id, productId: String(req.params.id) } });
  res.sendStatus(204);
});
engage.get('/products/:id/reviews', async (req, res) => {
  res.json(await db.review.findMany({ where: { productId: String(req.params.id) }, orderBy: { createdAt: 'desc' }, take: 50 }));
});
engage.put('/products/:id/reviews', slow, me, async (req, res) => {
  const b = z.object({ rating: z.number().int().min(1).max(5), body: text }).parse(req.body);
  const userId: string = res.locals.user.id, productId = String(req.params.id);
  const variants = await db.variant.findMany({ where: { productId }, select: { id: true } });
  const bought = await db.order.findFirst({ where: { userId, paymentStatus: 'paid', status: 'delivered', items: { some: { variantId: { in: variants.map(v => v.id) } } } } });
  if (!bought) throw new Fail('Only buyers can review after delivery', 403);
  res.json(await db.review.upsert({ where: { userId_productId: { userId, productId } }, update: b, create: { ...b, userId, productId } }));
});
engage.get('/posts', async (_q, res) => {
  const posts = await db.post.findMany({ orderBy: { createdAt: 'desc' }, take: 50 });
  const where = { postId: { in: posts.map(p => p.id) } };
  const [likes, comments] = await Promise.all([db.like.findMany({ where }), db.comment.findMany({ where, orderBy: { createdAt: 'asc' } })]);
  const users = await db.user.findMany({ where: { id: { in: comments.map(c => c.userId) } }, ...names });
  res.json(posts.map(p => ({ ...p, likes: likes.filter(l => l.postId === p.id).length,
    comments: comments.filter(c => c.postId === p.id).map(c => ({ id: c.id, body: c.body, author: users.find(u => u.id === c.userId)?.name })) })));
});
engage.post('/posts/:id/like', me, async (req, res) => {
  const data = { userId: res.locals.user.id as string, postId: String(req.params.id) };
  if (!(await db.post.findUnique({ where: { id: data.postId } }))) throw new Fail('Post not found', 404);
  const removed = await db.like.deleteMany({ where: data });
  if (!removed.count) await db.like.create({ data });
  res.json({ liked: !removed.count });
});
engage.post('/posts/:id/comments', slow, me, async (req, res) => {
  const postId = String(req.params.id);
  if (!(await db.post.findUnique({ where: { id: postId } }))) throw new Fail('Post not found', 404);
  res.status(201).json(await db.comment.create({ data: { postId, userId: res.locals.user.id, body: text.parse(req.body.body) } }));
});
const message = z.object({ body: text, productId: z.string().optional() });
engage.get('/chat', me, async (_q, res) => { res.json(await db.message.findMany({ where: { userId: res.locals.user.id }, orderBy: { createdAt: 'asc' } })); });
engage.post('/chat', slow, me, async (req, res) => { res.status(201).json(await db.message.create({ data: { ...message.parse(req.body), userId: res.locals.user.id } })); });
engage.get('/services', async (_q, res) => { res.json(await db.service.findMany({ where: { active: true } })); });
engage.post('/services/:id/requests', slow, me, async (req, res) => {
  const serviceId = String(req.params.id);
  if (!(await db.service.findFirst({ where: { id: serviceId, active: true } }))) throw new Fail('Service not found', 404);
  res.status(201).json(await db.serviceRequest.create({ data: { serviceId, userId: res.locals.user.id, notes: text.parse(req.body.notes) } }));
});
engage.get('/service-requests', me, async (_q, res) => { res.json(await db.serviceRequest.findMany({ where: { userId: res.locals.user.id } })); });
engage.get('/collections', async (_q, res) => { res.json(await db.collection.findMany()); });
engage.get('/attributes', async (_q, res) => { res.json(await db.attribute.findMany()); });
function crud(path: string, model: any, schema: z.AnyZodObject) {
  engageAdmin.get(`/${path}`, async (_q, res) => { res.json(await model.findMany()); });
  engageAdmin.post(`/${path}`, async (req, res) => { res.status(201).json(await model.create({ data: schema.parse(req.body) })); });
  engageAdmin.patch(`/${path}/:id`, async (req, res) => { res.json(await model.update({ where: { id: String(req.params.id) }, data: schema.partial().parse(req.body) })); });
  engageAdmin.delete(`/${path}/:id`, async (req, res) => { await model.delete({ where: { id: String(req.params.id) } }); res.sendStatus(204); });
}
const url = z.string().url().startsWith('https://');
crud('posts', db.post, z.object({ caption: text, media: url.nullish(), productIds: z.array(z.string()).optional() }));
crud('services', db.service, z.object({ name: text, slug, price: z.number().int().min(0), duration: text, active: z.boolean().optional() }));
crud('collections', db.collection, z.object({ name: text, slug, image: url.nullish(), productIds: z.array(z.string()) }));
crud('attributes', db.attribute, z.object({ name: text, options: z.array(text) }));
engageAdmin.delete('/comments/:id', async (req, res) => { await db.comment.delete({ where: { id: String(req.params.id) } }); res.sendStatus(204); });
engageAdmin.get('/chats', async (_q, res) => {
  const latest = await db.message.findMany({ distinct: ['userId'], orderBy: { createdAt: 'desc' } });
  const users = await db.user.findMany({ where: { id: { in: latest.map(m => m.userId) } }, ...names });
  res.json(latest.map(m => ({ ...m, customer: users.find(u => u.id === m.userId)?.name })));
});
engageAdmin.get('/chats/:userId', async (req, res) => { res.json(await db.message.findMany({ where: { userId: String(req.params.userId) }, orderBy: { createdAt: 'asc' } })); });
engageAdmin.post('/chats/:userId', async (req, res) => {
  res.status(201).json(await db.message.create({ data: { userId: String(req.params.userId), fromStore: true, body: text.parse(req.body.body) } }));
});
engageAdmin.get('/service-requests', async (_q, res) => { res.json(await db.serviceRequest.findMany({ orderBy: { createdAt: 'desc' } })); });
engageAdmin.patch('/service-requests/:id', async (req, res) => {
  const { status } = z.object({ status: z.enum(['confirmed', 'completed', 'cancelled']) }).parse(req.body);
  res.json(await db.serviceRequest.update({ where: { id: String(req.params.id) }, data: { status } }));
});
engageAdmin.get('/customers', async (_q, res) => {
  res.json(await db.user.findMany({ where: { role: 'customer' }, select: { id: true, name: true, email: true, phone: true, createdAt: true }, orderBy: { createdAt: 'desc' } }));
});
engageAdmin.get('/analytics', async (_q, res) => {
  const paid = { paymentStatus: 'paid', status: { not: 'cancelled' } };
  const [sum, orders, customers, lowStock] = await Promise.all([
    db.order.aggregate({ where: paid, _sum: { total: true } }), db.order.count({ where: paid }),
    db.user.count({ where: { role: 'customer' } }),
    db.variant.findMany({ where: { stock: { lte: 5 } }, include: { product: { select: { name: true } } } }),
  ]);
  res.json({ revenue: sum._sum.total ?? 0, orders, customers, lowStock });
});
engageAdmin.patch('/users/:id/role', requireRole('super_admin'), async (req, res) => {
  const { role } = z.object({ role: z.enum(['customer', 'admin']) }).parse(req.body);
  if (String(req.params.id) === res.locals.user.id) throw new Fail('You cannot change your own role');
  await db.user.update({ where: { id: String(req.params.id) }, data: { role } });
  res.sendStatus(204);
});
