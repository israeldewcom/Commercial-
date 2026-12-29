import { createHash } from 'crypto';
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

// Accepts either CLOUDINARY_URL or the three separate variables
function cloudinary() {
  const env = (k: string) => process.env[k]?.trim();
  const url = env('CLOUDINARY_URL');
  if (url?.startsWith('cloudinary://')) {
    const u = new URL(url);
    return { cloud: u.hostname, key: u.username, secret: u.password };
  }
  const cloud = env('CLOUDINARY_CLOUD_NAME'), key = env('CLOUDINARY_API_KEY'), secret = env('CLOUDINARY_API_SECRET');
  if (cloud && key && secret) return { cloud, key, secret };
  throw new Fail('Cloudinary is not set up on the server', 500);
}

uploadsAdmin.post('/uploads', async (req, res) => {
  const { data } = z.object({ data: z.string().min(1) }).parse(req.body);
  const bytes = Buffer.from(data.replace(/^data:[^,]*,/, ''), 'base64');
  if (bytes.length > MAX_BYTES) throw new Fail('Image is too large (1.5MB limit)', 413);
  const type = sniff(bytes);
  if (!type) throw new Fail('Only JPG, PNG or WebP images are allowed');

  const { cloud, key, secret } = cloudinary();
  const folder = 'commerce';
  const timestamp = String(Math.floor(Date.now() / 1000));
  // Signed upload: the signed fields in alphabetical order, followed by the secret
  const signature = createHash('sha1').update(`folder=${folder}&timestamp=${timestamp}${secret}`).digest('hex');
  const form = new FormData();
  form.set('file', `data:${type};base64,${bytes.toString('base64')}`);
  form.set('api_key', key);
  form.set('folder', folder);
  form.set('timestamp', timestamp);
  form.set('signature', signature);

  const r = await fetch(`https://api.cloudinary.com/v1_1/${cloud}/image/upload`, { method: 'POST', body: form, signal: AbortSignal.timeout(30_000) });
  const out = (await r.json().catch(() => ({}))) as { secure_url?: string; error?: { message?: string } };
  if (!r.ok || !out.secure_url) {
    console.error('Cloudinary upload failed', r.status, out.error?.message);
    throw new Fail(`Cloudinary: ${out.error?.message ?? 'upload failed'}`, 502);
  }
  res.status(201).json({ url: out.secure_url });
});

// Images saved in the database before the move to Cloudinary
uploads.get('/uploads/:id', async (req, res) => {
  const file = await db.upload.findUnique({ where: { id: String(req.params.id) } });
  if (!file) throw new Fail('Image not found', 404);
  // helmet blocks other sites from showing our files by default; the shop needs to
  res.set({ 'Content-Type': file.type, 'Cache-Control': 'public, max-age=31536000, immutable', 'Cross-Origin-Resource-Policy': 'cross-origin' });
  res.send(Buffer.from(file.data));
});
