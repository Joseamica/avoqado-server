/**
 * Planes libres E9 (§3.2): lo que «Tu plan» (y el MCP) dice de la tarjeta guardada y qué botones ofrece. Sólo se MUESTRA: cada botón
 * lo vuelve a decidir su ruta (guardar, quitar o cambiar la tarjeta, pagar ahora, cotizar). Con el ganador que `getPlanState` ya leyó
 * (`manda`) decide la gracia; con UNA lectura más, degradando (`estadoDelPlan`, ola E r4), saca el plan que TERMINA la cobertura (el
 * que aceptan `/preparar` y cotizar) y lo que ella autorizó pagar (la obligación: su suscripción, por su periodo, o su tarjeta guardada,
 * que E12 cobra al fin de la cobertura). Todo se calcula al mostrarlo (R39: un prepago confirmado después del apunte mueve la fecha sin
 * tocar el apunte).
 */
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { vigenteV2ParaMostrar } from '@/services/billing/nombresDeLosPlanes'
import { LECTURA_ACOTADA } from '@/services/billing/tarjetaQueCobraria'
import { aV2, planDe } from '@/services/billing/planOfferV2'
import { fechaCorta, registroEstrenado } from '@/services/depositos/depositos.service'
import type { PlanOrigin } from '@/services/dashboard/planState.service'
import { listaDelApunte } from './cobroAlVencer/tarjeta.service'
import { fraseDelCobroSinHacer } from './cobroQueNoSeHizo'
import { nombresDeLasObligaciones } from './obligacionPublica'
import { cuentaParaTransferir, misIntentos, type IntentoParaLaDuena } from './pagoManual/intentos.service'
import { pasarAGratis, type ParaPasarAGratis, type PasarAGratis } from './pasarAGratis'
import { sugerenciaDeSubida } from './toques.service'
import { estadoDelPlan, type ObligacionDeCobro, type PlanQueManda } from './planQueManda'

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
    /** Ola r6 (C): lo que manda «Paga 12 meses» al confirmar (`POST …/plan/tarjeta/intervalo`). */
    apunteId: string
    revision: number
  } | null
  pagoManual: {
    transferenciaDisponible: boolean
    intentos: IntentoParaLaDuena[]
    /**
     * Con una suscripción de tarjeta viva (spec §3.4, «No se mezclan»): lo que dicen «Pagar por transferencia» y «Ya te pagué» en vez de
     * abrir su flujo; su acción es «Quitar tarjeta». Antes del fin del periodo, la baja al fin; en los 3 días tras un rechazo, con la
     * renovación pendiente, o sin plan que mande (B4 P6), «no volveremos a intentar el cobro» (E9, spec ~328). Null sin ella (un apunte no
     * cuenta, R3, R21) y si Stripe no contesta a tiempo en la gracia (no se sabe si sigue viva: la ruta decide).
     */
    conTarjetaAutomatica: string | null
  }
  botones: BotonDeTuPlan[]
  /** «Elegir» otro plan en la tabla abre su compra: el SERVIDOR se la aceptaría hoy. Si no, «Hablar». */
  puedeElegirOtroPlan: boolean
  /**
   * El plan de «Guardar tarjeta», «Cambiar tarjeta» (la guardada; la de una suscripción se cambia en «Métodos de pago»), «Pagar con
   * tarjeta» (con un plan que vence) y «Paga 12 meses» sin apunte: el que TERMINA la cobertura (ruling #9; `/preparar` sólo acepta
   * `loQueVence(...).alFin.planId`), o el de la mensual viva. Null desde Gratis.
   */
  planDeLaTarjeta: { planId: string; planName: string } | null
  /**
   * B2-S2 (Codex d3 plan r1 #3, #4): por dónde se paga «Paga 12 meses»; no nulo justo cuando `botones` lo trae. APUNTE: `POST …/plan/
   * tarjeta/intervalo`, con el anual de la versión del apunte (`importeCents`, el que cobra); COMPRA: cotizar el anual de su plan (su
   * mensual viva); GUARDAR: guardar la tarjeta para el anual; PAGAR_HOY: comprar hoy el anual. En las tres últimas el importe lo da su
   * propia vista previa.
   */
  pagaDoce: { via: 'APUNTE' | 'COMPRA' | 'GUARDAR' | 'PAGAR_HOY'; planId: string; planName: string; importeCents: number | null } | null
  subeA: { planId: string; planName: string } | null
  mensajeDelCobro: string | null
  /**
   * Ola r3 #8: el cobro de su plan que no se hizo (`obligacion.estado` FALLO o REVISAR): las dos fechas de la frase de
   * `mensajeDelCobro`, ISO; o null. El bot las lee de aquí, sin calcularlas otra vez.
   */
  cobroFallido: { el: string; hasta: string } | null
  /**
   * Codex d3a r3 #2: el primer instante en que pasa a Gratis si nada lo renueva (`loQueVence(...).accesoHasta`: toda la cadena de
   * periodos con su gracia, o el fin de la prórroga), ISO. Null con una tarjeta o suscripción que cobra, con un plan clásico que sigue
   * o sin cobertura. La columna Gratis de «Tu plan» lo dice tal cual, sin calcularlo.
   */
  pasaAGratisEl: string | null
  /** hz:e5b93316:D6: «Pasar a Gratis y conservar funciones» (ver {@link pasarAGratis}); null si ya está en Gratis o no aplica. */
  pasarAGratis: PasarAGratis | null
  /**
   * Ola E r4: lo que ella autorizó pagar (su suscripción o su tarjeta guardada), del estado común; null sin ninguna (una cortesía nunca lo
   * es). Fechas ISO. Para que el panel diga «Tu suscripción» aparte de lo que usa hoy (B2).
   */
  obligacion: {
    tipo: ObligacionDeCobro['tipo']
    /** B2-S2 (Codex d3 plan r1 #2): el contrato o el apunte y su revisión; «Quitar tarjeta» los manda de vuelta. */
    id: string
    revision: number
    planId: string
    planName: string
    intervalo: ObligacionDeCobro['intervalo']
    /** Con IVA: el de su tarjeta guardada, o el de su suscripción en la versión de su contrato (ola r5, D); null si no se sabe. */
    importeCents: number | null
    estado: ObligacionDeCobro['estado']
    seCobraEl: string | null
    hasta: string | null
    /** B4 P6: hasta cuándo llega lo que ya pagó (o su prueba) de ESE plan; null si ya no llega a hoy. Lo dice al quitar la tarjeta. */
    sigueHasta: string | null
  } | null
}

