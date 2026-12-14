require("dotenv").config();

const express = require("express");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const Razorpay = require("razorpay");
let Database = null;
try { Database = require("better-sqlite3"); } catch (e) { console.error("better-sqlite3 unavailable:", e.message); }
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const app = express();
app.set("trust proxy", 1);
const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
function openDatabase() {
  if (!Database) return null;
  try {
    return new Database(process.env.VERCEL ? "/tmp/camdev-orders.sqlite" : path.join(ROOT, "camdev-orders.sqlite"));
  } catch (e) {
    console.error("File database unavailable, using in-memory database:", e.message);
    try { return new Database(":memory:"); } catch { return null; }
  }
}
const realDb = openDatabase();
const dbAvailable = Boolean(realDb);
const db = realDb || {
  pragma() {},
  exec() {},
  prepare() { return { get: () => undefined, all: () => [], run: () => ({ changes: 0 }) }; }
};

db.pragma("journal_mode = WAL");
db.exec(`
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    razorpay_order_id TEXT UNIQUE,
    amount INTEGER NOT NULL,
    currency TEXT NOT NULL,
    items_json TEXT NOT NULL,
    customer_name TEXT,
    customer_email TEXT,
    customer_phone TEXT,
    status TEXT NOT NULL DEFAULT 'created',
    payment_id TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS customers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    phone TEXT NOT NULL DEFAULT '',
    birthday TEXT NOT NULL DEFAULT '',
    avatar_url TEXT NOT NULL DEFAULT '',
    password_hash TEXT NOT NULL,
    email_notifications INTEGER NOT NULL DEFAULT 1,
    sms_notifications INTEGER NOT NULL DEFAULT 0,
    newsletter INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS customer_addresses (
    id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    recipient_name TEXT NOT NULL,
    phone TEXT NOT NULL DEFAULT '',
    line1 TEXT NOT NULL,
    line2 TEXT NOT NULL DEFAULT '',
    city TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT '',
    postal_code TEXT NOT NULL,
    country TEXT NOT NULL DEFAULT 'India',
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS customer_payment_methods (
    id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    brand TEXT NOT NULL DEFAULT 'Card',
    last4 TEXT NOT NULL,
    expiry_month INTEGER NOT NULL,
    expiry_year INTEGER NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS customer_wishlist (
    customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    product_id TEXT NOT NULL,
    price_alert INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (customer_id, product_id)
  );
  CREATE TABLE IF NOT EXISTS search_events (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    query TEXT NOT NULL DEFAULT '',
    result_count INTEGER,
    product_id TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS wishlist_lists (
    id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    is_public INTEGER NOT NULL DEFAULT 0,
    share_token TEXT UNIQUE,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS customer_reviews (
    id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    product_id TEXT NOT NULL,
    rating INTEGER NOT NULL,
    comment TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (customer_id, product_id)
  );
`);
db.pragma("foreign_keys = ON");
const orderColumns = db.prepare("PRAGMA table_info(orders)").all().map((c) => c.name);
if (!orderColumns.includes("customer_id")) {
  db.exec("ALTER TABLE orders ADD COLUMN customer_id TEXT");
}
const wishlistColumns = db.prepare("PRAGMA table_info(customer_wishlist)").all().map((c) => c.name);
if (!wishlistColumns.includes("list_id")) {
  db.exec("ALTER TABLE customer_wishlist ADD COLUMN list_id TEXT");
}

if (!dbAvailable) {
  app.use((req, res, next) => {
    if (
      req.path.startsWith("/api/admin/orders") ||
      req.path.startsWith("/api/account") ||
      req.path === "/api/track" ||
      req.path === "/api/create-order" ||
      req.path === "/api/verify-payment" ||
      req.path === "/api/razorpay-webhook"
    ) {
      return res.status(503).json({ error: "Database is unavailable on this deployment." });
    }
    next();
  });
}

let products;
try {
  products = JSON.parse(fs.readFileSync(path.join(ROOT, "products.json"), "utf8"));
} catch {
  products = require("./products.json");
}
const whatsappNumber = process.env.WHATSAPP_NUMBER || "919814714714";

const razorpayConfigured =
  Boolean(process.env.RAZORPAY_KEY_ID) &&
  Boolean(process.env.RAZORPAY_KEY_SECRET) &&
  !process.env.RAZORPAY_KEY_ID.includes("REPLACE_ME") &&
  !process.env.RAZORPAY_KEY_SECRET.includes("REPLACE_ME");

const razorpay = razorpayConfigured
  ? new Razorpay({
      key_id: process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET
    })
  : null;

app.disable("x-powered-by");
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      // Inline handlers are used by this starter UI. For a stricter deployment,
      // replace them with addEventListener handlers and a per-response CSP nonce.
      scriptSrc: ["'self'", "'unsafe-inline'", "https://checkout.razorpay.com", "https://cdn.jsdelivr.net"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
      imgSrc: ["'self'", "https:", "data:"],
      connectSrc: ["'self'", "https://api.razorpay.com", "https://cdn.jsdelivr.net", "https://fonts.googleapis.com", "https://fonts.gstatic.com"],
      frameSrc: ["https://api.razorpay.com", "https://checkout.razorpay.com"],
      objectSrc: ["'none'"]
    }
  }
}));

// Razorpay webhooks need the unparsed request body for signature verification.
app.post("/api/razorpay-webhook", express.raw({ type: "application/json" }), (req, res) => {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  const signature = req.get("x-razorpay-signature");

  if (!secret || !signature || !Buffer.isBuffer(req.body)) {
    return res.status(400).send("Webhook configuration missing");
  }

  const expected = crypto.createHmac("sha256", secret).update(req.body).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(400).send("Invalid webhook signature");
  }

  let event;
  try { event = JSON.parse(req.body.toString("utf8")); }
  catch { return res.status(400).send("Invalid JSON"); }

  if (event.event === "payment.captured" || event.event === "order.paid") {
    const payment = event.payload?.payment?.entity;
    const order = event.payload?.order?.entity;
    const orderId = payment?.order_id || order?.id;
    if (orderId) {
      db.prepare(`
        UPDATE orders SET status = 'paid', payment_id = COALESCE(?, payment_id)
        WHERE razorpay_order_id = ?
      `).run(payment?.id || null, orderId);
    }
  }

  if (event.event === "payment.failed") {
    const payment = event.payload?.payment?.entity;
    if (payment?.order_id) {
      db.prepare("UPDATE orders SET status = 'payment_failed' WHERE razorpay_order_id = ?")
        .run(payment.order_id);
    }
  }

  res.json({ received: true });
});

app.use(express.json({ limit: "30kb" }));

app.get("/", (req, res) => {
  res.sendFile(path.join(ROOT, "public", "index.html"));
});

app.get("/admin", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.set("X-Robots-Tag", "noindex, nofollow");
  res.sendFile(path.join(ROOT, "public", "admin", "index.html"));
});

app.get("/account", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.sendFile(path.join(ROOT, "public", "account", "index.html"));
});

app.get("/checkout", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.sendFile(path.join(ROOT, "public", "checkout", "index.html"));
});

app.get("/deals", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.sendFile(path.join(ROOT, "public", "deals", "index.html"));
});

app.get(["/track", "/tracking"], (req, res) => {
  res.set("Cache-Control", "no-store");
  res.sendFile(path.join(ROOT, "public", "tracking", "index.html"));
});

