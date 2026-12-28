import express, { ErrorRequestHandler } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { Prisma } from '@prisma/client';
import { ZodError } from 'zod';
import { Fail } from './lib';
import { engage, engageAdmin } from './routes/engage';
import { auth } from './routes/auth';
import { uploads, uploadsAdmin } from './routes/uploads';
import { store } from './routes/store';
import { admin } from './routes/admin';
import { sales, salesAdmin, webhook, expireOrders } from './routes/sales';
const app = express();
app.set('trust proxy', 1);
app.post('/api/v1/webhooks/paystack', express.raw({ type: 'application/json' }), webhook);
app.use(helmet(), cors({ origin: process.env.CORS_ORIGIN?.split(','), credentials: true }));
// Image uploads need a bigger body limit than everything else
app.use('/api/v1/admin/uploads', express.json({ limit: '3mb' }));
app.use(express.json({ limit: '200kb' }), cookieParser());
app.get('/health', (_req, res) => { res.json({ ok: true }); });
app.use('/api/v1/auth', auth);
app.use('/api/v1', store);
app.use('/api/v1', uploads);
admin.use(salesAdmin);
admin.use(engageAdmin);
admin.use(uploadsAdmin);
app.use('/api/v1', engage);
app.use('/api/v1', sales);
app.use('/api/v1/admin', admin);
const errors: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof Fail) { res.status(err.status).json({ error: err.message }); return; }
  if (err instanceof ZodError) { res.status(400).json({ error: err.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') }); return; }
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2023') { res.status(400).json({ error: 'Invalid id' }); return; }
    if (err.code === 'P2034') { res.status(409).json({ error: 'Busy, please try again' }); return; }
    if (err.code === 'P2002') { res.status(409).json({ error: 'That value is already in use' }); return; }
    if (err.code === 'P2025') { res.status(404).json({ error: 'Record not found' }); return; }
    if (err.code === 'P2003') { res.status(400).json({ error: 'A linked record does not exist' }); return; }
  }
  if (err.type === 'entity.parse.failed') { res.status(400).json({ error: 'Invalid JSON' }); return; }
  console.error(err);
  res.status(500).json({ error: 'Server error' });
};
app.use(errors);
app.listen(Number(process.env.PORT) || 4000, () => console.log('API running'));
setInterval(() => expireOrders().catch(console.error), 60_000);
