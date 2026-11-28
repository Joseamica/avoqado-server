/**
 * Fichas de barra: filas reales de `Table` con `isTabSlot = true`, sin posición ni área, permanentes y reutilizadas. Alojan las
 * cuentas con nombre de «+ Abrir cuenta». El SERVIDOR mantiene un surtido de fichas libres; nunca se archivan ni se borran.
 */
import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { ESTADOS_FUERA_DE_LA_MESA } from '../shared/cuentaEnLaMesa'

const CLAVE_CANDADO_FICHAS = 7_310_116
const MINIMO_LIBRES = 10
const PRIMER_SURTIDO = 30
const PREFIJO = 'Barra '

const tomarCandado = (tx: Prisma.TransactionClient, venueId: string) =>
  tx.$queryRaw`SELECT pg_advisory_xact_lock(${CLAVE_CANDADO_FICHAS}::int, hashtext(${venueId}))::text`

async function numerosTomados(tx: Prisma.TransactionClient, venueId: string): Promise<Set<string>> {
  // Activas y archivadas: `@@unique([venueId, number])` cubre las dos.
  const filas = await tx.table.findMany({ where: { venueId, number: { startsWith: PREFIJO } }, select: { number: true } })
  return new Set(filas.map(f => f.number))
}

function primerLibre(tomados: Set<string>, desde = 1): { numero: string; n: number } {
  let n = desde
  while (tomados.has(`${PREFIJO}${n}`)) n++
  return { numero: `${PREFIJO}${n}`, n }
}

/** Próximo «Barra N» que no existe como mesa del negocio (activa o archivada). */
export async function siguienteNumeroDeFicha(tx: Prisma.TransactionClient, venueId: string): Promise<string> {
  return primerLibre(await numerosTomados(tx, venueId)).numero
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
): Promise<'libre' | 'movida' | 'ocupada'> {
  // Mismo candado que el reabasto (reentrante en la misma transacción): dos «siguiente N» iguales chocarían en @@unique.
  await tomarCandado(tx, venueId)
  const ficha = await tx.table.findFirst({ where: { venueId, number, isTabSlot: true }, select: { id: true, status: true } })
  if (!ficha) return 'libre'
  // Fila bloqueada antes de contar sus cuentas: una apertura concurrente (lockTableOrderScope) espera y no deja una cuenta en una ficha renombrada.
  await tx.$queryRaw`SELECT id FROM "Table" WHERE id = ${ficha.id} FOR UPDATE`
  const viva = await tx.order.count({ where: { tableId: ficha.id, status: { notIn: [...ESTADOS_FUERA_DE_LA_MESA] } } })
  if (viva > 0 || ficha.status === 'RESERVED') return 'ocupada'
  await tx.table.update({ where: { id: ficha.id }, data: { number: await siguienteNumeroDeFicha(tx, venueId) } })
  return 'movida'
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