app.get("/search", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.sendFile(path.join(ROOT, "public", "search", "index.html"));
});

app.get("/wishlist", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.sendFile(path.join(ROOT, "public", "wishlist", "index.html"));
});

app.get("/product/:id", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.sendFile(path.join(ROOT, "public", "product", "index.html"));
});

app.use(express.static(path.join(ROOT, "public")));

/* ------------------------------------------------------------------ *
 * Admin console
 * ------------------------------------------------------------------ */

const ADMIN_COOKIE = "camdev_admin";
const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

function loadAdminPassword() {
  const configured = (process.env.ADMIN_PASSWORD || "").trim();
  const isPlaceholder = /REPLACE_ME|CHANGE_ME/i.test(configured);

  if (configured && !isPlaceholder) return configured;

  if (isPlaceholder) {
    console.warn("ADMIN_PASSWORD in .env still contains a placeholder; a random password was generated instead.");
  }

  // Generate a strong password on first run and persist it locally so restarts keep the same login.
  const generated = crypto.randomBytes(9).toString("base64url");
  if (!process.env.VERCEL) {
    try {
      fs.appendFileSync(
        path.join(ROOT, ".env"),
        `\n# Auto-generated the first time the admin console started.\n# Change this to your own strong password.\nADMIN_PASSWORD=${generated}\n`
      );
      console.log(`Generated an admin password and saved it to .env: ${generated}`);
    } catch (error) {
      console.warn(`Could not write admin password to .env (${error.message}). Using a temporary password: ${generated}`);
    }
  }

  process.env.ADMIN_PASSWORD = generated;
  return generated;
}

const adminPassword = loadAdminPassword();
const adminSessionSecret =
  process.env.ADMIN_SESSION_SECRET ||
  crypto.createHash("sha256").update(`camdev-admin-session:${adminPassword}`).digest("hex");

function getCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;

  for (const pair of header.split(";")) {
    const index = pair.indexOf("=");
    if (index === -1) continue;
    if (pair.slice(0, index).trim() === name) {
      try { return decodeURIComponent(pair.slice(index + 1).trim()); }
      catch { return pair.slice(index + 1).trim(); }
    }
  }
  return null;
}

function createAdminSession(expiresAt) {
  const payload = String(expiresAt);
  const signature = crypto.createHmac("sha256", adminSessionSecret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

function verifyAdminSession(token) {
  if (typeof token !== "string") return false;

  const separator = token.lastIndexOf(".");
  if (separator < 1) return false;

  const payload = token.slice(0, separator);
  const signature = token.slice(separator + 1);
  const expected = crypto.createHmac("sha256", adminSessionSecret).update(payload).digest("base64url");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;

  const expiresAt = Number(payload);
  return Number.isFinite(expiresAt) && expiresAt > Date.now();
}

function isAdmin(req) {
  return verifyAdminSession(getCookie(req, ADMIN_COOKIE));
}

function requireAdmin(req, res, next) {
  if (!isAdmin(req)) return res.status(401).json({ error: "Please sign in to the admin console." });
  next();
}

/* ------------------------------------------------------------------ *
 * Customer accounts
 * ------------------------------------------------------------------ */

const CUSTOMER_COOKIE = "camdev_customer";
const CUSTOMER_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const customerSessionSecret =
  process.env.CUSTOMER_SESSION_SECRET ||
  crypto.createHash("sha256").update(`camdev-customer-session:${adminPassword}`).digest("hex");

function createCustomerSession(customerId, expiresAt) {
  const payload = `${customerId}.${expiresAt}`;
  const signature = crypto.createHmac("sha256", customerSessionSecret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

function verifyCustomerSession(token) {
  if (typeof token !== "string") return null;
  const lastDot = token.lastIndexOf(".");
  const secondDot = token.indexOf(".");
  if (secondDot < 1 || lastDot <= secondDot) return null;
  const customerId = token.slice(0, secondDot);
  const expiresAt = Number(token.slice(secondDot + 1, lastDot));
  const signature = token.slice(lastDot + 1);
  const expected = crypto.createHmac("sha256", customerSessionSecret)
    .update(`${customerId}.${token.slice(secondDot + 1, lastDot)}`)
    .digest("base64url");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return Number.isFinite(expiresAt) && expiresAt > Date.now() ? customerId : null;
}

function getCustomerId(req) {
  return verifyCustomerSession(getCookie(req, CUSTOMER_COOKIE));
}

function getCustomer(req) {
  const id = getCustomerId(req);
  return id ? db.prepare("SELECT * FROM customers WHERE id = ?").get(id) || null : null;
}

function requireCustomer(req, res, next) {
  const customer = getCustomer(req);
  if (!customer) return res.status(401).json({ error: "Please sign in to your account." });
  req.customer = customer;
  next();
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  return `${salt}:${crypto.scryptSync(password, salt, 64).toString("hex")}`;
}

function verifyPassword(password, stored) {
  const [salt, expectedHex] = String(stored || "").split(":");
  if (!salt || !expectedHex) return false;
  const actual = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function publicCustomer(row) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone || "",
    birthday: row.birthday || "",
    avatarUrl: row.avatar_url || "",
    preferences: {
      email: Boolean(row.email_notifications),
      sms: Boolean(row.sms_notifications),
      newsletter: Boolean(row.newsletter)
    },
    createdAt: toIsoUtc(row.created_at)
  };
}

function setCustomerCookie(res, customerId) {
  const expiresAt = Date.now() + CUSTOMER_SESSION_TTL_MS;
  res.cookie(CUSTOMER_COOKIE, createCustomerSession(customerId, expiresAt), {
    httpOnly: true,
    sameSite: "strict",
    secure: process.env.NODE_ENV === "production",
    maxAge: CUSTOMER_SESSION_TTL_MS,
    path: "/"
  });
}

const accountLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 240,
  standardHeaders: "draft-7",
  legacyHeaders: false
});

const accountAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many account attempts. Please wait 15 minutes and try again." }
});

const adminLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 240,
  standardHeaders: "draft-7",
  legacyHeaders: false
});

const adminLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many sign-in attempts. Please wait 15 minutes and try again." }
});

app.use("/api/admin", adminLimiter);

app.post("/api/admin/login", adminLoginLimiter, (req, res) => {
  const submitted = typeof req.body?.password === "string" ? req.body.password : "";
  const a = crypto.createHash("sha256").update(submitted).digest();
  const b = crypto.createHash("sha256").update(adminPassword).digest();

  if (!crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: "Incorrect password. Please try again." });
  }

  const expiresAt = Date.now() + ADMIN_SESSION_TTL_MS;
  res.cookie(ADMIN_COOKIE, createAdminSession(expiresAt), {
    httpOnly: true,
    sameSite: "strict",
    secure: process.env.NODE_ENV === "production",
    maxAge: ADMIN_SESSION_TTL_MS,
    path: "/"
  });
  res.json({ ok: true, expiresAt: new Date(expiresAt).toISOString() });
});

app.post("/api/admin/logout", (req, res) => {
  res.clearCookie(ADMIN_COOKIE, { path: "/" });
  res.json({ ok: true });
});

app.get("/api/admin/me", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ authenticated: isAdmin(req) });
});

const ADMIN_STATUS_FILTERS = {
  all: null,
  paid: ["paid"],
  pending: ["created", "signature_verified"],
  failed: ["payment_failed"]
};

