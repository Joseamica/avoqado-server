/**
 * Planes libres D2 (E11): el barrido de los 3 días. Cuando la gracia de un plan local ya pasó (nunca antes), termina sus contratos
 * vencidos y, si ningún otro plan cubre al negocio, lo deja en Gratis (también `Venue.planTier`, para las apps viejas) con su auditoría
 * y el aviso «Tu negocio pasó a Gratis» PENDIENTE, que guarda el plan que mandaba justo antes del corte (Codex b1d r2 #2, r3 #2). El
 * correo no lo manda el barrido: sale por el reintento del trabajo (Codex b1d r1 #2, un Resend lento no frena el corte de los demás). Lo
 * corre la pasada de 5 min del vigilante (D3).
 *
 * También atiende los INICIOS (Codex b1d r4 #3): un contrato futuro cuyo `startsAt` ya llegó y nadie ha procesado
 * (`inicioProcesadoEn` nulo) se marca y el tier se vuelve a escribir, en la misma transacción y bajo los mismos candados. Sin eso, un
 * prepago que empieza tras un hueco de más de 3 días dejaba `Venue.planTier` en Gratis todo su periodo. Un inicio nunca es una baja: la
 * baja (Gratis + auditoría + aviso) sólo sigue a un vencimiento terminado. Ola 7 (Codex b1d r7 #2): al procesar un inicio también se
 * registra el «vence» del día que le toque (un periodo que empieza y termina hoy no lo tendría de nadie más). Lo que falla o encuentra el candado ocupado queda pendiente.
 * Ola 11 (Codex b1d r11 #2): lo mismo con una lectura incompleta del plan de AHORA (una versión que no se leyó): no corta ni escribe el
 * tier. Ola 12 (r12 #2): la del plan que terminó sólo da el nombre del aviso; si no sale completa, el texto genérico y el corte sigue.
 *
 * Decisiones (contexto del bloque D, 1, 3, 4 y 5): una confirmación en curso tiene los candados (el barrido sale con CANDADO y vuelve en
 * la siguiente pasada); no recorta el equipo de un plan local (lo hace el vigilante 24 h después); «pasó a Gratis» = tras terminar lo
 * vencido, `planQueManda` dice NINGUNO (un Pro clásico o un híbrido vivo no pasan a Gratis).
 *
 * E7 (R13, R30, R36, R41, R43, R45, decisión 6): también cierra lo de la tarjeta. Un contrato v2 (`planId`, sin `endedAt`) cuyo último
 * periodo entregado terminó hace 3 días o más se corta, elegido por su periodo (aunque Stripe ya lo haya cancelado o no le quede ninguna
 * concesión). Antes del corte, FUERA de toda transacción y repitiendo igual tras una respuesta perdida: la compra de un apunte sin desenlace
 * espera si tiene su `PAY_INVOICE` anotado sin resultado (COBRANDO) y si no se cierra (`cerrarCompraDeApunte`); las facturas sin pagar de la
 * suscripción se anulan (`cerrarFacturasSinPagar`: una pagada se entrega y no se corta; un cobro en proceso espera, COBRO_EN_PROCESO) y la suscripción
 * se cancela sin cobrar nada más. Mientras se espera, una PRÓRROGA de 2 h con las funciones y el tope del plan que mandaba, que se renueva
 * en cada pasada y termina en el corte. La espera por la compra de un apunte tiene techo: pasado su plazo de pago + 1 h ya no se espera
 * (🚨 y un caso de dinero) y el negocio sigue el corte normal. Una factura pagada que no se puede entregar abre su caso de dinero y no se
 * corta (regla «Dinero: siempre hay un control»). En el corte: el contrato v2 queda con su `endedAt` y el apunte vivo (o FALLO de un ciclo
 * anterior) pasa a VENCIDO. El equipo NO se recorta aquí: lo hace el vigilante 24 h después, como con los locales (decisión 3 de D).
 * Con el interruptor apagado no hay contratos locales ni v2: la pasada es una lectura vacía.
 */
import { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { executeSeatReconciliation } from '@/services/dashboard/seatReconciliation.service'
import {
  conCandadoDeLaEntrega,
  quedaOtroCobro,
  reconcileHybridInvoice,
  vencerSuApunte,
} from '@/services/launchCampaigns/hybridDelivery.service'
import { recordedStripeWrite, suscripcionesDelIntento } from '@/services/launchCampaigns/hybridProvider'
import { cerrarCompraDeApunte, cerrarFacturasSinPagar } from '@/services/launchCampaigns/hybridProvision.service'
import { COMPRA_SIN_TERMINAR } from '@/services/launchCampaigns/launchCampaignEnums'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import { casoDeFacturaSinEntregar, CATEGORIA_FACTURA_SIN_ENTREGAR, llaveDeLaFactura } from '@/services/moneyCases/facturaPagadaSinEntregar'
import { fromStripeAmount } from '@/services/payments/providers/money'
import { stripe, STRIPE_DENTRO_DEL_CANDADO } from '@/services/stripe.service'
import { zonaValida } from '@/utils/datetime'
import prisma from '@/utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import { utcTs } from '@/utils/sqlDates'
import { diaLocal, registrarAvisoDelDia } from './avisosDelPlan.service'
import { COMPRA_TERMINADA } from './cobroAlVencer/tarjeta.service'
import {
  crearContratoLocal,
  finDeLasConcesiones,
  moverFinDelContratoLocal,
  sincronizarTierDelNegocio,
  terminarContratoLocal,
} from './contratoLocal.service'
import {
  GRACIA_DIAS,
  LecturaIncompletaError,
  masGracia,
  planQueManda,
  TIMEOUT_CON_ESPERA_DEL_CANDADO_MS,
  tomarCandadosDelPlan,
} from './planQueManda'

const DIA_MS = 86_400_000
const LOTE = 100
const PAGINAS_POR_PASADA = 20
/**
 * Contratos vencidos o con su inicio pendiente que se atienden por negocio en una vuelta.
 * ponytail: con más de 50 a la vez, la siguiente pasada atiende el resto y repite la auditoría y el aviso; hoy un negocio trae 1-3.
 */
const VENCIDOS_POR_NEGOCIO = 50
/** Decisión 6: la prórroga de la espera dura 2 h y se renueva cuando le queda menos de 1 h (la pasada corre cada 5 min). */
const PRORROGA_MS = 2 * 3_600_000
const RENOVAR_MS = 3_600_000
/** Apuntes del negocio que el corte deja VENCIDO; un negocio trae uno vivo y, a lo más, un FALLO de un ciclo anterior. */
const APUNTES_POR_NEGOCIO = 20

/**
 * Pasado el plazo de pago de la compra de un apunte (`paymentExpiresAt`, aceptada + 23 h) más esta hora (la vida de la llave de Stripe),
 * su cobro ya debió terminar: no se espera más.
 */
const MARGEN_DEL_PLAZO_MS = 3_600_000
/** Los días que la base le da a un caso de dinero (`MoneyAnomaly.dueAt`): los que Avoqado espera para cancelar lo que nadie entregó. */
const DIAS_DEL_CASO = 3
/** Caso de dinero: el cobro de la compra de un apunte sigue sin desenlace pasado su plazo, y el negocio se cortó. */
export const CATEGORIA_COBRO_SIN_DESENLACE = 'PLAN_COBRO_SIN_DESENLACE'

/** E7: por qué se espera en vez de cortar (sale en `pospuestos`, como CANDADO). */
type Espera = 'COBRANDO' | 'COBRO_EN_PROCESO'

export interface ResultadoDelBarrido {
  revisados: number
  aGratis: string[]
  /** Negocios en los que se procesó un inicio y no hubo baja (sólo se corrigió el tier). */
  inicios: string[]
  pospuestos: { venueId: string; motivo: 'CANDADO' | 'LECTURA_INCOMPLETA' | Espera }[]
}

/** El fin de sus concesiones ya pasó: una PRORROGA en su `endsAt`; los demás, `endsAt` + GRACIA_DIAS. */
const vencidos = (ahora: Date): Prisma.ContratoLocalWhereInput[] => [
  { tipo: 'PRORROGA', endsAt: { lte: ahora } },
  { tipo: { not: 'PRORROGA' }, endsAt: { lte: new Date(ahora.getTime() - GRACIA_DIAS * DIA_MS) } },
]

/**
 * Sin `endedAt` y: el fin de sus concesiones ya pasó o su inicio ya llegó y nadie lo ha procesado (índice parcial
 * `ContratoLocal_inicioPendiente_idx`).
 */
const pendientes = (ahora: Date): Prisma.ContratoLocalWhereInput => ({
  endedAt: null,
  OR: [...vencidos(ahora), { inicioProcesadoEn: null, startsAt: { lte: ahora } }],
})

type LeerPagina = (despuesDe: string | null) => Promise<{ venueId: string }[]>

/**
 * Todas las páginas de negocios con algo pendiente (hasta 20 por pasada): primero los de contratos locales y después (E7) los de un
 * contrato v2 vencido por su periodo, sin repetir uno ya visto. Un negocio que falla no detiene a los demás.
 */
export async function barrerVencidos(ahora: Date): Promise<ResultadoDelBarrido> {
  const r: ResultadoDelBarrido = { revisados: 0, aGratis: [], inicios: [], pospuestos: [] }
  const vistos = new Set<string>()
  await recorrer(r, ahora, vistos, 'barrido-planes-libres.groupBy', async despuesDe => {
    const where: Prisma.ContratoLocalWhereInput = { ...pendientes(ahora), ...(despuesDe ? { venueId: { gt: despuesDe } } : {}) }
    // Sin tipo esperado: con él, TypeScript no infiere los genéricos de `groupBy`.
    const grupos = await prisma.contratoLocal.groupBy({ by: ['venueId'], where, orderBy: { venueId: 'asc' }, take: LOTE })
    return grupos
  })
  // E7: elegidos por su periodo (el mismo vínculo del disparador `hybrid_grant_origin_guard`), no por sus concesiones ni por Stripe.
  // ponytail: recorre los contratos v2 sin `endedAt` de toda la plataforma (cada uno, un MAX por índice); un índice parcial si crecen.
  // Ola r12 (C, Codex r10 #3): un contrato v2 sólo existe en un negocio con la marca (la pone su escritor); sin ninguno, ni se buscan.
  const conMarca = await retry(() => prisma.venue.findFirst({ where: { conContratosNuevos: true }, select: { id: true } }), {
    retries: 2,
    initialDelay: 1500,
    shouldRetry: shouldRetryDbConnectionError,
    context: 'barrido-planes-libres.marca',
  })
  const corte = utcTs(new Date(ahora.getTime() - GRACIA_DIAS * DIA_MS))
  if (conMarca)
    await recorrer(
      r,
      ahora,
      vistos,
      'barrido-planes-libres.hibridos',
      despuesDe => prisma.$queryRaw<{ venueId: string }[]>`
      SELECT DISTINCT c."venueId" FROM "HybridContract" c
      WHERE c."planId" IS NOT NULL AND c."endedAt" IS NULL
        ${despuesDe ? Prisma.sql`AND c."venueId" > ${despuesDe}` : Prisma.empty}
        AND (SELECT MAX(p."endsAt") FROM "HybridPaymentPeriod" p
             WHERE p."venueId" = c."venueId" AND p."stripeSubscriptionId" = c."stripeSubscriptionId") <= ${corte}
      ORDER BY c."venueId"
      LIMIT ${LOTE}`,
    )
  if (r.aGratis.length || r.inicios.length || r.pospuestos.length) logger.info('Barrido de planes libres', r)
  return r
}

async function recorrer(r: ResultadoDelBarrido, ahora: Date, vistos: Set<string>, context: string, leer: LeerPagina): Promise<void> {
  let despuesDe: string | null = null
  for (let pagina = 1; ; pagina++) {
    const desde: string | null = despuesDe
    // Lectura de entrada con reintento (`.claude/rules/cron-jobs.md`): pura, segura de repetir.
    const grupos: { venueId: string }[] = await retry(() => leer(desde), {
      retries: 2,
      initialDelay: 1500,
      shouldRetry: shouldRetryDbConnectionError,
      context,
    })
    for (const { venueId } of grupos) {
      if (vistos.has(venueId)) continue
      vistos.add(venueId)
      r.revisados += 1
      try {
        const resultado = await barrerNegocio(venueId, ahora)
        if (resultado === 'A_GRATIS') r.aGratis.push(venueId)
        else if (resultado === 'INICIO') r.inicios.push(venueId)
        else if (resultado !== 'SIGUE') r.pospuestos.push({ venueId, motivo: resultado })
      } catch (error) {
        logger.error('Barrido de planes libres: negocio fallido (la siguiente pasada lo repite)', { venueId, error })
      }
    }
    if (grupos.length < LOTE) break
    if (pagina === PAGINAS_POR_PASADA) {
      logger.warn(`Barrido de planes libres: llegó al tope de ${PAGINAS_POR_PASADA} páginas; lo demás lo toma la siguiente pasada`, {
        revisados: r.revisados,
        context,
      })
      break
    }
    despuesDe = grupos[grupos.length - 1].venueId
  }
}

interface HibridoVencido {
  id: string
  purchaseId: string
  stripeSubscriptionId: string
  planId: string
  /** El fin de su último periodo entregado + GRACIA_DIAS: cuando termina lo que dan sus concesiones. */
  fin: Date
}

/**
 * E7: los contratos v2 sin `endedAt` del negocio cuyo último periodo (todos, también uno revertido: una disputa nunca adelanta el corte)
 * terminó hace GRACIA_DIAS o más. Uno sin ningún periodo no se elige (nunca se pagó: lo cierra su compra).
 */
async function hibridosVencidos(db: Prisma.TransactionClient, venueId: string, reloj: Date): Promise<HibridoVencido[]> {
  const contratos = await db.hybridContract.findMany({
    where: { venueId, planId: { not: null }, endedAt: null },
    select: { id: true, purchaseId: true, stripeSubscriptionId: true, planId: true },
    orderBy: { id: 'asc' },
    take: VENCIDOS_POR_NEGOCIO,
  })
  if (!contratos.length) return []
  const ultimos = await db.hybridPaymentPeriod.groupBy({
    by: ['stripeSubscriptionId'],
    where: { venueId, stripeSubscriptionId: { in: [...new Set(contratos.map(c => c.stripeSubscriptionId))] } },
    _max: { endsAt: true },
  })
  const ultimo = new Map(ultimos.map(u => [u.stripeSubscriptionId, u._max.endsAt]))
  return contratos.flatMap(c => {
    const termino = ultimo.get(c.stripeSubscriptionId)
    const fin = termino ? masGracia(termino) : null
    return fin && fin <= reloj ? [{ ...c, planId: c.planId as string, fin }] : []
  })
}

type LoDeLaTarjeta = { espera: Espera } | { entregado: true } | { cerrados: string[] }

/**
 * E7, antes del corte y FUERA de toda transacción (Stripe nunca bajo un candado de la base). Cada paso se salta si ya está hecho, así
 * que una respuesta perdida se repite igual en la siguiente pasada. Sólo en un negocio con algo vencido: uno que sólo trae un inicio no
 * toca Stripe. Devuelve los contratos v2 que ya se pueden cortar.
 */
async function cerrarLoDeLaTarjeta(venueId: string, reloj: Date): Promise<LoDeLaTarjeta> {
  const hibridos = await hibridosVencidos(prisma, venueId, reloj)
  if (!hibridos.length) {
    const local = await prisma.contratoLocal.findFirst({ where: { venueId, endedAt: null, OR: vencidos(reloj) }, select: { id: true } })
    if (!local) return { cerrados: [] }
  }
  // R43, R45: la compra de un apunte sin desenlace. Con su cobro anotado (`PAY_INVOICE`) y sin resultado sólo se lee: se espera. Cualquier
  // otra se cierra en el corte (pagada → se entrega y esta pasada no corta; con su cobro en proceso en Stripe → se espera). Seguimiento r6
  // (punto 3): un cobro con su resultado ya leído (`OBSERVED`: el rechazo del banco, o la factura que ya no estaba abierta) tuvo desenlace
  // y también se cierra; sin esto, una tarjeta rechazada que la dueña no pagó abría un caso de dinero falso.
  const compras = await prisma.hybridPurchase.findMany({
    where: { venueId, cobroAlVencerId: { not: null }, status: { notIn: COMPRA_TERMINADA } },
    select: { id: true, cobroAlVencerId: true, paymentExpiresAt: true },
    orderBy: { id: 'asc' },
    take: 10,
  })
  for (const compra of compras) {
    const cobro = await prisma.hybridBillingOperation.findUnique({
      where: { purchaseId_step: { purchaseId: compra.id, step: 'PAY_INVOICE' } },
      select: { status: true },
    })
    let espera: Espera | null = cobro && cobro.status !== 'OBSERVED' ? 'COBRANDO' : null
    if (!espera) {
      const cierre = await cerrarCompraDeApunte(venueId, compra.id, null, { venceSiDevuelta: true })
      if (cierre === 'ENTREGADA') return { entregado: true }
      if (cierre === 'EN_PROCESO') espera = 'COBRO_EN_PROCESO'
    }
    if (!espera) continue
    // Con techo: pasado su plazo ya no se espera (la prórroga dejaría el plan gratis para siempre); queda el caso y se corta.
    if (!compra.paymentExpiresAt || compra.paymentExpiresAt.getTime() + MARGEN_DEL_PLAZO_MS > reloj.getTime()) return { espera }
    await abrirCasoDelCobroSinDesenlace(venueId, compra.id, compra.cobroAlVencerId, compra.paymentExpiresAt, espera)
  }
  // R13, R30: las facturas sin pagar de cada suscripción se anulan y la suscripción se cancela sin cobrar nada más.
  const cerrados: string[] = []
  const hechas = new Set<string>()
  for (const h of hibridos) {
    if (!hechas.has(h.stripeSubscriptionId)) {
      hechas.add(h.stripeSubscriptionId)
      const cierre = await cerrarLaSuscripcion(venueId, h)
      if (cierre === 'EN_PROCESO') return { espera: 'COBRO_EN_PROCESO' }
      if (cierre === 'ENTREGADA') return { entregado: true }
    }
    cerrados.push(h.id)
  }
  return { cerrados }
}

/** La suscripción de un contrato v2 (lo que necesitan el cierre y el caso de dinero). */
export type SuscripcionDelContrato = Pick<HibridoVencido, 'id' | 'purchaseId' | 'stripeSubscriptionId'>

/**
 * R13, R30 (y E9: «Quitar tarjeta» en los 3 días lo reusa tal cual): las facturas sin pagar de la suscripción se anulan y la suscripción se
 * cancela sin cobrar nada más (`CANCELADA`). Una renovación cobrada a tiempo y sin entregar se entrega (antes de `endedAt`, que la dejaría
 * sin concesiones) y no se cancela (`ENTREGADA`); si no se puede entregar (no cuadra), se abre su caso de dinero y el error sigue: el log
 * solo no es un control. Con el cobro en proceso en Stripe, `EN_PROCESO`. Fuera de toda transacción; repetirlo no cancela dos veces.
 * `hasta` (hz:126035cb:D19, cancelar una función suelta sin cobrar): el fin de lo pagado que leyó quien llama. Un mes posterior ya entregado
 * también gana (`ENTREGADA`): sin él, el aviso de Stripe que se adelanta haría cancelar un mes pagado. El devuelto no: no cubre nada.
 */
export async function cerrarLaSuscripcion(
  venueId: string,
  h: SuscripcionDelContrato,
  hasta?: Date,
): Promise<'CANCELADA' | 'ENTREGADA' | 'EN_PROCESO'> {
  const periodos = await prisma.hybridPaymentPeriod.findMany({
    where: {
      venueId,
      stripeSubscriptionId: h.stripeSubscriptionId,
      ...(hasta ? { OR: [{ endsAt: { lte: hasta } }, { revertidoAt: { not: null } }] } : {}),
    },
    select: { stripeInvoiceId: true },
    // Los más nuevos, como la página de facturas de Stripe: cada pagada de esa página encuentra aquí su periodo.
    orderBy: [{ endsAt: 'desc' }, { id: 'desc' }],
    take: 100,
  })
  const facturas = await cerrarFacturasSinPagar(h.stripeSubscriptionId, new Set(periodos.map(p => p.stripeInvoiceId)))
  if (facturas === 'EN_PROCESO') return 'EN_PROCESO'
  if (typeof facturas === 'object') {
    try {
      await reconcileHybridInvoice(venueId, h.purchaseId, facturas.pagada)
    } catch (error) {
      // Ola r3 #2b: «no cuadra» abre el caso al momento; cualquier otra falla, pasada la misma espera (1 h desde que Stripe la cobró).
      const noCuadra = (error as { code?: string } | null)?.code === 'HYBRID_DELIVERY_UNVERIFIED'
      await abrirCasoDeFacturaSinEntregar(venueId, h, facturas.pagada, noCuadra ? 0 : MARGEN_DEL_PLAZO_MS).catch(casoError => {
        if (noCuadra) throw casoError
        logger.warn('Barrido: no se pudo revisar el caso de la renovación pagada; la siguiente pasada lo repite', {
          venueId,
          invoiceId: facturas.pagada,
          error: casoError,
        })
      })
      throw error
    }
    return 'ENTREGADA'
  }
  await cancelarAlCorte(h.purchaseId, h.stripeSubscriptionId)
  return 'CANCELADA'
}

/** 🚨 La compra de un apunte sigue sin desenlace pasado su plazo + 1 h: caso de dinero por el importe del apunte (una vez por compra). */
async function abrirCasoDelCobroSinDesenlace(
  venueId: string,
  purchaseId: string,
  apunteId: string | null,
  plazo: Date,
  espera: Espera,
): Promise<void> {
  const apunte = apunteId ? await prisma.cobroAlVencer.findUnique({ where: { id: apunteId }, select: { importeCents: true } }) : null
  logger.error('🚨 Barrido: el cobro del plan sigue sin desenlace pasado su plazo; se corta y queda un caso de dinero', {
    venueId,
    purchaseId,
    espera,
  })
  await abrirCasos(prisma, [
    {
      category: CATEGORIA_COBRO_SIN_DESENLACE,
      key: `prorroga-sin-fin:${purchaseId}`,
      venueId,
      amount: apunte ? new Prisma.Decimal(apunte.importeCents).div(100).toFixed(2) : null,
      expectedState: {
        texto: 'El cobro del plan termina (cobrado o cerrado) antes de su plazo',
        compra: purchaseId,
        plazo: plazo.toISOString(),
      },
      observedState: {
        texto:
          'El cobro del plan seguía sin desenlace pasado su plazo y el negocio pasó a Gratis. Revisa en Stripe si se cobró: si sí y no recibió su plan, devuélvelo o dale una cortesía',
        espera,
        apunte: apunteId,
      },
    },
  ])
}

/**
 * Una factura pagada que nunca se entregó: caso de dinero por lo pagado (una vez por factura). Con `espera` (ola r3 #2b: otra falla que no
 * es «no cuadra»), sólo si Stripe la sigue dando por pagada desde hace más que esa espera.
 */
export async function abrirCasoDeFacturaSinEntregar(
  venueId: string,
  h: Omit<SuscripcionDelContrato, 'id'> & { id?: string },
  invoiceId: string,
  espera = 0,
): Promise<void> {
  if (await tuvoPeriodo(invoiceId)) return
  const factura = await stripe.invoices.retrieve(invoiceId, {}, STRIPE_DENTRO_DEL_CANDADO).catch(() => null)
  const pagadaEn = factura?.status_transitions?.paid_at
  if (espera && (factura?.status !== 'paid' || !pagadaEn || pagadaEn * 1000 + espera > Date.now())) return
  await abrirCasos(prisma, [
    casoDeFacturaSinEntregar(
      { venueId, ...(h.id ? { contrato: h.id } : { compra: h.purchaseId }), suscripcion: h.stripeSubscriptionId, factura: invoiceId },
      factura && fromStripeAmount(factura.amount_paid),
    ),
  ])
}

/**
 * La compra que, pagada y sin entregar, deja su caso y termina sola. La de un plan v2: va solo en su compra y se reconoce por su línea (ola
 * r3 #2a: los contratos pueden no haberse guardado). Y hz:e5b93316:D6: la que reemplaza algo que ya pagaba (pasar a Gratis conservando
 * funciones): pudo quedarse sin lo de antes y sin lo nuevo. Las demás de campaña, como siempre.
 */
const cambiaDePlan = async (quote: Prisma.JsonValue) =>
  !!(quote as { replaces?: string[] } | null)?.replaces?.length ||
  (await import('@/services/launchCampaigns/hybridLifecycle.service')).llevaPlanNuevo(quote)

/**
 * Codex b1e r1 #4: la PRIMERA factura de una compra de un plan v2 (todavía sin entregar: no COMPLETED) que Stripe cobró y que, pasado su
 * plazo de pago + 1 h, sigue sin entregarse abre el mismo caso de dinero que una renovación pagada sin entregar (misma categoría y llave
 * por factura: uno solo por factura). Lo llama el conciliador de compras cuando su reintento falla; antes del plazo, sin la factura
 * pagada, con el caso ya abierto o en una compra de campaña v1 (contratos sin `planId`) no abre nada. Las renovaciones las cubre el corte
 * y, la de una compra ya entregada, {@link abrirCasoDeRenovacionSinEntregar}.
 */
export async function abrirCasoDeCompraPagadaSinEntregar(venueId: string, purchaseId: string, problema: string): Promise<void> {
  const compra = await prisma.hybridPurchase.findUnique({
    where: { id: purchaseId, venueId },
    select: {
      status: true,
      initialInvoiceId: true,
      stripeSubscriptionId: true,
      stripeCustomerId: true,
      paymentExpiresAt: true,
      quote: true,
    },
  })
  if (compra?.status === 'COMPLETED') {
    // Ola r9 (B, Codex r7 #2): lo decide su contrato v2 (sin uno, no lee Stripe), no el interruptor.
    if (compra.stripeSubscriptionId) await abrirCasoDeRenovacionSinEntregar(venueId, purchaseId, compra.stripeSubscriptionId)
    return
  }
  if (!compra?.paymentExpiresAt) return
  if (compra.paymentExpiresAt.getTime() + MARGEN_DEL_PLAZO_MS > Date.now()) return
  if (!(await cambiaDePlan(compra.quote))) return
  // Ola r3 #2a: si la entrega nunca guardó su factura, se lee de la suscripción que anotó el paso de Stripe.
  const { initialInvoiceId, stripeSubscriptionId, stripeCustomerId } = compra
  const { factura: invoiceId, suscripcion } = initialInvoiceId
    ? { factura: initialInvoiceId, suscripcion: stripeSubscriptionId }
    : await primeraFacturaSinGuardar(purchaseId, stripeSubscriptionId, stripeCustomerId)
  if (!invoiceId) return
  if (await tuvoPeriodo(invoiceId)) return
  const key = llaveDeLaFactura(invoiceId)
  if (
    await prisma.moneyAnomaly.findFirst({ where: { stripeEventId: key, category: CATEGORIA_FACTURA_SIN_ENTREGAR }, select: { id: true } })
  )
    return
  const factura = await stripe.invoices.retrieve(invoiceId, {}, STRIPE_DENTRO_DEL_CANDADO)
  if (factura.status !== 'paid') return
  logger.error('🚨 La primera factura pagada de un plan no se pudo entregar pasado su plazo; queda un caso de dinero', {
    venueId,
    purchaseId,
    problema,
  })
  await abrirCasos(prisma, [
    casoDeFacturaSinEntregar(
      { venueId, compra: purchaseId, suscripcion, factura: invoiceId, problema },
      fromStripeAmount(factura.amount_paid),
    ),
  ])
}

/**
 * B4 P6: la salida de la compra de un plan nuevo que no se pudo entregar. Pasado su plazo de pago + 1 h (el mismo con que se abre su caso)
 * termina si su suscripción ya terminó en Stripe; 3 días después, aunque siga viva: Avoqado la cancela, y así nunca se le cobra otro mes de
 * algo que no recibió. No mira importes: el dinero de cada factura pagada lo cuida su caso, que cierra una persona. Sin esto se quedaba
 * abierta para siempre y ella no podía volver a contratar. La llama el conciliador, después de intentar entregarla. Si no toca, no escribe
 * nada.
 */
export async function terminarCompraSinEntregar(venueId: string, purchaseId: string): Promise<void> {
  const { cerrarIntentoEnLaBase } = await import('@/services/launchCampaigns/hybridLifecycle.service')
  const plazo = Date.now() - MARGEN_DEL_PLAZO_MS
  const laQueToca = async () => {
    const compra = await prisma.hybridPurchase.findFirst({
      where: { id: purchaseId, venueId, status: { in: COMPRA_SIN_TERMINAR }, paymentExpiresAt: { lte: new Date(plazo) } },
      select: { quote: true, stripeSubscriptionId: true, stripeCustomerId: true, paymentExpiresAt: true, cobroAlVencerId: true },
    })
    return compra && (await cambiaDePlan(compra.quote)) ? compra : null
  }
  if (!(await laQueToca())) return
  await conCandadoDeLaEntrega(purchaseId, async assertLive => {
    // Otra vez, ya con el candado: la entrega pudo terminarla mientras tanto.
    const compra = await laQueToca()
    if (!compra?.paymentExpiresAt) return
    const { suscripcion, terminada } = await primeraFacturaSinGuardar(purchaseId, compra.stripeSubscriptionId, compra.stripeCustomerId)
    if (!suscripcion || (!terminada && compra.paymentExpiresAt.getTime() > plazo - DIAS_DEL_CASO * DIA_MS)) return
    // 🔴 Antes de cancelar: a una renovación que sí se entregó y todavía da plan no se le toca.
    if (await quedaOtroCobro(venueId, purchaseId, suscripcion)) return
    await assertLive()
    if (!terminada) await cancelarAlCorte(purchaseId, suscripcion, 'CANCEL_UNDELIVERED')
    // Ligada: un aviso que llegue después (una devolución que falla, una disputa que se gana) encuentra su compra y abre su caso.
    await prisma.hybridPurchase.updateMany({
      where: { id: purchaseId, venueId, stripeSubscriptionId: null },
      data: { stripeSubscriptionId: suscripcion },
    })
    await executeSeatReconciliation(venueId)
    await cerrarIntentoEnLaBase(
      venueId,
      purchaseId,
      null,
      false,
      { providerClosed: true, sinNadaEnStripe: false, devuelta: false },
      vencerSuApunte(venueId, purchaseId, compra.cobroAlVencerId, undefined, 'COMPRA_SIN_ENTREGAR'),
    )
  })
}

/**
 * Ola r8 (A, Codex b1e r6 #1): la renovación que Stripe cobró de una compra YA entregada (COMPLETED) y que la entrega no puede entregar
 * (su contrato v2 ya terminó: p. ej. otro plan lo reemplazó en esa ventana, con el aviso de Stripe perdido) abre el mismo caso que el
 * corte (misma categoría y llave por factura), pasada 1 h desde que Stripe la cobró. Lo pide el conciliador de compras cuando su
 * reintento falla; la factura es la última de la suscripción, la que intentó entregar. Una ya entregada, sin pagar o con el caso ya
 * abierto no abre nada.
 */
async function abrirCasoDeRenovacionSinEntregar(venueId: string, purchaseId: string, suscripcion: string): Promise<void> {
  const contrato = await prisma.hybridContract.findFirst({
    where: { purchaseId, venueId, planId: { not: null } },
    select: { id: true },
    orderBy: { id: 'asc' },
  })
  if (!contrato) return
  const leida = (await stripe.subscriptions.retrieve(suscripcion, {}, STRIPE_DENTRO_DEL_CANDADO)).latest_invoice
  const invoiceId = typeof leida === 'string' ? leida : leida?.id
  if (!invoiceId) return
  const key = llaveDeLaFactura(invoiceId)
  if (
    await prisma.moneyAnomaly.findFirst({ where: { stripeEventId: key, category: CATEGORIA_FACTURA_SIN_ENTREGAR }, select: { id: true } })
  )
    return
  await abrirCasoDeFacturaSinEntregar(
    venueId,
    { id: contrato.id, purchaseId, stripeSubscriptionId: suscripcion },
    invoiceId,
    MARGEN_DEL_PLAZO_MS,
  )
}

/** B4 P6: con periodo, la entrega ya vio esta factura y la juzgó (`llaveDelCaso`): aquí sólo se avisa de las que nunca vio. */
const tuvoPeriodo = async (invoiceId: string) =>
  !!(await prisma.hybridPaymentPeriod.findUnique({ where: { stripeInvoiceId: invoiceId }, select: { id: true } }))

/**
 * Ola r3 #2a: la factura de una compra cuya entrega no la guardó: la última de la suscripción ligada o la que anotó su paso de Stripe. B4
 * P6: si Stripe la creó y Avoqado no la reconoció, el paso quedó sin su id: se busca en Stripe la que trae el id de esta compra. Contesta
 * también la suscripción (quien atienda el caso tiene que cancelarla) y si ya terminó en Stripe.
 */
async function primeraFacturaSinGuardar(purchaseId: string, ligada: string | null, cliente: string | null) {
  const paso = ligada
    ? null
    : await prisma.hybridBillingOperation.findUnique({
        where: { purchaseId_step: { purchaseId, step: 'SUBSCRIPTION' } },
        select: { providerId: true },
      })
  const suscripcion = ligada ?? paso?.providerId ?? (paso && cliente ? (await suscripcionesDelIntento(cliente, purchaseId))[0] : null)
  if (!suscripcion) return { factura: null, suscripcion: null, terminada: false }
  const leida = await stripe.subscriptions.retrieve(suscripcion, {}, STRIPE_DENTRO_DEL_CANDADO)
  if (leida.metadata?.hybridPurchaseId && leida.metadata.hybridPurchaseId !== purchaseId)
    return { factura: null, suscripcion: null, terminada: false }
  const factura = leida.latest_invoice
  const terminada = ['canceled', 'incomplete_expired'].includes(leida.status)
  return { factura: typeof factura === 'string' ? factura : (factura?.id ?? null), suscripcion, terminada }
}

/**
 * Cancela la suscripción sin facturar ni prorratear, una sola vez: anotada en el diario de pasos, con la llave del paso. Ya cancelada
 * (el «Quitar tarjeta» de los 3 días, o la cobranza de Stripe), el corte la lee y no vuelve a llamar a Stripe. La de una compra que no se
 * entregó lleva su propio paso: el del corte dice otra cosa a sus lectores.
 */
export async function cancelarAlCorte(
  purchaseId: string,
  subscriptionId: string,
  paso: 'CANCEL_AT_CUT' | 'CANCEL_UNDELIVERED' = 'CANCEL_AT_CUT',
): Promise<void> {
  await recordedStripeWrite(
    purchaseId,
    paso,
    { subscriptionId },
    async (saved, idempotencyKey) => {
      const cancelada = await stripe.subscriptions.cancel(
        saved.subscriptionId,
        { invoice_now: false, prorate: false },
        { ...STRIPE_DENTRO_DEL_CANDADO, idempotencyKey },
      )
      if (cancelada.status !== 'canceled') throw new Error('Stripe no confirmó la cancelación de la suscripción')
      return cancelada
    },
    async () => {
      const actual = await stripe.subscriptions.retrieve(subscriptionId, {}, STRIPE_DENTRO_DEL_CANDADO)
      return ['canceled', 'incomplete_expired'].includes(actual.status) ? actual : null
    },
    true,
  )
}

/**
 * Decisión 6: mientras se espera, una PRÓRROGA de 2 h que copia las funciones y el tope del plan que mandaba antes del corte, bajo los
 * candados del plan. Una viva se renueva cuando le queda menos de 1 h; no se crea si otro plan cubre al negocio. No es cobertura
 * (`finDeCobertura` la ignora): el cobro al vencer no cobra por ella. La termina el corte.
 */
async function esperarConProrroga(venueId: string, ahora: Date, motivo: Espera): Promise<Espera | 'CANDADO'> {
  return prisma.$transaction(
    async tx => {
      if (!(await tomarCandadosDelPlan(tx, venueId, { esperar: false }))) return 'CANDADO' as const
      const reloj = new Date(Math.max(ahora.getTime(), Date.now()))
      const hasta = new Date(reloj.getTime() + PRORROGA_MS)
      const viva = await tx.contratoLocal.findFirst({
        where: { venueId, tipo: 'PRORROGA', endedAt: null },
        orderBy: { endsAt: 'desc' },
        select: { id: true, endsAt: true, revision: true },
      })
      if (viva) {
        if (viva.endsAt.getTime() - reloj.getTime() < RENOVAR_MS) await moverFinDelContratoLocal(tx, viva.id, hasta, viva.revision)
        return motivo
      }
      if ((await planQueManda(venueId, reloj, tx)).fuente !== 'NINGUNO') return motivo
      const locales = await tx.contratoLocal.findMany({
        where: { venueId, endedAt: null, OR: vencidos(reloj) },
        select: { tipo: true, endsAt: true },
        take: VENCIDOS_POR_NEGOCIO,
      })
      const fines = [...locales.map(finDeLasConcesiones), ...(await hibridosVencidos(tx, venueId, reloj)).map(h => h.fin)]
      if (!fines.length) return motivo
      const fin = Math.max(...fines.map(f => f.getTime()))
      const origen = await planQueManda(venueId, new Date(fin - 1), tx)
      if ((origen.fuente !== 'LOCAL' && origen.fuente !== 'HIBRIDO') || !origen.contratoId) return motivo
      const contrato =
        origen.fuente === 'LOCAL'
          ? await tx.contratoLocal.findUnique({ where: { id: origen.contratoId }, select: { ofertaNumero: true } })
          : await tx.hybridContract.findUnique({ where: { id: origen.contratoId }, select: { ofertaNumero: true } })
      // Un v2 siempre nace con su número de oferta; sin él no hay qué copiar y el negocio espera sin prórroga.
      if (contrato?.ofertaNumero == null) return motivo
      await crearContratoLocal(tx, {
        venueId,
        tipo: 'PRORROGA',
        prorrogaDe: origen.contratoId,
        planId: origen.planId,
        ofertaNumero: contrato.ofertaNumero,
        featureCodes: origen.featureCodes ?? [],
        seatCap: origen.seatCap,
        startsAt: reloj,
        endsAt: hasta,
      })
      return motivo
    },
    { timeout: TIMEOUT_CON_ESPERA_DEL_CANDADO_MS },
  )
}

/**
 * UN negocio. Primero (E7) lo de la tarjeta, fuera de toda transacción ({@link cerrarLoDeLaTarjeta}); si hay que esperar, la prórroga
 * ({@link esperarConProrroga}). Después, en una transacción con los candados del plan sin esperar: termina sus contratos vencidos en el
 * fin de sus concesiones, corta los v2 ya cerrados en Stripe en el fin de su gracia, termina la prórroga viva en este momento, marca sus
 * inicios pendientes y escribe el tier UNA vez; si hubo un corte y después no manda ningún plan, lo deja en Gratis con su auditoría, deja
 * VENCIDO el apunte vivo y registra el aviso PENDIENTE (el correo lo manda el reintento; el equipo lo recorta el vigilante 24 h después).
 * Un solo reloj bajo el candado, el de este momento (o `ahora`, si va adelante), elige lo pendiente y decide «qué manda ahora»: la pasada
 * pudo empezar minutos antes, un plan que empezó mientras tanto ya cubre al negocio (Codex b1d r1 #1), y otro contrato pegado que venció
 * mientras tanto se cierra en esta misma vuelta, con una sola auditoría y su `fin` (r2 #4).
 */
export async function barrerNegocio(
  venueId: string,
  ahora: Date,
): Promise<'A_GRATIS' | 'INICIO' | 'SIGUE' | 'CANDADO' | 'LECTURA_INCOMPLETA' | Espera> {
  try {
    const tarjeta = await cerrarLoDeLaTarjeta(venueId, new Date(Math.max(ahora.getTime(), Date.now())))
    if ('espera' in tarjeta) return await esperarConProrroga(venueId, ahora, tarjeta.espera)
    if ('entregado' in tarjeta) return 'SIGUE'
    const { cerrados } = tarjeta
    return await prisma.$transaction(
      async tx => {
        if (!(await tomarCandadosDelPlan(tx, venueId, { esperar: false }))) return 'CANDADO' as const
        const reloj = new Date(Math.max(ahora.getTime(), Date.now()))
        // Otra vez bajo el candado: otro barrido o una confirmación pudo cambiarlos desde la lectura de la pasada.
        const filas = await tx.contratoLocal.findMany({
          where: { venueId, ...pendientes(reloj) },
          select: { id: true, tipo: true, planId: true, startsAt: true, endsAt: true, inicioProcesadoEn: true },
          orderBy: [{ endsAt: 'asc' }, { id: 'asc' }],
          take: VENCIDOS_POR_NEGOCIO,
        })
        // Los v2 que siguen vencidos (una renovación entregada mientras tanto los saca). Uno que venció después de cerrar lo de la tarjeta
        // sigue vivo en Stripe: no se corta nada (sería «Pasó a Gratis» con un cobro posible); la siguiente pasada lo cierra y corta todo.
        const hibridos = await hibridosVencidos(tx, venueId, reloj)
        if (hibridos.some(h => !cerrados.includes(h.id))) return 'LECTURA_INCOMPLETA' as const
        if (!filas.length && !hibridos.length) return 'SIGUE' as const
        const contratos = filas.filter(c => finDeLasConcesiones(c) <= reloj)
        const inicios = filas.filter(c => c.inicioProcesadoEn === null && c.startsAt <= reloj).map(c => c.id)
        const corta = contratos.length > 0 || hibridos.length > 0
        // R43: una compra de un apunte aceptada entre la pasada y el candado no se corta: la siguiente pasada la atiende. Una pasada de su
        // plazo + 1 h ya no detiene el corte (tiene su caso de dinero).
        if (
          corta &&
          (await tx.hybridPurchase.findFirst({
            where: {
              venueId,
              cobroAlVencerId: { not: null },
              status: { notIn: COMPRA_TERMINADA },
              OR: [{ paymentExpiresAt: null }, { paymentExpiresAt: { gt: new Date(reloj.getTime() - MARGEN_DEL_PLAZO_MS) } }],
            },
            select: { id: true },
          }))
        )
          return 'COBRANDO' as const
        // Decisión 6: la prórroga de una espera ya resuelta termina en el corte, en este momento.
        const prorroga = corta
          ? await tx.contratoLocal.findFirst({
              where: { venueId, tipo: 'PRORROGA', endedAt: null, endsAt: { gt: reloj } },
              select: { id: true, planId: true },
            })
          : null
        const cortes = [
          ...contratos.map(c => ({ cuando: finDeLasConcesiones(c), planId: c.planId })),
          ...(prorroga ? [{ cuando: reloj, planId: prorroga.planId }] : []),
          ...hibridos.map(h => ({ cuando: h.fin, planId: h.planId })),
        ]
        let fin = new Date(0)
        let planId: string | null = null
        if (cortes.length) {
          let delUltimo: string | null = null
          for (const c of cortes) {
            if (c.cuando >= fin) {
              fin = c.cuando
              delUltimo = c.planId
            }
          }
          // El plan del aviso: el que MANDABA justo antes del corte, con la regla de rango de `planQueManda` (con dos que terminan juntos,
          // el de rango más alto; Codex b1d r3 #2). Se pregunta ANTES de terminarlos. Si no mandaba uno de estos contratos (no debería), el
          // del contrato que termina en `fin`; con varios, el último en este orden. Ola 12 (Codex b1d r12 #2): es sólo el NOMBRE del correo
          // y de la auditoría; si esa lectura (histórica) no sale completa, el texto genérico («Tu plan terminó», `planId` null) y el corte
          // sigue. Lo que decide, la cobertura de ahora (`cubierto` y el tier), sigue estricto.
          const mandaba = await planQueManda(venueId, new Date(fin.getTime() - 1), tx).catch(error => {
            if (!(error instanceof LecturaIncompletaError)) throw error
            logger.warn('Barrido de planes libres: no se pudo leer el plan que terminó; el aviso sale con el texto genérico', { venueId })
            return null
          })
          planId = !mandaba ? null : mandaba.fuente === 'LOCAL' || mandaba.fuente === 'HIBRIDO' ? mandaba.planId : delUltimo
          for (const c of contratos) await terminarContratoLocal(tx, c.id, finDeLasConcesiones(c), null, { sinTier: true })
          if (prorroga) await terminarContratoLocal(tx, prorroga.id, reloj, null, { sinTier: true })
          for (const h of hibridos) {
            const cortado = await tx.hybridContract.updateMany({ where: { id: h.id, venueId, endedAt: null }, data: { endedAt: h.fin } })
            if (cortado.count)
              await writeLegacyActivityAuditTx(tx, {
                action: 'HYBRID_ACCESS_ENDED',
                entity: 'HybridPurchase',
                entityId: h.purchaseId,
                venueId,
                staffId: null,
                data: { contratoId: h.id, subscriptionId: h.stripeSubscriptionId, fin: h.fin.toISOString() },
              })
          }
        }
        if (inicios.length)
          await tx.contratoLocal.updateMany({ where: { id: { in: inicios }, inicioProcesadoEn: null }, data: { inicioProcesadoEn: reloj } })
        const cubierto = (await planQueManda(venueId, reloj, tx)).fuente !== 'NINGUNO'
        await sincronizarTierDelNegocio(tx, venueId, reloj)
        // Ola 7 (Codex b1d r7 #2): un periodo que empieza hoy pudo terminar hoy o mañana (un prepago de 21:00 a 23:00) y nadie registró su
        // «vence»: quien lo creó lo vio futuro y la pasada del día ya corrió. Se registra aquí, en esta transacción y con este reloj.
        if (inicios.length) await registrarAvisoDelDia(venueId, reloj, tx)
        // Una corrección del tier por un inicio nunca es una baja: sin un corte no hay auditoría ni aviso.
        if (!cortes.length || cubierto) return inicios.length ? ('INICIO' as const) : ('SIGUE' as const)
        await writeLegacyActivityAuditTx(tx, {
          action: 'PLAN_PASO_A_GRATIS',
          entity: 'Venue',
          entityId: venueId,
          venueId,
          staffId: null,
          data: {
            contratos: [...contratos.map(c => c.id), ...(prorroga ? [prorroga.id] : [])],
            ...(hibridos.length ? { hibridos: hibridos.map(h => h.id) } : {}),
            fin: fin.toISOString(),
            // `planId` null: no se pudo leer el plan que terminó (ola 12), el aviso dice «Tu plan».
            planId,
          },
        })
        // R36, R45: el apunte vivo (y un FALLO de un ciclo anterior) ya no tiene qué cobrar.
        const apuntes = await tx.cobroAlVencer.findMany({
          where: { venueId, estado: { in: ['PENDIENTE', 'COBRANDO', 'REVISAR', 'FALLO'] } },
          select: { id: true, estado: true, revision: true },
          take: APUNTES_POR_NEGOCIO,
        })
        for (const a of apuntes) {
          const vencido = await tx.cobroAlVencer.updateMany({
            where: { id: a.id, venueId, revision: a.revision },
            data: { estado: 'VENCIDO', revision: { increment: 1 } },
          })
          if (vencido.count)
            await writeLegacyActivityAuditTx(tx, {
              action: 'COBRO_AL_VENCER_VENCIDO',
              entity: 'CobroAlVencer',
              entityId: a.id,
              venueId,
              staffId: null,
              data: { motivo: 'CORTE', antes: a.estado },
            })
        }
        // El aviso se registra PENDIENTE con el corte y el plan que terminó en él; lo manda el reintento del trabajo.
        const negocio = await tx.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
        const paraFecha = diaLocal(fin, zonaValida(negocio?.timezone))
        await tx.avisoDelPlan.createMany({ data: [{ venueId, tipo: 'PASO_A_GRATIS', paraFecha, planId }], skipDuplicates: true })
        return 'A_GRATIS' as const
      },
      { timeout: TIMEOUT_CON_ESPERA_DEL_CANDADO_MS },
    )
  } catch (error) {
    // Ola 11: una lectura incompleta del plan deshace la vuelta entera (nada cortado ni escrito: la prórroga y el corte van cada uno en
    // su transacción); la siguiente pasada la repite. Lo de Stripe que ya se hizo se salta solo en ella (cada paso anotado).
    if (!(error instanceof LecturaIncompletaError)) throw error
    logger.warn('Barrido de planes libres: lectura incompleta del plan; el negocio queda para la siguiente pasada', { venueId })
    return 'LECTURA_INCOMPLETA'
  }
}
