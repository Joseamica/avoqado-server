import type { Prisma } from '@prisma/client'
import type { CronJob } from 'cron'
import logger from '../config/logger'
import { scheduleJob } from '../observability/jobContext'
import { logAction } from '../services/dashboard/activity-log.service'
import { conNegocio } from '../services/demo/candadoDemo'
import { cuentaDeMp } from '../services/dashboard/ligaDeUnSoloUso.service'
import {
  abrirCasosDeCobrosSinConfirmar,
  cerrarCobrosYaConfirmados,
  COBRO_CON_UN_NO,
  plazoDeRevision,
  SIN_NOTICIAS_MS,
} from '../services/moneyCases/cobrosDeLigaSinConfirmar'
import { loadCredentials } from '../services/mercado-pago/connection.service'
import { procesarPagoDeMercadoPago, type DesenlaceDePagoMp } from '../services/mercado-pago/payment-flow.service'
import { buscarPagoPorReferencia } from '../services/mercado-pago/payment.service'
import prisma from '../utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '../utils/retry'
import { utcTs } from '../utils/sqlDates'
import { DATABASE_JOB_SCHEDULES } from './jobSchedules'

/**
 * Cierre perdido de Mercado Pago (tarjeta D1, 12-nov): MP aprobó el cobro y no quedó venta.
 *
 * El aviso de MP (`handleIpn`) responde 200 aunque falle, y el mismo aviso repetido sale como `duplicate`, así que
 * nadie reintentaba. Este barrido retoma, cada 5 min:
 *   0. cobros que mandó el SERVIDOR (una liga o la página de cobro del negocio) y llevan 15 min sin venta (hz:57ef22f9:D4, hz:3e3883b6:D4).
 *      Si se perdió la respuesta, se le pregunta a MP por la referencia: con un pago, entra por el punto 1; si no lo hay, no contesta, o fue
 *      con Blumon (que no se puede consultar), no se deduce nada y, si es de una liga, sigue apartada. Lo que al final de la vuelta siga sin
 *      venta abre UN caso de dinero;
 *   1. eventos de pago en `error` (el cierre o la consulta a MP fallaron) o `pending` de más de 3 min (el proceso murió a
 *      la mitad);
 *   2. sesiones con número de pago de MP, sin `Payment`, no reembolsadas (`FAILED`) y sin evento abierto ni desenlace final
 *      de MP (`ignored`): el cierre optimista falló y el aviso nunca llegó, o el aviso de la aprobación ni siquiera se pudo
 *      guardar (Codex r1 #1). `CANCELLED` entra: una cancelación sólo local (SDK) no cancela el pago en MP (Codex r2 #1);
 *      cuando MP dice rechazado/cancelado/reembolsado el evento queda `ignored` y la sesión ya no se revisa.
 *      A cada una le abre su evento `barrido:<sessionId>` y entra por el punto 1.
 * Por cada pago vuelve a preguntarle a MP y, si está aprobado, corre el cierre (idempotente por `session.paymentId` y
 * `Payment.idempotencyKey = mpPaymentId`). Un cobro recuperado deja `ActivityLog` en la misma transacción que su venta.
 *
 * Tope VISIBLE sin migración: el contador vive en el propio evento (`errorMessage = "[barrido N/MAX] razón"`); al tope el
 * evento pasa a `abandonado` con `logger.error` y `ActivityLog`. Reabrirlo a mano = volver a ponerlo en `error`.
 */

