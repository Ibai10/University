import { Router } from "express";
import crypto from "node:crypto";
import { pool } from "../db.js";
import { requireAuth, requireRole } from "../middleware/requireAuth.js";
import { sendMerchandiseEmail } from "../email.js";
import { stockAvailable, genPurchaseCode } from "./merchandisePurchases.js";

// Rutas montadas en /api/merchandise — un producto ya tiene un id único
// sea de una residencia o de una facultad, así que no hace falta
// duplicar esta lógica en residencias.js y facultades.js: aquí solo se
// necesita el merchandise_id, nunca el org al que pertenece.
export const merchandiseRrppRouter = Router();

async function getMerchandiseOr404(merchId, res) {
  const { rows } = await pool.query("SELECT * FROM merchandise WHERE id = $1", [merchId]);
  if (!rows[0]) {
    res.status(404).json({ error: "Producto no encontrado." });
    return null;
  }
  return rows[0];
}

// Devuelve el conjunto de IDs de productos donde este usuario es RRPP —
// null si no es RRPP. Lo usan residencias.js y facultades.js al listar
// el catálogo, para que la app sepa en qué productos mostrar el botón de
// "Vender en efectivo" a quien pregunta (mismo patrón que
// getAssignedRrppEventIds para fiestas).
export async function getAssignedMerchRrppIds(user) {
  if (!user || user.role !== "rrpp") return null;
  const { rows } = await pool.query("SELECT merchandise_id FROM merchandise_rrpp WHERE rrpp_id = $1", [user.id]);
  return new Set(rows.map((r) => r.merchandise_id));
}

