/**
 * 🔴 DINERO (hz:3d4be3d8:D3): el descuento que la caja puso SOLA en un renglón (`autoDiscount`). La firma es la regla que entregó el SERVIDOR:
 * si es de este negocio, la venta registra ESE nombre y ESA rebaja (% o monto por pieza, hz:2eb4740a:D14), que es lo que vio el cliente,
 * aunque el dueño ya lo haya cambiado o borrado.
 * Lo que hoy no cuadra sólo deja rastro. Una sola regla para Cobrar, las rondas de Mesas y los vales.
 */
import { isDeepStrictEqual } from 'node:util'
import { Prisma } from '@prisma/client'
import { leerFirmaDeReglaDeCaja } from '@/security'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import type { TxConReintento } from '@/utils/serializableRetry'
import {
  CAMPOS_PARA_ENTRAR_SOLO,
  CAMPOS_QUE_SE_FIRMAN,
  esMonto,
  grupoDe,
  loQueSeFirma,
  motivoNoEntraSolo,
  rebajaDe,
  tipoYValor,
  type Rebaja,
} from './descuentoSoloEnLaCaja'
import { buildItemDiscountRow } from './discount.service'
import { enSuHora } from './reglasDeCaja'

/** Lo que manda la caja en el renglón. Viene de afuera: nada de aquí se cree sin la firma. */
export interface AutoDiscountDelRenglon {
  firma: string
  /** Cuándo se agregó el producto (ISO), con el reloj del aparato. */
  addedAt?: string
}
/** Lo que el aparato dice de un renglón, lleve o no descuento (hz:2eb4740a:D14). */
export interface LoQueDiceElRenglon {
  /** Los automáticos que le quitaron a mano antes de enviarlo (ids de descuento). */
  removedAutoDiscounts?: string[] | null
  /** Cuándo se agregó (ISO), con el reloj del aparato. */
  addedAt?: string | null
  autoDiscount?: AutoDiscountDelRenglon | null
}
export type MotivoSinComprobar = 'HORA' | 'PRODUCTO_NO_PARTICIPA' | 'CLIENTE_NO_ES_DEL_GRUPO' | 'DESCUENTO_CAMBIO' | 'DESCUENTO_BORRADO'
export type DecisionAutomatica =
  | {
      entra: true
      discountId: string | null
      name: string
      rebaja: Rebaja
      sinComprobar: MotivoSinComprobar | null
      rastro: Record<string, unknown>
    }
  | { entra: false; motivo: 'FIRMA'; rastro: Record<string, unknown> }
/** Un renglón que se guarda con su descuento automático (o, con `entra: false`, sin él), y los pesos que rebaja. */
export type AutomaticoDelRenglon = { itemId: string; producto: string; decision: DecisionAutomatica; pesos: number }

/** Los descuentos a los que quedan ligados: los que hay que tomar al guardar y los que gastan un uso. */
export const idsDeAutomaticos = (automaticos: Array<{ decision: DecisionAutomatica }>): string[] =>
  automaticos.flatMap(({ decision }) => (decision.entra && decision.discountId ? [decision.discountId] : []))

export const AUTO_DISCOUNT_INVALIDO = 'AUTO_DISCOUNT_INVALIDO'

type Db = Pick<Prisma.TransactionClient, 'discount'>

const CAMPOS = {
  ...CAMPOS_PARA_ENTRAR_SOLO,
  ...CAMPOS_QUE_SE_FIRMAN,
  autoApplyInPos: true,
  targetItemIds: true,
  targetCategoryIds: true,
} satisfies Prisma.DiscountSelect
type DescuentoDeHoy = Prisma.DiscountGetPayload<{ select: typeof CAMPOS }>

/** `Date.parse(123)` sí es una fecha: por eso primero se pide que sea texto. */
const noEsFecha = (hora: unknown) => typeof hora !== 'string' || Number.isNaN(Date.parse(hora))

/** Sin una hora que sirva, vale la de la venta: quien llama la pone antes de decidir. Una firma nuestra nunca se descarta por su hora. */
export const conHoraDeLaVenta = (a: AutoDiscountDelRenglon, horaDeLaVenta: Date): AutoDiscountDelRenglon =>
  noEsFecha(a.addedAt) ? { ...a, addedAt: horaDeLaVenta.toISOString() } : a

const UN_MES_MS = 30 * 86_400_000

/**
 * hz:2eb4740a:D14 · lo que se guarda en el renglón para poder decidir otra vez su descuento si cambia el cliente. Lo que no cuadre se ignora y
 * nunca tira la venta. La hora no pasa de la llegada, y una de hace más de un mes es un reloj sin poner: vale como si no la hubiera mandado.
 */
