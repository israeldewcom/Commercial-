# Commerce API 
1. Install Node 22 and PostgreSQL.
2. `cp .env.example .env` and fill it in.
3. `npm install`
4. `npm run db:migrate -- --name init`
5. `npm run db:seed`
6. `npm run dev`, then open http://localhost:4000/health

Money is in kobo (₦1 = 100). Send the access token as `Authorization: Bearer <token>`.
The refresh cookie assumes the front end and API share a site (e.g. shop.com and api.shop.com).
Production: `npm run build`, `npx prisma migrate deploy`, `npm start` (env vars set by the host).

Paystack webhook URL: https://YOUR-API/api/v1/webhooks/paystack (use test keys first).