// GET /api/merchandise/rrpp-sales
// Vista global para el admin: qué RRPP ha vendido qué producto y cuánto
// — a diferencia de la venta en efectivo por producto (que ya sabe quién
// puede vender cada uno), esto es un resumen de TODO lo ya vendido, para
// tener un vistazo completo sin tener que entrar producto por producto.
// Va ANTES de "/:id/rrpp" para que "rrpp-sales" no se confunda con un id.
merchandiseRrppRouter.get("/rrpp-sales", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT
         users.id AS rrpp_id, users.name AS rrpp_name, users.nickname AS rrpp_nickname,
         merchandise.id AS merchandise_id, merchandise.name AS merchandise_name,
         COALESCE(residencias.name, facultades.name) AS org_name,
         CASE WHEN merchandise.residencia_id IS NOT NULL THEN 'residencia' ELSE 'facultad' END AS org_kind,
         COUNT(*) AS count
       FROM merchandise_purchases
       JOIN users ON users.id = merchandise_purchases.sold_by_rrpp_id
       JOIN merchandise ON merchandise.id = merchandise_purchases.merchandise_id
       LEFT JOIN residencias ON residencias.id = merchandise.residencia_id
       LEFT JOIN facultades ON facultades.id = merchandise.facultad_id
       WHERE merchandise_purchases.sold_by_rrpp_id IS NOT NULL
         AND merchandise_purchases.status IN ('valid', 'used')
       GROUP BY users.id, users.name, users.nickname, merchandise.id, merchandise.name,
                residencias.name, facultades.name, merchandise.residencia_id
       ORDER BY users.name ASC, count DESC`
    );
    res.json(
      rows.map((r) => ({
        rrppId: r.rrpp_id,
        rrppName: r.rrpp_name,
        rrppNickname: r.rrpp_nickname,
        merchandiseId: r.merchandise_id,
        merchandiseName: r.merchandise_name,
        orgName: r.org_name,
        orgKind: r.org_kind,
        count: Number(r.count),
      }))
    );
  } catch (err) {
    next(err);
  }
});

// GET /api/merchandise/:id/rrpp
// Quién puede vender ESTE producto en efectivo — solo admin, ya que solo
// un admin crea/gestiona el merchandising (nunca un organizador).
merchandiseRrppRouter.get("/:id/rrpp", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const merch = await getMerchandiseOr404(req.params.id, res);
    if (!merch) return;

    const { rows } = await pool.query(
      `SELECT users.id, users.name, users.nickname, users.email
       FROM merchandise_rrpp
       JOIN users ON users.id = merchandise_rrpp.rrpp_id
       WHERE merchandise_rrpp.merchandise_id = $1
       ORDER BY users.name ASC`,
      [merch.id]
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

// GET /api/merchandise/:id/rrpp/search?q=nombre
merchandiseRrppRouter.get("/:id/rrpp/search", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const merch = await getMerchandiseOr404(req.params.id, res);
    if (!merch) return;

    const q = String(req.query.q || "").trim();
    let sql = "SELECT id, name, nickname, email, role FROM users WHERE role IN ('comprador', 'rrpp')";
    const params = [];
    if (q) {
      params.push(`%${q}%`);
      sql += ` AND (name ILIKE $1 OR nickname ILIKE $1 OR email ILIKE $1)`;
    }
    sql += " ORDER BY name ASC LIMIT 30";

    const { rows } = await pool.query(sql, params);
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

// POST /api/merchandise/:id/rrpp
// Añade a alguien como RRPP de ESTE producto. Body: { user_id }. Si la
// persona todavía es un comprador normal, se convierte en RRPP al
// momento, igual que ya pasa al asignar RRPP a una fiesta.
merchandiseRrppRouter.post("/:id/rrpp", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const merch = await getMerchandiseOr404(req.params.id, res);
    if (!merch) return;

    const userId = Number(req.body?.user_id);
    if (!userId) {
      return res.status(400).json({ error: "user_id es obligatorio." });
    }

    const userCheck = await pool.query("SELECT id, role FROM users WHERE id = $1", [userId]);
    if (!userCheck.rows[0]) return res.status(404).json({ error: "Ese usuario no existe." });
    const currentRole = userCheck.rows[0].role;
    if (currentRole !== "comprador" && currentRole !== "rrpp") {
      return res.status(400).json({
        error: "Esa cuenta ya tiene otro rol (organizador, validador o admin) y no se puede convertir en RRPP desde aquí.",
      });
    }

    if (currentRole === "comprador") {
      await pool.query("UPDATE users SET role = 'rrpp' WHERE id = $1", [userId]);
    }

    await pool.query(
      "INSERT INTO merchandise_rrpp (merchandise_id, rrpp_id, assigned_by) VALUES ($1, $2, $3) ON CONFLICT (merchandise_id, rrpp_id) DO NOTHING",
      [merch.id, userId, req.user.id]
    );

    const { rows } = await pool.query("SELECT id, name, nickname, email, role FROM users WHERE id = $1", [userId]);
    res.status(201).json(rows[0]);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/merchandise/:id/rrpp/:rrppId
// Quita a alguien de la lista de RRPP de este producto — no le retira el
// rol, podría estar asignado a otro producto o a otra fiesta.
merchandiseRrppRouter.delete("/:id/rrpp/:rrppId", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const merch = await getMerchandiseOr404(req.params.id, res);
    if (!merch) return;

    await pool.query("DELETE FROM merchandise_rrpp WHERE merchandise_id = $1 AND rrpp_id = $2", [
      merch.id,
      req.params.rrppId,
    ]);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// POST /api/merchandise/:id/cash-sale
// Un RRPP asignado a este producto (o un admin) vende unidades en
// efectivo a una persona ya elegida — mismo patrón que la venta en
// efectivo de entradas: se crea la compra al momento, sin pasar por
// Redsys, y se manda el email con el código de recogida.
merchandiseRrppRouter.post("/:id/cash-sale", requireAuth, requireRole("rrpp", "admin"), async (req, res, next) => {
  try {
    const merch = await getMerchandiseOr404(req.params.id, res);
    if (!merch) return;

    if (req.user.role === "rrpp") {
      const assignment = await pool.query(
        "SELECT 1 FROM merchandise_rrpp WHERE merchandise_id = $1 AND rrpp_id = $2",
        [merch.id, req.user.id]
      );
      if (assignment.rows.length === 0) {
        return res.status(403).json({ error: "No puedes vender este producto en efectivo." });
      }
    }

    const buyerId = Number(req.body?.buyer_id);
    if (!buyerId) {
      return res.status(400).json({ error: "buyer_id es obligatorio." });
    }
    const quantity = Number(req.body?.quantity) || 1;
    if (!Number.isInteger(quantity) || quantity <= 0) {
      return res.status(400).json({ error: "quantity debe ser un entero mayor que 0." });
    }

    const buyerResult = await pool.query("SELECT id, email, name FROM users WHERE id = $1", [buyerId]);
    const buyer = buyerResult.rows[0];
    if (!buyer) return res.status(400).json({ error: "Esa persona no existe." });

    const available = await stockAvailable(merch.id, merch.stock);
    if (quantity > available) {
      return res.status(409).json({ error: `Solo quedan ${available} unidades disponibles.` });
    }

    const orderId = crypto.randomUUID();
    const purchases = [];
    for (let i = 0; i < quantity; i++) {
      let code = genPurchaseCode();
      while ((await pool.query("SELECT id FROM merchandise_purchases WHERE code = $1", [code])).rows.length > 0) {
        code = genPurchaseCode();
      }
      const { rows } = await pool.query(
        `INSERT INTO merchandise_purchases (merchandise_id, buyer_id, unit_price_cents, code, order_id, sold_by_rrpp_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [merch.id, buyer.id, merch.price_cents, code, orderId, req.user.id]
      );
      purchases.push(rows[0]);
    }

    sendMerchandiseEmail({
      to: buyer.email,
      buyerName: buyer.name,
      purchases,
      merchandise: merch,
    }).catch((err) => console.error("[email] Error inesperado enviando el producto (venta en efectivo):", err.message));

    res.status(201).json({ orderId, purchases: purchases.map((p) => ({ ...p, buyerName: buyer.name })) });
  } catch (err) {
    next(err);
  }
});