export function loQueRecuerda(r: LoQueDiceElRenglon, llegada: Date): { automaticosQuitados?: string[]; agregadoEn?: Date } {
  const quitados: unknown = r.removedAutoDiscounts
  const cuadra =
    Array.isArray(quitados) &&
    quitados.length > 0 &&
    quitados.length <= 20 &&
    quitados.every(id => typeof id === 'string' && /^[\w-]{1,40}$/.test(id))
  const hora = [r.addedAt, r.autoDiscount?.addedAt]
    .map(h => (noEsFecha(h) ? NaN : Date.parse(h!)))
    .find(ms => ms > llegada.getTime() - UN_MES_MS)
  return {
    ...(cuadra ? { automaticosQuitados: [...new Set<string>(quitados)].sort() } : {}),
    ...(hora !== undefined ? { agregadoEn: new Date(Math.min(hora, llegada.getTime())) } : {}),
  }
}

function participa(d: DescuentoDeHoy, producto: { id: string; categoryId: string | null }): boolean {
  if (d.scope === 'ITEM') return d.targetItemIds.length === 0 || d.targetItemIds.includes(producto.id)
  if (d.scope === 'CATEGORY')
    return d.targetCategoryIds.length === 0 || (producto.categoryId !== null && d.targetCategoryIds.includes(producto.categoryId))
  return true // otro alcance ya no se pone solo: es DESCUENTO_CAMBIO
}

/**
 * Para el rastro. Entre dos % sobra decir el tipo; si alguno es un monto, sin él un `value: 10` no dice si son pesos o por ciento. El grupo,
 * sólo si la firmada o la de hoy tienen uno.
 */
const comoEstaHoy = (hoy: DescuentoDeHoy, firmada: Rebaja, grupoFirmado: string | null) => ({
  name: hoy.name,
  value: Number(hoy.value),
  active: hoy.active,
  ...(esMonto(firmada) || hoy.type === 'FIXED_AMOUNT' ? { type: hoy.type } : {}),
  ...(grupoFirmado || hoy.customerGroupId ? { customerGroupId: hoy.customerGroupId } : {}),
})

/**
 * hz:2eb4740a:D14 · el grupo de HOY de esa persona. `null`: sin cliente, sin grupo, o el grupo está eliminado. Si su ficha se juntó con otra,
 * el de la que quedó.
 */
export async function grupoDelCliente(
  db: Pick<Prisma.TransactionClient, 'customer'>,
  venueId: string,
  customerId: string | null | undefined,
): Promise<string | null> {
  if (!customerId) return null
  const customerGroup = { where: { active: true }, select: { id: true } }
  const ficha = await db.customer.findFirst({
    where: { id: customerId, venueId },
    select: { customerGroup, juntadaCon: { select: { customerGroup } } },
  })
  return (ficha?.juntadaCon ?? ficha)?.customerGroup?.id ?? null
}

/** Decide todos los renglones con UNA lectura de `Discount`. La llave es de quien llama. `grupoId`: el del cliente (`grupoDelCliente`). */
export async function decidirAutomaticos(
  db: Db,
  venueId: string,
  zona: string,
  renglones: Array<{ llave: string; autoDiscount: AutoDiscountDelRenglon; producto: { id: string; categoryId: string | null } }>,
  llegada: Date,
  grupoId: string | null,
): Promise<Map<string, DecisionAutomatica>> {
  const leidos = renglones.map(r => ({ ...r, regla: leerFirmaDeReglaDeCaja(r.autoDiscount.firma, venueId) }))
  const ids = [...new Set(leidos.flatMap(r => (r.regla ? [r.regla.id] : [])))]
  const deHoy = new Map(
    (ids.length > 0 ? await db.discount.findMany({ where: { id: { in: ids }, venueId }, select: CAMPOS, take: ids.length }) : []).map(d => [
      d.id,
      d,
    ]),
  )

  return new Map(
    leidos.map(({ llave, autoDiscount, producto, regla }): [string, DecisionAutomatica] => {
      if (!regla) return [llave, { entra: false, motivo: 'FIRMA', rastro: { motivo: 'FIRMA' } }]
      const { emitidaEn, ...firmado } = regla
      const hoy = deHoy.get(regla.id)
      // El reloj del aparato puede andar mal: ni antes de que existiera la regla, ni después de llegar.
      const dicha = noEsFecha(autoDiscount.addedAt) ? llegada.getTime() : Date.parse(autoDiscount.addedAt!)
      const hora = new Date(Math.min(Math.max(dicha, emitidaEn.getTime()), llegada.getTime()))
      const sinComprobar: MotivoSinComprobar | null = !hoy
        ? 'DESCUENTO_BORRADO'
        : !enSuHora(regla, hora, zona)
          ? 'HORA'
          : !participa(hoy, producto)
            ? 'PRODUCTO_NO_PARTICIPA'
            : ![null, grupoId].includes(grupoDe(regla))
              ? 'CLIENTE_NO_ES_DEL_GRUPO'
              : !hoy.autoApplyInPos || motivoNoEntraSolo(hoy) !== null || !isDeepStrictEqual(firmado, loQueSeFirma(hoy))
                ? 'DESCUENTO_CAMBIO'
                : null
      const { id: discountId, name } = regla
      const rebaja = rebajaDe(regla)
      return [
        llave,
        {
          entra: true,
          discountId: hoy ? discountId : null,
          name,
          rebaja,
          sinComprobar,
          rastro: {
            motivo: sinComprobar,
            discountId,
            name,
            ...rebaja,
            addedAt: hora.toISOString(),
            emitidaEn: emitidaEn.toISOString(),
            ...(hoy ? { hoy: comoEstaHoy(hoy, rebaja, grupoDe(regla)) } : {}),
          },
        },
      ]
    }),
  )
}

