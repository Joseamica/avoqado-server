/**
 * Lo que revisa quien ESCRIBE un descuento por «se pone solo en la caja» (`Discount.autoApplyInPos`, hz:3d4be3d8:D3), dentro de su transacción.
 * Se prende y se apaga en el panel y en el MCP; las apps sólo cuidan al que ya está marcado. Qué puede ir solo: `descuentoSoloEnLaCaja.ts`.
 */
import { Prisma } from '@prisma/client'
import { BadRequestError, ConflictError } from '@/errors/AppError'
import { CAMBIO_CRUZADO, huellaDeLaRegla } from '@/services/dashboard/reglasDeDescuento'
import type { TxConReintento } from '@/utils/serializableRetry'
import { CAMPOS_PARA_ENTRAR_SOLO, motivoNoEntraSolo, TEXTO_NO_ENTRA_SOLO, TOPE_DE_AUTOMATICOS } from './descuentoSoloEnLaCaja'
import { tomarFilas } from './usoDelDescuento'

const CAMPOS = { ...CAMPOS_PARA_ENTRAR_SOLO, autoApplyInPos: true } satisfies Prisma.DiscountSelect
type Descuento = Prisma.DiscountGetPayload<{ select: typeof CAMPOS }>

const NO_APLICA = 'AUTO_POS_NO_APLICA'
const SOLO_EN_PORCENTAJE = 'Por ahora sólo un descuento en porcentaje se pone solo en la caja: éste lo escoge tu equipo al cobrar.'
const SIN_GRUPO_TODAVIA = 'Para un grupo de clientes todavía no se pone solo en la caja: tu equipo lo escoge al cobrar.'

/** Lo que vale cada campo si el alta no lo manda (los mismos valores de fábrica de la base). */
const SIN_GUARDAR: Descuento = {
  active: true,
  type: 'PERCENTAGE',
  value: new Prisma.Decimal(0),
  scope: 'ORDER',
  minPurchaseAmount: null,
  maxDiscountAmount: null,
  maxTotalUses: null,
  maxUsesPerCustomer: null,
  minQuantity: null,
  customerGroupId: null,
  customerGroup: null,
  requiresApproval: false,
  source: null,
  couponCodes: [],
  customerDiscounts: [],
  autoApplyInPos: false,
}

/** Cómo queda el descuento: lo guardado (`null` = se está creando) más lo que se va a escribir. */
export function comoQueda<D extends Descuento>(guardado: D | null, cambio: object): D {
  const base = guardado ?? (SIN_GUARDAR as D)
  const escrito = Object.fromEntries(Object.entries(cambio).filter(([campo, valor]) => campo in base && valor !== undefined))
  const queda = { ...base, ...escrito } as D
  const importe = (n: Prisma.Decimal | null) => (n === null ? null : new Prisma.Decimal(n))
  return {
    ...queda,
    value: new Prisma.Decimal(queda.value),
    minPurchaseAmount: importe(queda.minPurchaseAmount),
    maxDiscountAmount: importe(queda.maxDiscountAmount),
    // Guardar un descuento no escribe su origen, sus cupones ni sus clientes: mandan los de la base.
    source: base.source,
    couponCodes: base.couponCodes,
    customerDiscounts: base.customerDiscounts,
  }
}

