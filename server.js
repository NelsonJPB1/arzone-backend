// ============================================
// ARZONE - Backend Completo
// PayPal IPN + RCON + Base de datos SQLite
// ============================================
//
// INSTALACIÓN:
//   npm init -y
//   npm install express body-parser node-fetch rcon-client dotenv better-sqlite3 cors
//   Crea .env (ver .env.example)
//   node server.js
//
// ============================================

require("dotenv").config();
const express = require("express");
const bodyParser = require("body-parser");
const cors = require("cors");
const fetch = require("node-fetch");
const { Rcon } = require("rcon-client");
const Database = require("better-sqlite3");

const app = express();
app.use(cors()); // permite que el frontend hable con el backend
app.use(bodyParser.urlencoded({ extended: false }));
app.use(bodyParser.json());

// ============================================
// BASE DE DATOS
// ============================================
const db = new Database("arzone.db");

// Crear tablas si no existen
db.exec(`
  CREATE TABLE IF NOT EXISTS ranks (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    price REAL NOT NULL,
    sold INTEGER DEFAULT 0,
    tagline TEXT,
    color TEXT,
    gradient TEXT,
    duration INTEGER DEFAULT 0,
    popular INTEGER DEFAULT 0,
    perks TEXT,
    sort_order INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS coupons (
    code TEXT PRIMARY KEY,
    discount INTEGER NOT NULL,
    label TEXT,
    expires_at TEXT,
    max_uses INTEGER DEFAULT 0,
    uses INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS processed_payments (
    txn_id TEXT PRIMARY KEY,
    username TEXT,
    rank_id TEXT,
    amount REAL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
`);

