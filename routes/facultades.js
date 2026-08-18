import { Router } from "express";
import crypto from "node:crypto";
import { pool } from "../db.js";
import { requireAuth, requireRole } from "../middleware/requireAuth.js";
import { generateOrderCode } from "../redsys.js";
import { stockAvailable } from "./merchandisePurchases.js";
import { getAssignedMerchRrppIds } from "./merchandiseRrpp.js";
import { hasEventEnded } from "../eventTiming.js";

export const facultadesRouter = Router();

function generateFacultadCode() {
  // Sin caracteres ambiguos (0/O, 1/I) — la gente lo escribe a mano.
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 8; i++) code += alphabet[crypto.randomInt(alphabet.length)];
  return code;
}

// GET /api/facultades
// Lista todas las facultades, con su código — solo admin, porque el
// código hay que dárselo a mano a los alumnos, no es público.
facultadesRouter.get("/", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const { rows } = await pool.query("SELECT * FROM facultades ORDER BY name ASC");
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

// POST /api/facultades
// Crea una facultad nueva y le genera un código único al momento. Solo
// admin — es quien reparte los códigos a cada facultad.
facultadesRouter.post("/", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const name = String(req.body?.name || "").trim();
    if (!name) {
      return res.status(400).json({ error: "El nombre de la facultad es obligatorio." });
    }

    let code = generateFacultadCode();
    while ((await pool.query("SELECT id FROM facultades WHERE code = $1", [code])).rows.length > 0) {
      code = generateFacultadCode();
    }

    const { rows } = await pool.query(
      "INSERT INTO facultades (name, code, created_by) VALUES ($1, $2, $3) RETURNING *",
      [name, code, req.user.id]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/facultades/:id
// Borra una facultad — solo admin, y solo si:
//   1. No tiene ninguna fiesta ACTIVA (publicada y todavía sin terminar
//      — igual que con las discotecas, una cancelada o ya pasada no
//      cuenta).
//   2. Todo su merchandising ya está entregado (ninguna compra en estado
//      'valid' pendiente de recoger).
facultadesRouter.delete("/:id", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const facultadId = Number(req.params.id);
    const facultadResult = await pool.query("SELECT id, name FROM facultades WHERE id = $1", [facultadId]);
    const facultad = facultadResult.rows[0];
    if (!facultad) return res.status(404).json({ error: "Esa facultad no existe." });

    const eventsResult = await pool.query(
      "SELECT event_date, event_time, end_time FROM events WHERE facultad_id = $1 AND status = 'published' AND archived_at IS NULL",
      [facultadId]
    );
    const activeEventsCount = eventsResult.rows.filter((ev) => !hasEventEnded(ev)).length;
    if (activeEventsCount > 0) {
      return res.status(409).json({
        error: `No se puede borrar "${facultad.name}" porque tiene ${activeEventsCount} fiesta${activeEventsCount > 1 ? "s" : ""} activa${activeEventsCount > 1 ? "s" : ""}. Cancélala${activeEventsCount > 1 ? "s" : ""} primero, o espera a que termine${activeEventsCount > 1 ? "n" : ""}.`,
      });
    }

    const pendingResult = await pool.query(
      `SELECT COUNT(*) AS pending
       FROM merchandise_purchases
       JOIN merchandise ON merchandise.id = merchandise_purchases.merchandise_id
       WHERE merchandise.facultad_id = $1 AND merchandise_purchases.status = 'valid'`,
      [facultadId]
    );
    const pendingCount = Number(pendingResult.rows[0].pending);
    if (pendingCount > 0) {
      return res.status(409).json({
        error: `No se puede borrar "${facultad.name}" porque tiene ${pendingCount} unidad${pendingCount > 1 ? "es" : ""} de merchandising sin entregar todavía. Entrégala${pendingCount > 1 ? "s" : ""} primero.`,
      });
    }

    await pool.query("UPDATE events SET facultad_id = NULL WHERE facultad_id = $1", [facultadId]);
    await pool.query("UPDATE merchandise SET facultad_id = NULL WHERE facultad_id = $1", [facultadId]);
    await pool.query("DELETE FROM facultad_photos WHERE facultad_id = $1", [facultadId]);
    await pool.query("UPDATE users SET facultad_id = NULL WHERE facultad_id = $1", [facultadId]);
    await pool.query("DELETE FROM facultades WHERE id = $1", [facultadId]);

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// POST /api/facultades/join
// Cualquier usuario introduce el código que le han dado y pasa a
// pertenecer a esa facultad — a partir de ahí ve también las fiestas
// exclusivas de esa facultad en el listado normal.
facultadesRouter.post("/join", requireAuth, async (req, res, next) => {
  try {
    const code = String(req.body?.code || "").trim();
    if (!code) {
      return res.status(400).json({ error: "El código es obligatorio." });
    }

    const { rows } = await pool.query("SELECT * FROM facultades WHERE UPPER(code) = UPPER($1)", [code]);
    const facultad = rows[0];
    if (!facultad) {
      return res.status(404).json({ error: "Ese código no corresponde a ninguna facultad." });
    }

    await pool.query("UPDATE users SET facultad_id = $1 WHERE id = $2", [facultad.id, req.user.id]);
    res.json({ id: facultad.id, name: facultad.name });
  } catch (err) {
    next(err);
  }
});

// POST /api/facultades/leave
facultadesRouter.post("/leave", requireAuth, async (req, res, next) => {
  try {
    await pool.query("UPDATE users SET facultad_id = NULL WHERE id = $1", [req.user.id]);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

const MAX_MERCH_IMAGE_LENGTH = 4 * 1024 * 1024;

// GET /api/facultades/:id/merchandise
facultadesRouter.get("/:id/merchandise", requireAuth, async (req, res, next) => {
  try {
    const facultadId = Number(req.params.id);
    const belongs = req.user.facultadId === facultadId;
    if (!belongs && req.user.role !== "admin") {
      return res.status(404).json({ error: "Facultad no encontrada." });
    }

    const { rows } = await pool.query(
      "SELECT * FROM merchandise WHERE facultad_id = $1 ORDER BY created_at DESC",
      [facultadId]
    );
    const assignedMerchRrppIds = await getAssignedMerchRrppIds(req.user);
    const withStock = await Promise.all(
      rows.map(async (item) => {
        const available = await stockAvailable(item.id, item.stock);
        const enriched = {
          ...item,
          available: available === Infinity ? null : available,
          isAssignedRrpp: assignedMerchRrppIds ? assignedMerchRrppIds.has(item.id) : false,
        };
        if (req.user.role === "admin") {
          const statsResult = await pool.query(
            `SELECT
               COUNT(*) FILTER (WHERE status IN ('valid', 'used')) AS sold,
               COUNT(*) FILTER (WHERE status = 'used') AS delivered
             FROM merchandise_purchases WHERE merchandise_id = $1`,
            [item.id]
          );
          enriched.sold = Number(statsResult.rows[0].sold);
          enriched.delivered = Number(statsResult.rows[0].delivered);
        }
        return enriched;
      })
    );
    res.json(withStock);
  } catch (err) {
    next(err);
  }
});

// POST /api/facultades/:id/merchandise
facultadesRouter.post("/:id/merchandise", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const facultadId = Number(req.params.id);
    const facultadCheck = await pool.query("SELECT id FROM facultades WHERE id = $1", [facultadId]);
    if (!facultadCheck.rows[0]) {
      return res.status(404).json({ error: "Facultad no encontrada." });
    }

    const { name, description, price, image, stock } = req.body || {};
    const trimmedName = String(name || "").trim();
    if (!trimmedName) {
      return res.status(400).json({ error: "El nombre del producto es obligatorio." });
    }

    const priceCents = Math.round(Number(price) * 100);
    if (!Number.isFinite(priceCents) || priceCents < 0) {
      return res.status(400).json({ error: "price debe ser un número mayor o igual a 0." });
    }
    if (image && (typeof image !== "string" || image.length > MAX_MERCH_IMAGE_LENGTH)) {
      return res.status(400).json({ error: "La imagen es demasiado grande o no es válida." });
    }
    let stockValue = null;
    if (stock !== undefined && stock !== null && stock !== "") {
      stockValue = Number(stock);
      if (!Number.isInteger(stockValue) || stockValue < 0) {
        return res.status(400).json({ error: "stock debe ser un entero mayor o igual a 0, o dejarse vacío para sin límite." });
      }
    }

    const { rows } = await pool.query(
      `INSERT INTO merchandise (facultad_id, name, description, price_cents, image_base64, stock, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [facultadId, trimmedName, description || "", priceCents, image || null, stockValue, req.user.id]
    );
    res.status(201).json({ ...rows[0], available: stockValue == null ? null : stockValue });
  } catch (err) {
    next(err);
  }
});

// POST /api/facultades/:facultadId/merchandise/:merchId/pay
facultadesRouter.post("/:facultadId/merchandise/:merchId/pay", requireAuth, async (req, res, next) => {
  try {
    const facultadId = Number(req.params.facultadId);
    const belongs = req.user.facultadId === facultadId;
    if (!belongs && req.user.role !== "admin") {
      return res.status(404).json({ error: "Facultad no encontrada." });
    }

    const merchResult = await pool.query("SELECT * FROM merchandise WHERE id = $1 AND facultad_id = $2", [
      req.params.merchId,
      facultadId,
    ]);
    const merchandise = merchResult.rows[0];
    if (!merchandise) return res.status(404).json({ error: "Producto no encontrado." });

    const quantity = Number(req.body?.quantity);
    if (!Number.isInteger(quantity) || quantity <= 0) {
      return res.status(400).json({ error: "quantity debe ser un entero mayor que 0." });
    }

    const available = await stockAvailable(merchandise.id, merchandise.stock);
    if (quantity > available) {
      return res.status(409).json({ error: `Solo quedan ${available} unidades disponibles.` });
    }

    const amountCents = merchandise.price_cents * quantity;

    let orderCode = generateOrderCode();
    while (
      (await pool.query("SELECT id FROM payment_orders WHERE order_code = $1", [orderCode])).rows.length > 0 ||
      (await pool.query("SELECT id FROM merchandise_orders WHERE order_code = $1", [orderCode])).rows.length > 0
    ) {
      orderCode = generateOrderCode();
    }

    await pool.query(
      `INSERT INTO merchandise_orders (order_code, merchandise_id, buyer_id, quantity, amount_cents)
       VALUES ($1, $2, $3, $4, $5)`,
      [orderCode, merchandise.id, req.user.id, quantity, amountCents]
    );

    const publicUrl = process.env.PUBLIC_APP_URL || "http://localhost:3001";
    res.status(201).json({
      orderCode,
      paymentUrl: `${publicUrl}/api/payments/${orderCode}/form`,
    });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/facultades/:id/merchandise/:itemId
facultadesRouter.delete("/:id/merchandise/:itemId", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      "DELETE FROM merchandise WHERE id = $1 AND facultad_id = $2 RETURNING id",
      [req.params.itemId, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: "Producto no encontrado." });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

const MAX_PHOTO_LENGTH = 4 * 1024 * 1024;

// GET /api/facultades/:id/photos
facultadesRouter.get("/:id/photos", requireAuth, async (req, res, next) => {
  try {
    const facultadId = Number(req.params.id);
    const belongs = req.user.facultadId === facultadId;
    if (!belongs && req.user.role !== "admin") {
      return res.status(404).json({ error: "Facultad no encontrada." });
    }

    const { rows } = await pool.query(
      "SELECT * FROM facultad_photos WHERE facultad_id = $1 ORDER BY created_at DESC",
      [facultadId]
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

// POST /api/facultades/:id/photos
facultadesRouter.post("/:id/photos", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const facultadId = Number(req.params.id);
    const facultadCheck = await pool.query("SELECT id FROM facultades WHERE id = $1", [facultadId]);
    if (!facultadCheck.rows[0]) {
      return res.status(404).json({ error: "Facultad no encontrada." });
    }

    const { image, caption } = req.body || {};
    if (!image || typeof image !== "string") {
      return res.status(400).json({ error: "La foto es obligatoria." });
    }
    if (image.length > MAX_PHOTO_LENGTH) {
      return res.status(400).json({ error: "La imagen es demasiado grande." });
    }

    const { rows } = await pool.query(
      `INSERT INTO facultad_photos (facultad_id, image_base64, caption, created_by)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [facultadId, image, (caption || "").trim(), req.user.id]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/facultades/:id/photos/:photoId
facultadesRouter.delete("/:id/photos/:photoId", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      "DELETE FROM facultad_photos WHERE id = $1 AND facultad_id = $2 RETURNING id",
      [req.params.photoId, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: "Foto no encontrada." });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
