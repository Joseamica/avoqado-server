/**
 * Planes libres E9 (§3.2): lo que «Tu plan» (y el MCP) dice de la tarjeta guardada y qué botones ofrece. Sólo se MUESTRA: cada botón
 * lo vuelve a decidir su ruta (guardar, quitar o cambiar la tarjeta, pagar ahora, cotizar). Con el ganador que `getPlanState` ya leyó
 * (`nuevo`) decide la gracia; con UNA lectura más, degradando (`loQueVence`), saca el plan que TERMINA la cobertura (el que aceptan
 * `/preparar` y cotizar) y la fecha en que E12 cobra la tarjeta guardada (`loQueVence(...).fin`, la de `cobrar.service.ts`). Las dos
 * se calculan al mostrarlas (R39: un prepago confirmado después del apunte mueve la fecha sin tocar el apunte).
 */
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { vigenteV2ParaMostrar } from '@/services/billing/nombresDeLosPlanes'
import { leerDefinicionGuardada } from '@/services/billing/planOffer'
import { LECTURA_ACOTADA } from '@/services/billing/tarjetaQueCobraria'
import { aV2, planDe } from '@/services/billing/planOfferV2'
import { fechaCorta } from '@/services/depositos/depositos.service'
import type { PlanOrigin } from '@/services/dashboard/planState.service'
import { cuentaParaTransferir, misIntentos, type IntentoParaLaDuena } from './pagoManual/intentos.service'
import { sugerenciaDeSubida } from './toques.service'
import { GRACIA_DIAS, loQueVence, tarjetaAutomaticaViva, type PlanQueManda } from './planQueManda'

export type BotonDeTuPlan =
  | 'PAGAR_CON_TARJETA'
  | 'GUARDAR_TARJETA'
  | 'PAGAR_AHORA'
  | 'TRANSFERENCIA'
  | 'YA_TE_PAGUE'
  | 'HABLAR'
  | 'PAGA_12_MESES'
  | 'SUBE_A'
  | 'QUITAR_TARJETA'
  | 'CAMBIAR_TARJETA'

export interface LoDeLaTarjeta {
  cobroAlVencer: {
    /** PENDIENTE | COBRANDO, o FALLO | REVISAR de este ciclo (en la gracia). */
    estado: string
    planName: string
    /** MONTHLY | YEARLY */
    intervalo: string
    marca: string
    ultimos4: string
    /** El día en que E12 cobra la tarjeta (`loQueVence(...).fin`), ISO; se calcula al mostrarlo. */
    seCobraEl: string | null
    importeCents: number
  } | null
  pagoManual: {
    transferenciaDisponible: boolean
    intentos: IntentoParaLaDuena[]
    /**
     * Con una suscripción de tarjeta viva (spec §3.4, «No se mezclan»): lo que dicen «Pagar por transferencia» y «Ya te pagué» en vez de
     * abrir su flujo; su acción es «Quitar tarjeta». Antes del fin del periodo, la baja al fin; en los 3 días tras un rechazo, con la
     * renovación pendiente, «no volveremos a intentar el cobro» (E9, spec ~328). Null sin ella (un apunte no cuenta, R3, R21) y si Stripe
     * no contesta a tiempo en la gracia (no se sabe si sigue viva: la ruta decide).
     */
    conTarjetaAutomatica: string | null
  }
  botones: BotonDeTuPlan[]
  /**
   * El plan de «Guardar tarjeta», «Cambiar tarjeta», «Pagar con tarjeta» (con un plan que vence) y «Paga 12 meses» sin apunte: el que
   * TERMINA la cobertura (ruling #9; `/preparar` sólo acepta `loQueVence(...).alFin.planId`), o el de la mensual viva. Null desde Gratis.
   */
  planDeLaTarjeta: { planId: string; planName: string } | null
  subeA: { planId: string; planName: string } | null
  mensajeDelCobro: string | null
  /**
   * Ola r3 #8: la renovación con tarjeta que no se pudo cobrar (las dos fechas de «No pudimos cobrar tu tarjeta el … Tienes hasta el
   * …», ISO), o null. El bot la lee de aquí, sin calcularla otra vez.
   */
  cobroFallido: { el: string; hasta: string } | null
}

