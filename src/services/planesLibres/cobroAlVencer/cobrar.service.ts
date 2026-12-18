/**
 * Planes libres E5 (E12, R36, R44): cobrar la tarjeta guardada cuando termina la cobertura. Corre con el conciliador de Stripe (cada 5
 * min). Por cada apunte PENDIENTE, en páginas de 50:
 *  1. si la cobertura continua sigue (`loQueVence(...).fin > ahora`: prueba, prepagos ya confirmados, cortesías), no hace nada (R39);
 *  2. si el negocio ya no sigue en su plan (pasaron sus 3 días), el apunte queda VENCIDO sin cobrar (R36); si la cobertura la termina
 *     otro plan que ella pagó o contrató (Codex b1e r1 #1: un cambio por transferencia; M1: una cortesía no), REEMPLAZADO sin cobrar
 *     (cuenta en `vencidos`);
 *  3. con otra compra híbrida en curso, se queda PENDIENTE para la siguiente pasada (la guardia de compra pendiente de hoy);
 *  4. en Stripe, su tarjeta (o la ligada con la misma huella) debe seguir ligada al cliente; si no, FALLO y el correo COBRO_FALLIDO;
 *  5. cotiza la publicación EXACTA del apunte con esa tarjeta y acepta con la llave `cobro-<apunte>-<revisión>` (E6 ⚠️3: un apunte
 *     que vuelve a PENDIENTE porque un prepago alargó la cobertura se cobra al nuevo fin con otra compra); dentro de la transacción de la
 *     aceptación (`alAceptar`, después del candado de obligaciones: R12) toma `lockSeatCap`, vuelve a leer el apunte, la cobertura y
 *     el plazo, y lo pasa a COBRANDO con la compra. Si algo cambió, nada queda aceptado y el apunte sigue PENDIENTE;
 *  6. después de confirmar, `provisionHybridPurchase` (el cobro sin la dueña es de E6). Si el proceso muere aquí, el conciliador de
 *     hoy retoma la compra aceptada.
 * Stripe nunca dentro de una transacción; el correo, después de confirmar. La bitácora va a nombre de quien guardó la tarjeta si
 * todavía existe, si no, sin persona.
 */
import type { CobroAlVencer } from '@prisma/client'
import logger from '@/config/logger'
import AppError from '@/errors/AppError'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { lockSeatCap } from '@/services/access/seatCap.service'
import { acceptHybridQuote, createHybridQuote } from '@/services/launchCampaigns/hybridPurchase.service'
import { provisionHybridPurchase } from '@/services/launchCampaigns/hybridProvision.service'
import { stripeAfirmaQueNoExiste } from '@/services/stripe.service'
import { zonaValida } from '@/utils/datetime'
import prisma from '@/utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import { diaLocal, mandarAviso, registrarAviso } from '../avisosDelPlan.service'
import { loQueVence, sigueEnSuPlan, type PlanQueManda } from '../planQueManda'
import { COMPRA_TERMINADA, tarjetaQueSigueLigada } from './tarjeta.service'

const PAGINA = 50
/** Una pasada no se come la siguiente (el conciliador corre cada 5 min). */
const PLAZO_DE_LA_PASADA_MS = 4 * 60_000
const REINTENTO_DE_LECTURA = { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'cobro-al-vencer' }
/** E6: tras una cotización que no se pudo aceptar, el apunte espera esto antes de cotizar otra (no una por pasada). */
const ESPERA_TRAS_COTIZAR_MS = 60 * 60_000

type Desenlace = 'cobrando' | 'vencidos' | 'pospuestos' | 'fallidos' | null
export interface ResultadoDeLaPasada {
  cobrando: number
  vencidos: number
  pospuestos: number
  /** E6: los que quedaron en FALLO en la pasada (sin tarjeta ligada, o un error de la misma revisión por una hora: ola r3 #3). El
   * rechazo del banco ocurre al cobrar y cuenta en `cobrando`. */
  fallidos: number
}

/** Lo que cambió entre la lectura de la pasada y la transacción: nada queda aceptado y el apunte se vuelve a ver en la siguiente. */
class ApunteCambio extends Error {
  constructor(motivo: string) {
    super(`El apunte ya no se cobra: ${motivo}`)
  }
}