// --- Seed inicial (solo si la tabla está vacía) ---
const rankCount = db.prepare("SELECT COUNT(*) AS c FROM ranks").get().c;
if (rankCount === 0) {
  const insertRank = db.prepare(`
    INSERT INTO ranks (id, name, price, sold, tagline, color, gradient, duration, popular, perks, sort_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insertRank.run("noble", "Noble", 4.99, 147,
    "Empieza tu aventura con estilo",
    "#818cf8", "linear-gradient(135deg,#6366f1,#818cf8)",
    0, 0,
    JSON.stringify(["Prefijo [Noble] en chat", "Kit Noble cada 24h", "3 homes extras", "/hat — bloques como sombrero", "Acceso a /craft"]),
    1);

  insertRank.run("rey", "Rey", 9.99, 89,
    "El balance perfecto entre poder y precio",
    "#f472b6", "linear-gradient(135deg,#ec4899,#f472b6)",
    0, 1,
    JSON.stringify(["Todo lo de Noble", "Prefijo [Rey] dorado", "Kit Rey cada 12h", "6 homes extras", "/ec — enderchest portátil", "/fly en lobby", "Prioridad en cola"]),
    2);

  insertRank.run("divino", "Divino", 19.99, 34,
    "Sin límites. La experiencia definitiva",
    "#fb923c", "linear-gradient(135deg,#f97316,#fb923c)",
    0, 0,
    JSON.stringify(["Todo lo de Rey", "Prefijo [Divino] animado", "Kit Divino cada 6h", "10 homes extras", "/feed y /heal", "/fly en survival", "Nick con colores RGB", "Acceso anticipado a eventos"]),
    3);

  const insertCoupon = db.prepare("INSERT INTO coupons (code, discount, label, expires_at, max_uses, uses) VALUES (?, ?, ?, ?, ?, ?)");
  insertCoupon.run("ARZONE10", 10, "10% OFF", "", 0, 0);
  insertCoupon.run("BIENVENIDO", 15, "15% OFF", "", 50, 12);
  insertCoupon.run("VIP2026", 20, "20% OFF", "2026-12-31", 20, 3);

  console.log("[DB] Datos iniciales insertados");
}

// Helpers para serializar/deserializar
function rankFromDB(r) {
  return {
    id: r.id,
    name: r.name,
    price: r.price,
    sold: r.sold,
    tagline: r.tagline,
    color: r.color,
    gradient: r.gradient,
    duration: r.duration,
    popular: r.popular === 1,
    perks: JSON.parse(r.perks || "[]"),
  };
}

function couponFromDB(c) {
  return {
    code: c.code,
    discount: c.discount,
    label: c.label,
    expiresAt: c.expires_at || "",
    maxUses: c.max_uses,
    uses: c.uses,
  };
}

// ============================================
// RCON
// ============================================
async function sendRconCommand(command) {
  const rcon = new Rcon({
    host: process.env.RCON_HOST,
    port: parseInt(process.env.RCON_PORT) || 25575,
    password: process.env.RCON_PASSWORD,
  });
  try {
    await rcon.connect();
    console.log(`[RCON] > ${command}`);
    const response = await rcon.send(command);
    return response;
  } catch (err) {
    console.error(`[RCON] Error: ${err.message}`);
    throw err;
  } finally {
    rcon.end();
  }
}

async function applyRank(username, rankId, duration) {
  // duration 0 = permanente, >0 = días
  if (duration > 0) {
    // LuckPerms: añadir con expiración temporal
    await sendRconCommand(`lp user ${username} parent addtemp ${rankId} ${duration}d`);
  } else {
    await sendRconCommand(`lp user ${username} parent set ${rankId}`);
  }
  await sendRconCommand(
    `tellraw ${username} ["",{"text":"¡Tu rango ","color":"green"},{"text":"${rankId.toUpperCase()}","color":"gold","bold":true},{"text":" ha sido activado!","color":"green"}]`
  );
  console.log(`[RANGO] ${username} -> ${rankId} (${duration > 0 ? duration + " días" : "permanente"})`);
}

// ============================================
// PAYPAL IPN VERIFICATION
// ============================================
async function verifyIPN(body) {
  const verifyUrl = "https://ipnpb.paypal.com/cgi-bin/webscr";
  const params = new URLSearchParams();
  params.append("cmd", "_notify-validate");
  for (const [k, v] of Object.entries(body)) params.append(k, v);
  const response = await fetch(verifyUrl, { method: "POST", body: params });
  return (await response.text()).trim() === "VERIFIED";
}

function parseItemName(itemName) {
  // "Rango Noble Arzone - Username"
  const m = itemName.match(/^Rango (\w+) Arzone - (\w+)$/);
  if (!m) return null;
  return { rankName: m[1], username: m[2] };
}

// ============================================
// ENDPOINTS PÚBLICOS
// ============================================

// Health check
app.get("/", (req, res) => {
  const ranks = db.prepare("SELECT COUNT(*) AS c FROM ranks").get().c;
  const payments = db.prepare("SELECT COUNT(*) AS c FROM processed_payments").get().c;
  res.json({
    status: "Arzone Store Backend",
    ranks,
    processedPayments: payments,
  });
});

// Config pública (la tienda llama a esto al cargar)
app.get("/api/config", (req, res) => {
  const ranks = db.prepare("SELECT * FROM ranks ORDER BY sort_order").all().map(rankFromDB);
  const coupons = db.prepare("SELECT * FROM coupons").all().map(couponFromDB);
  res.json({ ranks, coupons });
});

// Validar cupón (sin aplicar todavía)
app.post("/api/validate-coupon", (req, res) => {
  const { code } = req.body;
  if (!code) return res.status(400).json({ valid: false, error: "Código requerido" });

  const c = db.prepare("SELECT * FROM coupons WHERE code = ?").get(code.toUpperCase());
  if (!c) return res.json({ valid: false, error: "Cupón inválido" });

  const coupon = couponFromDB(c);
  if (coupon.expiresAt && new Date(coupon.expiresAt) < new Date()) {
    return res.json({ valid: false, error: "Cupón expirado" });
  }
  if (coupon.maxUses > 0 && coupon.uses >= coupon.maxUses) {
    return res.json({ valid: false, error: "Cupón agotado" });
  }

  res.json({ valid: true, coupon });
});

// ============================================
// ENDPOINTS ADMIN (protegidos con password)
// ============================================
function requireAdmin(req, res, next) {
  const pw = req.headers["x-admin-password"] || req.body?.password;
  if (pw !== process.env.ADMIN_PASSWORD) {
    return res.status(403).json({ error: "No autorizado" });
  }
  next();
}

// Guardar rangos
app.post("/api/admin/ranks", requireAdmin, (req, res) => {
  const { ranks } = req.body;
  if (!Array.isArray(ranks)) return res.status(400).json({ error: "ranks debe ser array" });

  const upd = db.prepare(`
    UPDATE ranks SET name=?, price=?, sold=?, tagline=?, color=?, gradient=?, duration=?, popular=?, perks=?
    WHERE id=?
  `);

  const run = db.transaction((items) => {
    items.forEach(r => {
      upd.run(
        r.name, r.price, r.sold, r.tagline, r.color, r.gradient,
        r.duration, r.popular ? 1 : 0, JSON.stringify(r.perks), r.id
      );
    });
  });

  try {
    run(ranks);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Guardar cupones
app.post("/api/admin/coupons", requireAdmin, (req, res) => {
  const { coupons } = req.body;
  if (!Array.isArray(coupons)) return res.status(400).json({ error: "coupons debe ser array" });

  const run = db.transaction((items) => {
    db.prepare("DELETE FROM coupons").run();
    const ins = db.prepare("INSERT INTO coupons (code, discount, label, expires_at, max_uses, uses) VALUES (?, ?, ?, ?, ?, ?)");
    items.forEach(c => {
      ins.run(c.code.toUpperCase(), c.discount, c.label, c.expiresAt || "", c.maxUses || 0, c.uses || 0);
    });
  });

  try {
    run(coupons);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Aplicar rango manualmente (emergencia)
app.post("/api/admin/apply-rank", requireAdmin, async (req, res) => {
  const { username, rankId } = req.body;
  const rank = db.prepare("SELECT * FROM ranks WHERE id = ?").get(rankId);
  if (!rank) return res.status(404).json({ error: "Rango no existe" });
  try {
    await applyRank(username, rankId, rank.duration);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Estadísticas del dashboard
app.get("/api/admin/stats", requireAdmin, (req, res) => {
  const totalSold = db.prepare("SELECT SUM(sold) AS total FROM ranks").get().total || 0;
  const processed = db.prepare("SELECT COUNT(*) AS c FROM processed_payments").get().c;
  const recent = db.prepare("SELECT * FROM processed_payments ORDER BY created_at DESC LIMIT 10").all();
  const revenue = db.prepare("SELECT SUM(amount) AS r FROM processed_payments").get().r || 0;
  res.json({ totalSold, processed, recent, revenue });
});

// ============================================
// PAYPAL IPN (automatización)
// ============================================
app.post("/ipn", async (req, res) => {
  res.sendStatus(200); // PayPal requiere respuesta 200 inmediata

  try {
    console.log("[IPN] Recibido:", req.body.txn_id);
    const verified = await verifyIPN(req.body);
    if (!verified) return console.error("[IPN] Verificación PayPal fallida");

    const { payment_status, receiver_email, mc_gross, mc_currency, txn_id, item_name } = req.body;

    if (payment_status !== "Completed") return;
    if (receiver_email !== process.env.PAYPAL_EMAIL) return console.error("[IPN] Email receptor no coincide");

    // ¿Ya procesado?
    const exists = db.prepare("SELECT txn_id FROM processed_payments WHERE txn_id = ?").get(txn_id);
    if (exists) return console.log("[IPN] Ya procesado");

    // Parsear
    const parsed = parseItemName(item_name);
    if (!parsed) return console.error(`[IPN] No se pudo parsear: ${item_name}`);

    const rank = db.prepare("SELECT * FROM ranks WHERE name = ?").get(parsed.rankName);
    if (!rank) return console.error(`[IPN] Rango no encontrado: ${parsed.rankName}`);

    // Validar precio mínimo (considera cupones: al menos 50% del precio)
    const paid = parseFloat(mc_gross);
    if (paid < rank.price * 0.5 || mc_currency !== "USD") {
      return console.error(`[IPN] Monto sospechoso: ${mc_gross} ${mc_currency}`);
    }

    // Aplicar rango
    await applyRank(parsed.username, rank.id, rank.duration);

    // Guardar en DB + incrementar sold
    db.prepare("INSERT INTO processed_payments (txn_id, username, rank_id, amount) VALUES (?, ?, ?, ?)").run(txn_id, parsed.username, rank.id, paid);
    db.prepare("UPDATE ranks SET sold = sold + 1 WHERE id = ?").run(rank.id);

    console.log(`[IPN] ✅ ${parsed.username} -> ${rank.name}`);
  } catch (err) {
    console.error("[IPN] Error:", err.message);
  }
});

// ============================================
// START
// ============================================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`
  ╔══════════════════════════════════════╗
  ║   ARZONE STORE BACKEND               ║
  ║   Puerto: ${PORT}                        ║
  ║   DB: arzone.db                      ║
  ║                                      ║
  ║   Endpoints:                         ║
  ║   GET  /api/config                   ║
  ║   POST /api/validate-coupon          ║
  ║   POST /api/admin/ranks    [auth]    ║
  ║   POST /api/admin/coupons  [auth]    ║
  ║   POST /ipn  (PayPal)                ║
  ╚══════════════════════════════════════╝
  `);
});
