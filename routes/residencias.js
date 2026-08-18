import { Router } from "express";
import crypto from "node:crypto";
import { pool } from "../db.js";
import { requireAuth, requireRole } from "../middleware/requireAuth.js";
import { generateOrderCode } from "../redsys.js";
import { stockAvailable } from "./merchandisePurchases.js";
import { getAssignedMerchRrppIds } from "./merchandiseRrpp.js";
import { hasEventEnded } from "../eventTiming.js";

export const residenciasRouter = Router();

function generateResidenciaCode() {
  // Sin caracteres ambiguos (0/O, 1/I) — la gente lo escribe a mano.
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 8; i++) code += alphabet[crypto.randomInt(alphabet.length)];
  return code;
}

// GET /api/residencias
// Lista todas las residencias, con su código — solo admin, porque el
// código hay que dárselo a mano a los residentes, no es público.
residenciasRouter.get("/", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const { rows } = await pool.query("SELECT * FROM residencias ORDER BY name ASC");
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

// POST /api/residencias
// Crea una residencia nueva y le genera un código único al momento. Solo
// admin — es quien reparte los códigos a cada residencia.
residenciasRouter.post("/", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const name = String(req.body?.name || "").trim();
    if (!name) {
      return res.status(400).json({ error: "El nombre de la residencia es obligatorio." });
    }

    let code = generateResidenciaCode();
    while ((await pool.query("SELECT id FROM residencias WHERE code = $1", [code])).rows.length > 0) {
      code = generateResidenciaCode();
    }

    const { rows } = await pool.query(
      "INSERT INTO residencias (name, code, created_by) VALUES ($1, $2, $3) RETURNING *",
      [name, code, req.user.id]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/residencias/:id
// Borra una residencia — solo admin, y solo si:
//   1. No tiene ninguna fiesta ACTIVA (publicada y todavía sin terminar
//      — igual que con las discotecas, una cancelada o ya pasada no
//      cuenta).
//   2. Todo su merchandising ya está entregado (ninguna compra en estado
//      'valid' pendiente de recoger).
residenciasRouter.delete("/:id", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const residenciaId = Number(req.params.id);
    const residenciaResult = await pool.query("SELECT id, name FROM residencias WHERE id = $1", [residenciaId]);
    const residencia = residenciaResult.rows[0];
    if (!residencia) return res.status(404).json({ error: "Esa residencia no existe." });

    const eventsResult = await pool.query(
      "SELECT event_date, event_time, end_time FROM events WHERE residencia_id = $1 AND status = 'published' AND archived_at IS NULL",
      [residenciaId]
    );
    const activeEventsCount = eventsResult.rows.filter((ev) => !hasEventEnded(ev)).length;
    if (activeEventsCount > 0) {
      return res.status(409).json({
        error: `No se puede borrar "${residencia.name}" porque tiene ${activeEventsCount} fiesta${activeEventsCount > 1 ? "s" : ""} activa${activeEventsCount > 1 ? "s" : ""}. Cancélala${activeEventsCount > 1 ? "s" : ""} primero, o espera a que termine${activeEventsCount > 1 ? "n" : ""}.`,
      });
    }

    const pendingResult = await pool.query(
      `SELECT COUNT(*) AS pending
       FROM merchandise_purchases
       JOIN merchandise ON merchandise.id = merchandise_purchases.merchandise_id
       WHERE merchandise.residencia_id = $1 AND merchandise_purchases.status = 'valid'`,
      [residenciaId]
    );
    const pendingCount = Number(pendingResult.rows[0].pending);
    if (pendingCount > 0) {
      return res.status(409).json({
        error: `No se puede borrar "${residencia.name}" porque tiene ${pendingCount} unidad${pendingCount > 1 ? "es" : ""} de merchandising sin entregar todavía. Entrégala${pendingCount > 1 ? "s" : ""} primero.`,
      });
    }

    // A partir de aquí no queda nada que bloquee el borrado — se limpian
    // las referencias sin destruir historial de nadie:
    //   - Las fiestas (ya sean canceladas o pasadas) dejan de ser
    //     exclusivas de esta residencia y pasan a ser públicas, pero no
    //     se tocan ni se borran.
    //   - Los productos dejan de pertenecer a ninguna residencia, pero se
    //     conservan (y sus compras ya entregadas también), para que quien
    //     ya los compró siga viéndolos en "Mis productos".
    //   - Las fotos sí se borran del todo — no hay ningún historial de
    //     compra o participación que proteger ahí.
    //   - A quien perteneciera a esta residencia se le deja sin
    //     residencia asignada — no se toca su cuenta ni su rol.
    await pool.query("UPDATE events SET residencia_id = NULL WHERE residencia_id = $1", [residenciaId]);
    await pool.query("UPDATE merchandise SET residencia_id = NULL WHERE residencia_id = $1", [residenciaId]);
    await pool.query("DELETE FROM residencia_photos WHERE residencia_id = $1", [residenciaId]);
    await pool.query("UPDATE users SET residencia_id = NULL WHERE residencia_id = $1", [residenciaId]);
    await pool.query("DELETE FROM residencias WHERE id = $1", [residenciaId]);

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// POST /api/residencias/join
// Cualquier usuario introduce el código que le han dado y pasa a
// pertenecer a esa residencia — a partir de ahí ve también las fiestas
// exclusivas de esa residencia en el listado normal.
residenciasRouter.post("/join", requireAuth, async (req, res, next) => {
  try {
    const code = String(req.body?.code || "").trim();
    if (!code) {
      return res.status(400).json({ error: "El código es obligatorio." });
    }

    const { rows } = await pool.query("SELECT * FROM residencias WHERE UPPER(code) = UPPER($1)", [code]);
    const residencia = rows[0];
    if (!residencia) {
      return res.status(404).json({ error: "Ese código no corresponde a ninguna residencia." });
    }

    await pool.query("UPDATE users SET residencia_id = $1 WHERE id = $2", [residencia.id, req.user.id]);
    res.json({ id: residencia.id, name: residencia.name });
  } catch (err) {
    next(err);
  }
});

// POST /api/residencias/leave
// Por si alguien quiere dejar de pertenecer a su residencia (por ejemplo,
// si se equivocó de código).
residenciasRouter.post("/leave", requireAuth, async (req, res, next) => {
  try {
    await pool.query("UPDATE users SET residencia_id = NULL WHERE id = $1", [req.user.id]);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

const MAX_MERCH_IMAGE_LENGTH = 4 * 1024 * 1024;

// GET /api/residencias/:id/merchandise
// El catálogo de una residencia — solo lo ve quien pertenezca a ella (o
// un admin). Mismo criterio que las fiestas exclusivas: si no es lo tuyo,
// ni te enteras de que existe (404, no 403).
residenciasRouter.get("/:id/merchandise", requireAuth, async (req, res, next) => {
  try {
    const residenciaId = Number(req.params.id);
    const belongs = req.user.residenciaId === residenciaId;
    if (!belongs && req.user.role !== "admin") {
      return res.status(404).json({ error: "Residencia no encontrada." });
    }

    const { rows } = await pool.query(
      "SELECT * FROM merchandise WHERE residencia_id = $1 ORDER BY created_at DESC",
      [residenciaId]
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

        // Las estadísticas de ventas/entregas son información de gestión
        // (como "vendidas/validadas" en una fiesta) — solo se calculan y
        // se muestran para un admin, no para un comprador normal mirando
        // el catálogo.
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

// POST /api/residencias/:id/merchandise
// Añade un producto al catálogo — solo admin. Body: { name, description,
// price, image }.
residenciasRouter.post("/:id/merchandise", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const residenciaId = Number(req.params.id);
    const residenciaCheck = await pool.query("SELECT id FROM residencias WHERE id = $1", [residenciaId]);
    if (!residenciaCheck.rows[0]) {
      return res.status(404).json({ error: "Residencia no encontrada." });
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
      `INSERT INTO merchandise (residencia_id, name, description, price_cents, image_base64, stock, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [residenciaId, trimmedName, description || "", priceCents, image || null, stockValue, req.user.id]
    );
    res.status(201).json({ ...rows[0], available: stockValue == null ? null : stockValue });
  } catch (err) {
    next(err);
  }
});

// POST /api/residencias/:residenciaId/merchandise/:merchId/pay
// Inicia un pago DE VERDAD con Redsys para comprar unidades de un
// producto — mismo patrón que /api/events/:id/pay. Solo puede comprar
// quien pertenezca a esa residencia (o un admin) — mismo criterio de
// acceso que ya tiene el catálogo.
residenciasRouter.post("/:residenciaId/merchandise/:merchId/pay", requireAuth, async (req, res, next) => {
  try {
    const residenciaId = Number(req.params.residenciaId);
    const belongs = req.user.residenciaId === residenciaId;
    if (!belongs && req.user.role !== "admin") {
      return res.status(404).json({ error: "Residencia no encontrada." });
    }

    const merchResult = await pool.query("SELECT * FROM merchandise WHERE id = $1 AND residencia_id = $2", [
      req.params.merchId,
      residenciaId,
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

// DELETE /api/residencias/:id/merchandise/:itemId
// Quita un producto del catálogo — solo admin.
residenciasRouter.delete("/:id/merchandise/:itemId", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      "DELETE FROM merchandise WHERE id = $1 AND residencia_id = $2 RETURNING id",
      [req.params.itemId, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: "Producto no encontrado." });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

const MAX_PHOTO_LENGTH = 4 * 1024 * 1024;

// GET /api/residencias/:id/photos
// La galería de una residencia — mismo criterio de acceso que el
// merchandising: solo la ve quien pertenezca a ella (o un admin).
residenciasRouter.get("/:id/photos", requireAuth, async (req, res, next) => {
  try {
    const residenciaId = Number(req.params.id);
    const belongs = req.user.residenciaId === residenciaId;
    if (!belongs && req.user.role !== "admin") {
      return res.status(404).json({ error: "Residencia no encontrada." });
    }

    const { rows } = await pool.query(
      "SELECT * FROM residencia_photos WHERE residencia_id = $1 ORDER BY created_at DESC",
      [residenciaId]
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

// POST /api/residencias/:id/photos
// Sube una foto a la galería — solo admin. Body: { image, caption }.
residenciasRouter.post("/:id/photos", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const residenciaId = Number(req.params.id);
    const residenciaCheck = await pool.query("SELECT id FROM residencias WHERE id = $1", [residenciaId]);
    if (!residenciaCheck.rows[0]) {
      return res.status(404).json({ error: "Residencia no encontrada." });
    }

    const { image, caption } = req.body || {};
    if (!image || typeof image !== "string") {
      return res.status(400).json({ error: "La foto es obligatoria." });
    }
    if (image.length > MAX_PHOTO_LENGTH) {
      return res.status(400).json({ error: "La imagen es demasiado grande." });
    }

    const { rows } = await pool.query(
      `INSERT INTO residencia_photos (residencia_id, image_base64, caption, created_by)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [residenciaId, image, (caption || "").trim(), req.user.id]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/residencias/:id/photos/:photoId
// Quita una foto de la galería — solo admin.
residenciasRouter.delete("/:id/photos/:photoId", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      "DELETE FROM residencia_photos WHERE id = $1 AND residencia_id = $2 RETURNING id",
      [req.params.photoId, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: "Foto no encontrada." });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