const DIA_MS = 86_400_000
export const MENSAJE_CON_TARJETA_AUTOMATICA =
  'Tienes tarjeta automática. Para pagar por transferencia, quítala: se deja de cobrar al terminar tu mes pagado'
export const MENSAJE_CON_TARJETA_EN_LA_GRACIA = 'Para pagar por transferencia, primero quita tu tarjeta: no volveremos a intentar el cobro'

/** Menor #10: el nombre del plan del apunte en SU versión (la lista que vio la dueña), o null si no se puede leer. */
async function nombreEnSuVersion(a: { planId: string; intervalo: string; publicationId: string }): Promise<string | null> {
  // La llave de `hybridPublicationIds` (la de `claveDeLaLista`, `cobroAlVencer/tarjeta.service.ts`).
  const clave = a.intervalo === 'YEARLY' ? `${a.planId}:YEARLY` : a.planId
  const version = await prisma.planOfferVersion.findFirst({
    where: { status: { in: ['PUBLISHED', 'SUPERSEDED'] }, hybridPublicationIds: { path: [clave], equals: a.publicationId } },
    select: { definition: true },
  })
  const leida = version ? leerDefinicionGuardada(version.definition) : null
  return leida?.ok ? (planDe(aV2(leida.definicion), a.planId)?.displayName ?? null) : null
}

/**
 * ¿La suscripción de la renovación sigue viva en Stripe? Sólo para decidir qué botón MOSTRAR en la gracia de un plan v2, con la espera
 * corta de «Tu plan» (ruling #6): `null` si Stripe no contesta a tiempo (no se ofrece ni «Pagar ahora» ni «Pagar con tarjeta»).
 */
async function renovacionViva(venueId: string, subscriptionId: string): Promise<boolean | null> {
  const { sigueViva } = await import('./compraDePlan.service')
  return sigueViva(subscriptionId, LECTURA_ACOTADA).catch(error => {
    logger.warn('Tu plan: no pudimos revisar en Stripe la renovación; sin «Pagar ahora» ni «Pagar con tarjeta»', { venueId, error })
    return null
  })
}