export const MENSAJE_CON_TARJETA_AUTOMATICA =
  'Tienes tarjeta automática. Para pagar por transferencia, quítala: se deja de cobrar al terminar tu mes pagado'
export const MENSAJE_CON_TARJETA_EN_LA_GRACIA = 'Para pagar por transferencia, primero quita tu tarjeta: no volveremos a intentar el cobro'

const zonaDe = async (venueId: string) =>
  (await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } }))?.timezone ?? undefined

/**
 * ¿La suscripción de la renovación sigue viva en Stripe? Sólo para decidir qué botón MOSTRAR en la gracia de un plan v2, con la espera
 * corta de «Tu plan» (ruling #6): `null` si Stripe no contesta a tiempo (no se ofrece ni «Pagar ahora» ni «Pagar con tarjeta»).
 * Ola r3 (revisión, #3): con `stripeHasta` (el bot), la espera es lo que le queda de su presupuesto de Stripe, y se corta aquí aunque el
 * cliente de Stripe no lo haga: el bot contesta dentro de su tope.
 */
async function renovacionViva(venueId: string, subscriptionId: string, stripeHasta?: number): Promise<boolean | null> {
  const espera = stripeHasta === undefined ? LECTURA_ACOTADA.timeout : Math.min(LECTURA_ACOTADA.timeout, stripeHasta - Date.now())
  if (espera <= 0) return null
  const { sigueViva } = await import('./compraDePlan.service')
  let reloj: NodeJS.Timeout | undefined
  const tarde = new Promise<null>(resolve => {
    reloj = setTimeout(() => resolve(null), espera)
  })
  try {
    return await Promise.race([sigueViva(subscriptionId, { ...LECTURA_ACOTADA, timeout: espera }), tarde])
  } catch (error) {
    logger.warn('Tu plan: no pudimos revisar en Stripe la renovación; sin «Pagar ahora» ni «Pagar con tarjeta»', { venueId, error })
    return null
  } finally {
    clearTimeout(reloj)
  }
}

