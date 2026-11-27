/**
 * Demo seed (NON-destructive, safe to run many times)
 *
 *   npm run seed:demo
 *
 * Creates (only what is missing):
 *   - demo login accounts (no OTP needed)
 *   - 30 sample shops in Nagpur, each with an owner, verified bills, reviews and a trust-score history
 *     computed with the v2 trust engine (confidence, aspect scores, badges, QR-verified share)
 *
 * All shop names / owners / reviews are FICTIONAL sample data.
 */

import { PrismaClient, ShopCategory, SentimentLabel, BillStatus } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { createHash } from 'crypto';
import { computeBadges, computeTrend, computeTrust, type EngineReview, type VerificationMethod } from '../src/lib/trust-engine';
import { calculateHybridReviewSentiment } from '../src/lib/review-scoring';
import { analyzeAspects, detectRatingTextMismatch, lexiconPolarity, triageComplaint } from '../src/lib/nlp-lite';

const prisma = new PrismaClient();

// ---------- tiny helpers (kept local so the seed does not depend on env-based encryption) ----------
const hashLookup = (prefix: string, value: string) => createHash('sha256').update(`${prefix}:${value}`).digest('hex');
const emailHash = (e: string) => hashLookup('email', e.trim().toLowerCase());
const phoneHash = (p: string) => hashLookup('phone', p.replace(/\D/g, ''));

const GST_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
function gstin(body14: string) {
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const v = GST_CHARS.indexOf(body14[i]);
    const p = v * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return body14 + GST_CHARS[(36 - (sum % 36)) % 36];
}

let seed = 20261017;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
const pick = <T,>(arr: T[]) => arr[Math.floor(rnd() * arr.length)];
const clampInt = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(x)));
const DAY = 86_400_000;

// ---------- demo accounts ----------
const DEMO_CUSTOMER = { name: 'Demo Customer', email: 'customer@demo.com', phone: '+919800000001', password: 'customer123' };
const DEMO_SHOPKEEPER = { name: 'Demo Shopkeeper', email: 'shopkeeper@demo.com', phone: '+919800000002', password: 'shopkeeper123' };

// 20 extra fictional customers so that reviews on a shop come from many different people
const EXTRA_CUSTOMERS = [
  ['Aarav Deshmukh', 'aarav.n@demo.com'], ['Isha Kulkarni', 'isha.n@demo.com'], ['Rohan Wankhede', 'rohan.n@demo.com'],
  ['Pooja Thakre', 'pooja.n@demo.com'], ['Sameer Bhoyar', 'sameer.n@demo.com'], ['Neha Chaudhari', 'neha.n@demo.com'],
  ['Kunal Raut', 'kunal.n@demo.com'], ['Shruti Bhagat', 'shruti.n@demo.com'], ['Akash Meshram', 'akash.n@demo.com'],
  ['Madhuri Gawande', 'madhuri.n@demo.com'], ['Yogesh Nimje', 'yogesh.n@demo.com'], ['Swati Patil', 'swati.n@demo.com'],
  ['Harsh Ladhe', 'harsh.n@demo.com'], ['Vaishnavi Dongre', 'vaishnavi.n@demo.com'], ['Tushar Zade', 'tushar.n@demo.com'],
  ['Ritu Bansod', 'ritu.n@demo.com'], ['Nikhil Wagh', 'nikhil.n@demo.com'], ['Komal Sahare', 'komal.n@demo.com'],
  ['Pranav Hedau', 'pranav.n@demo.com'], ['Anjali Borkar', 'anjali.n@demo.com'],
];