function toIsoUtc(value) {
  return typeof value === "string" && value ? `${value.replace(" ", "T")}Z` : null;
}

function parseOrderItems(itemsJson) {
  let parsed;
  try { parsed = JSON.parse(itemsJson); }
  catch { parsed = []; }

  if (!Array.isArray(parsed)) return [];

  return parsed.map(item => {
    const quantity = Number(item?.quantity) || 1;
    const unitPricePaise = Number(item?.unitPricePaise) || 0;
    return {
      id: typeof item?.id === "string" ? item.id : "",
      name: typeof item?.name === "string" ? item.name : "Item",
      quantity,
      unitPricePaise,
      lineTotalPaise: quantity * unitPricePaise
    };
  });
}

function serializeOrder(row) {
  const items = parseOrderItems(row.items_json);
  return {
    id: row.id,
    razorpayOrderId: row.razorpay_order_id || "",
    amountPaise: row.amount,
    currency: row.currency,
    items,
    itemCount: items.reduce((sum, item) => sum + item.quantity, 0),
    customer: {
      name: row.customer_name || "",
      email: row.customer_email || "",
      phone: row.customer_phone || ""
    },
    status: row.status,
    paymentId: row.payment_id || "",
    createdAt: toIsoUtc(row.created_at)
  };
}

function buildOrderFilter(query) {
  const statusKey = Object.hasOwn(ADMIN_STATUS_FILTERS, query.status) ? query.status : "all";
  const search = typeof query.q === "string" ? query.q.trim().slice(0, 80) : "";
  const clauses = [];
  const params = {};

  const statuses = ADMIN_STATUS_FILTERS[statusKey];
  if (statuses) {
    clauses.push(`status IN (${statuses.map((_, index) => `@s${index}`).join(", ")})`);
    statuses.forEach((status, index) => { params[`s${index}`] = status; });
  }

  if (search) {
    clauses.push(`(
      id LIKE @q OR razorpay_order_id LIKE @q OR
      IFNULL(customer_name, '') LIKE @q OR
      IFNULL(customer_email, '') LIKE @q OR
      IFNULL(customer_phone, '') LIKE @q
    )`);
    params.q = `%${search}%`;
  }

  return {
    statusKey,
    search,
    where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "",
    params
  };
}

// Revenue timestamps are stored in UTC; "today" should follow the store's local day.
const storeOffsetMinutes = Number.isFinite(Number(process.env.STORE_UTC_OFFSET_MINUTES))
  ? Math.trunc(Number(process.env.STORE_UTC_OFFSET_MINUTES))
  : 330; // IST (UTC+5:30)
const storeOffset = `${storeOffsetMinutes >= 0 ? "+" : ""}${storeOffsetMinutes} minutes`;

function getOrderStats() {
  return db.prepare(`
    SELECT
      COUNT(*) AS totalOrders,
      COALESCE(SUM(CASE WHEN status = 'paid' THEN amount END), 0) AS paidRevenuePaise,
      COALESCE(SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END), 0) AS paidCount,
      COALESCE(SUM(CASE WHEN status IN ('created', 'signature_verified') THEN 1 ELSE 0 END), 0) AS pendingCount,
      COALESCE(SUM(CASE WHEN status = 'payment_failed' THEN 1 ELSE 0 END), 0) AS failedCount,
      COALESCE(SUM(CASE WHEN date(created_at, '${storeOffset}') = date('now', '${storeOffset}') THEN 1 ELSE 0 END), 0) AS todayOrders,
      COALESCE(SUM(CASE WHEN date(created_at, '${storeOffset}') = date('now', '${storeOffset}') AND status = 'paid' THEN amount END), 0) AS todayRevenuePaise
    FROM orders
  `).get();
}

