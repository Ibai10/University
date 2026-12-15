import { Router } from "express";

// Páginas públicas (HTML) que exige Google Play: política de privacidad y
// cómo eliminar la cuenta. Se sirven desde el propio backend; cuando el
// dominio de Fiestum esté enlazado, basta con apuntar a estas mismas URLs
// (o copiar el HTML a una web estática).
export const legalRouter = Router();

const APP = "Fiestum";
const CONTACT = process.env.CONTACT_EMAIL || "fiestumspain@gmail.com";
const UPDATED = "diciembre de 2026";

function page(title, body) {
  return `<!doctype html>
<html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · ${APP}</title>
<style>
 body{margin:0;background:#050B1E;color:#F5F1E8;font:16px/1.6 system-ui,sans-serif}
 main{max-width:760px;margin:0 auto;padding:32px 20px 64px}
 h1{color:#E91E8C;font-size:2rem;margin-bottom:.2em} h2{margin-top:1.8em;font-size:1.2rem}
 a{color:#E91E8C} .muted{color:#8B96C4} li{margin:.3em 0}
</style></head><body><main>${body}</main></body></html>`;
}

legalRouter.get("/privacidad", (req, res) => {
  res.type("html").send(
    page(
      "Política de privacidad",
      `<h1>Política de privacidad</h1>
<p class="muted">Última actualización: ${UPDATED}</p>
<p>${APP} es una aplicación para descubrir fiestas y comprar entradas y productos de discotecas, residencias y facultades en España. Esta política explica qué datos tratamos y por qué.</p>

<h2>Datos que recogemos</h2>
<ul>
<li><b>Cuenta:</b> nombre, nickname, correo electrónico y contraseña (guardada cifrada, nunca en claro).</li>
<li><b>Compras:</b> entradas y productos adquiridos, importes, códigos QR y fecha de compra. Los pagos con tarjeta los procesa Redsys; ${APP} no ve ni almacena los datos de tu tarjeta.</li>
<li><b>Puntos de fidelidad</b> asociados a tu cuenta.</li>
<li><b>Fotos:</b> solo si eres organizador y subes una imagen para una fiesta (se accede a tu galería únicamente cuando lo eliges).</li>
<li><b>Cámara:</b> solo para validadores, para escanear entradas en la puerta. No se guardan imágenes.</li>
</ul>

<h2>Para qué los usamos</h2>
<ul>
<li>Crear y gestionar tu cuenta y tus compras.</li>
<li>Enviarte por correo tus entradas y códigos de recuperación de contraseña.</li>
<li>Permitir que el personal de la fiesta valide tu entrada.</li>
<li>Cumplir obligaciones legales y contables.</li>
</ul>

<h2>Con quién los compartimos</h2>
<p>No vendemos tus datos. Usamos proveedores que los tratan por encargo nuestro: alojamiento del servidor y base de datos, envío de correo (Resend) y pasarela de pago (Redsys). La organización de la fiesta ve los datos mínimos de tus entradas (por ejemplo, el nombre asociado a la compra) para gestionar el acceso.</p>

<h2>Conservación</h2>
<p>Conservamos tus datos mientras tengas cuenta. Si la eliminas, borramos tus datos personales (nombre, correo, nickname, contraseña). Los registros de compra se mantienen de forma anónima durante el tiempo que exige la normativa contable y fiscal.</p>

<h2>Tus derechos</h2>
<p>Puedes acceder, rectificar y suprimir tus datos, oponerte a su tratamiento o pedir su portabilidad. Puedes eliminar tu cuenta tú mismo desde la app (Perfil → Eliminar cuenta) o siguiendo <a href="/api/legal/eliminar-cuenta">estas instrucciones</a>. También puedes escribirnos a <a href="mailto:${CONTACT}">${CONTACT}</a>. Si crees que no tratamos bien tus datos, puedes reclamar ante la Agencia Española de Protección de Datos (aepd.es).</p>

<h2>Menores</h2>
<p>${APP} está dirigida a mayores de edad. No recogemos conscientemente datos de menores.</p>

<h2>Contacto</h2>
<p><a href="mailto:${CONTACT}">${CONTACT}</a></p>`
    )
  );
});

legalRouter.get("/eliminar-cuenta", (req, res) => {
  res.type("html").send(
    page(
      "Eliminar cuenta",
      `<h1>Eliminar tu cuenta de ${APP}</h1>
<p class="muted">Última actualización: ${UPDATED}</p>
<h2>Desde la app</h2>
<ol>
<li>Abre ${APP} e inicia sesión.</li>
<li>Ve a <b>Perfil</b> → <b>Eliminar cuenta</b>.</li>
<li>Escribe tu contraseña y confirma.</li>
</ol>
<h2>Sin acceso a la app</h2>
<p>Escribe a <a href="mailto:${CONTACT}">${CONTACT}</a> desde el correo con el que te registraste y eliminaremos tu cuenta.</p>
<h2>Qué se borra y qué se conserva</h2>
<ul>
<li><b>Se borra:</b> tu nombre, nickname, correo, contraseña y tus asignaciones (validador, RRPP, residencia, facultad).</li>
<li><b>Se conserva (anonimizado):</b> el registro de compras, sin ningún dato que te identifique, durante el plazo legal contable y fiscal.</li>
</ul>
<p>La eliminación es inmediata e irreversible. Las entradas aún no usadas dejarán de estar a tu nombre.</p>
<p><a href="/api/legal/privacidad">Política de privacidad</a></p>`
    )
  );
});