export async function cobrarApuntesVencidos(ahora: Date): Promise<ResultadoDeLaPasada> {
  const r: ResultadoDeLaPasada = { cobrando: 0, vencidos: 0, pospuestos: 0, fallidos: 0 }
  const hasta = Date.now() + PLAZO_DE_LA_PASADA_MS
  let despuesDe: string | undefined
  // ponytail: cada pasada recorre los PENDIENTES por id; con miles de apuntes, filtrar por fecha en la base (hoy la fecha no se guarda, R39).
  while (Date.now() < hasta) {
    const pagina = await retry(
      () =>
        prisma.cobroAlVencer.findMany({
          where: { estado: 'PENDIENTE', ...(despuesDe ? { id: { gt: despuesDe } } : {}) },
          orderBy: { id: 'asc' },
          take: PAGINA,
        }),
      REINTENTO_DE_LECTURA,
    )
    for (const apunte of pagina) {
      if (Date.now() >= hasta) break
      try {
        const d = await cobrarUno(apunte, ahora)
        if (d) r[d] += 1
      } catch (error) {
        r.pospuestos += 1
        logger.warn('Cobro al vencer: el apunte se queda para la siguiente pasada', {
          venueId: apunte.venueId,
          apunteId: apunte.id,
          code: (error as { code?: string })?.code,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    if (pagina.length < PAGINA) break
    despuesDe = pagina[pagina.length - 1].id
  }
  return r
}

async function cobrarUno(apunte: CobroAlVencer, ahora: Date): Promise<Desenlace> {
  const { venueId } = apunte
  const { fin, alFin } = await loQueVence(venueId, ahora)
  if (fin && fin > ahora) return null
  const actor = await quienGuardo(apunte)
  // Codex b1e r1 #1: la cobertura la termina OTRO plan (un cambio por transferencia): la tarjeta era para renovar el anterior.
  if (loReemplazaOtroPlan(alFin, apunte))
    return (await cerrar(apunte, 'REEMPLAZADO', actor, { motivo: 'OTRO_PLAN', planQueTermina: alFin.planId })) ? 'vencidos' : null
  if (!fin || !(await sigueEnSuPlan(venueId, ahora))) return (await cerrar(apunte, 'VENCIDO', actor, {})) ? 'vencidos' : null

  const otra = await prisma.hybridPurchase.findFirst({
    where: { venueId, status: { notIn: COMPRA_TERMINADA } },
    select: { id: true },
  })
  if (otra) return 'pospuestos'
  // E6: una cotización de este apunte que no se pudo aceptar se queda QUOTED (vence sola en 5 min); no se cotiza otra en cada pasada.
  const reciente = await prisma.hybridPurchase.findFirst({
    where: { venueId, cobroAlVencerId: apunte.id, status: 'QUOTED', createdAt: { gt: new Date(ahora.getTime() - ESPERA_TRAS_COTIZAR_MS) } },
    select: { id: true },
  })
  if (reciente) return 'pospuestos'

  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { stripeCustomerId: true, timezone: true } })
  /** FALLO con el correo COBRO_FALLIDO del día en que terminó la cobertura («Tu plan» ofrece «Pagar ahora»). */
  const fallar = async (datos: Record<string, string>): Promise<Desenlace> => {
    const paraFecha = diaLocal(fin, zonaValida(venue?.timezone))
    const fallo = await cerrar(apunte, 'FALLO', actor, datos, paraFecha)
    if (fallo)
      await mandarAviso(venueId, 'COBRO_FALLIDO', paraFecha).catch(error =>
        logger.warn('Cobro al vencer: el correo de cobro fallido sale en el reintento', { venueId, error }),
      )
    return fallo ? 'fallidos' : null
  }
  const quien = actor ?? 'SYSTEM'
  try {
    const tarjeta = venue?.stripeCustomerId ? await laTarjeta(venue.stripeCustomerId, apunte.stripePaymentMethodId) : null
    if (!tarjeta) return await fallar({ motivo: 'TARJETA_NO_LIGADA' })
    return await cotizarYAceptar(apunte, ahora, tarjeta, actor, quien)
  } catch (error) {
    // I1, ola r3 #3: una carrera sigue para la siguiente pasada sin echar a andar el reloj; lo que nunca se aclara falla ya; cualquier
    // otro error falla cuando la misma revisión lleva una hora fallando (antes se quedaba callado hasta VENCIDO).
    if (esCarrera(error)) throw error
    const code = error instanceof AppError ? (error.code ?? String(error.statusCode)) : 'ERROR'
    if (error instanceof AppError && SIN_REMEDIO.has(error.code ?? '')) return fallar({ motivo: 'COTIZACION', code })
    if (await relojVencido(apunte, ahora)) return fallar({ motivo: 'ERROR_PERSISTENTE', code })
    throw error
  }
}

/**
 * I1, ola r3 #3: los 409 de una carrera (otro cobro o compra en curso —la otra pasada del mismo apunte—, una cotización que cambió,
 * una oferta que se está preparando, una cortesía recién dada) y el apunte que cambió a media aceptación. La siguiente pasada vuelve a
 * leer; nunca echan a andar el reloj.
 */
const CARRERAS = new Set([
  'COBRO_EN_CURSO',
  'PURCHASE_IN_PROGRESS',
  'HYBRID_PURCHASE_IN_PROGRESS',
  'HYBRID_OFFER_UNAVAILABLE',
  'PLAN_LOCAL_VIGENTE',
  'HYBRID_QUOTE_STALE',
])
const esCarrera = (error: unknown): boolean =>
  error instanceof ApunteCambio || (error instanceof AppError && CARRERAS.has(error.code ?? ''))
/** Lo único que nunca se aclara con otra pasada para este apunte: la oferta no es para este negocio. Falla la primera vez. */
const SIN_REMEDIO = new Set(['HYBRID_OFFER_INELIGIBLE'])
/** Ola r3 #3: lo que la misma revisión del apunte puede seguir fallando antes de pasar a FALLO. */
const RELOJ_DEL_ERROR_MS = 60 * 60_000

/**
 * Ola r3 #3: el reloj es de la revisión del apunte (otra tarjeta, otro intervalo o la vuelta de COBRANDO empiezan otro). El primer
 * error lo echa a andar sin tocar la revisión (no le gana a otro escritor); a la hora de la primera, vencido.
 */
async function relojVencido(apunte: CobroAlVencer, ahora: Date): Promise<boolean> {
  if (apunte.primerErrorEn && apunte.primerErrorRevision === apunte.revision)
    return ahora.getTime() - apunte.primerErrorEn.getTime() >= RELOJ_DEL_ERROR_MS
  await prisma.cobroAlVencer.updateMany({
    where: { id: apunte.id, venueId: apunte.venueId, estado: 'PENDIENTE', revision: apunte.revision },
    data: { primerErrorEn: ahora, primerErrorRevision: apunte.revision },
  })
  return false
}

async function cotizarYAceptar(
  apunte: CobroAlVencer,
  ahora: Date,
  tarjeta: NonNullable<Awaited<ReturnType<typeof laTarjeta>>>,
  actor: string | null,
  quien: string,
): Promise<Desenlace> {
  const { venueId } = apunte
  const cotizacion = await createHybridQuote(
    venueId,
    quien,
    { lines: [{ publicationId: apunte.publicationId }] },
    // Codex b1e r1 #6: una suelta viva que el plan ya trae se reemplaza con él, con crédito (el mecanismo de la compra de hoy,
    // `cotizarPlan`); sin esto la cotización choca con ella en cada pasada y el apunte nunca cobra. El crédito sólo baja el importe.
    { paymentMethodId: tarjeta.id, cobroAlVencerId: apunte.id, reemplazarSueltasQueTrae: true },
  )
  const aceptada = await acceptHybridQuote(
    venueId,
    quien,
    cotizacion.id,
    { quoteHash: cotizacion.quoteHash, clientKey: `cobro-${apunte.id}-${apunte.revision}` },
    {
      cobroAlVencerId: apunte.id,
      cobroSinLaDuena: true,
      importeMaximoCents: apunte.importeCents,
      alAceptar: async (tx, compra) => {
        await lockSeatCap(tx, [venueId])
        const reloj = new Date(Math.max(ahora.getTime(), Date.now()))
        const vigente = await tx.cobroAlVencer.findFirst({
          where: { id: apunte.id, venueId, estado: 'PENDIENTE', revision: apunte.revision },
          select: { id: true },
        })
        if (!vigente) throw new ApunteCambio('cambió el apunte')
        if (!(await sigueEnSuPlan(venueId, reloj, tx))) throw new ApunteCambio('pasó el plazo')
        const otraVez = await loQueVence(venueId, reloj, tx)
        if (otraVez.fin && otraVez.fin > reloj) throw new ApunteCambio('volvió a tener cobertura')
        if (loReemplazaOtroPlan(otraVez.alFin, apunte)) throw new ApunteCambio('cambió el plan')
        const otraTarjeta = tarjeta.id !== apunte.stripePaymentMethodId
        await tx.cobroAlVencer.update({
          where: { id: apunte.id },
          data: {
            estado: 'COBRANDO',
            purchaseId: compra.id,
            revision: { increment: 1 },
            ...(otraTarjeta
              ? {
                  stripePaymentMethodId: tarjeta.id,
                  tarjetaMarca: tarjeta.card?.brand ?? apunte.tarjetaMarca,
                  tarjetaUltimos4: tarjeta.card?.last4 ?? apunte.tarjetaUltimos4,
                }
              : {}),
          },
        })
        await writeLegacyActivityAuditTx(tx, {
          staffId: actor,
          venueId,
          action: 'COBRO_AL_VENCER_COBRANDO',
          entity: 'CobroAlVencer',
          entityId: apunte.id,
          data: { purchaseId: compra.id, importeCents: apunte.importeCents, stripePaymentMethodId: tarjeta.id },
        })
      },
    },
  )
  try {
    await provisionHybridPurchase(venueId, aceptada.id)
  } catch (error) {
    logger.warn('Cobro al vencer: la compra quedó aceptada; el conciliador la retoma', { venueId, purchaseId: aceptada.id, error })
  }
  return 'cobrando'
}

/**
 * M1 (revisión de r1): el apunte se cierra REEMPLAZADO sólo si la cobertura la termina otro plan que ella pagó o contrató (un prepago
 * confirmado por transferencia, una compra). Una cortesía (o una prueba) de otro plan no: «Tu plan» y los correos prometieron cobrar su
 * tarjeta al fin de la cobertura (`loQueVence.fin`), y ese día se cobra el plan que ella eligió.
 */
function loReemplazaOtroPlan(alFin: PlanQueManda | null, apunte: Pick<CobroAlVencer, 'planId'>): alFin is PlanQueManda {
  return !!alFin && alFin.planId !== apunte.planId && (alFin.fuente === 'HIBRIDO' || alFin.tipo === 'PREPAGO')
}

/** La bitácora va a nombre de quien guardó la tarjeta, si todavía existe (`guardadaPorId` no tiene llave foránea). */
async function quienGuardo(apunte: CobroAlVencer): Promise<string | null> {
  if (!apunte.guardadaPorId) return null
  const staff = await prisma.staff.findUnique({ where: { id: apunte.guardadaPorId }, select: { id: true } })
  return staff?.id ?? null
}

/** La tarjeta que sigue ligada al cliente (la del apunte o la de su misma huella); una tarjeta borrada en Stripe tampoco cobra. */
async function laTarjeta(customer: string, pmId: string) {
  try {
    return await tarjetaQueSigueLigada(customer, pmId)
  } catch (error) {
    if (stripeAfirmaQueNoExiste(error)) return null
    throw error
  }
}

/** PENDIENTE → VENCIDO, FALLO o REEMPLAZADO con CAS por `revision`; FALLO registra su correo en la misma transacción. */
async function cerrar(
  apunte: CobroAlVencer,
  estado: 'VENCIDO' | 'FALLO' | 'REEMPLAZADO',
  actor: string | null,
  datos: Record<string, string>,
  avisoPara?: Date,
): Promise<boolean> {
  return prisma.$transaction(async tx => {
    const cambio = await tx.cobroAlVencer.updateMany({
      where: { id: apunte.id, venueId: apunte.venueId, estado: 'PENDIENTE', revision: apunte.revision },
      data: { estado, revision: { increment: 1 } },
    })
    if (cambio.count !== 1) return false
    if (avisoPara) await registrarAviso(apunte.venueId, 'COBRO_FALLIDO', avisoPara, tx)
    await writeLegacyActivityAuditTx(tx, {
      staffId: actor,
      venueId: apunte.venueId,
      action: `COBRO_AL_VENCER_${estado}`,
      entity: 'CobroAlVencer',
      entityId: apunte.id,
      data: { ...datos, importeCents: apunte.importeCents, stripePaymentMethodId: apunte.stripePaymentMethodId },
    })
    return true
  })
}
