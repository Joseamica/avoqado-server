/**
 * Planes libres E4 (R34, R37, E7): la tarjeta que la dueña deja para el día que termina su plan (el apunte `CobroAlVencer`).
 *
 * - `prepararTarjeta`: con cobertura vigente y sin tarjeta viva, sólo para el plan que la cubre (otro plan se cobra hoy, R31); con un
 *   apunte pendiente («Cambiar tarjeta», ola E r4), el plan, la publicación, la versión, el intervalo y el importe del apunte. Sube
 *   `Venue.revisionDeTarjeta` bajo los candados del plan y DESPUÉS abre el SetupIntent con esa revisión en sus metadatos (R37).
 * - `aplicarTarjeta`: la ruta de confirmar y el webhook `setup_intent.succeeded`; repetida, devuelve lo mismo (el `setupIntentId` es
 *   único). Sólo la revisión vigente crea (o reemplaza) el apunte; una ventana vieja desliga su tarjeta. Guarda la tarjeta que sigue
 *   ligada al cliente: `payment_method.attached` desliga la NUEVA si repite la huella de otra.
 * - `quitarTarjeta`: siempre sube la revisión, y se elige dentro del candado (R12): el apunte PENDIENTE se quita; la compra de un
 *   apunte (cobrando, o con su factura abierta en sus 3 días) se cierra con `cerrarCompraDeApunte` (R36); un periodo pagado con la
 *   tarjeta viva se cancela al fin, como hoy (`cancelHybridContract`). E9 (spec ~328) y B4 P6: si hoy no corre ninguno (la renovación no
 *   se cobró: sus 3 días; o se le devolvió), se cierra como en el corte del barrido (`cerrarLaSuscripcion`: anula la factura y cancela con
 *   la misma llave `CANCEL_AT_CUT`, así que el corte después no cancela otra vez) y el plan sigue hasta el fin de la gracia (lo corta el
 *   barrido).
 * - `cambiarIntervalo`: «Paga 12 meses» (o cada mes) con un apunte PENDIENTE: la misma fila, la misma tarjeta.
 *
 * Stripe nunca dentro de una transacción ni con un candado tomado; cada cambio deja su ActivityLog.
 */
import { guardarQuienSeQueda } from '@/services/dashboard/seatReconciliation.service'
import type { CobroAlVencer, Prisma, PrismaClient } from '@prisma/client'
import type Stripe from 'stripe'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { ConflictError, NotFoundError } from '@/errors/AppError'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { clasificarEstado } from '@/services/access/obligacionesDeCobro'
import { PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'
import { ofertaPorNumero, ofertaVigente } from '@/services/billing/planOffer'
import { planDePagoDe } from '@/services/billing/planOfferV2'
import { planNoDisponible } from '@/services/billing/opcionesDeCompra'
import { fechaCorta } from '@/services/depositos/depositos.service'
import { createPlanSetupIntent, stripe, STRIPE_DENTRO_DEL_CANDADO } from '@/services/stripe.service'
import { cancelHybridContract } from '@/services/launchCampaigns/hybridManagement.service'
import { cerrarCompraDeApunte } from '@/services/launchCampaigns/hybridProvision.service'
import { listasDeLaVersion, MENSAJE_COMPRA_DE_PLAN_APAGADA, sigueViva } from '../compraDePlan.service'
import { ofertaDelContrato } from '../pagoManual/cotizacion'
import { pagosDelNegocio } from '../contratoLocal.service'
import {
  cobroEnCursoSiVencio,
  COMPRA_PAGADA,
  esDeEsteCiclo,
  estadoDelPlan,
  estaSuspendida,
  finDeCobertura,
  GRACIA_DIAS,
  loQueVence,
  pagadoPorAdelantado,
  TIMEOUT_CON_ESPERA_DEL_CANDADO_MS,
  tomarCandadosDelPlan,
  type ComoLeer,
  type PlanQueManda,
} from '../planQueManda'

type Db = Prisma.TransactionClient | PrismaClient
export type Intervalo = 'MONTHLY' | 'YEARLY'

/** Los metadatos del SetupIntent que nace aquí (`kind`). */
export const KIND_COBRO_AL_VENCER = 'COBRO_AL_VENCER'
export const MENSAJE_TARJETA_NO_GUARDADA = 'Tu tarjeta no quedó guardada. Inténtalo otra vez'
/** Los estados de un apunte vivo (el índice `CobroAlVencer_uno_vivo` deja uno por negocio). */
const VIVOS = ['PENDIENTE', 'COBRANDO', 'REVISAR']
/** Una compra híbrida sin terminar (la misma lista que la guardia de compra pendiente de `cancelHybridContract`). */
export const COMPRA_TERMINADA = ['QUOTED', 'COMPLETED', 'CANCELLED', 'EXPIRED']
const DIA_MS = 86_400_000

const idOf = (v: string | { id: string } | null | undefined) => (typeof v === 'string' ? v : (v?.id ?? null))
const claveDeLaLista = (planId: string, intervalo: Intervalo) => (intervalo === 'YEARLY' ? `${planId}:YEARLY` : planId)
const apagado = () => new ConflictError(MENSAJE_COMPRA_DE_PLAN_APAGADA, 'PLANES_LIBRES_APAGADO')

/**
 * Ola r12 (B, Codex r10 #2): las rutas nuevas del plan (comprar un plan con tarjeta, la tarjeta para el vencimiento y «Pagar ahora») con el
 * interruptor apagado sólo atienden a un negocio que ya tiene un contrato v2 (la marca; decisión 8: lo que ya existe se sigue atendiendo).
 * A un negocio clásico le contestan lo mismo que «Pagar con tarjeta» apagado y no escriben nada.
 * Vive aquí, pero también la usan las rutas de la compra y de «Pagar ahora» (por `planesLibres.controller`).
 */
export async function soloConAlgoV2SiEstaApagado(venueId: string): Promise<void> {
  if (PLANES_LIBRES_LISTOS) return
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { conContratosNuevos: true } })
  if (!venue?.conContratosNuevos) throw apagado()
}
const cobrandoTuPlan = () => new ConflictError('Estamos cobrando tu plan: espera un momento y vuelve a intentarlo.', 'COBRO_EN_CURSO')
/** P2 (planes libres): el MCP lo compara para no registrar como programada una baja que no se hizo. */
export const YA_SE_HABIA_COBRADO =
  'Tu tarjeta ya se había cobrado y tu plan sigue. Si no quieres que se renueve, toca «Quitar tarjeta» otra vez'
