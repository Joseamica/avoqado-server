/**
 * Planes libres E9 (§3.2): lo que «Tu plan» (y el MCP) dice de la tarjeta guardada y qué botones ofrece. Sólo se MUESTRA: cada botón
 * lo vuelve a decidir su ruta (guardar, quitar o cambiar la tarjeta, pagar ahora, cotizar). Lee con el ganador que `getPlanState` ya
 * leyó (`nuevo`): ninguna lectura más del plan, así que «se cobra el» es el fin de la cobertura de HOY (R39: un prepago confirmado
 * después del apunte la mueve sin tocar el apunte).
 */
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { vigenteV2ParaMostrar } from '@/services/billing/nombresDeLosPlanes'
import { LECTURA_ACOTADA } from '@/services/billing/tarjetaQueCobraria'
import { aV2, planDe } from '@/services/billing/planOfferV2'
import { fechaCorta } from '@/services/depositos/depositos.service'
import type { PlanOrigin } from '@/services/dashboard/planState.service'
import { cuentaParaTransferir, misIntentos, type IntentoParaLaDuena } from './pagoManual/intentos.service'
import { sugerenciaDeSubida } from './toques.service'
import { GRACIA_DIAS, loQueVence, type PlanQueManda } from './planQueManda'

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
    /** El fin de la cobertura de hoy, ISO; se calcula al mostrarlo. */
    seCobraEl: string | null
    importeCents: number
  } | null
  pagoManual: {
    transferenciaDisponible: boolean
    intentos: IntentoParaLaDuena[]
    /**
     * Con una suscripción de tarjeta viva (spec §3.4, «No se mezclan»): lo que dicen «Pagar por transferencia» y «Ya te pagué» en vez
     * de abrir su flujo; su acción es «Quitar tarjeta» (la baja al fin del periodo). Null sin ella (un apunte no cuenta, R3, R21).
     */
    conTarjetaAutomatica: string | null
  }
  botones: BotonDeTuPlan[]
  /**
   * El plan de «Guardar tarjeta», «Pagar con tarjeta» (con un plan que vence) y «Paga 12 meses» sin apunte: el que TERMINA la cobertura
   * (ruling #9), o el de la mensual viva. Null desde Gratis y con apunte (el apunte trae el suyo).
   */
  planDeLaTarjeta: { planId: string; planName: string } | null
  subeA: { planId: string; planName: string } | null
  mensajeDelCobro: string | null
}

