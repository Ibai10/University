import { Router } from "express";
import { pool } from "../db.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { getPointsBalance, POINTS_PER_EURO, POINTS_PER_EURO_DISCOUNT } from "../loyalty.js";
import { hasEventEnded } from "../eventTiming.js";
import { verifyPassword, hashPassword } from "../auth.js";
import crypto from "node:crypto";

export const meRouter = Router();

// GET /api/me/tickets
// Entradas compradas por el usuario autenticado, con los datos del evento
// ya incluidos (join) para que el frontend no tenga que hacer una petición
// aparte por cada ticket.
meRouter.get("/tickets", requireAuth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT
         tickets.id, tickets.quantity, tickets.unit_price_cents, tickets.total_cents,
         tickets.code, tickets.status, tickets.purchased_at,
         events.id AS event_id, events.title, events.category,
         events.location, events.event_date, events.event_time, events.end_time,
         ticket_types.name AS ticket_type_name, ticket_types.description AS ticket_type_description,
         ticket_types.valid_from, ticket_types.valid_until
       FROM tickets
       JOIN events ON events.id = tickets.event_id
       LEFT JOIN ticket_types ON ticket_types.id = tickets.ticket_type_id
       WHERE tickets.buyer_id = $1
       ORDER BY tickets.purchased_at DESC`,
      [req.user.id]
    );
    // "Caducada" es solo un estado visual, no se guarda en la base de
    // datos — una entrada 'valid' cuya fiesta ya terminó sin haberse
    // usado nunca. Una entrada ya 'used' o 'refunded' no se marca como
    // caducada, ya tiene su propio estado definitivo.
    const withExpired = rows.map((ticket) => ({
      ...ticket,
      expired: ticket.status === "valid" && hasEventEnded(ticket),
    }));
    res.json(withExpired);
  } catch (err) {
    next(err);
  }
});

// GET /api/me/points
// Saldo de puntos de fidelidad, más las tarifas vigentes (para que la app
// pueda explicar "100 puntos = 1€" sin tenerlo hardcodeado por su cuenta).
meRouter.get("/points", requireAuth, async (req, res, next) => {
  try {
    const balance = await getPointsBalance(req.user.id);
    res.json({ balance, pointsPerEuro: POINTS_PER_EURO, pointsPerEuroDiscount: POINTS_PER_EURO_DISCOUNT });
  } catch (err) {
    next(err);
  }
});

// GET /api/me/merchandise
// "Mis productos" — mismo patrón que /me/tickets, pero para unidades de
// merchandising compradas.
meRouter.get("/merchandise", requireAuth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT
         merchandise_purchases.id, merchandise_purchases.code, merchandise_purchases.status,
         merchandise_purchases.unit_price_cents, merchandise_purchases.purchased_at,
         merchandise_purchases.delivered_at,
         merchandise.id AS merchandise_id, merchandise.name, merchandise.description, merchandise.image_base64,
         residencias.name AS residencia_name, facultades.name AS facultad_name
       FROM merchandise_purchases
       JOIN merchandise ON merchandise.id = merchandise_purchases.merchandise_id
       LEFT JOIN residencias ON residencias.id = merchandise.residencia_id
       LEFT JOIN facultades ON facultades.id = merchandise.facultad_id
       WHERE merchandise_purchases.buyer_id = $1
       ORDER BY merchandise_purchases.purchased_at DESC`,
      [req.user.id]
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

// GET /api/me/rrpp-sales
// "Mis ventas" para un RRPP: las fiestas en las que ha vendido entradas
// (por nickname en una compra normal, o en efectivo — las dos usan el
// mismo sold_by_rrpp_id, así que salen juntas sin distinción aquí),
// agrupadas por fiesta con el total de cada una. Cualquier rol puede
// llamar a esto — si no ha vendido nada, simplemente sale vacío.
meRouter.get("/rrpp-sales", requireAuth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT events.id AS event_id, events.title, events.category, events.event_date, events.event_time,
              events.status, COUNT(*) AS count,
              COUNT(*) FILTER (WHERE tickets.rrpp_sale_type = 'cash') AS cash_count,
              COUNT(*) FILTER (WHERE tickets.rrpp_sale_type = 'referral') AS referral_count
       FROM tickets
       JOIN events ON events.id = tickets.event_id
       WHERE tickets.sold_by_rrpp_id = $1 AND tickets.status IN ('valid', 'used')
       GROUP BY events.id, events.title, events.category, events.event_date, events.event_time, events.status
       ORDER BY events.event_date DESC, events.event_time DESC`,
      [req.user.id]
    );
    // Efectivo que este RRPP debe devolver: ventas en efectivo de fiestas
    // que se cancelaron después.
    const { rows: refundRows } = await pool.query(
      `SELECT events.id AS event_id, events.title, events.category, events.event_date, events.event_time,
              COUNT(*) AS refund_count, COALESCE(SUM(tickets.total_cents), 0) AS refund_cents
       FROM tickets
       JOIN events ON events.id = tickets.event_id
       WHERE tickets.sold_by_rrpp_id = $1 AND tickets.rrpp_sale_type = 'cash' AND tickets.status = 'refunded'
       GROUP BY events.id, events.title, events.category, events.event_date, events.event_time`,
      [req.user.id]
    );
    const refundByEvent = new Map(refundRows.map((r) => [r.event_id, r]));
    const items = rows.map((r) => ({
      eventId: r.event_id,
      title: r.title,
      category: r.category,
      eventDate: r.event_date,
      eventTime: r.event_time,
      status: r.status,
      count: Number(r.count),
      cashCount: Number(r.cash_count),
      referralCount: Number(r.referral_count),
      cashRefundCount: Number(refundByEvent.get(r.event_id)?.refund_count || 0),
      cashRefundCents: Number(refundByEvent.get(r.event_id)?.refund_cents || 0),
    }));
    // Fiestas cuyas entradas en efectivo se devolvieron todas: ya no salen
    // arriba (solo cuentan entradas válidas/usadas) pero hay que enseñarlas.
    for (const [eventId, r] of refundByEvent) {
      if (!items.some((i) => i.eventId === eventId)) {
        items.push({
          eventId,
          title: r.title,
          category: r.category,
          eventDate: r.event_date,
          eventTime: r.event_time,
          status: "cancelled",
          count: 0,
          cashCount: 0,
          referralCount: 0,
          cashRefundCount: Number(r.refund_count),
          cashRefundCents: Number(r.refund_cents),
        });
      }
    }
    res.json(items);
  } catch (err) {
    next(err);
  }
});

// GET /api/me/merchandise-rrpp-sales
// "Mis productos vendidos" para un RRPP — igual que /rrpp-sales pero
// para merchandising en vez de entradas, y solo lo suyo (a diferencia de
// GET /api/merchandise/rrpp-sales, que es la vista global de admin con
// TODOS los RRPP). Junta ventas de residencias y facultades juntas,
// agrupadas por producto.
meRouter.get("/merchandise-rrpp-sales", requireAuth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT
         merchandise.id AS merchandise_id, merchandise.name AS merchandise_name,
         COALESCE(residencias.name, facultades.name) AS org_name,
         CASE WHEN merchandise.residencia_id IS NOT NULL THEN 'residencia' ELSE 'facultad' END AS org_kind,
         COUNT(*) AS count
       FROM merchandise_purchases
       JOIN merchandise ON merchandise.id = merchandise_purchases.merchandise_id
       LEFT JOIN residencias ON residencias.id = merchandise.residencia_id
       LEFT JOIN facultades ON facultades.id = merchandise.facultad_id
       WHERE merchandise_purchases.sold_by_rrpp_id = $1
         AND merchandise_purchases.status IN ('valid', 'used')
       GROUP BY merchandise.id, merchandise.name, residencias.name, facultades.name, merchandise.residencia_id
       ORDER BY count DESC, merchandise.name ASC`,
      [req.user.id]
    );
    res.json(
      rows.map((r) => ({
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

// DELETE /api/me
// Elimina la cuenta del usuario autenticado (requisito de Google Play).
// Pide la contraseña como confirmación. No se borra la fila: las entradas,
// pedidos y compras de merchandising la referencian (y hay que conservarlos
// por obligaciones contables), así que se ANONIMIZA — email, nombre y
// nickname se sustituyen, la contraseña se invalida y se quitan todas sus
// asignaciones (validador, RRPP, residencia, facultad, discoteca).
// Admins y organizadores no pueden borrarse solos: tiene que hacerlo/
// reasignarlo un admin, para no dejar una discoteca o la plataforma sin gestor.
meRouter.delete("/", requireAuth, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { password } = req.body || {};
    if (!password) {
      return res.status(400).json({ error: "Escribe tu contraseña para confirmar." });
    }
    const { rows } = await client.query("SELECT id, role, password_hash, password_salt FROM users WHERE id = $1", [req.user.id]);
    const row = rows[0];
    if (!row || !verifyPassword(password, row.password_hash, row.password_salt)) {
      return res.status(401).json({ error: "Contraseña incorrecta." });
    }
    if (row.role === "admin" || row.role === "organizador") {
      return res.status(403).json({
        error: "Las cuentas de administrador y organizador no se pueden eliminar desde la app. Escríbenos y lo gestionamos.",
      });
    }

    const randomPassword = hashPassword(crypto.randomBytes(24).toString("hex"));
    await client.query("BEGIN");
    await client.query("DELETE FROM venue_validators WHERE validator_id = $1", [row.id]);
    await client.query("DELETE FROM event_rrpp WHERE rrpp_id = $1", [row.id]);
    await client.query("DELETE FROM merchandise_rrpp WHERE rrpp_id = $1", [row.id]);
    await client.query(
      `UPDATE users SET
         email = $2, name = 'Cuenta eliminada', nickname = NULL,
         password_hash = $3, password_salt = $4,
         reset_code_hash = NULL, reset_code_salt = NULL, reset_code_expires_at = NULL, reset_code_attempts = 0,
         role = 'comprador', residencia_id = NULL, facultad_id = NULL, organizer_venue_id = NULL,
         deleted_at = now()
       WHERE id = $1`,
      [row.id, `deleted-${row.id}@deleted.invalid`, randomPassword.hash, randomPassword.salt]
    );
    await client.query("COMMIT");
    res.json({ ok: true });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    next(err);
  } finally {
    client.release();
  }
});
