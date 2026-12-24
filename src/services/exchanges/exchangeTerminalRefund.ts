// src/services/exchanges/exchangeTerminalRefund.ts
/**
 * La devolución de la TERMINAL que llega después de un cambio (Codex rM1 P1, decisión «A» del founder, 28-oct).
 *
 * La terminal devuelve a la tarjeta con el SDK y DESPUÉS avisa (`recordRefund`). Si en medio un cambio usó ese cobro —el gemelo
 * del crédito no toca al banco y la diferencia devuelta sale en efectivo o transferencia—, el tope de siempre rechazaría una
 * devolución que el banco YA hizo: dinero fuera sin asiento. Aquí se mide lo que el banco todavía tiene del cobro, se anota hasta
 * eso, y los cambios que usaron el cobro van a «Cambios por revisar». Sólo con tarjeta procesada por Avoqado: en efectivo la
 * terminal avisa antes de entregar nada y el rechazo de siempre es correcto.
 * Promesa: docs/audit/2026-10-20-cambio-de-producto/promesa-devolucion-de-terminal-tras-cambio.md
 *
 * Lo mismo después de un SALDO A FAVOR (spec 2026-10-30-saldo-a-favor §5.5, opción 1 del founder: avisar y congelar; S7): lo que se
 * pasó a saldo tampoco salió del banco. Se anota, y en la misma transacción se escribe la anomalía `STORE_CREDIT_DOUBLE_REFUND` y se
 * bloquean los sobres que recibieron ese saldo. No se recupera nada solo: las ventas quedan con la doble resta hasta que el contador
 * lo corrija.
 */
