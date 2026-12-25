/**
 * Planes libres D4: los correos del plan — «vence en 7 días / mañana / hoy», «pasaste a Gratis» y «7 días después».
 *
 * Quién recibe qué (decisiones de D4 y contexto del bloque D, 6–9):
 *   - VENCE_7D / VENCE_1D / VENCE_HOY: un plan LOCAL termina su cobertura (sin la gracia) a 7, 1 o 0 días de calendario en la zona del
 *     negocio; también uno pagado con tarjeta que ya no se renueva (la quitó, o Stripe canceló la suscripción): ya nadie le va a cobrar.
 *     Con su suscripción viva sólo VENCE_7D, «Tu tarjeta se cobrará el <fecha>», y ni ése si su saldo a favor la paga toda; si borró su
 *     única tarjeta, dice «Falta una tarjeta para renovar tu plan». Con la
 *     sucursal suspendida, ninguno: no se cobra y su panel no le enseña dónde pagar. Un negocio
 *     con un intento AVISADO (ya avisó que pagó) no recibe ninguno, y uno al que al perder la cobertura le sigue otro plan (un Pro
 *     clásico, una prueba que dura más) tampoco: no pierde su plan (Codex b1d r2 #5). Avisa sólo el plan que termina al último: si la prueba clásica termina
 *     después, avisa ella (ola 14, Codex b1d r14 #1). Dicen lo del diseño (§3.2), «Tu plan vence el 4-ene», sin el nombre del plan.
 *     Fecha y «Paga 12 meses» salen de UNA lectura (`loQueVence`, Codex b1d r2 #1); «¿queda otro plan?», del lector en el fin del acceso.
 *   - PASO_A_GRATIS lo registra PENDIENTE el barrido (D2), con el plan que terminó en ESE corte en la fila (`planId`), y lo manda el
 *     reintento del trabajo; GRATIS_7D sale 7 días después del PASO_A_GRATIS MÁS RECIENTE del negocio, enviado o descartado, y al mandarlo
 *     se vuelve a comprobar que lo sigue siendo (Codex b1d r1 #4, r2 #2). Los dos sólo si el negocio sigue sin plan (fuente NINGUNO), no se
 *     le cobra ninguno ni le queda una suscripción por cortar y no está comprando uno (`COMPRA_SIN_TERMINAR`), y nombran el plan de la
 *     fila del corte, nunca el de los contratos.
 *   - COBRO_FALLIDO (E5): el banco rechazó la tarjeta guardada al terminar el plan; o la renovación de una suscripción v2 (E9), que
 *     concilia además la compra de su contrato. IMPORTE_CAMBIO (E6): Avoqado no hizo el cobro porque ya no era lo que ella autorizó (otro
 *     importe, otra moneda, otro cliente); el importe queda en la fila (`importeCents`) sólo como constancia. Los registra el cobro al
 *     vencer en su transacción, para el día en que terminó la cobertura, y los dos salen por UNA misma revisión: la obligación del
 *     negocio sigue en ese estado (FALLO o REVISAR), con el cobro de ESE día y en sus 3 días (`cobroSinHacer`).
 *
 * Antes de decidir cualquiera se concilia con Stripe la compra a medias del negocio, si ya tiene factura (Codex P5 r2 #1 y #2): pudo
 * haberse cobrado sin que aquí se sepa. Pagada, se entrega y cada aviso se decide con lo recién leído.
 *
 * Una vez, aunque el proceso muera o se pierda la respuesta: la fila `AvisoDelPlan` (única por negocio, tipo y `paraFecha`) se registra,
 * se reclama con un CAS, se vuelve a comprobar que aplica y se manda con la llave `aviso-<id>`, siempre la misma para esa fila (Resend
 * no manda dos veces la misma llave en 24 h), con un tope de 30 s por envío. La fila nunca se borra. `paraFecha` = la fecha local que
 * anuncia, como medianoche UTC; en COBRO_FALLIDO_SUELTA, la hora exacta en que terminó lo pagado, y en GRATIS_CON_FUNCIONES, la de la compra.
 */