/** B4 P6: con un plan de hoy (`CLASICO`) no se le acabó nada: el suyo sigue, y esta tarjeta sólo sirve para un plan nuevo. */
const sinCobertura = (fuente: PlanQueManda['fuente']) =>
  new ConflictError(
    fuente === 'CLASICO'
      ? 'Tu plan de hoy sigue y esta tarjeta no le hace falta. Si quieres otro plan, escríbenos y hacemos el cambio contigo; no se cobró nada.'
      : 'Tu plan ya no está cubierto. Págalo desde Tu plan: se cobra hoy.',
    'SIN_COBERTURA',
  )
const cambioSeCobraHoy = (planId: string) =>
  new ConflictError('Cambiar a otro plan se cobra hoy. Cámbialo desde Tu plan: se cobra hoy.', 'CAMBIO_SE_COBRA_HOY', { planId })
const otroIntervalo = () =>
  new ConflictError(
    'Cambiar tarjeta conserva tu plan y cada cuándo se cobra. Para pagar cada mes o 12 meses, cámbialo en Tu plan.',
    'CAMBIAR_TARJETA_CONSERVA_EL_PLAN',
  )
const mensajeDeCobro = (fin: Date | null, zona: string | null) =>
  fin ? `Listo. Tu tarjeta se cobrará al terminar tu plan, el ${fechaCorta(fin, zona)}` : 'Listo. Tu tarjeta quedó guardada'

/**
 * El día en que se cobra la tarjeta guardada: el fin de la cadena (`loQueVence(...).fin`), el mismo que espera el cobro al vencer
 * (`cobrar.service.ts`). Lo que se le dice a la dueña sale de aquí (Codex b1e r1 #8), nunca de `finDeCobertura`, que en una cadena
 * (un periodo que empieza dentro de la gracia del anterior) es el fin del primer tramo. Con la sucursal suspendida, null: no se cobra
 * mientras siga así (B4 P6; founder, 22-dic).
 */
export async function fechaDelCobro(venueId: string, ahora: Date, db: Db = prisma, o: ComoLeer = {}): Promise<Date | null> {
  if (estaSuspendida(await db.venue.findUnique({ where: { id: venueId }, select: { status: true } }))) return null
  return (await loQueVence(venueId, ahora, db, o)).fin
}

/** Una transacción con los candados del plan (obligaciones → invitaciones → tope), esperando; vencer es 409 `COBRO_EN_CURSO`. */
function conLosCandados<T>(venueId: string, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma
    .$transaction(
      async tx => {
        await tomarCandadosDelPlan(tx, venueId, { esperar: true })
        return fn(tx)
      },
      { timeout: TIMEOUT_CON_ESPERA_DEL_CANDADO_MS },
    )
    .catch(e => {
      throw cobroEnCursoSiVencio(e)
    })
}

/**
 * La publicación y el importe con IVA del plan que cubre al negocio, en un intervalo: la de la versión de SU contrato (R19, R26); sin
 * versión en el contrato, la vigente.
 */
async function publicacionDe(db: Db, venueId: string, cubre: PlanQueManda, intervalo: Intervalo) {
  const numero = (await ofertaDelContrato(db, venueId, cubre)) ?? (await ofertaVigente(db)).number
  const publicationId = (await listasDeLaVersion(db, numero))?.[claveDeLaLista(cubre.planId, intervalo)]
  if (typeof publicationId !== 'string') throw planNoDisponible(cubre.planId)
  const plan = planDePagoDe((await ofertaPorNumero(numero, db)).definition, cubre.planId)
  return { publicationId, importeCents: plan[intervalo === 'YEARLY' ? 'annual' : 'monthly'].grossCents, numero }
}

/** Tarjeta viva: un contrato v2 abierto, sin cancelar, cuya suscripción sigue viva en Stripe (no poder leerla es 503). */
async function exigirSinTarjetaViva(venueId: string): Promise<void> {
  const contratos = await prisma.hybridContract.findMany({
    where: { venueId, planId: { not: null }, endedAt: null, cancelAt: null },
    select: { stripeSubscriptionId: true },
    orderBy: { id: 'asc' },
    take: 10,
  })
  for (const sub of new Set(contratos.map(c => c.stripeSubscriptionId)))
    if (await sigueViva(sub)) throw new ConflictError('Tu plan ya se paga con tu tarjeta y se renueva solo.', 'TARJETA_VIVA')
}

