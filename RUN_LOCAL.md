# Running TrustScore locally (no MongoDB)

The database is now a single SQLite file (`prisma/dev.db`). There is no server to connect to, so
college Wi-Fi, IP whitelisting and Atlas pauses no longer matter. The 30 Nagpur shops, their bills,
reviews and trust-score history are created by `prisma/seed-demo.ts` (all fictional sample data).

## One-time setup (do this at home, with internet)
```bash
cd ~/Desktop/"trustscore project"/TrustScore-main
nvm use 22
sed -i '' 's#^DATABASE_URL=.*#DATABASE_URL="file:./dev.db"#' .env
npx prisma generate
npx prisma db push
npm run seed:demo
```

## Every time you present
```bash
cd ~/Desktop/"trustscore project"/TrustScore-main
nvm use 22
npm run dev
```
Open http://localhost:3000

## Demo logins
- Customer: `customer@demo.com` / `customer123`
- Shopkeeper (owns Orange City Kirana): `shopkeeper@demo.com` / `shopkeeper123`
- Other owners: `owner.<shop>@demo.com` / `shopkeeper123` (for example `owner.chai@demo.com`)

## Useful commands
- `npm run reset`: wipe the local database and re-seed all 30 shops from scratch
- `npm run seed:demo`: add anything missing (safe to repeat)
- `npx prisma studio`: browse the data in the browser

## What still needs internet (optional)
Map tiles and address search (OpenStreetMap) and the Geist web font. If the college network blocks them,
the maps look empty and a fallback font is used; everything else works. OCR runs locally.
