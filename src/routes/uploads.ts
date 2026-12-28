import { Router } from 'express';
import { z } from 'zod';
import { db, Fail } from '../lib';
export const uploads = Router();
export const uploadsAdmin = Router();
const MAX_BYTES = 1.5 * 1024 * 1024;

// The file type is read from the bytes themselves, never from what the browser claims (SVG is refused)
function sniff(b: Buffer) {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

uploadsAdmin.post('/uploads', async (req, res) => {
  const { data } = z.object({ data: z.string().min(1) }).parse(req.body);
  const bytes = Buffer.from(data.replace(/^data:[^,]*,/, ''), 'base64');
  if (bytes.length > MAX_BYTES) throw new Fail('Image is too large (1.5MB limit)', 413);
  const type = sniff(bytes);
  if (!type) throw new Fail('Only JPG, PNG or WebP images are allowed');
  const file = await db.upload.create({ data: { type, data: bytes }, select: { id: true } });
  const base = process.env.PUBLIC_URL?.replace(/\/$/, '') || `${req.protocol}://${req.get('host')}`;
  res.status(201).json({ url: `${base}/api/v1/uploads/${file.id}` });
});

uploads.get('/uploads/:id', async (req, res) => {
  const file = await db.upload.findUnique({ where: { id: String(req.params.id) } });
  if (!file) throw new Fail('Image not found', 404);
  // helmet blocks other sites from showing our files by default; the shop needs to
  res.set({ 'Content-Type': file.type, 'Cache-Control': 'public, max-age=31536000, immutable', 'Cross-Origin-Resource-Policy': 'cross-origin' });
  res.send(Buffer.from(file.data));
});