/**
 * «Pagar con tarjeta» con cobertura: el SetupIntent de la tarjeta que se cobrará el día que termina el plan. La revisión se sube y se
 * guarda ANTES de abrir la ventana del banco (R37): una ventana anterior que siga abierta ya no crea nada.
 */
export async function prepararTarjeta(
  venueId: string,
  staffId: string,
  i: { planId: string; intervalo: Intervalo },
): Promise<{ clientSecret: string; importeCents: number; revisionDeTarjeta: number; seCobraEl: string | null }> {
  if (!PLANES_LIBRES_LISTOS) throw apagado()
  const ahora = new Date()
  const { manda, alFin, obligacion } = await estadoDelPlan(venueId, ahora)
  const fin = manda.finDeCobertura
  const cubre = fin && fin > ahora ? alFin : null
  if (!cubre) throw sinCobertura(manda.fuente)
  // Ola E r4 (b1e r2 #4): «Cambiar tarjeta» conserva lo que ella autorizó en su apunte (plan, publicación, versión, intervalo e
  // importe), aunque una cortesía de otro plan termine la cobertura; el SetupIntent lleva el apunte y su revisión para confirmarlo.
  const apunte = obligacion?.tipo === 'APUNTE' && obligacion.estado === 'AL_DIA' ? obligacion.apunte : undefined
  // Otro plan no espera al vencimiento: se compra hoy (R31, E2).
  if ((apunte?.planId ?? cubre.planId) !== i.planId) throw cambioSeCobraHoy(i.planId)
  if (apunte && apunte.intervalo !== i.intervalo) throw otroIntervalo()
  await exigirSinTarjetaViva(venueId)
  const { publicationId, importeCents, numero } = apunte
    ? { publicationId: apunte.publicationId, importeCents: apunte.importeCents, numero: apunte.ofertaNumero }
    : await publicacionDe(prisma, venueId, cubre, i.intervalo)
  const revisionDeTarjeta = await conLosCandados(venueId, async tx => {
    const { revisionDeTarjeta } = await tx.venue.update({
      where: { id: venueId },
      data: { revisionDeTarjeta: { increment: 1 } },
      select: { revisionDeTarjeta: true },
    })
    await writeLegacyActivityAuditTx(tx, {
      staffId,
      venueId,
      action: 'TARJETA_DEL_PLAN_ABIERTA',
      entity: 'Venue',
      entityId: venueId,
      data: { planId: i.planId, publicationId, intervalo: i.intervalo, importeCents, revisionDeTarjeta },
    })
    return revisionDeTarjeta
  })
  const clientSecret = await createPlanSetupIntent(venueId, {
    kind: KIND_COBRO_AL_VENCER,
    revisionDeTarjeta: String(revisionDeTarjeta),
    planId: i.planId,
    publicationId,
    intervalo: i.intervalo,
    importeCents: String(importeCents),
    staffId,
    ofertaNumero: String(numero),
    ...(apunte ? { apunteId: apunte.id, apunteRevision: String(apunte.revision) } : {}),
  })
  // B2-S2 (Codex d3 plan r2 H4): cuándo se cobra, para que la dueña lo confirme antes de poner la tarjeta (el mismo día que «Tu plan»).
  const seCobraEl = (await fechaDelCobro(venueId, ahora))?.toISOString() ?? null
  return { clientSecret, importeCents, revisionDeTarjeta, seCobraEl }
}

/**
 * Con cuáles se cobraría la tarjeta de un SetupIntent, en orden: cobra la primera y, si la dueña la elimina, la siguiente. Primero otra
 * ligada al cliente con su misma huella (como el webhook: `payment_method.attached` desliga la NUEVA si la repite, haya corrido o no) y al
 * final ella misma, si sigue ligada.
 */
export async function tarjetasQueSiguenLigadas(
  customer: string,
  pmId: string,
  opciones: Stripe.RequestOptions = STRIPE_DENTRO_DEL_CANDADO,
): Promise<Stripe.PaymentMethod[]> {
  const pm = await stripe.paymentMethods.retrieve(pmId, {}, opciones)
  const huella = pm.card?.fingerprint
  const ligadas = (await stripe.paymentMethods.list({ customer, type: 'card', limit: 100 }, opciones)).data
  return [...(huella ? ligadas.filter(p => p.id !== pmId && p.card?.fingerprint === huella) : []), ...ligadas.filter(p => p.id === pmId)]
}

/** Con cuál se cobra: la guardada o la otra con su misma huella; `null` si ninguna sigue ligada al cliente. */
export async function tarjetaQueSigueLigada(customer: string, pmId: string): Promise<Stripe.PaymentMethod | null> {
  return (await tarjetasQueSiguenLigadas(customer, pmId))[0] ?? null
}

/**
 * ¿Una suscripción viva cobra con esta tarjeta (la suya, o la del cliente si no trae una)? Sin poder verlas todas, sí.
 * hz:126035cb:D16: la suya, ya borrada, no decide: Stripe la conserva con `customer: null` y cobra con la del cliente (`tarjetaQueCobraria`).
 */
