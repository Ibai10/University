import { Router } from "express";
import crypto from "node:crypto";
import { pool } from "../db.js";
import { requireAuth, requireRole, optionalAuth } from "../middleware/requireAuth.js";
import { sendTicketEmail } from "../email.js";
import { formatDateLabel } from "../dateFormat.js";
import { generateOrderCode } from "../redsys.js";
import { refundEvent, refundOrder } from "../refunds.js";
import { hasEventEnded, isValidTimeString } from "../eventTiming.js";
import {
  getPointsBalance,
  discountForPoints,
  recordPointsEarned,
  recordPointsRedeemed,
  POINTS_PER_EURO_DISCOUNT,
} from "../loyalty.js";

export const eventsRouter = Router();

// La foto viaja como data URI en base64 dentro del JSON (ver notas de
// diseño en el README). Ponemos un tope generoso pero razonable para que
// nadie mande un archivo enorme sin querer y se quede la base de datos
// hecha un lío — unos 4MB de texto en base64 equivalen a ~3MB de imagen.
const MAX_IMAGE_LENGTH = 4 * 1024 * 1024;

// "Vendida" incluye tanto las entradas válidas como las ya validadas en la
// puerta ('used') — validar una entrada no la deshace, sigue siendo una
// venta real y sigue ocupando aforo. Solo 'refunded' no cuenta como venta.
// (Antes esto solo contaba 'valid', así que en cuanto alguien validaba su
// entrada, desaparecía del conteo de vendidas y "liberaba" aforo que en
// realidad seguía ocupado — quedaba corregido aquí.)
export async function ticketStatsFor(eventId) {
  const { rows } = await pool.query(
    `SELECT
       COALESCE(SUM(quantity) FILTER (WHERE status IN ('valid', 'used')), 0) AS sold,
       COALESCE(SUM(quantity) FILTER (WHERE status = 'used'), 0) AS validated,
       COALESCE(SUM(quantity) FILTER (WHERE status IN ('valid', 'used') AND sold_by_rrpp_id IS NOT NULL), 0) AS sold_via_rrpp,
       COALESCE(SUM(quantity) FILTER (WHERE status IN ('valid', 'used') AND rrpp_sale_type = 'cash'), 0) AS sold_via_rrpp_cash,
       COALESCE(SUM(quantity) FILTER (WHERE status IN ('valid', 'used') AND rrpp_sale_type = 'referral'), 0) AS sold_via_rrpp_referral
     FROM tickets WHERE event_id = $1`,
    [eventId]
  );
  return {
    sold: Number(rows[0].sold),
    validated: Number(rows[0].validated),
    soldViaRrpp: Number(rows[0].sold_via_rrpp),
    soldViaRrppCash: Number(rows[0].sold_via_rrpp_cash),
    soldViaRrppReferral: Number(rows[0].sold_via_rrpp_referral),
  };
}

// Devuelve el conjunto de IDs de fiestas donde este usuario es RRPP —
// null si no es RRPP (así withAvailability sabe que no aplica, en vez de
// simplemente devolver un conjunto vacío que sería indistinguible de "es
// RRPP pero no tiene ninguna asignada").
async function getAssignedRrppEventIds(user) {
  if (!user || user.role !== "rrpp") return null;
  const { rows } = await pool.query("SELECT event_id FROM event_rrpp WHERE rrpp_id = $1", [user.id]);
  return new Set(rows.map((r) => r.event_id));
}

// Cada tipo de entrada de una fiesta, con sus propias estadísticas
// (vendidas/disponibles) calculadas por separado — el aforo y las ventas
// de un tipo nunca se mezclan con las de otro, cada uno tiene el suyo.
// Comisión por defecto (%) al crear una fiesta o un tipo de entrada si no se
// indica otra. El organizador puede elegir entre 0 y 20.
const DEFAULT_COMMISSION_PERCENT = 6;

async function ticketTypesWithStats(eventId) {
  const { rows: types } = await pool.query(
    "SELECT * FROM ticket_types WHERE event_id = $1 ORDER BY sort_order ASC, id ASC",
    [eventId]
  );
  const { rows: stats } = await pool.query(
    `SELECT ticket_type_id,
            COALESCE(SUM(quantity) FILTER (WHERE status IN ('valid', 'used')), 0) AS sold,
            COALESCE(SUM(quantity) FILTER (WHERE status = 'used'), 0) AS validated
     FROM tickets
     WHERE event_id = $1 AND ticket_type_id IS NOT NULL
     GROUP BY ticket_type_id`,
    [eventId]
  );
  const statsByType = new Map(stats.map((s) => [s.ticket_type_id, s]));
  return types.map((t) => {
    const s = statsByType.get(t.id);
    const sold = s ? Number(s.sold) : 0;
    return {
      ...t,
      sold,
      validated: s ? Number(s.validated) : 0,
      available: Math.max(0, t.capacity - sold),
    };
  });
}

async function withAvailability(event, assignedRrppEventIds = null) {
  const { sold, validated, soldViaRrpp, soldViaRrppCash, soldViaRrppReferral } = await ticketStatsFor(event.id);
  const { residencia_name, facultad_name, province_name, ticket_types, ...rest } = event;
  const residencia = event.residencia_id ? { id: event.residencia_id, name: residencia_name } : null;
  const facultad = event.facultad_id ? { id: event.facultad_id, name: facultad_name } : null;
  const province = event.province_id ? { id: event.province_id, name: province_name } : null;
  // ticket_types ya calculado (por ejemplo, justo tras crear la fiesta)
  // se reutiliza tal cual, envuelto igual que lo haría
  // ticketTypesWithStats — evita una consulta extra innecesaria.
  const ticketTypes = ticket_types
    ? ticket_types.map((t) => ({ ...t, sold: 0, validated: 0, available: t.capacity }))
    : await ticketTypesWithStats(event.id);
  return {
    ...rest,
    sold,
    validated,
    soldViaRrpp,
    soldViaRrppCash,
    soldViaRrppReferral,
    available: Math.max(0, event.capacity - sold),
    residencia,
    facultad,
    province,
    // Tipos de entrada de esta fiesta (Normal, VIP...), cada uno con su
    // propio precio, aforo, vendidas y disponibles — lo que antes vivía
    // suelto en el propio evento ahora es siempre a través de esta
    // lista; sold/available/price_cents/capacity a nivel de fiesta se
    // conservan como resumen para no romper nada que ya los lea así.
    ticketTypes,
    // Si quien pregunta es un RRPP, dice si ESTA fiesta en concreto es
    // una de las suyas — la app lo usa para decidir si mostrar el botón
    // de "Compra en efectivo" (antes se mostraba solo mirando el rol,
    // sin comprobar la asignación real, lo cual dejaba ver el botón en
    // fiestas donde luego el backend rechazaba la venta igualmente).
    isAssignedRrpp: assignedRrppEventIds ? assignedRrppEventIds.has(event.id) : false,
    // Calculado aquí (con la misma lógica de zona horaria que ya usa el
    // bloqueo de validación) para que la app no tenga que reimplementar
    // el salto de madrugada + Europe/Madrid por su cuenta — solo lee
    // este booleano.
    hasEnded: hasEventEnded(event),
  };
}

export function genCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let s = "";
  for (let i = 0; i < 8; i++) s += chars[crypto.randomInt(chars.length)];
  return s.slice(0, 4) + "-" + s.slice(4);
}

// Busca a un RRPP por nickname para atribuirle una venta normal (con
// tarjeta, no en efectivo) — el comprador escribe el nickname al pagar.
// Solo cuenta si esa cuenta es rrpp DE VERDAD y está asignada a ESTA
// FIESTA en concreto (event_rrpp) — un RRPP ya no vende de una discoteca
// entera, solo de las fiestas donde un organizador (o admin) lo haya
// asignado explícitamente. Mismo criterio que ya usa la venta en
// efectivo, para que no se le pueda atribuir una venta a cualquiera solo
// por saber su nickname.
export async function resolveRrppForEvent(rrppNickname, eventId) {
  const trimmed = String(rrppNickname || "").trim();
  if (!trimmed) return { rrppId: null, error: null };

  const userResult = await pool.query("SELECT id, role FROM users WHERE LOWER(nickname) = LOWER($1)", [trimmed]);
  const user = userResult.rows[0];
  if (!user || user.role !== "rrpp") {
    return { rrppId: null, error: "Ese nickname no corresponde a ninguna cuenta RRPP." };
  }

  const assignment = await pool.query("SELECT 1 FROM event_rrpp WHERE event_id = $1 AND rrpp_id = $2", [
    eventId,
    user.id,
  ]);
  if (assignment.rows.length === 0) {
    return { rrppId: null, error: "Ese RRPP no vende entradas de esta fiesta." };
  }

  return { rrppId: user.id, error: null };
}