import type { Prisma, PrismaClient } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import logger from '@/config/logger'
import { NON_OPERATIONAL_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import { resolvePlanNotificationTarget } from '@/services/access/planNotification.service'
import { nombreDeGratis, vigenteV2ParaMostrar } from '@/services/billing/nombresDeLosPlanes'
import { ofertaDeRespaldo, ofertaVigente } from '@/services/billing/planOffer'
import { aV2, planDe, type PlanOfferDefinitionV2 } from '@/services/billing/planOfferV2'
import { PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'
import { montoDelSiguienteCobro } from '@/services/billing/siguienteCobro'
import { LECTURA_ACOTADA, sinConQueCobrarla } from '@/services/billing/tarjetaQueCobraria'
import { conNegocio } from '@/services/demo/candadoDemo'
import { fechaCorta, registroEstrenado } from '@/services/depositos/depositos.service'
import emailService from '@/services/email.service'
import { listaDeNombres } from '@/services/credits/coberturaDelSaldo'
import { formatoPesos } from '@/services/giftCards/giftCardLimits'
import { DE_LA_COMPRA, pagadoHasta } from '@/services/launchCampaigns/hybridCoverage'
import type { HybridQuoteSnapshot } from '@/services/launchCampaigns/hybridPurchase.service'
import { COMPRA_SIN_TERMINAR } from '@/services/launchCampaigns/launchCampaignEnums'
import { guardarLaTarjetaConQuePague, stripe } from '@/services/stripe.service'
import { billingPageUrl } from '@/utils/dashboardLinks'
import { DEFAULT_TIMEZONE, fechaConHora, zonaValida } from '@/utils/datetime'
import prisma from '@/utils/prismaClient'
import { conPlazo } from '@/utils/conPlazo'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import { fraseDelCobroSinHacer, type CobroSinHacer } from './cobroQueNoSeHizo'
import { cuentaParaTransferir } from './pagoManual/intentos.service'
import { estadoDelPlan, GRACIA_DIAS, loQueVence, planQueManda, type PlanQueManda } from './planQueManda'
import { sugerenciaDeSubida } from './toques.service'

/** «4-ene» en la zona del negocio (el mismo de los depósitos y la cotización). */
export { fechaCorta }

export type TipoDeAviso =
  | 'VENCE_7D'
  | 'VENCE_1D'
  | 'VENCE_HOY'
  | 'PASO_A_GRATIS'
  | 'GRATIS_7D'
  | 'COBRO_FALLIDO'
  | 'IMPORTE_CAMBIO'
  // La de una función comprada aparte. No es COBRO_FALLIDO: ese tipo es la prueba de que se rechazó el PLAN (`planQueManda.ts`).
  | 'COBRO_FALLIDO_SUELTA'
  // hz:e5b93316:D6: cambió su plan por funciones. Uno por compra: lo registra su primera entrega (`anotarPasoAGratis`).
  | 'GRATIS_CON_FUNCIONES'

/** Los que llevan una hora exacta en `paraFecha`, no un día: dos del mismo día son dos avisos. */
const CON_SU_HORA: TipoDeAviso[] = ['COBRO_FALLIDO_SUELTA', 'GRATIS_CON_FUNCIONES']

const MIN_MS = 60_000
const DIA_MS = 86_400_000
const LOTE = 100
const PENDIENTES_POR_PASADA = 50
const MAX_INTENTOS = 5
/** Resend recuerda la llave 24 h: después, la misma llave podría mandar otro correo. Antes de eso, FALLIDO. */
const VIDA_MAXIMA_MS = 20 * 60 * MIN_MS
/** Un reclamo más viejo que esto es de un proceso que murió: otro puede retomarlo. */
const RECLAMO_VENCIDO_MS = 5 * MIN_MS
/** Un envío a Resend que no contesta en esto cuenta como fallo (la llave evita el doble si sí salió): nadie se queda esperándolo. */
const ENVIO_TOPE_MS = 30_000
const VENCE_A_LOS: Record<number, TipoDeAviso> = { 7: 'VENCE_7D', 1: 'VENCE_1D', 0: 'VENCE_HOY' }
const REINTENTO_DE_LECTURA = { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'avisos-del-plan' }

/** La fecha de calendario de `instante` en `zona`, como medianoche UTC (la forma de `paraFecha`). D2 la usa para el día del corte. */
export function diaLocal(instante: Date, zona: string): Date {
  return new Date(`${formatInTimeZone(instante, zonaValida(zona), 'yyyy-MM-dd')}T00:00:00.000Z`)
}

/** Días de calendario (no de horas) entre hoy y el día del fin, en la zona del negocio. */
export function diasHastaElFin(ahora: Date, fin: Date, zona: string): number {
  return Math.round((diaLocal(fin, zona).getTime() - diaLocal(ahora, zona).getTime()) / DIA_MS)
}

interface Vencimiento {
  tipo: TipoDeAviso
  paraFecha: Date
  fin: Date
  /** Hasta cuándo puede elegir qué funciones conserva en Gratis (sus 3 días). */
  accesoHasta: Date | null
  /** El plan que termina la cobertura (su «Paga 12 meses»). */
  alFin: PlanQueManda
  /** La suscripción de Stripe que lo renueva sola; null si no se cobra así. */
  suscripcion: string | null
  /** E9: hay tarjeta guardada para cobrarse al terminar (un apunte): el correo sólo avisa la fecha del cobro. */
  conApunte: boolean
}

/** El cliente con que se lee y se registra: el global, o la transacción del escritor que cambió el plan (ola 6, Codex b1d r6 #3). */
type Db = Prisma.TransactionClient | PrismaClient

/**
 * Ola 14: el contrato que vence. Si hoy manda un clásico (de rango mayor, o igual: en el empate gana el clásico), el que termina la
 * cobertura (`alFin`); si manda un contrato nuevo, ése. La misma regla para los VENCE y para el COBRO_FALLIDO de una renovación (E9).
 */
const contratoQueVence = ({ manda, alFin }: { manda: PlanQueManda; alFin: PlanQueManda | null }) =>
  manda.fuente === 'LOCAL' || manda.fuente === 'HIBRIDO' ? manda : alFin

/** B4 P6 (founder, 22-dic): suspendida no se cobra su plan y su panel no le enseña dónde pagar: ni prometerle el cobro ni pedírselo. */
const suspendida = async (venueId: string, db: Db) => {
  const venue = await db.venue.findUnique({ where: { id: venueId }, select: { status: true } })
  return !!venue && NON_OPERATIONAL_VENUE_STATUSES.includes(venue.status)
}

/**
 * El VENCE_* que le toca hoy al negocio, o null. La misma regla decide en la pasada del día y al volver a comprobar antes de mandar.
 * Fecha y plan salen de UNA lectura (`loQueVence`) y «¿sigue otro plan?», del lector en el fin del acceso, los dos con `db`: dentro de
 * la transacción de un escritor, lo que ese escritor acaba de escribir.
 */
async function vencimientoDeHoy(venueId: string, zona: string, ahora: Date, db: Db = prisma): Promise<Vencimiento | null> {
  // Olas 11 y 12: el lector es estricto. Con una lectura incompleta del plan no se registra ni sale ningún correo: registrar lanza (el
  // escritor que lo pide no escribe nada) y la revisión antes de mandar lanza dentro del intento (la fila sigue PENDIENTE para el reintento).
  const { manda, fin, alFin, accesoHasta, quedaClasico, obligacion } = await estadoDelPlan(venueId, ahora, db)
  // Ola E r4 (b1e r2 #5): con una suscripción que cobra, sólo el aviso de 7 días de SU renovación, con la fecha de su periodo (la que
  // cobra Stripe), aunque una cortesía siga dando acceso; nunca se ofrece pagar a mano lo que la tarjeta ya cobra. Con la sucursal
  // suspendida esa fecha viene null: no sale.
  if (obligacion?.tipo === 'SUSCRIPCION') {
    const el = obligacion.estado === 'AL_DIA' ? obligacion.seCobraEl : null
    if (!el || VENCE_A_LOS[diasHastaElFin(ahora, el, zona)] !== 'VENCE_7D') return null
    if (await db.intentoDePago.findFirst({ where: { venueId, estado: 'AVISADO' }, select: { id: true } })) return null
    return {
      tipo: 'VENCE_7D',
      paraFecha: diaLocal(el, zona),
      fin: el,
      accesoHasta: null,
      alFin: alFin ?? manda,
      suscripcion: obligacion.stripeSubscriptionId as string,
      conApunte: false,
    }
  }
  if (!fin || !accesoHasta) return null
  const vence = contratoQueVence({ manda, alFin })
  if (!vence || (vence.fuente !== 'LOCAL' && vence.fuente !== 'HIBRIDO')) return null
  const tipo = VENCE_A_LOS[diasHastaElFin(ahora, fin, zona)]
  if (!tipo) return null
  // E9: con tarjeta guardada para el fin (apunte), el 7 y el 1 sólo avisan la fecha del cobro; el día que vence no se le pide que pague,
  // esté como esté el apunte: la tarjeta se cobra sola, y quien lo deja en FALLO o REVISAR registra ahí mismo su COBRO_FALLIDO o su
  // IMPORTE_CAMBIO. Un híbrido sin obligación ya no se cobra solo: avisa como un prepago.
  const conApunte = obligacion?.tipo === 'APUNTE'
  if (conApunte && tipo === 'VENCE_HOY') return null
  // hz:e5b93316:D6: ya terminó y compró funciones después: ya eligió, no se le pide que pague su plan ni que elija.
  if (fin <= ahora) {
    const suelta = { planId: null, endedAt: null, purchase: { status: 'COMPLETED', acceptedAt: { gte: fin } } }
    if (await db.hybridContract.findFirst({ where: { venueId, ...suelta }, select: { id: true } })) return null
  }
  if (await suspendida(venueId, db)) return null
  // Ya avisó que pagó por transferencia: no se le pide que pague (el aviso no alarga nada; sólo quita estos correos).
  if (await db.intentoDePago.findFirst({ where: { venueId, estado: 'AVISADO' }, select: { id: true } })) return null
  if (await sigueOtroPlan(venueId, accesoHasta, quedaClasico, db)) return null
  return { tipo, paraFecha: diaLocal(fin, zona), fin, accesoHasta, alFin: alFin ?? manda, suscripcion: null, conApunte }
}

/**
 * Ola 14 (Codex b1d r14 #1): avisa sólo el plan que termina al último. Cuando esta cobertura deja de dar acceso (`accesoHasta`), ¿manda
 * otro plan? Lo contesta el lector (estricto, mismo `db`), con la misma pregunta que hace el aviso de la prueba clásica al terminar la
 * suya (`plan-renewal-reminder.job.ts`): si sí, no pierde su plan y aquí no se avisa; si no, aquí se avisa y la prueba se calla.
 * Empate: si la prueba pierde el acceso en el mismo instante (su último es `accesoHasta` − 1 ms), avisa ella y aquí no.
 * ponytail: un clásico con acceso en `accesoHasta` − 1 ms ya lo tiene hoy (la ventana clásica no mira el inicio), salvo una concesión
 * de un híbrido v1 que empiece después de hoy; por eso la segunda lectura sólo si hoy hay clásico.
 */
async function sigueOtroPlan(venueId: string, accesoHasta: Date, hayClasicoHoy: boolean, db: Db): Promise<boolean> {
  if ((await planQueManda(venueId, accesoHasta, db)).fuente !== 'NINGUNO') return true
  return hayClasicoHoy && (await loQueVence(venueId, new Date(accesoHasta.getTime() - 1), db)).quedaClasico
}

/** La vigente como v2; rota, el respaldo (`ofertaVigente` ya gritó el 🚨): un correo no se detiene por la oferta. */
const vigente = (): Promise<PlanOfferDefinitionV2> =>
  ofertaVigente().then(
    o => aV2(o.definition),
    () => aV2(ofertaDeRespaldo()),
  )

/**
 * Ola r7 (E, coherencia r5 #8): Gratis con el nombre que publicó la vigente, por el mismo camino que «Tu plan» y el tope de usuarios
 * (interruptor y v2); apagado o con la v1, «Gratis» sin leer la oferta. Nunca lanza (`vigenteV2ParaMostrar` degrada a null).
 */
const nombreDeGratisHoy = async () => nombreDeGratis(PLANES_LIBRES_LISTOS ? await vigenteV2ParaMostrar() : null)

/**
 * «Sube a <plan>» es un extra: si la sugerencia falla (p. ej. la oferta rota), el correo sale sin ese botón. Sólo la piden los VENCE sin
 * suscripción que cobre (con ella sale «Tu tarjeta se cobrará», sin este botón). A quien ya programó su baja, que sí puede comprar otro
 * plan, el correo no se lo ofrece mientras le queden días pagados: aquí no se dice qué suscripción reemplazaría. Lo ve en «Tu plan».
 */
const sugerencia = (venueId: string, ahora: Date) =>
  sugerenciaDeSubida(venueId, ahora).catch(error => {
    logger.warn('Avisos del plan: el correo sale sin «Sube a…» (la sugerencia falló)', { venueId, error })
    return null
  })

interface Boton {
  label: string
  url: string
}
interface Correo {
  subject: string
  lineas: string[]
  botones: [Boton, ...Boton[]]
}

/**
 * Un correo del plan no se decide sin preguntarle a Stripe por la compra que se está cobrando: si ya la cobró, conciliarla entrega el
 * periodo pagado. Si no se puede, lanza y el aviso espera al reintento de cada 5 min; en el último intento se decide sin comprobarlo:
 * callar «No pudimos cobrar» dejaría a la dueña perder su plan al tercer día sin saberlo.
 */
async function conciliarLaCompra(venueId: string, purchaseId: string, ultimoIntento: boolean): Promise<void> {
  try {
    // Import dinámico: el conciliador importa la entrega, y la entrega a este archivo.
    const { reconcileHybridPurchase } = await import('@/services/launchCampaigns/hybridLifecycle.service')
    await reconcileHybridPurchase(venueId, purchaseId)
  } catch (error) {
    if (!ultimoIntento) throw error
    logger.warn('Avisos del plan: último intento sin poder conciliar la compra; el correo se decide sin comprobarla', {
      venueId,
      purchaseId,
      error,
    })
  }
}

/** La compra aceptada y sin terminar del negocio (a lo más una: su índice único parcial). */
const compraSinTerminar = (venueId: string) =>
  prisma.hybridPurchase.findFirst({
    where: { venueId, status: { in: COMPRA_SIN_TERMINAR } },
    select: { id: true, initialInvoiceId: true },
  })

/** El estado de la obligación que cuenta cada aviso de un cobro que no se hizo. */
const COBRO_SIN_HACER: Partial<Record<TipoDeAviso, CobroSinHacer>> = { COBRO_FALLIDO: 'FALLO', IMPORTE_CAMBIO: 'REVISAR' }

/**
 * El cobro que no se hizo, si se sigue debiendo: la obligación del negocio está en ESE estado, su cobro es de ESE día (en su zona) y sigue
 * en sus 3 días. Pagar, extenderle la prueba, darle una cortesía o guardar otra tarjeta la cambian. La renovación de una suscripción
 * cuenta por SU periodo, aunque una cortesía dé acceso (ola E r4).
 */
async function cobroSinHacer(venueId: string, estado: CobroSinHacer, dia: Date, zona: string, ahora: Date) {
  const { obligacion: ob } = await estadoDelPlan(venueId, ahora)
  if (ob?.estado !== estado || !ob.seCobraEl || !ob.hasta || ahora >= ob.hasta) return null
  if (diaLocal(ob.seCobraEl, zona).getTime() !== dia.getTime()) return null
  return { tipo: ob.tipo, id: ob.id, seCobraEl: ob.seCobraEl, hasta: ob.hasta }
}

/**
 * hz:126035cb:D20: lo que el banco rechazó de una función comprada aparte, si se sigue debiendo y todavía la conserva (3 días). Todas las
 * que terminaron a ESA hora: una compra trae hasta 8. Ya pagada, cancelada, devuelta o apagada, null.
 */
async function correoDeLasSueltas(
  venueId: string,
  pagado: Date,
  venue: { slug: string | null; zona: string },
  ahora: Date,
  ultimoIntento: boolean,
) {
  // La que sigue prendida después de lo pagado es la que espera su renovación: la que canceló o terminó sola se apagó ahí (`finDeLaConcesion`).
  const prendida = { revokedAt: null, endsAt: { gt: ahora } }
  const leer = () =>
    prisma.hybridContract.findMany({
      where: { venueId, planId: null, endedAt: null, paidThrough: pagado, purchase: { status: 'COMPLETED' }, grants: { some: prendida } },
      select: {
        purchaseId: true,
        publication: { select: { name: true } },
        grants: { where: prendida, select: { endsAt: true }, orderBy: { endsAt: 'desc' }, take: 1 },
      },
      orderBy: { id: 'asc' },
      take: 40,
    })
  for (const purchaseId of new Set((await leer()).map(c => c.purchaseId))) await conciliarLaCompra(venueId, purchaseId, ultimoIntento)
  const deben = await leer()
  if (!deben.length) return null
  const [la, apaga] = deben.length > 1 ? ['Las', 'se apagan'] : ['La', 'se apaga']
  const el = fechaCorta(pagado, venue.zona)
  return {
    subject: 'No pudimos cobrar tu tarjeta',
    lineas: [
      `No pudimos cobrar la renovación de ${listaDeNombres(deben.map(c => c.publication.name))} del ${el}. ${la} conservas hasta el ${fechaCorta(deben[0].grants[0].endsAt, venue.zona)}; si no se cobra antes, ese día ${apaga}.`,
      'Puedes pagar con otra tarjeta en «Tus contratos».',
    ],
    botones: [{ label: 'Ver mis contratos', url: billingPageUrl(venue.slug) }] as Correo['botones'],
  }
}

/** hz:e5b93316:D6: cambió su plan por funciones. Ya no sale si volvió a tener plan o si esas funciones ya terminaron. */
async function correoDeGratisConFunciones(
  venueId: string,
  aceptadaEn: Date,
  venue: { slug: string | null; zona: string },
  ahora: Date,
): Promise<Correo | null> {
  const [{ manda }, funciones, gratis] = await Promise.all([
    estadoDelPlan(venueId, new Date(Math.max(ahora.getTime(), Date.now()))),
    prisma.hybridContract.findMany({
      where: { venueId, planId: null, endedAt: null, purchase: { acceptedAt: aceptadaEn, status: 'COMPLETED' } },
      select: { paidThrough: true, publication: { select: { name: true } }, purchase: { select: { quote: true } } },
      orderBy: { id: 'asc' },
      take: 8,
    }),
    nombreDeGratisHoy(),
  ])
  const pagadas = funciones[0]?.paidThrough
  if (manda.fuente !== 'NINGUNO' || !pagadas) return null
  // Este correo es donde puede volver a ver cuánto le quedó: «Tu plan» no lo dice.
  const aFavor = Number((funciones[0].purchase.quote as unknown as HybridQuoteSnapshot).creditBalanceAfter)
  return {
    subject: `Tu negocio pasó a ${gratis} y conserva tus funciones`,
    lineas: [
      `Tu plan terminó y tu negocio pasó a ${gratis}. Conservas ${listaDeNombres(funciones.map(c => c.publication.name))}.`,
      `El siguiente cobro es el ${fechaCorta(pagadas, venue.zona)}.`,
      ...(aFavor > 0
        ? [`Te quedan ${formatoPesos(aFavor)} a favor: se usan solos en tus siguientes cobros; no se regresan a tu tarjeta.`]
        : []),
    ],
    botones: [{ label: 'Ver mis contratos', url: billingPageUrl(venue.slug) }],
  }
}

/** El correo de ese aviso, o null si ya no aplica (pagó entre medio, el fin se movió, volvió a tener plan). */
async function armarCorreo(
  venueId: string,
  tipo: TipoDeAviso,
  dia: Date,
  venue: { slug: string | null; zona: string },
  ahora: Date,
  ultimoIntento: boolean,
): Promise<Correo | null> {
  const liga = (accion?: string) => billingPageUrl(venue.slug, accion ? `?accion=${accion}` : '')

  // 🔴 Sólo con su factura anotada: `provisionHybridPurchase` manda su «No pudimos cobrar» antes de anotarla, y conciliar una compra sin
  // factura la aprovisiona otra vez.
  const compra = await compraSinTerminar(venueId)
  if (compra?.initialInvoiceId) await conciliarLaCompra(venueId, compra.id, ultimoIntento)

  if (tipo === 'COBRO_FALLIDO_SUELTA') return correoDeLasSueltas(venueId, dia, venue, ahora, ultimoIntento)
  if (tipo === 'GRATIS_CON_FUNCIONES') return correoDeGratisConFunciones(venueId, dia, venue, ahora)

  if (tipo === 'PASO_A_GRATIS' || tipo === 'GRATIS_7D') {
    // Está comprando un plan: no se le pide que regrese. Antes que el plan: si se entrega entre las dos lecturas, la segunda ya lo ve.
    if (await compraSinTerminar(venueId)) return null
    // Ni a quien se le sigue cobrando uno sin tener plan: le devolvieron el periodo y su suscripción sigue viva (Codex P5 r3 #2). Cualquier
    // obligación cuenta: el corte deja VENCIDOS los apuntes en la transacción que registra este aviso. Ni con una suscripción por cortar,
    // que Stripe todavía puede cobrar: el mismo criterio que la foto (`fotoDe`; r5 #3). Con la hora de este momento (o `ahora`, si va
    // adelante): conciliar la compra pudo tardar, y un plan que empezó mientras tanto parecería futuro (r5 #2).
    const { manda, obligacion, porCortar } = await estadoDelPlan(venueId, new Date(Math.max(ahora.getTime(), Date.now())))
    if (manda.fuente !== 'NINGUNO' || obligacion || porCortar) return null
    // El plan que terminó en ESE corte lo guardó el barrido en la fila PASO_A_GRATIS del día `dia` (Codex b1d r2 #2), nunca los
    // contratos: después del corte, ese mismo día, pudo terminarse otro. Un GRATIS_7D, además, sólo si ese corte sigue siendo el más
    // reciente del negocio (después de otro corte, el GRATIS_7D es del otro).
    const corte = await prisma.avisoDelPlan.findFirst({
      where: { venueId, tipo: 'PASO_A_GRATIS', paraFecha: tipo === 'GRATIS_7D' ? { gte: dia } : dia },
      select: { paraFecha: true, planId: true },
      orderBy: { paraFecha: 'desc' },
    })
    if (tipo === 'GRATIS_7D' && corte?.paraFecha.getTime() !== dia.getTime()) return null
    const plan = corte?.planId ? planDe(await vigente(), corte.planId) : undefined
    const boton =
      plan?.estado === 'EN_VENTA'
        ? { label: `Regresa a ${plan.displayName}`, url: liga('tarjeta') }
        : { label: 'Elige tu plan', url: liga() }
    const gratis = await nombreDeGratisHoy()
    if (tipo === 'GRATIS_7D')
      return { subject: boton.label, lineas: [`Hace una semana tu negocio pasó a ${gratis}. Tus datos siguen aquí.`], botones: [boton] }
    return {
      subject: `Tu negocio pasó a ${gratis}`,
      lineas: [`Tu plan${plan ? ` ${plan.displayName}` : ''} terminó y tu negocio pasó a ${gratis}.`, 'Puedes regresar cuando quieras.'],
      botones: [boton],
    }
  }

  const estado = COBRO_SIN_HACER[tipo]
  if (estado) {
    let ob = await cobroSinHacer(venueId, estado, dia, venue.zona, ahora)
    // Lo que falló es la renovación de una suscripción: el texto sale de lo que se lee DESPUÉS de conciliarla. Ya pagada, no sale.
    if (ob?.tipo === 'SUSCRIPCION') {
      const contrato = await prisma.hybridContract.findFirst({
        where: { id: ob.id, venueId, endedAt: null, planId: { not: null }, purchase: { status: 'COMPLETED' } },
        select: { purchaseId: true },
      })
      if (contrato) await conciliarLaCompra(venueId, contrato.purchaseId, ultimoIntento)
      ob = await cobroSinHacer(venueId, estado, dia, venue.zona, ahora)
    }
    if (!ob) return null
    // B4 P5: el correo no decide si se puede pagar; abre «Tu plan», donde está el botón que toca hoy.
    return {
      subject: estado === 'FALLO' ? 'No pudimos cobrar tu tarjeta' : 'No se hizo el cobro de tu plan',
      lineas: [
        fraseDelCobroSinHacer(estado, fechaCorta(ob.seCobraEl, venue.zona), fechaCorta(new Date(ob.hasta.getTime() - 1), venue.zona)),
      ],
      botones: [{ label: 'Ver mi plan', url: liga() }],
    }
  }

  // Todo de UNA lectura: fecha y «Paga 12 meses» (el plan que termina la cobertura, no el que manda hoy; Codex b1d r1 #3, r2 #1).
  const v = await vencimientoDeHoy(venueId, venue.zona, ahora)
  if (!v || v.tipo !== tipo || v.paraFecha.getTime() !== dia.getTime()) return null
  const fecha = fechaCorta(v.fin, venue.zona)
  if (v.suscripcion) {
    // Su saldo a favor paga toda la renovación: ese día no se le cobra nada. Si Stripe no contesta, no se sabe, y se avisa.
    if ((await montoDelSiguienteCobro(stripe, v.suscripcion, LECTURA_ACOTADA)) === 0) return null
    // Borró la única tarjeta con que se cobra: ese día no se cobraría nada y perdería el plan a los 3 días.
    if (await sinConQueCobrarla(v.suscripcion))
      return {
        subject: 'Falta una tarjeta para renovar tu plan',
        lineas: [
          `Tu plan se renueva el ${fecha} y no tienes una tarjeta guardada para cobrarlo. Guarda una antes de ese día para no perderlo.`,
        ],
        botones: [{ label: 'Ver mi plan', url: liga() }],
      }
    return {
      subject: `Tu tarjeta se cobrará el ${fecha}`,
      lineas: [`Tu tarjeta se cobrará el ${fecha} para renovar tu plan.`],
      botones: [{ label: 'Ver mi plan', url: liga() }],
    }
  }
  if (v.conApunte)
    return {
      subject: `Tu tarjeta se cobrará el ${fecha}`,
      lineas: [`Tu tarjeta se cobrará al terminar tu plan, el ${fecha}`],
      botones: [{ label: 'Ver mi plan', url: liga() }],
    }

  // B (founder, 20-dic): sin el registro de depósitos estrenado, ni transferencia ni «Ya te pagué».
  const [oferta, sube, gratis, estreno] = await Promise.all([
    vigente(),
    sugerencia(venueId, ahora),
    nombreDeGratisHoy(),
    registroEstrenado(),
  ])
  // hz:e5b93316:D6: lo que no se renueva solo (prueba, cortesía, prepago) se elige cuando termina; un plan de tarjeta con la baja puesta, ya.
  const desde = v.alFin.fuente === 'LOCAL' ? `desde el ${fechaConHora(v.fin, venue.zona)} y ` : ''
  const conservar =
    PLANES_LIBRES_LISTOS && v.accesoHasta
      ? [
          `También puedes pasar a ${gratis} y conservar sólo algunas funciones: elígelas en «Tu plan» ${desde}hasta el ${fechaConHora(v.accesoHasta, venue.zona)}`,
        ]
      : []
  return {
    ...(tipo === 'VENCE_HOY'
      ? {
          subject: 'Tu plan vence hoy',
          lineas: ['Tu plan vence hoy.', `Tienes ${GRACIA_DIAS} días para pagarlo; después tu negocio pasa a ${gratis}.`, ...conservar],
        }
      : {
          subject: `Tu plan vence el ${fecha}`,
          lineas: [
            `Tu plan vence el ${fecha}.`,
            `Para seguir con él, págalo antes de esa fecha. Si no, tendrás ${GRACIA_DIAS} días más y después tu negocio pasará a ${gratis}.`,
            ...conservar,
          ],
        }),
    botones: [
      { label: 'Pagar con tarjeta', url: liga('tarjeta') },
      ...(estreno && cuentaParaTransferir() ? [{ label: 'Pagar por transferencia', url: liga('transferencia') }] : []),
      ...(estreno ? [{ label: 'Ya te pagué', url: liga('ya-pague') }] : []),
      { label: 'Hablar con alguien', url: liga('ayuda') },
      ...(planDe(oferta, v.alFin.planId)?.annual ? [{ label: 'Paga 12 meses', url: liga('anual') }] : []),
      ...(sube ? [{ label: `Sube a ${sube.planName}`, url: liga('subir') }] : []),
    ],
  }
}

async function marcarFallido(id: string, venueId: string, tipo: TipoDeAviso, motivo: string, nivel: 'error' | 'warn'): Promise<false> {
  await prisma.avisoDelPlan.updateMany({ where: { id, estado: 'PENDIENTE' }, data: { estado: 'FALLIDO' } })
  logger[nivel]('Avisos del plan: el correo no salió y ya no se reintenta (FALLIDO)', { venueId, tipo, avisoId: id, motivo })
  return false
}

/**
 * Registra PENDIENTE el aviso (si ya existe, no hace nada) y devuelve su llave. INSERT … ON CONFLICT DO NOTHING: dos llamadas a la vez
 * para el mismo aviso no chocan (un `upsert` de Prisma aquí no es atómico y la segunda truena con P2002; lo probó la integración).
 */
export async function registrarAviso(venueId: string, tipo: TipoDeAviso, paraFecha: Date, db: Db = prisma, importeCents?: number) {
  const llave = { venueId, tipo, paraFecha: CON_SU_HORA.includes(tipo) ? paraFecha : diaLocal(paraFecha, 'UTC') }
  // E6: IMPORTE_CAMBIO guarda en la fila el importe que ya no era el autorizado, como constancia; el correo no lo dice.
  await db.avisoDelPlan.createMany({ data: [{ ...llave, ...(importeCents === undefined ? {} : { importeCents }) }], skipDuplicates: true })
  return llave
}

/**
 * Manda UNA vez el aviso `tipo` del negocio para `paraFecha` (como la guarda `registrarAviso`). `true` sólo si esta llamada
 * lo mandó. Registra → reclama (CAS) → vuelve a comprobar que aplica → manda con `aviso-<id>`. «¿Todavía aplica?» se decide con el
 * reloj de este momento (o `ahora`, si va adelante): la pasada pudo empezar minutos antes y un plan nuevo ya cubrir al negocio (Codex
 * b1d r1 #1); el día que anuncia es `paraFecha`. El apartado de 5 min y el plazo de 20 h usan el reloj real. Un fallo o una respuesta
 * perdida lo deja PENDIENTE con un intento más, para `reintentarAvisosPendientes`; con 5 intentos o más de 20 h, FALLIDO.
 */
export async function mandarAviso(
  venueId: string,
  tipo: TipoDeAviso,
  paraFecha: Date,
  datos?: { importeCents?: number },
  ahora: Date = new Date(),
): Promise<boolean> {
  const llave = await registrarAviso(venueId, tipo, paraFecha, prisma, datos?.importeCents)
  const fila = await prisma.avisoDelPlan.findUniqueOrThrow({
    where: { venueId_tipo_paraFecha: llave },
    select: { id: true, estado: true, intentos: true, createdAt: true },
  })
  if (fila.estado !== 'PENDIENTE') return false
  // El apartado y los plazos miden tiempo real: con el reloj de ESTE momento, nunca con `ahora` (la hora en que empezó la pasada). Una
  // pasada de más de 5 min que apartara con su `ahora` dejaría la fila con cara de abandonada, y otra pasada la mandaría también.
  const reloj = new Date()
  const reclamo = await prisma.avisoDelPlan.updateMany({
    where: {
      id: fila.id,
      estado: 'PENDIENTE',
      OR: [{ reclamadoEn: null }, { reclamadoEn: { lt: new Date(reloj.getTime() - RECLAMO_VENCIDO_MS) } }],
    },
    data: { reclamadoEn: reloj },
  })
  if (reclamo.count === 0) return false // otro proceso lo está mandando

  try {
    if (fila.intentos >= MAX_INTENTOS || reloj.getTime() - fila.createdAt.getTime() > VIDA_MAXIMA_MS)
      return await marcarFallido(fila.id, venueId, tipo, 'se acabaron los intentos o el plazo de la llave', 'error')

    const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { slug: true, timezone: true } })
    const correo = await armarCorreo(
      venueId,
      tipo,
      llave.paraFecha,
      { slug: venue?.slug ?? null, zona: zonaValida(venue?.timezone) },
      new Date(Math.max(ahora.getTime(), reloj.getTime())),
      fila.intentos + 1 >= MAX_INTENTOS,
    )
    if (!correo) {
      await prisma.avisoDelPlan.updateMany({ where: { id: fila.id, estado: 'PENDIENTE' }, data: { estado: 'DESCARTADO' } })
      return false
    }
    const destino = await resolvePlanNotificationTarget(venueId)
    const para = destino.email
    if (!para) return await marcarFallido(fila.id, venueId, tipo, 'el negocio no tiene a quién escribirle', 'warn')

    // Candado demo, capa 3: un job no trae negocio en el contexto; con el de este aviso, la capa 2 no manda nada si es un demo.
    // Con tope (Codex b1d r2 #6): si Resend no contesta en 30 s cuenta como fallo; la llave evita el doble si sí salió.
    const ok = await conPlazo(
      conNegocio(venueId, () =>
        emailService.sendAvisoDelPlanEmail(para, { venueName: destino.venueName, ...correo, idempotencyKey: `aviso-${fila.id}` }),
      ),
      ENVIO_TOPE_MS,
    )
    if (ok) {
      await prisma.avisoDelPlan.update({ where: { id: fila.id }, data: { estado: 'ENVIADO', enviadoEn: new Date() } })
      return true
    }
  } catch (error) {
    logger.error('Avisos del plan: un intento falló; se reintenta con la misma llave', { venueId, tipo, avisoId: fila.id, error })
  }

  // Falló o se perdió la respuesta: la fila y su llave se quedan para el reintento.
  const { intentos } = await prisma.avisoDelPlan.update({
    where: { id: fila.id },
    data: { intentos: { increment: 1 }, reclamadoEn: null },
    select: { intentos: true },
  })
  if (intentos >= MAX_INTENTOS) await marcarFallido(fila.id, venueId, tipo, `${intentos} intentos`, 'error')
  return false
}

