import { Prisma } from '@prisma/client'
import { BadRequestError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { ilikeContains } from '@/services/dashboard/listSummary.shared'
import { NOMBRE_DE_QUIEN_NO_TIENE } from '@/lib/contactoDelCliente'
import { SQL_NO_ES_COBRO_DEL_MOMENTO } from './porCobrar'

/**
 * Búsqueda de clientes del negocio (spec 2026-10-14 §3.2, C2 de Testarudo: «Dany no aparece»).
 *
 * Una regla, la misma que Android aplica SIN red (`filtrarClientesLocal`): si el texto parece teléfono (≥ 4 dígitos y sólo
 * `0-9 espacio + - ( )`) se comparan DÍGITOS contra dígitos, quitando un `52`/`521` sobrante del texto; si no, CADA palabra
 * debe aparecer en nombre, apellido o correo, sin importar mayúsculas ni acentos.
 *
 * 🔴 Acentos sin `unaccent`: la extensión no está instalada en local ni en las bases de prueba, y la base local tiene
 * lc_ctype C (`lower('É')` = 'É'). `translate` con una tabla GENERADA desde `plegarTexto` (todo el latino U+00C0–U+017F,
 * mayúsculas y minúsculas) pliega igual que el texto buscado, en local, en CI y en producción. Fuera de ese rango (p. ej.
 * vietnamita «ạ» o mayúsculas cirílicas con lc_ctype C) el lado SQL no pliega y esa letra sólo casa escrita igual.
 *
 * 🔴 UNA sola regla, siempre (auditoría A #7). La versión anterior buscaba con un `contains` de Prisma, que no pliega acentos
 * ni dígitos: «jose» no encontraba «José» y «55 4345 3965» no encontraba «+525543453965». Pasado el tope de 5000 coincidencias
 * se paginan las más nuevas (ruling B3: `meta.totalCount` = lo alcanzable, `meta.totalMatches` = el total exacto contado con la
 * MISMA regla, `meta.searchCapped`), nunca se cambia a otra regla.
 */

export const CUSTOMER_PAGE_SIZE_DEFAULT = 20
export const CUSTOMER_PAGE_SIZE_MAX = 100
/** Cuántos ids paginables da el prefiltro. Más que esto ⇒ las más nuevas, total exacto aparte y `meta.searchCapped`. */
export const SEARCH_PREFILTER_CAP = 5000
const SEARCH_MAX_CHARS = 100
const SEARCH_MAX_WORDS = 6

export type CustomerSearch =
  | { kind: 'PHONE'; digits: string }
  | { kind: 'WORDS'; words: string[]; sinContacto?: true }
  | { kind: 'TELEFONO_COMPLETO'; digits: string }
  | { kind: 'TERMINACION'; digits: string }
  | { kind: 'CORREO_COMPLETO'; correo: string }
  | { kind: 'NADIE' }

/** Minúsculas y sin acentos (el texto que escribe el cajero; la columna se pliega igual en SQL con `translate`). */
export function plegarTexto(texto: string): string {
  return texto
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
}

/**
 * La tabla de `translate`, GENERADA con `plegarTexto` para que los dos lados plieguen igual (revisión de S7, ronda 1: con una
 * tabla escrita a mano de 44 letras, «João» quedaba 'joao' en JS y 'joão' en SQL y escrito EXACTO no encontraba a nadie).
 * Cubre todo el latino de Latin-1 Suplemento y Latin Extendido-A (U+00C0–U+017F): cada letra `c` cuyo plegado es UNA sola
 * letra distinta de `c` se mapea a ese plegado (173 ↔ 173). Lleva mayúsculas y minúsculas porque con lc_ctype C (local y
 * CI) `lower()` sólo baja A-Z; con un locale UTF-8 `lower()` baja primero y la minúscula también está en la tabla. Las que
 * no se descomponen (ø, ł, æ, ß, đ…) quedan como su minúscula en los DOS lados. La paridad la fija una prueba unitaria.
 */
function construirTablaDePlegado(): { de: string; a: string } {
  let de = ''
  let a = ''
  for (let punto = 0x00c0; punto <= 0x017f; punto++) {
    const letra = String.fromCharCode(punto)
    const plegada = plegarTexto(letra)
    if (plegada !== letra && [...plegada].length === 1) {
      de += letra
      a += plegada
    }
  }
  return { de, a }
}
/** La tabla que recibe `translate` (exportada para la prueba de paridad con `plegarTexto`). */
export const TABLA_DE_PLEGADO_SQL: Readonly<{ de: string; a: string }> = Object.freeze(construirTablaDePlegado())
const ACENTOS_DE = TABLA_DE_PLEGADO_SQL.de
const ACENTOS_A = TABLA_DE_PLEGADO_SQL.a

/**
 * `null` = sin búsqueda (vacío, sólo espacios o un parámetro que no es texto, p. ej. `?search=a&search=b`).
 *
 * 🔴 BAJO-1 (full-testing, 15-oct-2026): el byte nulo se quita ANTES de todo. Postgres no lo acepta en un texto (22021) y
 * `?search=jo%00se` respondía 500; sin él, «jose» se busca normal.
 */
export function interpretarBusquedaDeClientes(raw: unknown, opciones: { sinContacto?: boolean } = {}): CustomerSearch | null {
  if (typeof raw !== 'string') return null
  const entero = raw.split('\u0000').join('').trim()
  const texto = entero.slice(0, SEARCH_MAX_CHARS)
  if (!texto) return null
  if (opciones.sinContacto) return interpretarSinContacto(entero)
  let digitos = texto.replace(/\D/g, '')
  if (/^[0-9 +\-()]+$/.test(texto) && digitos.length >= 4) {
    // «0052…», «044…» y «045…» (marcación vieja): `phonesMatch` también los da por el mismo número (hz:95925cb6:D9).
    if (digitos.length > 10) digitos = digitos.replace(/^00(?=52)|^04[45]/, '')
    if (digitos.length > 10 && digitos.startsWith('521')) digitos = digitos.slice(3)
    else if (digitos.length > 10 && digitos.startsWith('52')) digitos = digitos.slice(2)
    return { kind: 'PHONE', digits: digitos }
  }
  const words = plegarTexto(texto).split(/\s+/).filter(Boolean).slice(0, SEARCH_MAX_WORDS)
  return words.length ? { kind: 'WORDS', words } : null
}

/** Números y lo que los separa: así se escribe un teléfono. */
const SOLO_NUMERO = /^[\d\s+().-]+$/
const esNumero = (texto: string) => SOLO_NUMERO.test(texto) && /\d/.test(texto)
/** Lo que va antes de los 10 dígitos de un número mexicano y `phonesMatch` no cuenta: 52, 521, 044, 045 y el 00 de larga distancia. */
const PREFIJO_MEXICANO = '^(00)?(521?|04[45])(?=[0-9]{10}$)'

/**
 * Quien no ve el contacto (hz:e255fb63:D1) lo encuentra si se lo dicen completo o por su terminación, nunca pedazo por pedazo: teléfono
 * de 10 a 15 dígitos, exactamente 4, o un correo entero (visto ANTES del recorte: uno de 120 letras cortado ya sería un pedazo).
 * Otro número no encuentra a nadie. El nombre, como siempre, pero sin mirar el correo.
 */
function interpretarSinContacto(entero: string): CustomerSearch | null {
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(entero)) return { kind: 'CORREO_COMPLETO', correo: entero.toLowerCase() }
  const digits = entero.replace(/\D/g, '')
  // Los separadores que acepta el alta (`sinSeparadores`): también «55.1234.5678» y el espacio que pegan otros programas.
  if (SOLO_NUMERO.test(entero) && digits.length >= 4) {
    if (digits.length === 4) return { kind: 'TERMINACION', digits }
    if (digits.length < 10 || digits.length > 15) return { kind: 'NADIE' }
    return { kind: 'TELEFONO_COMPLETO', digits: digits.replace(new RegExp(PREFIJO_MEXICANO), '') }
  }
  const words = plegarTexto(entero.slice(0, SEARCH_MAX_CHARS)).split(/\s+/).filter(Boolean).slice(0, SEARCH_MAX_WORDS)
  return words.length ? { kind: 'WORDS', words, sinContacto: true } : null
}