/** Un renglón = una fila, espejo de lo que ya vive en él. Nadie la aplicó ni la aprobó. */
export function filaDelAutomatico(p: {
  orderId: string
  itemId: string
  decision: Extract<DecisionAutomatica, { entra: true }>
  pesos: number
}): Prisma.OrderDiscountUncheckedCreateInput {
  const { discountId, name, rebaja, rastro } = p.decision
  return buildItemDiscountRow({
    orderId: p.orderId,
    itemId: p.itemId,
    discount: { id: rastro.discountId, borrado: discountId === null, name, ...tipoYValor(rebaja) },
    discountAmountPesos: p.pesos,
    appliedById: null,
    automatico: true,
  })
}

/**
 * Los que siguen existiendo, y nadie los borra hasta que termine esta transacción. Va antes de insertar el renglón: con la liga a uno recién
 * borrado, la llave foránea tumbaría una venta ya cobrada. `KEY SHARE` es lo que esa llave pide de todos modos: sólo choca con el borrado, no
 * con quien suma usos (`tomarFilas`), y en el mismo orden que él (por id).
 */
export async function soloDescuentosVivosEnTx(tx: TxConReintento, venueId: string, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const filas = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "Discount"
    WHERE "venueId" = ${venueId} AND id = ANY(${ids}::text[])
    ORDER BY id
    FOR KEY SHARE`
  return new Set(filas.map(f => f.id))
}

/**
 * El dueño pudo borrar el descuento después de que se leyó: ese renglón entra igual, sin liga, con el nombre que vio el cliente y con rastro.
 * Va antes de escribir cualquier renglón. Regresa copias, para que un reintento de la transacción parta de lo que se decidió.
 */
export async function desligarBorradosEnTx<T extends { decision: DecisionAutomatica }>(
  tx: TxConReintento,
  venueId: string,
  automaticos: T[],
): Promise<T[]> {
  const vivos = await soloDescuentosVivosEnTx(tx, venueId, idsDeAutomaticos(automaticos))
  return automaticos.map(a => {
    const { decision } = a
    if (!decision.entra || !decision.discountId || vivos.has(decision.discountId)) return a
    const motivo = 'DESCUENTO_BORRADO'
    return { ...a, decision: { ...decision, discountId: null, sinComprobar: motivo, rastro: { ...decision.rastro, motivo } } }
  })
}

/** UN renglón de bitácora por venta con los automáticos que no cuadran, en la transacción que la guarda. Si todos cuadran, ninguno. */
export async function anotarAutomaticosSinComprobarEnTx(
  tx: TxConReintento,
  v: { venueId: string; orderId: string; staffId: string | null; automaticos: AutomaticoDelRenglon[]; data: Record<string, unknown> },
): Promise<void> {
  const renglones = v.automaticos.filter(a => !a.decision.entra || a.decision.sinComprobar !== null)
  if (renglones.length === 0) return
  await writeLegacyActivityAuditTx(tx, {
    staffId: v.staffId,
    venueId: v.venueId,
    action: 'ORDER_AUTO_DISCOUNT_UNVERIFIED',
    entity: 'Order',
    entityId: v.orderId,
    data: {
      ...v.data,
      renglones: renglones.map(({ decision, ...renglon }) => ({ ...renglon, ...decision.rastro })),
    } as Prisma.InputJsonValue,
  })
}