// ---------- 30 Nagpur shops (ALL FICTIONAL sample data) ----------
// quality = typical rating out of 10; bias nudges one aspect up/down; reviews = how many reviews to generate
interface SeedShop {
  name: string; description: string; category: ShopCategory; address: string; pincode: string;
  lat: number; lon: number; owner: string; ownerEmail: string; phone: string; quality: number;
  bias?: Partial<Record<'price' | 'quality' | 'behavior' | 'service', number>>; reviews: number;
}
const ph = (n: number) => `+9198000100${String(n).padStart(2, '0')}`;
const SHOPS: SeedShop[] = [
  // ---- original 10 ----
  { name: 'Orange City Kirana', description: 'Neighbourhood grocery with fresh vegetables, pulses and daily essentials. Home delivery within Dharampeth.', category: 'GROCERY', address: 'Shop 4, Bharat Nagar Road, Dharampeth', pincode: '440010', lat: 21.1368, lon: 79.0651, owner: DEMO_SHOPKEEPER.name, ownerEmail: DEMO_SHOPKEEPER.email, phone: DEMO_SHOPKEEPER.phone, quality: 8.4, reviews: 14 },
  { name: 'Saoji Spice House', description: 'Authentic Nagpuri Saoji mutton and chicken curries, plus vegetarian thalis. Family seating.', category: 'RESTAURANT', address: '12 Central Avenue, near Sitabuldi Market', pincode: '440012', lat: 21.1498, lon: 79.0806, owner: 'Prakash Saoji', ownerEmail: 'owner.saoji@demo.com', phone: ph(1), quality: 7.8, bias: { service: -1 }, reviews: 12 },
  { name: 'Lifeline Pharmacy', description: 'Genuine medicines at fair prices. Open late; free home delivery for senior citizens.', category: 'PHARMACY', address: 'Ground Floor, Sadar Main Road', pincode: '440001', lat: 21.1650, lon: 79.0780, owner: 'Dr. Anita Joshi', ownerEmail: 'owner.lifeline@demo.com', phone: ph(2), quality: 8.9, reviews: 13 },
  { name: 'Zero Mile Electronics', description: 'Mobiles, TVs and small appliances with an in-house repair desk.', category: 'ELECTRONICS', address: '27 Itwari Bazaar Lane', pincode: '440002', lat: 21.1450, lon: 79.1002, owner: 'Manoj Agrawal', ownerEmail: 'owner.zeromile@demo.com', phone: ph(3), quality: 6.4, bias: { price: -1.5, quality: 1 }, reviews: 10 },
  { name: 'Tiger Trail Fashion', description: 'Ethnic and western wear for the whole family; tailoring and alterations in-store.', category: 'CLOTHING', address: '8 Mahal Gate Road, Gandhibagh', pincode: '440032', lat: 21.1473, lon: 79.0997, owner: 'Farhan Sheikh', ownerEmail: 'owner.tigertrail@demo.com', phone: ph(4), quality: 7.2, reviews: 9 },
  { name: 'Ramdaspeth Fresh Mart', description: 'Supermarket-style grocery and packaged foods. Parking available.', category: 'GROCERY', address: '31 Ramdaspeth Square, Wardha Road', pincode: '440010', lat: 21.1352, lon: 79.0768, owner: 'Sunil Mehta', ownerEmail: 'owner.freshmart@demo.com', phone: ph(5), quality: 5.2, bias: { service: -1.5, behavior: -1 }, reviews: 11 },
  { name: 'Manish Nagar Tiffin Centre', description: 'Home-style tiffin, poha-jalebi breakfast and daily thalis. Loved by students and office-goers.', category: 'RESTAURANT', address: 'Plot 19, Manish Nagar Main Road', pincode: '440015', lat: 21.0932, lon: 79.0629, owner: 'Sushma Ingle', ownerEmail: 'owner.tiffin@demo.com', phone: ph(6), quality: 9.0, reviews: 14 },
  { name: 'Wardha Road Auto Care', description: 'Two-wheeler and car servicing, washing and spare parts.', category: 'SERVICE', address: 'Opp. Khamla Chowk, Wardha Road', pincode: '440025', lat: 21.1102, lon: 79.0752, owner: 'Dinesh Pawar', ownerEmail: 'owner.autocare@demo.com', phone: ph(7), quality: 4.3, bias: { service: -1.5, price: -1 }, reviews: 10 },
  { name: 'Pratap Nagar Medico', description: 'Chemist and wellness store: medicines, diagnostics kits and baby care.', category: 'PHARMACY', address: '5 Pratap Nagar Chowk', pincode: '440022', lat: 21.1271, lon: 79.0603, owner: 'Rajesh Dhoke', ownerEmail: 'owner.medico@demo.com', phone: ph(8), quality: 7.5, reviews: 8 },
  { name: 'Civil Lines Gadget Hub', description: 'Laptops, accessories and gaming gear. Genuine products with brand warranty.', category: 'ELECTRONICS', address: '14 Civil Lines, near Rajbhavan Road', pincode: '440001', lat: 21.1562, lon: 79.0821, owner: 'Tanmay Gokhale', ownerEmail: 'owner.gadgethub@demo.com', phone: ph(9), quality: 6.9, bias: { price: -1 }, reviews: 9 },
  // ---- 20 more ----
  { name: 'Gandhibagh Dry Fruits & Spices', description: 'Loose spices, dry fruits and masalas ground fresh every morning. Bulk discounts for weddings.', category: 'GROCERY', address: '22 Gandhibagh Market Road', pincode: '440032', lat: 21.1481, lon: 79.1012, owner: 'Hemant Jain', ownerEmail: 'owner.dryfruits@demo.com', phone: ph(10), quality: 8.1, bias: { price: -0.5 }, reviews: 11 },
  { name: 'Bajaj Nagar Chai Tapri', description: 'Kadak masala chai, bun-maska, vada pav and quick snacks. Popular evening hangout for students.', category: 'RESTAURANT', address: 'Corner of Bajaj Nagar Chowk', pincode: '440010', lat: 21.1319, lon: 79.0661, owner: 'Ganesh Katole', ownerEmail: 'owner.chai@demo.com', phone: ph(11), quality: 8.6, bias: { price: 0.8 }, reviews: 13 },
  { name: 'Sadar Bakery & Cakes', description: 'Freshly baked bread, pastries and custom celebration cakes since 1994.', category: 'RESTAURANT', address: '9 Sadar Bazaar Road', pincode: '440001', lat: 21.1638, lon: 79.0793, owner: 'Cyrus Pinto', ownerEmail: 'owner.bakery@demo.com', phone: ph(12), quality: 8.0, bias: { price: -0.7 }, reviews: 10 },
  { name: 'Laxmi Nagar Family Restaurant', description: 'Multi-cuisine family restaurant with a Sunday buffet and party hall.', category: 'RESTAURANT', address: '3 Laxmi Nagar Square', pincode: '440022', lat: 21.1226, lon: 79.0662, owner: 'Deepak Raut', ownerEmail: 'owner.laxmirest@demo.com', phone: ph(13), quality: 6.2, bias: { service: -1.2 }, reviews: 12 },
  { name: 'CityCare Medicos', description: 'Medicines, surgical items and health supplements. Prescription uploaded on WhatsApp gets ready in 15 minutes.', category: 'PHARMACY', address: 'Opp. Medical Square Bus Stop', pincode: '440009', lat: 21.1281, lon: 79.0953, owner: 'Mrunal Kale', ownerEmail: 'owner.citycare@demo.com', phone: ph(14), quality: 8.7, reviews: 12 },
  { name: 'Dhantoli Wellness Pharmacy', description: 'Chemist with ayurvedic and homeopathic range. Blood pressure and sugar check at the counter.', category: 'PHARMACY', address: '17 Dhantoli Main Road', pincode: '440012', lat: 21.1389, lon: 79.0779, owner: 'Vandana Kelkar', ownerEmail: 'owner.wellness@demo.com', phone: ph(15), quality: 7.1, reviews: 9 },
  { name: 'Sakkardara Mobile Point', description: 'New and refurbished smartphones, chargers, covers and quick screen replacement.', category: 'ELECTRONICS', address: '6 Sakkardara Chowk', pincode: '440009', lat: 21.1169, lon: 79.1158, owner: 'Imran Qureshi', ownerEmail: 'owner.mobilepoint@demo.com', phone: ph(16), quality: 5.6, bias: { quality: -1, behavior: -0.5 }, reviews: 11 },
  { name: 'Shankar Nagar Home Appliances', description: 'Refrigerators, washing machines, ACs and kitchen appliances with free installation.', category: 'ELECTRONICS', address: '40 Shankar Nagar Square', pincode: '440010', lat: 21.1366, lon: 79.0708, owner: 'Anil Sarda', ownerEmail: 'owner.appliances@demo.com', phone: ph(17), quality: 7.7, bias: { service: 0.5 }, reviews: 10 },
  { name: 'Trimurti Nagar Cycle & Bike Works', description: 'Bicycle sales and puncture repair, plus basic two-wheeler servicing.', category: 'SERVICE', address: '12 Trimurti Nagar Road', pincode: '440022', lat: 21.1124, lon: 79.0552, owner: 'Ramesh Wasnik', ownerEmail: 'owner.cyclebike@demo.com', phone: ph(18), quality: 7.4, bias: { price: 1 }, reviews: 8 },
  { name: 'Ambazari Glow Salon', description: 'Unisex salon: haircut, facials, bridal makeup and grooming packages. Appointment recommended.', category: 'SERVICE', address: 'First Floor, Ambazari Lake Road', pincode: '440033', lat: 21.1262, lon: 79.0431, owner: 'Rupali Dhande', ownerEmail: 'owner.glowsalon@demo.com', phone: ph(19), quality: 6.8, bias: { price: -1, quality: 0.8 }, reviews: 10 },
  { name: 'Wadi Tailoring & Boutique', description: 'Stitching, blouse designs, alterations and ready-made kurtis. Festival orders accepted early.', category: 'CLOTHING', address: '8 Wadi Naka, Amravati Road', pincode: '440023', lat: 21.1714, lon: 79.0362, owner: 'Shilpa Gaikwad', ownerEmail: 'owner.boutique@demo.com', phone: ph(20), quality: 7.9, bias: { service: -0.8 }, reviews: 9 },
  { name: 'Jaripatka Saree Emporium', description: 'Silk, cotton and Paithani sarees plus dress material at wholesale-friendly rates.', category: 'CLOTHING', address: '15 Jaripatka Main Road', pincode: '440014', lat: 21.1684, lon: 79.1104, owner: 'Lalit Bhatia', ownerEmail: 'owner.sarees@demo.com', phone: ph(21), quality: 8.3, reviews: 12 },
  { name: 'Mahal Little Stars Kids Wear', description: "Children's clothing, school uniforms and festive wear for ages 0-14.", category: 'CLOTHING', address: '31 Mahal Chowk', pincode: '440032', lat: 21.1455, lon: 79.0986, owner: 'Seema Tiwari', ownerEmail: 'owner.kidswear@demo.com', phone: ph(22), quality: 4.8, bias: { price: -1.2, behavior: -0.8 }, reviews: 9 },
  { name: 'Hingna Road Hardware & Paints', description: 'Building hardware, plumbing and electrical fittings, with a paint tinting machine.', category: 'OTHER', address: '104 Hingna Road, MIDC Gate', pincode: '440016', lat: 21.1042, lon: 79.0309, owner: 'Bhaskar Lokhande', ownerEmail: 'owner.hardware@demo.com', phone: ph(23), quality: 7.0, bias: { service: -0.5 }, reviews: 8 },
  { name: 'Dharampeth Books & Stationery', description: 'Textbooks, competitive exam guides, stationery, art supplies and photocopy service.', category: 'OTHER', address: '2 Dharampeth Extension', pincode: '440010', lat: 21.1405, lon: 79.0668, owner: 'Kiran Joglekar', ownerEmail: 'owner.books@demo.com', phone: ph(24), quality: 8.5, reviews: 11 },
  { name: 'Besa Fresh Fruits & Vegetables', description: 'Daily mandi-fresh fruits and vegetables, delivered to apartments in Besa and Beltarodi.', category: 'GROCERY', address: 'Besa Road, near Ganesh Mandir', pincode: '440037', lat: 21.0642, lon: 79.0981, owner: 'Santosh Hatwar', ownerEmail: 'owner.fruitveg@demo.com', phone: ph(25), quality: 5.9, bias: { quality: -1, price: 0.5 }, reviews: 10 },
  { name: 'Narendra Nagar Dairy & Provisions', description: 'Fresh milk, paneer, curd and basic provisions. Newly opened, so still building its reputation.', category: 'GROCERY', address: '7 Narendra Nagar Chowk', pincode: '440015', lat: 21.1125, lon: 79.0737, owner: 'Gopal Nagpure', ownerEmail: 'owner.dairy@demo.com', phone: ph(26), quality: 9.3, reviews: 2 },
  { name: 'Kamptee Road Tyre & Battery', description: 'Tyres, batteries, wheel alignment and balancing for cars and bikes.', category: 'SERVICE', address: '58 Kamptee Road', pincode: '440026', lat: 21.1781, lon: 79.1297, owner: 'Javed Ansari', ownerEmail: 'owner.tyres@demo.com', phone: ph(27), quality: 3.8, bias: { service: -1, price: -1.5 }, reviews: 9 },
  { name: 'Congress Nagar Pet Paradise', description: 'Pet food, accessories, aquarium fish and grooming. Brand new store with a few early reviews.', category: 'OTHER', address: '11 Congress Nagar Road', pincode: '440012', lat: 21.1210, lon: 79.0682, owner: 'Ankita Mahajan', ownerEmail: 'owner.petshop@demo.com', phone: ph(28), quality: 9.0, reviews: 3 },
  { name: 'Telephone Exchange Print & Xerox Hub', description: 'Photocopy, colour printing, spiral binding, lamination and passport-photo service.', category: 'SERVICE', address: 'Shop 2, Telephone Exchange Square', pincode: '440012', lat: 21.1390, lon: 79.0935, owner: 'Vishal Dhurve', ownerEmail: 'owner.printhub@demo.com', phone: ph(29), quality: 7.6, bias: { price: 0.8, service: -0.6 }, reviews: 10 },
];