async function laUsaUnaSuscripcion(customer: string, pmId: string): Promise<boolean> {
  const [subs, cliente] = await Promise.all([
    stripe.subscriptions.list({ customer, limit: 100, expand: ['data.default_payment_method'] }, STRIPE_DENTRO_DEL_CANDADO),
    stripe.customers.retrieve(customer, {}, STRIPE_DENTRO_DEL_CANDADO),
  ])
  if (subs.has_more) return true
  const delCliente = cliente.deleted ? null : idOf((cliente as Stripe.Customer).invoice_settings?.default_payment_method)
  const laSuya = (pm: Stripe.Subscription['default_payment_method']) => (typeof pm === 'object' && pm?.customer === null ? null : idOf(pm))
  return subs.data.some(s => clasificarEstado(s.status) !== 'TERMINAL' && (laSuya(s.default_payment_method) ?? delCliente) === pmId)
}

/**
 * Desliga una tarjeta del cliente en Stripe si ningún apunte vivo del negocio ni una suscripción viva la usa. Es limpieza después de
 * guardar en la base: un error se registra y no deshace lo que la dueña hizo.
 */
async function desligarSiNadieLaUsa(venueId: string, pmId: string): Promise<void> {
  try {
    const enUso = await prisma.cobroAlVencer.findFirst({
      where: { venueId, stripePaymentMethodId: pmId, estado: { in: VIVOS } },
      select: { id: true },
    })
    if (enUso) return
    const customer = idOf((await stripe.paymentMethods.retrieve(pmId, {}, STRIPE_DENTRO_DEL_CANDADO)).customer)
    if (!customer || (await laUsaUnaSuscripcion(customer, pmId))) return
    await stripe.paymentMethods.detach(pmId, {}, STRIPE_DENTRO_DEL_CANDADO)
  } catch (error) {
    logger.warn('Planes libres E4: no se pudo desligar la tarjeta en Stripe (queda ligada, sin apunte)', {
      venueId,
      paymentMethodId: pmId,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
  }
}

export interface TarjetaAplicada {
  aplicada: boolean
  apunte?: CobroAlVencer
  mensaje?: string
}

async function respuestaDe(apunte: CobroAlVencer): Promise<TarjetaAplicada> {
  // Un apunte que ya no está pendiente (reemplazado, quitado, cobrado) ya no es la tarjeta que se cobrará.
  if (apunte.estado !== 'PENDIENTE') return { aplicada: false, apunte }
  const venue = await prisma.venue.findUnique({ where: { id: apunte.venueId }, select: { timezone: true } })
  // La tarjeta ya quedó guardada: la fecha sólo se muestra. Con una lectura incompleta la ruta y el webhook no fallan después de guardar.
  const fin = await fechaDelCobro(apunte.venueId, new Date(), prisma, { degradar: true })
  return { aplicada: true, apunte, mensaje: mensajeDeCobro(fin, venue?.timezone ?? null) }
}

/**
 * Confirmar la tarjeta (la ruta, con la dueña presente, y el webhook `setup_intent.succeeded`, si cerró la pestaña). Con `venueId`, el
 * SetupIntent tiene que ser de ese negocio (la ruta lo pasa). Las dos a la vez dejan un solo apunte: el candado las forma y la segunda
 * encuentra el de la primera por su `setupIntentId`.
 */
export async function aplicarTarjeta(setupIntentId: string, venueId?: string): Promise<TarjetaAplicada> {
  const si = await stripe.setupIntents.retrieve(setupIntentId, {}, STRIPE_DENTRO_DEL_CANDADO)
  const m = si.metadata ?? {}
  if (m.kind !== KIND_COBRO_AL_VENCER || !m.venueId || (venueId && m.venueId !== venueId))
    throw new NotFoundError('No encontramos esa tarjeta.', 'TARJETA_NO_ENCONTRADA')
  const negocio = m.venueId
  const ya = await prisma.cobroAlVencer.findUnique({ where: { setupIntentId } })
  if (ya) return respuestaDe(ya)
  const pmId = idOf(si.payment_method)
  const customer = idOf(si.customer)
  if (si.status !== 'succeeded' || !pmId || !customer) return { aplicada: false, mensaje: MENSAJE_TARJETA_NO_GUARDADA }
  const tarjeta = await tarjetaQueSigueLigada(customer, pmId)
  if (!tarjeta) return { aplicada: false, mensaje: MENSAJE_TARJETA_NO_GUARDADA }
  const intervalo: Intervalo = m.intervalo === 'YEARLY' ? 'YEARLY' : 'MONTHLY'

  const r = await conLosCandados(negocio, async tx => {
    const repetida = await tx.cobroAlVencer.findUnique({ where: { setupIntentId } })
    if (repetida) return { apunte: repetida, rechazo: null, reemplazada: null }
    const venue = await tx.venue.findUnique({ where: { id: negocio }, select: { revisionDeTarjeta: true } })
    if (!venue || venue.revisionDeTarjeta !== Number(m.revisionDeTarjeta)) return { rechazo: 'VIEJA' as const }
    const ahora = new Date()
    const fin = await finDeCobertura(negocio, ahora, tx)
    if (!fin || fin <= ahora) return { rechazo: 'SIN_COBERTURA' as const }
    const vivo = await tx.cobroAlVencer.findFirst({
      where: { venueId: negocio, estado: { in: VIVOS } },
      select: {
        id: true,
        estado: true,
        revision: true,
        stripePaymentMethodId: true,
        planId: true,
        publicationId: true,
        intervalo: true,
        importeCents: true,
        ofertaNumero: true,
      },
    })
    // Cobrando no se reemplaza: esa compra ya está en curso (con cobertura vigente, extremadamente raro).
    if (vivo?.estado === 'COBRANDO') return { rechazo: 'COBRANDO' as const }
    // Ola E r4: «Cambiar tarjeta» sólo cambia la tarjeta del MISMO apunte (id y revisión de cuando se abrió la ventana); lo que ella
    // autorizó se copia de esa fila, nunca de los metadatos.
    const mismo = m.apunteId ? vivo : null
    if (m.apunteId && (vivo?.id !== m.apunteId || vivo.estado !== 'PENDIENTE' || vivo.revision !== Number(m.apunteRevision)))
      return { rechazo: 'VIEJA' as const }
    if (vivo) await tx.cobroAlVencer.update({ where: { id: vivo.id }, data: { estado: 'REEMPLAZADO', revision: { increment: 1 } } })
    const apunte = await tx.cobroAlVencer.create({
      data: {
        venueId: negocio,
        planId: mismo?.planId ?? m.planId,
        publicationId: mismo?.publicationId ?? m.publicationId,
        intervalo: (mismo?.intervalo as Intervalo | undefined) ?? intervalo,
        importeCents: mismo?.importeCents ?? Number(m.importeCents),
        ofertaNumero: mismo ? mismo.ofertaNumero : Number(m.ofertaNumero) || null,
        stripePaymentMethodId: tarjeta.id,
        tarjetaMarca: tarjeta.card?.brand ?? 'card',
        tarjetaUltimos4: tarjeta.card?.last4 ?? '',
        setupIntentId,
        revisionDeTarjeta: venue.revisionDeTarjeta,
        guardadaPorId: m.staffId || null,
      },
    })
    await writeLegacyActivityAuditTx(tx, {
      staffId: m.staffId || null,
      venueId: negocio,
      action: 'TARJETA_DEL_PLAN_GUARDADA',
      entity: 'CobroAlVencer',
      entityId: apunte.id,
      data: {
        planId: apunte.planId,
        publicationId: apunte.publicationId,
        intervalo: apunte.intervalo,
        importeCents: apunte.importeCents,
        tarjeta: `${apunte.tarjetaMarca} ••${apunte.tarjetaUltimos4}`,
        revisionDeTarjeta: apunte.revisionDeTarjeta,
        reemplazaA: vivo?.id ?? null,
      },
    })
    return { apunte, rechazo: null, reemplazada: vivo?.stripePaymentMethodId ?? null }
  })
  if (r.rechazo === null) {
    // La tarjeta reemplazada no se queda en «Métodos de pago» si nadie más la usa.
    if (r.reemplazada && r.reemplazada !== r.apunte.stripePaymentMethodId) await desligarSiNadieLaUsa(negocio, r.reemplazada)
    return respuestaDe(r.apunte)
  }
  // R37: una confirmación que ya no cuenta no deja su tarjeta ligada.
  await desligarSiNadieLaUsa(negocio, pmId)
  return {
    aplicada: false,
    mensaje:
      r.rechazo === 'VIEJA'
        ? 'Esta tarjeta no se guardó: hubo otro cambio después. Revisa tu plan.'
        : r.rechazo === 'COBRANDO'
          ? 'Esta tarjeta no se guardó: estamos cobrando tu plan.'
          : 'Esta tarjeta no se guardó: tu plan ya no está cubierto. Págalo desde Tu plan: se cobra hoy.',
  }
}

type Camino =
  | { tipo: 'APUNTE'; tarjeta: string; pendiente: boolean }
  | { tipo: 'COMPRA'; purchaseId: string; apunteId: string | null; tarjeta: string | null }
  | { tipo: 'CONTRATO'; contractId: string; revision: number }
  | { tipo: 'CONTRATO_EN_GRACIA'; id: string; purchaseId: string; stripeSubscriptionId: string }
  | { tipo: 'NADA' }

/** «Quitar tarjeta» (E7): siempre sube la revisión, aunque no haya apunte (R37); el camino se elige dentro del candado (R12). */
export async function quitarTarjeta(
  venueId: string,
  staffId: string,
  c: { obligacionId?: string; revision?: number; keepStaffVenueIds?: string[] } = {},
): Promise<{ mensaje: string; quitada: boolean }> {
  const ahora = new Date()
  // B2-S2 (Codex d3 plan r1 #2, r3 H3): con `obligacionId` y `revision`, sólo se quita la obligación que vio la dueña; se compara con la
  // del CAMINO elegido, antes de escribir nada. Sin ellos, como antes (apps y MCP viejos).
  const laQueVio = (id: string | null | undefined, revision: number | null | undefined) => {
    if (c.obligacionId !== undefined && (c.obligacionId !== id || c.revision !== revision))
      throw new ConflictError('Tu tarjeta o tu plan cambiaron después. Revisa tu plan y vuelve a intentarlo.', 'CONFIRMACION_VIEJA')
  }
  const { camino, fin, obligacion, sigueHasta, zona } = await conLosCandados(venueId, async tx => {
    const venue = await tx.venue.update({
      where: { id: venueId },
      data: { revisionDeTarjeta: { increment: 1 } },
      select: { revisionDeTarjeta: true, timezone: true },
    })
    // Revisión de la ola r1, M4: la fecha del mensaje y «en sus 3 días» son las del cobro (el fin de la cadena), como al guardarla.
    // B4 P6: y de esa misma lectura, hasta cuándo llega lo ya pagado de lo que se quita.
    const { fin, obligacion } = await estadoDelPlan(venueId, ahora, tx)
    const vivo = await tx.cobroAlVencer.findFirst({ where: { venueId, estado: { in: VIVOS } } })
    // La compra de un apunte sin terminar: la de E12 (cobrando, o con su factura abierta en sus 3 días) o un «Pagar ahora» (R35).
    const abierta = await tx.hybridPurchase.findFirst({
      where: { venueId, cobroAlVencerId: { not: null }, status: { notIn: COMPRA_TERMINADA } },
      select: { id: true, cobroAlVencerId: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    })
    // En sus 3 días, el FALLO de ESTE ciclo (el criterio de «Pagar ahora» y «Tu plan»; Codex b1e r1 #2: uno de un ciclo anterior no
    // gana a la suscripción de hoy): con su factura ya vencida (su compra cerró a las 23 h) se cierra por su compra; sin compra (la
    // tarjeta ya no estaba ligada), queda QUITADO.
    const ultimoFallo =
      !abierta && !vivo && fin && fin <= ahora
        ? await tx.cobroAlVencer.findFirst({ where: { venueId, estado: 'FALLO' }, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }] })
        : null
    const fallo = ultimoFallo && fin && (await esDeEsteCiclo(venueId, ultimoFallo, fin, tx)) ? ultimoFallo : null
    const purchaseId = abierta?.id ?? (vivo?.estado === 'COBRANDO' ? vivo.purchaseId : null) ?? fallo?.purchaseId ?? null
    const guardada = vivo ?? fallo
    let camino: Camino
    if (purchaseId) {
      const apunteId = abierta?.cobroAlVencerId ?? vivo?.id ?? fallo?.id ?? null
      const apunte = apunteId ? await tx.cobroAlVencer.findFirst({ where: { id: apunteId, venueId } }) : null
      laQueVio(apunte?.id, apunte?.revision)
      camino = { tipo: 'COMPRA', purchaseId, apunteId, tarjeta: apunte?.stripePaymentMethodId ?? null }
    } else if (guardada && (c.obligacionId === undefined || c.obligacionId === guardada.id)) {
      laQueVio(guardada.id, guardada.revision)
      camino = { tipo: 'APUNTE', tarjeta: guardada.stripePaymentMethodId, pendiente: guardada.estado === 'PENDIENTE' }
      await tx.cobroAlVencer.update({ where: { id: guardada.id }, data: { estado: 'QUITADO', revision: { increment: 1 } } })
    } else {
      // B4 P6: aquí también si lo que vio no es la guardada: su suscripción, reanudada en Stripe después de guardar otra tarjeta. Se quita la
      // que vio y la guardada se queda.
      // La que enseña «Tu plan» (`decidirCobro`): la más nueva que ya se pagó. Codex b2-s2 r1 #2: una ya cortada en sus 3 días (su
      // `CANCEL_AT_CUT` observado) ya no cobra, como en `planQueManda`: un segundo toque no la vuelve a cortar ni guarda otra selección.
      const contrato = await tx.hybridContract.findFirst({
        where: {
          venueId,
          planId: { not: null },
          endedAt: null,
          cancelAt: null,
          purchase: { status: { in: COMPRA_PAGADA }, operations: { none: { step: 'CANCEL_AT_CUT', status: 'OBSERVED' } } },
        },
        select: { id: true, revision: true, purchaseId: true, stripeSubscriptionId: true },
        orderBy: { id: 'desc' },
      })
      laQueVio(contrato?.id, contrato?.revision)
      if (!contrato) camino = { tipo: 'NADA' }
      else {
        // B4 P6: con otra compra a medias (p. ej. su anual) no se quita nada: esa compra la cobraría igual (el 409 de `cancelHybridContract`).
        const otraCompra = await tx.hybridPurchase.findFirst({
          where: { venueId, id: { not: contrato.purchaseId }, status: { notIn: COMPRA_TERMINADA } },
          select: { id: true },
        })
        if (otraCompra) throw new ConflictError('Resuelve primero la compra pendiente.', 'HYBRID_PROVIDER_UNKNOWN')
        // Con un periodo pagado corriendo hoy se detiene al terminar. Sin él (la renovación no se cobró, o se le devolvió)
        // `cancelHybridContract` no la cubre (HYBRID_RENEWAL_PENDING): se cierra como en el corte (E9, spec ~328). Nunca por `paidThrough`,
        // que se queda adelante cuando se devuelve.
        const { id, revision, purchaseId, stripeSubscriptionId } = contrato
        const corre = (await pagadoPorAdelantado(venueId, ahora, tx)).some(p => p.stripeSubscriptionId === stripeSubscriptionId)
        camino = corre
          ? { tipo: 'CONTRATO', contractId: id, revision }
          : { tipo: 'CONTRATO_EN_GRACIA', id, purchaseId, stripeSubscriptionId }
      }
    }
    // B2-S2 (Codex d3 plan r3 H7, spec §3.3): «quién se queda» al pasar a Gratis, para el recorte al perder el plan, con cuántos pagos
    // llevaba el negocio al elegir: el recorte la ignora si ella pagó otra vez, así que no se deshace aunque la cancelación falle o se
    // pierda su respuesta (dirección b2-s2 r3, Codex r4 a r6). Una selección inválida es un 400 y no se quita nada.
    if (c.keepStaffVenueIds?.length && camino.tipo !== 'NADA')
      await guardarQuienSeQueda(
        tx,
        venueId,
        c.keepStaffVenueIds,
        fin && new Date(fin.getTime() + GRACIA_DIAS * DIA_MS),
        await pagosDelNegocio(tx, venueId),
      )
    const delApunte = camino.tipo === 'APUNTE' || camino.tipo === 'COMPRA' ? guardada : null
    await writeLegacyActivityAuditTx(tx, {
      staffId,
      venueId,
      action: 'TARJETA_DEL_PLAN_QUITADA',
      entity: delApunte ? 'CobroAlVencer' : 'Venue',
      entityId: delApunte?.id ?? venueId,
      data: {
        camino: camino.tipo,
        revisionDeTarjeta: venue.revisionDeTarjeta,
        ...(purchaseId ? { purchaseId } : {}),
        ...(camino.tipo === 'CONTRATO_EN_GRACIA' ? { contratoId: camino.id, purchaseId: camino.purchaseId } : {}),
      },
    })
    const quitado = camino.tipo === 'CONTRATO' ? camino.contractId : camino.tipo === 'APUNTE' ? guardada?.id : null
    return { camino, fin, obligacion, sigueHasta: obligacion?.id === quitado ? obligacion?.sigueHasta : null, zona: venue.timezone }
  })
  const f = (d: Date) => fechaCorta(d, zona)
  // «Hasta el X» es el último día con acceso (el fin guardado es el primer instante sin él); «se cobra el X», el momento.
  const hastaEl = (d: Date) => f(new Date(d.getTime() - 1))
  // B4 P6: «Tu plan sigue hasta el…» sólo con lo ya pagado de ESE plan (`sigueHasta`). Qué pasa después (otro plan, una cortesía, Gratis) y
  // cuándo lo dice «Tu plan» (`pasaAGratisEl`), no esta respuesta.
  const noVolveremos = 'Listo. No volveremos a intentar el cobro'
  const yaNoSeCobra = 'Listo. Ya no se cobrará tu plan'
  const planSigue = () => ({ mensaje: YA_SE_HABIA_COBRADO, quitada: false })
  if (camino.tipo === 'APUNTE') {
    await desligarSiNadieLaUsa(venueId, camino.tarjeta)
    // Con el fin ya pasado está en sus 3 días. Todavía PENDIENTE, nadie intentó cobrarla: su tarjeta no falló.
    if (fin && fin <= ahora) return { mensaje: camino.pendiente ? yaNoSeCobra : noVolveremos, quitada: true }
    return {
      mensaje: fin && sigueHasta ? `Listo. Ya no se cobrará el ${f(fin)}. Tu plan sigue hasta el ${hastaEl(sigueHasta)}` : yaNoSeCobra,
      quitada: true,
    }
  }
  if (camino.tipo === 'COMPRA') {
    const resultado = await cerrarCompraDeApunte(venueId, camino.purchaseId, staffId)
    if (resultado === 'EN_PROCESO') throw cobrandoTuPlan()
    if (resultado === 'ENTREGADA') return planSigue()
    if (camino.apunteId) {
      const { count } = await prisma.cobroAlVencer.updateMany({
        where: { id: camino.apunteId, venueId, estado: { in: [...VIVOS, 'FALLO'] } },
        data: { estado: 'QUITADO', revision: { increment: 1 } },
      })
      if (count)
        void logAction({
          staffId,
          venueId,
          action: 'TARJETA_DEL_PLAN_COMPRA_CERRADA',
          entity: 'CobroAlVencer',
          entityId: camino.apunteId,
          data: { purchaseId: camino.purchaseId, estado: 'QUITADO' },
        })
    }
    if (camino.tarjeta) await desligarSiNadieLaUsa(venueId, camino.tarjeta)
    return { mensaje: noVolveremos, quitada: true }
  }
  if (camino.tipo === 'CONTRATO_EN_GRACIA') {
    // Lazy: el barrido importa de aquí (`COMPRA_TERMINADA`).
    const { cerrarLaSuscripcion } = await import('../barrido.service')
    const resultado = await cerrarLaSuscripcion(venueId, camino)
    if (resultado === 'EN_PROCESO') throw cobrandoTuPlan()
    if (resultado === 'ENTREGADA') return planSigue()
    void logAction({
      staffId,
      venueId,
      action: 'TARJETA_DEL_PLAN_SUSCRIPCION_CANCELADA',
      entity: 'HybridContract',
      entityId: camino.id,
      data: { purchaseId: camino.purchaseId, subscriptionId: camino.stripeSubscriptionId },
    })
    // Al día (se le devolvió el mes) no hay un cobro que haya fallado: «No volveremos a intentar…» sólo con una renovación sin cobrar.
    const alDia = obligacion?.id === camino.id && obligacion.estado === 'AL_DIA'
    return { mensaje: alDia ? yaNoSeCobra : noVolveremos, quitada: true }
  }
  if (camino.tipo === 'CONTRATO') {
    await cancelHybridContract(venueId, camino.contractId, staffId, { expectedRevision: camino.revision })
    return {
      mensaje: sigueHasta ? `Listo. Tu tarjeta ya no se cobrará. Tu plan sigue hasta el ${hastaEl(sigueHasta)}` : yaNoSeCobra,
      quitada: true,
    }
  }
  // Sin nada que quitar (Codex b2-s1 r2 #3: `quitada` dice si de verdad se dejó de cobrar algo; el MCP sólo audita la baja si sí).
  return { mensaje: 'Listo. No tienes una tarjeta guardada', quitada: false }
}

/**
 * hz:126035cb:D16: la dueña borró una tarjeta en «Métodos de pago». Si con eso ya no queda con qué cobrar la guardada para cuando termine su
 * prueba o su cortesía, es lo mismo que «Quitar tarjeta»: sin esto «Tu plan» seguía prometiendo cobrarla. Sólo la que se leyó: si el cobro
 * del día le ganó, 409 y no cierra su compra.
 */
export async function quitarSiYaNoHayConQueCobrar(venueId: string, staffId: string, customer: string): Promise<void> {
  const guardada = await prisma.cobroAlVencer.findFirst({
    where: { venueId, estado: 'PENDIENTE' },
    select: { id: true, revision: true, stripePaymentMethodId: true },
  })
  if (!guardada || (await tarjetaQueSigueLigada(customer, guardada.stripePaymentMethodId))) return
  await quitarTarjeta(venueId, staffId, { obligacionId: guardada.id, revision: guardada.revision })
}

/**
 * La lista de `intervalo` de la MISMA versión que guardó el apunte (Codex b1e r1 #3: nunca «una que liste su publicación», que puede ser una
 * más nueva que reusó la mensual y cambió el anual) y su importe con IVA; null si esa versión ya no tiene la lista del apunte o no tiene la
 * del otro intervalo. La cobra `cambiarIntervalo` y la enseña «Tu plan» en `pagaDoce` (B2-S2): la misma cuenta.
 */
export async function listaDelApunte(
  db: Db,
  apunte: Pick<CobroAlVencer, 'ofertaNumero' | 'planId' | 'intervalo' | 'publicationId'>,
  intervalo: Intervalo,
): Promise<{ publicationId: string; importeCents: number } | null> {
  const numero = apunte.ofertaNumero
  const ids = numero ? await listasDeLaVersion(db, numero) : null
  const publicationId = ids?.[claveDeLaLista(apunte.planId, intervalo)]
  if (!numero || ids?.[claveDeLaLista(apunte.planId, apunte.intervalo as Intervalo)] !== apunte.publicationId) return null
  if (typeof publicationId !== 'string') return null
  const plan = planDePagoDe((await ofertaPorNumero(numero, db)).definition, apunte.planId)
  return { publicationId, importeCents: plan[intervalo === 'YEARLY' ? 'annual' : 'monthly'].grossCents }
}

/**
 * «Paga 12 meses» (o cada mes) con prueba o prepago (R34): el apunte PENDIENTE pasa al otro intervalo en su misma fila (la publicación
 * de ese intervalo, su importe y `revision + 1`), con la misma tarjeta y el mismo SetupIntent. Sube la revisión del negocio.
 * Ola r6 (C, Codex b1e r4 #3): sólo el apunte y la revisión que vio la dueña (como «Cambiar tarjeta»); si no, 409 y nada cambia.
 */
export async function cambiarIntervalo(
  venueId: string,
  staffId: string,
  { intervalo, apunteId, revision }: { intervalo: Intervalo; apunteId: string; revision: number },
): Promise<{ apunte: CobroAlVencer; mensaje: string }> {
  if (!PLANES_LIBRES_LISTOS) throw apagado()
  return conLosCandados(venueId, async tx => {
    const apunte = await tx.cobroAlVencer.findFirst({ where: { venueId, estado: 'PENDIENTE' } })
    if (!apunte) throw new ConflictError('No tienes una tarjeta guardada para tu plan. Guárdala primero.', 'SIN_TARJETA_GUARDADA')
    // El mismo apunte ya en ese intervalo (un doble clic) no cambia nada: «Listo».
    if (apunte.id !== apunteId || (apunte.intervalo !== intervalo && apunte.revision !== revision))
      throw new ConflictError('Tu tarjeta o tu plan cambiaron después. Revisa tu plan y vuelve a intentarlo.', 'CONFIRMACION_VIEJA')
    const ahora = new Date()
    const venue = await tx.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
    const fin = await fechaDelCobro(venueId, ahora, tx)
    if (apunte.intervalo === intervalo) return { apunte, mensaje: mensajeDeCobro(fin, venue?.timezone ?? null) }
    const lista = await listaDelApunte(tx, apunte, intervalo)
    if (!lista) throw planNoDisponible(apunte.planId)
    const { publicationId, importeCents } = lista
    const nuevo = await tx.cobroAlVencer.update({
      where: { id: apunte.id },
      data: { intervalo, publicationId, importeCents, revision: { increment: 1 } },
    })
    const { revisionDeTarjeta } = await tx.venue.update({
      where: { id: venueId },
      data: { revisionDeTarjeta: { increment: 1 } },
      select: { revisionDeTarjeta: true },
    })
    await writeLegacyActivityAuditTx(tx, {
      staffId,
      venueId,
      action: 'TARJETA_DEL_PLAN_INTERVALO_CAMBIADO',
      entity: 'CobroAlVencer',
      entityId: apunte.id,
      data: {
        de: { intervalo: apunte.intervalo, publicationId: apunte.publicationId, importeCents: apunte.importeCents },
        a: { intervalo, publicationId, importeCents },
        revisionDeTarjeta,
      },
    })
    return { apunte: nuevo, mensaje: mensajeDeCobro(fin, venue?.timezone ?? null) }
  })
}