/** Prender uno espera al otro que se esté prendiendo en el negocio: dos a la vez no pasan juntos del tope. Va ANTES de tomar la fila. */
async function candadoDeAutomaticos(tx: TxConReintento, venueId: string): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`automaticos:${venueId}`}, 0))::text`
}

type Lector = Pick<Prisma.TransactionClient, 'discount'>
/** `desdeLaApp`: en la tableta no existe «Caja», así que el rechazo dice dónde se quita. */
type Puerta = { desdeLaApp?: boolean }
type Revision = Puerta & { venueId: string; discountId: string | null; resultante: Descuento }

/** `APAGADO` no se rechaza: uno marcado puede estar apagado, y no cuenta en el tope hasta que se reactiva. */
async function revisar(tx: Lector, { venueId, discountId, resultante, desdeLaApp }: Revision, guardado: Descuento | null): Promise<void> {
  if (!resultante.autoApplyInPos) return
  const motivo = motivoNoEntraSolo(resultante)
  // ponytail: puerta cerrada hasta que las cajas nuevas estén publicadas (hz:2eb4740a:D14); la abre el PR del panel. Al abrir la de los grupos,
  // `comoQueda` tiene que leer el grupo que se le va a poner: `resultante.customerGroup` es el que ya estaba guardado.
  const texto =
    resultante.type === 'FIXED_AMOUNT'
      ? SOLO_EN_PORCENTAJE
      : resultante.customerGroupId
        ? SIN_GRUPO_TODAVIA
        : motivo && motivo !== 'APAGADO'
          ? TEXTO_NO_ENTRA_SOLO[motivo]
          : null
  if (texto)
    throw new BadRequestError(
      texto + (guardado?.autoApplyInPos ? ` Quita «Caja»${desdeLaApp ? ' en el panel' : ''} para guardarlo así.` : ''),
      NO_APLICA,
    )

  const yaContaba = guardado?.autoApplyInPos && guardado.active
  if (!resultante.active || yaContaba) return
  // Cuentan todos los marcados y activos, puedan o no ir solos hoy.
  const otros = await tx.discount.count({
    where: { venueId, autoApplyInPos: true, active: true, ...(discountId !== null && { id: { not: discountId } }) },
  })
  if (otros >= TOPE_DE_AUTOMATICOS)
    throw new ConflictError(`Ya tienes ${TOPE_DE_AUTOMATICOS} descuentos que se ponen solos: apaga uno.`, 'AUTO_POS_TOPE')
}

/** Si el descuento queda marcado, exige que pueda ir solo y que quepa en el tope. Sin marcar no hace nada. */
export async function exigirQuePuedaEntrarSolo(tx: TxConReintento, revision: Revision): Promise<void> {
  if (!revision.resultante.autoApplyInPos) return
  await candadoDeAutomaticos(tx, revision.venueId)
  await revisar(tx, revision, null)
}

type Edicion = Puerta & {
  venueId: string
  discountId: string
  cambio: { autoApplyInPos?: boolean; active?: boolean; value?: unknown; expectedFingerprint?: string }
}

/** Lee el descuento y revisa cómo queda con `cambio`. Sola no aparta nada: así la usa el asistente para decir el motivo antes del «sí». */
export async function revisarCambio(db: Lector, { cambio, ...donde }: Edicion): Promise<void> {
  const { couponCodes, customerDiscounts, customerGroup } = CAMPOS
  const guardado = await db.discount.findUnique({
    where: { id: donde.discountId, venueId: donde.venueId },
    include: { couponCodes, customerDiscounts, customerGroup },
  })
  if (!guardado) return // lo borraron: el `update` de quien llama lo dice
  const resultante = comoQueda(guardado, cambio)
  // Primero, que la regla siga siendo la que vio. Si lo que pide ya está puesto, pasa: es su propio guardado, que repite porque se perdió la
  // respuesta (Codex r5, CA5-1).
  const { expectedFingerprint: vio } = cambio
  const deHoy = huellaDeLaRegla(guardado)
  if (vio !== undefined && vio !== deHoy && huellaDeLaRegla(resultante) !== deHoy) throw new ConflictError(CAMBIO_CRUZADO)
  await revisar(db, { ...donde, resultante }, guardado)
}

/**
 * Al editar, SIEMPRE (también uno sin marcar): lo revisa con su fila ya tomada. Sin tomarla, una persona marca «Caja», otra pone «Requiere
 * aprobación» en ese instante, cada una lee lo de antes y quedan las dos.
 */
export async function exigirQueSigaEntrandoSolo(tx: TxConReintento, edicion: Edicion): Promise<void> {
  if (edicion.cambio.autoApplyInPos || edicion.cambio.active) await candadoDeAutomaticos(tx, edicion.venueId)
  await tomarFilas(tx, edicion.venueId, [edicion.discountId])
  await revisarCambio(tx, edicion)
}

export const EN_LA_CAJA_SIN_CUPON =
  'Este descuento se pone solo en la caja. Quita «Caja» en el descuento, desde el panel, para poder darle un cupón.'
export const EN_LA_CAJA_SIN_CLIENTE =
  'Este descuento se pone solo en la caja para todos. Quita «Caja» en el descuento para poder asignarlo a un cliente.'

/**
 * Un cupón o un cliente asignado que queda ACTIVO no va con uno que se pone solo a todos. Se llama en la transacción que lo escribe, antes de
 * escribirlo: toma la misma fila que quien marca «Caja» y la lee ya tomada, así que de dos guardados a la vez el segundo ve lo del primero.
 */
export async function exigirQueNoSePongaSolo(tx: TxConReintento, venueId: string, discountId: string, texto: string): Promise<void> {
  await tomarFilas(tx, venueId, [discountId])
  const descuento = await tx.discount.findUnique({ where: { id: discountId, venueId }, select: { autoApplyInPos: true } })
  if (descuento?.autoApplyInPos) throw new BadRequestError(texto, NO_APLICA)
}