// Confirma un pedido de pago 'pending' como pagado: crea las entradas (una
// fila por cada una, con su propio código), mueve los puntos de fidelidad
// (se canjean los usados, se ganan por lo pagado de verdad) y manda el
// email. La usan tanto el webhook de Redsys (routes/payments.js) como el
// caso especial de "el descuento cubre el total entero" en /:id/pay de
// aquí mismo — así solo hay un sitio con esta lógica, no dos copias que
// puedan desincronizarse.
export async function confirmPaidOrder(orderCode) {
  const orderResult = await pool.query("SELECT * FROM payment_orders WHERE order_code = $1", [orderCode]);
  const order = orderResult.rows[0];
  if (!order) {
    throw new Error("Pedido no encontrado.");
  }

  // Idempotencia: si ya se procesó (p. ej. Redsys reintentando la misma
  // notificación), no lo repetimos — devolvemos lo que ya existe.
  if (order.status === "paid") {
    const existingTickets = await pool.query("SELECT * FROM tickets WHERE order_id = $1", [orderCode]);
    return { order, tickets: existingTickets.rows };
  }
  if (order.status !== "pending") {
    return { order, tickets: [] };
  }

  const eventResult = await pool.query("SELECT * FROM events WHERE id = $1", [order.event_id]);
  const event = eventResult.rows[0];

  // Si la fiesta se canceló mientras el cliente pagaba, no se crean
  // entradas: se da el pedido por cobrado y se devuelve el dinero al momento.
  if (event.status === "cancelled") {
    await pool.query("UPDATE payment_orders SET status = 'paid', paid_at = now() WHERE id = $1", [order.id]);
    refundOrder(order.id).catch((err) => console.error("[refund] Error devolviendo pedido de fiesta cancelada:", err.message));
    return { order: { ...order, status: "paid" }, tickets: [] };
  }

  const ticketTypeResult = await pool.query("SELECT * FROM ticket_types WHERE id = $1", [order.ticket_type_id]);
  const ticketType = ticketTypeResult.rows[0];

  // Vuelve a comprobar el aforo AHORA — puede haber pasado tiempo desde
  // que se inició el pago y alguien más podría haber agotado las entradas
  // de este tipo mientras tanto.
  const soldResult = await pool.query(
    "SELECT COALESCE(SUM(quantity), 0) AS sold FROM tickets WHERE ticket_type_id = $1 AND status IN ('valid', 'used')",
    [ticketType.id]
  );
  const available = ticketType.capacity - Number(soldResult.rows[0].sold);
  if (order.quantity > available) {
    await pool.query("UPDATE payment_orders SET status = 'failed', redsys_response = $1 WHERE id = $2", [
      "sin_aforo_al_confirmar",
      order.id,
    ]);
    throw new Error("Ya no queda aforo disponible para este pedido.");
  }

  const tickets = [];
  for (let i = 0; i < order.quantity; i++) {
    let code = genCode();
    while ((await pool.query("SELECT id FROM tickets WHERE code = $1", [code])).rows.length > 0) {
      code = genCode();
    }
    const unitPrice = Math.round(order.amount_cents / order.quantity);
    const ticketResult = await pool.query(
      `INSERT INTO tickets (event_id, ticket_type_id, buyer_id, quantity, unit_price_cents, total_cents, code, order_id, sold_by_rrpp_id, rrpp_sale_type)
       VALUES ($1, $2, $3, 1, $4, $4, $5, $6, $7, $8)
       RETURNING *`,
      [event.id, ticketType.id, order.buyer_id, unitPrice, code, order.order_code, order.sold_by_rrpp_id, order.sold_by_rrpp_id ? "referral" : null]
    );
    tickets.push({ ...ticketResult.rows[0], ticket_type_name: ticketType.name, valid_from: ticketType.valid_from, valid_until: ticketType.valid_until });
  }

  await pool.query("UPDATE payment_orders SET status = 'paid', paid_at = now() WHERE id = $1", [order.id]);

  if (order.points_redeemed > 0) {
    await recordPointsRedeemed(order.buyer_id, order.points_redeemed, order.order_code);
  }
  await recordPointsEarned(order.buyer_id, order.amount_cents, order.order_code);

  const buyer = await pool.query("SELECT email, name FROM users WHERE id = $1", [order.buyer_id]);
  sendTicketEmail({
    to: buyer.rows[0].email,
    buyerName: buyer.rows[0].name,
    tickets,
    event: { ...event, dateLabel: formatDateLabel(event.event_date, event.event_time) },
  }).catch((err) => console.error("[email] Error inesperado enviando la entrada:", err.message));

  return { order, tickets };
}

// GET /api/events?category=Graduaciones&q=oviedo
// Lista pública de fiestas publicadas, con disponibilidad calculada al
// vuelo. Sigue siendo pública (no exige sesión) pero usa optionalAuth
// para saber, SI hay alguien identificado, a qué residencia pertenece —
// así puede enseñarle también las fiestas exclusivas de esa residencia,
// que nadie más ve en este mismo listado.
eventsRouter.get("/", optionalAuth, async (req, res, next) => {
  try {
    // Un organizador solo ve, incluso en "Explorar", las fiestas de SU
    // discoteca asignada — no las de las demás. Es la misma idea que ya
    // aplicamos a "Mis fiestas" y a cancelar/borrar/validar, que se nos
    // había quedado sin aplicar aquí. Sin discoteca asignada todavía, no
    // ve ninguna (hasta que un admin le asigne una).
    if (req.user?.role === "organizador") {
      if (!req.user.organizerVenueId) {
        return res.json([]);
      }
      const venueResult = await pool.query("SELECT name FROM venues WHERE id = $1", [req.user.organizerVenueId]);
      const venueName = venueResult.rows[0]?.name;
      if (!venueName) return res.json([]);

      const { rows } = await pool.query(
        `SELECT events.*, residencias.name AS residencia_name, facultades.name AS facultad_name, provinces.name AS province_name
         FROM events
         LEFT JOIN residencias ON residencias.id = events.residencia_id
         LEFT JOIN facultades ON facultades.id = events.facultad_id
         LEFT JOIN provinces ON provinces.id = events.province_id
         WHERE events.status = 'published' AND events.category = $1
         ORDER BY events.event_date ASC, events.event_time ASC`,
        [venueName]
      );
      const withStats = await Promise.all(rows.map((row) => withAvailability(row)));
      return res.json(withStats);
    }

    // Igual que el organizador, pero un validador puede estar asignado a
    // VARIAS discotecas a la vez (venue_validators es muchos-a-muchos) —
    // ve las fiestas de todas las suyas, ninguna del resto. Sin ninguna
    // discoteca asignada todavía, no ve nada.
    if (req.user?.role === "validador") {
      const venueNamesResult = await pool.query(
        `SELECT venues.name
         FROM venue_validators
         JOIN venues ON venues.id = venue_validators.venue_id
         WHERE venue_validators.validator_id = $1`,
        [req.user.id]
      );
      const venueNames = venueNamesResult.rows.map((r) => r.name);
      if (venueNames.length === 0) {
        return res.json([]);
      }

      const { rows } = await pool.query(
        `SELECT events.*, residencias.name AS residencia_name, facultades.name AS facultad_name, provinces.name AS province_name
         FROM events
         LEFT JOIN residencias ON residencias.id = events.residencia_id
         LEFT JOIN facultades ON facultades.id = events.facultad_id
         LEFT JOIN provinces ON provinces.id = events.province_id
         WHERE events.status = 'published' AND events.category = ANY($1)
         ORDER BY events.event_date ASC, events.event_time ASC`,
        [venueNames]
      );
      const withStats = await Promise.all(rows.map((row) => withAvailability(row)));
      return res.json(withStats);
    }

    const { category, q, province_id } = req.query;
    let sql = `
      SELECT events.*, residencias.name AS residencia_name, facultades.name AS facultad_name, provinces.name AS province_name
      FROM events
      LEFT JOIN residencias ON residencias.id = events.residencia_id
         LEFT JOIN facultades ON facultades.id = events.facultad_id
         LEFT JOIN provinces ON provinces.id = events.province_id
      WHERE events.status = 'published'
    `;
    const params = [];

    // Un admin ve todo, sea de la residencia o facultad que sea (igual
    // que ya hacía el detalle de una fiesta individual — aquí se me
    // había olvidado). Para cualquier otro: una fiesta pública (sin
    // residencia NI facultad) siempre se ve; una exclusiva de
    // residencia o de facultad solo se ve si perteneces a esa en
    // concreto — cada exclusividad se comprueba por separado, no hace
    // falta pertenecer a las dos si la fiesta solo exige una.
    if (req.user?.role === "admin") {
      // sin filtro
    } else {
      const conditions = ["(events.residencia_id IS NULL AND events.facultad_id IS NULL)"];
      if (req.user?.residenciaId) {
        params.push(req.user.residenciaId);
        conditions.push(`events.residencia_id = $${params.length}`);
      }
      if (req.user?.facultadId) {
        params.push(req.user.facultadId);
        conditions.push(`events.facultad_id = $${params.length}`);
      }
      sql += ` AND (${conditions.join(" OR ")})`;
    }

    if (category && category !== "Todas") {
      params.push(category);
      sql += ` AND events.category = $${params.length}`;
    }
    // Filtro por provincia — si no se manda, se ven fiestas de todas las
    // provincias, exactamente como hasta ahora (no filtra nada).
    if (province_id) {
      params.push(province_id);
      sql += ` AND events.province_id = $${params.length}`;
    }
    if (q) {
      params.push(`%${q}%`, `%${q}%`);
      sql += ` AND (events.title ILIKE $${params.length - 1} OR events.location ILIKE $${params.length})`;
    }
    sql += " ORDER BY events.event_date ASC, events.event_time ASC";

    const { rows } = await pool.query(sql, params);
    const assignedRrppEventIds = await getAssignedRrppEventIds(req.user);
    const withStats = await Promise.all(rows.map((row) => withAvailability(row, assignedRrppEventIds)));
    res.json(withStats);
  } catch (err) {
    next(err);
  }
});