const DIA_MS = 86_400_000
export const MENSAJE_CON_TARJETA_AUTOMATICA =
  'Tienes tarjeta automática. Para pagar por transferencia, quítala: se deja de cobrar al terminar tu mes pagado'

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
  // §3.3 (E2 menor #8): con una suscripción clásica (sola, o bajo un plan local que termina antes que ella) no se paga con tarjeta aquí.
  const clasico = nuevo ? nuevo.fuente === 'LOCAL' && origin?.kind === 'CLASSIC' : origin?.kind === 'CLASSIC' || origin?.kind === 'CONTRACT'
  if (clasico)
    return {
      cobroAlVencer: null,
      pagoManual: { transferenciaDisponible: !!clabe, intentos, conTarjetaAutomatica: null },
      botones: ['HABLAR'],
      planDeLaTarjeta: null,
      subeA: null,
      mensajeDelCobro: null,
    }

  const fin = nuevo?.finDeCobertura ?? null
  const enGracia = !!fin && fin <= ahora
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
      updatedAt: true,
    },
  })
  // Un FALLO o REVISAR sólo cuenta en la gracia y si es de ESTE ciclo (lo que acepta «Pagar ahora»).
  let falloDeEsteCiclo = false
  if (apunte && enGracia && (apunte.estado === 'FALLO' || apunte.estado === 'REVISAR')) {
    const { esDeEsteCiclo } = await import('./cobroAlVencer/pagarAhora.service')
    falloDeEsteCiclo = await esDeEsteCiclo(apunte, fin as Date)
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
  let planDeLaTarjeta: { planId: string; planName: string } | null = null

  if (conApunte) {
    if (conApunte.estado === 'PENDIENTE') {
      doce = conApunte.intervalo === 'MONTHLY' && anual(conApunte.planId)
      despues.push('QUITAR_TARJETA', 'CAMBIAR_TARJETA')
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
    const contrato = await prisma.hybridContract.findFirst({
      where: { venueId, planId: { not: null }, endedAt: null, cancelAt: null },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, stripeSubscriptionId: true, planId: true, publication: { select: { definition: true } } },
    })
    if (contrato) {
      tarjetaAutomatica = true
      if (!enGracia) {
        // Quitarla la detiene al fin del periodo (E4). Con la MENSUAL del plan que manda, «Paga 12 meses» es cotizar ese plan anual:
        // reemplaza la suscripción con crédito por lo no usado (spec r10 #3; ruling #3).
        despues.push('QUITAR_TARJETA')
        const intervalo = (contrato.publication.definition as { terms?: { interval?: unknown } } | null)?.terms?.interval
        if (nuevo.fuente === 'HIBRIDO' && nuevo.contratoId === contrato.id && intervalo === 'MONTHLY' && anual(contrato.planId)) {
          doce = true
          planDeLaTarjeta = { planId: nuevo.planId as string, planName: nuevo.planName }
        }
      } else {
        // E8: «Pagar ahora» sólo con la renovación pendiente (la suscripción sigue viva); si la cobranza de Stripe ya la canceló, se
        // paga otra vez con tarjeta. Si Stripe no contesta a tiempo, lo guardado (sigue viva) y ningún botón que dependa de ella.
        const viva = await renovacionViva(venueId, contrato.stripeSubscriptionId)
        if (viva === true) {
          primero = 'PAGAR_AHORA'
          noPudimosCobrar = true
        } else if (viva === false) tarjetaAutomatica = false
      }
    }
    if (!tarjetaAutomatica) {
      // Sin tarjeta viva: se guarda para el fin (R34) o, vencido, se paga hoy. Del plan que TERMINA la cobertura (ruling #9, como los
      // correos de D): con una cortesía sobre un prepago, el del prepago. Sólo se muestra: el lector degrada.
      const alFin = (await loQueVence(venueId, ahora, prisma, { degradar: true })).alFin ?? nuevo
      primero = enGracia ? 'PAGAR_CON_TARJETA' : 'GUARDAR_TARJETA'
      doce = anual(alFin.planId)
      if (alFin.planId) planDeLaTarjeta = { planId: alFin.planId, planName: alFin.planName }
    }
  }

  const subeA = await sugerenciaDeSubida(venueId, ahora).catch(error => {
    logger.warn('Tu plan: sin «Sube a…» (la sugerencia falló)', { venueId, error })
    return null
  })
  const botones: BotonDeTuPlan[] = [
    ...(primero ? [primero] : []),
    ...(clabe ? (['TRANSFERENCIA'] as const) : []),
    'YA_TE_PAGUE',
    'HABLAR',
    ...(doce ? (['PAGA_12_MESES'] as const) : []),
    ...(subeA ? (['SUBE_A'] as const) : []),
    ...despues,
  ]

  let mensajeDelCobro: string | null = null
  if (fin && (noPudimosCobrar || conApunte?.estado === 'PENDIENTE')) {
    const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
    const tz = venue?.timezone
    mensajeDelCobro = noPudimosCobrar
      ? `No pudimos cobrar tu tarjeta el ${fechaCorta(fin, tz)}. Tienes hasta el ${fechaCorta(new Date(fin.getTime() + GRACIA_DIAS * DIA_MS), tz)}`
      : `Tu tarjeta${conApunte?.tarjetaUltimos4 ? ` ••${conApunte.tarjetaUltimos4}` : ''} se cobrará al terminar tu plan, el ${fechaCorta(fin, tz)}`
  }

  return {
    cobroAlVencer: conApunte
      ? {
          estado: conApunte.estado,
          planName:
            conApunte.planId === nuevo?.planId
              ? nuevo.planName
              : ((definicion && planDe(definicion, conApunte.planId)?.displayName) ?? conApunte.planId),
          intervalo: conApunte.intervalo,
          marca: conApunte.tarjetaMarca,
          ultimos4: conApunte.tarjetaUltimos4,
          seCobraEl: fin?.toISOString() ?? null,
          importeCents: conApunte.importeCents,
        }
      : null,
    pagoManual: {
      transferenciaDisponible: !!clabe,
      intentos,
      conTarjetaAutomatica: tarjetaAutomatica ? MENSAJE_CON_TARJETA_AUTOMATICA : null,
    },
    botones,
    planDeLaTarjeta,
    subeA,
    mensajeDelCobro,
  }
}