/**
 * Un nombre de cliente buscado por quien no ve el contacto (hz:e255fb63:D1), dentro de la consulta de cada pantalla: como siempre, pero hay
 * nombres que SON un correo o un teléfono, y no se deben descubrir por pedazos. Los de correo no cuentan, y un número sólo encuentra la
 * palabra completa: «54» a «Estudio 54», nunca a «5512345678».
 * ponytail: de un nombre que es un teléfono CON espacios («55 1234 5678») sí se adivina un grupo; quien lo encuentra lee «Cliente».
 */
export function nombreSinContacto<C extends string>(campo: C, texto: string): { OR: Record<C, Prisma.StringFilter>[] } {
  const formas: Prisma.StringFilter[] = esNumero(texto)
    ? [{ equals: texto }, { startsWith: `${texto} ` }, { endsWith: ` ${texto}` }, { contains: ` ${texto} ` }]
    : [{ contains: texto, mode: 'insensitive', not: { contains: '@' } }]
  return { OR: formas.map(f => ({ [campo]: f }) as Record<C, Prisma.StringFilter>) }
}
/** Lo mismo que `nombreSinContacto`, en SQL. */
export const sqlNombreQueContiene = (columna: Prisma.Sql, texto: string) =>
  esNumero(texto)
    ? ilikeContains(Prisma.sql`(' ' || ${columna} || ' ')`, ` ${texto} `)
    : Prisma.sql`(${ilikeContains(columna, texto)} AND ${columna} NOT LIKE '%@%')`

