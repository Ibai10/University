import { Router } from "express";
import { pool } from "../db.js";
import { requireAuth, requireRole } from "../middleware/requireAuth.js";

export const provincesRouter = Router();

// GET /api/provinces
// Lista pública de provincias — rellena tanto el filtro de "Explorar"
// (para cualquiera, ni siquiera hace falta haber iniciado sesión) como el
// selector obligatorio al publicar una fiesta.
provincesRouter.get("/", async (req, res, next) => {
  try {
    const { rows } = await pool.query("SELECT id, name FROM provinces ORDER BY name ASC");
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

// POST /api/provinces
// Añade una provincia nueva a la lista — a diferencia de las discotecas,
// esto es SOLO para un admin. Un organizador no puede crear provincias
// al vuelo, solo elegir entre las que ya existan al publicar.
provincesRouter.post("/", requireAuth, requireRole("admin"), async (req, res, next) => {
  try {
    const name = String(req.body?.name || "").trim();
    if (!name) {
      return res.status(400).json({ error: "El nombre de la provincia es obligatorio." });
    }
    if (name.length > 60) {
      return res.status(400).json({ error: "El nombre es demasiado largo (máximo 60 caracteres)." });
    }

    const existing = await pool.query("SELECT id, name FROM provinces WHERE LOWER(name) = LOWER($1)", [name]);
    if (existing.rows[0]) {
      // Ya existe (puede que con otra mayúscula/minúscula) — devolvemos la
      // que ya había en vez de dar error, mismo criterio que las
      // discotecas.
      return res.status(200).json(existing.rows[0]);
    }

    const { rows } = await pool.query(
      "INSERT INTO provinces (name, created_by) VALUES ($1, $2) RETURNING id, name",
      [name, req.user.id]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    next(err);
  }
});
