// Capa de base de datos — PostgreSQL de verdad, para poder alojar el
// backend en un servidor real (Render, Railway...) sin depender de un
// archivo local que desaparece en cuanto el servidor se reinicia.
//
// Antes esto usaba SQLite (node:sqlite) para poder probar todo en tu
// ordenador sin instalar nada. El resto del código (routes/) no ha tenido
// que cambiar su forma de pensar en los datos, solo la forma de pedirlos —
// justo la razón por la que separamos esta pieza desde el principio.

import pg from "pg";

const { Pool } = pg;

// En local (tu ordenador, o esta prueba) no hace falta SSL. En Render/Neon
// y la mayoría de proveedores en la nube, sí. Lo detectamos por si acaso
// no defines DATABASE_SSL a mano.
const isLocal = /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL || "");

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: isLocal ? false : { rejectUnauthorized: false },
});

export async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      password_salt TEXT NOT NULL,
      name TEXT NOT NULL,
      nickname TEXT,
      -- 'comprador' (por defecto, nadie se auto-asigna otro rol al
      -- registrarse) | 'organizador' | 'validador' | 'admin'.
      -- Sin CHECK a nivel de base de datos a propósito (igual que
      -- "category" en events) — se valida en el código de las rutas,
      -- para no repetir el lío de migrar constraints en Postgres.
      role TEXT NOT NULL DEFAULT 'comprador',
      reset_code_hash TEXT,
      reset_code_salt TEXT,
      reset_code_expires_at TIMESTAMPTZ,
      reset_code_attempts INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- El nombre de cada provincia — a diferencia de las discotecas, esta
    -- lista SOLO la puede ampliar un admin (ver POST /api/provinces); un
    -- organizador solo puede elegir entre las que ya existan, no crear
    -- nuevas al vuelo. Un cliente puede filtrar "Explorar" por provincia;
    -- si no elige ninguna, ve todo, como hasta ahora.
    CREATE TABLE IF NOT EXISTS provinces (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      created_by INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- El nombre de cada discoteca/sala. Sustituye a la lista fija de
    -- categorías (Graduaciones/Universitarias/Despedidas): cualquiera
    -- puede añadir una nueva desde la app, no hay que tocar el código
    -- para eso. "category" en events sigue siendo texto libre (no una
    -- clave foránea) para no forzar una migración de datos ya existentes;
    -- esta tabla es solo la lista de nombres que ofrece el selector.
    -- Provincia y dirección de cada discoteca — las asigna un admin al
    -- crearla (ver POST /api/venues, ahora admin-only). Nullable a nivel
    -- de base de datos solo para no romper discotecas que ya existieran
    -- antes de esta función; en la práctica, toda discoteca NUEVA las
    -- exige las dos. Al publicar una fiesta ya no se piden estos dos
    -- datos — se copian de aquí, igual que ya se copiaba el nombre de la
    -- discoteca en events.category.
    CREATE TABLE IF NOT EXISTS venues (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      province_id INTEGER REFERENCES provinces(id),
      address TEXT,
      -- Foto por defecto de la discoteca (la sube un admin al crearla o
      -- editarla). Si un organizador publica una fiesta SIN elegir su
      -- propia foto, se usa esta — pero puede sobrescribirla con una
      -- distinta para esa fiesta en concreto en cualquier momento.
      default_image_base64 TEXT,
      created_by INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Qué validadores puede validar entradas de qué discoteca. Antes un
    -- 'validador' podía validar CUALQUIER fiesta — ahora solo las de las
    -- discotecas donde el organizador (o un admin) lo haya añadido aquí
    -- explícitamente. Un mismo validador puede estar en varias discotecas
    -- (por ejemplo, alguien que hace de puerta en más de un sitio).
    CREATE TABLE IF NOT EXISTS venue_validators (
      id SERIAL PRIMARY KEY,
      venue_id INTEGER NOT NULL REFERENCES venues(id),
      validator_id INTEGER NOT NULL REFERENCES users(id),
      assigned_by INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE(venue_id, validator_id)
    );

    -- Igual que venue_validators, pero para quién puede vender entradas EN
    -- EFECTIVO de cada discoteca (rol 'rrpp'). Un RRPP solo puede hacer
    -- ventas en efectivo de las discotecas donde esté aquí — no de
    -- cualquiera, igual que un validador no puede escanear en cualquiera.
    CREATE TABLE IF NOT EXISTS venue_rrpp (
      id SERIAL PRIMARY KEY,
      venue_id INTEGER NOT NULL REFERENCES venues(id),
      rrpp_id INTEGER NOT NULL REFERENCES users(id),
      assigned_by INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE(venue_id, rrpp_id)
    );

    -- Una residencia de estudiantes. Solo un admin puede crear una (botón
    -- en el panel de administración) — al crearla se genera un código
    -- único que se le da a los residentes; quien lo introduce en la app
    -- pasa a ver las fiestas que se publiquen en exclusiva para esa
    -- residencia (ver events.residencia_id más abajo).
    CREATE TABLE IF NOT EXISTS residencias (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      code TEXT UNIQUE NOT NULL,
      created_by INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Igual que una residencia, pero para facultades — módulo aparte a
    -- propósito (no reutiliza residencias), con su propio código de
    -- acceso, merchandising y galería de fotos. Ver events.facultad_id,
    -- merchandise.facultad_id y facultad_photos más abajo.
    CREATE TABLE IF NOT EXISTS facultades (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      code TEXT UNIQUE NOT NULL,
      created_by INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS events (
      id SERIAL PRIMARY KEY,
      organizer_id INTEGER NOT NULL REFERENCES users(id),
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      location TEXT NOT NULL,
      event_date TEXT NOT NULL,          -- 'YYYY-MM-DD'
      event_time TEXT NOT NULL,          -- 'HH:MM'
      -- Hora a la que termina la fiesta ('HH:MM') — a partir de ahí, los
      -- QR dejan de validar. NULL en fiestas creadas antes de esta
      -- función (esas nunca caducan, para no romper nada de golpe).
      -- Si es "menor" que event_time, se entiende que es de madrugada
      -- del día siguiente (ver eventTiming.js).
      end_time TEXT,
      price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
      -- price_cents sigue siendo el precio final, el que de verdad paga
      -- el comprador (así no hay que tocar nada de lo que ya usa ese
      -- campo — cobro, ingresos, Redsys...). base_price_cents y
      -- commission_percent solo se guardan para que el organizador/admin
      -- pueda ver el desglose de cómo se llegó a ese precio final:
      -- price_cents = round(base_price_cents * (1 + commission_percent/100)).
      base_price_cents INTEGER,
      commission_percent NUMERIC(4,1) NOT NULL DEFAULT 0 CHECK (commission_percent >= 0 AND commission_percent <= 20),
      capacity INTEGER NOT NULL CHECK (capacity > 0),
      status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('published','cancelled')),
      image_base64 TEXT,
      -- NULL = fiesta pública normal, visible para todo el mundo (como
      -- hasta ahora). Con un valor = exclusiva para quien pertenezca a
      -- esa residencia; el resto de la gente ni la ve en el listado.
      residencia_id INTEGER REFERENCES residencias(id),
      -- Igual que residencia_id, pero para facultades — un evento puede
      -- ser exclusivo de una residencia, de una facultad, de las dos a
      -- la vez, o de ninguna (pública). La visibilidad se calcula
      -- combinando ambas condiciones con OR.
      facultad_id INTEGER REFERENCES facultades(id),
      -- Provincia de la fiesta — obligatoria a partir de esta función
      -- (se exige en POST /api/events), pero nullable aquí en la base de
      -- datos para no romper las fiestas que ya existieran de antes.
      province_id INTEGER REFERENCES provinces(id),
      -- Cuándo se "borró" desde el punto de vista del organizador — no es
      -- un borrado de verdad (eso rompería la entrada de quien ya la
      -- compró), solo hace que deje de aparecer en "Tus fiestas". Solo
      -- tiene sentido en fiestas ya canceladas.
      archived_at TIMESTAMPTZ,
      -- Si es TRUE, solo se puede comprar 1 entrada por persona en una
      -- misma compra normal (por Redsys o la de pruebas) — pensado para
      -- fiestas con mucha demanda donde no se quiere que alguien acapare
      -- varias. NO afecta a la venta en efectivo de un RRPP, que ya de
      -- por sí da exactamente 1 entrada a cada persona seleccionada.
      limit_one_per_buyer BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Cada fiesta tiene uno o más tipos de entrada — "Normal", "VIP",
    -- etc. Al crear una fiesta se crea SIEMPRE un tipo "Normal" con el
    -- precio/comisión/aforo que se pida en el propio formulario de
    -- publicar (así el formulario no cambia de raíz, y ninguna fiesta se
    -- queda sin al menos un tipo). El precio y el aforo que antes vivían
    -- directamente en "events" ahora son por TIPO — events.price_cents y
    -- events.capacity se conservan como un resumen (el más barato, y la
    -- suma de aforos) solo para no romper nada que ya los lea
    -- directamente (Explorar, tarjetas...), pero ya no son la fuente de
    -- verdad para cobrar ni para comprobar aforo — eso se hace siempre
    -- por tipo.
    CREATE TABLE IF NOT EXISTS ticket_types (
      id SERIAL PRIMARY KEY,
      event_id INTEGER NOT NULL REFERENCES events(id),
      name TEXT NOT NULL,
      price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
      base_price_cents INTEGER,
      commission_percent NUMERIC(4,1) NOT NULL DEFAULT 0 CHECK (commission_percent >= 0 AND commission_percent <= 20),
      capacity INTEGER NOT NULL CHECK (capacity > 0),
      -- El orden en que se muestran en la app — el tipo "Normal" que se
      -- crea junto con la fiesta siempre lleva sort_order = 0, para que
      -- salga primero.
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- REEMPLAZA a venue_rrpp (que se deja intacta arriba, sin tocarla ni
    -- borrarla, solo para no arriesgar un DROP TABLE — pero ya no la usa
    -- ninguna ruta). Ahora un RRPP se asigna a una FIESTA en concreto, no
    -- a una discoteca entera — así no puede vender entradas de todas las
    -- fiestas de un sitio, solo de las que un organizador (o admin) le
    -- haya asignado explícitamente, una por una.
    CREATE TABLE IF NOT EXISTS event_rrpp (
      id SERIAL PRIMARY KEY,
      event_id INTEGER NOT NULL REFERENCES events(id),
      rrpp_id INTEGER NOT NULL REFERENCES users(id),
      assigned_by INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE(event_id, rrpp_id)
    );

    -- Cada fila es UNA entrada individual (quantity siempre 1 en compras
    -- nuevas) — así cada persona tiene su propio código y su propio QR,
    -- aunque se hayan comprado varias a la vez. order_id agrupa las que
    -- se compraron juntas (para el email y el historial), pero cada una
    -- se valida por separado en la puerta.
    CREATE TABLE IF NOT EXISTS tickets (
      id SERIAL PRIMARY KEY,
      event_id INTEGER NOT NULL REFERENCES events(id),
      -- Nullable a propósito: las entradas ya vendidas antes de esta
      -- función no tienen tipo (se muestran como "Entrada" a secas), no
      -- hace falta inventarles uno con datos que no existían entonces.
      -- Toda entrada NUEVA sí lo lleva siempre.
      ticket_type_id INTEGER REFERENCES ticket_types(id),
      buyer_id INTEGER NOT NULL REFERENCES users(id),
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      unit_price_cents INTEGER NOT NULL,
      total_cents INTEGER NOT NULL,
      code TEXT UNIQUE NOT NULL,
      order_id TEXT,
      status TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid','used','refunded')),
      purchased_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      checked_in_at TIMESTAMPTZ,
      -- Si no es NULL, esta entrada se vendió a través de un RRPP (el id
      -- de quien la vendió) — puede ser en efectivo, o una compra normal
      -- (con tarjeta) donde el comprador puso el nickname del RRPP.
      -- rrpp_sale_type distingue cuál de las dos fue.
      sold_by_rrpp_id INTEGER REFERENCES users(id),
      rrpp_sale_type TEXT CHECK (rrpp_sale_type IN ('cash', 'referral'))
    );

    -- Un pedido de pago con Redsys. Se crea en 'pending' al iniciar el
    -- pago (antes de que el cliente ni siquiera vea la página del banco);
    -- pasa a 'paid' o 'failed' cuando llega la notificación de Redsys
    -- confirmando el resultado. Las entradas (tickets) solo se crean de
    -- verdad cuando el pedido pasa a 'paid' — nunca antes.
    CREATE TABLE IF NOT EXISTS payment_orders (
      id SERIAL PRIMARY KEY,
      order_code TEXT UNIQUE NOT NULL,
      event_id INTEGER NOT NULL REFERENCES events(id),
      -- Qué tipo de entrada se está pagando (Normal, VIP...) — igual que
      -- sold_by_rrpp_id, hace falta guardarlo aquí porque las entradas
      -- todavía no existen cuando se inicia el pago, solo cuando Redsys
      -- confirma.
      ticket_type_id INTEGER REFERENCES ticket_types(id),
      buyer_id INTEGER NOT NULL REFERENCES users(id),
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      amount_cents INTEGER NOT NULL,
      points_redeemed INTEGER NOT NULL DEFAULT 0,
      discount_cents INTEGER NOT NULL DEFAULT 0,
      -- Si el comprador escribió el nickname de un RRPP al pagar (compra
      -- normal, no en efectivo), se guarda aquí desde que se inicia el
      -- pago — las entradas todavía no existen en ese momento (se crean
      -- al confirmar Redsys), así que hace falta guardarlo en el pedido
      -- para poder ponerlo luego en cada entrada.
      sold_by_rrpp_id INTEGER REFERENCES users(id),
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','failed','refunding','refunded','refund_failed')),
      redsys_response TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      paid_at TIMESTAMPTZ
    );

    -- Historial de puntos de fidelidad — en vez de guardar "el saldo" como
    -- un número suelto, cada movimiento queda registrado (positivo =
    -- ganados, negativo = canjeados) y el saldo se calcula sumando. Así
    -- nunca se puede desincronizar, y queda un historial de por qué se
    -- ganó o gastó cada punto — mismo enfoque que ya usamos para
    -- "entradas vendidas" en events.
    CREATE TABLE IF NOT EXISTS loyalty_transactions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      points INTEGER NOT NULL,
      reason TEXT NOT NULL, -- 'ticket_purchase' | 'ticket_redemption'
      order_code TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Catálogo de merchandising por residencia — de momento solo para
    -- ver (no hay compra todavía). Solo un admin añade productos; solo
    -- quien pertenezca a esa residencia (o un admin) los ve, igual que
    -- las fiestas exclusivas.
    CREATE TABLE IF NOT EXISTS merchandise (
      id SERIAL PRIMARY KEY,
      -- Nullable a propósito: si se borra la residencia, el producto (y
      -- el historial de quien ya lo compró) no desaparece, solo se queda
      -- "huérfano" de residencia — ver DELETE /api/residencias/:id.
      residencia_id INTEGER REFERENCES residencias(id),
      -- Mismo criterio que residencia_id, pero para facultades. Un
      -- producto pertenece a una residencia O a una facultad, nunca a
      -- las dos (se valida al crearlo).
      facultad_id INTEGER REFERENCES facultades(id),
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
      image_base64 TEXT,
      -- NULL = sin límite de stock. Con un número, no se puede vender más
      -- unidades de las que quedan (se calcula restando lo ya comprado,
      -- igual que "available" en events se calcula restando "sold").
      stock INTEGER,
      created_by INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Igual que event_rrpp, pero para vender un producto de merchandising
    -- en efectivo — un RRPP se asigna a un PRODUCTO en concreto, no a
    -- toda la residencia/facultad, así que solo puede vender en efectivo
    -- los productos donde lo hayan añadido explícitamente.
    CREATE TABLE IF NOT EXISTS merchandise_rrpp (
      id SERIAL PRIMARY KEY,
      merchandise_id INTEGER NOT NULL REFERENCES merchandise(id),
      rrpp_id INTEGER NOT NULL REFERENCES users(id),
      assigned_by INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE(merchandise_id, rrpp_id)
    );

    -- Un pedido de pago de merchandising — mismo patrón que
    -- payment_orders (pending -> paid/failed vía la notificación de
    -- Redsys), pero para productos en vez de entradas.
    CREATE TABLE IF NOT EXISTS merchandise_orders (
      id SERIAL PRIMARY KEY,
      order_code TEXT UNIQUE NOT NULL,
      merchandise_id INTEGER NOT NULL REFERENCES merchandise(id),
      buyer_id INTEGER NOT NULL REFERENCES users(id),
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      amount_cents INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','failed')),
      redsys_response TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      paid_at TIMESTAMPTZ
    );

    -- Cada unidad comprada, con su propio código y QR — igual que con las
    -- entradas, una fila por unidad (si compras 3 sudaderas, son 3 filas),
    -- para que cada una se pueda recoger/entregar por separado.
    -- 'used' aquí significa "ya entregada/recogida", no "validada en la
    -- puerta" como en tickets, pero es el mismo concepto de fondo.
    CREATE TABLE IF NOT EXISTS merchandise_purchases (
      id SERIAL PRIMARY KEY,
      merchandise_id INTEGER NOT NULL REFERENCES merchandise(id),
      buyer_id INTEGER NOT NULL REFERENCES users(id),
      unit_price_cents INTEGER NOT NULL,
      code TEXT UNIQUE NOT NULL,
      order_id TEXT,
      -- Si no es NULL, esta unidad se vendió en efectivo por un RRPP
      -- asignado a este producto (merchandise_rrpp) — igual que
      -- tickets.sold_by_rrpp_id, pero aquí no hace falta distinguir tipo
      -- (cash/referral) porque de momento el merchandising solo se puede
      -- vender en efectivo o por la compra normal con tarjeta, no hay
      -- atribución por nickname para productos.
      sold_by_rrpp_id INTEGER REFERENCES users(id),
      status TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid','used','refunded')),
      purchased_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      delivered_at TIMESTAMPTZ
    );

    -- Galería de fotos por residencia — mismo criterio de acceso que el
    -- merchandising (solo un admin sube/borra, solo quien pertenece a
    -- esa residencia o un admin las ve), pero sin nombre ni precio, solo
    -- la imagen y un pie de foto opcional.
    CREATE TABLE IF NOT EXISTS residencia_photos (
      id SERIAL PRIMARY KEY,
      residencia_id INTEGER NOT NULL REFERENCES residencias(id),
      image_base64 TEXT NOT NULL,
      caption TEXT NOT NULL DEFAULT '',
      created_by INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS facultad_photos (
      id SERIAL PRIMARY KEY,
      facultad_id INTEGER NOT NULL REFERENCES facultades(id),
      image_base64 TEXT NOT NULL,
      caption TEXT NOT NULL DEFAULT '',
      created_by INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Migraciones para bases de datos que ya existían antes de estos
    -- cambios. Van SIEMPRE antes de los índices/constraints que dependan
    -- de las columnas nuevas — un índice sobre una columna que aún no
    -- existe falla (ya nos pasó una vez).
    ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_code_hash TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_code_salt TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_code_expires_at TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_code_attempts INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS nickname TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'comprador';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
    -- Devoluciones al cancelar una fiesta: el pedido pasa por
    -- refunding -> refunded (o refund_failed si Redsys lo rechaza).
    ALTER TABLE payment_orders DROP CONSTRAINT IF EXISTS payment_orders_status_check;
    ALTER TABLE payment_orders ADD CONSTRAINT payment_orders_status_check
      CHECK (status IN ('pending','paid','failed','refunding','refunded','refund_failed'));
    ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ;
    ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS refund_response TEXT;
    ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS refund_attempts INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS refund_attempted_at TIMESTAMPTZ;
    ALTER TABLE tickets ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ;
    -- Descripción de cada tipo de entrada y horario en el que se puede
    -- validar (formato HH:MM, hora de Madrid; ambos NULL = sin restricción).
    ALTER TABLE ticket_types ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
    ALTER TABLE ticket_types ADD COLUMN IF NOT EXISTS valid_from TEXT;
    ALTER TABLE ticket_types ADD COLUMN IF NOT EXISTS valid_until TEXT;
    ALTER TABLE tickets ADD COLUMN IF NOT EXISTS order_id TEXT;
    ALTER TABLE tickets ADD COLUMN IF NOT EXISTS sold_by_rrpp_id INTEGER REFERENCES users(id);
    ALTER TABLE tickets ADD COLUMN IF NOT EXISTS ticket_type_id INTEGER REFERENCES ticket_types(id);
    ALTER TABLE tickets ADD COLUMN IF NOT EXISTS rrpp_sale_type TEXT;
    ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS sold_by_rrpp_id INTEGER REFERENCES users(id);
    ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS ticket_type_id INTEGER REFERENCES ticket_types(id);
    ALTER TABLE merchandise_purchases ADD COLUMN IF NOT EXISTS sold_by_rrpp_id INTEGER REFERENCES users(id);
    ALTER TABLE merchandise ADD COLUMN IF NOT EXISTS stock INTEGER;
    ALTER TABLE merchandise ADD COLUMN IF NOT EXISTS facultad_id INTEGER REFERENCES facultades(id);
    ALTER TABLE merchandise ALTER COLUMN residencia_id DROP NOT NULL;
    ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS points_redeemed INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS discount_cents INTEGER NOT NULL DEFAULT 0;

    -- A qué residencia pertenece este usuario (NULL = a ninguna) — se
    -- rellena al introducir el código de una residencia en la app.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS residencia_id INTEGER REFERENCES residencias(id);
    ALTER TABLE users ADD COLUMN IF NOT EXISTS facultad_id INTEGER REFERENCES facultades(id);
    ALTER TABLE events ADD COLUMN IF NOT EXISTS residencia_id INTEGER REFERENCES residencias(id);
    ALTER TABLE events ADD COLUMN IF NOT EXISTS facultad_id INTEGER REFERENCES facultades(id);
    ALTER TABLE events ADD COLUMN IF NOT EXISTS province_id INTEGER REFERENCES provinces(id);
    ALTER TABLE venues ADD COLUMN IF NOT EXISTS province_id INTEGER REFERENCES provinces(id);
    ALTER TABLE venues ADD COLUMN IF NOT EXISTS address TEXT;
    ALTER TABLE venues ADD COLUMN IF NOT EXISTS default_image_base64 TEXT;
    ALTER TABLE events ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
    ALTER TABLE events ADD COLUMN IF NOT EXISTS limit_one_per_buyer BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE events ADD COLUMN IF NOT EXISTS base_price_cents INTEGER;
    ALTER TABLE events ADD COLUMN IF NOT EXISTS commission_percent NUMERIC(4,1) NOT NULL DEFAULT 0;
    ALTER TABLE events ADD COLUMN IF NOT EXISTS end_time TEXT;

    -- A qué discoteca está asignado un organizador (NULL = a ninguna
    -- todavía). Solo lo rellena un admin, desde el panel de
    -- administración — un organizador no puede asignarse una a sí mismo.
    -- Mientras no tenga ninguna, no puede publicar fiestas.
    ALTER TABLE users ADD COLUMN IF NOT EXISTS organizer_venue_id INTEGER REFERENCES venues(id);

    -- "category" ya no está limitado a 3 valores fijos (ahora son nombres
    -- de discotecas, con lista abierta) — si la restricción antigua
    -- existe todavía en una base de datos previa, se quita.
    ALTER TABLE events DROP CONSTRAINT IF EXISTS events_category_check;

    -- Únicos que ignoran mayúsculas/minúsculas: "Ibai10" y "ibai10" no
    -- pueden coexistir como nicknames distintos, ni "Sala Vintage" y
    -- "sala vintage" como dos discotecas distintas.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_nickname_lower ON users (LOWER(nickname));
    CREATE UNIQUE INDEX IF NOT EXISTS idx_venues_name_lower ON venues (LOWER(name));
    CREATE UNIQUE INDEX IF NOT EXISTS idx_provinces_name_lower ON provinces (LOWER(name));

    CREATE INDEX IF NOT EXISTS idx_events_organizer ON events(organizer_id);
    CREATE INDEX IF NOT EXISTS idx_tickets_event ON tickets(event_id);
    CREATE INDEX IF NOT EXISTS idx_tickets_buyer ON tickets(buyer_id);
    CREATE INDEX IF NOT EXISTS idx_tickets_order ON tickets(order_id);
    CREATE INDEX IF NOT EXISTS idx_payment_orders_buyer ON payment_orders(buyer_id);
    CREATE INDEX IF NOT EXISTS idx_loyalty_user ON loyalty_transactions(user_id);
    CREATE INDEX IF NOT EXISTS idx_users_residencia ON users(residencia_id);
    CREATE INDEX IF NOT EXISTS idx_events_residencia ON events(residencia_id);
    CREATE INDEX IF NOT EXISTS idx_events_facultad ON events(facultad_id);
    CREATE INDEX IF NOT EXISTS idx_ticket_types_event ON ticket_types(event_id);
    CREATE INDEX IF NOT EXISTS idx_tickets_ticket_type ON tickets(ticket_type_id);
    CREATE INDEX IF NOT EXISTS idx_events_province ON events(province_id);
    CREATE INDEX IF NOT EXISTS idx_merchandise_residencia ON merchandise(residencia_id);
    CREATE INDEX IF NOT EXISTS idx_merch_orders_buyer ON merchandise_orders(buyer_id);
    CREATE INDEX IF NOT EXISTS idx_merch_orders_merch ON merchandise_orders(merchandise_id);
    CREATE INDEX IF NOT EXISTS idx_merch_purchases_buyer ON merchandise_purchases(buyer_id);
    CREATE INDEX IF NOT EXISTS idx_merch_purchases_merch ON merchandise_purchases(merchandise_id);
    CREATE INDEX IF NOT EXISTS idx_residencia_photos_residencia ON residencia_photos(residencia_id);
    CREATE INDEX IF NOT EXISTS idx_users_organizer_venue ON users(organizer_venue_id);
    CREATE INDEX IF NOT EXISTS idx_venue_validators_venue ON venue_validators(venue_id);
    CREATE INDEX IF NOT EXISTS idx_venue_validators_validator ON venue_validators(validator_id);
    CREATE INDEX IF NOT EXISTS idx_venue_rrpp_venue ON venue_rrpp(venue_id);
    CREATE INDEX IF NOT EXISTS idx_venue_rrpp_rrpp ON venue_rrpp(rrpp_id);
    CREATE INDEX IF NOT EXISTS idx_event_rrpp_event ON event_rrpp(event_id);
    CREATE INDEX IF NOT EXISTS idx_event_rrpp_rrpp ON event_rrpp(rrpp_id);
    CREATE INDEX IF NOT EXISTS idx_merchandise_rrpp_merch ON merchandise_rrpp(merchandise_id);
    CREATE INDEX IF NOT EXISTS idx_merchandise_rrpp_rrpp ON merchandise_rrpp(rrpp_id);
  `);
}