// GET /api/events/mine
// Fiestas publicadas por el organizador autenticado, con ventas e ingresos.
// Va ANTES de /:id para que "mine" no se interprete como un id.
// GET /api/events/mine
// Para un organizador, esto ya NO es "las fiestas que yo he creado" — es
// "las fiestas de la discoteca a la que estoy asignado", las haya creado
// quien las haya creado. Es justo lo que separa "ver lo mío" de "ver lo
// de mi discoteca". Un admin sigue viendo aquí las que ha creado él
// mismo (para eso ya tiene acceso a todo lo demás desde otros sitios).
eventsRouter.get("/mine", requireAuth, async (req, res, next) => {
  try {
    let sql;
    let params;

    if (req.user.role === "organizador") {
      if (!req.user.organizerVenueId) {
        // Sin discoteca asignada todavía — no tiene "sus fiestas" hasta
        // que un admin le asigne una.
        return res.json([]);
      }
      const venueResult = await pool.query("SELECT name FROM venues WHERE id = $1", [req.user.organizerVenueId]);
      const venueName = venueResult.rows[0]?.name;
      if (!venueName) return res.json([]);

      sql = `SELECT events.*, residencias.name AS residencia_name, facultades.name AS facultad_name, provinces.name AS province_name
             FROM events
             LEFT JOIN residencias ON residencias.id = events.residencia_id
         LEFT JOIN facultades ON facultades.id = events.facultad_id
         LEFT JOIN provinces ON provinces.id = events.province_id
             WHERE events.category = $1 AND events.archived_at IS NULL
             ORDER BY events.created_at DESC`;
      params = [venueName];
    } else {
      sql = `SELECT events.*, residencias.name AS residencia_name, facultades.name AS facultad_name, provinces.name AS province_name
             FROM events
             LEFT JOIN residencias ON residencias.id = events.residencia_id
         LEFT JOIN facultades ON facultades.id = events.facultad_id
         LEFT JOIN provinces ON provinces.id = events.province_id
             WHERE events.organizer_id = $1 AND events.archived_at IS NULL
             ORDER BY events.created_at DESC`;
      params = [req.user.id];
    }

    const { rows } = await pool.query(sql, params);
    const withStats = await Promise.all(rows.map((row) => withAvailability(row)));
    res.json(withStats);
  } catch (err) {
    next(err);
  }
});

// GET /api/events/others
// Solo para un admin: todas las fiestas de TODOS los demás organizadores
// (no las suyas propias, esas ya están en /mine) — con las mismas
// estadísticas de gestión (vendidas, validadas, ingresos) que ve
// cualquier organizador de las suyas. Pensado para que un admin pueda
// echar un vistazo general sin tener que entrar cuenta por cuenta.
eventsRouter.get("/others", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT events.*, residencias.name AS residencia_name, facultades.name AS facultad_name, provinces.name AS province_name,
              users.name AS organizer_name, users.nickname AS organizer_nickname
       FROM events
       LEFT JOIN residencias ON residencias.id = events.residencia_id
         LEFT JOIN facultades ON facultades.id = events.facultad_id
         LEFT JOIN provinces ON provinces.id = events.province_id
       LEFT JOIN users ON users.id = events.organizer_id
       WHERE events.organizer_id != $1 AND events.archived_at IS NULL
       ORDER BY events.created_at DESC`,
      [req.user.id]
    );
    const withStats = await Promise.all(
      rows.map(async (row) => {
        const { organizer_name, organizer_nickname, ...rest } = row;
        const event = await withAvailability(rest);
        return { ...event, organizerName: organizer_name, organizerNickname: organizer_nickname };
      })
    );
    res.json(withStats);
  } catch (err) {
    next(err);
  }
});

// GET /api/events/:id
eventsRouter.get("/:id", optionalAuth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT events.*, residencias.name AS residencia_name, facultades.name AS facultad_name, provinces.name AS province_name
       FROM events
       LEFT JOIN residencias ON residencias.id = events.residencia_id
         LEFT JOIN facultades ON facultades.id = events.facultad_id
         LEFT JOIN provinces ON provinces.id = events.province_id
       WHERE events.id = $1`,
      [req.params.id]
    );
    const event = rows[0];
    if (!event) return res.status(404).json({ error: "Evento no encontrado." });

    // Si es exclusiva de una residencia y/o de una facultad, solo la ve
    // quien pertenezca a AL MENOS UNA de las que tenga puestas (o un
    // admin, que ve todo) — mismo criterio OR que ya usa el listado de
    // Explorar.
    if (!req.user || req.user.role !== "admin") {
      const needsResidencia = !!event.residencia_id;
      const needsFacultad = !!event.facultad_id;
      const matchesResidencia = needsResidencia && event.residencia_id === req.user?.residenciaId;
      const matchesFacultad = needsFacultad && event.facultad_id === req.user?.facultadId;
      const isExclusive = needsResidencia || needsFacultad;
      if (isExclusive && !matchesResidencia && !matchesFacultad) {
        return res.status(404).json({ error: "Evento no encontrado." });
      }
    }

    res.json(await withAvailability(event, await getAssignedRrppEventIds(req.user)));
  } catch (err) {
    next(err);
  }
});