/** Cabe en un `IN` de Postgres (32,767 valores). Pasarse se dice; nunca se calla lo que falta. */
const TOPE_DE_COINCIDENCIAS = 30_000
export function sinCallarLoQueFalta<T>(filas: T[]): T[] {
  if (filas.length > TOPE_DE_COINCIDENCIAS) throw new BadRequestError('Hay demasiadas coincidencias con ese número. Busca por el nombre.')
  return filas
}
export const LIMITE_DE_COINCIDENCIAS = TOPE_DE_COINCIDENCIAS + 1

/**
 * De quién es un contacto escrito COMPLETO (o su terminación): es lo único que Prisma no sabe comparar. `null`: lo escrito es un nombre, y se
 * busca dentro de la consulta de cada pantalla con `nombreSinContacto`, sin lista ni tope (Codex código r2 a r4).
 */
export async function clientesDelContacto(venueId: string, texto: string): Promise<string[] | null> {
  const busqueda = interpretarBusquedaDeClientes(texto, { sinContacto: true })
  if (!busqueda || busqueda.kind === 'WORDS') return null
  const sql = sqlDeIdsDeClientes(venueId, busqueda, { tambienDeBaja: true, tope: TOPE_DE_COINCIDENCIAS })
  return sinCallarLoQueFalta(await prisma.$queryRaw<{ id: string }[]>(sql)).map(c => c.id)
}

/** Para un `LIKE … ESCAPE '!'`: `%`, `_` y `!` del texto dejan de ser comodín. La usan todas las búsquedas con `%texto%`. */
export const escaparLike = (s: string) => s.replace(/[!%_]/g, m => `!${m}`)

const plegada = (columna: Prisma.Sql) => Prisma.sql`translate(lower(coalesce(${columna}, '')), ${ACENTOS_DE}, ${ACENTOS_A})`
const columnaPlegada = (columna: 'firstName' | 'lastName' | 'email') => plegada(Prisma.raw(`"${columna}"`))

/**
 * El nombre como lo ve quien no ve el contacto: si ES un teléfono o un correo, «Cliente». La misma regla que `esContacto`, en SQL. Sin
 * esto, buscar «551», «5512»… en el nombre lo descubriría dígito por dígito.
 */
export const sqlNombreSinContacto = (columna: Prisma.Sql) =>
  Prisma.sql`CASE WHEN ${columna} ~ '^[[:space:]]*[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+[[:space:]]*$'
    OR (${columna} ~ '^[0-9[:space:]+().-]+$' AND length(regexp_replace(${columna}, '[^0-9]', '', 'g')) >= 10)
    THEN ${NOMBRE_DE_QUIEN_NO_TIENE} ELSE ${columna} END`

/** La búsqueda exacta de `interpretarSinContacto` contra una columna de teléfono o de correo. `null` = esta búsqueda no la mira. */
export function sqlDeContactoCompleto(
  busqueda: CustomerSearch,
  columna: { telefono: Prisma.Sql } | { correo: Prisma.Sql },
): Prisma.Sql | null {
  if ('correo' in columna)
    return busqueda.kind === 'CORREO_COMPLETO' ? Prisma.sql`lower(btrim(${columna.correo})) = ${busqueda.correo}` : null
  const digitos = Prisma.sql`regexp_replace(${columna.telefono}, '[^0-9]', '', 'g')`
  if (busqueda.kind === 'TERMINACION') return Prisma.sql`right(${digitos}, 4) = ${busqueda.digits}`
  if (busqueda.kind !== 'TELEFONO_COMPLETO') return null
  return Prisma.sql`regexp_replace(${digitos}, ${PREFIJO_MEXICANO}, '') = ${busqueda.digits}`
}

