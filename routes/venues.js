import { Router } from "express";
import { pool } from "../db.js";
import { requireAuth, requireRole } from "../middleware/requireAuth.js";
import { hasEventEnded } from "../eventTiming.js";

const MAX_IMAGE_LENGTH = 4 * 1024 * 1024;

export const venuesRouter = Router();

// GET /api/venues
// Lista pública de discotecas/salas conocidas — es lo que rellena el
// selector de "categoría" al filtrar eventos, y el de "discoteca" al
// publicar uno (que ahora ya trae la provincia y la dirección puestas,
// sin que el organizador tenga que volver a escribirlas).
venuesRouter.get("/", async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT venues.id, venues.name, venues.address, venues.province_id, venues.default_image_base64, provinces.name AS province_name
       FROM venues
       LEFT JOIN provinces ON provinces.id = venues.province_id
       ORDER BY venues.name ASC`
    );
    res.json(
      rows.map((r) => ({
        id: r.id,
        name: r.name,
        address: r.address,
        defaultImage: r.default_image_base64,
        province: r.province_id ? { id: r.province_id, name: r.province_name } : null,
      }))
    );
  } catch (err) {
    next(err);
  }
});

// POST /api/venues
// Añade una discoteca nueva — solo admin (antes también podía un
// organizador, pero ahora exige provincia y dirección, que son datos que
// tiene que fijar el admin, no cada organizador a su gusto). Body:
// { name, province_id, address, default_image }. default_image es
// opcional — si no se manda, la discoteca simplemente no tiene foto por
// defecto todavía (se le puede añadir después con PATCH).
venuesRouter.post("/", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const name = String(req.body?.name || "").trim();
    const address = String(req.body?.address || "").trim();
    const provinceId = Number(req.body?.province_id);
    const defaultImage = req.body?.default_image || null;

    if (!name) {
      return res.status(400).json({ error: "El nombre de la discoteca es obligatorio." });
    }
    if (name.length > 60) {
      return res.status(400).json({ error: "El nombre es demasiado largo (máximo 60 caracteres)." });
    }
    if (!address) {
      return res.status(400).json({ error: "La dirección es obligatoria." });
    }
    if (!provinceId) {
      return res.status(400).json({ error: "province_id (la provincia) es obligatoria." });
    }
    if (defaultImage && (typeof defaultImage !== "string" || defaultImage.length > MAX_IMAGE_LENGTH)) {
      return res.status(400).json({ error: "La imagen es demasiado grande o no es válida." });
    }
    const provinceCheck = await pool.query("SELECT id, name FROM provinces WHERE id = $1", [provinceId]);
    if (!provinceCheck.rows[0]) {
      return res.status(400).json({ error: "Esa provincia no existe." });
    }

    const existing = await pool.query("SELECT id, name FROM venues WHERE LOWER(name) = LOWER($1)", [name]);
    if (existing.rows[0]) {
      return res.status(409).json({ error: "Ya existe una discoteca con ese nombre." });
    }

    const { rows } = await pool.query(
      "INSERT INTO venues (name, province_id, address, default_image_base64, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id, name, address, province_id, default_image_base64",
      [name, provinceId, address, defaultImage, req.user.id]
    );
    res.status(201).json({
      id: rows[0].id,
      name: rows[0].name,
      address: rows[0].address,
      defaultImage: rows[0].default_image_base64,
      province: { id: provinceCheck.rows[0].id, name: provinceCheck.rows[0].name },
    });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/venues/:id/default-image
// Pone o cambia la foto por defecto de una discoteca ya creada — para
// discotecas antiguas (de antes de esta función) que todavía no tienen
// ninguna, o para cambiarla más adelante. Body: { default_image } —
// null o cadena vacía la quita.
venuesRouter.patch("/:id/default-image", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const venueId = Number(req.params.id);
    const defaultImage = req.body?.default_image || null;
    if (defaultImage && (typeof defaultImage !== "string" || defaultImage.length > MAX_IMAGE_LENGTH)) {
      return res.status(400).json({ error: "La imagen es demasiado grande o no es válida." });
    }

    const { rows } = await pool.query(
      "UPDATE venues SET default_image_base64 = $1 WHERE id = $2 RETURNING id, name, default_image_base64",
      [defaultImage, venueId]
    );
    if (!rows[0]) return res.status(404).json({ error: "Esa discoteca no existe." });

    res.json({ id: rows[0].id, name: rows[0].name, defaultImage: rows[0].default_image_base64 });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/venues/:id
// Borra una discoteca — solo admin, y solo si no tiene ninguna fiesta
// ACTIVA (publicada y que todavía no haya terminado; una cancelada o una
// ya pasada no cuenta, esas no bloquean el borrado).
// A los validadores/RRPP que estuvieran asignados a esta discoteca NO se
// les toca el rol — solo se borra la asignación a ESTA discoteca en
// concreto, para que sigan pudiendo usarlo si algún día se les asigna a
// otra. Al organizador que la tuviera asignada se le deja "sin discoteca
// asignada" (como si un admin se la quitara desde el panel), no se le
// borra la cuenta ni el rol.
venuesRouter.delete("/:id", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const venueId = Number(req.params.id);
    const venueResult = await pool.query("SELECT id, name FROM venues WHERE id = $1", [venueId]);
    const venue = venueResult.rows[0];
    if (!venue) return res.status(404).json({ error: "Esa discoteca no existe." });

    const eventsResult = await pool.query(
      "SELECT event_date, event_time, end_time FROM events WHERE category = $1 AND status = 'published' AND archived_at IS NULL",
      [venue.name]
    );
    const activeCount = eventsResult.rows.filter((ev) => !hasEventEnded(ev)).length;
    if (activeCount > 0) {
      return res.status(409).json({
        error: `No se puede borrar "${venue.name}" porque tiene ${activeCount} fiesta${activeCount > 1 ? "s" : ""} activa${activeCount > 1 ? "s" : ""}. Cancélala${activeCount > 1 ? "s" : ""} primero, o espera a que termine${activeCount > 1 ? "n" : ""}.`,
      });
    }

    await pool.query("DELETE FROM venue_validators WHERE venue_id = $1", [venueId]);
    await pool.query("DELETE FROM venue_rrpp WHERE venue_id = $1", [venueId]);
    await pool.query("UPDATE users SET organizer_venue_id = NULL WHERE organizer_venue_id = $1", [venueId]);
    await pool.query("DELETE FROM venues WHERE id = $1", [venueId]);

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ¿Puede este usuario gestionar el personal (validadores o RRPP) de esta
// discoteca? Un admin, cualquiera. Un organizador, solo si es SU
// discoteca asignada — no puede tocar la de otra.
function canManageVenueStaff(req, venueId) {
  if (req.user.role === "admin") return true;
  return req.user.role === "organizador" && req.user.organizerVenueId === venueId;
}

// GET /api/venues/:id/validators
// Quién puede validar entradas de esta discoteca ahora mismo.
venuesRouter.get("/:id/validators", requireAuth, requireRole("organizador", "admin"), async (req, res, next) => {
  try {
    const venueId = Number(req.params.id);
    if (!canManageVenueStaff(req, venueId)) {
      return res.status(403).json({ error: "Esta discoteca no es la tuya." });
    }

    const { rows } = await pool.query(
      `SELECT users.id, users.name, users.nickname, users.email
       FROM venue_validators
       JOIN users ON users.id = venue_validators.validator_id
       WHERE venue_validators.venue_id = $1
       ORDER BY users.name ASC`,
      [venueId]
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

// GET /api/venues/:id/validators/search?q=nombre
// Busca entre TODAS las cuentas con rol validador, para encontrar a quién
// añadir — no hace falta que ya estén asignados a ninguna discoteca.
venuesRouter.get("/:id/validators/search", requireAuth, requireRole("organizador", "admin"), async (req, res, next) => {
  try {
    const venueId = Number(req.params.id);
    if (!canManageVenueStaff(req, venueId)) {
      return res.status(403).json({ error: "Esta discoteca no es la tuya." });
    }

    const q = String(req.query.q || "").trim();
    let sql = "SELECT id, name, nickname, email FROM users WHERE role = 'validador'";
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

// POST /api/venues/:id/validators
// Añade un validador a la lista de esta discoteca. Body: { validator_id }.
venuesRouter.post("/:id/validators", requireAuth, requireRole("organizador", "admin"), async (req, res, next) => {
  try {
    const venueId = Number(req.params.id);
    if (!canManageVenueStaff(req, venueId)) {
      return res.status(403).json({ error: "Esta discoteca no es la tuya." });
    }

    const validatorId = Number(req.body?.validator_id);
    if (!validatorId) {
      return res.status(400).json({ error: "validator_id es obligatorio." });
    }

    const userCheck = await pool.query("SELECT id, role FROM users WHERE id = $1", [validatorId]);
    if (!userCheck.rows[0]) return res.status(404).json({ error: "Ese usuario no existe." });
    if (userCheck.rows[0].role !== "validador") {
      return res.status(400).json({ error: "Solo se pueden añadir cuentas con rol validador." });
    }

    await pool.query(
      "INSERT INTO venue_validators (venue_id, validator_id, assigned_by) VALUES ($1, $2, $3) ON CONFLICT (venue_id, validator_id) DO NOTHING",
      [venueId, validatorId, req.user.id]
    );

    const { rows } = await pool.query("SELECT id, name, nickname, email FROM users WHERE id = $1", [validatorId]);
    res.status(201).json(rows[0]);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/venues/:id/validators/:validatorId
// Quita a un validador de la lista de esta discoteca.
venuesRouter.delete("/:id/validators/:validatorId", requireAuth, requireRole("organizador", "admin"), async (req, res, next) => {
  try {
    const venueId = Number(req.params.id);
    if (!canManageVenueStaff(req, venueId)) {
      return res.status(403).json({ error: "Esta discoteca no es la tuya." });
    }

    await pool.query("DELETE FROM venue_validators WHERE venue_id = $1 AND validator_id = $2", [
      venueId,
      req.params.validatorId,
    ]);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