// ---------- review text pools (English + Hinglish + a little Marathi), by category ----------
type Bucket = 'POS' | 'NEU' | 'NEG';
const GENERIC: Record<Bucket, string[]> = {
  POS: [
    'Excellent service and fresh products. The owner was very polite and prices are reasonable.',
    'Great quality and quick service. Staff is friendly and helpful, will visit again.',
    'Best shop in the area, honest pricing and genuine products. Highly recommended.',
    'Dukan ka maal bahut accha hai aur daam bhi sahi hai. Owner ka behaviour badhiya hai.',
    'Very satisfied. Fast billing, clean shop and helpful staff. Good value for money.',
    'Quality chhan aahe, owner changla boltat. Prices are fair.',
  ],
  NEU: [
    'Average experience. Products are okay but service could be faster.',
    'Decent shop. Prices are moderate, nothing special though.',
    'Quality is fine but the shop gets crowded and waiting time is long.',
    'Theek-thaak dukan hai, maal accha hai lekin daam thoda zyada hai.',
    'Prices are cheap but the staff was a bit rude.',
    'Good quality products but the service was slow and the price is on the higher side.',
  ],
  NEG: [
    'Staff was rude and the service was very slow. Prices are too high for this quality.',
    'Product was stale and the owner refused to replace it. Very disappointing experience.',
    'Overcharged me above the MRP and the behaviour was arrogant. Not recommended.',
    'Bahut bekar service, der se mila saman aur owner ka behaviour kharab tha.',
    'Defective item sold, no refund given. Waste of money and time.',
    'Waiting time was very long and the staff ignored us. Poor service.',
  ],
};
const BY_CATEGORY: Record<ShopCategory, Record<Bucket, string[]>> = {
  GROCERY: {
    POS: ['Vegetables are always fresh and the weighing is honest. Home delivery was on time.', 'Wide range of pulses and masalas, good packaging and fair rates. Owner knows regular customers by name.', 'Milk, atta and oil all at MRP or less. Very reliable for monthly shopping.'],
    NEU: ['Stock is good but a few items were near expiry, so check dates. Billing was quick.', 'Rates are okay compared to the supermarket, but the shop gets very crowded in the evening.'],
    NEG: ['Got a packet past its expiry date and the staff argued when I pointed it out. Poor handling.', 'Vegetables were wilted and they charged more than the board price. Will not shop here again.', 'Delivery came two hours late and a few items were missing from the bag.'],
  },
  RESTAURANT: {
    POS: ['Food was hot, tasty and well spiced. Portion size is generous and the staff served us quickly.', 'Loved the thali, everything tasted homemade and the place is clean. Value for money.', 'Khana ekdum zhakkas hota, service fast and the price is very reasonable.'],
    NEU: ['Taste is good but we waited 40 minutes for the order. Seating is tight on weekends.', 'Food is decent and priced fairly, though the cleanliness could be better.'],
    NEG: ['Food arrived cold and the waiter was rude when we complained. Overpriced for the quality.', 'Found the curry stale and oily. Hygiene is poor and the manager ignored the issue.', 'Khana bekar tha aur bill zyada laga diya. Service bahut slow thi.'],
  },
  PHARMACY: {
    POS: ['They always have the medicine in stock and the pharmacist explains the dosage clearly. Honest MRP billing.', 'Quick service even late at night. Home delivery for my father was prompt and polite.', 'Genuine medicines, proper bill and a helpful pharmacist. Highly trustworthy.'],
    NEU: ['Medicines are genuine but they were out of stock of one item, so I had to wait a day.', 'Staff is knowledgeable, but the counter is crowded and billing takes time.'],
    NEG: ['Charged above MRP on a strip and refused to give a discount slip. Not happy at all.', 'Pharmacist was in a hurry and did not explain anything. Long waiting time and rude staff.', 'Gave a substitute medicine without asking me first. Poor service and bad behaviour.'],
  },
  ELECTRONICS: {
    POS: ['Genuine product with proper warranty and GST bill. The owner explained all the options patiently.', 'Got a good price on my TV and installation was done the same day. Very satisfied.', 'Repair was done quickly and the price quoted was exactly what I paid. Honest shop.'],
    NEU: ['Product range is good but the price is higher than online. Service desk is a bit slow.', 'Staff is helpful, however the warranty process took longer than they promised.'],
    NEG: ['Phone developed a fault in a week and they refused to replace it. Terrible after-sales service.', 'Sold me a refurbished item as new. Very disappointing, the owner was rude about it.', 'Overpriced accessories and the cover broke in two days. Defective product, no refund.'],
  },
  CLOTHING: {
    POS: ['Beautiful collection and the fabric quality is excellent. Alterations were ready on time.', 'Nice variety for the festival season and the staff did not pressure us. Fair prices.', 'Kapda bahut accha hai aur fitting perfect thi. Owner ne discount bhi diya.'],
    NEU: ['Collection is good but sizes were limited, and trial rooms are always full.', 'Fabric is decent and the price is moderate, though the exchange policy is strict.'],
    NEG: ['Colour faded after the first wash and they refused an exchange. Poor quality for the price.', 'Staff was rude when I asked to see more options. Overpriced and not recommended.', 'Stitching came out wrong and the delivery was late by a week. Very disappointing.'],
  },
  SERVICE: {
    POS: ['Work was finished on the promised day and the charges were exactly as quoted. Very professional.', 'Polite staff, clean work and fair price. They even explained what was fixed.', 'Kaam ekdum time pe hua aur charges bhi sahi the. Recommended.'],
    NEU: ['Work quality is fine but the waiting time was long and they did not call back.', 'Prices are fair but the shop is messy and the staff talks too much on the phone.'],
    NEG: ['They charged for repairs that were not needed and the problem returned the next day. Poor service.', 'Vehicle was returned late, dirty and with a new scratch. Staff behaviour was arrogant.', 'Extra charges added to the final bill without asking me. Bahut kharab experience.'],
  },
  OTHER: {
    POS: ['Everything I needed was available and the owner helped me choose. Prices are fair and billing is quick.', 'Genuine stock, honest advice and very helpful staff. My go-to place in this area.', 'Chhan collection, changli service and price pan barobar.'],
    NEU: ['Good range of products but a few things were out of stock. Prices are average.', 'Helpful owner, but the shop is cramped and checkout takes time.'],
    NEG: ['Charged more than the printed price and the staff was dismissive. Will look elsewhere.', 'Item was defective and they refused to take it back. Very poor service.', 'Long wait, rude behaviour and no proper bill given. Not recommended.'],
  },
};