/** La regla, en SQL. Sólo condiciones sobre columnas de "Customer"; los valores van SIEMPRE como parámetros. */
export function condicionSqlDeBusqueda(busqueda: CustomerSearch): Prisma.Sql {
  if (busqueda.kind === 'PHONE') {
    return Prisma.sql`"phone" IS NOT NULL AND regexp_replace("phone", '[^0-9]', '', 'g') LIKE ${`%${busqueda.digits}%`}`
  }
  if (busqueda.kind !== 'WORDS') {
    return (
      sqlDeContactoCompleto(busqueda, { telefono: Prisma.raw('"phone"') }) ??
      sqlDeContactoCompleto(busqueda, { correo: Prisma.raw('"email"') }) ??
      Prisma.sql`FALSE`
    )
  }
  return Prisma.join(
    busqueda.words.map(palabra => {
      const patron = `%${escaparLike(palabra)}%`
      if (busqueda.sinContacto) {
        const campos = ['"firstName"', '"lastName"'].map(c => plegada(sqlNombreSinContacto(Prisma.raw(c))))
        return Prisma.sql`(${campos[0]} LIKE ${patron} ESCAPE '!' OR ${campos[1]} LIKE ${patron} ESCAPE '!')`
      }
      return Prisma.sql`(${columnaPlegada('firstName')} LIKE ${patron} ESCAPE '!' OR ${columnaPlegada('lastName')} LIKE ${patron} ESCAPE '!' OR ${columnaPlegada('email')} LIKE ${patron} ESCAPE '!')`
    }),
    ' AND ',
  )
}

/** Los filtros del dashboard que también aplica Prisma en `getCustomers` (mismo significado, en SQL). */
export interface FiltrosDeClientes {
  customerGroupId?: string
  noGroup?: boolean
  tags?: string[]
  hasPendingBalance?: boolean
}

/**
 * Los MISMOS filtros que Prisma aplica en `getCustomers`, en SQL, para que el tope del prefiltro y el conteo exacto los
 * respeten: grupo (gana a «sin grupo», como en Prisma), etiquetas con `&&` (= `hasSome`) y saldo pendiente SIN cuentas
 * canceladas (= `CUENTA_NO_CANCELADA` de customer.dashboard.service.ts). Vacío si no hay ninguno.
 */
export function sqlDeFiltrosDeClientes(f: FiltrosDeClientes): Prisma.Sql {
  const partes: Prisma.Sql[] = []
  if (f.customerGroupId) partes.push(Prisma.sql`"customerGroupId" = ${f.customerGroupId}`)
  else if (f.noGroup) partes.push(Prisma.sql`"customerGroupId" IS NULL`)
  if (f.tags?.length) partes.push(Prisma.sql`"tags" && ${f.tags}::text[]`)
  if (f.hasPendingBalance) {
    partes.push(
      Prisma.sql`EXISTS (SELECT 1 FROM "OrderCustomer" oc JOIN "Order" o ON o."id" = oc."orderId" WHERE oc."customerId" = "Customer"."id" AND o."paymentStatus" IN ('PENDING', 'PARTIAL') AND o."remainingBalance" > 0 AND o."status" NOT IN ('CANCELLED', 'DELETED') AND ${SQL_NO_ES_COBRO_DEL_MOMENTO})`,
    )
  }
  return partes.length ? Prisma.sql` AND ${Prisma.join(partes, ' AND ')}` : Prisma.empty
}

/**
 * Ids que cumplen la búsqueda Y los filtros, SÓLO del negocio, más nuevos primero, con `LIMIT tope + 1` para saber si se pasó.
 * `tope` se inyecta sólo en pruebas.
 */
export function sqlDeIdsDeClientes(
  venueId: string,
  busqueda: CustomerSearch,
  opciones: { tope?: number; filtros?: FiltrosDeClientes; tambienDeBaja?: boolean } = {},
): Prisma.Sql {
  const tope = opciones.tope ?? SEARCH_PREFILTER_CAP
  return Prisma.sql`SELECT "id" FROM "Customer"
    WHERE "venueId" = ${venueId} ${opciones.tambienDeBaja ? Prisma.empty : Prisma.sql`AND "active"`} AND ${condicionSqlDeBusqueda(busqueda)}${sqlDeFiltrosDeClientes(opciones.filtros ?? {})}
    ORDER BY "createdAt" DESC, "id" DESC LIMIT ${tope + 1}`
}

/** El total EXACTO de la MISMA búsqueda con los MISMOS filtros (sólo se corre cuando el prefiltro se pasó del tope). */
export function sqlDeConteoDeClientes(venueId: string, busqueda: CustomerSearch, filtros: FiltrosDeClientes = {}): Prisma.Sql {
  return Prisma.sql`SELECT COUNT(*)::int AS "total" FROM "Customer"
    WHERE "venueId" = ${venueId} AND "active" AND ${condicionSqlDeBusqueda(busqueda)}${sqlDeFiltrosDeClientes(filtros)}`
}