// POST /api/events
// Crea una fiesta. Solo organizador o admin — un comprador normal no
// puede publicar (esto es justo lo que separa el rol "organizador").
// Un organizador SOLO puede publicar para SU discoteca asignada — ni
// siquiera si el body pide otra distinta, aquí se ignora y se fuerza la
// suya (el selector de la app ya ni se lo deja elegir, pero esto es la
// comprobación de verdad, por si alguien se salta la app).
eventsRouter.post("/", requireAuth, requireRole("organizador", "admin"), async (req, res, next) => {
  try {
    const { title, description, event_date, event_time, end_time, price, capacity, image, residencia_id, facultad_id } =
      req.body || {};
    let { category } = req.body || {};
    const limitOnePerBuyer = req.body?.limit_one_per_buyer === true;

    if (req.user.role === "organizador") {
      if (!req.user.organizerVenueId) {
        return res.status(403).json({
          error: "Tu cuenta de organizador no tiene ninguna discoteca asignada todavía. Pide a un admin que te asigne una.",
        });
      }
      const venueResult = await pool.query("SELECT name FROM venues WHERE id = $1", [req.user.organizerVenueId]);
      if (!venueResult.rows[0]) {
        return res.status(403).json({ error: "La discoteca asignada a tu cuenta ya no existe. Pide a un admin que te asigne otra." });
      }
      category = venueResult.rows[0].name;
    }

    if (!title || !event_date || !event_time) {
      return res.status(400).json({ error: "title, event_date y event_time son obligatorios." });
    }
    if (!end_time || !/^\d{2}:\d{2}$/.test(end_time)) {
      return res.status(400).json({ error: "end_time (la hora de fin) es obligatoria, con formato HH:MM." });
    }
    if (end_time === event_time) {
      return res.status(400).json({ error: "La hora de fin no puede ser igual a la de inicio." });
    }
    const venueName = String(category || "").trim();
    if (!venueName) {
      return res.status(400).json({ error: "category (el nombre de la discoteca) es obligatorio." });
    }

    // La provincia y la dirección ya NO se piden aquí — se copian de la
    // propia discoteca (las asigna un admin al crearla, ver POST
    // /api/venues). Si la discoteca todavía no las tiene puestas (puede
    // pasar con una creada antes de esta función), no se puede publicar
    // hasta que un admin las complete.
    const venueDetails = await pool.query(
      "SELECT id, address, province_id, default_image_base64 FROM venues WHERE LOWER(name) = LOWER($1)",
      [venueName]
    );
    if (!venueDetails.rows[0]) {
      return res.status(400).json({ error: "Esa discoteca no existe. Pide a un admin que la cree primero." });
    }
    if (!venueDetails.rows[0].address || !venueDetails.rows[0].province_id) {
      return res.status(400).json({
        error: `"${venueName}" todavía no tiene provincia y dirección asignadas. Pide a un admin que las complete antes de publicar.`,
      });
    }
    const location = venueDetails.rows[0].address;
    const provinceId = venueDetails.rows[0].province_id;
    const provinceResult = await pool.query("SELECT id, name FROM provinces WHERE id = $1", [provinceId]);

    const basePriceCents = Math.round(Number(price) * 100);
    const cap = Number(capacity);
    if (!Number.isFinite(basePriceCents) || basePriceCents < 0) {
      return res.status(400).json({ error: "price debe ser un número mayor o igual a 0." });
    }
    if (!Number.isInteger(cap) || cap <= 0) {
      return res.status(400).json({ error: "capacity debe ser un entero mayor que 0." });
    }
    if (image && (typeof image !== "string" || image.length > MAX_IMAGE_LENGTH)) {
      return res.status(400).json({ error: "La imagen es demasiado grande o no es válida." });
    }
    // Si el organizador no ha elegido su propia foto para esta fiesta, se
    // usa la foto por defecto de la discoteca (si tiene una puesta) —
    // pero siempre puede sobrescribirla mandando la suya en "image".
    const finalImage = image || venueDetails.rows[0].default_image_base64 || null;

    // El precio que pone el organizador es el BASE — la comisión (0% a
    // 20%) se suma encima para dar el precio final, que es el que de
    // verdad se le cobra al comprador. price_cents (el campo que usa
    // todo el resto del sistema: cobro, ingresos, Redsys) es siempre ese
    // precio final ya con la comisión aplicada.
    const commissionPercent = req.body?.commission_percent === undefined ? DEFAULT_COMMISSION_PERCENT : Number(req.body.commission_percent);
    if (!Number.isFinite(commissionPercent) || commissionPercent < 0 || commissionPercent > 20) {
      return res.status(400).json({ error: "commission_percent debe ser un número entre 0 y 20." });
    }
    const priceCents = Math.round(basePriceCents * (1 + commissionPercent / 100));

    let residenciaId = null;
    let residenciaName = null;
    if (residencia_id) {
      if (req.user.role !== "admin") {
        return res.status(403).json({ error: "Solo un admin puede marcar una fiesta como exclusiva de una residencia." });
      }
      const residenciaCheck = await pool.query("SELECT id, name FROM residencias WHERE id = $1", [residencia_id]);
      if (!residenciaCheck.rows[0]) {
        return res.status(400).json({ error: "Esa residencia no existe." });
      }
      residenciaId = residenciaCheck.rows[0].id;
      residenciaName = residenciaCheck.rows[0].name;
    }

    let facultadId = null;
    let facultadName = null;
    if (facultad_id) {
      if (req.user.role !== "admin") {
        return res.status(403).json({ error: "Solo un admin puede marcar una fiesta como exclusiva de una facultad." });
      }
      const facultadCheck = await pool.query("SELECT id, name FROM facultades WHERE id = $1", [facultad_id]);
      if (!facultadCheck.rows[0]) {
        return res.status(400).json({ error: "Esa facultad no existe." });
      }
      facultadId = facultadCheck.rows[0].id;
      facultadName = facultadCheck.rows[0].name;
    }

    const { rows } = await pool.query(
      `INSERT INTO events (organizer_id, title, category, description, location, event_date, event_time, end_time, price_cents, base_price_cents, commission_percent, capacity, image_base64, residencia_id, facultad_id, limit_one_per_buyer, province_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
       RETURNING *`,
      [req.user.id, title, venueName, description || "", location, event_date, event_time, end_time, priceCents, basePriceCents, commissionPercent, cap, finalImage, residenciaId, facultadId, limitOnePerBuyer, provinceResult.rows[0].id]
    );

    // Toda fiesta se crea SIEMPRE con un tipo "Normal", con el precio y
    // el aforo que se acaban de pedir en este mismo formulario — así el
    // formulario de publicar no cambia de raíz, y desde el primer
    // momento hay algo que vender. Se pueden añadir más tipos después
    // (POST /api/events/:id/ticket-types).
    const normalTypeResult = await pool.query(
      `INSERT INTO ticket_types (event_id, name, price_cents, base_price_cents, commission_percent, capacity, sort_order)
       VALUES ($1, 'Normal', $2, $3, $4, $5, 0)
       RETURNING *`,
      [rows[0].id, priceCents, basePriceCents, commissionPercent, cap]
    );

    res.status(201).json(
      await withAvailability({
        ...rows[0],
        residencia_name: residenciaName,
        facultad_name: facultadName,
        province_name: provinceResult.rows[0].name,
        ticket_types: normalTypeResult.rows,
      })
    );
  } catch (err) {
    next(err);
  }
});

// POST /api/events/:id/purchase
// Compra entradas. Comprueba aforo real en el momento de la compra para
// evitar sobreventa (dos compras a la vez no pueden dejar el aforo en
// negativo). IMPORTANTE: crea UNA fila por cada entrada (cada una con su
// propio código y su propio QR) en vez de una sola fila con quantity=N —
// así cada persona del grupo se valida por separado en la puerta, y no
// pasa que al escanear la entrada de uno se marquen como usadas las de
// los demás.
// El rol 'validador' no puede comprar — su cuenta existe solo para
// escanear entradas en la puerta, no como cliente.
eventsRouter.post("/:id/purchase", requireAuth, requireRole("comprador", "organizador", "rrpp", "admin"), async (req, res, next) => {
  try {
    const { rows: eventRows } = await pool.query(
      "SELECT * FROM events WHERE id = $1 AND status = 'published'",
      [req.params.id]
    );
    const event = eventRows[0];
    if (!event) return res.status(404).json({ error: "Evento no encontrado." });
    if (hasEventEnded(event)) {
      return res.status(409).json({ error: "Este evento ya ha terminado — ya no se pueden comprar entradas.", eventEnded: true });
    }

    const quantity = Number(req.body?.quantity);
    if (!Number.isInteger(quantity) || quantity <= 0) {
      return res.status(400).json({ error: "quantity debe ser un entero mayor que 0." });
    }
    if (event.limit_one_per_buyer && quantity > 1) {
      return res.status(400).json({ error: "Esta fiesta solo permite comprar 1 entrada por persona." });
    }

    // El tipo de entrada (Normal, VIP...) es obligatorio — toda fiesta
    // tiene al menos el tipo "Normal" desde que se crea, así que no hay
    // caso en que no se pueda pedir uno.
    const ticketTypeResult = await pool.query("SELECT * FROM ticket_types WHERE id = $1 AND event_id = $2", [
      req.body?.ticket_type_id,
      event.id,
    ]);
    const ticketType = ticketTypeResult.rows[0];
    if (!ticketType) {
      return res.status(400).json({ error: "ticket_type_id no corresponde a ningún tipo de entrada de esta fiesta." });
    }

    const soldResult = await pool.query(
      "SELECT COALESCE(SUM(quantity), 0) AS sold FROM tickets WHERE ticket_type_id = $1 AND status IN ('valid', 'used')",
      [ticketType.id]
    );
    const available = ticketType.capacity - Number(soldResult.rows[0].sold);
    if (quantity > available) {
      return res.status(409).json({ error: `Solo quedan ${available} entradas de "${ticketType.name}" disponibles.` });
    }

    // Nickname opcional del RRPP a quien atribuir la venta — si viene, se
    // valida de verdad (que exista, que sea rrpp, y que venda de esta
    // discoteca) antes de seguir, para no dejar pasar un typo en silencio
    // y que el RRPP se quede sin su venta sin que nadie se entere.
    let soldByRrppId = null;
    if (req.body?.rrpp_code) {
      const resolved = await resolveRrppForEvent(req.body.rrpp_code, event.id);
      if (resolved.error) {
        return res.status(400).json({ error: resolved.error });
      }
      soldByRrppId = resolved.rrppId;
    }

    async function uniqueCode() {
      let code = genCode();
      while ((await pool.query("SELECT id FROM tickets WHERE code = $1", [code])).rows.length > 0) {
        code = genCode();
      }
      return code;
    }

    const orderId = crypto.randomUUID();
    const tickets = [];
    for (let i = 0; i < quantity; i++) {
      const code = await uniqueCode();
      const { rows } = await pool.query(
        `INSERT INTO tickets (event_id, ticket_type_id, buyer_id, quantity, unit_price_cents, total_cents, code, order_id, sold_by_rrpp_id, rrpp_sale_type)
         VALUES ($1, $2, $3, 1, $4, $4, $5, $6, $7, $8)
         RETURNING *`,
        [event.id, ticketType.id, req.user.id, ticketType.price_cents, code, orderId, soldByRrppId, soldByRrppId ? "referral" : null]
      );
      tickets.push({ ...rows[0], ticket_type_name: ticketType.name, valid_from: ticketType.valid_from, valid_until: ticketType.valid_until });
    }

    // El email se envía después de confirmar la compra, y un fallo aquí no
    // debe tumbar la respuesta — las entradas ya están guardadas de todas
    // formas. No lo esperamos (await) para no retrasar la respuesta al
    // comprador por si el envío tarda.
    sendTicketEmail({
      to: req.user.email,
      buyerName: req.user.name,
      tickets,
      event: { ...event, dateLabel: formatDateLabel(event.event_date, event.event_time) },
    }).catch((err) => console.error("[email] Error inesperado enviando la entrada:", err.message));

    res.status(201).json({ orderId, tickets });
  } catch (err) {
    next(err);
  }
});