app.get("/api/admin/orders", requireAdmin, (req, res) => {
  const { where, params, statusKey, search } = buildOrderFilter(req.query);
  const requestedPage = Math.max(1, Math.floor(Number(req.query.page) || 1));
  const limit = [10, 25, 50, 100].includes(Number(req.query.limit)) ? Number(req.query.limit) : 25;

  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM orders ${where}`).get(params);
  const pages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(requestedPage, pages);
  const offset = (page - 1) * limit;

  const rows = db.prepare(`
    SELECT * FROM orders
    ${where}
    ORDER BY datetime(created_at) DESC, rowid DESC
    LIMIT @limit OFFSET @offset
  `).all({ ...params, limit, offset });

  res.set("Cache-Control", "no-store");
  res.json({
    orders: rows.map(serializeOrder),
    pagination: {
      page,
      limit,
      total,
      pages
    },
    stats: getOrderStats(),
    filters: { status: statusKey, q: search }
  });
});

app.get("/api/admin/orders.csv", requireAdmin, (req, res) => {
  const { where, params } = buildOrderFilter(req.query);
  const rows = db.prepare(`
    SELECT * FROM orders
    ${where}
    ORDER BY datetime(created_at) DESC, rowid DESC
  `).all(params);

  const columns = [
    "Order ID",
    "Razorpay Order ID",
    "Created (UTC)",
    "Customer Name",
    "Email",
    "Phone",
    "Items",
    "Quantity",
    "Amount (INR)",
    "Currency",
    "Status",
    "Payment ID"
  ];

  const escapeCell = value => {
    const text = String(value ?? "");
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };

  const lines = [columns.map(escapeCell).join(",")];

  for (const row of rows) {
    const order = serializeOrder(row);
    lines.push([
      order.id,
      order.razorpayOrderId,
      order.createdAt ? order.createdAt.replace("T", " ").replace("Z", "") : "",
      order.customer.name,
      order.customer.email,
      order.customer.phone,
      order.items.map(item => `${item.name} x ${item.quantity}`).join("; "),
      order.itemCount,
      (order.amountPaise / 100).toFixed(2),
      order.currency,
      order.status,
      order.paymentId
    ].map(escapeCell).join(","));
  }

  const dateStamp = new Date().toISOString().slice(0, 10);
  res.set("Cache-Control", "no-store");
  res.set("Content-Type", "text/csv; charset=utf-8");
  res.set("Content-Disposition", `attachment; filename="camdev-orders-${dateStamp}.csv"`);
  res.send(`\uFEFF${lines.join("\r\n")}\r\n`);
});

app.get("/api/admin/orders/:id", requireAdmin, (req, res) => {
  const id = String(req.params.id || "");
  const row = db.prepare("SELECT * FROM orders WHERE id = ? OR razorpay_order_id = ?").get(id, id);

  if (!row) return res.status(404).json({ error: "Order not found." });
  res.set("Cache-Control", "no-store");
  res.json({ order: serializeOrder(row) });
});

/* ------------------------------------------------------------------ *
 * Customer account API
 * ------------------------------------------------------------------ */

app.use("/api/account", accountLimiter);

function validEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function mappedOrderStatus(status) {
  if (status === "paid" || status === "signature_verified") return "Processing";
  if (status === "payment_failed") return "Payment Failed";
  return "Pending Payment";
}

function serializeAccountOrder(row) {
  return { ...serializeOrder(row), displayStatus: mappedOrderStatus(row.status) };
}

function ownOrderRows(customer) {
  return db.prepare(`
    SELECT * FROM orders
    WHERE customer_id = @id OR (customer_id IS NULL AND lower(IFNULL(customer_email, '')) = lower(@email))
    ORDER BY datetime(created_at) DESC, rowid DESC
  `).all({ id: customer.id, email: customer.email });
}

function ownOrder(customer, id) {
  return ownOrderRows(customer).find((row) => row.id === id || row.razorpay_order_id === id) || null;
}

function serializeAddress(row) {
  return {
    id: row.id,
    recipientName: row.recipient_name,
    phone: row.phone || "",
    line1: row.line1,
    line2: row.line2 || "",
    city: row.city,
    state: row.state || "",
    postalCode: row.postal_code,
    country: row.country || "India",
    isDefault: Boolean(row.is_default),
    createdAt: toIsoUtc(row.created_at)
  };
}

function serializePaymentMethod(row) {
  return {
    id: row.id,
    brand: row.brand,
    last4: row.last4,
    expiryMonth: row.expiry_month,
    expiryYear: row.expiry_year,
    isDefault: Boolean(row.is_default),
    createdAt: toIsoUtc(row.created_at)
  };
}

app.post("/api/account/register", accountAuthLimiter, (req, res) => {
  const name = cleanText(req.body?.name, 80);
  const email = cleanText(req.body?.email, 120).toLowerCase();
  const phone = cleanText(req.body?.phone, 20);
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (name.length < 2) return res.status(400).json({ error: "Please enter your full name." });
  if (!validEmail(email)) return res.status(400).json({ error: "Please enter a valid email address." });
  if (password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters." });
  if (db.prepare("SELECT id FROM customers WHERE lower(email) = ?").get(email)) {
    return res.status(409).json({ error: "An account with this email already exists. Please sign in." });
  }
  const id = crypto.randomUUID();
  db.prepare(`
    INSERT INTO customers (id, name, email, phone, password_hash)
    VALUES (?, ?, ?, ?, ?)
  `).run(id, name, email, phone, hashPassword(password));
  setCustomerCookie(res, id);
  res.json({ customer: publicCustomer(db.prepare("SELECT * FROM customers WHERE id = ?").get(id)) });
});

app.post("/api/account/login", accountAuthLimiter, (req, res) => {
  const email = cleanText(req.body?.email, 120).toLowerCase();
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  const row = db.prepare("SELECT * FROM customers WHERE lower(email) = ?").get(email);
  if (!row || !verifyPassword(password, row.password_hash)) {
    return res.status(401).json({ error: "Email or password is incorrect." });
  }
  setCustomerCookie(res, row.id);
  res.json({ customer: publicCustomer(row) });
});

app.post("/api/account/logout", (req, res) => {
  res.clearCookie(CUSTOMER_COOKIE, { path: "/" });
  res.json({ ok: true });
});

app.get("/api/account/me", (req, res) => {
  const customer = getCustomer(req);
  if (!customer) return res.json({ authenticated: false });
  const count = (sql) => db.prepare(sql).get(customer.id).total;
  res.set("Cache-Control", "no-store");
  res.json({
    authenticated: true,
    customer: publicCustomer(customer),
    stats: {
      orders: ownOrderRows(customer).length,
      wishlist: count("SELECT COUNT(*) AS total FROM customer_wishlist WHERE customer_id = ?"),
      addresses: count("SELECT COUNT(*) AS total FROM customer_addresses WHERE customer_id = ?"),
      payments: count("SELECT COUNT(*) AS total FROM customer_payment_methods WHERE customer_id = ?"),
      reviews: count("SELECT COUNT(*) AS total FROM customer_reviews WHERE customer_id = ?")
    }
  });
});

app.put("/api/account/profile", requireCustomer, (req, res) => {
  const name = cleanText(req.body?.name, 80);
  const email = cleanText(req.body?.email, 120).toLowerCase();
  const phone = cleanText(req.body?.phone, 20);
  const birthday = cleanText(req.body?.birthday, 10);
  const avatarUrl = typeof req.body?.avatarUrl === "string" ? req.body.avatarUrl : "";
  const prefs = req.body?.preferences || {};
  if (name.length < 2) return res.status(400).json({ error: "Please enter your full name." });
  if (!validEmail(email)) return res.status(400).json({ error: "Please enter a valid email address." });
  if (birthday && !/^\d{4}-\d{2}-\d{2}$/.test(birthday)) return res.status(400).json({ error: "Birthday must be a valid date." });
  if (avatarUrl.length > 20000) return res.status(400).json({ error: "Profile photo is too large. Please choose a smaller image." });
  if (avatarUrl && !/^(data:image\/(jpeg|png);base64,|https:\/\/|\/)/.test(avatarUrl)) {
    return res.status(400).json({ error: "Profile photo is invalid." });
  }
  const clash = db.prepare("SELECT id FROM customers WHERE lower(email) = ? AND id != ?").get(email, req.customer.id);
  if (clash) return res.status(409).json({ error: "An account with this email already exists." });
  db.prepare(`
    UPDATE customers
    SET name = ?, email = ?, phone = ?, birthday = ?, avatar_url = ?,
        email_notifications = ?, sms_notifications = ?, newsletter = ?
    WHERE id = ?
  `).run(
    name, email, phone, birthday, avatarUrl,
    prefs.email ? 1 : 0, prefs.sms ? 1 : 0, prefs.newsletter ? 1 : 0,
    req.customer.id
  );
  res.json({ customer: publicCustomer(db.prepare("SELECT * FROM customers WHERE id = ?").get(req.customer.id)) });
});

app.post("/api/account/change-password", requireCustomer, (req, res) => {
  const current = typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
  const next = typeof req.body?.newPassword === "string" ? req.body.newPassword : "";
  if (!verifyPassword(current, req.customer.password_hash)) {
    return res.status(401).json({ error: "Current password is incorrect." });
  }
  if (next.length < 8) return res.status(400).json({ error: "New password must be at least 8 characters." });
  db.prepare("UPDATE customers SET password_hash = ? WHERE id = ?").run(hashPassword(next), req.customer.id);
  res.json({ ok: true });
});

app.delete("/api/account", requireCustomer, (req, res) => {
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!verifyPassword(password, req.customer.password_hash)) {
    return res.status(401).json({ error: "Password is incorrect." });
  }
  const id = req.customer.id;
  db.prepare("DELETE FROM customer_addresses WHERE customer_id = ?").run(id);
  db.prepare("DELETE FROM customer_payment_methods WHERE customer_id = ?").run(id);
  db.prepare("DELETE FROM customer_wishlist WHERE customer_id = ?").run(id);
  db.prepare("DELETE FROM customer_reviews WHERE customer_id = ?").run(id);
  db.prepare(`
    UPDATE orders SET customer_id = NULL, customer_name = '', customer_email = '', customer_phone = ''
    WHERE customer_id = ?
  `).run(id);
  db.prepare("DELETE FROM customers WHERE id = ?").run(id);
  res.clearCookie(CUSTOMER_COOKIE, { path: "/" });
  res.json({ ok: true });
});

app.get("/api/account/orders", requireCustomer, (req, res) => {
  const status = cleanText(req.query.status, 40);
  const from = cleanText(req.query.from, 10);
  const to = cleanText(req.query.to, 10);
  let orders = ownOrderRows(req.customer).map(serializeAccountOrder);
  if (status) orders = orders.filter((o) => o.displayStatus === status);
  if (/^\d{4}-\d{2}-\d{2}$/.test(from)) orders = orders.filter((o) => (o.createdAt || "").slice(0, 10) >= from);
  if (/^\d{4}-\d{2}-\d{2}$/.test(to)) orders = orders.filter((o) => (o.createdAt || "").slice(0, 10) <= to);
  res.set("Cache-Control", "no-store");
  res.json({ orders });
});

app.get("/api/account/orders/:id", requireCustomer, (req, res) => {
  const row = ownOrder(req.customer, String(req.params.id || ""));
  if (!row) return res.status(404).json({ error: "Order not found." });
  res.set("Cache-Control", "no-store");
  res.json({ order: serializeAccountOrder(row) });
});

app.get("/api/account/orders/:id/invoice", requireCustomer, (req, res) => {
  const row = ownOrder(req.customer, String(req.params.id || ""));
  if (!row) return res.status(404).json({ error: "Order not found." });
  const order = serializeAccountOrder(row);
  const lines = [
    "CAMDEV PRO — INVOICE",
    `Order: ${order.id}`,
    `Date: ${order.createdAt || ""}`,
    `Status: ${order.displayStatus}`,
    `Customer: ${order.customer.name} (${order.customer.email})`,
    "",
    "Items:",
    ...order.items.map((i) => `- ${i.name} x ${i.quantity} — ${(i.lineTotalPaise / 100).toFixed(2)}`),
    "",
    `Total (${order.currency}): ${(order.amountPaise / 100).toFixed(2)}`
  ];
  res.set("Cache-Control", "no-store");
  res.set("Content-Type", "text/plain; charset=utf-8");
  res.set("Content-Disposition", `attachment; filename="invoice-${order.id.slice(0, 8)}.txt"`);
  res.send(`\uFEFF${lines.join("\r\n")}\r\n`);
});

app.get("/api/account/addresses", requireCustomer, (req, res) => {
  const rows = db.prepare(`
    SELECT * FROM customer_addresses WHERE customer_id = ?
    ORDER BY is_default DESC, created_at DESC
  `).all(req.customer.id);
  res.json({ addresses: rows.map(serializeAddress) });
});

app.post("/api/account/addresses", requireCustomer, (req, res) => {
  const b = req.body || {};
  const fields = {
    recipientName: cleanText(b.recipientName, 80),
    phone: cleanText(b.phone, 20),
    line1: cleanText(b.line1, 160),
    line2: cleanText(b.line2, 160),
    city: cleanText(b.city, 80),
    state: cleanText(b.state, 80),
    postalCode: cleanText(b.postalCode, 16),
    country: cleanText(b.country, 60) || "India",
    isDefault: b.isDefault ? 1 : 0
  };
  if (!fields.recipientName || !fields.line1 || !fields.city || !fields.postalCode) {
    return res.status(400).json({ error: "Name, address line 1, city and PIN/postal code are required." });
  }
  const existing = db.prepare("SELECT COUNT(*) AS total FROM customer_addresses WHERE customer_id = ?").get(req.customer.id).total;
  if (fields.isDefault || existing === 0) {
    db.prepare("UPDATE customer_addresses SET is_default = 0 WHERE customer_id = ?").run(req.customer.id);
    fields.isDefault = 1;
  }
  const id = crypto.randomUUID();
  db.prepare(`
    INSERT INTO customer_addresses
    (id, customer_id, recipient_name, phone, line1, line2, city, state, postal_code, country, is_default)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, req.customer.id, fields.recipientName, fields.phone, fields.line1, fields.line2, fields.city, fields.state, fields.postalCode, fields.country, fields.isDefault);
  res.json({ address: serializeAddress(db.prepare("SELECT * FROM customer_addresses WHERE id = ?").get(id)) });
});