/**
 * 🔴 H6 (auditoría de Codex del código, 15-oct-2026): cuántas cuentas por cobrar tiene cada cliente de UNA página y cuánto
 * deben, agregado en la base. Antes `getCustomers` traía con cada cliente TODAS sus cuentas pendientes (sin tope) para contar
 * y sumar en JavaScript: el tope de 100 clientes no topaba esas filas. La regla es la MISMA del `include` de antes y del filtro
 * «con saldo pendiente» (`sqlDeFiltrosDeClientes`): pendiente o parcial, saldo > 0, sin cuentas canceladas ni borradas, y no un cobro del momento que falló (`porCobrar.ts`). El
 * negocio va por el cliente (los ids ya salen de una consulta del negocio: no cambia ningún valor). La suma es EXACTA
 * (decimal de Postgres), sin el ruido de flotante de sumar en JavaScript.
 */
export function sqlDeSaldosPendientesDeClientes(venueId: string, customerIds: readonly string[]): Prisma.Sql {
  return Prisma.sql`SELECT oc."customerId" AS "customerId", COUNT(*)::int AS "pendientes", COALESCE(SUM(o."remainingBalance"), 0) AS "saldo"
    FROM "OrderCustomer" oc JOIN "Order" o ON o."id" = oc."orderId"
    JOIN "Customer" c ON c."id" = oc."customerId" AND c."venueId" = ${venueId}
    WHERE oc."customerId" IN (${Prisma.join([...customerIds])}) AND o."paymentStatus" IN ('PENDING', 'PARTIAL') AND o."remainingBalance" > 0 AND o."status" NOT IN ('CANCELLED', 'DELETED') AND ${SQL_NO_ES_COBRO_DEL_MOMENTO}
    GROUP BY oc."customerId"`
}

/**
 * De los clientes de UNA página, los que se ven igual que otro cliente activo del negocio para quien no ve el contacto
 * (hz:e255fb63:D1): la app pide su teléfono completo antes de elegir. Una sola consulta, sobre todo el negocio.
 *
 * El nombre tal como se ve cuesta varias expresiones regulares por ficha (800 ms con 50 mil). Por eso primero se apartan, por su largo y sus letras, las que
 * podrían ser: las que miden lo mismo y tienen las mismas letras y, si en la página hay un «Cliente», las que traen un número o una arroba en el nombre.
 * ponytail: quitar acentos a cada ficha es lo que cuesta: 57 ms con 5 mil clientes, 0.5 s con 50 mil; si un negocio llega, guardar el nombre
 * sin acentos en su propia columna con índice.
 */
export function sqlDeNombresRepetidos(venueId: string, customerIds: readonly string[]): Prisma.Sql {
  const nombre = Prisma.join(
    ['"firstName"', '"lastName"'].map(c => sqlNombreSinContacto(Prisma.raw(c))),
    ', ',
  )
  const comoSeVe = Prisma.sql`btrim(regexp_replace(${plegada(Prisma.sql`concat_ws(' ', ${nombre})`)}, '[[:space:]]+', ' ', 'g'))`
  const pegado = Prisma.raw(`regexp_replace(concat("firstName", "lastName"), '[[:space:]]+', '', 'g')`)
  const letras = plegada(pegado)
  return Prisma.sql`WITH pagina AS MATERIALIZED (
      SELECT "id", ${letras} AS letras, ${comoSeVe} AS nombre FROM "Customer"
      WHERE "id" IN (${Prisma.join([...customerIds])}) AND "venueId" = ${venueId}
    ), parecidos AS MATERIALIZED (
      SELECT "id", ${comoSeVe} AS nombre FROM "Customer"
      WHERE "venueId" = ${venueId} AND "active" AND (
        (length(${pegado}) IN (SELECT length(letras) FROM pagina UNION SELECT length(replace(nombre, ' ', '')) FROM pagina)
          AND ${letras} IN (SELECT letras FROM pagina UNION SELECT replace(nombre, ' ', '') FROM pagina))
        OR ((SELECT bool_or(nombre LIKE '%cliente%') FROM pagina) AND ("firstName" ~ '[0-9@]' OR "lastName" ~ '[0-9@]'))
      )
    )
    SELECT p."id" FROM pagina p WHERE EXISTS (SELECT 1 FROM parecidos o WHERE o.nombre = p.nombre AND o."id" <> p."id")`
}