export async function loDeLaTarjeta(
  venueId: string,
  nuevo: PlanQueManda | undefined,
  origin: PlanOrigin | null,
  ahora: Date,
): Promise<LoDeLaTarjeta> {
  const clabe = cuentaParaTransferir()
  const intentos = (await misIntentos(venueId)).intentos
  // §3.3 (E2 menor #8): con una suscripción clásica o un contrato de campaña v1 (sola, o bajo un plan local que termina antes que ella)
  // no se paga con tarjeta aquí: la compra del apunte chocaría con ese plan vivo (OBLIGACIONES_INCOMPATIBLES) y nunca cobraría (menor #11).
  const clasico = (origin?.kind === 'CLASSIC' || origin?.kind === 'CONTRACT') && (!nuevo || nuevo.fuente === 'LOCAL')
  if (clasico)
    return {
      cobroAlVencer: null,
      pagoManual: { transferenciaDisponible: !!clabe, intentos, conTarjetaAutomatica: null },
      botones: ['HABLAR'],
      planDeLaTarjeta: null,
      subeA: null,
      mensajeDelCobro: null,
      cobroFallido: null,
    }

  const fin = nuevo?.finDeCobertura ?? null
  const enGracia = !!fin && fin <= ahora
  // UNA lectura, degradando (sólo se muestra): el plan que TERMINA la cobertura y el día en que E12 cobra la tarjeta guardada. Sólo
  // difiere de `fin` con una cadena (un periodo local que empieza en la gracia del anterior): la fecha del cobro es la del fin de la cadena.
  const vence = nuevo ? await loQueVence(venueId, ahora, prisma, { degradar: true }) : null
  const alFin = vence?.alFin ?? nuevo ?? null
  const seCobraEl = vence?.fin ?? fin
  // La tarjeta guardada: la misma consulta que «Pagar ahora».
  const apunte = await prisma.cobroAlVencer.findFirst({
    where: { venueId, estado: { in: ['PENDIENTE', 'COBRANDO', 'FALLO', 'REVISAR'] } },
    orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
    select: {
      estado: true,
      planId: true,
      intervalo: true,
      importeCents: true,
      tarjetaMarca: true,
      tarjetaUltimos4: true,
      purchaseId: true,
      publicationId: true,
      updatedAt: true,
    },
  })
  // Un FALLO o REVISAR sólo cuenta en la gracia y si es de ESTE ciclo (lo que acepta «Pagar ahora»).
  let falloDeEsteCiclo = false
  if (apunte && enGracia && (apunte.estado === 'FALLO' || apunte.estado === 'REVISAR')) {
    const { esDeEsteCiclo } = await import('./cobroAlVencer/pagarAhora.service')
    falloDeEsteCiclo = await esDeEsteCiclo(venueId, apunte, fin as Date)
  }
  const pendiente = apunte?.estado === 'PENDIENTE' || apunte?.estado === 'COBRANDO'
  const conApunte = apunte && (pendiente || falloDeEsteCiclo) ? apunte : null

  const vigente = await vigenteV2ParaMostrar()
  const definicion = vigente ? aV2(vigente.definition) : null
  const anual = (planId: string | null | undefined) => !!(planId && definicion && planDe(definicion, planId)?.annual)

  let primero: BotonDeTuPlan | null = null
  const despues: BotonDeTuPlan[] = []
  let doce = false
  let noPudimosCobrar = false
  let tarjetaAutomatica = false
  let conTarjetaAutomatica: string | null = null
  let planDeLaTarjeta: { planId: string; planName: string } | null = null

  if (conApunte) {
    if (conApunte.estado === 'PENDIENTE') {
      doce = conApunte.intervalo === 'MONTHLY' && anual(conApunte.planId)
      despues.push('QUITAR_TARJETA')
      // «Cambiar tarjeta» vuelve a `/preparar`, que sólo acepta el plan que TERMINA la cobertura y sólo antes del fin (Important #2).
      if (!enGracia && alFin?.planId) {
        despues.push('CAMBIAR_TARJETA')
        planDeLaTarjeta = { planId: alFin.planId, planName: alFin.planName }
      }
    } else if (conApunte.estado === 'COBRANDO') {
      despues.push('QUITAR_TARJETA')
    } else {
      // FALLO o REVISAR de este ciclo: «Pagar ahora» (con la dueña presente) y quitarla.
      primero = 'PAGAR_AHORA'
      noPudimosCobrar = conApunte.estado === 'FALLO'
      despues.push('QUITAR_TARJETA')
    }
  } else if (!nuevo) {
    primero = 'PAGAR_CON_TARJETA' // Gratis: un plan con tarjeta, hoy
  } else {
    // La tarjeta automática viva: un contrato v2 sin terminar ni baja programada (lo que E4 revisa antes de guardar una tarjeta).
    const contrato = await tarjetaAutomaticaViva(venueId)
    if (contrato) {
      tarjetaAutomatica = true
      if (!enGracia) {
        // Quitarla la detiene al fin del periodo (E4). Con la MENSUAL del plan que manda, «Paga 12 meses» es cotizar ese plan anual:
        // reemplaza la suscripción con crédito por lo no usado (spec r10 #3; ruling #3).
        despues.push('QUITAR_TARJETA')
        conTarjetaAutomatica = MENSAJE_CON_TARJETA_AUTOMATICA
        const intervalo = (contrato.publication.definition as { terms?: { interval?: unknown } } | null)?.terms?.interval
        if (nuevo.fuente === 'HIBRIDO' && nuevo.contratoId === contrato.id && intervalo === 'MONTHLY' && anual(contrato.planId)) {
          doce = true
          planDeLaTarjeta = { planId: nuevo.planId as string, planName: nuevo.planName }
        }
      } else {
        // E8: «Pagar ahora» sólo con la renovación pendiente (la suscripción sigue viva); si la cobranza de Stripe ya la canceló, se
        // paga otra vez con tarjeta. Si Stripe no contesta a tiempo, lo guardado (sigue viva) y ningún botón que dependa de ella.
        // E9 (spec ~328): con la renovación pendiente, «Quitar tarjeta» anula la factura y cancela la suscripción (como el corte); hasta
        // entonces la transferencia no se mezcla con la tarjeta (C la rechaza), y después de quitarla ya funciona.
        const viva = await renovacionViva(venueId, contrato.stripeSubscriptionId)
        if (viva === true) {
          primero = 'PAGAR_AHORA'
          noPudimosCobrar = true
          despues.push('QUITAR_TARJETA')
          conTarjetaAutomatica = MENSAJE_CON_TARJETA_EN_LA_GRACIA
        } else if (viva === false) tarjetaAutomatica = false
      }
    }
    if (!tarjetaAutomatica) {
      // Sin tarjeta viva: se guarda para el fin (R34) o, vencido, se paga hoy. Del plan que TERMINA la cobertura (ruling #9, como los
      // correos de D): con una cortesía sobre un prepago, el del prepago. Sólo se muestra: el lector degrada.
      primero = enGracia ? 'PAGAR_CON_TARJETA' : 'GUARDAR_TARJETA'
      doce = anual(alFin?.planId)
      if (alFin?.planId) planDeLaTarjeta = { planId: alFin.planId, planName: alFin.planName }
    }
  }

  const subeA = await sugerenciaDeSubida(venueId, ahora).catch(error => {
    logger.warn('Tu plan: sin «Sube a…» (la sugerencia falló)', { venueId, error })
    return null
  })
  // Menor #9: mientras la tarjeta se cobra, ni transferencia ni «Ya te pagué».
  const cobrando = conApunte?.estado === 'COBRANDO'
  const botones: BotonDeTuPlan[] = [
    ...(primero ? [primero] : []),
    ...(clabe && !cobrando ? (['TRANSFERENCIA'] as const) : []),
    ...(cobrando ? [] : (['YA_TE_PAGUE'] as const)),
    'HABLAR',
    ...(doce ? (['PAGA_12_MESES'] as const) : []),
    ...(subeA ? (['SUBE_A'] as const) : []),
    ...despues,
  ]

  let mensajeDelCobro: string | null = null
  let cobroFallido: LoDeLaTarjeta['cobroFallido'] = null
  if (fin && seCobraEl && (noPudimosCobrar || conApunte?.estado === 'PENDIENTE')) {
    const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
    const tz = venue?.timezone
    const hasta = new Date(fin.getTime() + GRACIA_DIAS * DIA_MS)
    if (noPudimosCobrar) cobroFallido = { el: fin.toISOString(), hasta: hasta.toISOString() }
    mensajeDelCobro = noPudimosCobrar
      ? `No pudimos cobrar tu tarjeta el ${fechaCorta(fin, tz)}. Tienes hasta el ${fechaCorta(hasta, tz)}`
      : `Tu tarjeta${conApunte?.tarjetaUltimos4 ? ` ••${conApunte.tarjetaUltimos4}` : ''} se cobrará al terminar tu plan, el ${fechaCorta(seCobraEl, tz)}`
  }

  return {
    cobroAlVencer: conApunte
      ? {
          estado: conApunte.estado,
          planName: (await nombreEnSuVersion(conApunte)) ?? (definicion && planDe(definicion, conApunte.planId)?.displayName) ?? 'Tu plan',
          intervalo: conApunte.intervalo,
          marca: conApunte.tarjetaMarca,
          ultimos4: conApunte.tarjetaUltimos4,
          seCobraEl: seCobraEl?.toISOString() ?? null,
          importeCents: conApunte.importeCents,
        }
      : null,
    pagoManual: {
      transferenciaDisponible: !!clabe,
      intentos,
      conTarjetaAutomatica,
    },
    botones,
    planDeLaTarjeta,
    subeA,
    mensajeDelCobro,
    cobroFallido,
  }
}
