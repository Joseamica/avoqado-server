import { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import { cualesSonNuestras, suma } from '@/services/online-ordering/card/porFuera'
import { avisoDeDevolucionDeVenta } from '@/services/payments/avisoDeDevolucionDeVenta'
import { getProvider } from '@/services/payments/provider-registry'
import type { AccountRefund } from '@/services/payments/providers/provider.interface'
import {
  aQuienSeAvisa,
  casoAbierto,
  casoCerrado,
  CATEGORIA_RECLAMO_DE_VENTA,
  crearAvisos,
  emitirAvisos,
  porRegistrar,
  ventasDe,
  type Venta,
} from '@/services/payments/reclamoDeVenta'
import { cuentasConCobros } from '@/services/payments/reclamosAlBanco'
import { recorrerCuentasDeStripe } from '@/services/payments/recorrerCuentasDeStripe'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'

/**
 * hz:866db0a4:D1: el negocio reembolsa un paquete o una liga de pago desde su propio panel de Stripe. Lo que Avoqado manda a la tarjeta de
 * una liga (D5) se reconoce y no cuenta aquí: lo demás lo hizo el negocio por fuera. Se le avisa qué salió, qué puede seguir usando el
 * cliente y dónde se arregla; Avoqado no quita clases, no mueve dinero y no cambia la venta. Su caso de dinero queda abierto sólo mientras
 * haya algo que hacer.
 */
export const CATEGORIA_DEVOLUCION_DE_VENTA = 'ONLINE_SALE_REFUNDED_OUTSIDE_AVOQADO'
export const llaveDeLaDevolucion = (paymentIntentId: string) => `devolucion-venta:${paymentIntentId}`

const DIA_MS = 24 * 60 * 60 * 1000
/** Stripe intenta uno pendiente hasta 45 días, y el banco lo puede rebotar hasta 30 después: antes de eso todavía puede cambiar. */
const VENTANA_MS = 75 * DIA_MS
/** Qué cuentas se leen: las que cobraron algo en línea que todavía se pueda reembolsar. */
const COBROS_MS = 540 * DIA_MS
const LIMITES = { timeoutMs: 10_000, maxNetworkRetries: 0 }

/** Todo en pesos, como lo enseña la bandeja de casos. `avisado`: hasta dónde ya sabe el negocio. `rechazado`: salió y Stripe lo regresó. */
type Visto = { cobrado: string; devuelto: string; avisado: string; rechazado: string }
type Cuenta = { id: string; venueId: string }
/** `devueltoCents`: lo que salió por fuera de Avoqado. `porAvoqadoCents`: lo que mandó él a la tarjeta de una liga. */
type Devuelto = { paymentIntentId: string; cargoCents: number; devueltoCents: number; porAvoqadoCents: number }

const pesos = (cents: number) => new Prisma.Decimal(cents).div(100).toFixed(2)
const centavos = (monto: string) => new Prisma.Decimal(monto).mul(100).toNumber()

/**
 * La revisión de cada hora: se relee en vez de esperar el aviso de Stripe, porque uno perdido no lo recupera nadie. Si no se pudieron leer
 * los reembolsos de una cuenta, queda en el log y se repite a la hora; si Stripe ya no deja leer la cuenta, su caso lo abre `revisarReclamos`.
 */
export async function revisarDevolucionesDeVentas(ahora = new Date()): Promise<void> {
  const { fallidas } = await recorrerCuentasDeStripe({
    where: cuentasConCobros(new Date(ahora.getTime() - COBROS_MS)),
    porCuenta: async cuenta => {
      const createdSince = new Date(ahora.getTime() - VENTANA_MS)
      await aplicarDevolucionesDeVentas(cuenta, await getProvider(cuenta).listAccountRefunds(cuenta, { createdSince }, LIMITES), ahora)
    },
  })
  for (const { comercio, error } of fallidas)
    logger.error('❌ [REEMBOLSOS] No se pudieron revisar los reembolsos de una cuenta', {
      merchantId: comercio.id,
      venueId: comercio.venueId,
      error,
    })
}

/**
 * Los reembolsos de UNA cuenta. Lo que no es una venta nuestra (un cobro propio del negocio, el anticipo de una cita) se salta y se vuelve
 * a buscar a la hora; un pedido en línea lleva su propio camino (`ONLINE_ORDER_REFUND_OUTSIDE_AVOQADO`). Uno que truena no frena a los
 * demás, pero al final lanza.
 */
export async function aplicarDevolucionesDeVentas(cuenta: Cuenta, devoluciones: AccountRefund[], ahora: Date): Promise<void> {
  const cobros = porCobro(devoluciones)
  if (cobros.length === 0) return
  const ventas = await ventasDe(
    cuenta,
    cobros.map(c => c.paymentIntentId),
    ahora,
  )
  const casos = await prisma.moneyAnomaly.findMany({
    where: { category: CATEGORIA_DEVOLUCION_DE_VENTA, stripeEventId: { in: cobros.map(c => llaveDeLaDevolucion(c.paymentIntentId)) } },
    select: { stripeEventId: true, observedState: true, resolvedAt: true, resolvedBy: true },
    take: cobros.length,
  })
  const vistos = new Map(casos.map(c => [c.stripeEventId, c]))

  let gente: Awaited<ReturnType<typeof aQuienSeAvisa>> | undefined
  const fallas: unknown[] = []
  for (const { suyas, ...salio } of cobros) {
    const venta = ventas.get(salio.paymentIntentId)
    if (!venta || venta.venta.tipo === 'PEDIDO') continue
    const porAvoqadoCents = mandadoPorAvoqado(venta, suyas, ahora)
    const cobro = { ...salio, porAvoqadoCents, devueltoCents: Math.max(0, salio.devueltoCents - porAvoqadoCents) }
    try {
      const caso = vistos.get(llaveDeLaDevolucion(cobro.paymentIntentId))
      // Sin caso y sin dinero afuera (pendiente, fallido o cancelado): no hay nada que contar.
      if (caso ? !queCambia(cobro, venta, caso) : cobro.devueltoCents === 0) continue
      gente ??= await aQuienSeAvisa(cuenta.venueId)
      await aplicar({ cuenta, cobro, venta, ...gente, ahora })
    } catch (error) {
      logger.error('❌ [REEMBOLSOS] No se pudo aplicar un reembolso', {
        paymentIntentId: cobro.paymentIntentId,
        venueId: cuenta.venueId,
        error,
      })
      fallas.push(error)
    }
  }
  if (fallas.length > 0) throw fallas[0]
}

/**
 * Lo que de verdad salió de cada cobro. El cargo cuenta también lo pendiente, y ese dinero aún no sale: se resta. Nunca menos que los ya
 * hechos de la lista, por si Stripe todavía no sumaba el pendiente.
 */
function porCobro(devoluciones: AccountRefund[]): Array<Omit<Devuelto, 'porAvoqadoCents'> & { suyas: AccountRefund[] }> {
  const enEstado = (de: AccountRefund[], status: AccountRefund['status']) =>
    de.reduce((total, d) => (d.status === status ? total + d.amountCents : total), 0)
  const cobros = new Map<string, AccountRefund[]>()
  for (const d of devoluciones) if (d.paymentIntentId) cobros.set(d.paymentIntentId, [...(cobros.get(d.paymentIntentId) ?? []), d])
  return [...cobros].map(([paymentIntentId, suyas]) => ({
    paymentIntentId,
    cargoCents: suyas[0].chargeAmountCents,
    devueltoCents: Math.max(enEstado(suyas, 'SUCCEEDED'), suyas[0].chargeRefundedCents - enEstado(suyas, 'PENDING')),
    suyas,
  }))
}

/**
 * hz:866db0a4:D5: de eso, lo que mandó Avoqado: los de la lista que son de sus filas, más los que ya salieron de ella por viejos. Uno
 * reciente que no viene se mandó después de leer la lista: todavía no está en el total y no se resta.
 */
function mandadoPorAvoqado(venta: Venta, suyas: AccountRefund[], ahora: Date): number {
  const filas = venta.cobro?.cardRefunds ?? []
  const esNuestra = cualesSonNuestras(suyas, new Map(filas.map(f => [f.id, f.stripeRefundId])))
  const listados = new Set(suyas.map(d => d.refundId))
  const deLaLista = suyas.reduce((total, d) => (d.status === 'SUCCEEDED' && esNuestra(d) ? total + d.amountCents : total), 0)
  const viejas = suma(
    filas,
    f =>
      ['SUCCEEDED', 'RECORDED'].includes(f.status) &&
      !listados.has(f.stripeRefundId ?? '') &&
      f.createdAt.getTime() < ahora.getTime() - VENTANA_MS,
  )
  return deLaLista + viejas
}

type Caso = { observedState: unknown; resolvedAt: Date | null; resolvedBy: string | null }

/** Qué falta hacer con lo que ya se sabe de un reembolso; `null` si está al día. */
function queCambia(cobro: Devuelto, venta: Venta, caso: Caso) {
  const antes = caso.observedState as Visto
  const total = pesos(cobro.devueltoCents)
  const novedad = total !== antes.devuelto
  const bajo = centavos(antes.devuelto) - cobro.devueltoCents
  const rechazadoCents = novedad ? Math.max(0, bajo) : centavos(antes.rechazado)
  // Un paquete reembolsado en parte no deja pendiente: cuántas clases le quita, si le quita, lo decide el negocio.
  const pendiente =
    rechazadoCents > 0 ||
    (venta.venta.tipo === 'PAQUETE'
      ? cobro.devueltoCents >= cobro.cargoCents && venta.saldo !== null
      : porRegistrar(venta, cobro.devueltoCents) > 0)
  const loCerroAlguien = caso.resolvedAt !== null && caso.resolvedBy !== 'SYSTEM'
  const falta = {
    novedad,
    rechazadoCents,
    avisar: total !== antes.avisado,
    // Lo que cerró una persona no se reabre a la hora siguiente: sólo si se movió dinero.
    abrir: pendiente && (novedad || (caso.resolvedAt !== null && !loCerroAlguien)),
    cerrar: !pendiente && caso.resolvedAt === null,
  }
  return falta.novedad || falta.avisar || falta.abrir || falta.cerrar ? falta : null
}

/** El caso y los avisos quedan juntos o no queda nada. Dos servidores a la vez se forman en la fila del caso. */
async function aplicar(p: {
  cuenta: Cuenta
  cobro: Devuelto
  venta: Venta
  destinatarios: string[]
  zona: string | null
  ahora: Date
}): Promise<void> {
  const { cuenta, cobro, venta, ahora } = p
  const { venueId } = cuenta
  const key = llaveDeLaDevolucion(cobro.paymentIntentId)
  const total = pesos(cobro.devueltoCents)
  const destino = venta.cobro ? { ...venta, actionUrl: `payments/${venta.cobro.id}`, actionLabel: 'Ver pago' } : venta

  const avisos = await withDeadlockRetry(
    async tx => {
      await abrirCasos(tx, [
        {
          category: CATEGORIA_DEVOLUCION_DE_VENTA,
          key,
          venueId,
          amount: null,
          expectedState: { paymentIntentId: cobro.paymentIntentId, merchantId: cuenta.id, [venta.entityType]: venta.entityId },
          observedState: { cobrado: pesos(cobro.cargoCents), devuelto: pesos(0), avisado: pesos(0), rechazado: pesos(0) },
        },
      ])
      const [caso] = await tx.$queryRaw<Array<Caso & { id: string }>>`
        SELECT id, "observedState", "resolvedAt", "resolvedBy"
        FROM "MoneyAnomaly"
        WHERE "stripeEventId" = ${key} AND category = ${CATEGORIA_DEVOLUCION_DE_VENTA}
        FOR UPDATE`
      const falta = queCambia(cobro, venta, caso)
      if (!falta) return []

      const { rechazadoCents } = falta
      const callado =
        falta.avisar &&
        rechazadoCents === 0 &&
        // Lo último que se leyó fue «No se completó… Devuélveselo de otra forma»: si ya salió, hay que decirlo o alguien paga dos veces.
        centavos((caso.observedState as Visto).rechazado) === 0 &&
        (yaEstaEnAvoqado(cobro, venta) || (await loContoElReclamo(tx, venueId, cobro, venta)))
      const texto = avisoDeDevolucionDeVenta({
        ...venta,
        ...cobro,
        rechazadoCents,
        porRegistrarCents: porRegistrar(venta, cobro.devueltoCents),
        zona: p.zona,
      })
      const filas = falta.avisar && !callado ? await crearAvisos(tx, { venueId, venta: destino, texto, a: p.destinatarios }) : []
      const observedState: Visto = {
        cobrado: pesos(cobro.cargoCents),
        devuelto: total,
        // Sin nadie a quién avisar no hay «ya se avisó»: se vuelve a probar a la hora.
        avisado: callado || filas.length > 0 ? total : (caso.observedState as Visto).avisado,
        rechazado: pesos(rechazadoCents),
      }
      await tx.moneyAnomaly.update({
        where: { id: caso.id },
        data: {
          observedState,
          // La bandeja lo enseña en pesos.
          amount: venta.moneda === 'MXN' ? pesos(rechazadoCents || cobro.devueltoCents) : null,
          ...(falta.abrir ? casoAbierto(ahora) : {}),
          ...(falta.cerrar ? casoCerrado(ahora, 'El negocio ya no tiene nada pendiente con este reembolso') : {}),
        },
      })
      return filas
    },
    { etiqueta: 'aplicarDevolucionDeVenta' },
  )
  await emitirAvisos(venueId, destino, avisos)
}

/** El negocio ya hizo su parte en Avoqado: «Reembolsar» en el paquete, o «Emitir reembolso» en el pago de la liga. */
const yaEstaEnAvoqado = (cobro: Devuelto, venta: Venta) => (venta.cobro ? porRegistrar(venta, cobro.devueltoCents) === 0 : venta.cancelada)

/**
 * El último aviso de un reclamo al banco (hz:0e9fdf20:D7) ya contó este mismo total y dijo qué hacer con él. En una liga sólo lo dice el de
 * la consulta cerrada con todo reembolsado.
 */
async function loContoElReclamo(tx: Prisma.TransactionClient, venueId: string, cobro: Devuelto, venta: Venta): Promise<boolean> {
  const reclamos = await tx.moneyAnomaly.findMany({
    where: {
      venueId,
      category: CATEGORIA_RECLAMO_DE_VENTA,
      expectedState: { path: ['paymentIntentId'], equals: cobro.paymentIntentId },
    },
    select: { observedState: true },
    take: 20,
  })
  return reclamos.some(r => {
    const { avisada, devueltoAvisado } = r.observedState as { avisada?: string | null; devueltoAvisado?: number | null }
    const total = cobro.devueltoCents + cobro.porAvoqadoCents
    const dijoQueHacer = venta.venta.tipo === 'PAQUETE' || (avisada === 'CONSULTA_CERRADA' && total >= cobro.cargoCents)
    return devueltoAvisado === total && dijoQueHacer
  })
}