// POST /api/events/:id/cash-sale
// Un RRPP (o admin) vende entradas en efectivo a otras personas, ya
// elegidas por nombre/nickname en la app. Cada persona seleccionada
// recibe SU PROPIA entrada (su propio código, su propio email, aparece
// en su propio "Mis entradas") — exactamente como si la hubiera comprado
// ella misma por la pasarela de pago, pero sin que se cobre nada por la
// plataforma: el dinero lo cobra el RRPP en persona, fuera de la app.
// A propósito NO se ganan puntos de fidelidad aquí — no hay ningún pago
// real verificable por la plataforma del que calcularlos.
// Un RRPP solo puede vender entradas de las discotecas donde un
// organizador (o admin) lo haya añadido explícitamente — igual que un
// validador solo puede escanear en las suyas. Un admin no tiene esta
// restricción.
eventsRouter.post("/:id/cash-sale", requireAuth, requireRole("rrpp", "admin"), async (req, res, next) => {
  try {
    const { rows: eventRows } = await pool.query(
      "SELECT * FROM events WHERE id = $1 AND status = 'published'",
      [req.params.id]
    );
    const event = eventRows[0];
    if (!event) return res.status(404).json({ error: "Evento no encontrado." });
    if (hasEventEnded(event)) {
      return res.status(409).json({ error: "Este evento ya ha terminado — ya no se pueden vender entradas.", eventEnded: true });
    }

    if (req.user.role === "rrpp") {
      const assignment = await pool.query("SELECT 1 FROM event_rrpp WHERE event_id = $1 AND rrpp_id = $2", [
        event.id,
        req.user.id,
      ]);
      if (assignment.rows.length === 0) {
        return res.status(403).json({ error: "No puedes vender entradas en efectivo de esta fiesta." });
      }
    }

    const buyerIds = Array.isArray(req.body?.buyer_ids)
      ? [...new Set(req.body.buyer_ids.map(Number).filter((id) => Number.isInteger(id) && id > 0))]
      : [];
    if (buyerIds.length === 0) {
      return res.status(400).json({ error: "Selecciona al menos una persona." });
    }

    const ticketTypeResult = await pool.query("SELECT * FROM ticket_types WHERE id = $1 AND event_id = $2", [
      req.body?.ticket_type_id,
      event.id,
    ]);
    const ticketType = ticketTypeResult.rows[0];
    if (!ticketType) {
      return res.status(400).json({ error: "ticket_type_id no corresponde a ningún tipo de entrada de esta fiesta." });
    }

    const soldResult = await pool.query(
      "SELECT COALESCE(SUM(quantity), 0) AS sold FROM tickets WHERE ticket_type_id = $1 AND status IN ('valid', 'used')",
      [ticketType.id]
    );
    const available = ticketType.capacity - Number(soldResult.rows[0].sold);
    if (buyerIds.length > available) {
      return res.status(409).json({ error: `Solo quedan ${available} entradas de "${ticketType.name}" disponibles.` });
    }

    const buyersResult = await pool.query("SELECT id, email, name FROM users WHERE id = ANY($1)", [buyerIds]);
    if (buyersResult.rows.length !== buyerIds.length) {
      return res.status(400).json({ error: "Alguna de las personas seleccionadas ya no existe." });
    }
    const buyersById = new Map(buyersResult.rows.map((u) => [u.id, u]));

    async function uniqueCode() {
      let code = genCode();
      while ((await pool.query("SELECT id FROM tickets WHERE code = $1", [code])).rows.length > 0) {
        code = genCode();
      }
      return code;
    }

    const orderId = crypto.randomUUID();
    const dateLabel = formatDateLabel(event.event_date, event.event_time);
    const created = [];

    for (const buyerId of buyerIds) {
      const code = await uniqueCode();
      const { rows } = await pool.query(
        `INSERT INTO tickets (event_id, ticket_type_id, buyer_id, quantity, unit_price_cents, total_cents, code, order_id, sold_by_rrpp_id, rrpp_sale_type)
         VALUES ($1, $2, $3, 1, $4, $4, $5, $6, $7, 'cash')
         RETURNING *`,
        [event.id, ticketType.id, buyerId, ticketType.price_cents, code, orderId, req.user.id]
      );
      const ticket = { ...rows[0], ticket_type_name: ticketType.name, valid_from: ticketType.valid_from, valid_until: ticketType.valid_until };
      created.push(ticket);

      const buyer = buyersById.get(buyerId);
      // Cada persona recibe SU PROPIO email con SU PROPIA entrada — no un
      // único correo compartido, porque son personas distintas, a
      // diferencia de "comprar 3 para mí mismo".
      sendTicketEmail({
        to: buyer.email,
        buyerName: buyer.name,
        tickets: [ticket],
        event: { ...event, dateLabel },
      }).catch((err) => console.error("[email] Error inesperado enviando la entrada (venta en efectivo):", err.message));
    }

    res.status(201).json({
      orderId,
      tickets: created.map((t) => ({ ...t, buyerName: buyersById.get(t.buyer_id)?.name })),
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/events/:id/pay
// Inicia un pago DE VERDAD con Redsys — a diferencia de /purchase (que
// crea la entrada al momento, pensado para pruebas), aquí NO se crea
// ninguna entrada todavía: solo se registra el pedido como 'pending' y se
// devuelve la URL que la app debe abrir en el navegador del móvil para
// que la persona pague en la página del banco. Las entradas se crean más
// tarde, cuando llega la confirmación de Redsys en POST /api/payments/notify.
//
// Admite canjear puntos de fidelidad para descontar del precio
// (points_to_redeem). Si el descuento cubre el total entero, no hace
// falta pasar por Redsys — se confirma al momento, como una compra
// gratuita de verdad (no tendría sentido mandar un cobro de 0€ al banco).
eventsRouter.post(
  "/:id/pay",
  requireAuth,
  requireRole("comprador", "organizador", "rrpp", "admin"),
  async (req, res, next) => {
    try {
      const { rows: eventRows } = await pool.query(
        "SELECT * FROM events WHERE id = $1 AND status = 'published'",
        [req.params.id]
      );
      const event = eventRows[0];
      if (!event) return res.status(404).json({ error: "Evento no encontrado." });
      if (hasEventEnded(event)) {
        return res.status(409).json({ error: "Este evento ya ha terminado — ya no se pueden comprar entradas.", eventEnded: true });
      }

      const quantity = Number(req.body?.quantity);
      if (!Number.isInteger(quantity) || quantity <= 0) {
        return res.status(400).json({ error: "quantity debe ser un entero mayor que 0." });
      }
      if (event.limit_one_per_buyer && quantity > 1) {
        return res.status(400).json({ error: "Esta fiesta solo permite comprar 1 entrada por persona." });
      }

      const ticketTypeResult = await pool.query("SELECT * FROM ticket_types WHERE id = $1 AND event_id = $2", [
        req.body?.ticket_type_id,
        event.id,
      ]);
      const ticketType = ticketTypeResult.rows[0];
      if (!ticketType) {
        return res.status(400).json({ error: "ticket_type_id no corresponde a ningún tipo de entrada de esta fiesta." });
      }

      const soldResult = await pool.query(
        "SELECT COALESCE(SUM(quantity), 0) AS sold FROM tickets WHERE ticket_type_id = $1 AND status IN ('valid', 'used')",
        [ticketType.id]
      );
      const available = ticketType.capacity - Number(soldResult.rows[0].sold);
      if (quantity > available) {
        return res.status(409).json({ error: `Solo quedan ${available} entradas de "${ticketType.name}" disponibles.` });
      }

      // Nickname opcional del RRPP a quien atribuir la venta — se valida
      // ya aquí, al iniciar el pago, para que el comprador vea el error
      // al momento si se equivocó, no después de haber pagado.
      let soldByRrppId = null;
      if (req.body?.rrpp_code) {
        const resolved = await resolveRrppForEvent(req.body.rrpp_code, event.id);
        if (resolved.error) {
          return res.status(400).json({ error: resolved.error });
        }
        soldByRrppId = resolved.rrppId;
      }

      const rawFullAmount = ticketType.price_cents * quantity;
      // No tiene sentido canjear más puntos de los que hacen falta para
      // cubrir el precio entero (redondeado a euros, que es como se
      // descuenta) — así "pointsUsed" siempre corresponde exactamente al
      // descuento aplicado, sin casos raros de redondeo.
      const maxAffordablePoints = Math.floor(rawFullAmount / 100) * POINTS_PER_EURO_DISCOUNT;

      const pointsRequested = Number(req.body?.points_to_redeem) || 0;
      let pointsUsed = 0;
      let discountCents = 0;
      if (pointsRequested > 0) {
        const balance = await getPointsBalance(req.user.id);
        if (pointsRequested > balance) {
          return res.status(400).json({ error: `No tienes suficientes puntos (tienes ${balance}).` });
        }
        const discount = discountForPoints(Math.min(pointsRequested, balance, maxAffordablePoints));
        pointsUsed = discount.pointsUsed;
        discountCents = discount.discountCents;
      }

      const amountCents = rawFullAmount - discountCents;

      let orderCode = generateOrderCode();
      while (
        (await pool.query("SELECT id FROM payment_orders WHERE order_code = $1", [orderCode])).rows.length > 0
      ) {
        orderCode = generateOrderCode();
      }

      await pool.query(
        `INSERT INTO payment_orders (order_code, event_id, ticket_type_id, buyer_id, quantity, amount_cents, points_redeemed, discount_cents, sold_by_rrpp_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [orderCode, event.id, ticketType.id, req.user.id, quantity, amountCents, pointsUsed, discountCents, soldByRrppId]
      );

      // El descuento cubre el total entero: nada que cobrar de verdad, así
      // que confirmamos al momento en vez de mandar un cobro de 0€ al banco.
      if (amountCents === 0) {
        const confirmed = await confirmPaidOrder(orderCode);
        return res.status(201).json({ orderCode, paid: true, tickets: confirmed.tickets });
      }

      const publicUrl = process.env.PUBLIC_APP_URL || "http://localhost:3001";
      res.status(201).json({
        orderCode,
        paid: false,
        // La app abre esto en el navegador del móvil, no dentro de la app
        // — Redsys tiene que mostrar la página del banco de verdad.
        paymentUrl: `${publicUrl}/api/payments/${orderCode}/form`,
      });
    } catch (err) {
      next(err);
    }
  }
);

// ¿Puede este usuario gestionar (cancelar/borrar) esta fiesta? Un admin,
// siempre. Un organizador, si la fiesta es de SU discoteca asignada — ya
// no hace falta que él mismo la creara, cualquier fiesta de su discoteca
// cuenta como "suya" para gestionarla.
async function canManageEvent(req, event) {
  if (req.user.role === "admin") return true;
  if (req.user.role !== "organizador" || !req.user.organizerVenueId) return false;

  const venueResult = await pool.query("SELECT name FROM venues WHERE id = $1", [req.user.organizerVenueId]);
  const venueName = venueResult.rows[0]?.name;
  return !!venueName && venueName === event.category;
}

// GET /api/events/:id/ticket-types
// Los tipos de entrada de esta fiesta (Normal, VIP...), cada uno con su
// precio, aforo, vendidas y disponibles — pública, la usa tanto el
// detalle de una fiesta (para elegir qué comprar) como la gestión de un
// organizador/admin.
eventsRouter.get("/:id/ticket-types", optionalAuth, async (req, res, next) => {
  try {
    const { rows: eventRows } = await pool.query("SELECT id FROM events WHERE id = $1", [req.params.id]);
    if (!eventRows[0]) return res.status(404).json({ error: "Evento no encontrado." });
    res.json(await ticketTypesWithStats(eventRows[0].id));
  } catch (err) {
    next(err);
  }
});

// Descripción y horario de validación (opcionales) de un tipo de entrada.
// Devuelve { error } o los valores ya limpios. En una edición, "undefined"
// significa "no tocar"; "" o null significa "quitar".
function parseTypeExtras(body, { partial }) {
  const out = {};
  if (body?.description !== undefined || !partial) {
    const description = String(body?.description ?? "").trim();
    if (description.length > 200) return { error: "La descripción es demasiado larga (máximo 200 caracteres)." };
    out.description = description;
  }
  const touchesWindow = body?.valid_from !== undefined || body?.valid_until !== undefined;
  if (touchesWindow || !partial) {
    const from = body?.valid_from ? String(body.valid_from).trim() : null;
    const until = body?.valid_until ? String(body.valid_until).trim() : null;
    if ((from && !until) || (!from && until)) {
      return { error: "El horario necesita hora de inicio y de fin (o ninguna de las dos)." };
    }
    if (from && (!isValidTimeString(from) || !isValidTimeString(until))) {
      return { error: "Las horas del horario deben tener formato HH:MM (por ejemplo 23:30)." };
    }
    if (from && from === until) {
      return { error: "La hora de inicio y la de fin del horario no pueden ser iguales." };
    }
    out.valid_from = from;
    out.valid_until = until;
  }
  return { values: out };
}

// POST /api/events/:id/ticket-types
// Añade un tipo de entrada nuevo a una fiesta ya publicada (por ejemplo,
// "VIP" además del "Normal" que ya trae desde que se creó) — solo el
// organizador de esa fiesta, o admin. Mismo esquema de precio que al
// publicar: se manda el precio BASE y una comisión (0-20%), y aquí se
// calcula el precio final que de verdad se cobra.
eventsRouter.post("/:id/ticket-types", requireAuth, requireRole("organizador", "admin"), async (req, res, next) => {
  try {
    const { rows: eventRows } = await pool.query("SELECT * FROM events WHERE id = $1", [req.params.id]);
    const event = eventRows[0];
    if (!event) return res.status(404).json({ error: "Evento no encontrado." });
    if (!(await canManageEvent(req, event))) {
      return res.status(403).json({ error: "Esta fiesta no es tuya." });
    }

    const name = String(req.body?.name || "").trim();
    if (!name) {
      return res.status(400).json({ error: "El nombre del tipo de entrada es obligatorio (ej. \"VIP\")." });
    }
    if (name.length > 40) {
      return res.status(400).json({ error: "El nombre es demasiado largo (máximo 40 caracteres)." });
    }

    const basePriceCents = Math.round(Number(req.body?.price) * 100);
    if (!Number.isFinite(basePriceCents) || basePriceCents < 0) {
      return res.status(400).json({ error: "price debe ser un número mayor o igual a 0." });
    }
    const cap = Number(req.body?.capacity);
    if (!Number.isInteger(cap) || cap <= 0) {
      return res.status(400).json({ error: "capacity debe ser un entero mayor que 0." });
    }
    const commissionPercent = req.body?.commission_percent === undefined ? DEFAULT_COMMISSION_PERCENT : Number(req.body.commission_percent);
    if (!Number.isFinite(commissionPercent) || commissionPercent < 0 || commissionPercent > 20) {
      return res.status(400).json({ error: "commission_percent debe ser un número entre 0 y 20." });
    }
    const priceCents = Math.round(basePriceCents * (1 + commissionPercent / 100));

    const existingCount = await pool.query("SELECT COUNT(*) AS n FROM ticket_types WHERE event_id = $1", [event.id]);
    const sortOrder = Number(existingCount.rows[0].n);

    const extras = parseTypeExtras(req.body, { partial: false });
    if (extras.error) return res.status(400).json({ error: extras.error });

    const { rows } = await pool.query(
      `INSERT INTO ticket_types (event_id, name, price_cents, base_price_cents, commission_percent, capacity, sort_order, description, valid_from, valid_until)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [event.id, name, priceCents, basePriceCents, commissionPercent, cap, sortOrder, extras.values.description, extras.values.valid_from, extras.values.valid_until]
    );
    res.status(201).json({ ...rows[0], sold: 0, validated: 0, available: cap });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/events/:id/ticket-types/:typeId
// Edita un tipo de entrada ya existente — nombre, precio, comisión o
// aforo. El aforo nunca puede bajar de lo ya vendido (no tendría sentido
// dejar "disponibles" en negativo); el resto de campos no tiene esa
// restricción, ya que solo afectan a ventas futuras.
eventsRouter.patch("/:id/ticket-types/:typeId", requireAuth, requireRole("organizador", "admin"), async (req, res, next) => {
  try {
    const { rows: eventRows } = await pool.query("SELECT * FROM events WHERE id = $1", [req.params.id]);
    const event = eventRows[0];
    if (!event) return res.status(404).json({ error: "Evento no encontrado." });
    if (!(await canManageEvent(req, event))) {
      return res.status(403).json({ error: "Esta fiesta no es tuya." });
    }

    const typeResult = await pool.query("SELECT * FROM ticket_types WHERE id = $1 AND event_id = $2", [
      req.params.typeId,
      event.id,
    ]);
    const type = typeResult.rows[0];
    if (!type) return res.status(404).json({ error: "Ese tipo de entrada no existe." });

    const updates = {};
    if (req.body?.name !== undefined) {
      const name = String(req.body.name).trim();
      if (!name) return res.status(400).json({ error: "El nombre no puede quedar vacío." });
      if (name.length > 40) return res.status(400).json({ error: "El nombre es demasiado largo (máximo 40 caracteres)." });
      updates.name = name;
    }
    let basePriceCents = type.base_price_cents;
    let commissionPercent = Number(type.commission_percent);
    if (req.body?.price !== undefined) {
      basePriceCents = Math.round(Number(req.body.price) * 100);
      if (!Number.isFinite(basePriceCents) || basePriceCents < 0) {
        return res.status(400).json({ error: "price debe ser un número mayor o igual a 0." });
      }
    }
    if (req.body?.commission_percent !== undefined) {
      commissionPercent = Number(req.body.commission_percent);
      if (!Number.isFinite(commissionPercent) || commissionPercent < 0 || commissionPercent > 20) {
        return res.status(400).json({ error: "commission_percent debe ser un número entre 0 y 20." });
      }
    }
    if (req.body?.price !== undefined || req.body?.commission_percent !== undefined) {
      updates.base_price_cents = basePriceCents;
      updates.commission_percent = commissionPercent;
      updates.price_cents = Math.round(basePriceCents * (1 + commissionPercent / 100));
    }
    if (req.body?.capacity !== undefined) {
      const cap = Number(req.body.capacity);
      if (!Number.isInteger(cap) || cap <= 0) {
        return res.status(400).json({ error: "capacity debe ser un entero mayor que 0." });
      }
      const soldResult = await pool.query(
        "SELECT COALESCE(SUM(quantity), 0) AS sold FROM tickets WHERE ticket_type_id = $1 AND status IN ('valid', 'used')",
        [type.id]
      );
      const sold = Number(soldResult.rows[0].sold);
      if (cap < sold) {
        return res.status(400).json({
          error: `No se puede bajar el aforo de este tipo a ${cap} — ya hay ${sold} entrada${sold === 1 ? "" : "s"} vendida${sold === 1 ? "" : "s"}.`,
        });
      }
      updates.capacity = cap;
    }

    const extras = parseTypeExtras(req.body, { partial: true });
    if (extras.error) return res.status(400).json({ error: extras.error });
    Object.assign(updates, extras.values);

    const fields = Object.keys(updates);
    if (fields.length === 0) {
      return res.status(400).json({ error: "No se ha mandado ningún campo para actualizar." });
    }
    const setClause = fields.map((f, i) => `${f} = $${i + 1}`).join(", ");
    const { rows } = await pool.query(
      `UPDATE ticket_types SET ${setClause} WHERE id = $${fields.length + 1} RETURNING *`,
      [...fields.map((f) => updates[f]), type.id]
    );

    const soldResult = await pool.query(
      "SELECT COALESCE(SUM(quantity), 0) AS sold FROM tickets WHERE ticket_type_id = $1 AND status IN ('valid', 'used')",
      [type.id]
    );
    const sold = Number(soldResult.rows[0].sold);
    res.json({ ...rows[0], sold, available: Math.max(0, rows[0].capacity - sold) });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/events/:id/ticket-types/:typeId
// Borra un tipo de entrada — solo si no tiene ninguna venta todavía (no
// tendría sentido borrar un tipo con entradas ya vendidas, dejaría a esa
// gente con una entrada "huérfana"). Nunca se puede dejar una fiesta sin
// ningún tipo — siempre tiene que quedar al menos uno.
eventsRouter.delete("/:id/ticket-types/:typeId", requireAuth, requireRole("organizador", "admin"), async (req, res, next) => {
  try {
    const { rows: eventRows } = await pool.query("SELECT * FROM events WHERE id = $1", [req.params.id]);
    const event = eventRows[0];
    if (!event) return res.status(404).json({ error: "Evento no encontrado." });
    if (!(await canManageEvent(req, event))) {
      return res.status(403).json({ error: "Esta fiesta no es tuya." });
    }

    const typeResult = await pool.query("SELECT * FROM ticket_types WHERE id = $1 AND event_id = $2", [
      req.params.typeId,
      event.id,
    ]);
    const type = typeResult.rows[0];
    if (!type) return res.status(404).json({ error: "Ese tipo de entrada no existe." });

    const countResult = await pool.query("SELECT COUNT(*) AS n FROM ticket_types WHERE event_id = $1", [event.id]);
    if (Number(countResult.rows[0].n) <= 1) {
      return res.status(400).json({ error: "No se puede borrar el único tipo de entrada que tiene la fiesta." });
    }

    const soldResult = await pool.query(
      "SELECT COALESCE(SUM(quantity), 0) AS sold FROM tickets WHERE ticket_type_id = $1 AND status IN ('valid', 'used')",
      [type.id]
    );
    if (Number(soldResult.rows[0].sold) > 0) {
      return res.status(409).json({ error: "No se puede borrar este tipo de entrada — ya tiene entradas vendidas." });
    }

    await pool.query("DELETE FROM ticket_types WHERE id = $1", [type.id]);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// GET /api/events/:id/rrpp
// Quién puede vender entradas (en efectivo, o por nickname) de ESTA
// fiesta en concreto ahora mismo — ya no es por discoteca, un RRPP solo
// vende de las fiestas donde se le haya asignado explícitamente aquí.
eventsRouter.get("/:id/rrpp", requireAuth, requireRole("organizador", "admin"), async (req, res, next) => {
  try {
    const { rows: eventRows } = await pool.query("SELECT * FROM events WHERE id = $1", [req.params.id]);
    const event = eventRows[0];
    if (!event) return res.status(404).json({ error: "Evento no encontrado." });
    if (!(await canManageEvent(req, event))) {
      return res.status(403).json({ error: "Esta fiesta no es tuya." });
    }

    const { rows } = await pool.query(
      `SELECT users.id, users.name, users.nickname, users.email
       FROM event_rrpp
       JOIN users ON users.id = event_rrpp.rrpp_id
       WHERE event_rrpp.event_id = $1
       ORDER BY users.name ASC`,
      [event.id]
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

// GET /api/events/:id/rrpp/search?q=nombre
// Busca gente para añadir como RRPP de esta fiesta. Igual que antes con
// discotecas: pueden salir compradores normales (añadirlos los convierte
// en RRPP al momento) o cuentas que ya son RRPP. No salen cuentas con
// otro rol (organizador/validador/admin).
eventsRouter.get("/:id/rrpp/search", requireAuth, requireRole("organizador", "admin"), async (req, res, next) => {
  try {
    const { rows: eventRows } = await pool.query("SELECT * FROM events WHERE id = $1", [req.params.id]);
    const event = eventRows[0];
    if (!event) return res.status(404).json({ error: "Evento no encontrado." });
    if (!(await canManageEvent(req, event))) {
      return res.status(403).json({ error: "Esta fiesta no es tuya." });
    }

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

// POST /api/events/:id/rrpp
// Añade a alguien como RRPP de ESTA fiesta. Body: { user_id }. Si la
// persona todavía es un comprador normal, se convierte en RRPP al
// momento como parte de esta misma acción — un organizador puede dar
// este rol en concreto (y solo este), aunque no pueda tocar ningún otro.
eventsRouter.post("/:id/rrpp", requireAuth, requireRole("organizador", "admin"), async (req, res, next) => {
  try {
    const { rows: eventRows } = await pool.query("SELECT * FROM events WHERE id = $1", [req.params.id]);
    const event = eventRows[0];
    if (!event) return res.status(404).json({ error: "Evento no encontrado." });
    if (!(await canManageEvent(req, event))) {
      return res.status(403).json({ error: "Esta fiesta no es tuya." });
    }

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
      "INSERT INTO event_rrpp (event_id, rrpp_id, assigned_by) VALUES ($1, $2, $3) ON CONFLICT (event_id, rrpp_id) DO NOTHING",
      [event.id, userId, req.user.id]
    );

    const { rows } = await pool.query("SELECT id, name, nickname, email, role FROM users WHERE id = $1", [userId]);
    res.status(201).json(rows[0]);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/events/:id/rrpp/:rrppId
// Quita a alguien de la lista de RRPP de esta fiesta. No le retira el
// rol (podría estar asignado a otra fiesta, o querer conservarlo) — solo
// deja de poder vender entradas de esta en concreto.
eventsRouter.delete("/:id/rrpp/:rrppId", requireAuth, requireRole("organizador", "admin"), async (req, res, next) => {
  try {
    const { rows: eventRows } = await pool.query("SELECT * FROM events WHERE id = $1", [req.params.id]);
    const event = eventRows[0];
    if (!event) return res.status(404).json({ error: "Evento no encontrado." });
    if (!(await canManageEvent(req, event))) {
      return res.status(403).json({ error: "Esta fiesta no es tuya." });
    }

    await pool.query("DELETE FROM event_rrpp WHERE event_id = $1 AND rrpp_id = $2", [event.id, req.params.rrppId]);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/events/:id/cancel
// Cancela una fiesta (no la borra): deja de ser comprable y de aparecer en
// el listado público, pero las entradas ya vendidas y su historial se
// conservan intactos — quien ya compró sigue teniendo su entrada.
// GET /api/events/:id/rrpp-sales
// Desglose de cuántas entradas ha vendido cada RRPP en esta fiesta en
// concreto — para que el organizador (o admin) pueda diferenciar entre
// RRPP y saber cuánto ha vendido cada uno, no solo el total. Mismo
// permiso que gestionar la fiesta (organizador de esa discoteca, o
// admin).
eventsRouter.get("/:id/rrpp-sales", requireAuth, requireRole("organizador", "admin"), async (req, res, next) => {
  try {
    const { rows: eventRows } = await pool.query("SELECT * FROM events WHERE id = $1", [req.params.id]);
    const event = eventRows[0];
    if (!event) return res.status(404).json({ error: "Evento no encontrado." });
    if (!(await canManageEvent(req, event))) {
      return res.status(403).json({ error: "Esta fiesta no es de tu discoteca." });
    }

    const { rows } = await pool.query(
      `SELECT users.id AS rrpp_id, users.name AS rrpp_name, users.nickname AS rrpp_nickname,
              COUNT(*) AS count,
              COUNT(*) FILTER (WHERE tickets.rrpp_sale_type = 'cash') AS cash_count,
              COUNT(*) FILTER (WHERE tickets.rrpp_sale_type = 'referral') AS referral_count
       FROM tickets
       JOIN users ON users.id = tickets.sold_by_rrpp_id
       WHERE tickets.event_id = $1 AND tickets.sold_by_rrpp_id IS NOT NULL AND tickets.status IN ('valid', 'used')
       GROUP BY users.id, users.name, users.nickname
       ORDER BY count DESC, users.name ASC`,
      [event.id]
    );

    res.json(
      rows.map((r) => ({
        rrppId: r.rrpp_id,
        rrppName: r.rrpp_name,
        rrppNickname: r.rrpp_nickname,
        count: Number(r.count),
        cashCount: Number(r.cash_count),
        referralCount: Number(r.referral_count),
      }))
    );
  } catch (err) {
    next(err);
  }
});

eventsRouter.patch("/:id/cancel", requireAuth, requireRole("organizador", "admin"), async (req, res, next) => {
  try {
    const { rows } = await pool.query("SELECT * FROM events WHERE id = $1", [req.params.id]);
    const event = rows[0];
    if (!event) return res.status(404).json({ error: "Evento no encontrado." });
    if (!(await canManageEvent(req, event))) {
      return res.status(403).json({ error: "Esta fiesta no es de tu discoteca." });
    }
    if (event.status === "cancelled") {
      return res.status(409).json({ error: "Esta fiesta ya estaba cancelada." });
    }

    const updated = await pool.query("UPDATE events SET status = 'cancelled' WHERE id = $1 RETURNING *", [event.id]);

    // Al cancelar se devuelve el dinero a todos los compradores: tarjeta
    // por Redsys, efectivo marcado para que el RRPP lo devuelva. Si alguna
    // devolución falla, la fiesta queda cancelada igualmente y se puede
    // reintentar (POST /:id/refunds/retry).
    const refunds = await refundEvent(event.id);
    res.json({ ...(await withAvailability(updated.rows[0])), refunds });
  } catch (err) {
    next(err);
  }
});

// POST /api/events/:id/refunds/retry
// Reintenta las devoluciones que fallaron al cancelar una fiesta.
eventsRouter.post("/:id/refunds/retry", requireAuth, requireRole("organizador", "admin"), async (req, res, next) => {
  try {
    const { rows } = await pool.query("SELECT * FROM events WHERE id = $1", [req.params.id]);
    const event = rows[0];
    if (!event) return res.status(404).json({ error: "Evento no encontrado." });
    if (!(await canManageEvent(req, event))) {
      return res.status(403).json({ error: "Esta fiesta no es de tu discoteca." });
    }
    if (event.status !== "cancelled") {
      return res.status(409).json({ error: "Solo se pueden devolver entradas de una fiesta cancelada." });
    }
    res.json(await refundEvent(event.id));
  } catch (err) {
    next(err);
  }
});

// GET /api/events/:id/refunds
// Estado de las devoluciones de una fiesta cancelada.
eventsRouter.get("/:id/refunds", requireAuth, requireRole("organizador", "admin"), async (req, res, next) => {
  try {
    const { rows: ev } = await pool.query("SELECT * FROM events WHERE id = $1", [req.params.id]);
    const event = ev[0];
    if (!event) return res.status(404).json({ error: "Evento no encontrado." });
    if (!(await canManageEvent(req, event))) {
      return res.status(403).json({ error: "Esta fiesta no es de tu discoteca." });
    }
    const { rows } = await pool.query(
      `SELECT status, COUNT(*) AS orders, COALESCE(SUM(amount_cents), 0) AS cents
       FROM payment_orders WHERE event_id = $1 AND status IN ('paid','refunding','refunded','refund_failed')
       GROUP BY status`,
      [event.id]
    );
    const by = (st) => rows.find((r) => r.status === st);
    res.json({
      refundedOrders: Number(by("refunded")?.orders || 0),
      refundedCents: Number(by("refunded")?.cents || 0),
      pendingOrders: Number(by("paid")?.orders || 0) + Number(by("refunding")?.orders || 0) + Number(by("refund_failed")?.orders || 0),
      failedOrders: Number(by("refund_failed")?.orders || 0),
    });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/events/:id
// Solo admin — un organizador ya no puede borrar fiestas de ninguna
// manera, solo cancelarlas (PATCH /:id/cancel), para que siempre quede
// un registro consultable de cuántas entradas se vendieron, incluso años
// después. El admin sí puede borrar cualquier fiesta, sea suya o de
// cualquier otro organizador — con dos comportamientos según el estado:
//   - Si está CANCELADA: "borrarla" archiva la fila (desaparece de "Tus
//     fiestas"/"Otras fiestas") pero no la elimina de verdad, sea cual
//     sea el número de entradas vendidas — si se borrara de verdad,
//     quien ya compró perdería su entrada de "Mis entradas" sin motivo.
//     El QR y el historial de quien ya compró siguen intactos.
//   - Si sigue PUBLICADA: se borra de verdad, pero solo si nadie ha
//     comprado entradas todavía (si ya se vendió alguna, hay que
//     cancelarla primero).
eventsRouter.delete("/:id", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const { rows } = await pool.query("SELECT * FROM events WHERE id = $1", [req.params.id]);
    const event = rows[0];
    if (!event) return res.status(404).json({ error: "Evento no encontrado." });
    if (!(await canManageEvent(req, event))) {
      return res.status(403).json({ error: "Esta fiesta no es de tu discoteca." });
    }

    if (event.status === "cancelled") {
      await pool.query("UPDATE events SET archived_at = now() WHERE id = $1", [event.id]);
      return res.json({ ok: true });
    }

    const { sold } = await ticketStatsFor(event.id);
    if (sold > 0) {
      return res.status(409).json({
        error: "No se puede borrar una fiesta con entradas ya vendidas. Cancélala en su lugar.",
      });
    }

    // Al llegar aquí no hay NINGUNA entrada vendida (ni 'valid' ni
    // 'used' — ya se comprobó arriba), así que borrar la fiesta no
    // destruye ningún historial de compra real. Pero puede haber otras
    // filas sueltas que solo referencian la fiesta sin representar una
    // venta activa — RRPP asignados, tipos de entrada, pedidos de
    // Redsys que se quedaron a medias (pendientes o fallidos, nunca
    // llegaron a convertirse en una entrada), y entradas ya
    // reembolsadas ('refunded' no cuenta como "vendida" arriba, pero la
    // fila sigue ahí) — y esas SÍ hay que limpiarlas primero, o la
    // propia base de datos rechaza el borrado por la relación entre
    // tablas.
    await pool.query("DELETE FROM event_rrpp WHERE event_id = $1", [event.id]);
    await pool.query("DELETE FROM payment_orders WHERE event_id = $1", [event.id]);
    await pool.query("DELETE FROM tickets WHERE event_id = $1", [event.id]);
    await pool.query("DELETE FROM ticket_types WHERE event_id = $1", [event.id]);
    await pool.query("DELETE FROM events WHERE id = $1", [event.id]);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
