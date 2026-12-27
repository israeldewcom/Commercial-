import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { db, requireRole, userIdFrom, feature, notify, ADMIN, Fail } from '../lib';
export const engage = Router();
export const engageAdmin = Router();
const me = requireRole();
const slow = rateLimit({ windowMs: 60_000, limit: 20 });
const text = z.string().trim().min(1).max(1000);
const slug = z.string().regex(/^[a-z0-9-]+$/);
const names = { select: { id: true, name: true } };
const need = async (name: string) => { if (!(await feature(name))) throw new Fail('This feature is turned off', 403); };
const live = async (id: string) => {
  if (!(await db.product.findFirst({ where: { id, status: 'published' } }))) throw new Fail('Product not found', 404);
  return id;
};

/* Wishlist */
engage.get('/wishlist', me, async (_q, res) => {
  res.json((await db.wishlist.findMany({ where: { userId: res.locals.user.id } })).map(r => r.productId));
});
engage.put('/wishlist/:id', me, async (req, res) => {
  await need('wishlist');
  const data = { userId: res.locals.user.id, productId: await live(String(req.params.id)) };
  await db.wishlist.upsert({ where: { userId_productId: data }, update: {}, create: data });
  res.sendStatus(204);
});
engage.delete('/wishlist/:id', me, async (req, res) => {
  await db.wishlist.deleteMany({ where: { userId: res.locals.user.id, productId: String(req.params.id) } });
  res.sendStatus(204);
});

/* Reviews */
engage.get('/products/:id/reviews', async (req, res) => {
  if (!(await feature('reviews'))) { res.json([]); return; }
  const rows = await db.review.findMany({ where: { productId: String(req.params.id) }, orderBy: { createdAt: 'desc' }, take: 50 });
  const users = await db.user.findMany({ where: { id: { in: rows.map(r => r.userId) } }, ...names });
  res.json(rows.map(r => ({ ...r, author: users.find(u => u.id === r.userId)?.name })));
});
engage.put('/products/:id/reviews', slow, me, async (req, res) => {
  await need('reviews');
  const b = z.object({ rating: z.number().int().min(1).max(5), body: text }).parse(req.body);
  const userId: string = res.locals.user.id, productId = String(req.params.id);
  const variants = await db.variant.findMany({ where: { productId }, select: { id: true } });
  const bought = await db.order.findFirst({ where: { userId, paymentStatus: 'paid', status: 'delivered',
    items: { some: { OR: [{ productId }, { variantId: { in: variants.map(v => v.id) } }] } } } });
  if (!bought) throw new Fail('Only buyers can review after delivery', 403);
  res.json(await db.review.upsert({ where: { userId_productId: { userId, productId } }, update: b, create: { ...b, userId, productId } }));
});

/* Social feed */
engage.get('/posts', async (req, res) => {
  if (!(await feature('social'))) { res.json([]); return; }
  const uid = userIdFrom(req);
  const posts = await db.post.findMany({ orderBy: { createdAt: 'desc' }, take: 50 });
  const where = { postId: { in: posts.map(p => p.id) } };
  const [likes, comments] = await Promise.all([db.like.findMany({ where }), db.comment.findMany({ where, orderBy: { createdAt: 'asc' } })]);
  const users = await db.user.findMany({ where: { id: { in: comments.map(c => c.userId) } }, ...names });
  res.json(posts.map(p => {
    const mine = likes.filter(l => l.postId === p.id);
    return { ...p, likeCount: mine.length, liked: mine.some(l => l.userId === uid),
      comments: comments.filter(c => c.postId === p.id).map(c => ({ id: c.id, body: c.body, createdAt: c.createdAt, author: users.find(u => u.id === c.userId)?.name })) };
  }));
});
engage.post('/posts/:id/like', me, async (req, res) => {
  await need('social');
  const data = { userId: res.locals.user.id as string, postId: String(req.params.id) };
  if (!(await db.post.findUnique({ where: { id: data.postId } }))) throw new Fail('Post not found', 404);
  const removed = await db.like.deleteMany({ where: data });
  if (!removed.count) await db.like.create({ data });
  res.json({ liked: !removed.count });
});
engage.post('/posts/:id/comments', slow, me, async (req, res) => {
  await need('comments');
  const postId = String(req.params.id);
  if (!(await db.post.findUnique({ where: { id: postId } }))) throw new Fail('Post not found', 404);
  res.status(201).json(await db.comment.create({ data: { postId, userId: res.locals.user.id, body: text.parse(req.body.body) } }));
});

/* Chat: one thread per customer and topic (product id, "service_<id>" or "general") */
const topic = z.string().regex(/^[a-z0-9_]+$/i).max(60).default('general');
engage.get('/chat', me, async (_q, res) => { res.json(await db.message.findMany({ where: { userId: res.locals.user.id }, orderBy: { createdAt: 'asc' } })); });
engage.post('/chat', slow, me, async (req, res) => {
  const b = z.object({ body: text, productId: topic }).parse(req.body);
  const m = await db.message.create({ data: { ...b, userId: res.locals.user.id } });
  await notify(ADMIN, 'message', `New message from ${res.locals.user.name}`);
  res.status(201).json(m);
});
engage.post('/chat/read', me, async (req, res) => {
  const productId = topic.parse(req.body.productId);
  await db.message.updateMany({ where: { userId: res.locals.user.id, productId, fromStore: true }, data: { read: true } });
  res.sendStatus(204);
});