app.put("/api/account/addresses/:id", requireCustomer, (req, res) => {
  const b = req.body || {};
  const existing = db.prepare("SELECT * FROM customer_addresses WHERE id = ? AND customer_id = ?").get(req.params.id, req.customer.id);
  if (!existing) return res.status(404).json({ error: "Address not found." });
  const recipientName = cleanText(b.recipientName, 80) || existing.recipient_name;
  const line1 = cleanText(b.line1, 160) || existing.line1;
  const city = cleanText(b.city, 80) || existing.city;
  const postalCode = cleanText(b.postalCode, 16) || existing.postal_code;
  db.prepare(`
    UPDATE customer_addresses
    SET recipient_name = ?, phone = ?, line1 = ?, line2 = ?, city = ?, state = ?, postal_code = ?, country = ?
    WHERE id = ?
  `).run(
    recipientName, cleanText(b.phone, 20), line1, cleanText(b.line2, 160), city,
    cleanText(b.state, 80), postalCode, cleanText(b.country, 60) || existing.country, existing.id
  );
  res.json({ address: serializeAddress(db.prepare("SELECT * FROM customer_addresses WHERE id = ?").get(existing.id)) });
});

app.delete("/api/account/addresses/:id", requireCustomer, (req, res) => {
  const row = db.prepare("SELECT * FROM customer_addresses WHERE id = ? AND customer_id = ?").get(req.params.id, req.customer.id);
  if (!row) return res.status(404).json({ error: "Address not found." });
  db.prepare("DELETE FROM customer_addresses WHERE id = ?").run(row.id);
  if (row.is_default) {
    const next = db.prepare("SELECT id FROM customer_addresses WHERE customer_id = ? ORDER BY created_at DESC LIMIT 1").get(req.customer.id);
    if (next) db.prepare("UPDATE customer_addresses SET is_default = 1 WHERE id = ?").run(next.id);
  }
  res.json({ ok: true });
});

app.post("/api/account/addresses/:id/default", requireCustomer, (req, res) => {
  const row = db.prepare("SELECT * FROM customer_addresses WHERE id = ? AND customer_id = ?").get(req.params.id, req.customer.id);
  if (!row) return res.status(404).json({ error: "Address not found." });
  db.prepare("UPDATE customer_addresses SET is_default = 0 WHERE customer_id = ?").run(req.customer.id);
  db.prepare("UPDATE customer_addresses SET is_default = 1 WHERE id = ?").run(row.id);
  res.json({ ok: true });
});

app.get("/api/account/payment-methods", requireCustomer, (req, res) => {
  const rows = db.prepare(`
    SELECT * FROM customer_payment_methods WHERE customer_id = ?
    ORDER BY is_default DESC, created_at DESC
  `).all(req.customer.id);
  res.json({ paymentMethods: rows.map(serializePaymentMethod) });
});

