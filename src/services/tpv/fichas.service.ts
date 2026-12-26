/**
 * Fichas de barra: filas reales de `Table` con `isTabSlot = true`, sin posición ni área, permanentes y reutilizadas. Alojan las
 * cuentas con nombre de «+ Abrir cuenta». El SERVIDOR mantiene un surtido de fichas libres; nunca se archivan ni se borran.
 */
import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { BadRequestError, ConflictError } from '../../errors/AppError'
import { ESTADOS_FUERA_DE_LA_MESA } from '../shared/cuentaEnLaMesa'

const CLAVE_CANDADO_FICHAS = 7_310_116
const MINIMO_LIBRES = 10
const PRIMER_SURTIDO = 30
const PREFIJO = 'Barra '

const LARGO_MAXIMO_DEL_NOMBRE = 30

/** «Nombre de la cuenta» al abrirla (`customerName?`): ausente ⇒ undefined; texto de 1 a 30 tras recortar ⇒ ese texto; otra cosa ⇒ 400. */
export function nombreDeCuentaDe(valor: unknown): string | undefined {
  if (valor === undefined || valor === null) return undefined
  const nombre = typeof valor === 'string' ? valor.trim() : ''
  if (nombre.length < 1 || nombre.length > LARGO_MAXIMO_DEL_NOMBRE) {
    throw new BadRequestError(`El nombre de la cuenta debe tener de 1 a ${LARGO_MAXIMO_DEL_NOMBRE} caracteres`, 'INVALID_CUSTOMER_NAME')
  }
  return nombre
}

/** El nombre que heredan las cuentas que nacen de una cuenta de ficha (separar, por asiento, ronda tardía); null fuera de una ficha. */
export function nombreDeFicha(cuenta: { customerName?: string | null; table?: { isTabSlot?: boolean | null } | null }): string | null {
  return cuenta.table?.isTabSlot && cuenta.customerName ? cuenta.customerName : null
}

const tomarCandado = (tx: Prisma.TransactionClient, venueId: string) =>
  tx.$queryRaw`SELECT pg_advisory_xact_lock(${CLAVE_CANDADO_FICHAS}::int, hashtext(${venueId}))::text`

/**
 * El candado de las fichas (reentrante en la transacción). Orden para todos: candado de fichas → fila de la ficha. Quien bloquea filas de
 * `Table` antes de ceder un número (el plano) lo toma PRIMERO, o choca en un bloqueo mutuo con el alta de la TPV o SoftRestaurant.
 */
export const tomarCandadoDeFichas = tomarCandado

/** Las fichas sólo se llaman «Barra N». */
export const esNumeroDeFicha = (number: string) => number.startsWith(PREFIJO)

async function numerosTomados(tx: Prisma.TransactionClient, venueId: string): Promise<Set<string>> {
  // Activas y archivadas: `@@unique([venueId, number])` cubre las dos.
  // ponytail: tope de 2000 «Barra …» por negocio; pasado eso, un choque se vería como P2002 (el reabasto reintenta 3 veces y falla).
  const filas = await tx.table.findMany({
    where: { venueId, number: { startsWith: PREFIJO } },
    select: { number: true },
    take: 2000,
  })
  return new Set(filas.map(f => f.number))
}

function primerLibre(tomados: Set<string>, desde = 1): { numero: string; n: number } {
  let n = desde
  while (tomados.has(`${PREFIJO}${n}`)) n++
  return { numero: `${PREFIJO}${n}`, n }
}

/** Próximo «Barra N» que no existe como mesa del negocio (activa o archivada) ni está en `reservados` (lo que el llamador va a crear). */
export async function siguienteNumeroDeFicha(
  tx: Prisma.TransactionClient,
  venueId: string,
  reservados: ReadonlySet<string> = new Set(),
): Promise<string> {
  return primerLibre(new Set([...(await numerosTomados(tx, venueId)), ...reservados])).numero
}

const sinCuentaViva: Prisma.OrderListRelationFilter = { none: { status: { notIn: [...ESTADOS_FUERA_DE_LA_MESA] } } }

/**
 * Si `number` es de una ficha LIBRE, la renombra a la siguiente «Barra N» y devuelve 'movida' (para que el plano use ese número);
 * si es de una ficha OCUPADA devuelve 'ocupada' (quien llama responde 400); si ninguna ficha lo tiene, 'libre'.
 */
export async function liberarNumeroDeFicha(
  tx: Prisma.TransactionClient,
  venueId: string,
  number: string,
  reservados?: ReadonlySet<string>,
): Promise<'libre' | 'movida' | 'ocupada'> {
  // Mismo candado que el reabasto (reentrante en la misma transacción): dos «siguiente N» iguales chocarían en @@unique.
  await tomarCandado(tx, venueId)
  const ficha = await tx.table.findFirst({ where: { venueId, number, isTabSlot: true }, select: { id: true, status: true } })
  if (!ficha) return 'libre'
  // Fila bloqueada antes de contar sus cuentas: una apertura concurrente (lockTableOrderScope) espera y no deja una cuenta en una ficha renombrada.
  const [fila] = await tx.$queryRaw<Array<{ id: string; status: string }>>`SELECT id, status FROM "Table" WHERE id = ${ficha.id} FOR UPDATE`
  const status = fila?.status ?? ficha.status
  const viva = await tx.order.count({ where: { tableId: ficha.id, status: { notIn: [...ESTADOS_FUERA_DE_LA_MESA] } } })
  if (viva > 0 || status === 'RESERVED') return 'ocupada'
  await tx.table.update({ where: { id: ficha.id }, data: { number: await siguienteNumeroDeFicha(tx, venueId, reservados) } })
  return 'movida'
}