export async function loDeLaTarjeta(
  venueId: string,
  manda: PlanQueManda | undefined,
  origin: PlanOrigin | null,
  ahora: Date,
  o: { stripeHasta?: number; conContratosNuevos?: boolean } & Partial<Pick<ParaPasarAGratis, 'debe' | 'cobrando'>> = {},
): Promise<LoDeLaTarjeta> {
  // B (founder, 20-dic, «b»: al prender, sólo tarjeta): la transferencia existe para la dueña sólo con el registro de depósitos
  // estrenado. Sin él, ni «Transferencia», ni «Ya te pagué», ni el aviso de la tarjeta que dice cómo pagar por transferencia.
  const [estreno, { intentos }] = await Promise.all([registroEstrenado(), misIntentos(venueId)])
  const conTransferencia = !!estreno
  const clabe = conTransferencia ? cuentaParaTransferir() : null
  // §3.3 (E2 menor #8): con una suscripción clásica o un contrato de campaña v1 (sola, o bajo un plan local que termina antes que ella)
  // no se paga con tarjeta aquí: la compra del apunte chocaría con ese plan vivo (OBLIGACIONES_INCOMPATIBLES) y nunca cobraría (menor #11).
  const deGratis = { ahora, manda, origin, debe: !!o.debe, cobrando: o.cobrando }
  const clasico = (origin?.kind === 'CLASSIC' || origin?.kind === 'CONTRACT') && (!manda || manda.fuente === 'LOCAL')
  if (clasico)
    return {
      cobroAlVencer: null,
      pagoManual: { transferenciaDisponible: !!clabe, intentos, conTarjetaAutomatica: null },
      botones: ['HABLAR'],
      puedeElegirOtroPlan: false,
      planDeLaTarjeta: null,
      pagaDoce: null,
      subeA: null,
      mensajeDelCobro: null,
      cobroFallido: null,
      pasaAGratisEl: null,
      pasarAGratis: pasarAGratis({
        ...deGratis,
        estado: null,
        reemplaza: null,
        renovacionViva: null,
      }),
      obligacion: null,
    }

  // Ola E r4: UNA lectura del estado común, degradando (sólo se muestra): el plan que TERMINA la cobertura (`alFin`) y lo que ella
  // autorizó pagar (`obligacion`: su suscripción o su tarjeta guardada, con la fecha y el estado de su cobro). Una cortesía nunca es
  // obligación: sólo mueve la fecha del apunte. Sin la marca, nada que leer (D8).
  const estado = manda || o.conContratosNuevos ? await estadoDelPlan(venueId, ahora, prisma, { degradar: true }) : null
  // B4 P6: con una cortesía de hoy encima no manda ningún contrato nuevo, pero lo que ella pagó sigue debajo: se maneja igual que sin ella.
  const nuevo = manda ?? estado?.alFin
  const fin = nuevo?.finDeCobertura ?? null
  const enGracia = !!fin && fin <= ahora
  // B4 P6: su suscripción se enseña aunque hoy no mande ningún plan (se le devolvió el último cobro y Stripe le va a cobrar el siguiente).
  // Una tarjeta guardada sin plan que la cubra, no: ni se cobra ni se puede cambiar, y el barrido la vence en minutos.
  const ob = nuevo || estado?.obligacion?.tipo === 'SUSCRIPCION' ? (estado?.obligacion ?? null) : null
  const alFin = nuevo ? (estado?.alFin ?? nuevo) : null
  const conApunte = ob?.tipo === 'APUNTE' ? (ob.apunte ?? null) : null

  const vigente = await vigenteV2ParaMostrar()
  const definicion = vigente ? aV2(vigente.definition) : null
  const anual = (planId: string | null | undefined) => !!(planId && definicion && planDe(definicion, planId)?.annual)
  const nombreDe = (planId: string) => (definicion && planDe(definicion, planId)?.displayName) ?? 'Tu plan'
  // Menor #10 y B4 P6: lo que se cobra se llama como en la versión que ella autorizó, no como hoy; sin poder leerla, nunca el id crudo.
  const delCobro = ob && estado && (await nombresDeLasObligaciones(new Map([[venueId, { ob, manda: estado.manda }]]))).get(venueId)
  const nombreDelCobro = !delCobro || (!delCobro.nivel && delCobro.nombre === ob?.planId) ? 'Tu plan' : delCobro.nombre

  let primero: BotonDeTuPlan | null = null
  const despues: BotonDeTuPlan[] = []
  let pagaDoce: LoDeLaTarjeta['pagaDoce'] = null
  // El anual de la versión del apunte (lo que cobraría `cambiarIntervalo`); sin él, «Paga 12 meses» no se ofrece. Sólo muestra: nunca lanza.
  const anualDelApunte =
    conApunte && ob?.estado === 'AL_DIA' && conApunte.intervalo === 'MONTHLY'
      ? await listaDelApunte(prisma, conApunte, 'YEARLY').catch(error => {
          logger.warn('Tu plan: sin el anual de la versión del apunte', { venueId, error })
          return null
        })
      : null
  let tarjetaAutomatica = false
  let viva: boolean | null = null
  let conTarjetaAutomatica: string | null = null
  let planDeLaTarjeta: { planId: string; planName: string } | null = null
  // Ola r5 (E, coherencia r3 #8 y revisión r4 Minor 3): ningún botón de tarjeta que el servidor rechazaría. En la gracia con una
  // cobertura que ya sigue después (un prepago confirmado que empieza dentro de los 3 días), la compra la rechaza
  // (`exigirQueSeCobreHoy`) y `/preparar` no tiene qué cubrir; con una suscripción pasada de sus 3 días que el barrido todavía no corta
  // y sigue viva en Stripe (o Stripe no contesta), `TARJETA_VIVA`.
  const sinBotonDeTarjeta =
    (enGracia && !!estado?.fin && estado.fin > ahora) ||
    (!!estado?.porCortar && (await renovacionViva(venueId, estado.porCortar, o.stripeHasta)) !== false)

  if (ob?.tipo === 'APUNTE') {
    if (ob.estado === 'AL_DIA') {
      if (anualDelApunte)
        pagaDoce = { via: 'APUNTE', planId: ob.planId, planName: nombreDelCobro, importeCents: anualDelApunte.importeCents }
      despues.push('QUITAR_TARJETA')
      // «Cambiar tarjeta» conserva el plan del apunte (b1e r2 #4), aunque una cortesía de otro plan termine la cobertura; sólo antes del
      // fin (Important #2): `/preparar` lo vuelve a decidir.
      if (!enGracia) {
        despues.push('CAMBIAR_TARJETA')
        planDeLaTarjeta = { planId: ob.planId, planName: nombreDelCobro }
      }
    } else if (ob.estado === 'COBRANDO') {
      despues.push('QUITAR_TARJETA')
    } else {
      // FALLO o REVISAR de este ciclo: «Pagar ahora» (con la dueña presente) y quitarla.
      primero = 'PAGAR_AHORA'
      despues.push('QUITAR_TARJETA')
    }
  } else {
    if (ob?.tipo === 'SUSCRIPCION') {
      tarjetaAutomatica = true
      if (ob.estado === 'AL_DIA') {
        // Quitarla la detiene al fin del periodo (E4). Con su MENSUAL, «Paga 12 meses» es cotizar ese plan anual: reemplaza la
        // suscripción que cobra con crédito por lo no usado (spec r10 #3; ruling #3), también con una cortesía encima (coherencia r2 #9).
        despues.push('QUITAR_TARJETA')
        // B4 P6: sin plan que mande no hay «mes pagado» (se le devolvió): quitarla la cancela ya, y es lo único que se ofrece de su tarjeta.
        conTarjetaAutomatica = nuevo ? MENSAJE_CON_TARJETA_AUTOMATICA : MENSAJE_CON_TARJETA_EN_LA_GRACIA
        // Se cambia en «Métodos de pago»: «Predeterminado» mueve también esta suscripción (`setVenueDefaultPaymentMethod`).
        if (nuevo) despues.push('CAMBIAR_TARJETA')
        if (nuevo && ob.intervalo === 'MONTHLY' && anual(ob.planId)) {
          planDeLaTarjeta = { planId: ob.planId, planName: nuevo.contratoId === ob.id ? nuevo.planName : nombreDe(ob.planId) }
          pagaDoce = { via: 'COMPRA', ...planDeLaTarjeta, importeCents: null }
        }
      } else if (ob.estado === 'COBRANDO') {
        // Ola r5 (revisión r4, Minor 5): su periodo terminó y Stripe todavía no intenta (o no ha dicho que falló): se está cobrando.
        despues.push('QUITAR_TARJETA')
      } else {
        // E8: su periodo terminó y la renovación no se cobró (también con una cortesía encima: Astra camino 2). «Pagar ahora» sólo con la
        // renovación pendiente (la suscripción sigue viva); si la cobranza de Stripe ya la canceló, se paga otra vez con tarjeta. Si
        // Stripe no contesta a tiempo, ningún botón que dependa de ella. E9 (spec ~328): con la renovación pendiente, «Quitar tarjeta»
        // anula la factura y cancela la suscripción (como el corte); hasta entonces la transferencia no se mezcla con la tarjeta.
        // Ola r5 (A, revisión r4 Important 1): «No pudimos cobrar» sale de la obligación (la base ya dice que su periodo terminó sin
        // renovarse), también si Stripe no contesta a tiempo o si su cobranza ya la canceló; Stripe sólo decide los botones.
        viva = await renovacionViva(venueId, ob.stripeSubscriptionId as string, o.stripeHasta)
        if (viva === true) {
          primero = 'PAGAR_AHORA'
          despues.push('QUITAR_TARJETA')
          conTarjetaAutomatica = MENSAJE_CON_TARJETA_EN_LA_GRACIA
        } else if (viva === false) tarjetaAutomatica = false
      }
    }
    if (!tarjetaAutomatica && !sinBotonDeTarjeta) {
      // Sin tarjeta viva: se guarda para el fin (R34) o, vencido o en Gratis, se paga hoy. Del plan que TERMINA la cobertura (ruling #9,
      // como los correos de D): con una cortesía sobre un prepago, el del prepago. Sólo se muestra: el lector degrada.
      primero = nuevo && !enGracia ? 'GUARDAR_TARJETA' : 'PAGAR_CON_TARJETA'
      if (alFin?.planId) planDeLaTarjeta = { planId: alFin.planId, planName: alFin.planName }
      if (alFin?.planId && anual(alFin.planId))
        pagaDoce = { via: enGracia ? 'PAGAR_HOY' : 'GUARDAR', planId: alFin.planId, planName: alFin.planName, importeCents: null }
    }
  }

  // Ola r6 (B, b1e r4 #1, R21): un periodo pagado con tarjeta que ya no se renueva (la cobranza de Stripe la canceló, o una baja
  // programada) es cobertura sin obligación, no tarjeta automática.
  const pagadoSinRenovar = !ob && nuevo?.fuente === 'HIBRIDO' && !!fin && fin > ahora ? fin : null
  // B4 P6: sin plan que mande y con su suscripción por cobrarse, de tarjeta sólo «Quitar tarjeta».
  const soloQuitar = !nuevo && !!ob && ob.estado !== 'FALLO'
  // Menor #9: mientras la tarjeta se cobra (la guardada o la renovación de su suscripción), ni transferencia ni «Ya te pagué».
  const cobrando = ob?.estado === 'COBRANDO'
  // Cambia de plan sola, sin WhatsApp (founder, 4-dic): docs/audit/2026-12-04-planes-libres/promesa.md
  // Lo decide la regla que rechaza la compra. Con su renovación rechazada y viva, no: la cotización pide pagar antes esa factura (409).
  let reemplaza: string | null = null
  let puedeElegirOtroPlan = !estado
  if (estado && !soloQuitar)
    try {
      const { suscripcionQueReemplaza, puedeComprarOtroPlan } = await import('./compraDePlan.service')
      reemplaza = await suscripcionQueReemplaza(venueId, estado)
      const facturaAbierta = tarjetaAutomatica && ob?.estado === 'FALLO'
      if (!cobrando && !sinBotonDeTarjeta && !facturaAbierta) puedeElegirOtroPlan = await puedeComprarOtroPlan(venueId, ahora, reemplaza)
    } catch (error) {
      logger.warn('Tu plan: «Elegir» otro plan va por «Hablar» (no se pudo leer si puede comprarlo)', { venueId, error })
    }
  // «Sube a…» abre la misma compra que «Elegir»: sólo sale cuando «Elegir» se puede. Pregunta con la suscripción que reemplazaría.
  const subeA = puedeElegirOtroPlan
    ? await sugerenciaDeSubida(venueId, ahora, reemplaza).catch(error => {
        logger.warn('Tu plan: sin «Sube a…» (la sugerencia falló)', { venueId, error })
        return null
      })
    : null
  const botones: BotonDeTuPlan[] = [
    ...(primero ? [primero] : []),
    ...(clabe && !cobrando ? (['TRANSFERENCIA'] as const) : []),
    ...(conTransferencia && !cobrando ? (['YA_TE_PAGUE'] as const) : []),
    'HABLAR',
    ...(pagaDoce ? (['PAGA_12_MESES'] as const) : []),
    ...(subeA ? (['SUBE_A'] as const) : []),
    ...despues,
  ]

  let mensajeDelCobro: string | null = null
  let cobroFallido: LoDeLaTarjeta['cobroFallido'] = null
  const el = ob?.seCobraEl ?? null
  const sinHacer = ob?.estado === 'FALLO' || ob?.estado === 'REVISAR' ? ob.estado : null
  const tz = (el && (sinHacer || (conApunte && ob?.estado === 'AL_DIA'))) || pagadoSinRenovar ? await zonaDe(venueId) : undefined
  if (el && ob?.hasta && sinHacer) {
    // Las fechas del cobro que no se hizo: las de la obligación (su periodo, aunque una cortesía dé acceso).
    // `hasta` es el primer instante SIN acceso: se escribe el último día con él; la API lo sigue dando crudo.
    cobroFallido = { el: el.toISOString(), hasta: ob.hasta.toISOString() }
    mensajeDelCobro = fraseDelCobroSinHacer(sinHacer, fechaCorta(el, tz), fechaCorta(new Date(ob.hasta.getTime() - 1), tz))
  } else if (el && conApunte && ob?.estado === 'AL_DIA')
    mensajeDelCobro = `Tu tarjeta${conApunte.tarjetaUltimos4 ? ` ••${conApunte.tarjetaUltimos4}` : ''} se cobrará al terminar tu plan, el ${fechaCorta(el, tz)}`
  else if (pagadoSinRenovar)
    mensajeDelCobro = `Pagado hasta el ${fechaCorta(new Date(pagadoSinRenovar.getTime() - 1), tz)} · sin cobro automático. Pon tu tarjeta para que se renueve sola`

  return {
    cobroAlVencer: conApunte
      ? {
          estado: conApunte.estado,
          planName: nombreDelCobro,
          intervalo: conApunte.intervalo,
          marca: conApunte.tarjetaMarca,
          ultimos4: conApunte.tarjetaUltimos4,
          seCobraEl: el?.toISOString() ?? null,
          importeCents: conApunte.importeCents,
          apunteId: conApunte.id,
          revision: conApunte.revision,
        }
      : null,
    pagoManual: {
      transferenciaDisponible: !!clabe,
      intentos,
      conTarjetaAutomatica: conTransferencia ? conTarjetaAutomatica : null,
    },
    botones,
    puedeElegirOtroPlan,
    planDeLaTarjeta,
    pagaDoce,
    subeA,
    mensajeDelCobro,
    cobroFallido,
    pasaAGratisEl:
      !ob && !estado?.quedaClasico && estado?.accesoHasta && estado.accesoHasta > ahora ? estado.accesoHasta.toISOString() : null,
    pasarAGratis: pasarAGratis({ ...deGratis, estado, reemplaza, renovacionViva: viva }),
    obligacion: ob && {
      tipo: ob.tipo,
      id: ob.id,
      revision: ob.revision,
      planId: ob.planId,
      planName: nombreDelCobro,
      intervalo: ob.intervalo,
      importeCents: ob.importeCents,
      estado: ob.estado,
      seCobraEl: ob.seCobraEl?.toISOString() ?? null,
      hasta: ob.hasta?.toISOString() ?? null,
      sigueHasta: ob.sigueHasta?.toISOString() ?? null,
    },
  }
}
