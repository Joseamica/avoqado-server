/**
 * «Ventas por categoría» del corte de caja del POS (hz:310453f8:D3).
 *
 * Parte de los MISMOS cobros que suma el corte, no de las cuentas del periodo: una mesa abierta sin cobrar no está en el corte, una de ayer
 * cobrada hoy sí, y una venta devuelta después de firmar no desaparece de un corte ya firmado. Lo cobrado de cada cuenta (sin propina) se
 * reparte entre sus categorías con la fórmula del correo diario (`repartirPorCategoria`). Lo que no tiene categoría va en su propio
 * renglón, así que el total es «Ventas netas» del corte. Lo cobrado de encargos también: entero y sin mirar sus renglones, que cambian
 * mientras se hace el trabajo y moverían un corte ya firmado.
 *
 * Sólo lee: ni la firma, ni `desgloseAlFirmar`, ni la transacción del cierre pasan por aquí.
 */
import { PaymentType, Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { ConflictError, NotFoundError } from '../../errors/AppError'
import { utcTs } from '../../utils/sqlDates'
import { NOMBRE_DEL_CANAL } from '../dashboard/salesSummaryCanales'
import { sqlCargosDeLaCuenta } from '../dashboard/salesSummaryPoblacion'
import { enUnaFoto } from '../dashboard/staffPay/foto'
import { SQL_ES_EFECTIVO } from '../shared/cashDrawerPosting'
import { leerFotoDelDesglose } from '../shared/desgloseAlFirmar'
import { sqlImpuestoQueSeCobraAparte } from '../shared/orderBalance'
import { repartirPorCategoria } from '../shared/ventasPorCategoria'
import { alcanceDelDesglose } from './cash-drawer.mobile.service'

/** `unidades` en null: el renglón no es una categoría (cargos, importe libre, encargos, devoluciones). */
export type RenglonPorCategoria = { nombre: string; unidades: number | null; total: number }
export type CategoriasDelCorte = { oculto: true } | { oculto: false; categorias: RenglonPorCategoria[]; total: number }

/** Los nombres del correo diario de ventas. */
const SIN_PRODUCTO = 'Ventas sin producto (importe libre)'
/** ponytail: cobros de UNA caja; más que eso se dice con un 409, nunca un total a medias. */
const MAX_COBROS = 20_000
/** Un papel no puede medir metros: las categorías más chicas se juntan, su importe no se pierde. */
const MAX_CATEGORIAS = 100

const centavos = (n: unknown) => Math.round(Number(n ?? 0) * 100)

type Cobro = { id: string; orderId: string; type: string | null; amount: unknown; createdAt: Date }
type Sesion = { id: string; cashRegisterId: string | null; openedAt: Date; closedAt: Date | null; shiftId: string | null }

/**
 * Los cobros de un corte firmado CON su foto: las mismas tres partes que `calcularFotoDelDesglose` (gaveta, máquina y otros), que es de
 * donde salen sus «Ventas netas». No son los de la ventana: un efectivo del sábado que sube el lunes es de la caja del sábado. La prueba
 * de integración compara las dos sumas: si cambian las partes de la foto, cambian aquí. Con UNION cada parte usa su índice; con OR se
 * leerían todos los cobros de la sucursal.
 */
function cobrosDeLaFoto(db: Pick<Prisma.TransactionClient, '$queryRaw'>, venueId: string, s: Sesion, cerradaEn: Date) {
  const enSuCaja = s.cashRegisterId === null ? Prisma.sql`p."cashRegisterId" IS NULL` : Prisma.sql`p."cashRegisterId" = ${s.cashRegisterId}`
  const enSuVentana = Prisma.sql`${enSuCaja} AND p."createdAt" >= ${utcTs(s.openedAt)}`
  const cobros = Prisma.sql`SELECT p.id, p."orderId", p.type::text AS type, p.amount, p."createdAt" FROM "Payment" p
    WHERE p."venueId" = ${venueId} AND p.status = 'COMPLETED'`
  return db.$queryRaw<Cobro[]>`
    ${cobros} AND p."cashMachineRef" IS NULL AND p.id IN (
      -- ve-posteriores: como la foto al firmar, sólo los movimientos del corte (posteriorAlCierre = false)
      SELECT split_part(e."localId", ':', 2) FROM "CashDrawerEvent" e
      WHERE e."sessionId" = ${s.id} AND e."posteriorAlCierre" = false
        AND (e."localId" LIKE 'srv-cash-sale:%' OR e."localId" LIKE 'srv-refund:%'))
    UNION
    ${cobros} AND p."cashMachineRef" IS NOT NULL AND ${s.shiftId ? Prisma.sql`p."shiftId" = ${s.shiftId}` : enSuVentana}
      AND p."createdAt" <= ${utcTs(cerradaEn)}
    UNION
    ${cobros} AND p."cashMachineRef" IS NULL AND ${enSuVentana} AND p."createdAt" <= ${utcTs(cerradaEn)} AND p."sinCaja" = false
      AND (p."horaDelCobro" IS NULL OR p."horaDelCobro" >= ${utcTs(s.openedAt)})
      AND (${SQL_ES_EFECTIVO('p')}) IS NOT TRUE
    LIMIT ${MAX_COBROS + 1}`
}

/** De un renglón, el cobro que lo pagó: el primero de su cuenta desde que se pidió. */
const COBRO_QUE_LO_PAGO = Prisma.sql`
  FROM "Payment" pago WHERE pago."orderId" = oi."orderId" AND pago.status = 'COMPLETED' AND pago.type IS DISTINCT FROM 'REFUND'
    AND pago."createdAt" >= oi."createdAt"
  ORDER BY pago."createdAt", pago.id LIMIT 1`

export async function getCategoriasDelCorte(venueId: string, sesionId: string, puedeVerEsperado: boolean): Promise<CategoriasDelCorte> {
  const sesion = await prisma.cashDrawerSession.findFirst({
    where: { id: sesionId, venueId },
    select: { id: true, status: true, cashRegisterId: true, openedAt: true, closedAt: true, shiftId: true, desgloseAlFirmar: true },
  })
  if (!sesion) throw new NotFoundError('Esa sesión de caja no existe en este negocio', 'SESION_NO_EXISTE')
  // Conteo a ciegas: lo vendido dice casi lo mismo que el efectivo esperado. No sale del servidor hasta que la caja se firma.
  if (sesion.status === 'OPEN' && !puedeVerEsperado) return { oculto: true }

  // Como `getTenderBreakdown`: firmado con foto, lo de la foto; abierto o sin foto, la ventana de la sesión.
  const cerradaEn = sesion.status === 'CLOSED' && leerFotoDelDesglose(sesion.desgloseAlFirmar) ? sesion.closedAt : null
  const { where } = cerradaEn ? { where: {} } : await alcanceDelDesglose(venueId, new Date(0), new Date(), sesionId)
  return enUnaFoto(
    async tx => {
      const cobros: Cobro[] = cerradaEn
        ? await cobrosDeLaFoto(tx, venueId, sesion, cerradaEn)
        : await tx.payment.findMany({
            where,
            select: { id: true, orderId: true, type: true, amount: true, createdAt: true },
            take: MAX_COBROS + 1,
          })
      if (cobros.length > MAX_COBROS) {
        throw new ConflictError('Esta caja tiene demasiadas ventas para separarlas por categoría', 'CORTE_DEMASIADO_GRANDE')
      }
      const suma = (de: Cobro[]) => de.reduce((t, c) => t + centavos(c.amount), 0)
      const cobrado = cobros.filter(c => c.type !== PaymentType.REFUND)
      const devoluciones = suma(cobros) - suma(cobrado)
      const deEncargo = new Set(
        (
          await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM "Order" WHERE id = ANY(${[...new Set(cobrado.map(c => c.orderId))]}) AND "workOrderId" IS NOT NULL`
        ).map(o => o.id),
      )
      const ventas = cobrado.filter(c => !deEncargo.has(c.orderId))
      const vendido = suma(ventas)
      const encargos = suma(cobrado) - vendido

      // Lo cobrado se parte entre mercancía y cargo por servicio, que no es de ninguna categoría.
      const mercancia = `GREATEST(o.subtotal - LEAST(o."discountAmount", o.subtotal) + ${sqlImpuestoQueSeCobraAparte('o')}, 0)`
      const cargo = `GREATEST(${sqlCargosDeLaCuenta('o')}, 0)`
      const parteDelCargo = Prisma.raw(`(CASE WHEN ${cargo} > 0 THEN ${cargo} / (${mercancia} + ${cargo}) ELSE 0 END)`)
      const delCorte = Prisma.sql`
        (
          SELECT order_id, SUM(centavos) / 100.0 AS cobrado, MAX(at) AS hasta, array_agg(id) AS cobros
          FROM unnest(
            ${ventas.map(c => c.id)}::text[],
            ${ventas.map(c => c.orderId)}::text[],
            ${ventas.map(c => centavos(c.amount))}::bigint[],
            -- Como texto ISO: un Date se movería a la zona de la sesión de Postgres.
            ${ventas.map(c => c.createdAt.toISOString())}::text[]::timestamp[]
          ) AS x(id, order_id, centavos, at)
          GROUP BY order_id
        ) d JOIN "Order" o ON o.id = d.order_id`

      const [conCargo] = await tx.$queryRaw<Array<{ total: unknown }>>`
        SELECT SUM(d.cobrado * ${parteDelCargo}) AS total FROM ${delCorte}`
      const repartido = await repartirPorCategoria(tx, {
        // El nombre guardado al vender manda (como en Informes): mover un producto de categoría no cambia un corte viejo.
        // Sin producto ni datos de uno es el «Otro importe» que se cobra junto con productos.
        nombre: Prisma.sql`CASE
          WHEN oi."giftCardId" IS NOT NULL THEN 'Tarjetas de regalo'
          ELSE COALESCE(NULLIF(oi."categoryName", ''), c.name, CASE
            WHEN oi."productId" IS NULL AND oi."productSku" IS NULL AND oi."creditPackId" IS NULL THEN ${SIN_PRODUCTO}
            ELSE 'Sin categorizar' END) END`,
        // Una cuenta que se paga en varios cortes: cada cobro sólo pagó lo que ya estaba pedido, así que lo de después no reparte lo de
        // este corte y el papel reimpreso dice lo mismo. Si la cuenta ya se saldó aquí, entra todo (una venta subida con fecha de antes).
        renglones: Prisma.sql`(cu.saldada_aqui OR oi."createdAt" <= cu.hasta)`,
        // Y cada pieza la cuenta un solo corte: el del cobro que la pagó.
        piezas: Prisma.sql`COALESCE((SELECT pago.id = ANY(cu.cobros) ${COBRO_QUE_LO_PAGO}), TRUE)`,
        cuentas: Prisma.sql`
          SELECT d.order_id, d.cobrado * (1 - ${parteDelCargo}) AS importe, d.hasta, d.cobros,
            o."paymentStatus" NOT IN ('PENDING', 'PARTIAL') AND NOT EXISTS (
              SELECT 1 FROM "Payment" pago WHERE pago."orderId" = o.id AND pago.status = 'COMPLETED'
                AND pago.type IS DISTINCT FROM 'REFUND' AND pago."createdAt" > d.hasta
            ) AS saldada_aqui
          FROM ${delCorte}`,
      })

      const deCategoria = repartido.filter(c => c.nombre !== SIN_PRODUCTO)
      const categorias: RenglonPorCategoria[] = deCategoria.slice(0, MAX_CATEGORIAS)
      const resto = deCategoria.slice(MAX_CATEGORIAS)
      if (resto.length) {
        categorias.push({
          nombre: 'Otras categorías',
          unidades: resto.reduce((s, c) => s + c.unidades, 0),
          total: resto.reduce((s, c) => s + centavos(c.total), 0) / 100,
        })
      }
      // Lo que queda es lo cobrado sin producto. Un centavo de redondeo cae en el cargo, nunca en un renglón inventado.
      const sinCategoria = vendido - deCategoria.reduce((s, c) => s + centavos(c.total), 0)
      const cargos = Math.max(0, Math.min(centavos(conCargo?.total), sinCategoria))
      const otros: Array<[string, number]> = [
        [SIN_PRODUCTO, sinCategoria - cargos],
        ['Cargos por servicio', cargos],
        [NOMBRE_DEL_CANAL.WORK_ORDERS, encargos],
        ['Devoluciones', devoluciones],
      ]
      for (const [nombre, monto] of otros) if (monto !== 0) categorias.push({ nombre, unidades: null, total: monto / 100 })

      return { oculto: false as const, categorias, total: suma(cobros) / 100 }
    },
    { timeoutMs: 5_000, maxWaitMs: 1_000 },
  )
}