/**
 * Un número que va a usar una mesa normal (plano, alta o renombre de la TPV, SoftRestaurant) y que hoy es de una ficha: la ficha libre
 * cede (`reservados` = los números que el llamador va a escribir, para que la ficha no caiga en otro de ellos); ocupada ⇒ 400.
 * Las fichas sólo se llaman «Barra N»: otro número no toca el candado.
 */
export async function cederNumeroDeFicha(
  tx: Prisma.TransactionClient,
  venueId: string,
  number: string,
  reservados?: ReadonlySet<string>,
): Promise<void> {
  if (!esNumeroDeFicha(number)) return
  if ((await liberarNumeroDeFicha(tx, venueId, number, reservados)) === 'ocupada')
    throw new BadRequestError('Ese nombre lo usa una cuenta abierta de barra', 'TAB_SLOT_NUMBER_IN_USE')
}

/** El alta genérica de una orden (TPV, venta de mostrador del POS) con el `tableId` de una ficha. */
export const FICHA_SOLO_SE_ABRE = 'Un lugar de barra sólo se abre con «Abrir cuenta» o abriendo la mesa'

/**
 * Una ficha sólo se abre por abrir mesa (`assignTable`): no es destino de mover, ni mesa de un alta genérica, ni de una reserva,
 * ni cambia de estado a mano. `isTabSlot` no cambia nunca, así que se puede leer sin candado.
 */
export async function rechazarSiEsFicha(
  db: Prisma.TransactionClient,
  venueId: string,
  tableId: string | null | undefined,
  mensaje: string,
): Promise<void> {
  if (!tableId) return
  const mesa = await db.table.findFirst({ where: { id: tableId, venueId }, select: { isTabSlot: true } })
  if (mesa?.isTabSlot === true) throw new BadRequestError(mensaje, 'TAB_SLOT_NOT_ALLOWED')
}

/**
 * Unir desde un POS viejo: «Unir mesas» manda TODAS las cuentas de la mesa elegida, y en una ficha con dos cuentas vivas (dos
 * clientes) eso las mezcla. El POS nuevo une cuenta por cuenta y lo dice con `porCuenta: true`; sin la marca, un origen en una ficha
 * con más de una cuenta viva ⇒ 409. Se llama bajo el candado de la fusión.
 */
export async function rechazarUnionDePosViejo(
  db: Prisma.TransactionClient,
  origen: { tableId: string | null; table?: { isTabSlot?: boolean | null } | null },
  porCuenta: boolean,
): Promise<void> {
  if (porCuenta || !origen.tableId || origen.table?.isTabSlot !== true) return
  const vivas = await db.order.count({ where: { tableId: origen.tableId, status: { notIn: [...ESTADOS_FUERA_DE_LA_MESA] } } })
  if (vivas > 1) throw new ConflictError('Actualiza la app para unir cuentas de barra separadas', 'TAB_SLOT_MERGE_NEEDS_UPDATE')
}

const INTENTOS = 3

/** Deja al menos 10 fichas libres (30 la primera vez). Libre = sin cuenta viva y no RESERVED. */
export async function asegurarFichasLibres(venueId: string): Promise<{ creadas: number; libres: number }> {
  // Otros escritores de Table (alta de «Barra N» desde el plano) no toman el candado: ante P2002 se rehace la transacción ENTERA
  // (Postgres la aborta tras el error), recalculando los números.
  for (let intento = 1; ; intento++) {
    try {
      return await reabastecer(venueId)
    } catch (e: any) {
      if (e?.code !== 'P2002' || intento >= INTENTOS) throw e
    }
  }
}

function reabastecer(venueId: string): Promise<{ creadas: number; libres: number }> {
  return prisma.$transaction(async tx => {
    await tomarCandado(tx, venueId)
    const total = await tx.table.count({ where: { venueId, isTabSlot: true } })
    const libres = await tx.table.count({
      where: { venueId, isTabSlot: true, status: { not: 'RESERVED' }, orders: sinCuentaViva },
    })
    const faltan = total === 0 ? PRIMER_SURTIDO : Math.max(0, MINIMO_LIBRES - libres)
    if (faltan === 0) return { creadas: 0, libres }

    const tomados = await numerosTomados(tx, venueId)
    const data: Prisma.TableCreateManyInput[] = []
    let desde = 1
    for (let i = 0; i < faltan; i++) {
      const { numero, n } = primerLibre(tomados, desde)
      tomados.add(numero)
      desde = n + 1
      const id = cuid()
      data.push({
        id,
        venueId,
        number: numero,
        capacity: 1,
        qrCode: `table-${venueId}-ficha-${id}`,
        isTabSlot: true,
        areaId: null,
        positionX: null,
        positionY: null,
      })
    }
    await tx.table.createMany({ data })
    return { creadas: data.length, libres: libres + data.length }
  })
}

/**
 * Los comensales con que nace la cuenta de una mesa. hz:0dc01bdd:D11: «Sin comensales» se guarda como 0 (decía «1 persona» y contaba como
 * una en el promedio); `null` es otra cosa: nadie lo preguntó. Sin el dato, o con uno que no sirve, 1 como siempre.
 */
export function comensalesDe(valor: unknown): number {
  const n = Number(valor ?? 1)
  return n >= 0 ? n : 1
}

/** Lo que se le dice a las apps: «Sin comensales» va sin número, porque un 0 lo pintan como «0 personas». */
export const comensalesParaLaApp = (covers: number | null | undefined): number | null => covers || null