const GRACIA_PENDIENTE_MS = 3 * 60_000
/** Una sesión se revisa como mucho cada 15 min (las de OXXO pueden seguir pendientes días); también da gracia al cierre en vuelo. */
const ESPACIADO_SESION_MS = 15 * 60_000
const VENTANA_MS = 30 * 24 * 60 * 60_000
/** ponytail: intervalo fijo (5 min × 72 ≈ 6 h); backoff si MP o un despliegue tardan más que eso. */
export const MAX_INTENTOS = 72
const LOTE = 25
/** Preguntas a MP a la vez (hasta 15 s cada una): 25 sin respuesta tardan ~75 s, lejos de los 5 min de la siguiente vuelta. */
const A_LA_VEZ = 5
const CONTADOR = /^\[barrido (\d+)\//

type CronHandle = Pick<CronJob, 'start' | 'stop'>

interface Dependencias {
  prisma: typeof prisma
  cron?: CronHandle
  now: () => Date
  retryEntry: typeof retry
  procesar: typeof procesarPagoDeMercadoPago
  cargarCredenciales: typeof loadCredentials
  buscarPago: typeof buscarPagoPorReferencia
  logAction: typeof logAction
}

const defaults: Dependencias = {
  prisma,
  now: () => new Date(),
  retryEntry: retry,
  procesar: procesarPagoDeMercadoPago,
  cargarCredenciales: loadCredentials,
  buscarPago: buscarPagoPorReferencia,
  logAction,
}

export interface ResultadoDelBarrido {
  encoladas: number
  pagos: number
  recuperados: number
  errores: number
  abandonados: number
}

const intentosDe = (errorMessage: string | null): number => Number(CONTADOR.exec(errorMessage ?? '')?.[1] ?? 0)

export class MercadoPagoCierrePerdidoJob {
  private readonly d: Dependencias
  private readonly cron: CronHandle
  private running = false

  constructor(overrides: Partial<Dependencias> = {}) {
    this.d = { ...defaults, ...overrides }
    this.cron =
      overrides.cron ??
      scheduleJob(
        'mercadopago-cierre-perdido',
        DATABASE_JOB_SCHEDULES.mercadoPagoCierrePerdido,
        () => {
          void this.runNow().catch(error => logger.error('[MP barrido] Falló la vuelta', { error }))
        },
        null,
        false,
        'America/Mexico_City',
      )
  }

  start(): void {
    this.cron.start()
    logger.info('Mercado Pago cierre-perdido sweeper started')
  }

  stop(): void {
    this.cron.stop()
  }

  async runNow(): Promise<ResultadoDelBarrido> {
    const r: ResultadoDelBarrido = { encoladas: 0, pagos: 0, recuperados: 0, errores: 0, abandonados: 0 }
    if (this.running) return r
    this.running = true
    try {
      const now = this.d.now()
      const desde = new Date(now.getTime() - VENTANA_MS)
      const opciones = (context: string) => ({ retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context })

      // Aparte: si esto falla, lo de siempre (puntos 1 y 2) corre igual.
      const enDuda = await this.cobrosSinVenta(now, opciones).catch(error => {
        logger.error('🚨 [MP barrido] Falló la revisión de cobros sin venta', { error })
        return []
      })

      // 2 → 1: sesiones con número de pago de MP, sin venta y sin desenlace final, sin ningún evento abierto de ese pago
      // (si lo hay, ya lo retoma el punto 1). Cada una se revisa como mucho cada 15 min: se le toca `updatedAt`.
      // 🔴 Los 30 días cuentan desde el último movimiento, no desde que se abrió el formulario: si no, un pago hecho en un formulario viejo
      // tendría una última vuelta, y una vuelta llena o tardada lo dejaría sin venta (hz:57ef22f9:D4).
      // Lectura de entrada: con reintento de conexión.
      const sinVenta = await this.d.retryEntry(
        () =>
          this.d.prisma.$queryRaw<Array<{ id: string; sessionId: string; mpPaymentId: string; mpUserId: string; status: string }>>`
            SELECT cs."id", cs."sessionId", cs."mpPaymentId", em."providerMerchantId" AS "mpUserId", cs."status"::text AS "status"
            FROM "CheckoutSession" cs
            JOIN "EcommerceMerchant" em ON em."id" = cs."ecommerceMerchantId"
            WHERE cs."paymentId" IS NULL
              AND cs."mpPaymentId" IS NOT NULL
              AND cs."status" <> 'FAILED'
              AND em."providerMerchantId" IS NOT NULL
              AND cs."updatedAt" >= ${utcTs(desde)}
              AND cs."updatedAt" < ${utcTs(new Date(now.getTime() - ESPACIADO_SESION_MS))}
              AND NOT EXISTS (
                SELECT 1 FROM "MercadoPagoWebhookEvent" e
                WHERE e."mpUserId" = em."providerMerchantId"
                  AND e."dataId" = cs."mpPaymentId"
                  AND e."processingStatus" IN ('error', 'pending', 'abandonado', 'ignored')
              )
            ORDER BY cs."updatedAt" ASC, cs."id" ASC
            LIMIT ${LOTE}`,
        opciones('mercadopago-cierre-perdido.sesiones'),
      )
      for (const s of sinVenta) {
        const evento = this.eventoDe(s, `sesión ${s.status} sin venta: la retoma el barrido`)
        const { mpUserId, dataId, requestId, processingStatus, errorMessage } = evento
        // Si ya existía (procesado: MP decía «pendiente»), se reabre con el contador en cero.
        await this.d.prisma.mercadoPagoWebhookEvent.upsert({
          where: { mpUserId_dataId_requestId: { mpUserId, dataId, requestId } },
          create: evento,
          update: { processingStatus, errorMessage },
        })
      }
      if (sinVenta.length > 0) {
        await this.d.prisma.checkoutSession.updateMany({ where: { id: { in: sinVenta.map(s => s.id) } }, data: { updatedAt: now } })
        r.encoladas = sinVenta.length
        logger.info('[MP barrido] Sesiones de MP sin venta por revisar', { sesiones: sinVenta.map(s => `${s.sessionId}:${s.status}`) })
      }

      // 1. Eventos de pago que no terminaron.
      const eventos = await this.d.retryEntry(
        () =>
          this.d.prisma.mercadoPagoWebhookEvent.findMany({
            where: {
              eventType: 'payment',
              createdAt: { gte: desde },
              OR: [
                { processingStatus: 'error' },
                { processingStatus: 'pending', createdAt: { lt: new Date(now.getTime() - GRACIA_PENDIENTE_MS) } },
              ],
            },
            select: { id: true, mpUserId: true, dataId: true, errorMessage: true },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: LOTE,
          }),
        opciones('mercadopago-cierre-perdido.eventos'),
      )

      // Varios avisos del mismo pago = una sola consulta a MP y un solo cierre.
      const grupos = new Map<string, typeof eventos>()
      for (const e of eventos) {
        const clave = `${e.mpUserId}|${e.dataId}`
        grupos.set(clave, [...(grupos.get(clave) ?? []), e])
      }

      // Comercio y credenciales UNA vez por vendedor en esta vuelta (Codex código r1 #2: era una búsqueda por pago).
      const vendedores = [...new Set(eventos.map(e => e.mpUserId))]
      const comercios =
        vendedores.length === 0
          ? []
          : await this.d.prisma.ecommerceMerchant.findMany({
              where: { providerMerchantId: { in: vendedores }, provider: { code: 'MERCADO_PAGO' } },
              select: { id: true, venueId: true, providerMerchantId: true },
              take: vendedores.length,
            })
      const comercioDe = new Map(comercios.map(c => [c.providerMerchantId, c]))
      const credenciales = new Map<string, ReturnType<typeof loadCredentials>>()
      const credencialesDe = (merchantId: string) => {
        if (!credenciales.has(merchantId)) credenciales.set(merchantId, this.d.cargarCredenciales(merchantId))
        return credenciales.get(merchantId)!
      }

      const resueltos: Array<{
        ids: string[]
        dataId: string
        venueId: string
        intentos: number
        desenlace: DesenlaceDePagoMp
        mpUserId: string
      }> = []
      for (const grupo of grupos.values()) {
        r.pagos += 1
        const { mpUserId, dataId } = grupo[0]
        const ids = grupo.map(e => e.id)
        const intentos = Math.max(...grupo.map(e => intentosDe(e.errorMessage))) + 1
        const comercio = comercioDe.get(mpUserId)
        try {
          if (!comercio) {
            await this.fallo(r, { ids, mpUserId, dataId, venueId: null, intentos, razon: `no merchant matches mpUserId ${mpUserId}` })
            continue
          }
          // candado demo, capa 3: el cierre corre con el negocio de su cobro en el contexto.
          const creds = await credencialesDe(comercio.id)
          const desenlace = await conNegocio(comercio.venueId, () =>
            this.d.procesar(comercio, dataId, { creds, auditoriaDeRecuperacion: { eventIds: ids, intentos } }),
          )
          if (desenlace.estado === 'error') {
            await this.fallo(r, { ids, mpUserId, dataId, venueId: comercio.venueId, intentos, razon: desenlace.detalle ?? desenlace.razon })
            continue
          }
          resueltos.push({ ids, dataId, venueId: comercio.venueId, intentos, desenlace, mpUserId })
        } catch (error) {
          await this.fallo(r, {
            ids,
            mpUserId,
            dataId,
            venueId: comercio?.venueId ?? null,
            intentos,
            razon: error instanceof Error ? error.message : String(error),
          })
        }
      }

      // La bitácora MERCADOPAGO_CHARGE_RECOVERED ya nació dentro de la transacción del cierre (venta y bitácora son todo o
      // nada, Codex código r2): aquí sólo se cierran los eventos.
      // Sesiones revisadas en esta vuelta: su próxima revisión por el punto 2 también espera 15 min (medido contra Postgres
      // real: una sesión cerrada por su propio evento volvía a entrar en la vuelta siguiente).
      const revisadas = resueltos.map(x => x.desenlace.checkoutSessionId).filter((id): id is string => !!id)
      if (revisadas.length > 0) {
        await this.d.prisma.checkoutSession
          .updateMany({ where: { id: { in: revisadas } }, data: { updatedAt: now } })
          .catch(error => logger.warn('[MP barrido] No se pudo espaciar la revisión de sesiones', { error }))
      }

      for (const x of resueltos) {
        if (x.desenlace.ventaCreada) {
          r.recuperados += 1
          logger.warn('[MP barrido] Cobro aprobado sin venta RECUPERADO', {
            venueId: x.venueId,
            mpPaymentId: x.dataId,
            checkoutSessionId: x.desenlace.checkoutSessionId,
            intentos: x.intentos,
          })
        }
        try {
          await this.d.prisma.mercadoPagoWebhookEvent.updateMany({
            where: { id: { in: x.ids } },
            data: { processingStatus: x.desenlace.estado, errorMessage: x.desenlace.estado === 'ignored' ? x.desenlace.detalle : null },
          })
        } catch (error) {
          // El evento sigue abierto: la próxima vuelta lo cierra sin repetir venta ni bitácora (el cierre es idempotente y su bitácora va con la venta).
          logger.error('[MP barrido] No se pudo marcar el evento; se reintenta', { eventIds: x.ids, error })
        }
      }

      await this.casosDeLasQueSiguenSinVenta(enDuda, now).catch(error =>
        logger.error('🚨 [MP barrido] No se pudieron abrir o cerrar los casos de cobros sin venta', { error }),
      )
      if (eventos.length > 0) logger.info('[MP barrido] Vuelta terminada', { ...r })
      return r
    } finally {
      this.running = false
    }
  }

  /** El evento propio de una sesión: con él, el punto 1 consulta ese pago y cuenta sus intentos. */
  private eventoDe(s: { sessionId: string; mpPaymentId: string; mpUserId: string }, errorMessage: string) {
    return {
      mpUserId: s.mpUserId,
      dataId: s.mpPaymentId,
      requestId: `barrido:${s.sessionId}`,
      eventType: 'payment',
      action: 'barrido.sesion_sin_venta',
      payload: { origen: 'barrido', sessionId: s.sessionId },
      processingStatus: 'error',
      errorMessage,
    }
  }

  /**
   * 🔴 Qué cobro debe tener un caso abierto: se venció su plazo y sigue sin venta y sin un «no» firme (en Blumon, PROCESSING). Sólo tienen
   * plazo los que manda el SERVIDOR: los de una liga y los de la página de cobro del negocio (`reclamarCobro`).
   */
  private debeTenerCaso(now: Date): Prisma.CheckoutSessionWhereInput {
    return { paymentId: null, status: { notIn: [...COBRO_CON_UN_NO] }, chargeReviewAt: { lt: now } }
  }

  /**
   * Los cobros que mandó el SERVIDOR anterior (también mientras conviven los dos al publicar) no traen fecha de revisión, y sin ella nadie los
   * buscaría. Con el mismo plazo que uno de hoy, y sólo los que llevan 2 min quietos: antes, el SERVIDOR anterior puede seguir cobrándolos.
   * 🔴 De más de 30 días, sólo el que aparta una liga vigente (`quienLaOcupa`): si no, nadie la podría pagar y nadie se enteraría.
   * ponytail: sobra cuando ya no quede ninguno sin fecha.
   */
  private async ponerFechaALosDeAntes(now: Date): Promise<void> {
    const deAntes = {
      paymentLinkId: { not: null },
      paymentId: null,
      chargeReviewAt: null,
      updatedAt: { lte: new Date(now.getTime() - 2 * 60_000) },
      AND: {
        OR: [
          { updatedAt: { gte: new Date(now.getTime() - VENTANA_MS) } },
          { paymentLink: { status: 'ACTIVE', isReusable: false, paymentCount: 0 } },
        ],
      },
    } satisfies Prisma.CheckoutSessionWhereInput
    await this.d.prisma.checkoutSession.updateMany({
      where: { ...deAntes, OR: [{ status: 'CHARGING' }, { status: 'COMPLETED', mpPaymentId: { not: null } }] },
      data: { chargeReviewAt: plazoDeRevision(null, now) },
    })
    await this.d.prisma.checkoutSession.updateMany({
      where: { ...deAntes, status: 'PENDING', mpPaymentId: { not: null } },
      data: { chargeReviewAt: new Date(now.getTime() + SIN_NOTICIAS_MS) },
    })
  }

  /** Punto 0. ponytail: se pregunta en cada vuelta mientras siga la duda, sin fecha límite; si algún día son cientos, espaciarlo. */
  private async cobrosSinVenta(now: Date, opciones: (context: string) => Parameters<typeof retry>[1]) {
    await this.d.retryEntry(() => this.ponerFechaALosDeAntes(now), opciones('mercadopago-cierre-perdido.ligasDeAntes'))
    const pendientes = await this.d.retryEntry(
      () =>
        this.d.prisma.checkoutSession.findMany({
          where: this.debeTenerCaso(now),
          select: {
            id: true,
            sessionId: true,
            amount: true,
            metadata: true,
            createdAt: true,
            completedAt: true,
            chargeReviewAt: true,
            mpPaymentId: true,
            ecommerceMerchantId: true,
            ecommerceMerchant: { select: { venueId: true, providerMerchantId: true, provider: { select: { code: true } } } },
            paymentLink: { select: { id: true, title: true, venueId: true } },
          },
          orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
          take: LOTE,
        }),
      opciones('mercadopago-cierre-perdido.enDuda'),
    )
    const sinRespuesta = pendientes.filter(s => !s.mpPaymentId) // con número, ya lo consulta el punto 1 o el 2
    for (let i = 0; i < sinRespuesta.length; i += A_LA_VEZ) {
      await Promise.all(sinRespuesta.slice(i, i + A_LA_VEZ).map(s => this.buscarSuPago(s)))
    }
    return pendientes
  }

  /**
   * Al final de la vuelta: la que sigue sin venta ni un «no» firme, por lo que sea, abre su caso y se va al final de la fila, para no
   * quitarles el turno a las demás.
   */
  private async casosDeLasQueSiguenSinVenta(
    pendientes: Awaited<ReturnType<MercadoPagoCierrePerdidoJob['cobrosSinVenta']>>,
    now: Date,
  ): Promise<void> {
    await cerrarCobrosYaConfirmados(this.d.prisma, now)
    if (pendientes.length === 0) return
    const where = { id: { in: pendientes.map(s => s.id) }, ...this.debeTenerCaso(now) }
    const siguen = new Set((await this.d.prisma.checkoutSession.findMany({ where, select: { id: true }, take: LOTE })).map(s => s.id))
    await abrirCasosDeCobrosSinConfirmar(
      this.d.prisma,
      pendientes.filter(s => siguen.has(s.id)),
      now,
    )
    // A la que se movió hace poco no se le toca: el punto 2 espera a que lleve 15 min quieta.
    await this.d.prisma.checkoutSession.updateMany({
      where: { ...where, updatedAt: { lt: new Date(now.getTime() - ESPACIADO_SESION_MS) } },
      data: { updatedAt: now },
    })
  }

  /** Sólo «sí hay un pago» prueba algo. «No hay», sin respuesta u otra cuenta de Mercado Pago: no se sabe. */
  private async buscarSuPago(s: {
    sessionId: string
    metadata: unknown
    ecommerceMerchantId: string
    ecommerceMerchant: { providerMerchantId: string | null; provider: { code: string } }
  }): Promise<void> {
    const mpUserId = s.ecommerceMerchant.providerMerchantId
    if (s.ecommerceMerchant.provider.code !== 'MERCADO_PAGO' || !mpUserId) return
    try {
      const creds = await this.d.cargarCredenciales(s.ecommerceMerchantId)
      if (!creds || cuentaDeMp(s.metadata) !== creds.mpUserId) return
      const pago = await this.d.buscarPago(creds.accessToken, s.sessionId)
      if (!pago) return
      // Si ya estaba en la fila, no se toca: su contador sigue.
      await this.d.prisma.mercadoPagoWebhookEvent.createMany({
        data: [
          this.eventoDe({ sessionId: s.sessionId, mpPaymentId: String(pago.id), mpUserId }, 'cobro sin respuesta: MP sí tiene el pago'),
        ],
        skipDuplicates: true,
      })
    } catch (error) {
      logger.warn('[MP barrido] No se pudo averiguar un cobro sin respuesta; se vuelve a preguntar', {
        sessionId: s.sessionId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private async fallo(
    r: ResultadoDelBarrido,
    f: { ids: string[]; mpUserId: string; dataId: string; venueId: string | null; intentos: number; razon: string },
  ): Promise<void> {
    r.errores += 1
    const abandonado = f.intentos >= MAX_INTENTOS
    await this.d.prisma.mercadoPagoWebhookEvent.updateMany({
      where: { id: { in: f.ids } },
      data: {
        processingStatus: abandonado ? 'abandonado' : 'error',
        errorMessage: `[barrido ${f.intentos}/${MAX_INTENTOS}] ${f.razon}`.slice(0, 1000),
      },
    })
    if (!abandonado) {
      logger.warn('[MP barrido] El cobro sigue sin cerrar; se reintenta en la próxima vuelta', { ...f })
      return
    }
    r.abandonados += 1
    logger.error('🚨 [MP barrido] Cobro de Mercado Pago ABANDONADO: alcanzó el tope de reintentos — requiere conciliación manual', {
      ...f,
      maxIntentos: MAX_INTENTOS,
    })
    await this.d.logAction({
      venueId: f.venueId,
      action: 'MERCADOPAGO_RECOVERY_ABANDONED',
      entity: 'MercadoPagoWebhookEvent',
      entityId: f.ids[0],
      data: { mpPaymentId: f.dataId, mpUserId: f.mpUserId, eventIds: f.ids, intentos: f.intentos, razon: f.razon },
    })
  }
}

export const mercadoPagoCierrePerdidoJob = new MercadoPagoCierrePerdidoJob()
