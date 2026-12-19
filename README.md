# Backend — App de fiestas (graduaciones, universitarias, despedidas)

API REST + PostgreSQL para la app. Pensado para poder alojarse en un
servidor real (Render, Railway...) y no depender de tu ordenador.

## Requisitos

- Node.js **20 o superior**. Comprueba tu versión con `node --version`.
- Una base de datos PostgreSQL. La forma más simple de conseguir una
  gratis, sin instalar nada en tu ordenador, es [Neon](https://neon.tech)
  (ver el paso 0 de abajo) — es la misma que usarás cuando despliegues de
  verdad, así que sirve para local y para producción con la misma cuenta.

## Puesta en marcha

### 0. Consigue una base de datos Postgres (una vez, gratis)

1. Entra en [neon.tech](https://neon.tech) y crea una cuenta (no pide
   tarjeta).
2. Crea un proyecto nuevo. Te da una **cadena de conexión** parecida a:
   `postgres://usuario:contraseña@ep-algo.eu-central-1.aws.neon.tech/neondb?sslmode=require`
3. Cópiala — la necesitas en el paso 2.

### 1. Instalar dependencias

```bash
npm install
```

### 2. Configurar variables de entorno

```bash
cp .env.example .env
```

Abre `.env` y ajusta:
- `JWT_SECRET`: cualquier cadena larga y aleatoria.
- `DATABASE_URL`: pega aquí la cadena de conexión de Neon del paso 0.

### 3. Crear las tablas y los datos de ejemplo

```bash
npm run seed
```

### 4. Arrancar el servidor

```bash
npm run dev
```

Verás `API escuchando en http://localhost:3001`.

### Usuarios de prueba (creados por `npm run seed`)

| Rol         | Email                     | Contraseña   |
|-------------|---------------------------|--------------|
| Organizador | organizador@ejemplo.com   | organiza123  |
| Comprador   | invitado@ejemplo.com      | entrada123   |

## Cómo alojarlo de verdad (que no dependa de tu ordenador)

Con esto tienes una API en internet, con HTTPS, corriendo 24 horas al día
sin que tu ordenador tenga que estar encendido.

### Paso 1: sube el código a GitHub

Si no tienes cuenta de GitHub, créate una en [github.com](https://github.com)
(gratis). Luego, dentro de esta carpeta (`backend`):

```bash
git init
git add .
git commit -m "Primer commit del backend"
```

Crea un repositorio nuevo en GitHub (botón "New" en github.com), y sigue
las instrucciones que te da para conectar tu carpeta con ese repositorio
(algo como `git remote add origin ...` y `git push`).

### Paso 2: despliega en Render

1. Entra en [render.com](https://render.com) y crea una cuenta con tu
   GitHub (así puede ver tus repositorios).
2. "New +" → "Blueprint". Elige el repositorio que acabas de crear. Este
   proyecto ya incluye un `render.yaml`, así que Render configura casi todo
   solo: nombre del servicio, comando de arranque, etc.
3. Te pedirá el valor de `DATABASE_URL` — pega la cadena de conexión de
   Neon del paso 0. `JWT_SECRET` se genera solo, no hace falta que lo
   escribas.
4. Dale a desplegar. En unos minutos tendrás una URL parecida a
   `https://eventos-backend.onrender.com`.
5. Compruébalo abriendo `https://tu-url.onrender.com/api/health` en el
   navegador — debería devolver `{"ok":true,...}`.
6. Entra por SSH/Shell de Render (o simplemente ejecuta `npm run seed` una
   vez apuntando tu `DATABASE_URL` local a la misma base de datos de Neon)
   para tener las fiestas de ejemplo también en producción.

Esa URL (con `/api` al final) es la que tienes que poner en
`EXPO_PUBLIC_API_URL` en el proyecto de la app — mira su README.

### Cosas que conviene saber sobre el plan gratuito de Render

- El servicio gratuito **se "duerme" tras 15 minutos sin tráfico**, y la
  primera petición después tarda ~30-60 segundos en despertar. Normal para
  probarlo tú; molesto si alguien más lo usa a diario. Cuando quieras que
  esté siempre despierto, el plan de pago (unos 7$/mes) lo soluciona.
- **No uses el Postgres gratuito de Render** para esto — caduca a los 30
  días y se borra. Neon es gratis y no caduca, por eso lo recomendamos para
  la base de datos en vez del Postgres del propio Render.

## Sistema de roles

Cuatro roles, guardados en `users.role`:

| Rol | Puede |
|-----|-------|
| `comprador` (por defecto) | Navegar y comprar entradas |
| `organizador` | Todo lo del comprador + publicar/cancelar/validar fiestas — pero solo de la discoteca a la que un admin le haya asignado (ver sección más abajo). No puede borrarlas de forma definitiva, solo cancelarlas — eso queda reservado al admin |
| `validador` | Validar entradas — pero solo de las discotecas donde un organizador o admin lo haya añadido explícitamente (ver "Organizadores asignados a una discoteca"). No puede comprar entradas ni organizar |
| `rrpp` | Todo lo del comprador + vender entradas en efectivo — pero solo de las discotecas donde lo hayan añadido explícitamente (ver sección más abajo) |
| `admin` | Todo, sobre cualquier fiesta (no solo las suyas) + gestionar el rol de otros usuarios |

Nadie puede auto-asignarse `organizador`, `validador` ni `admin` al
registrarse — siempre nace como `comprador`. Para nombrar al primer
administrador sin tocar la base de datos a mano:

1. Añade `ADMIN_EMAIL=tu-email@ejemplo.com` en las variables de entorno
   (local y en Render).
2. Inicia sesión (o regístrate, si esa cuenta es nueva) con ese email.
3. Esa cuenta pasa a `admin` automáticamente en ese mismo momento.

A partir de ahí, entra en el Perfil de la app → "Panel de administración"
para buscar a cualquier otro usuario y cambiarle el rol.

**Importante**: el rol se comprueba en cada petición leyendo la base de
datos, no el token — si un admin te asciende a `organizador`, puedes
publicar fiestas al momento, sin tener que cerrar sesión y volver a
entrar.

## Provincias: filtrar Explorar, obligatorias en cada discoteca

Mismo patrón que las discotecas (una lista abierta, con nombre único),
pero con una diferencia clave a propósito: **solo un admin puede crear
provincias** (`POST /api/provinces`) — un organizador no puede añadir
una nueva al vuelo, ni al crear una discoteca ni al publicar.

- **`GET /api/provinces`** es pública — no hace falta ni haber iniciado
  sesión, rellena tanto el filtro de "Explorar" como el selector al
  crear una discoteca.
- **La provincia de una fiesta ya no se elige al publicarla** — se
  copia automáticamente de la discoteca donde se publica (ver la
  siguiente sección). `POST /api/events` ya no acepta `province_id`
  como parámetro propio.
- **El filtro en `GET /api/events?province_id=`** es opcional y no
  excluyente con los demás filtros (`category`, `q`) — si no se manda
  ninguna provincia, se ven fiestas de todas, exactamente como hasta
  ahora. Si se manda una, solo se ven las de esa.
- **`events.province_id` es nullable a nivel de base de datos** — así
  las fiestas que ya existieran antes de esta función no se rompen ni
  necesitan ningún valor por defecto inventado.

## Provincia y dirección de cada discoteca (solo admin las asigna)

La provincia y la dirección de una fiesta ya no se piden al publicarla
— pertenecen a la propia **discoteca**, y las fija un admin una sola vez
al crearla (o al completarlas después, si la discoteca es antigua).

- **`POST /api/venues` pasó a ser exclusivo de un admin** (antes también
  podía un organizador) — ahora exige `{ name, province_id, address }`,
  los tres obligatorios. Un organizador que lo intente recibe 403.
- **Al publicar una fiesta**, ya no hace falta mandar ni `location` ni
  `province_id` — se leen directamente de la discoteca (`venues.address`
  y `venues.province_id`) según el nombre de discoteca (`category`) que
  tenga la fiesta. `POST /api/events` ya no acepta esos dos campos como
  parámetros propios.
- **Si una discoteca todavía no tiene provincia o dirección asignadas**
  (por ejemplo, una creada antes de esta función), publicar en ella se
  rechaza con un mensaje claro pidiendo que un admin las complete
  primero — no se deja publicar con datos a medias ni con un valor
  inventado.
- **`venues.province_id` y `venues.address` son nullable** a nivel de
  base de datos, solo para no romper discotecas ya existentes — para
  toda discoteca NUEVA, los dos son obligatorios en la práctica.
- **`GET /api/venues`** ahora devuelve, para cada discoteca, su
  `address` y su `province: {id, name}` (o `null` si todavía no la
  tiene) — así el selector de discoteca al publicar puede mostrar de un
  vistazo dónde está cada una, sin tener que abrir nada más.

## Foto por defecto de cada discoteca

Para evitar que un organizador tenga que elegir siempre una foto al
publicar, cada discoteca puede tener una **foto por defecto**
(`venues.default_image_base64`) que sube un admin — al publicar, si el
organizador no elige la suya propia, se usa esa. Si sí elige una, la
suya tiene prioridad y no se toca la de la discoteca.

- **Se pone al crear la discoteca** (`POST /api/venues`, campo opcional
  `default_image`) o **después, en cualquier momento**
  (`PATCH /api/venues/:id/default-image`, body `{ default_image }` —
  `null` la quita). Las dos rutas son solo para admin.
- **La resolución en `POST /api/events`** es simple: `image` (la que
  manda el organizador, si manda alguna) `||` `venues.default_image_base64`
  (la de la discoteca, si tiene) `||` `null` (sin foto, como hasta
  ahora). Se calcula una sola vez, al publicar — cambiar después la foto
  por defecto de la discoteca NO afecta a fiestas ya publicadas, solo a
  las que se publiquen a partir de ese momento.
- Misma validación de tamaño que cualquier otra imagen de la app (4MB
  como máximo, con el mismo `MAX_IMAGE_LENGTH`).
- `default_image_base64` es nullable — una discoteca sin foto por
  defecto (todas las creadas antes de esta función, o una nueva creada
  sin elegir ninguna) simplemente no aporta nada, y el organizador sigue
  teniendo que elegir su propia foto si quiere una.

## Borrar una discoteca (solo admin)

`DELETE /api/venues/:id` — solo si no tiene ninguna fiesta **activa**
(publicada y que todavía no haya terminado; una cancelada o una que ya
pasó no cuenta, esas no bloquean el borrado). Si tiene alguna, responde
409 con un mensaje explicando cuántas y qué hacer: *"No se puede borrar
'X' porque tiene N fiesta(s) activa(s). Cancélala(s) primero, o espera a
que termine(n)."*

Al borrarla:
- **A los validadores que estuvieran asignados no se les toca el
  rol** — solo se borra la asignación a ESA discoteca en concreto
  (`venue_validators`), para que sigan pudiendo usarse si en el futuro
  se les asigna a otra. El RRPP ya no se asigna por discoteca (ver "Un
  RRPP solo vende de las fiestas donde lo hayan añadido" más abajo), así
  que borrar una discoteca no le afecta en nada a ningún RRPP.
- **Al organizador que la tuviera asignada** se le deja sin discoteca
  asignada (`organizer_venue_id = NULL`) — como si un admin se la
  quitara desde el panel — pero sigue siendo organizador.
- Los eventos ya creados con esa categoría no se tocan ni se borran (la
  categoría de un evento es texto libre, no una referencia a la tabla
  `venues`) — solo desaparece la entrada de la lista de discotecas.

## Borrar una residencia (solo admin)

`DELETE /api/residencias/:id` — mismo espíritu que borrar una discoteca,
pero con dos condiciones en vez de una. Solo se puede si:

1. **No tiene ninguna fiesta activa** — igual que con las discotecas
   (publicada y todavía sin terminar; cancelada o ya pasada no cuenta).
2. **Todo su merchandising ya está entregado** — ninguna unidad comprada
   en estado `valid` (pendiente de recoger). Si hay alguna, responde 409:
   *"No se puede borrar 'X' porque tiene N unidad(es) de merchandising
   sin entregar todavía. Entrégala(s) primero."*

Si ambas condiciones se cumplen:
- **Los eventos que fueran exclusivos de esa residencia no se tocan ni se
  borran** — solo dejan de ser exclusivos (`events.residencia_id =
  NULL`), pasan a ser públicos. Esto solo puede afectar a fiestas
  canceladas o ya pasadas, porque las activas ya bloquearon el borrado.
- **Los productos de su catálogo tampoco se borran** — se quedan sin
  residencia (`merchandise.residencia_id = NULL`, columna que se hizo
  nullable justo para esto), y con ellos se conserva intacto el
  historial de quien ya los compró: sigue viéndolos en "Mis productos"
  con su nombre, su imagen y su estado, aunque la residencia ya no
  exista. Es la misma idea que "borrar" una fiesta cancelada: no se
  destruye nada que ya le importe a alguien.
- **Las fotos sí se borran del todo** — no hay ningún historial de compra
  o participación que proteger ahí.
- **A quien perteneciera a esta residencia** se le deja sin residencia
  asignada (`users.residencia_id = NULL`) — no se toca su cuenta ni su
  rol.

## Otras fiestas: panorama general para el admin

Un admin ya veía todas las fiestas en el listado público de "Explorar",
pero ahí solo se muestra lo que vería cualquier comprador (precio,
disponibilidad) — no las estadísticas de gestión que solo ve el
organizador de cada una (cuántas vendidas, cuántas validadas, ingresos).
`GET /api/events/others` reúne justo eso, para todas las fiestas de
**otros** organizadores (las tuyas propias siguen estando en
`GET /api/events/mine`, no se duplican aquí):

- Devuelve las mismas estadísticas (`sold`, `validated`, `soldViaRrpp`,
  `available`) que ya calcula `withAvailability` para cualquier fiesta —
  el admin la ve "como si fuera suya".
- Incluye `organizerName` y `organizerNickname` (con un JOIN a `users`),
  para saber de un vistazo quién organizó cada una.
- El admin puede cancelarla o borrarla desde aquí exactamente igual que
  si estuviera en su propio "Mis fiestas" — la comprobación de permisos
  (`canManageEvent`) ya daba acceso total a cualquier fiesta para un
  admin, esto solo añade la pantalla para verlas y gestionarlas todas
  juntas sin tener que entrar cuenta por cuenta.

## Organizadores asignados a una discoteca

Un organizador **no puede borrar fiestas de forma definitiva** — solo
cancelarlas (`PATCH /api/events/:id/cancel`). Borrar (`DELETE
/api/events/:id`) es solo para un admin, sobre cualquier fiesta, sea suya
o de cualquier otro organizador. Es a propósito: así siempre queda un
registro consultable de cuántas entradas se vendió cada fiesta, aunque
sea años después — un organizador no puede hacerlo desaparecer sin más.
Cancelar sigue disponible para cualquiera de los dos, sin cambios: la
fiesta deja de venderse pero se conserva igual.

Un organizador ya no puede publicar para cualquier discoteca — solo para
la que un admin le haya asignado, y solo ve/gestiona lo de esa discoteca,
no lo del resto.

- **Solo un admin asigna la discoteca** de un organizador, desde el panel
  de administración (`GET`/`PATCH /api/admin/organizadores`) — un
  organizador nunca puede asignársela a sí mismo ni cambiarla.
- **Mientras no tenga ninguna asignada, no puede publicar fiestas** —
  `POST /api/events` responde con un 403 y un mensaje claro pidiendo que
  un admin le asigne una.
- **La discoteca se fuerza en el servidor**, no solo se oculta en la
  app — aunque alguien manipulara la petición para pedir otra discoteca
  distinta, el backend ignora eso y usa siempre la discoteca asignada de
  verdad.
- **"Mis fiestas" ya no es "lo que yo he publicado"** — es "lo de mi
  discoteca". Si dos organizadores están asignados a la misma discoteca
  (por ejemplo, dos personas del mismo local), cualquiera de los dos ve,
  cancela, borra y valida las entradas de las fiestas de esa discoteca,
  las haya publicado quien las haya publicado. Un admin, en cambio, sigue
  viendo aquí solo las que ha publicado él mismo (para eso ya tiene
  acceso a todo lo demás desde otros sitios).
- Un admin sigue pudiendo gestionar cualquier fiesta de cualquier
  discoteca, como siempre.

### Validadores asignados a una discoteca

De la misma forma, un `validador` ya no puede validar entradas de
cualquier fiesta — solo de las discotecas donde un organizador (el de esa
discoteca) o un admin lo haya añadido explícitamente.

- **El organizador de una discoteca busca validadores por nombre**
  (`GET /api/venues/:id/validators/search?q=`) entre todas las cuentas
  con rol `validador`, y los añade o quita de su discoteca — solo de la
  suya, no puede tocar la lista de otra (`GET`/`POST`/`DELETE
  /api/venues/:id/validators`).
- **Un admin puede hacer lo mismo para cualquier discoteca**, no solo la
  suya (si es que tuviera una asignada).
- **Un mismo validador puede estar añadido a varias discotecas** — por
  ejemplo, alguien que hace de puerta en más de un sitio.
- El organizador de esa discoteca sigue pudiendo validar sus propias
  entradas siempre, sin necesidad de añadirse a sí mismo a ninguna lista
  — esta lista es específicamente para el rol `validador`.

## Comprar merchandising (funciona como las entradas)

El merchandising de una residencia ya se compra de verdad, reutilizando
casi todo el sistema que ya tenían las entradas — mismo Redsys, mismo
patrón de "una unidad, un código, un QR", mismo email de confirmación.

- **`payment_orders`/`tickets` tienen su equivalente**:
  `merchandise_orders` (el pedido, pendiente → pagado/fallido) y
  `merchandise_purchases` (una fila por unidad comprada, con su propio
  código — si compras 3 gorras, son 3 filas, para poder recogerlas por
  separado si hace falta).
- **El mismo webhook de Redsys** (`POST /api/payments/notify`) sirve para
  los dos tipos de pedido — busca primero en `payment_orders`, y si no lo
  encuentra, en `merchandise_orders`. La firma, la verificación y la
  idempotencia son exactamente las mismas.
- **Solo puede comprar quien pertenezca a esa residencia** (o un admin) —
  mismo criterio que ya tenía el catálogo para solo poder *verlo*, ahora
  también aplica a comprarlo.
- **Stock opcional** (`stock` en `merchandise`, `NULL` = sin límite) — se
  calcula igual que el aforo de un evento, restando lo ya comprado. Se
  vuelve a comprobar en el momento de confirmar el pago, no solo al
  iniciarlo, por si acaso se agotó mientras tanto.
- **`GET /api/me/merchandise`** es el equivalente de `/me/tickets` — cada
  unidad comprada con su código, para que la app tenga su propia sección
  de "Mis productos".
- **El admin ve cuántas se han vendido y cuántas entregado, por
  producto** — igual que "vendidas/validadas" en una fiesta.
  `GET /api/residencias/:id/merchandise` incluye `sold` y `delivered`
  cuando quien pregunta es admin (se omiten para un comprador normal
  mirando el catálogo, es información de gestión, no de compra).
- **La entrega/recogida se valida como una entrada**:
  `POST /api/merchandise-purchases/:code/checkin` marca una unidad como
  entregada (solo admin) — con el mismo bloqueo de "ya se entregó antes"
  que ya tenían las entradas. También hay una página pública con el QR
  (`GET /api/merchandise-purchases/:code/view`), a la que enlaza el email
  de confirmación.
- **No se ganan ni se canjean puntos de fidelidad** en una compra de
  merchandising — el sistema de puntos, de momento, sigue siendo
  específico de las entradas.

## RRPP: vender entradas en efectivo

Un `rrpp` es exactamente un comprador normal (navega, compra, tiene sus
propios puntos y sus propias entradas), más una capacidad extra: vender
entradas en efectivo a otras personas, sin que se cobre nada por la
plataforma — el dinero lo cobra el RRPP en persona.

- **`GET /api/users/search?q=`** busca gente por nombre o nickname, para
  que el RRPP encuentre a quién venderle. A propósito **no devuelve el
  email** — un RRPP no es un admin, no debería poder ver el correo de
  cualquiera solo con buscar.
- **`POST /api/events/:id/cash-sale`** recibe una lista de ids de
  compradores (`buyer_ids`) ya elegidos en la app, y crea **una entrada
  individual por cada persona** — mismo patrón de "una fila, un código,
  un QR" que ya usa el resto de la app. Comprueba el aforo real antes de
  crear nada, igual que las demás formas de comprar.
- **Cada persona recibe su propia entrada exactamente como si la hubiera
  comprado ella misma**: su propio email con el QR, y aparece en su
  propio "Mis entradas" — el RRPP no se queda con ninguna entrada para sí
  mismo (a menos que se incluya a sí mismo en la lista, que también es
  válido).
- **No se ganan puntos de fidelidad** en una venta en efectivo — no hay
  ningún pago real verificable por la plataforma del que calcularlos (el
  dinero no pasa por aquí). Cada entrada guarda `sold_by_rrpp_id` (quién
  la vendió), y las estadísticas de cada fiesta (`GET /api/events/mine`)
  incluyen `soldViaRrpp` — cuántas de las vendidas fueron en efectivo,
  para diferenciarlas del resto.
- **El organizador (o admin) puede ver el desglose por RRPP** de una
  fiesta en concreto — `GET /api/events/:id/rrpp-sales` agrupa las
  ventas en efectivo por quién las vendió, para saber cuántas ha vendido
  cada RRPP, no solo el total.
- Un admin puede hacer lo mismo que un RRPP (buscar y vender en
  efectivo), para cualquier fiesta, sin ninguna restricción de discoteca.

### Un RRPP solo vende de las fiestas donde lo hayan añadido

A diferencia de un validador (que sigue siendo por discoteca), un RRPP
ya **no** se asigna a una discoteca entera — se asigna a una **fiesta en
concreto**, en `event_rrpp`. Así, un RRPP no puede vender entradas de
todas las fiestas de un sitio, solo de las que un organizador (el que
gestiona esa fiesta) o un admin le hayan asignado explícitamente, una
por una.

- **Quién puede asignar el rol RRPP**: un organizador (o admin) puede
  darle este rol a alguien — pero **solo este rol en concreto**, nunca
  otro. Está resuelto de forma unificada: al buscar gente para añadir a
  la lista de RRPP de una fiesta
  (`GET /api/events/:id/rrpp/search?q=`), si la persona encontrada
  todavía es un `comprador` normal, añadirla
  (`POST /api/events/:id/rrpp`) la convierte en `rrpp` **y** la asigna a
  esa fiesta en la misma acción. Si la cuenta ya tiene otro rol
  (organizador, validador o admin), se rechaza — un organizador no puede
  tocar esos roles, ni siquiera de forma indirecta.
- **Un organizador solo gestiona el RRPP de las fiestas que puede
  gestionar** (`canManageEvent` — las de su propia discoteca asignada) —
  no puede tocar las de otro organizador (403). Un admin puede gestionar
  las de cualquiera.
- **Quitar a alguien de la lista de una fiesta no le retira el rol
  RRPP** — podría estar asignado a otra fiesta, o el organizador solo
  estar reorganizando su equipo para esta en concreto. Retirar el rol
  del todo sería una acción aparte (ya disponible para un admin desde el
  panel general de usuarios).
- Un mismo RRPP puede estar asignado a varias fiestas a la vez, sean de
  la misma discoteca o de discotecas distintas.
- **`venue_rrpp` (la tabla vieja, por discoteca) se queda en la base de
  datos sin usarla ningún código** — no se ha borrado, solo para no
  arriesgar un `DROP TABLE`, pero ninguna ruta la consulta ya. Si alguna
  vez se quiere limpiar del todo, es seguro hacerlo.
- **`GET /api/events` y `GET /api/events/:id` exponen `isAssignedRrpp`**
  para quien pregunta, si es RRPP — la app lo usa para decidir si mostrar
  el botón de "Compra en efectivo" en el detalle de una fiesta. Antes
  ese botón se mostraba solo mirando el rol (cualquier RRPP lo veía en
  cualquier fiesta), y el backend rechazaba la venta igualmente al
  intentarla — correcto por dentro, pero engañoso de cara al usuario, que
  veía un botón que luego no funcionaba. Ahora el botón solo aparece
  donde de verdad se puede vender.

### Un RRPP también puede vender merchandising en efectivo (por producto)

Mismo patrón exacto que con las fiestas, pero aplicado a cada **producto**
en concreto en vez de a cada fiesta — un RRPP no puede vender en efectivo
todo el catálogo de una residencia o facultad, solo los productos donde
un admin lo haya asignado explícitamente, uno por uno.

- **`merchandise_rrpp`** es la tabla de asignación — calco exacto de
  `event_rrpp`, pero con `merchandise_id` en vez de `event_id`. Montada
  en `routes/merchandiseRrpp.js`, en `/api/merchandise` (no en
  `residencias.js` ni `facultades.js`, porque un producto ya tiene un id
  único sea de una residencia o de una facultad — no hace falta saber a
  cuál pertenece para gestionar su RRPP).
- **Solo un admin gestiona el RRPP de un producto** (a diferencia de las
  fiestas, donde un organizador también podía) — porque solo un admin
  crea y gestiona merchandising en general, nunca un organizador.
  `GET/POST/DELETE /api/merchandise/:id/rrpp` y
  `GET /api/merchandise/:id/rrpp/search?q=`, mismo comportamiento que sus
  equivalentes de fiestas (si la persona añadida era `comprador`, se
  convierte en `rrpp` al momento; quitarla no le retira el rol).
- **`POST /api/merchandise/:id/cash-sale`** crea la compra al momento,
  sin pasar por Redsys — descuenta stock igual que cualquier otra compra,
  y manda el email con el código de recogida. A diferencia de la venta en
  efectivo de entradas (varias personas, 1 unidad cada una), aquí es **una
  persona + una cantidad** (`{ buyer_id, quantity }`) — tiene más sentido
  cuando alguien paga en persona por, por ejemplo, 2 sudaderas de una vez.
- **`merchandise_purchases.sold_by_rrpp_id`** guarda quién la vendió —
  mismo campo que ya tiene `tickets`, pero aquí no hace falta distinguir
  tipo (`rrpp_sale_type`) porque el merchandising, de momento, no admite
  atribución por nickname en la compra normal, solo venta en efectivo.
- **`GET /api/residencias/:id/merchandise` y
  `GET /api/facultades/:id/merchandise` exponen `isAssignedRrpp`** por
  producto — mismo patrón que las fiestas, para que la app sepa en qué
  productos mostrar el botón "Vender en efectivo".
- **`GET /api/merchandise/rrpp-sales`** es una vista global, solo para
  admin — a diferencia de todo lo anterior (que es por producto), esta
  agrupa **todas** las ventas en efectivo de merchandising por RRPP, sea
  el producto de una residencia o de una facultad, para tener un vistazo
  completo de quién ha vendido qué sin tener que entrar producto por
  producto. Responde una fila por cada combinación (RRPP, producto):
  `{ rrppId, rrppName, rrppNickname, merchandiseId, merchandiseName,
  orgName, orgKind, count }` — `orgKind` es `'residencia'` o `'facultad'`,
  según a cuál pertenezca el producto.
- **`GET /api/me/merchandise-rrpp-sales`** es la versión personal de esa
  misma idea — cualquier RRPP puede consultar sus PROPIAS ventas de
  merchandising (filtrado por `sold_by_rrpp_id = req.user.id`, sin exigir
  rol admin), igual que ya existía `GET /api/me/rrpp-sales` para sus
  ventas de entradas. La app las junta en la misma pantalla "Mis ventas",
  con pestañas "Entradas" y "Productos".

### Atribuir una compra normal a un RRPP, por nickname

Además de la venta en efectivo, un RRPP también puede ganarse la venta de
una compra **normal** (con tarjeta, por Redsys) — sin necesidad de
enlaces especiales ni dominios propios: el comprador simplemente escribe
el nickname del RRPP al pagar.

- **`POST /api/events/:id/purchase`** y **`POST /api/events/:id/pay`**
  aceptan un `rrpp_code` opcional (el nickname). Si se manda, se valida
  al momento con el mismo criterio que la venta en efectivo — tiene que
  existir, ser una cuenta `rrpp` de verdad, y estar asignada a ESTA
  fiesta en concreto (`event_rrpp`) — y si no cumple algo, se rechaza
  con un mensaje claro (para que el comprador pueda corregir el nickname
  antes de pagar, no después).
- **Con Redsys, la atribución se guarda en el propio pedido**
  (`payment_orders.sold_by_rrpp_id`) desde que se inicia el pago — las
  entradas todavía no existen en ese momento (se crean al confirmar la
  notificación del banco), así que hace falta guardarla ahí para poder
  ponérsela luego a cada entrada cuando `confirmPaidOrder` las crea de
  verdad.
- **Ambas vías comparten el mismo `tickets.sold_by_rrpp_id`**, pero se
  distinguen con `tickets.rrpp_sale_type` (`'cash'` o `'referral'`) —
  así se pueden ver juntas (el total de un RRPP) o separadas (cuánto ha
  vendido en efectivo frente a por nickname). Las entradas vendidas antes
  de que existiera esta distinción se quedan con `rrpp_sale_type = NULL`
  — cuentan para el total, pero no se les puede asignar un tipo con
  seguridad a estas alturas, así que no se les inventa uno.
- **`GET /api/events/:id/rrpp-sales`** y **`GET /api/me/rrpp-sales`**
  devuelven, además del total (`count`), el desglose `cashCount` y
  `referralCount` para cada fiesta/RRPP — para diferenciar de un vistazo
  cuánto se vendió de cada forma.

## Residencias de estudiantes

Una residencia es un grupo cerrado con su propio código de acceso: quien
lo introduce pasa a ver, además del listado público normal, las fiestas
que se hayan marcado como exclusivas de esa residencia — nadie más las ve.

- **Solo un admin puede crear una residencia** (`POST /api/residencias`),
  y al crearla se genera un código único al momento (8 caracteres, sin
  0/O ni 1/I para que no se confundan al escribirlo a mano).
- **Cualquier usuario se une con ese código** (`POST /api/residencias/join`)
  — pasa a guardarse en `users.residencia_id`. Puede salir cuando quiera
  (`POST /api/residencias/leave`) o unirse a otra distinta más adelante
  (el código nuevo simplemente sustituye al anterior).
- **Solo un admin puede marcar una fiesta como exclusiva** de una
  residencia al publicarla (`POST /api/events` admite un `residencia_id`
  opcional) — un organizador normal solo publica fiestas públicas.
- **La visibilidad se aplica en dos sitios**: el listado (`GET
  /api/events`) simplemente no incluye las fiestas exclusivas de
  residencias a las que no perteneces, y el detalle de una fiesta
  concreta (`GET /api/events/:id`) también lo comprueba — no basta con no
  aparecer en el listado, tampoco se puede abrir directamente por su id.
  Un admin sí ve todo, sea de la residencia que sea.
- **`category` (el nombre de la discoteca) y `residencia_id` son cosas
  independientes** — una fiesta exclusiva de una residencia sigue
  teniendo su discoteca/sala normal, la residencia solo decide quién
  puede verla, no dónde se celebra.
- **Cada residencia tiene su propio catálogo de merchandising** (sudaderas,
  camisetas...) — **ya se puede comprar de verdad con Redsys**, ver la
  sección dedicada más abajo. Solo un admin añade o borra productos
  (`POST`/`DELETE /api/residencias/:id/merchandise`); solo quien
  pertenezca a esa residencia (o un admin) puede verlo y comprarlo
  (`GET /api/residencias/:id/merchandise`) — mismo criterio de
  visibilidad que las fiestas exclusivas.
- **Cada residencia tiene también su propia galería de fotos**, con el
  mismo criterio de acceso — solo admin sube o borra fotos
  (`POST`/`DELETE /api/residencias/:id/photos`), solo quien pertenezca a
  la residencia (o un admin) las ve (`GET /api/residencias/:id/photos`).
  A diferencia del merchandising, no tiene nombre ni precio — solo la
  imagen y un pie de foto opcional (`caption`).

**Dos fallos reales que se corrigieron construyendo esto, por si te
resulta útil el porqué**:
1. El listado de fiestas (`GET /api/events`) daba por hecho que un admin
   siempre vería todo, pero solo lo comprobaba en el detalle de una
   fiesta individual, no en el propio listado — un admin que no
   pertenecía a la residencia en cuestión no veía sus fiestas exclusivas
   tampoco. Ya corregido en ambos sitios.
2. Más importante: la app pedía el listado de fiestas **sin mandar la
   sesión del usuario** (era una llamada pensada como pública desde el
   principio, de antes de que existieran las residencias) — así que el
   backend nunca sabía quién preguntaba, para nadie, ni admin ni
   comprador. `fetchEvents()` en el frontend ahora manda el token si lo
   tiene.

## Facultades

Mismo concepto que una residencia, pero para facultades — módulo
independiente a propósito (no reutiliza `residencias`, tiene su propia
tabla, su propio código, su propio catálogo y su propia galería), aunque
funciona exactamente igual por dentro y comparte toda la infraestructura
de merchandising/pagos ya construida para residencias:

- **Solo un admin puede crear una facultad** (`POST /api/facultades`),
  con el mismo generador de código único de 8 caracteres.
- **Cualquier usuario se une con ese código** (`POST /api/facultades/join`)
  — se guarda en `users.facultad_id`. Puede salir (`POST
  /api/facultades/leave`) o unirse a otra distinta más adelante.
- **Solo un admin puede marcar una fiesta como exclusiva** de una
  facultad al publicarla (`POST /api/events` admite un `facultad_id`
  opcional, además del `residencia_id` que ya existía).
- **Una fiesta puede ser exclusiva de una residencia, de una facultad,
  de las dos a la vez, o de ninguna** — la visibilidad se calcula
  combinando ambas condiciones con OR: si perteneces a AL MENOS UNA de
  las que tenga puestas, la ves (no hace falta pertenecer a las dos si
  la fiesta solo exige una). Mismo doble punto de comprobación que ya
  tenían las residencias (el listado y el detalle individual).
- **El merchandising y las fotos son la MISMA infraestructura que ya
  usan las residencias** — la tabla `merchandise` tiene tanto
  `residencia_id` como `facultad_id` (nullable los dos, un producto
  pertenece a una discoteca... a una residencia o a una facultad, no a
  las dos a la vez), y las rutas de `facultades.js` son prácticamente un
  calco de las de `residencias.js`, con el mismo criterio de acceso
  (`GET/POST/DELETE /api/facultades/:id/merchandise`,
  `GET/POST/DELETE /api/facultades/:id/photos`).
- **Borrar una facultad** sigue exactamente las mismas reglas que borrar
  una residencia: no se puede si tiene alguna fiesta activa, ni si tiene
  merchandising sin entregar — y al borrarla, los productos y las fiestas
  no se destruyen, solo se quedan sin facultad asociada (igual que ya
  pasaba con residencias); las fotos sí se borran del todo.

## Pago con tarjeta (Redsys / TPV Virtual)

Redsys es el sistema que usan la mayoría de bancos españoles (Santander,
BBVA, CaixaBank, Sabadell...) para cobrar con tarjeta. Funciona por
**redirección**: la persona paga en la página del banco, no dentro de tu
app ni de tu web — así nunca ves ni guardas un número de tarjeta.

### Cómo funciona el flujo

1. La app llama a `POST /api/events/:id/pay`. Esto **no crea ninguna
   entrada todavía** — solo registra un "pedido" en estado `pending` y
   devuelve una URL.
2. La app abre esa URL en el navegador del móvil. Es una página nuestra
   que arma el formulario de Redsys (firmado) y lo envía sola — de ahí
   pasa ya a la página real del banco.
3. La persona paga (o cancela) en la página del banco.
4. Redsys avisa **a nuestro servidor directamente** (no al móvil) en
   `POST /api/payments/notify`, con los datos firmados. Solo cuando esta
   notificación llega y su firma es válida, se crean las entradas de
   verdad — una fila por entrada, igual que en el resto de la app.
5. Mientras tanto, la app pregunta `GET /api/payments/:orderCode/status`
   cada pocos segundos hasta ver `paid` (o `failed`), y entonces muestra
   la confirmación con las entradas ya creadas.

### Probarlo ahora mismo, sin esperar al banco

Redsys publica unas credenciales de **prueba** oficiales que funcionan
sin tener todavía un contrato de TPV Virtual — por eso, si no rellenas
nada en las variables `REDSYS_*`, el backend las usa automáticamente. Para
probar un pago de principio a fin:

- **Tarjeta que simula un pago aprobado**: `4548 8120 4940 0004`,
  caducidad `12/34`, CVC `123`.
- **Tarjeta que simula un pago denegado**: `1111 1111 1111 1117`.

### Pasar a cobros reales

Cuando tu banco te dé las credenciales de tu TPV Virtual (código de
comercio, terminal y clave secreta), rellena estas tres variables y
cambia el entorno — no hace falta tocar ni una línea de código:

```
REDSYS_ENVIRONMENT=production
REDSYS_MERCHANT_CODE=tu-codigo-real
REDSYS_TERMINAL=tu-terminal-real
REDSYS_SECRET_KEY=tu-clave-secreta-real
```

Para conseguir esas credenciales: se piden **a tu banco** (no a Redsys
directamente), como parte de contratar un "TPV Virtual" — normalmente
piden tener actividad y web operativa (aviso legal, política de
privacidad). El banco primero te da credenciales de _pruebas_ para que
verifiques que todo funciona (que es justo lo que ya tienes montado y
probado), y cuando confirmes que va bien, te da las de producción.

### Cosas que conviene saber

- **`POST /api/events/:id/purchase` (el que ya teníamos) se queda tal
  cual**, sin pago real — sigue siendo útil para pruebas rápidas o
  sembrar datos, pero la app ya no lo usa para comprar de verdad.
- **La notificación de Redsys es la única fuente de verdad.** Lo que le
  pase al navegador del cliente (si cierra la pestaña, si su móvil se
  queda sin batería a mitad de pago...) no importa — en cuanto Redsys
  confirme al servidor, las entradas se crean igualmente.
- **Es resistente a reintentos**: si Redsys manda la misma notificación
  dos veces (a veces pasa), la segunda no crea entradas duplicadas — se
  detecta que el pedido ya se procesó y se ignora.
- **Vuelve a comprobar el aforo en el momento de la confirmación**, no
  solo al iniciar el pago — por si ha pasado tiempo y alguien más agotó
  las entradas mientras tanto. Si eso ocurriera (pago aprobado pero sin
  aforo ya), el pedido queda marcado como fallido y anotado en los logs
  para gestionar un reembolso a mano — es un caso raro, pero puede pasar
  sin una reserva temporal de aforo (mejora anotada más abajo).

## Hora de fin: los QR dejan de validar cuando acaba la fiesta

Al publicar, además de la hora de inicio ahora hace falta también una
**hora de fin** (`end_time`, obligatoria para fiestas nuevas) — a partir
de ese momento, `POST /api/tickets/:code/checkin` rechaza el código con
*"La fiesta ya ha terminado. Este código ya no es válido."*, para que las
entradas no se queden válidas para siempre.

- **Salto de madrugada**: como la mayoría de estas fiestas empiezan de
  noche y acaban de madrugada del día siguiente, si la hora de fin es
  "menor" que la de inicio (p. ej. de 23:00 a 06:00), se entiende
  automáticamente que el fin es al día siguiente — no hay que indicarlo
  a mano. Si organizas algo de día (10:00 a 18:00), no hay salto.
- **Zona horaria**: el cálculo se hace siempre en hora de España
  (`Europe/Madrid`, en `eventTiming.js`), sea cual sea la zona horaria en
  la que corra el servidor — Render, por ejemplo, corre en UTC. Se tiene
  en cuenta el cambio de hora de verano/invierno automáticamente.
- **Compatibilidad con fiestas ya creadas**: las que existían antes de
  esta función se quedan con `end_time = NULL` — para esas, los QR siguen
  sin caducar nunca, exactamente como se comportaban hasta ahora. Nada
  se rompe de golpe.
- **Orden de prioridad de mensajes**: si una entrada ya se había validado
  antes Y la fiesta además ya terminó, se sigue mostrando "ya se validó
  antes" — es el aviso más útil para quien está en la puerta (indica
  posible reutilización), no "la fiesta ya terminó".
- **En "Mis entradas"** (`GET /api/me/tickets`), cada entrada trae un
  campo derivado `expired` (no se guarda en la base de datos, se calcula
  al vuelo) — `true` cuando sigue en estado `valid` pero su fiesta ya
  terminó sin haberse llegado a usar nunca. Una entrada ya `used` no se
  marca como caducada, aunque la fiesta también haya terminado — ya tiene
  su propio estado definitivo.

## Comisión sobre el precio de la entrada

Al publicar, el organizador (o admin) pone el precio **base** de la
entrada, y elige una comisión de entre **0% y 20%** (por defecto **6%**) — se suma encima del
precio base para dar el precio final, que es el que de verdad paga quien
compra.

- `price_cents` sigue siendo, como siempre, el precio final — todo lo
  que ya usa ese campo (el cobro real, los ingresos que se ven en "Tus
  fiestas", el importe que se manda a Redsys) sigue funcionando sin
  ningún cambio, porque sigue siendo el mismo precio de siempre, ya con
  la comisión aplicada.
- `base_price_cents` y `commission_percent` son nuevos, y solo están para
  guardar el desglose de cómo se llegó a ese precio final — de dónde
  salió, no cambian el comportamiento de cobro en ningún otro sitio.
- El cálculo es `price_cents = round(base_price_cents * (1 +
  commission_percent / 100))`, y se hace en el servidor al crear la
  fiesta — el precio final que ve el organizador al publicar (y el que
  paga después el comprador) son siempre el mismo número exacto.
- Si no se manda `commission_percent`, se asume `0` — ninguna fiesta ya
  creada antes de esta función se ve afectada, su precio final se queda
  exactamente igual que estaba.

## Varios tipos de entrada por fiesta (Normal, VIP...)

Una fiesta ya no tiene un único precio y un único aforo — tiene uno o
más **tipos de entrada** (`ticket_types`), cada uno con su propio
nombre, precio (con el mismo desglose base/comisión de arriba, pero por
tipo), y aforo. El aforo y las ventas de un tipo nunca se mezclan con
los de otro: agotar el "VIP" no afecta en nada a la disponibilidad del
"Normal".

- **Toda fiesta se crea SIEMPRE con un tipo "Normal"**, con el precio y
  el aforo que se piden en el propio `POST /api/events` — el formulario
  de publicar no cambia de raíz, y desde el primer momento hay algo que
  vender. Los demás tipos ("VIP", "Reducida"...) se añaden después.
- **`GET/POST/PATCH/DELETE /api/events/:id/ticket-types`** — gestionar
  los tipos de una fiesta ya publicada, solo el organizador de esa
  fiesta o admin (mismo criterio que `canManageEvent`, el que ya usan
  cancelar/borrar/RRPP). Al editar, el aforo nunca se puede bajar por
  debajo de lo ya vendido de ese tipo. Al borrar: nunca se puede dejar
  una fiesta sin ningún tipo (siempre tiene que quedar al menos uno), y
  no se puede borrar un tipo que ya tenga alguna entrada vendida.
- **Las tres formas de conseguir una entrada** (compra instantánea,
  pago real con Redsys, venta en efectivo de un RRPP) ahora exigen un
  `ticket_type_id` — se valida que pertenezca a esa fiesta, se
  comprueba el aforo de ESE tipo en concreto (no el de la fiesta
  entera), y el precio que se cobra es el de ese tipo. Con Redsys, el
  tipo elegido se guarda en el pedido pendiente (`payment_orders.ticket_type_id`)
  desde que se inicia el pago, y se vuelve a comprobar su aforo al
  confirmarse — por si alguien más agotó ese tipo mientras tanto.
- **`GET /api/events` y `GET /api/events/:id`** exponen `ticketTypes` en
  cada fiesta — la lista completa de sus tipos, cada uno ya con
  `sold`/`validated`/`available` calculados. Los campos `price_cents` y
  `capacity` a nivel de fiesta se conservan (el precio del tipo
  "Normal", y la suma de aforos) solo para no romper nada que ya los
  lea directamente — pero ya no son la fuente de verdad para cobrar ni
  para comprobar aforo, eso siempre se hace por tipo.
- **Una fiesta creada ANTES de esta función no tiene ningún tipo** —
  `ticketTypes: []`. No se le inventa uno con datos que no existían
  entonces; simplemente no se puede comprar hasta que un admin u
  organizador le añada uno manualmente desde la gestión de tipos.
- `tickets.ticket_type_id` es nullable, por el mismo motivo: las
  entradas ya vendidas antes de esta función no tienen tipo asociado
  (se muestran sin él), pero toda entrada NUEVA sí lo lleva siempre.
- El email de confirmación, el checkin en la puerta, y la página
  pública de una entrada (`/api/tickets/:code/view`) ahora también
  muestran el nombre del tipo, cuando lo tiene.

## No se puede comprar tras la hora de fin

Una fiesta se puede comprar hasta su hora de fin (`end_time`) — a partir
de ahí, ya no, en ninguno de los tres caminos por los que se puede crear
una entrada: la compra instantánea de pruebas, el pago real con Redsys,
y la venta en efectivo de un RRPP. Los tres devuelven 409 con
`{ error: "...", eventEnded: true }` si se intenta.

- Usa la misma función (`hasEventEnded`, en `eventTiming.js`) que ya
  bloqueaba la validación de entradas en la puerta — misma lógica de
  zona horaria (Europe/Madrid) y de salto de madrugada, sin duplicar
  nada.
- **La fiesta no desaparece del listado** al terminar — `GET
  /api/events` la sigue devolviendo igual, solo que con `hasEnded: true`
  en el objeto. Es la app la que decide qué mostrar con ese dato (ver su
  README) — el backend no oculta nada por su cuenta.
- Con Redsys hay una salvedad a propósito: el bloqueo se comprueba **al
  iniciar el pago**, no al confirmarlo. Si alguien empieza a pagar justo
  antes de que termine la fiesta y el banco tarda unos segundos en
  confirmar, la entrada se crea igual — rechazar en ese punto dejaría a
  esa persona con el cargo hecho y sin entrada, que es peor que dejarla
  pasar por una diferencia de segundos.

## Límite de 1 entrada por persona

Al publicar una fiesta, el organizador (o admin) puede marcarla con
`limit_one_per_buyer: true` — pensado para fiestas con mucha demanda
donde no se quiere que alguien acapare varias entradas.

- Se aplica en las dos formas de comprar de verdad: `POST
  /api/events/:id/purchase` y `POST /api/events/:id/pay` rechazan
  `quantity > 1` con un mensaje claro si la fiesta tiene este límite.
- **No afecta a la venta en efectivo de un RRPP**
  (`POST /api/events/:id/cash-sale`) — ahí cada persona seleccionada ya
  recibe exactamente 1 entrada de por sí, así que el límite no tiene
  nada que restringir en ese flujo; se puede vender a tantas personas
  distintas como se quiera, cada una con su entrada.
- Por defecto es `false` (sin límite) — ninguna fiesta que ya existiera
  antes de esta función se ve afectada.

## Puntos de fidelidad

Se ganan puntos comprando entradas de verdad, y se pueden canjear por
descuento en la compra de otras entradas.

- **Tarifas por defecto** (fáciles de cambiar en `loyalty.js` si algún día
  quieres otras): 1 punto por cada 1€ pagado de verdad; 100 puntos = 1€
  de descuento.
- **El saldo no se guarda como un número suelto** — cada movimiento
  (ganado o canjeado) queda en `loyalty_transactions`, y el saldo se
  calcula sumando, igual que ya hacíamos con "entradas vendidas". Así
  nunca puede desincronizarse, y queda un historial de por qué se ganó o
  gastó cada punto.
- **Se ganan sobre lo pagado de verdad**, después de aplicar cualquier
  descuento — no sobre el precio original. Y solo cuando el pago se
  confirma (nunca antes, para no dar puntos por un pago que luego falla).
- **Si el descuento con puntos cubre el precio entero**, la compra se
  confirma al momento (`POST /api/events/:id/pay` devuelve `paid: true`
  con las entradas ya creadas) — no tendría sentido mandar un cobro de 0€
  a Redsys. En ese caso los puntos se descuentan igual, y no se ganan
  puntos nuevos (0€ pagados de verdad = 0 puntos).
- **El merchandising todavía no da ni gasta puntos** — no se puede
  comprar todavía (ver la sección de merchandising más abajo), así que no
  hay ningún pago real del que generar puntos. `loyalty_transactions` ya
  tiene un campo `reason` genérico, listo para añadir
  `'merchandise_purchase'` el día que eso se construya.

## Email de la entrada al comprar

Cuando alguien compra, recibe un email con "¡Esta es tu entrada!" y un
enlace a una página con su código QR — no hace falta tener la app
instalada para verla ni para enseñarla en la puerta.

### Configurarlo (5 minutos, gratis)

1. Entra en [resend.com](https://resend.com) y crea una cuenta (no pide
   tarjeta). El plan gratis da 3.000 emails al mes, de sobra para esto.
2. En el panel, ve a **API Keys** → **Create API Key**. Copia la clave
   (empieza por `re_...`).
3. En tu `.env` local:
   ```
   RESEND_API_KEY=re_tu_clave_aqui
   PUBLIC_APP_URL=http://localhost:3001
   ```
4. En Render (Environment): añade esas mismas dos variables, pero con
   `PUBLIC_APP_URL` apuntando a tu URL real de Render (ej.
   `https://eventos-backend-i9gl.onrender.com`).

No hace falta verificar un dominio propio para empezar — por defecto los
emails se envían desde `onboarding@resend.dev`, un remitente de pruebas de
Resend que funciona sin configuración adicional. Cuando quieras que el
remitente sea el tuyo (ej. `entradas@tudominio.com`), verifica tu dominio
en Resend y cambia `EMAIL_FROM` en las variables de entorno.

**Si no configuras `RESEND_API_KEY`, la app sigue funcionando igual** —
comprar entradas no falla, simplemente no se envía el email (avisa por
consola). Así puedes seguir desarrollando sin tener la cuenta de Resend
lista todavía.

## Endpoints

Todas las rutas devuelven JSON. Las que requieren sesión necesitan el header
`Authorization: Bearer <token>` (el token lo devuelven login y register).

| Método | Ruta                        | Auth | Descripción |
|--------|-----------------------------|:---:|-------------|
| GET    | `/api/health`               |  —  | Comprobación de que la API está viva |
| POST   | `/api/auth/register`        |  —  | Crea una cuenta. Body: `{ email, password, name, nickname }` |
| POST   | `/api/auth/login`           |  —  | Inicia sesión. Body: `{ email, password }` |
| POST   | `/api/auth/forgot-password` |  —  | Pide un código de recuperación por email. Body: `{ email }` |
| POST   | `/api/auth/reset-password`  |  —  | Cambia la contraseña con el código. Body: `{ email, code, newPassword }` |
| GET    | `/api/events`               |  —  | Lista fiestas publicadas. Filtros opcionales: `?category=Despedidas&q=gijon&province_id=1` — sin `province_id` se ven todas, con él solo las de esa provincia. Cada fiesta incluye `hasEnded`, `ticketTypes` y, si quien pregunta es RRPP, `isAssignedRrpp` |
| GET    | `/api/events/:id`           |  —  | Detalle de una fiesta |
| POST   | `/api/events`               |  ✓  | Publica una fiesta nueva (admite `image` en base64, `limit_one_per_buyer`, `commission_percent` de 0 a 20, y exige `end_time`). `location` y `province_id` ya NO se piden — se copian de la discoteca elegida. Si no se manda `image`, se usa la foto por defecto de la discoteca (si tiene una). Crea siempre un tipo de entrada "Normal" con el precio/aforo pedidos aquí |
| GET    | `/api/events/:id/ticket-types` |  —  | Los tipos de entrada de una fiesta, cada uno con `sold`/`validated`/`available` |
| POST   | `/api/events/:id/ticket-types` |  ✓  | Añade un tipo nuevo. Body: `{ name, price, capacity, commission_percent }` — organizador de esa fiesta o admin |
| PATCH  | `/api/events/:id/ticket-types/:typeId` |  ✓  | Edita un tipo — el aforo nunca puede bajar de lo ya vendido |
| DELETE | `/api/events/:id/ticket-types/:typeId` |  ✓  | Borra un tipo — bloqueado si ya tiene ventas, o si es el único que le queda a la fiesta |
| POST   | `/api/events/:id/purchase`  |  ✓  | Crea la entrada al momento, SIN pago real — pensado para pruebas rápidas, no para producción (ver "Pago con tarjeta" abajo). Body exige `ticket_type_id` (cuál de los tipos de la fiesta), admite `rrpp_code` opcional. Rechaza con 409 (`eventEnded:true`) si la fiesta ya terminó |
| POST   | `/api/events/:id/cash-sale` |  ✓  | Un RRPP (o admin) vende entradas en efectivo a otras personas ya elegidas. Body: `{ ticket_type_id, buyer_ids: [...] }` — cada una recibe su propia entrada de ese tipo. Rechaza con 409 (`eventEnded:true`) si la fiesta ya terminó |
| GET    | `/api/users/search?q=`      |  ✓  | Busca personas por nombre/nickname (sin email) — para que un RRPP encuentre a quién venderle. Rol rrpp o admin |
| POST   | `/api/events/:id/pay`       |  ✓  | Inicia un pago con Redsys. Body: `{ ticket_type_id, quantity, points_to_redeem, rrpp_code }` → `{ orderCode, paid, paymentUrl? , tickets? }`. Si los puntos cubren el total, `paid:true` y llegan las entradas ya creadas, sin pasar por el banco. Rechaza con 409 (`eventEnded:true`) si la fiesta ya terminó |
| GET    | `/api/me/points`            |  ✓  | Saldo de puntos de fidelidad y las tarifas vigentes |
| POST   | `/api/payments/notify`      |  —  | Webhook de Redsys (servidor a servidor) — no lo llama nadie a mano |
| GET    | `/api/payments/:orderCode/status` |  ✓  | Estado de un pedido de pago: `pending` / `paid` / `failed` |
| PATCH  | `/api/events/:id/cancel`    |  ✓  | Cancela tu fiesta (conserva las entradas ya vendidas) |
| DELETE | `/api/events/:id`           |  ✓  | Solo admin (de cualquier fiesta, suya o de otro organizador). Si ya está cancelada: la archiva (desaparece de "Mis fiestas", sin tocar las entradas ya vendidas). Si sigue publicada: la borra de verdad, solo si no tiene entradas vendidas |
| GET    | `/api/events/mine`          |  ✓  | Tus fiestas publicadas, con ventas e ingresos |
| GET    | `/api/events/others`        |  ✓  | Todas las fiestas de los DEMÁS organizadores, con las mismas estadísticas — solo admin |
| GET    | `/api/events/:id/rrpp-sales` |  ✓  | Desglose de cuántas entradas ha vendido cada RRPP en esa fiesta, distinguiendo `cashCount`/`referralCount` — organizador de su discoteca, o admin |
| GET    | `/api/me/tickets`           |  ✓  | Tus entradas compradas — cada una incluye `expired: true` si es 'valid' y la fiesta ya terminó sin usarse |
| GET    | `/api/me/rrpp-sales`        |  ✓  | "Mis ventas" de un RRPP: fiestas donde ha vendido entradas, con el total de cada una y el desglose `cashCount`/`referralCount` |
| GET    | `/api/me/merchandise-rrpp-sales` |  ✓  | "Mis ventas" de merchandising de un RRPP: productos que ha vendido en efectivo, de residencias y facultades juntas, con el total de cada uno |
| POST   | `/api/tickets/:code/checkin`|  ✓  | Valida una entrada por su código (el que lleva el QR) y la marca como usada. Solo funciona si la fiesta es tuya y todavía no ha terminado. |
| GET    | `/api/tickets/:code/view`   |  —  | Página pública con el QR de la entrada — a esto lleva el enlace del email |
| GET    | `/api/venues`               |  —  | Lista las discotecas/salas conocidas (para el selector de categoría) |
| POST   | `/api/venues`               |  ✓  | Añade una discoteca nueva. Body: `{ name, province_id, address, default_image }` — los tres primeros obligatorios, `default_image` opcional, solo admin |
| PATCH  | `/api/venues/:id/default-image` |  ✓  | Pone o cambia la foto por defecto de una discoteca ya creada. Body: `{ default_image }` (o `null` para quitarla) — solo admin |
| GET    | `/api/provinces`            |  —  | Lista pública de provincias |
| POST   | `/api/provinces`            |  ✓  | Añade una provincia nueva. Body: `{ name }` — solo admin |
| DELETE | `/api/venues/:id`           |  ✓  | Borra una discoteca — solo admin, y solo si no tiene ninguna fiesta activa |
| GET    | `/api/venues/:id/validators` |  ✓  | Quién puede validar entradas de esta discoteca — organizador (solo la suya) o admin |
| GET    | `/api/venues/:id/validators/search?q=` |  ✓  | Busca entre todas las cuentas con rol validador, por nombre/nickname/email |
| POST   | `/api/venues/:id/validators` |  ✓  | Añade un validador a la discoteca. Body: `{ validator_id }` |
| DELETE | `/api/venues/:id/validators/:validatorId` |  ✓  | Quita a un validador de la discoteca |
| GET    | `/api/events/:id/rrpp`      |  ✓  | Quién puede vender entradas de ESTA fiesta — organizador (solo si es la suya) o admin |
| GET    | `/api/events/:id/rrpp/search?q=` |  ✓  | Busca compradores y RRPP por nombre/nickname/email, para añadir a esta fiesta |
| POST   | `/api/events/:id/rrpp`     |  ✓  | Añade a alguien como RRPP de esta fiesta. Body: `{ user_id }` — si era comprador, lo convierte en RRPP al momento |
| DELETE | `/api/events/:id/rrpp/:rrppId` |  ✓  | Quita a alguien de la lista de RRPP de esta fiesta (no le retira el rol) |
| GET    | `/api/admin/users`          |  ✓  | Busca usuarios por email/nickname/nombre (`?q=`) — solo admin |
| PATCH  | `/api/admin/users/:id/role` |  ✓  | Cambia el rol de un usuario. Body: `{ role }` — solo admin |
| GET    | `/api/admin/organizadores`  |  ✓  | Lista todas las cuentas con rol organizador, con su discoteca asignada — solo admin |
| PATCH  | `/api/admin/organizadores/:id/venue` |  ✓  | Asigna (o quita, con `venue_id: null`) la discoteca de un organizador — solo admin |
| GET    | `/api/residencias`          |  ✓  | Lista las residencias con su código — solo admin |
| POST   | `/api/residencias`          |  ✓  | Crea una residencia y le genera un código único. Body: `{ name }` — solo admin |
| DELETE | `/api/residencias/:id`      |  ✓  | Borra una residencia — solo admin, solo si no tiene fiestas activas ni merchandising sin entregar |
| POST   | `/api/residencias/join`     |  ✓  | Te une a una residencia por su código. Body: `{ code }` |
| POST   | `/api/residencias/leave`    |  ✓  | Dejas de pertenecer a tu residencia actual |
| GET    | `/api/residencias/:id/merchandise` |  ✓  | Catálogo de una residencia — solo lo ve quien pertenezca a ella (o admin). Para un admin, cada producto incluye además `sold`/`delivered`; para un RRPP, `isAssignedRrpp` |
| POST   | `/api/residencias/:id/merchandise` |  ✓  | Añade un producto al catálogo. Body: `{ name, description, price, image, stock }` — solo admin |
| POST   | `/api/residencias/:id/merchandise/:merchId/pay` |  ✓  | Inicia un pago DE VERDAD con Redsys por unidades de un producto — solo quien pertenezca a esa residencia (o admin) |
| GET    | `/api/merchandise/:id/rrpp` |  ✓  | Quién puede vender ESTE producto en efectivo — solo admin |
| GET    | `/api/merchandise/:id/rrpp/search?q=` |  ✓  | Busca compradores y RRPP por nombre/nickname/email, para añadir a este producto |
| POST   | `/api/merchandise/:id/rrpp` |  ✓  | Añade a alguien como RRPP de este producto. Body: `{ user_id }` — si era comprador, lo convierte en RRPP al momento |
| DELETE | `/api/merchandise/:id/rrpp/:rrppId` |  ✓  | Quita a alguien de la lista de RRPP de este producto (no le retira el rol) |
| POST   | `/api/merchandise/:id/cash-sale` |  ✓  | Un RRPP asignado a este producto (o admin) vende unidades en efectivo. Body: `{ buyer_id, quantity }` |
| GET    | `/api/merchandise/rrpp-sales` |  ✓  | Vista global para el admin: qué RRPP ha vendido qué producto y cuántas unidades, de todas las residencias y facultades juntas |
| GET    | `/api/me/merchandise`      |  ✓  | Tus productos comprados, con su código de recogida |
| GET    | `/api/merchandise-purchases/:code/view` |  —  | Página pública con el QR de una unidad comprada — a esto lleva el enlace del email |
| POST   | `/api/merchandise-purchases/:code/checkin` |  ✓  | Marca una unidad como entregada/recogida — solo admin |
| DELETE | `/api/residencias/:id/merchandise/:itemId` |  ✓  | Borra un producto del catálogo — solo admin |
| GET    | `/api/residencias/:id/photos` |  ✓  | Galería de fotos de una residencia — mismo criterio de acceso que el merchandising |
| POST   | `/api/residencias/:id/photos` |  ✓  | Sube una foto. Body: `{ image, caption }` — solo admin |
| DELETE | `/api/residencias/:id/photos/:photoId` |  ✓  | Borra una foto de la galería — solo admin |
| GET    | `/api/facultades`           |  ✓  | Lista las facultades con su código — solo admin |
| POST   | `/api/facultades`           |  ✓  | Crea una facultad y le genera un código único. Body: `{ name }` — solo admin |
| DELETE | `/api/facultades/:id`       |  ✓  | Borra una facultad — solo admin, solo si no tiene fiestas activas ni merchandising sin entregar |
| POST   | `/api/facultades/join`      |  ✓  | Te une a una facultad por su código. Body: `{ code }` |
| POST   | `/api/facultades/leave`     |  ✓  | Dejas de pertenecer a tu facultad actual |
| GET    | `/api/facultades/:id/merchandise` |  ✓  | Catálogo de una facultad — solo lo ve quien pertenezca a ella (o admin). Para un admin, cada producto incluye además `sold`/`delivered`; para un RRPP, `isAssignedRrpp` |
| POST   | `/api/facultades/:id/merchandise` |  ✓  | Añade un producto al catálogo. Body: `{ name, description, price, image, stock }` — solo admin |
| POST   | `/api/facultades/:id/merchandise/:merchId/pay` |  ✓  | Inicia un pago DE VERDAD con Redsys por unidades de un producto — solo quien pertenezca a esa facultad (o admin) |
| DELETE | `/api/facultades/:id/merchandise/:itemId` |  ✓  | Borra un producto del catálogo — solo admin |
| GET    | `/api/facultades/:id/photos` |  ✓  | Galería de fotos de una facultad — mismo criterio de acceso que el merchandising |
| POST   | `/api/facultades/:id/photos` |  ✓  | Sube una foto. Body: `{ image, caption }` — solo admin |
| DELETE | `/api/facultades/:id/photos/:photoId` |  ✓  | Borra una foto de la galería — solo admin |

### Ejemplo rápido con curl

```bash
# Login
curl -X POST http://localhost:3001/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"invitado@ejemplo.com","password":"entrada123"}'
# -> copia el "token" de la respuesta

# Comprar 2 entradas del evento con id 3
curl -X POST http://localhost:3001/api/events/3/purchase \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer TU_TOKEN_AQUI" \
  -d '{"quantity":2}'
```

## Cómo está organizado

```
backend/
  server.js          punto de entrada: monta Express y las rutas
  db.js              conexión PostgreSQL + creación de tablas
  auth.js            hash de contraseñas (scrypt) y JWT
  redsys.js            firma y verificación de pagos con Redsys
  loyalty.js            saldo, ganar y canjear puntos de fidelidad
  eventTiming.js         cuándo termina de verdad una fiesta (zona horaria + salto de madrugada)
  email.js            envío del email de la entrada (Resend)
  dateFormat.js        formatea fechas en español, compartido por email y la vista de entrada
  seed.js            datos de ejemplo (npm run seed)
  render.yaml         configuración de despliegue en Render
  middleware/
    requireAuth.js   protege rutas comprobando el token y el rol
  routes/
    auth.js          registro (con nickname) / login / recuperar contraseña
    events.js         listar, crear, comprar/pagar, "mis fiestas"
    me.js             "mis entradas"
    tickets.js         validar por código (QR) + página pública de la entrada
    venues.js          listar y añadir discotecas/salas
    provinces.js        listar (público) y crear (solo admin) provincias
    admin.js           buscar usuarios y cambiar su rol (solo admin)
    payments.js         formulario de pago, webhook de Redsys, estado del pedido
    residencias.js       crear residencias, unirse por código, catálogo de merchandising (con iniciar pago) y galería de fotos
    facultades.js         igual que residencias.js, pero para facultades (calco independiente)
    merchandisePurchases.js  confirmar el pago, ver el QR y validar la entrega de un producto comprado
    merchandiseRrpp.js        RRPP por producto (asignar/quitar) y venta en efectivo de merchandising
    users.js              buscar personas por nombre/nickname (para la venta en efectivo del RRPP)
```

## Decisiones de diseño que conviene conocer

- **El precio se guarda en céntimos** (`price_cents`, entero), no en euros
  con decimales. Es la forma estándar de evitar errores de redondeo con
  dinero. El frontend debe dividir entre 100 al mostrarlo.
- **No existe una columna "entradas disponibles"**. Se calcula siempre como
  `capacity - entradas vendidas`, para que nunca pueda quedar
  desincronizada de las compras reales (que es justo el mismo enfoque que
  usa ya el prototipo de React).
- **Comprar "3 entradas" crea 3 filas en `tickets`, no 1 fila con
  `quantity=3`.** Cada entrada tiene su propio `code` y su propio QR — así
  cada persona del grupo se valida por separado en la puerta. `order_id`
  (un UUID) agrupa las que se compraron juntas, por si algún día hace
  falta mostrarlas o gestionarlas como un solo pedido. `POST
  .../purchase` devuelve `{ orderId, tickets: [...] }`, un array, no una
  entrada suelta.
- **"Vendida" y "validada" son cosas distintas.** Una entrada cuenta como
  vendida (y sigue ocupando aforo) mientras su estado sea `valid` o
  `used` — validarla en la puerta no la "deshace". Solo `refunded` deja de
  contar. `withAvailability` devuelve `sold` (vendidas) y `validated`
  (cuántas de esas ya se validaron) por separado.
- **La compra comprueba el aforo en el momento de guardar**, no antes. Así
  dos compras casi simultáneas no pueden sobrevender las últimas entradas.
- **El QR de cada entrada codifica su `code`** (el mismo que ya existía,
  tipo `SY7E-DVQR`), no una URL — así el escaneo funciona sin depender de
  tener un dominio público. Al escanearla, la entrada pasa a `status =
  'used'` y queda registrada `checked_in_at`: una vez validada, un segundo
  escaneo (por ejemplo, de una captura de pantalla reenviada) se rechaza.
- **Solo el organizador dueño de la fiesta puede validar sus entradas** —
  el check-in comprueba `events.organizer_id` contra el usuario autenticado.
- **`requireAuth` comprueba que el usuario del token siga existiendo** en
  la base de datos, no solo que la firma sea válida. Esto evita errores
  confusos si alguna vez vuelves a ejecutar `npm run seed` con una sesión
  ya abierta en el móvil — en vez de romper, responde con un 401 claro.
- **`sold` cuenta las entradas válidas Y las ya validadas en la puerta**
  (todo lo que no sea `refunded`). En un primer momento solo contaba las
  `valid`, así que en cuanto alguien validaba su entrada, "desaparecía" del
  conteo de vendidas y de paso liberaba aforo que en realidad seguía
  ocupado — quedó corregido para que validar una entrada nunca reduzca las
  ventas ni abra hueco donde no lo hay. `validated` es un conteo aparte,
  solo de las que ya se usaron en la puerta.
- **Cancelar no es lo mismo que borrar.** Cancelar (`PATCH .../cancel`)
  siempre está disponible y conserva el historial — las entradas ya
  vendidas no desaparecen. Borrar (`DELETE`) solo se permite si nadie ha
  comprado entradas todavía; si ya hay ventas, el backend lo rechaza (409)
  y sugiere cancelar en su lugar, para no destruir el comprobante de compra
  de alguien que ya pagó.
- **La foto de la fiesta se guarda como base64 dentro de la propia fila**
  (`image_base64`), no como archivo aparte. Es la opción más simple para
  este tamaño de proyecto — sin necesidad de servir archivos estáticos ni
  gestionar su borrado. Si el proyecto crece mucho, el paso natural es
  moverlas a almacenamiento de objetos (S3, Cloudinary...) y guardar solo
  la URL.
- **Por qué PostgreSQL y no el SQLite de antes**: SQLite guardaba todo en
  un archivo en el disco de tu ordenador. La mayoría de plataformas de
  alojamiento (Render incluido) borran ese disco en cada despliegue o
  reinicio, así que un archivo así no sobrevive en producción. Postgres es
  un servidor de base de datos aparte (en este caso, gestionado por Neon),
  así que tus datos viven ahí, no en el mismo sitio que el código.
- **La página de la entrada (`/api/tickets/:code/view`) es pública a
  propósito**, sin login — es el mismo nivel de acceso que una entrada de
  papel: quien tiene el código (o el enlace del email), la ve. El código
  es suficientemente largo y aleatorio como para que adivinarlo a ciegas
  no sea viable.
- **El fallo al enviar un email nunca tumba la compra.** La entrada se
  guarda primero en la base de datos; el envío del email pasa después y
  cualquier error se registra en los logs sin afectar a la respuesta que
  recibe quien compra — su entrada ya es válida aunque el correo no llegue
  (siempre puede volver a verla si tú le compartes el enlace a mano).
- **Recuperar contraseña usa un código de 6 dígitos por email, no un
  enlace.** Un enlace que abriera la app directamente necesitaría
  configurar "deep links", que se comportan distinto en Expo Go que en una
  build de verdad — un código que se escribe a mano dentro de la propia
  app evita ese lío y funciona igual en todos los casos.
- **`forgot-password` responde siempre igual**, exista o no una cuenta con
  ese email — así nadie puede usarlo para averiguar qué emails están
  registrados en la app.
- **El código de recuperación se guarda con hash (scrypt), nunca en
  texto**, igual que las contraseñas. Caduca a los 15 minutos y se
  bloquea tras 5 intentos fallidos (hay que pedir uno nuevo) — así no se
  puede adivinar a base de probar.
- **El nickname es único ignorando mayúsculas/minúsculas** (`Ibai10` y
  `ibai10` no pueden coexistir) — mismo enfoque que ya usábamos para el
  email. Formato: 3-20 caracteres, sin espacios, letras (incluidas
  acentuadas), números, guiones o puntos.
- **Las discotecas ya no son una lista fija de 3 valores** ("category" ya
  no tiene un `CHECK` que la limite a Graduaciones/Universitarias/
  Despedidas). En su lugar, `venues` guarda los nombres que se van
  añadiendo desde la app, y `events.category` sigue siendo texto libre —
  no una clave foránea — para no forzar una migración de los datos que
  ya existían. Los nombres de discoteca son únicos también ignorando
  mayúsculas, para que no se dupliquen por un simple cambio de mayúscula.

## Próximos pasos naturales

- **Puntos de fidelidad para el merchandising** — de momento solo se
  ganan/canjean comprando entradas; conectar también las compras de
  merchandising sería sencillo dado que ya comparten el mismo patrón de
  "pedido confirmado" (`confirmPaidMerchandiseOrder`).
- **Reservar el aforo al iniciar el pago, no solo comprobarlo.** Ahora
  mismo, entre que alguien empieza a pagar y Redsys confirma, ese aforo no
  está "apartado" — si dos personas casi a la vez agotan las últimas
  entradas, el segundo pago podría aprobarse sin que quede sitio (se
  detecta y no se crea la entrada, pero ya se ha cobrado — necesitaría un
  reembolso manual). El paso natural es un estado "reservado" con
  caducidad de unos minutos mientras dura el pago.
- Verificar un dominio propio en Resend para que los emails no salgan
  desde `onboarding@resend.dev`, y añadir un reenvío manual ("¿no te llegó
  el email? reenviar") desde la propia app.
- Cuando el tráfico crezca de verdad, pasar del plan gratuito de Render a
  uno de pago (para que no se "duerma"), y de la foto en base64 a
  almacenamiento de objetos real.
- Si tienes entradas compradas **antes** de este cambio con `quantity` > 1
  (una sola fila representando varias entradas), esas siguen tal cual —
  no se dividieron automáticamente en entradas individuales. Es un caso
  raro estando el proyecto todavía en pruebas; si hiciera falta migrarlas
  de verdad más adelante, se puede escribir un script que reparta cada
  fila antigua en N filas nuevas con `quantity=1` cada una.
- Las cuentas creadas **antes** de añadir el nickname se quedan sin uno
  (`nickname = NULL`) — no se les pide rellenarlo a la fuerza. Si algún
  día hace falta, el paso natural es una pantalla de "completa tu perfil"
  que se muestre una vez a quien inicie sesión sin nickname todavía.


## Eliminar cuenta y páginas legales

- `DELETE /api/me` (auth, body `{ password }`): anonimiza la cuenta
  (email `deleted-<id>@deleted.invalid`, nombre "Cuenta eliminada", sin
  nickname, contraseña invalidada, `deleted_at`) y quita sus asignaciones de
  validador/RRPP/residencia/facultad. Las entradas y compras se conservan
  anonimizadas. Admin y organizador reciben 403 (los gestiona un admin).
  `requireAuth` rechaza usuarios con `deleted_at` (401).
- `GET /api/legal/privacidad` y `GET /api/legal/eliminar-cuenta`: HTML
  público para Google Play. Variable opcional `CONTACT_EMAIL`.
- Renombrado a Fiestum: `EMAIL_FROM` por defecto, nombre en Redsys, health.
- Los correos llevan `replyTo` = `CONTACT_EMAIL`, para que las respuestas lleguen a tu buzón real.


## Devoluciones al cancelar una fiesta

`PATCH /api/events/:id/cancel` ya no solo cancela: devuelve el dinero.
- **Tarjeta (Redsys):** por cada pedido pagado se pide la devolución
  (TransactionType 3, API REST de Redsys, `refundPayment` en `redsys.js`) por
  el importe realmente cobrado (tras puntos canjeados). Si Redsys responde
  `0900`, el pedido pasa a `refunded` y sus entradas a `refunded`; si no,
  queda `refund_failed` y las entradas siguen como estaban.
- **Puntos:** se devuelven los canjeados y se retiran los ganados con ese
  pedido (solo los que aún le queden al comprador).
- **Efectivo de RRPP / entradas sin pedido:** pasan a `refunded`; el RRPP ve
  en "Mis ventas" cuánto efectivo debe devolver (`cashRefundCount/Cents` en
  `GET /api/me/rrpp-sales`).
- **Correo:** el comprador recibe un aviso con el importe.
- `POST /api/events/:id/refunds/retry` reintenta las fallidas;
  `GET /api/events/:id/refunds` da el estado. No se vuelve a devolver un
  pedido ya devuelto.
- Un pago que llega con la fiesta ya cancelada no crea entradas y se devuelve.
- Las entradas de una fiesta cancelada no se pueden validar en puerta.
- Variable opcional `REDSYS_REFUND_URL` (servidor Redsys simulado en pruebas).
- Probado contra un Redsys simulado; la devolución real hay que probarla con
  tus credenciales de TPV.


## Descripción y horario en los tipos de entrada

`ticket_types` tiene `description` (máx. 200 caracteres) y un horario
opcional `valid_from` / `valid_until` (`HH:MM`, hora de Madrid; o los dos
vacíos = sin restricción). POST y PATCH de `/api/events/:id/ticket-types` los
aceptan (en PATCH, `null` o `""` los quita; mandar solo una de las dos horas
da 400). Una hora anterior a la de inicio de la fiesta se entiende de
madrugada (p. ej. 01:00 en una fiesta que empieza a las 23:00).
`POST /api/tickets/:code/checkin` responde 409 con `outsideWindow: true` y
`windowStatus: "early" | "late"` si se escanea fuera de ese horario. Descripción
y horario salen también en `GET /api/me/tickets`, en la página pública de la
entrada y en el correo de la entrada.