app.post("/api/account/payment-methods", requireCustomer, (req, res) => {
  const allowedBrands = ["Visa", "Mastercard", "RuPay", "Amex", "Card"];
  const brand = allowedBrands.includes(req.body?.brand) ? req.body.brand : "Card";
  const last4 = cleanText(req.body?.last4, 4);
  const expiryMonth = Number(req.body?.expiryMonth);
  const expiryYearRaw = Number(req.body?.expiryYear);
  if (!/^\d{4}$/.test(last4)) return res.status(400).json({ error: "Please enter the last 4 digits of the card." });
  if (!Number.isInteger(expiryMonth) || expiryMonth < 1 || expiryMonth > 12) {
    return res.status(400).json({ error: "Please enter a valid expiry month." });
  }
  const expiryYear = expiryYearRaw < 100 ? 2000 + expiryYearRaw : expiryYearRaw;
  const now = new Date();
  if (!Number.isInteger(expiryYear) || expiryYear < now.getFullYear() || (expiryYear === now.getFullYear() && expiryMonth < now.getMonth() + 1)) {
    return res.status(400).json({ error: "This card appears to be expired." });
  }
  const existing = db.prepare("SELECT COUNT(*) AS total FROM customer_payment_methods WHERE customer_id = ?").get(req.customer.id).total;
  const isDefault = req.body?.isDefault || existing === 0 ? 1 : 0;
  if (isDefault) db.prepare("UPDATE customer_payment_methods SET is_default = 0 WHERE customer_id = ?").run(req.customer.id);
  const id = crypto.randomUUID();
  db.prepare(`
    INSERT INTO customer_payment_methods (id, customer_id, brand, last4, expiry_month, expiry_year, is_default)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, req.customer.id, brand, last4, expiryMonth, expiryYear, isDefault);
  res.json({ paymentMethod: serializePaymentMethod(db.prepare("SELECT * FROM customer_payment_methods WHERE id = ?").get(id)) });
});

app.delete("/api/account/payment-methods/:id", requireCustomer, (req, res) => {
  const row = db.prepare("SELECT * FROM customer_payment_methods WHERE id = ? AND customer_id = ?").get(req.params.id, req.customer.id);
  if (!row) return res.status(404).json({ error: "Payment method not found." });
  db.prepare("DELETE FROM customer_payment_methods WHERE id = ?").run(row.id);
  if (row.is_default) {
    const next = db.prepare("SELECT id FROM customer_payment_methods WHERE customer_id = ? ORDER BY created_at DESC LIMIT 1").get(req.customer.id);
    if (next) db.prepare("UPDATE customer_payment_methods SET is_default = 1 WHERE id = ?").run(next.id);
  }
  res.json({ ok: true });
});

function ensureDefaultWishlistList(customerId) {
  let list = db.prepare(`
    SELECT * FROM wishlist_lists WHERE customer_id = ? ORDER BY created_at ASC LIMIT 1
  `).get(customerId);
  if (!list) {
    const id = crypto.randomUUID();
    db.prepare("INSERT INTO wishlist_lists (id, customer_id, name) VALUES (?, ?, 'My Wishlist')").run(id, customerId);
    list = db.prepare("SELECT * FROM wishlist_lists WHERE id = ?").get(id);
  }
  db.prepare(`
    UPDATE customer_wishlist SET list_id = ?
    WHERE customer_id = ? AND (list_id IS NULL OR list_id = '')
  `).run(list.id, customerId);
  return list;
}

function serializeWishlistList(row) {
  const items = db.prepare(`
    SELECT product_id, price_alert, created_at, list_id
    FROM customer_wishlist WHERE customer_id = ? AND list_id = ?
    ORDER BY created_at DESC
  `).all(row.customer_id, row.id);
  return {
    id: row.id,
    name: row.name,
    isPublic: Boolean(row.is_public),
    shareToken: row.is_public ? row.share_token || "" : "",
    createdAt: toIsoUtc(row.created_at),
    items: items.map((r) => ({ productId: r.product_id, listId: r.list_id, priceAlert: Boolean(r.price_alert), createdAt: toIsoUtc(r.created_at) }))
  };
}

app.get("/api/account/wishlist/lists", requireCustomer, (req, res) => {
  ensureDefaultWishlistList(req.customer.id);
  const rows = db.prepare(`
    SELECT * FROM wishlist_lists WHERE customer_id = ? ORDER BY created_at ASC
  `).all(req.customer.id);
  res.json({ lists: rows.map(serializeWishlistList) });
});

app.post("/api/account/wishlist/lists", requireCustomer, (req, res) => {
  const name = cleanText(req.body?.name, 60);
  if (name.length < 2) return res.status(400).json({ error: "Please give your wishlist a name." });
  const isPublic = req.body?.isPublic ? 1 : 0;
  const id = crypto.randomUUID();
  const token = isPublic ? crypto.randomBytes(16).toString("hex") : null;
  db.prepare(`
    INSERT INTO wishlist_lists (id, customer_id, name, is_public, share_token)
    VALUES (?, ?, ?, ?, ?)
  `).run(id, req.customer.id, name, isPublic, token);
  res.json({ list: serializeWishlistList(db.prepare("SELECT * FROM wishlist_lists WHERE id = ?").get(id)) });
});

app.put("/api/account/wishlist/lists/:id", requireCustomer, (req, res) => {
  const row = db.prepare("SELECT * FROM wishlist_lists WHERE id = ? AND customer_id = ?").get(req.params.id, req.customer.id);
  if (!row) return res.status(404).json({ error: "Wishlist not found." });
  const name = cleanText(req.body?.name, 60) || row.name;
  const isPublic = req.body?.isPublic === undefined ? row.is_public : (req.body.isPublic ? 1 : 0);
  const token = isPublic && !row.share_token ? crypto.randomBytes(16).toString("hex") : row.share_token;
  db.prepare("UPDATE wishlist_lists SET name = ?, is_public = ?, share_token = ? WHERE id = ?")
    .run(name, isPublic, token, row.id);
  res.json({ list: serializeWishlistList(db.prepare("SELECT * FROM wishlist_lists WHERE id = ?").get(row.id)) });
});

app.delete("/api/account/wishlist/lists/:id", requireCustomer, (req, res) => {
  const row = db.prepare("SELECT * FROM wishlist_lists WHERE id = ? AND customer_id = ?").get(req.params.id, req.customer.id);
  if (!row) return res.status(404).json({ error: "Wishlist not found." });
  const total = db.prepare("SELECT COUNT(*) AS total FROM wishlist_lists WHERE customer_id = ?").get(req.customer.id).total;
  if (total <= 1) return res.status(400).json({ error: "You need at least one wishlist. Rename this list instead of deleting it." });
  const fallback = db.prepare(`
    SELECT * FROM wishlist_lists WHERE customer_id = ? AND id != ? ORDER BY created_at ASC LIMIT 1
  `).get(req.customer.id, row.id);
  db.prepare("UPDATE customer_wishlist SET list_id = ? WHERE customer_id = ? AND list_id = ?")
    .run(fallback.id, req.customer.id, row.id);
  db.prepare("DELETE FROM wishlist_lists WHERE id = ?").run(row.id);
  res.json({ ok: true });
});

app.get("/api/wishlist/shared/:token", (req, res) => {
  const token = cleanText(req.params.token, 80);
  const row = token
    ? db.prepare("SELECT * FROM wishlist_lists WHERE share_token = ? AND is_public = 1").get(token)
    : null;
  if (!row) return res.status(404).json({ error: "This shared wishlist is not available. It may have been made private." });
  res.set("Cache-Control", "no-store");
  res.json({ list: serializeWishlistList(row) });
});

app.get("/api/wishlist/counts", accountLimiter, (req, res) => {
  const rows = db.prepare(`
    SELECT product_id, COUNT(*) AS total FROM customer_wishlist GROUP BY product_id
  `).all();
  const counts = {};
  rows.forEach((r) => { counts[r.product_id] = r.total; });
  res.json({ counts });
});

app.get("/api/account/wishlist", requireCustomer, (req, res) => {
  const def = ensureDefaultWishlistList(req.customer.id);
  void def;
  const rows = db.prepare(`
    SELECT product_id, price_alert, created_at, list_id
    FROM customer_wishlist WHERE customer_id = ?
    ORDER BY created_at DESC
  `).all(req.customer.id);
  res.json({
    wishlist: rows.map((r) => ({
      productId: r.product_id,
      listId: r.list_id || "",
      priceAlert: Boolean(r.price_alert),
      createdAt: toIsoUtc(r.created_at)
    }))
  });
});

app.post("/api/account/wishlist", requireCustomer, (req, res) => {
  const productId = cleanText(req.body?.productId, 60);
  const product = products.find((p) => p.id === productId && p.active);
  if (!product) return res.status(404).json({ error: "Product not found." });
  const requestedList = cleanText(req.body?.listId, 80);
  const ownList = requestedList
    ? db.prepare("SELECT id FROM wishlist_lists WHERE id = ? AND customer_id = ?").get(requestedList, req.customer.id)
    : null;
  const listId = ownList?.id || ensureDefaultWishlistList(req.customer.id).id;
  db.prepare(`
    INSERT INTO customer_wishlist (customer_id, product_id, price_alert, list_id)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(customer_id, product_id) DO UPDATE SET list_id = excluded.list_id, price_alert = excluded.price_alert
  `).run(req.customer.id, productId, req.body?.priceAlert ? 1 : 0, listId);
  res.json({ ok: true });
});

app.put("/api/account/wishlist/:productId/alert", requireCustomer, (req, res) => {
  const result = db.prepare(`
    UPDATE customer_wishlist SET price_alert = ? WHERE customer_id = ? AND product_id = ?
  `).run(req.body?.enabled ? 1 : 0, req.customer.id, req.params.productId);
  if (!result.changes) return res.status(404).json({ error: "Wishlist item not found." });
  res.json({ ok: true });
});

app.delete("/api/account/wishlist/:productId", requireCustomer, (req, res) => {
  const result = db.prepare("DELETE FROM customer_wishlist WHERE customer_id = ? AND product_id = ?")
    .run(req.customer.id, req.params.productId);
  if (!result.changes) return res.status(404).json({ error: "Wishlist item not found." });
  res.json({ ok: true });
});

app.get("/api/account/reviews", requireCustomer, (req, res) => {
  const rows = db.prepare(`
    SELECT * FROM customer_reviews WHERE customer_id = ?
    ORDER BY created_at DESC
  `).all(req.customer.id);
  res.json({
    reviews: rows.map((r) => ({
      id: r.id, productId: r.product_id, rating: r.rating, comment: r.comment, createdAt: toIsoUtc(r.created_at)
    }))
  });
});

app.post("/api/account/reviews", requireCustomer, (req, res) => {
  const productId = cleanText(req.body?.productId, 60);
  const rating = Number(req.body?.rating);
  const comment = cleanText(req.body?.comment, 500);
  const product = products.find((p) => p.id === productId && p.active);
  if (!product) return res.status(404).json({ error: "Product not found." });
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return res.status(400).json({ error: "Please choose a rating from 1 to 5." });
  if (comment.length < 3) return res.status(400).json({ error: "Please write a short review." });
  const id = crypto.randomUUID();
  db.prepare(`
    INSERT INTO customer_reviews (id, customer_id, product_id, rating, comment)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(customer_id, product_id) DO UPDATE SET rating = excluded.rating, comment = excluded.comment
  `).run(id, req.customer.id, productId, rating, comment);
  res.json({ ok: true });
});

app.delete("/api/account/reviews/:id", requireCustomer, (req, res) => {
  const result = db.prepare("DELETE FROM customer_reviews WHERE id = ? AND customer_id = ?")
    .run(req.params.id, req.customer.id);
  if (!result.changes) return res.status(404).json({ error: "Review not found." });
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ *
 * Public order tracking (order number + email lookup)
 * ------------------------------------------------------------------ */

const trackLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many tracking lookups. Please wait 15 minutes and try again." }
});

app.post("/api/track", trackLimiter, (req, res) => {
  const ref = cleanText(req.body?.orderNumber, 80);
  const email = cleanText(req.body?.email, 120).toLowerCase();
  if (!ref || !validEmail(email)) {
    return res.status(400).json({ error: "Please enter your order number and the email used at checkout." });
  }
  const row = db.prepare(`
    SELECT * FROM orders
    WHERE lower(IFNULL(customer_email, '')) = lower(?)
      AND (id = ? OR razorpay_order_id = ? OR upper(substr(id, 1, 8)) = upper(?))
    LIMIT 1
  `).get(email, ref, ref, ref);
  if (!row) {
    return res.status(404).json({
      error: "We couldn't find an order matching those details. Check the order number and email used at checkout."
    });
  }
  const order = serializeAccountOrder(row);
  const placedDate = order.createdAt ? new Date(order.createdAt) : new Date();
  const estFrom = new Date(placedDate); estFrom.setDate(estFrom.getDate() + 5);
  const estTo = new Date(placedDate); estTo.setDate(estTo.getDate() + 7);
  const isoDay = (d) => d.toISOString().slice(0, 10);
  const events = [
    { status: "Order placed", at: order.createdAt, location: "Camdev Pro online store" }
  ];
  if (order.status === "paid" || order.status === "signature_verified") {
    events.push({ status: "Payment confirmed", at: order.createdAt, location: "Razorpay" });
  }
  if (order.status === "payment_failed") {
    events.push({ status: "Payment failed", at: order.createdAt, location: "Razorpay" });
  }
  res.set("Cache-Control", "no-store");
  res.json({
    tracking: {
      orderId: order.id,
      orderNumber: String(order.id).slice(0, 8).toUpperCase(),
      placedAt: order.createdAt,
      status: order.displayStatus,
      rawStatus: order.status,
      estimatedDelivery: { from: isoDay(estFrom), to: isoDay(estTo) },
      carrier: { name: "Camdev Pro fulfilment", trackingNumber: "Confirmed before dispatch" },
      customer: order.customer,
      paymentIdMasked: order.paymentId ? `••••${String(order.paymentId).slice(-4)}` : "",
      totalPaise: order.amountPaise,
      currency: order.currency,
      items: order.items.map((item) => {
        const product = products.find((p) => p.id === item.id);
        return {
          ...item,
          image: product?.image || "",
          packSize: product?.packSize || ""
        };
      }),
      shipments: [
        {
          label: "Shipment 1 of 1",
          status: order.displayStatus,
          rawStatus: order.status,
          events: [...events].reverse()
        }
      ]
    }
  });
});

app.get("/api/products/:id/reviews", accountLimiter, (req, res) => {
  const product = products.find((p) => p.id === req.params.id && p.active);
  if (!product) return res.status(404).json({ error: "Product not found." });
  const rows = db.prepare(`
    SELECT r.id, r.customer_id, r.rating, r.comment, r.created_at, c.name AS customer_name
    FROM customer_reviews r JOIN customers c ON c.id = r.customer_id
    WHERE r.product_id = ?
    ORDER BY datetime(r.created_at) DESC
  `).all(product.id);
  const reviews = rows.map((r) => {
    const buyerOrders = db.prepare(`
      SELECT items_json FROM orders WHERE customer_id = ?
    `).all(r.customer_id);
    const verified = buyerOrders.some((o) => {
      try {
        return JSON.parse(o.items_json).some((item) => item.id === product.id);
      } catch { return false; }
    });
    return {
      id: r.id,
      rating: r.rating,
      comment: r.comment,
      reviewerName: r.customer_name,
      verifiedPurchase: verified,
      createdAt: toIsoUtc(r.created_at)
    };
  });
  const breakdown = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
  let sum = 0;
  reviews.forEach((r) => { breakdown[r.rating] = (breakdown[r.rating] || 0) + 1; sum += r.rating; });
  res.set("Cache-Control", "no-store");
  res.json({
    productId: product.id,
    count: reviews.length,
    average: reviews.length ? Math.round((sum / reviews.length) * 10) / 10 : 0,
    breakdown,
    reviews
  });
});

app.post("/api/search-analytics", accountLimiter, (req, res) => {
  const type = cleanText(req.body?.type, 20);
  if (!["search", "no_result", "click"].includes(type)) {
    return res.status(400).json({ error: "Invalid analytics event." });
  }
  const query = cleanText(req.body?.query, 120);
  const resultCountRaw = Number(req.body?.resultCount);
  const resultCount = Number.isInteger(resultCountRaw) && resultCountRaw >= 0 ? resultCountRaw : null;
  const productIdRaw = cleanText(req.body?.productId, 60);
  const productId = productIdRaw && products.some((p) => p.id === productIdRaw) ? productIdRaw : null;
  db.prepare(`
    INSERT INTO search_events (id, type, query, result_count, product_id)
    VALUES (?, ?, ?, ?, ?)
  `).run(crypto.randomUUID(), type, query, resultCount, productId);
  res.json({ ok: true });
});

app.get("/api/search/popular", accountLimiter, (req, res) => {
  const rows = db.prepare(`
    SELECT lower(trim(query)) AS term, COUNT(*) AS total
    FROM search_events
    WHERE type = 'search' AND trim(query) != '' AND datetime(created_at) >= datetime('now', '-30 days')
    GROUP BY lower(trim(query))
    ORDER BY total DESC
    LIMIT 8
  `).all();
  res.set("Cache-Control", "no-store");
  res.json({ terms: rows.map((r) => ({ query: r.term, count: r.total })) });
});

const publicApiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false
});

app.use("/api/", (req, res, next) => {
  if (req.originalUrl.startsWith("/api/admin")) return next();
  return publicApiLimiter(req, res, next);
});

app.get("/api/config", (req, res) => {
  res.json({
    brand: "Camdev Pro",
    currency: "INR",
    whatsappNumber,
    razorpayEnabled: Boolean(razorpay)
  });
});

app.get("/api/products", (req, res) => {
  res.json(products.filter(p => p.active).map(({ id, name, category, tagline, packSize, description, details, ingredients, image, gallery, pricePaise }) => ({
    id,
    name,
    category,
    tagline: tagline || "",
    packSize: packSize || "",
    description,
    details: Array.isArray(details) ? details : [],
    ingredients: Array.isArray(ingredients) ? ingredients : [],
    image,
    gallery: (Array.isArray(gallery) ? gallery : [])
      .filter(item => item && typeof item.src === "string" && item.src.startsWith("/"))
      .map(item => ({
        src: item.src,
        alt: typeof item.alt === "string" && item.alt ? item.alt : name,
        label: typeof item.label === "string" ? item.label : ""
      })),
    pricePaise,
    priceConfigured: Number.isInteger(pricePaise) && pricePaise > 0
  })));
});

function cleanText(value, max = 120) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

app.post("/api/create-order", async (req, res) => {
  try {
    if (!razorpay) {
      return res.status(503).json({ error: "Online payments are not configured yet. Please use WhatsApp checkout." });
    }

    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (!items.length || items.length > 20) {
      return res.status(400).json({ error: "Your cart is empty or contains too many items." });
    }

    let amount = 0;
    const normalized = [];

    for (const item of items) {
      const product = products.find(p => p.id === item.id && p.active);
      const quantity = Number(item.quantity);

      if (!product || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
        return res.status(400).json({ error: "Invalid product or quantity in cart." });
      }
      if (!Number.isInteger(product.pricePaise) || product.pricePaise <= 0) {
        return res.status(409).json({ error: `Price for ${product.name} has not been configured. Please contact us on WhatsApp.` });
      }

      amount += product.pricePaise * quantity;
      normalized.push({ id: product.id, name: product.name, quantity, unitPricePaise: product.pricePaise });
    }

    if (amount < 100 || amount > 50000000) {
      return res.status(400).json({ error: "Order amount is outside the permitted range." });
    }

    const receipt = `camdev_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const order = await razorpay.orders.create({
      amount,
      currency: "INR",
      receipt,
      notes: { brand: "Camdev Pro" }
    });

    const localId = crypto.randomUUID();
    const checkoutEmail = cleanText(req.body.customer?.email, 120).toLowerCase();
    const linkedCustomer =
      db.prepare("SELECT id FROM customers WHERE lower(email) = ?").get(checkoutEmail) ||
      (() => { const cid = getCustomerId(req); return cid ? { id: cid } : null; })();
    db.prepare(`
      INSERT INTO orders
      (id, razorpay_order_id, amount, currency, items_json, customer_name, customer_email, customer_phone, status, customer_id)
      VALUES (?, ?, ?, 'INR', ?, ?, ?, ?, 'created', ?)
    `).run(
      localId,
      order.id,
      amount,
      JSON.stringify(normalized),
      cleanText(req.body.customer?.name),
      cleanText(req.body.customer?.email),
      cleanText(req.body.customer?.phone, 20),
      linkedCustomer?.id || null
    );

    res.json({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId: process.env.RAZORPAY_KEY_ID,
      localOrderId: localId
    });
  } catch (error) {
    console.error("Create order error:", error.message);
    res.status(500).json({ error: "Unable to create payment order. Please try again." });
  }
});

