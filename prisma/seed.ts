import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
const db = new PrismaClient();
const img = (s: string, w = 600, h = 800) => `https://picsum.photos/seed/${s}/${w}/${h}`;
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

async function demo() {
  if (await db.product.count()) return console.log('Products already exist, demo data skipped');
  const cat: Record<string, string> = {};
  for (const [i, name] of ['Fashion', 'Beauty', 'Electronics', 'Home', 'Bags', 'Shoes'].entries())
    cat[name] = (await db.category.upsert({ where: { slug: slug(name) }, update: {}, create: { name, slug: slug(name), sort: i + 1, image: img(slug(name), 400, 500) } })).id;
  // name, category, price in naira, stock
  const rows: [string, string, number, number][] = [
    ['Oversized Wool Coat', 'Fashion', 185000, 25], ['Silk Slip Dress', 'Fashion', 95000, 17], ['Vitamin C Serum', 'Beauty', 28000, 45],
    ['Wireless Headphones Pro', 'Electronics', 145000, 22], ['Smart Watch Ultra', 'Electronics', 210000, 15], ['Ceramic Vase Set', 'Home', 42000, 28],
    ['Leather Tote Bag', 'Bags', 125000, 30], ['Minimalist Sneakers', 'Shoes', 75000, 30], ['Cotton Linen Shirt', 'Fashion', 38000, 20],
    ['Fragrance Discovery Set', 'Beauty', 55000, 35],
  ];
  const ids: string[] = [];
  for (const [i, [name, c, price, stock]] of rows.entries())
    ids.push((await db.product.create({ data: { name, slug: slug(name), categoryId: cat[c], price: price * 100, images: [img(slug(name))],
      description: name, status: 'published', featured: i < 8, variants: { create: [{ price: price * 100, stock }] } } })).id);
  await db.zone.createMany({ data: [
    { name: 'Lagos Mainland', cities: ['Ikeja', 'Surulere'], fee: 200000, freeThreshold: 10000000, eta: '1-2 days' },
    { name: 'Lagos Island', cities: ['Victoria Island', 'Lekki', 'Ikoyi'], fee: 300000, freeThreshold: 10000000, eta: '1-2 days' },
    { name: 'Nationwide', cities: ['*'], fee: 500000, freeThreshold: 20000000, eta: '3-5 days' },
  ] });
  for (const [name, price, duration] of [['Personal Styling', 25000, '45 min'], ['Gift Wrapping', 5000, 'Same day'], ['Device Setup', 15000, '30 min']] as const)
    await db.service.create({ data: { name, slug: slug(name), price: price * 100, duration, featured: true, image: img(slug(name), 600, 400) } });
  await db.post.create({ data: { caption: 'The oversized wool coat is back in stock.', media: img('post1', 600, 750), productIds: [ids[0]], featured: true } });
  await db.post.create({ data: { caption: 'Vitamin C Serum, our most-loved beauty product.', media: img('post2', 600, 750), productIds: [ids[2]], featured: true } });
  await db.collection.create({ data: { name: 'Summer Edit', slug: 'summer-edit', desc: 'Warm-weather essentials', productIds: [ids[1], ids[8], ids[7]], image: img('summer', 600, 400) } });
  await db.attribute.create({ data: { name: 'Color', type: 'color', options: ['Black', 'White', 'Beige'] } });
  await db.attribute.create({ data: { name: 'Size', options: ['S', 'M', 'L'] } });
}

async function main() {
  const { ADMIN_EMAIL, ADMIN_PASSWORD, SEED_DEMO } = process.env;
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD || ADMIN_PASSWORD.length < 12) throw new Error('Set ADMIN_EMAIL and ADMIN_PASSWORD (12+ characters)');
  await db.user.upsert({
    where: { email: ADMIN_EMAIL.toLowerCase() }, update: {},
    create: { email: ADMIN_EMAIL.toLowerCase(), name: 'Store Owner', role: 'super_admin', passwordHash: await bcrypt.hash(ADMIN_PASSWORD, 12) },
  });
  await db.setting.upsert({ where: { key: 'brand' }, update: {}, create: { key: 'brand', value: { name: 'Aurelia', currency: 'NGN', symbol: '₦' } } });
  if (SEED_DEMO === 'true') await demo();
}
main().finally(() => db.$disconnect());