type Aspect = 'price' | 'quality' | 'behavior' | 'service';

async function ensureUser(opts: { name: string; email: string; phone: string; password: string; role: 'CUSTOMER' | 'SHOPKEEPER' }) {
  const email = opts.email.toLowerCase();
  const existing = await prisma.user.findFirst({ where: { OR: [{ emailHash: emailHash(email) }, { email }] } });
  if (existing) return { user: existing, created: false };
  const user = await prisma.user.create({
    data: {
      email,
      emailHash: emailHash(email),
      name: opts.name,
      phone: opts.phone,
      phoneHash: phoneHash(opts.phone),
      passwordHash: await bcrypt.hash(opts.password, 10),
      role: opts.role,
      isVerified: true,
    },
  });
  return { user, created: true };
}

async function main() {
  console.log('Seeding demo accounts + 30 Nagpur shops into the local SQLite database (non-destructive)...');

  // ---- customers
  const { user: demoCustomer, created: cCreated } = await ensureUser({ ...DEMO_CUSTOMER, role: 'CUSTOMER' });
  const customers = [demoCustomer];
  for (let i = 0; i < EXTRA_CUSTOMERS.length; i += 1) {
    const [name, email] = EXTRA_CUSTOMERS[i];
    const { user } = await ensureUser({ name, email, phone: `+91980002${String(1000 + i)}`, password: 'customer123', role: 'CUSTOMER' });
    customers.push(user);
  }
  console.log(`  customers ready (${cCreated ? 'created' : 'already existed'}: ${DEMO_CUSTOMER.email})`);

  // ---- shops
  let createdShops = 0;
  for (let idx = 0; idx < SHOPS.length; idx += 1) {
    const s = SHOPS[idx];
    const regNo = `NGP2026-${String(idx + 1).padStart(3, '0')}`;
    if (await prisma.shop.findUnique({ where: { registrationNo: regNo } })) {
      console.log(`  - ${s.name}: already exists, skipped`);
      continue;
    }

    const isDemoOwner = s.ownerEmail === DEMO_SHOPKEEPER.email;
    const { user: owner } = await ensureUser({
      name: s.owner,
      email: s.ownerEmail,
      phone: s.phone,
      password: 'shopkeeper123',
      role: 'SHOPKEEPER',
    });
    // a shopkeeper can own only one shop: skip if this owner already has a different one
    if (await prisma.shop.findUnique({ where: { ownerId: owner.id } })) {
      console.log(`  - ${s.name}: owner ${s.ownerEmail} already owns a shop, skipped`);
      continue;
    }

    const shop = await prisma.shop.create({
      data: {
        name: s.name,
        description: s.description,
        category: s.category,
        address: s.address,
        city: 'Nagpur',
        pincode: s.pincode,
        latitude: s.lat,
        longitude: s.lon,
        phone: s.phone,
        email: s.ownerEmail,
        registrationNo: regNo,
        gstNumber: gstin(`27${'ABCDE'.split('').map((c, k) => String.fromCharCode(((c.charCodeAt(0) - 65 + idx + k) % 26) + 65)).join('')}${String(1200 + idx * 37).padStart(4, '0')}F1Z`),
        ownerId: owner.id,
        isVerified: true,
        isActive: true,
      },
    });

    // ---- reviews (spread over the last ~75 days)
    const engine: Array<EngineReview & { when: Date }> = [];
    let complaints = 0;
    const usedTexts = new Set<string>(); // avoid near-duplicate texts inside one shop
    for (let i = 0; i < s.reviews; i += 1) {
      const customer = customers[(i + idx) % customers.length];
      const base = s.quality;
      const rate = (aspect: Aspect) => clampInt(base + (s.bias?.[aspect] ?? 0) + (rnd() - 0.5) * 3.2, 1, 10);
      const ratings = { priceRating: rate('price'), qualityRating: rate('quality'), behaviorRating: rate('behavior'), serviceRating: rate('service') };
      const avg = (ratings.priceRating + ratings.qualityRating + ratings.behaviorRating + ratings.serviceRating) / 4;
      const bucket: Bucket = avg >= 7 ? 'POS' : avg >= 5 ? 'NEU' : 'NEG';
      const pool = [...BY_CATEGORY[s.category][bucket], ...GENERIC[bucket]];
      const fresh = pool.filter((t) => !usedTexts.has(t));
      const reviewText = pick(fresh.length ? fresh : pool);
      usedTexts.add(reviewText);

      const textPolarity = lexiconPolarity(reviewText).polarity;
      const hybrid = calculateHybridReviewSentiment({ ...ratings, textPolarity });
      const absa = await analyzeAspects(reviewText);
      const mismatch = detectRatingTextMismatch({ ...ratings, textPolarity, aspects: absa.aspects });
      const isComplaint = hybrid.hybridLabel === 'NEGATIVE';
      const triage = isComplaint ? triageComplaint(reviewText, hybrid.hybridPolarity) : null;
      if (isComplaint) complaints += 1;

      const method: VerificationMethod = rnd() < 0.6 ? 'QR_SIGNED' : 'OCR_UPLOAD';
      const fraudScore = method === 'OCR_UPLOAD' ? Math.round(rnd() * 0.18 * 100) / 100 : 0;
      const when = new Date(Date.now() - (75 - (i / Math.max(1, s.reviews - 1)) * 73 + rnd() * 2) * DAY);
      const total = 80 + Math.floor(rnd() * 2900);

      const bill = await prisma.bill.create({
        data: {
          billNumber: `SEED-NGP${idx + 1}-${i + 1}`,
          shopId: shop.id,
          customerId: customer.id,
          customerName: customer.name,
          billDate: new Date(when.getTime() - DAY * rnd() * 2),
          totalAmount: total,
          items: JSON.stringify([{ name: 'Assorted items', quantity: 1, price: total }]),
          status: BillStatus.USED,
          verifiedAt: when,
          verificationMethod: method,
          fraudScore,
          createdAt: when,
        },
      });

      await prisma.review.create({
        data: {
          billId: bill.id,
          shopId: shop.id,
          customerId: customer.id,
          ...ratings,
          reviewText,
          sentimentScore: hybrid.hybridPolarity,
          sentimentLabel: hybrid.hybridLabel as SentimentLabel,
          aspects: JSON.stringify(absa.aspects),
          isComplaint,
          complaintStatus: isComplaint ? 'pending' : null,
          verificationMethod: method,
          mismatchFlag: mismatch.mismatch,
          complaintCategory: triage?.category ?? null,
          urgency: triage?.urgency ?? null,
          suggestedReply: triage?.suggestedReply ?? null,
          createdAt: when,
        },
      });

      engine.push({
        customerId: customer.id,
        ...ratings,
        sentimentScore: hybrid.hybridPolarity,
        reviewText,
        createdAt: when,
        when,
        verificationMethod: method,
        billAmount: total,
        billFraudScore: fraudScore,
        mismatchFlag: mismatch.mismatch,
      });
    }

    // ---- trust-score history: 4 snapshots so the history chart has data
    engine.sort((a, b) => a.when.getTime() - b.when.getTime());
    const snaps = [0.4, 0.62, 0.82, 1].map((f) => Math.max(1, Math.round(engine.length * f)));
    let previousScore: number | null = null;
    for (let k = 0; k < snaps.length; k += 1) {
      const subset = engine.slice(0, snaps[k]);
      const at = k === snaps.length - 1 ? new Date() : new Date(subset[subset.length - 1].when.getTime() + 3600_000);
      const result = computeTrust(subset, { now: at });
      const trend = computeTrend(result.score, previousScore);
      previousScore = result.score;
      const badges = k === snaps.length - 1
        ? computeBadges({ result, trend, complaintCount: complaints, complaintResponseRate: 0 })
        : [];
      await prisma.trustScore.create({
        data: {
          shopId: shop.id,
          score: Math.round(result.score * 100) / 100,
          weightedScore: Math.round(result.score * 100) / 100,
          totalReviews: result.totalReviews,
          positiveCount: result.positiveCount,
          neutralCount: result.neutralCount,
          negativeCount: result.negativeCount,
          trend,
          confidence: Math.round(result.confidence * 1000) / 1000,
          lowerBound: Math.round(result.lowerBound * 100) / 100,
          upperBound: Math.round(result.upperBound * 100) / 100,
          rankScore: Math.round(result.rankScore * 100) / 100,
          aspectScores: JSON.stringify(result.aspectScores),
          badges: JSON.stringify(badges),
          qrVerifiedShare: Math.round(result.qrVerifiedShare * 1000) / 1000,
          calculatedAt: at,
        },
      });
    }

    createdShops += 1;
    console.log(`  + ${s.name} (${s.category}) - ${s.reviews} reviews, final trust ${previousScore!.toFixed(1)}${isDemoOwner ? '   <- owned by the demo shopkeeper' : ''}`);
  }

  console.log(`\nDone. New Nagpur shops created: ${createdShops}`);
  console.log('\nDEMO LOGINS (email + password, no OTP needed)');
  console.log(`  Customer   : ${DEMO_CUSTOMER.email}   /  ${DEMO_CUSTOMER.password}`);
  console.log(`  Shopkeeper : ${DEMO_SHOPKEEPER.email}  /  ${DEMO_SHOPKEEPER.password}   (owns Orange City Kirana)`);
  console.log('  Other shop owners: owner.<shop>@demo.com (for example owner.chai@demo.com), password shopkeeper123');
}

main()
  .catch((e) => {
    console.error('Seeding failed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