/* Services */
engage.get('/services', async (_q, res) => { res.json(await db.service.findMany({ where: { active: true } })); });
engage.post('/services/:id/requests', slow, me, async (req, res) => {
  const serviceId = String(req.params.id);
  const s = await db.service.findFirst({ where: { id: serviceId, active: true } });
  if (!s) throw new Fail('Service not found', 404);
  const notes = text.parse(req.body.notes), userId: string = res.locals.user.id;
  const request = await db.serviceRequest.create({ data: { serviceId, userId, notes } });
  await db.message.create({ data: { userId, productId: `service_${serviceId}`, body: `Service request: ${s.name}. ${notes}` } });
  await notify(ADMIN, 'service', `New service request from ${res.locals.user.name}`);
  res.status(201).json(request);
});
engage.get('/service-requests', me, async (_q, res) => { res.json(await db.serviceRequest.findMany({ where: { userId: res.locals.user.id } })); });
engage.get('/collections', async (_q, res) => { res.json(await db.collection.findMany()); });
engage.get('/attributes', async (_q, res) => { res.json(await db.attribute.findMany()); });

/* Notifications (admins also see the store's own) */
const inbox = (u: { id: string; role: string }) => (u.role === 'admin' || u.role === 'super_admin' ? [u.id, ADMIN] : [u.id]);
engage.get('/notifications', me, async (_q, res) => {
  res.json(await db.notification.findMany({ where: { userId: { in: inbox(res.locals.user) } }, orderBy: { createdAt: 'desc' }, take: 50 }));
});
engage.post('/notifications/read', me, async (_q, res) => {
  await db.notification.updateMany({ where: { userId: { in: inbox(res.locals.user) } }, data: { read: true } });
  res.sendStatus(204);
});

/* Admin */
function crud(path: string, model: any, schema: z.AnyZodObject, onDelete?: (id: string) => Promise<unknown>) {
  engageAdmin.get(`/${path}`, async (_q, res) => { res.json(await model.findMany()); });
  engageAdmin.post(`/${path}`, async (req, res) => { res.status(201).json(await model.create({ data: schema.parse(req.body) })); });
  engageAdmin.patch(`/${path}/:id`, async (req, res) => { res.json(await model.update({ where: { id: String(req.params.id) }, data: schema.partial().parse(req.body) })); });
  engageAdmin.delete(`/${path}/:id`, async (req, res) => {
    const id = String(req.params.id);
    await model.delete({ where: { id } });
    await onDelete?.(id);
    res.sendStatus(204);
  });
}
const url = z.string().url().startsWith('https://');
crud('posts', db.post, z.object({ caption: text, media: url.nullish(), productIds: z.array(z.string()).optional(), featured: z.boolean().optional() }),
  async id => { await db.like.deleteMany({ where: { postId: id } }); await db.comment.deleteMany({ where: { postId: id } }); });
crud('services', db.service, z.object({ name: text, slug, description: z.string().max(1000).optional(), image: url.nullish(),
  price: z.number().int().min(0), duration: text, active: z.boolean().optional(), featured: z.boolean().optional() }));
crud('collections', db.collection, z.object({ name: text, slug, desc: z.string().nullish(), image: url.nullish(), productIds: z.array(z.string()) }));
crud('attributes', db.attribute, z.object({ name: text, type: z.enum(['select', 'color', 'text']).optional(), filterable: z.boolean().optional(), options: z.array(text) }),
  async id => {
    for (const p of await db.product.findMany({ select: { id: true, attributes: true } })) {
      const a = { ...(p.attributes as Record<string, string>) };
      if (id in a) { delete a[id]; await db.product.update({ where: { id: p.id }, data: { attributes: a } }); }
    }
  });
engageAdmin.delete('/comments/:id', async (req, res) => { await db.comment.delete({ where: { id: String(req.params.id) } }); res.sendStatus(204); });
engageAdmin.get('/chats', async (_q, res) => {
  const messages = (await db.message.findMany({ orderBy: { createdAt: 'desc' }, take: 1000 })).reverse();
  const users = await db.user.findMany({ where: { id: { in: [...new Set(messages.map(m => m.userId))] } }, ...names });
  res.json(messages.map(m => ({ ...m, customer: users.find(u => u.id === m.userId)?.name })));
});
engageAdmin.post('/chats/:userId', async (req, res) => {
  const b = z.object({ body: text, productId: topic }).parse(req.body);
  const userId = String(req.params.userId);
  const m = await db.message.create({ data: { ...b, userId, fromStore: true } });
  await notify(userId, 'message', 'New reply from the store');
  res.status(201).json(m);
});
engageAdmin.post('/chats/:userId/read', async (req, res) => {
  const productId = topic.parse(req.body.productId);
  await db.message.updateMany({ where: { userId: String(req.params.userId), productId, fromStore: false }, data: { read: true } });
  res.sendStatus(204);
});
engageAdmin.get('/service-requests', async (_q, res) => {
  const rows = await db.serviceRequest.findMany({ orderBy: { createdAt: 'desc' } });
  const users = await db.user.findMany({ where: { id: { in: rows.map(r => r.userId) } }, ...names });
  res.json(rows.map(r => ({ ...r, customer: users.find(u => u.id === r.userId)?.name })));
});
engageAdmin.patch('/service-requests/:id', async (req, res) => {
  const { status } = z.object({ status: z.enum(['confirmed', 'completed', 'cancelled']) }).parse(req.body);
  const r = await db.serviceRequest.update({ where: { id: String(req.params.id) }, data: { status } });
  await notify(r.userId, 'service', `Your service request is ${status}`);
  res.json(r);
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