app.post("/api/verify-payment", (req, res) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return res.status(400).json({ error: "Payment verification details are incomplete." });
  }

  const savedOrder = db.prepare("SELECT * FROM orders WHERE razorpay_order_id = ?")
    .get(razorpay_order_id);
  if (!savedOrder) return res.status(404).json({ error: "Order not found." });

  const expected = crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update(`${savedOrder.razorpay_order_id}|${razorpay_payment_id}`)
    .digest("hex");

  const a = Buffer.from(expected);
  const b = Buffer.from(razorpay_signature);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(400).json({ verified: false, error: "Payment signature could not be verified." });
  }

  // Fetch payment from Razorpay server-to-server. A valid browser callback
  // alone is not sufficient to mark an order as paid or release goods.
  razorpay.payments.fetch(razorpay_payment_id).then(payment => {
    if (payment.order_id !== savedOrder.razorpay_order_id ||
        payment.amount !== savedOrder.amount ||
        payment.currency !== savedOrder.currency) {
      return res.status(400).json({ verified: false, error: "Payment details do not match this order." });
    }

    const status = payment.status === "captured" ? "paid" : "signature_verified";
    db.prepare(`
      UPDATE orders SET status = ?, payment_id = ?
      WHERE razorpay_order_id = ?
    `).run(status, razorpay_payment_id, razorpay_order_id);

    res.json({
      verified: true,
      captured: payment.status === "captured",
      message: payment.status === "captured"
        ? "Payment captured successfully."
        : "Payment verified. Capture confirmation is still pending."
    });
  }).catch(error => {
    console.error("Payment status lookup error:", error.message);
    res.status(502).json({ verified: false, error: "Could not confirm payment status with Razorpay. Please contact support before retrying." });
  });
});

app.get("/api/health", (req, res) => res.json({ ok: true }));

if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`Camdev Pro running at http://localhost:${PORT}`);
    console.log(`Admin console: http://localhost:${PORT}/admin (password: ADMIN_PASSWORD in .env)`);
  });
}

module.exports = app;