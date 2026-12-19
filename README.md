# Camdev Pro Store

A responsive herbal wellness storefront with:
- INR pricing
- WhatsApp order enquiries to +91 98147 14714
- Razorpay Standard Checkout
- Server-side order creation and payment signature verification
- SQLite order records
- Razorpay webhook signature validation
- Product catalogue managed in `products.json`
- Customer accounts at `/account` (register/sign in, orders, addresses, saved payment-card references, wishlist, reviews, settings)
- Multi-step checkout at `/checkout` (guest or account, shipping, payment, review; WhatsApp ordering today, Razorpay once prices are configured)

## 1. Requirements

- Node.js 20+
- Razorpay account and API keys
- HTTPS hosting for production
- Actual product details, prices, labels and approved product claims

## 2. Install

```bash
npm install
cp .env.example .env
```

Fill `.env` with your Razorpay Key ID, Key Secret, Webhook Secret and production URL.

## 3. Configure product prices

Edit `products.json`. `pricePaise` is the price in paise:
- ₹499 = `49900`
- ₹1,250 = `125000`

The sample products intentionally use `0` so the site does not invent prices. Online checkout is blocked until each product has a real price. WhatsApp enquiry checkout remains available.

Replace sample product names, descriptions and images with your actual catalogue before taking orders.

### Product image gallery

Clicking a product card opens a detail view with its photos, details and add-to-bag action. Any product can include an optional `gallery` array in `products.json`:

```json
"gallery": [
  { "src": "/images/kiran-plus/key-benefits.jpg", "alt": "KIRAN PLUS key benefits", "label": "Benefits" }
]
```

If `gallery` is missing or empty, the product's `image` is shown on its own. Images live in `public/images/` and are served from `/images/...`.

## 4. Run locally

```bash
npm start
```

Open http://localhost:3000 for the storefront, http://localhost:3000/checkout for checkout, http://localhost:3000/account for customer accounts, http://localhost:3000/track for public order tracking (order number + checkout email), and http://localhost:3000/admin for the admin console.

Customer accounts are stored in SQLite alongside orders. Passwords are hashed with scrypt and sessions use an HttpOnly signed cookie. Orders paid through Razorpay checkout while signed in (or with the account email) appear in the customer's order history; WhatsApp enquiries are not recorded as orders. Saved payment methods store only brand, last 4 digits and expiry — full card details are entered only in Razorpay checkout.

## 5. Admin console

The admin console lists every order recorded in SQLite, with:

- customer name, email and phone (with email, call and WhatsApp shortcuts)
- line items, quantities, unit prices and order total
- payment status (paid, pending, authorised, failed)
- Razorpay order ID, payment ID and timestamps
- search, status filters, pagination and CSV export

Sign in with the `ADMIN_PASSWORD` value in `.env`. If the value is empty or still a
placeholder on first start, the server generates a strong password and appends it to
`.env`. To change it, edit `ADMIN_PASSWORD` and restart the server (sessions are
invalidated automatically).

Order timestamps are stored in UTC; the "today" figures use
`STORE_UTC_OFFSET_MINUTES` (default `330`, i.e. IST).

### Botanicals backend

Botanicals (the homepage “six botanicals” carousel) are stored in the `botanicals` SQLite table and seeded on first run with the existing six records — Triphala, Ashwagandha, Dalchini, Guduchi, Kaunch Beej, and Shilajit — including their cinematic images, parts used, and ALFA PLUS benefit text.

Public read endpoints:

- `GET /api/botanicals` — active botanicals in carousel order
- `GET /api/botanicals/:slugOrId` — one active botanical by slug or id

Admin-protected endpoints (same `ADMIN_PASSWORD` session as the orders console):

- `GET /api/admin/botanicals` — all records, including hidden ones
- `POST /api/admin/botanicals` — create
- `PUT /api/admin/botanicals/:id` — update (partial updates supported)
- `DELETE /api/admin/botanicals/:id` — delete

The storefront fetches `/api/botanicals` and rebuilds the About carousel from the response; if the API is unavailable or empty, the hardcoded fallback slides in `public/index.html` are used instead. The admin console (**Botanicals** in the sidebar) supports add/edit/delete, active/inactive visibility, and sort order. Image values must be site paths (`/images/...`) or `https://` URLs.

Security notes:

- The password is compared in constant time and the session is an `HttpOnly`,
  `SameSite=Strict`, HMAC-signed cookie valid for 8 hours.
- Sign-in attempts are rate limited; admin API calls are separately rate limited.
- The admin page and its API are not part of the public static folder, send
  `noindex` headers, and require a valid session for any order data.
- Requests to `/api/admin/*` without a session receive `401`, and no customer data
  is returned.
- In production, serve over HTTPS (`NODE_ENV=production` makes the cookie
  `Secure`) and set a long random `ADMIN_SESSION_SECRET` if you want sessions to
  survive password changes.

## 6. Razorpay setup

1. Generate API keys in your Razorpay Dashboard.
2. Put the Key ID and Key Secret in server environment variables. Never put the secret in HTML or frontend JavaScript.
3. Set the webhook URL to `https://YOUR-DOMAIN/api/razorpay-webhook`.
4. Configure the same webhook secret in `RAZORPAY_WEBHOOK_SECRET`.
5. Enable `payment.captured`, `payment.failed`, and `order.paid` events.
6. Test using Razorpay test keys and test payments before switching to live keys.
7. Enable automatic payment capture in the Razorpay Dashboard or implement capture handling as required.

Official guide: https://razorpay.com/docs/payments/payment-gateway/web-integration/standard/

## 7. Production deployment checklist

- Deploy behind HTTPS.
- Set `NODE_ENV=production`.
- Use persistent disk storage for `camdev-orders.sqlite`, or migrate to managed PostgreSQL for multi-instance deployments.
- Configure database backups and retention.
- Add fulfilment, refund and cancellation actions to the admin console before operating at scale.
- Add shipping, refund, cancellation, privacy, terms and contact policies.
- Add verified FSSAI/licence details and compliant labels/claims where applicable.
- Test webhook delivery and reconcile payment status with Razorpay before dispatch.
- Do not dispatch goods solely because the browser reports a successful payment. Confirm captured/paid status from Razorpay server-side/webhook records.

## Important implementation note

This is a production-oriented starter, not a fully deployed store. The supplied project does not include a hosted domain, live Razorpay credentials, shipping integration, inventory system, transactional email, or an order-management workflow beyond the read-only admin console. Configure and test those before accepting live orders.