/**
 * E9: la renovación de un plan v2 (`invoice.payment_failed` de su suscripción) no se pudo cobrar: COBRO_FALLIDO con «Ver mi plan», UNA
 * vez por renovación aunque Stripe mande el aviso dos veces (la fila única del día del fin). Sólo si esa suscripción es la obligación
 * del negocio y su periodo ya terminó y sigue en sus 3 días (ola E r4: aunque una cortesía dé acceso). 🔴 Estricto: con una lectura incompleta del plan
 * lanza y no registra nada (el aviso de Stripe se reintenta). `true` sólo si esta llamada lo mandó. `ciclo` (ola r7, B; obligatorio desde la
 * ronda 1): el inicio del periodo de la factura rechazada (`cicloDeLaFactura`); sin esa evidencia, quien llama no llama.
 *
 * hz:126035cb:D20: la de una función comprada aparte, igual, con su propio correo. En cada rechazo se pide además que la tarjeta con la que
 * pague quede para el mes siguiente: «Pagar» abre la página de esa factura.
 */
export async function avisarRenovacionFallida(subscriptionId: string, ahora: Date, ciclo: Date): Promise<boolean> {
  const contrato = await prisma.hybridContract.findFirst({
    where: { stripeSubscriptionId: subscriptionId, endedAt: null },
    select: {
      id: true,
      venueId: true,
      planId: true,
      venue: { select: { timezone: true } },
      purchase: { select: { contracts: DE_LA_COMPRA } },
    },
    orderBy: { id: 'asc' },
  })
  if (!contrato) return false
  if (!contrato.planId) {
    const hasta = pagadoHasta(contrato.purchase.contracts)
    if (ciclo.getTime() !== hasta?.getTime()) return false
    await guardarLaTarjetaConQuePague({ subscriptionId })
    return mandarAviso(contrato.venueId, 'COBRO_FALLIDO_SUELTA', hasta, undefined, ahora)
  }
  // Ola E r4: la obligación de esa suscripción, por SU periodo (aunque una cortesía siga dando acceso: Astra camino 2). Ola r5 (revisión
  // r4, Minor 5): este aviso de Stripe ES la evidencia del rechazo; antes de registrarlo la obligación todavía dice COBRANDO.
  const { obligacion } = await estadoDelPlan(contrato.venueId, ahora)
  if (obligacion?.tipo !== 'SUSCRIPCION' || obligacion.id !== contrato.id || obligacion.estado === 'AL_DIA' || !obligacion.seCobraEl)
    return false
  // Ola r7 (B, Astra): sólo la renovación que esta obligación espera: el mismo ciclo que la factura rechazada.
  if (ciclo.getTime() !== obligacion.seCobraEl.getTime()) return false
  return mandarAviso(contrato.venueId, 'COBRO_FALLIDO', diaLocal(obligacion.seCobraEl, contrato.venue.timezone), undefined, ahora)
}