import { createHash } from 'crypto'
import { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import type { CasoNuevo } from '@/services/moneyCases/abrirCasos'
import { aCentavos } from '@/services/shared/repartoDescuento'
import { paymentIsAvoqadoSettled, type TenderSemanticsPayment } from '@/services/shared/tenderSemantics'
import { lockGiftCardsForUpdate, operarSobreDeGerenteEnTx, type LockedGiftCard } from '@/services/giftCards/giftCardLedger'
import { recordGiftCardAnomaly } from '@/services/giftCards/giftCardAnomaly'
import { sqlNoEsDelMedioSaldoAFavor } from '@/services/storeCredit/saldoAFavorEnLectores'
import { EXCHANGE_REFUND_ROLE, sqlOrigenEconomico } from './exchangeMarks'
import type { TxConReintento } from '@/utils/serializableRetry'

export const TERMINAL_REFUND_AFTER_EXCHANGE = 'TERMINAL_REFUND_AFTER_EXCHANGE'

interface FilaDeReembolso {
  amount: unknown
  tipAmount: unknown
  status: string
  processorData?: unknown
  tenderType?: { systemKind: string | null } | null
  /** Sólo para el caso de dinero (hz:8c55a053:D1): de qué devolución se trata y cuándo entró. */
  id?: string
  createdAt?: Date
  /** La autorización del procesador: sólo la escribe la terminal (`recordRefund`); el panel y el POS la dejan vacía. */
  authorizationNumber?: string | null
  referenceNumber?: string | null
}

/** CREDIT y DIFFERENCE no pasaron por el banco. CHAIN no aplica: la terminal no devuelve cobros con crédito. */
function marcaDeCambio(fila: FilaDeReembolso): { exchangeId: string | null } | null {
  const exchange = (fila.processorData as { exchange?: { role?: unknown; exchangeId?: unknown } } | null)?.exchange
  if (exchange?.role !== EXCHANGE_REFUND_ROLE.CREDIT && exchange?.role !== EXCHANGE_REFUND_ROLE.DIFFERENCE) return null
  return { exchangeId: typeof exchange.exchangeId === 'string' ? exchange.exchangeId : null }
}

/** Lo que los cambios usaron de este cobro sin pasar por el banco, en centavos (venta + propina, sólo COMPLETED). */
export function centavosQueUsaronLosCambios(filas: readonly FilaDeReembolso[]): number {
  return filas
    .filter(f => f.status === 'COMPLETED' && marcaDeCambio(f))
    .reduce((sum, f) => sum + Math.abs(aCentavos(f.amount)) + Math.abs(aCentavos(f.tipAmount)), 0)
}

/**
 * El tope de la terminal: lo que el BANCO todavía tiene = lo que queda por devolver + lo que se devolvió sin pasar por el banco (los
 * cambios —gemelo del crédito y diferencia— y el saldo a favor). Cada fila cuenta una vez: la diferencia de un Cambio que se fue a saldo
 * lleva las dos marcas. Sólo COMPLETED.
 */
export function centavosQueNoPasaronPorElBanco(filas: readonly FilaDeReembolso[]): number {
  return filas
    .filter(f => f.status === 'COMPLETED' && (marcaDeCambio(f) || f.tenderType?.systemKind === 'STORE_CREDIT'))
    .reduce((sum, f) => sum + Math.abs(aCentavos(f.amount)) + Math.abs(aCentavos(f.tipAmount)), 0)
}

/** Su gemelo en SQL, para la devolución `r`: ¿SÍ pasó por el banco? Sin marca de cambio, sí (el `COALESCE`: un NULL la escondería). */
export const sqlPasoPorElBanco = (): Prisma.Sql =>
  Prisma.sql`COALESCE(r."processorData"->'exchange'->>'role', '') NOT IN (${EXCHANGE_REFUND_ROLE.CREDIT}, ${EXCHANGE_REFUND_ROLE.DIFFERENCE})
    AND ${sqlNoEsDelMedioSaldoAFavor('r')}`

/**
 * Lo devuelto de más que trae ESTA devolución de la terminal: el exceso nuevo sobre el cobro, medido bajo su candado (Codex plan r1,
 * h8). Lo que ya se avisó en una devolución anterior no se vuelve a contar: $400 + $150 de saldo sobre $500 → $50; otra de $100 → $100.
 */
export function duplicadoCents(p: { totalCents: number; devueltoAntesCents: number; esteCents: number }): number {
  return Math.max(0, p.devueltoAntesCents + p.esteCents - p.totalCents) - Math.max(0, p.devueltoAntesCents - p.totalCents)
}

export interface AbonoDeSaldoDelCobro {
  refundPaymentId: string
  giftCardId: string
  montoCents: number
}

/**
 * Los abonos a saldo a favor que salieron de este cobro y sus sobres, BLOQUEADOS (un solo `lockGiftCardsForUpdate`, id ASC). Por ORIGEN
 * económico (`sqlOrigenEconomico`): los REFUND que lo tienen como `originalPaymentId` y los de la cadena de un Cambio que lo tienen como
 * `rootPaymentId`; de ésos, los que se abonaron a saldo (sólo ellos tienen el movimiento `saldo-a-favor:<id del REFUND>` de la libreta,
 * que da el sobre).
 * Se llama bajo el candado del cobro y ANTES de reclamar el turno (Codex plan r2, h1): Order → Payment → sobres → Shift, como el
 * cobro con saldo. Sin abonos, ningún candado.
 */
export async function sobresDeSaldoDelCobroEnTx(
  tx: TxConReintento,
  p: { venueId: string; paymentId: string },
): Promise<{ abonos: AbonoDeSaldoDelCobro[]; sobres: LockedGiftCard[] }> {
  const filas = await tx.$queryRaw<Array<{ refundPaymentId: string; giftCardId: string; montoCents: bigint | number }>>`
    SELECT r.id AS "refundPaymentId", a."giftCardId", ROUND(a.amount * 100)::bigint AS "montoCents"
    FROM "Payment" r
    JOIN "GiftCardActivity" a ON a."venueId" = r."venueId" AND a."operationKey" = 'saldo-a-favor:' || r.id
    WHERE r."venueId" = ${p.venueId}
      AND r.type = 'REFUND'
      AND r.status = 'COMPLETED'
      AND ${sqlOrigenEconomico('r')} = ${p.paymentId}
    ORDER BY r.id`
  const abonos = filas.map(f => ({ refundPaymentId: f.refundPaymentId, giftCardId: f.giftCardId, montoCents: Number(f.montoCents) }))
  return {
    abonos,
    sobres: await lockGiftCardsForUpdate(
      tx,
      abonos.map(a => a.giftCardId),
    ),
  }
}

/**
 * Opción 1 (avisar y congelar), en la MISMA transacción que anota la devolución de la terminal. Nunca rechaza: el banco ya devolvió.
 * - Bloquea cada sobre ACTIVE (`SUSPICIOUS_ACTIVITY` y la nota del folio); uno ya bloqueado o desactivado no se toca.
 *   Sus filas ya están apartadas desde antes del turno (`sobresDeSaldoDelCobroEnTx`): aquí no se toma ningún candado nuevo.
 * - UNA anomalía por devolución de la terminal (`giftcard:STORE_CREDIT_DOUBLE_REFUND:<id del REFUND>`), con lo duplicado nuevo y TODOS
 *   los abonos de ese cobro (puede haber varias destinatarias).
 */
export async function avisarYCongelarSaldoDuplicadoEnTx(
  tx: TxConReintento,
  p: {
    venueId: string
    originalPaymentId: string
    refundPaymentId: string
    refundCents: number
    duplicadoCents: number
    folio: string
    staffId: string
    saldo: { abonos: AbonoDeSaldoDelCobro[]; sobres: LockedGiftCard[] }
  },
): Promise<void> {
  if (p.saldo.abonos.length === 0 || p.duplicadoCents <= 0) return
  const congelados: string[] = []
  for (const sobre of p.saldo.sobres) {
    if (sobre.status !== 'ACTIVE') continue
    await operarSobreDeGerenteEnTx(tx, {
      venueId: p.venueId,
      giftCardId: sobre.id,
      staffId: p.staffId,
      operationKey: `doble-devolucion:${p.refundPaymentId}:${sobre.id}`,
      op: {
        tipo: 'BLOQUEAR',
        reason: 'SUSPICIOUS_ACTIVITY',
        note: `Doble reembolso: la terminal reembolsó el cobro ${p.folio}, que ya tenía saldo a favor`,
      },
    })
    congelados.push(sobre.id)
  }
  const sobrePorId = new Map(p.saldo.sobres.map(s => [s.id, s]))
  await recordGiftCardAnomaly(tx, {
    check: 'STORE_CREDIT_DOUBLE_REFUND',
    id: p.refundPaymentId,
    venueId: p.venueId,
    detail: {
      originalPaymentId: p.originalPaymentId,
      terminalRefundPaymentId: p.refundPaymentId,
      terminalRefundCents: p.refundCents,
      duplicadoCents: p.duplicadoCents,
      // `estado` y `saldoCents`: como estaba el sobre cuando llegó la terminal (bajo su candado); `congelados`, los que se bloquearon aquí.
      abonos: p.saldo.abonos.map(a => {
        const sobre = sobrePorId.get(a.giftCardId)
        return {
          storeCreditRefundPaymentId: a.refundPaymentId,
          giftCardId: a.giftCardId,
          montoCents: a.montoCents,
          saldoCents: sobre ? Math.round(sobre.balance.toNumber() * 100) : null,
          estado: sobre?.status ?? null,
        }
      }),
      congelados,
    },
  })
}

/** Sólo una tarjeta que procesó Avoqado: ahí la terminal ya devolvió antes de avisar. */
export function laTerminalYaDevolvio(cobro: TenderSemanticsPayment): boolean {
  return (cobro.method === 'CREDIT_CARD' || cobro.method === 'DEBIT_CARD') && paymentIsAvoqadoSettled(cobro)
}

/**
 * Manda a revisar, en la MISMA transacción de la devolución, los cambios que usaron el cobro. Sólo un COMPLETED cambia de estado
 * (CAS por `status` y `resultRevision`); uno pendiente de cobro, cancelado o ya en revisión sólo deja su línea en la bitácora,
 * porque cambiarle el estado rompería el cierre del cobro de la diferencia.
 */
export async function mandarCambiosARevisarEnTx(
  tx: Prisma.TransactionClient,
  args: {
    venueId: string
    filas: readonly FilaDeReembolso[]
    originalPaymentId: string
    refundPaymentId: string
    refundCents: number
    staffId: string | null
  },
): Promise<string[]> {
  const ids = [...new Set(args.filas.filter(f => f.status === 'COMPLETED').flatMap(f => marcaDeCambio(f)?.exchangeId ?? []))].sort()
  for (const exchangeId of ids) {
    // Codex rM2 #1: apartada ANTES de leerla. Guardar la liga del recibo (`patchExchangePresentation`) sube `resultRevision`; leída
    // sin candado, el CAS de abajo fallaba y el cambio se quedaba COMPLETED, fuera de «Cambios por revisar».
    await tx.$queryRaw`SELECT id FROM "Exchange" WHERE id = ${exchangeId} AND "venueId" = ${args.venueId} FOR UPDATE`
    const actual = await tx.exchange.findFirst({
      where: { id: exchangeId, venueId: args.venueId },
      select: { status: true, resultRevision: true, result: true },
    })
    if (!actual) continue
    let paso = false
    if (actual.status === 'COMPLETED') {
      const result = actual.result && typeof actual.result === 'object' ? (actual.result as Prisma.JsonObject) : null
      const escrito = await tx.exchange.updateMany({
        where: { id: exchangeId, venueId: args.venueId, status: 'COMPLETED', resultRevision: actual.resultRevision },
        data: {
          status: 'NEEDS_REVIEW',
          reviewReason: TERMINAL_REFUND_AFTER_EXCHANGE,
          resultRevision: { increment: 1 },
          ...(result ? { result: { ...result, status: 'NEEDS_REVIEW', reviewReason: TERMINAL_REFUND_AFTER_EXCHANGE } } : {}),
        },
      })
      paso = escrito.count === 1
    }
    await tx.activityLog.create({
      data: {
        venueId: args.venueId,
        entity: 'Exchange',
        entityId: exchangeId,
        action: 'EXCHANGE_NEEDS_REVIEW',
        staffId: args.staffId,
        data: {
          reviewReason: TERMINAL_REFUND_AFTER_EXCHANGE,
          originalPaymentId: args.originalPaymentId,
          refundPaymentId: args.refundPaymentId,
          refundCents: args.refundCents,
          estadoDelCambio: paso ? 'NEEDS_REVIEW' : actual.status,
          origin: 'TERMINAL_REFUND',
        },
      },
    })
  }
  logger.error('La terminal devolvió a la tarjeta un cobro que ya respaldaba un cambio: se anota y el cambio va a revisar', {
    venueId: args.venueId,
    originalPaymentId: args.originalPaymentId,
    refundPaymentId: args.refundPaymentId,
    refundCents: args.refundCents,
    exchangeIds: ids,
  })
  return ids
}

/**
 * hz:8c55a053:D1 · La devolución de la terminal que NO se pudo anotar por saldo: otra devolución del mismo cobro (panel, POS, un
 * cambio, otra de la terminal) entró antes. El banco ya la devolvió, pero anotarla encima la contaría dos veces (Codex r1: vuelve a
 * cobrar un abono válido, regresa mercancía y revierte comisión y costo de más). Se sigue rechazando, ya no en silencio: abre UN
 * caso en la bandeja de casos de dinero con lo que devolvió la terminal y lo que ya estaba registrado. La llave es la huella del
 * envío (negocio, cobro, monto, autorización, referencia y la llave del cliente): el reintento de la cola no abre otro.
 * Promesa: docs/audit/2026-12-13-devolucion-terminal-sin-saldo/promesa.md (workspace).
 */
export const CATEGORIA_DEVOLUCION_SIN_REGISTRAR = 'TPV_REFUND_NOT_RECORDED'

/** De dónde vino cada devolución previa del cobro, para quien revisa el caso. */
export function origenDeLaDevolucion(fila: FilaDeReembolso): 'CAMBIO' | 'SALDO_A_FAVOR' | 'TERMINAL' | 'PANEL_O_POS' | 'OTRO' {
  if (marcaDeCambio(fila)) return 'CAMBIO'
  if (fila.tenderType?.systemKind === 'STORE_CREDIT') return 'SALDO_A_FAVOR'
  if (fila.authorizationNumber != null) return 'TERMINAL'
  const provenance = (fila.processorData as { provenance?: unknown } | null)?.provenance
  return provenance === 'MANUAL' ? 'PANEL_O_POS' : 'OTRO'
}

export interface DevolucionSinRegistrar {
  venueId: string
  originalPaymentId: string
  orderId: string | null
  orderNumber: string | null
  terminalRefundCents: number
  /** Lo que quedaba por devolver al llegar la terminal (puede ser negativo en una historia rara: se enseña en 0). */
  quedabanCents: number
  totalDelCobroCents: number
  devueltoAntesCents: number
  filas: readonly FilaDeReembolso[]
  llaveDelCliente: string | null
  authorizationNumber: string | null
  referenceNumber: string | null
  processor: string | null
  serial: string | null
  staffId: string | null
}

/** El detalle es para leerse, no para recalcular: con más de 20 devoluciones previas se guardan las primeras y el total. */
const DEVOLUCIONES_EN_EL_CASO = 20

/**
 * ¿La terminal trae algo del banco? Basta UNA de las dos (la PAX puede mandar la autorización vacía, Codex r3 #1 de #1097); sin
 * ninguna no hay nada que diga que el banco devolvió (r4 #1), y la marca «OFFLINE» del chip en cualquiera es sin banco (r2 #3: la PAX
 * 1.2.0 la pone en las dos). La comparten el rechazo por saldo y los demás rechazos (hz:ac5a6c53:D1).
 */
const esMarcaSinBanco = (v: unknown) => typeof v === 'string' && /^offline/i.test(v.trim())

/** hz:ac5a6c53:D1 (Codex r4 #2): UN solo criterio de «dato del banco» para todo: texto no vacío y sin la marca OFFLINE del chip. */
export const esDatoDelBanco = (v: unknown) => typeof v === 'string' && v.trim() !== '' && !esMarcaSinBanco(v)

export function traeEvidenciaDelBanco(aut: unknown, ref: unknown): boolean {
  return !esMarcaSinBanco(aut) && !esMarcaSinBanco(ref) && (esDatoDelBanco(aut) || esDatoDelBanco(ref))
}

/** hz:ac5a6c53:D1 (Codex r1 #5): la llave del cliente, preparada igual para todo caso de la terminal (saldo y demás rechazos). */
export function llaveParaLaHuella(v: unknown): string | null {
  return typeof v === 'string' ? v.trim().slice(0, 64) || null : null
}

/**
 * La llave del caso: huella del envío (negocio, cobro, monto, autorización, referencia y la llave del cliente). La comparten el rechazo
 * por saldo y los demás rechazos (hz:ac5a6c53:D1): el mismo envío nunca abre dos casos, venga por donde venga.
 */
export function llaveDeDevolucionSinRegistrar(d: {
  venueId: string
  originalPaymentId: unknown
  terminalRefundCents: unknown
  authorizationNumber: unknown
  referenceNumber: unknown
  llaveDelCliente: string | null
}): string {
  // Codex r4 #1 (familia de r2 #1 y r3 #1): los dos caminos le pasan los valores TAL CUAL llegaron y la conversión a texto vive SÓLO
  // aquí, así un envío da la misma llave venga por donde venga. Para texto, números y vacíos es lo mismo que el `join` de antes.
  const huella = createHash('sha256')
    .update(
      [d.venueId, d.originalPaymentId, d.terminalRefundCents, d.authorizationNumber, d.referenceNumber, d.llaveDelCliente]
        .map(parteDeLaHuella)
        .join('\u0000'),
    )
    .digest('hex')
    .slice(0, 40)
  return `tpv-devolucion-sin-registrar:${huella}`
}

export function casoDeDevolucionSinRegistrar(d: DevolucionSinRegistrar): CasoNuevo {
  const pesos = (cents: number) => (Math.max(0, cents) / 100).toFixed(2)
  // Codex r3 #2 y r4 #2: primero las que comparten autorización Y referencia con este envío, luego las que comparten una, así el
  // tope de DEVOLUCIONES_EN_EL_CASO nunca deja fuera a la que lo explicaría.
  const coincide = (f: FilaDeReembolso) =>
    Number(!!d.authorizationNumber && f.authorizationNumber === d.authorizationNumber) +
    Number(!!d.referenceNumber && f.referenceNumber === d.referenceNumber)
  const completadas = d.filas.filter(f => f.status === 'COMPLETED').sort((a, b) => coincide(b) - coincide(a))
  return {
    category: CATEGORIA_DEVOLUCION_SIN_REGISTRAR,
    key: llaveDeDevolucionSinRegistrar(d),
    venueId: d.venueId,
    amount: pesos(d.terminalRefundCents),
    expectedState: {
      orderId: d.orderId,
      orderNumber: d.orderNumber,
      monto: pesos(d.terminalRefundCents),
      quedaban: pesos(d.quedabanCents),
      motivo:
        'La terminal ya devolvió este dinero a la tarjeta, pero el cobro ya tenía otra devolución registrada y no cabía: no se anotó. ' +
        'Revisar con el negocio si la otra devolución era la misma (corregirla en el panel) o un dinero aparte (se devolvió de más).',
    },
    observedState: {
      originalPaymentId: d.originalPaymentId,
      terminalRefundCents: d.terminalRefundCents,
      quedabanCents: d.quedabanCents,
      totalDelCobroCents: d.totalDelCobroCents,
      devueltoAntesCents: d.devueltoAntesCents,
      devolucionesAntes: completadas.slice(0, DEVOLUCIONES_EN_EL_CASO).map(f => ({
        refundPaymentId: f.id ?? null,
        montoCents: Math.abs(aCentavos(f.amount)) + Math.abs(aCentavos(f.tipAmount)),
        origen: origenDeLaDevolucion(f),
        at: f.createdAt?.toISOString() ?? null,
        // Codex r2 #4: un reenvío sin llave de una devolución ya anotada se reconoce por su autorización y su referencia.
        authorizationNumber: f.authorizationNumber ?? null,
        referenceNumber: f.referenceNumber ?? null,
      })),
      devolucionesAntesTotal: completadas.length,
      llaveDeLaTerminal: d.llaveDelCliente,
      authorizationNumber: d.authorizationNumber,
      referenceNumber: d.referenceNumber,
      processor: d.processor,
      serial: d.serial,
      staffId: d.staffId,
    },
  }
}

/**
 * hz:ac5a6c53:D1 · Lo demás que Avoqado le rechaza para siempre (400/404/422) a la terminal que dice que ya devolvió: cobro no
 * encontrado, no completado, «reembolsar un reembolso», un monto que no se puede leer. Ahí no se anota nada, pero el dinero pudo haber
 * salido: queda un caso. Es la terminal la que lo afirma (Codex r1 #2: la Nexgo manda `ANGELPAY_SDK` y la referencia de la VENTA), así
 * que el caso pide confirmarlo en el portal del procesador. Misma categoría y misma llave que el del saldo: un envío, un caso.
 */
export interface ReembolsoRechazado {
  venueId: string
  /** Lo que mandó la terminal, tal cual llegó (la llave lo usa así; el caso lo enseña como texto). */
  originalPaymentId: unknown
  /** Null cuando la terminal mandó un monto que no es un entero de centavos. */
  terminalRefundCents: number | null
  montoTalCualLlego: unknown
  cobro: {
    encontrado: boolean
    status: string | null
    type: string | null
    orderId: string | null
    orderNumber: string | null
    /** Codex r4 #3: con lo que se busca la devolución en el procesador cuando el envío no lo trae. */
    authorizationNumber: string | null
    referenceNumber: string | null
  }
  rechazo: { status: number; message: string; code: string | null }
  llaveDelCliente: string | null
  /** Tal cual llegaron (la llave los usa así). */
  authorizationNumber: unknown
  referenceNumber: unknown
  processor: string | null
  serial: string | null
  staffId: string | null
}

function parteDeLaHuella(v: unknown): string {
  if (v == null) return ''
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : textoSeguro(v)
}

/** Lo que se enseña en el caso: el texto tal cual, o el JSON de lo que no lo es. */
const paraMostrar = (v: unknown): string | null => (v == null ? null : typeof v === 'string' ? v : textoSeguro(v).slice(0, 120))

/** Codex r3 #1: un monto que llegó como objeto (p. ej. con una llave «toString») no debe tumbar el caso con un 500 eterno. */
function textoSeguro(v: unknown): string {
  try {
    return typeof v === 'string' ? v : (JSON.stringify(v) ?? String(v))
  } catch {
    return '?'
  }
}

export function casoDeReembolsoRechazado(d: ReembolsoRechazado): CasoNuevo {
  const monto = d.terminalRefundCents == null ? null : (d.terminalRefundCents / 100).toFixed(2)
  return {
    category: CATEGORIA_DEVOLUCION_SIN_REGISTRAR,
    key: llaveDeDevolucionSinRegistrar({ ...d, terminalRefundCents: d.terminalRefundCents ?? d.montoTalCualLlego }),
    venueId: d.venueId,
    amount: monto,
    expectedState: {
      orderId: d.cobro.orderId,
      orderNumber: d.cobro.orderNumber,
      monto,
      evidencia: 'LA_TERMINAL_LO_AFIRMA',
      motivo:
        `La terminal informa que ya devolvió este dinero a la tarjeta, pero Avoqado rechazó su registro: «${d.rechazo.message}». ` +
        'No se anotó. Confirmar la devolución en el portal del procesador (autorización y referencia de abajo) y, si salió, ' +
        'registrarla en el panel o explicarla con el negocio.',
    },
    observedState: {
      originalPaymentId: paraMostrar(d.originalPaymentId)?.slice(0, 64) ?? null,
      cobroEncontrado: d.cobro.encontrado,
      autorizacionDelCobro: d.cobro.authorizationNumber,
      referenciaDelCobro: d.cobro.referenceNumber,
      estadoDelCobro: d.cobro.status,
      tipoDelCobro: d.cobro.type,
      terminalRefundCents: d.terminalRefundCents,
      montoTalCualLlego: d.terminalRefundCents == null ? textoSeguro(d.montoTalCualLlego).slice(0, 40) : undefined,
      rechazo: { status: d.rechazo.status, code: d.rechazo.code },
      llaveDeLaTerminal: d.llaveDelCliente,
      authorizationNumber: paraMostrar(d.authorizationNumber),
      referenceNumber: paraMostrar(d.referenceNumber),
      processor: d.processor,
      serial: d.serial,
      staffId: d.staffId,
    },
  }
}
