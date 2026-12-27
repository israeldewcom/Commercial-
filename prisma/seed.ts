import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
const db = new PrismaClient();
async function main() {
  const { ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD || ADMIN_PASSWORD.length < 12) throw new Error('Set ADMIN_EMAIL and ADMIN_PASSWORD (12+ characters)');
  await db.user.upsert({
    where: { email: ADMIN_EMAIL.toLowerCase() }, update: {},
    create: { email: ADMIN_EMAIL.toLowerCase(), name: 'Store Owner', role: 'super_admin', passwordHash: await bcrypt.hash(ADMIN_PASSWORD, 12) },
  });
  await db.setting.upsert({ where: { key: 'brand' }, update: {}, create: { key: 'brand', value: { name: 'Aurelia', currency: 'NGN', symbol: '₦' } } });
}
main().finally(() => db.$disconnect());
