// Devoluciones al cancelar una fiesta.
//
//  - Pedidos pagados con tarjeta (Redsys): se pide la devolución del
//    importe cobrado (lo que de verdad pagó el comprador, ya descontados
//    los puntos canjeados). Si Redsys la acepta, las entradas del pedido
//    pasan a 'refunded' y los puntos se revierten; si la rechaza, el
//    pedido queda 'refund_failed' para reintentarlo.
//  - Entradas vendidas en efectivo por un RRPP (o sin pedido): no hay nada
//    que devolver por tarjeta — pasan a 'refunded' y el RRPP ve en su
//    listado cuánto dinero en efectivo debe devolver.

import { pool } from "./db.js";
import { refundPayment } from "./redsys.js";
import { sendRefundEmail } from "./email.js";

const CONCURRENCY = 5;

// Reserva el pedido para que dos peticiones a la vez no lo devuelvan dos
// veces. Un 'refunding' con más de 10 minutos se considera abandonado
// (p. ej. el servidor se reinició a mitad) y se puede reintentar.
async function claimOrder(orderId) {
  const { rows } = await pool.query(
    `UPDATE payment_orders
     SET status = 'refunding', refund_attempted_at = now(), refund_attempts = refund_attempts + 1
     WHERE id = $1
       AND (status IN ('paid', 'refund_failed')
            OR (status = 'refunding' AND refund_attempted_at < now() - interval '10 minutes'))
     RETURNING *`,
    [orderId]
  );
  return rows[0] || null;
}

export async function refundOrder(orderId) {
  const order = await claimOrder(orderId);
  if (!order) return { skipped: true };

  // Importe 0 (todo pagado con puntos): no hay nada que pedir a Redsys.
  if (order.amount_cents > 0) {
    const result = await refundPayment({ orderCode: order.order_code, amountCents: order.amount_cents });
    if (!result.ok) {
      await pool.query("UPDATE payment_orders SET status = 'refund_failed', refund_response = $1 WHERE id = $2", [
        result.reason,
        order.id,
      ]);
      console.error(`[refund] Redsys rechazó la devolución del pedido ${order.order_code}: ${result.reason}`);
      return { ok: false, orderCode: order.order_code, reason: result.reason };
    }
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "UPDATE payment_orders SET status = 'refunded', refunded_at = now(), refund_response = $1 WHERE id = $2",
      [order.amount_cents > 0 ? "0900" : "sin_importe", order.id]
    );
    await client.query("UPDATE tickets SET status = 'refunded', refunded_at = now() WHERE order_id = $1", [
      order.order_code,
    ]);

    // Puntos: se revierten solo los movimientos que de verdad existen en
    // el historial para este pedido (un pedido que se cobró con la fiesta
    // ya cancelada nunca llegó a ganar ni gastar puntos).
    const { rows: ledger } = await client.query(
      "SELECT reason, SUM(points) AS points FROM loyalty_transactions WHERE order_code = $1 GROUP BY reason",
      [order.order_code]
    );
    const redeemed = Math.abs(Number(ledger.find((r) => r.reason === "ticket_redemption")?.points || 0));
    const earned = Number(ledger.find((r) => r.reason === "ticket_purchase")?.points || 0);
    if (redeemed > 0) {
      await client.query(
        "INSERT INTO loyalty_transactions (user_id, points, reason, order_code) VALUES ($1, $2, 'refund_redemption', $3)",
        [order.buyer_id, redeemed, order.order_code]
      );
    }
    if (earned > 0) {
      // Si ya se gastó parte de esos puntos, solo se retiran los que le quedan.
      const { rows: bal } = await client.query(
        "SELECT COALESCE(SUM(points), 0) AS balance FROM loyalty_transactions WHERE user_id = $1",
        [order.buyer_id]
      );
      const revoke = Math.min(earned, Math.max(Number(bal[0].balance), 0));
      if (revoke > 0) {
        await client.query(
          "INSERT INTO loyalty_transactions (user_id, points, reason, order_code) VALUES ($1, $2, 'refund_purchase', $3)",
          [order.buyer_id, -revoke, order.order_code]
        );
      }
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    // Redsys ya devolvió el dinero pero no pudimos anotarlo: se deja en
    // 'refunding' (no se vuelve a cobrar/devolver sola hasta 10 minutos
    // después) y se avisa en el log para revisarlo a mano.
    console.error(`[refund] DEVUELTO en Redsys pero falló al guardar el pedido ${order.order_code}:`, err.message);
    return { ok: false, orderCode: order.order_code, reason: "devuelto_en_redsys_pero_error_al_guardar" };
  } finally {
    client.release();
  }

  // Aviso por correo (sin bloquear ni romper nada si falla).
  try {
    const [{ rows: buyer }, { rows: event }] = await Promise.all([
      pool.query("SELECT email, name FROM users WHERE id = $1", [order.buyer_id]),
      pool.query("SELECT title FROM events WHERE id = $1", [order.event_id]),
    ]);
    if (buyer[0] && order.amount_cents > 0) {
      sendRefundEmail({
        to: buyer[0].email,
        buyerName: buyer[0].name,
        eventTitle: event[0]?.title || "la fiesta",
        amountCents: order.amount_cents,
        quantity: order.quantity,
      }).catch(() => {});
    }
  } catch {
    /* el correo es opcional */
  }

  return { ok: true, orderCode: order.order_code, amountCents: order.amount_cents };
}

// Entradas sin tarjeta de por medio: efectivo de RRPP o sin pedido.
async function refundOfflineTickets(eventId) {
  const { rows } = await pool.query(
    `UPDATE tickets SET status = 'refunded', refunded_at = now()
     WHERE event_id = $1 AND status IN ('valid', 'used')
       AND (rrpp_sale_type = 'cash' OR order_id IS NULL)
     RETURNING id, rrpp_sale_type, total_cents`,
    [eventId]
  );
  return rows;
}

export async function refundEvent(eventId) {
  const { rows } = await pool.query(
    `SELECT id FROM payment_orders
     WHERE event_id = $1 AND status IN ('paid', 'refund_failed', 'refunding')
     ORDER BY id`,
    [eventId]
  );

  const results = [];
  for (let i = 0; i < rows.length; i += CONCURRENCY) {
    const batch = rows.slice(i, i + CONCURRENCY);
    results.push(...(await Promise.all(batch.map((r) => refundOrder(r.id)))));
  }

  const offline = await refundOfflineTickets(eventId);
  const real = results.filter((r) => !r.skipped);
  return {
    orders: real.length,
    refunded: real.filter((r) => r.ok).length,
    failed: real.filter((r) => !r.ok).length,
    refundedCents: real.filter((r) => r.ok).reduce((sum, r) => sum + (r.amountCents || 0), 0),
    cashTickets: offline.filter((t) => t.rrpp_sale_type === "cash").length,
    failures: real.filter((r) => !r.ok).map((r) => ({ orderCode: r.orderCode, reason: r.reason })),
  };
}