/** Hasta 50 avisos PENDIENTES, los más viejos primero, cada uno por `mandarAviso` (con la llave de su fila). Devuelve cuántos salieron. */
export async function reintentarAvisosPendientes(ahora: Date): Promise<number> {
  const filas = await retry(
    () =>
      prisma.avisoDelPlan.findMany({
        where: { estado: 'PENDIENTE' },
        select: { venueId: true, tipo: true, paraFecha: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: PENDIENTES_POR_PASADA,
      }),
    REINTENTO_DE_LECTURA,
  )
  let mandados = 0
  for (const f of filas) {
    try {
      if (await mandarAviso(f.venueId, f.tipo as TipoDeAviso, f.paraFecha, undefined, ahora)) mandados += 1
    } catch (error) {
      logger.error('Avisos del plan: falló el reintento de un aviso', { venueId: f.venueId, tipo: f.tipo, error })
    }
  }
  return mandados
}

/** Recorre una lectura por lotes de 100 (cursor por id); un negocio que lanza se registra y no detiene a los demás. */
async function porLotes<T extends { id: string }>(
  leer: (despuesDe: string | null) => Promise<T[]>,
  negocioDe: (fila: T) => string,
  cada: (fila: T) => Promise<void>,
): Promise<void> {
  for (let despuesDe: string | null = null; ; ) {
    const cursor: string | null = despuesDe
    const filas: T[] = await retry(() => leer(cursor), REINTENTO_DE_LECTURA)
    for (const f of filas) {
      try {
        await cada(f)
      } catch (error) {
        logger.error('Avisos del plan: falló un negocio en la pasada del día', { venueId: negocioDe(f), error })
      }
    }
    if (filas.length < LOTE) return
    despuesDe = filas[filas.length - 1].id
  }
}

/**
 * Registra PENDIENTE, sin mandar, el VENCE_* que le toca hoy al negocio (si le toca); lo manda `reintentarAvisosPendientes`. Lo llama la
 * pasada del día y, fuera de ella, quien cambia lo que vence: desde la ola 6 (Codex b1d r6 #3) DENTRO de su transacción (`db`), con el
 * reloj que leyó bajo sus candados, para que un reinicio entre el commit y el registro no lo pierda y una transacción que se deshace no
 * deje un aviso de un cambio que no hubo. Los escritores: los tres del contrato local (`crearContratoLocal`, `terminarContratoLocal`,
 * `moverFinDelContratoLocal`: dar cortesía, extender la prueba, corregir un fin, empezar una prueba, confirmar un pago), quitar el
 * clásico desde el SUPERADMIN (`recalcularTrasElClasico`), «No llegó», «Devolver» y el inicio de un periodo que procesa el barrido. Repetirlo no duplica (la fila es única por negocio, tipo y `paraFecha`). Si se había
 * descartado porque ya no aplicaba (p. ej. «Ya te pagué») y hoy vuelve a aplicar («No llegó»), vuelve a PENDIENTE con su misma fila y su
 * llave (Codex b1d r3 #3). Un DESCARTADO nunca llamó a Resend: se descarta antes de mandar. ENVIADO y FALLIDO no se tocan, y la vida
 * máxima de la fila sigue contando desde su `createdAt`. `zona` sin dar: se lee la del negocio.
 */
export async function registrarAvisoDelDia(venueId: string, ahora: Date, db: Db = prisma, zona?: string | null): Promise<void> {
  if (zona === undefined) zona = (await db.venue.findUnique({ where: { id: venueId }, select: { timezone: true } }))?.timezone
  const vence = await vencimientoDeHoy(venueId, zonaValida(zona), ahora, db)
  if (!vence) return
  const llave = await registrarAviso(venueId, vence.tipo, vence.paraFecha, db)
  await db.avisoDelPlan.updateMany({ where: { ...llave, estado: 'DESCARTADO' }, data: { estado: 'PENDIENTE', reclamadoEn: null } })
}

/**
 * La pasada del día, en dos fases (Codex b1d r2 #6): primero REGISTRA PENDIENTES, sin mandar, los VENCE_* de los negocios con un contrato
 * que termina cerca y los GRATIS_7D de quien pasó a Gratis hace 7 días; después los manda `reintentarAvisosPendientes` (con su tope por
 * pasada; lo que no alcance sale en el reintento de cada 5 min). Así un Resend lento no deja sin registrar a los que siguen. Repetirla el
 * mismo día no manda nada de más (la fila es única por negocio, tipo y `paraFecha`).
 * ponytail: `loQueVence` se pregunta dos veces por negocio (aquí y al volver a comprobar en `mandarAviso`); leer por lote si crece.
 */
export async function mandarAvisosDelDia(ahora: Date): Promise<{ enviados: number }> {
  // La ventana sobra a propósito: el día exacto lo decide `vencimientoDeHoy` con la cobertura continua de `planQueManda`.
  const ventana = { gte: new Date(ahora.getTime() - DIA_MS), lte: new Date(ahora.getTime() + 9 * DIA_MS) }
  await porLotes(
    despuesDe =>
      prisma.venue.findMany({
        where: {
          ...(despuesDe ? { id: { gt: despuesDe } } : {}),
          OR: [
            { contratosLocales: { some: { endedAt: null, endsAt: ventana } } },
            { hybridContracts: { some: { planId: { not: null }, endedAt: null, paidThrough: ventana } } },
          ],
        },
        select: { id: true, timezone: true },
        orderBy: { id: 'asc' },
        take: LOTE,
      }),
    v => v.id,
    async v => registrarAvisoDelDia(v.id, ahora, prisma, v.timezone),
  )

  // GRATIS_7D: un PASO_A_GRATIS de hace 7 a 9 días (unas pasadas perdidas no lo dejan fuera; la fila única evita repetirlo), si es el más
  // reciente del negocio: tras otro corte, el de ese otro lo da (Codex b1d r1 #4). También el descartado: ese día pudo estar comprando y no
  // terminar de pagar, y se quedaría sin los dos. Al mandarlo se vuelve a comprobar todo.
  // «Hoy» es la fecha de Ciudad de México: a la hora del job (9:20–20:20) es la misma en todas las zonas de México.
  const hoy = diaLocal(ahora, DEFAULT_TIMEZONE).getTime()
  await porLotes(
    despuesDe =>
      prisma.avisoDelPlan.findMany({
        where: {
          ...(despuesDe ? { id: { gt: despuesDe } } : {}),
          tipo: 'PASO_A_GRATIS',
          estado: { in: ['ENVIADO', 'DESCARTADO'] },
          paraFecha: { gte: new Date(hoy - 9 * DIA_MS), lte: new Date(hoy - 7 * DIA_MS) },
        },
        select: { id: true, venueId: true, paraFecha: true },
        orderBy: { id: 'asc' },
        take: LOTE,
      }),
    f => f.venueId,
    async f => {
      const otroCorte = await prisma.avisoDelPlan.findFirst({
        where: { venueId: f.venueId, tipo: 'PASO_A_GRATIS', paraFecha: { gt: f.paraFecha } },
        select: { id: true },
      })
      if (!otroCorte) await registrarAviso(f.venueId, 'GRATIS_7D', f.paraFecha)
    },
  )
  return { enviados: await reintentarAvisosPendientes(ahora) }
}
