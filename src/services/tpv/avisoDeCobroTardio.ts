/**
 * «Apareció el cobro de una venta que dabas por no cobrada» — el aviso AL CAJERO (plan 18-sep, Task 7).
 *
 * 🔴 El hueco que cierra: el tratamiento de la aprobación tardía ya detectaba este caso, pero lo único que hacía
 * era `sendOpsAlert`, o sea un correo a operaciones. La persona que puede cobrar de nuevo por error —el cajero que
 * declaró— no se enteraba de nada. El mockup que aprobó el founder dibuja exactamente esta pantalla.
 *
 * Va dirigido a QUIEN DECLARÓ, no al venue entero: es su declaración la que el dinero acaba de contradecir, y es
 * quien tiene al cliente enfrente.
 *
 * 🔴 Decisión de compatibilidad, no de estilo: NO se agrega un valor a `NotificationType`. El decoder estricto de
 * iOS tira el arreglo ENTERO al toparse un tipo desconocido (la lección de los conteos cancelados, 7-sep), así que
 * estrenar uno dejaría sin buzón a las apps ya publicadas. Se reusa `PAYMENT_RECEIVED`, que además es literal: un
 * pago entró.
 */
import { NotificationPriority, NotificationType, OrgRole, Prisma, StaffRole } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { utcTs } from '../../utils/sqlDates'
import logger from '../../config/logger'
import socketManager from '../../communication/sockets'
import { otroCobroDeEsaVenta } from '../moneyCases/ventaCobradaDosVeces'
import { readUnchargedReconciliation } from './uncharged-reconciliation.service'

/**
 * Fire-and-forget: NUNCA lanza y NUNCA corre dentro de la transacción del dinero. Un aviso que falla no puede
 * deshacer el registro de un cobro — ésa es la misma regla que `logAction`.
 */
export async function avisarCobroTardioAlCajero(ctx: {
  requestId: string
  venueId: string
  paymentId: string
  terminalId: string | null
  orderId: string | null
}): Promise<void> {
  try {
    const row = await prisma.terminalPaymentRequest.findFirst({
      where: { requestId: ctx.requestId, venueId: ctx.venueId },
      // El id y el importe se leen de la MISMA fila: así el sitio que engancha esto sólo pasa lo que ya tiene.
      select: { id: true, amountCents: true, operatorReconciliation: true },
    })
    // Sólo este caso: la declaración del CAJERO. La de gerencia («no se presentó tarjeta») tiene su propio
    // tratamiento, y una liberación por ventana no tiene a quién avisarle en particular.
    const declaracion = readUnchargedReconciliation(row?.operatorReconciliation)
    if (!declaracion?.staffId) return

    // 🔴 P2 de Codex (18-sep): el importe es el REGISTRADO, no el solicitado. La solicitud del incidente
    // decía $65.00 y el banco aprobó $74.75 con la propina: decir «el banco aprobó $65.00» miente sobre
    // dinero, y es justo el número con el que el cajero decide si cobra otra vez. Si no se puede leer el
    // pago no se inventa ninguno: se omite el importe.
    const pago = await prisma.payment.findFirst({
      where: { id: ctx.paymentId, venueId: ctx.venueId },
      select: { amount: true, tipAmount: true },
    })
    const totalRegistrado = pago ? Number(pago.amount) + Number(pago.tipAmount ?? 0) : null
    const importe = totalRegistrado === null ? null : totalRegistrado.toFixed(2)
    const notificacion = await prisma.notification.create({
      data: {
        recipientId: declaracion.staffId,
        venueId: ctx.venueId,
        type: NotificationType.PAYMENT_RECEIVED,
        priority: NotificationPriority.HIGH,
        title: 'Apareció el cobro de una venta anterior',
        message:
          (importe === null
            ? 'El banco aprobó un cobro de una venta que habías dado por no cobrada. '
            : `El banco aprobó $${importe} de una venta que habías dado por no cobrada. `) +
          'Avoqado ya lo registró: no lo cobres otra vez.',
        entityType: 'TerminalPaymentRequest',
        entityId: row?.id ?? null,
        metadata: {
          requestId: ctx.requestId,
          paymentId: ctx.paymentId,
          terminalId: ctx.terminalId,
          orderId: ctx.orderId,
          resolutionId: declaracion.id,
        },
      },
    })
    // 🔴 Guardar no es avisar: un buzón que nadie abre no le dice nada al cajero que está por cobrar otra vez.
    // Se emite EN VIVO por el mismo canal que el resto de las notificaciones.
    //
    // 🔴 Y por eso NO se usa `createNotification` del dashboard, que sí emitiría: esa función LANZA si el
    // usuario tiene el tipo deshabilitado o está en horas de silencio. Un aviso de DINERO no se puede poder
    // silenciar — es la misma regla de los anuncios: la fila siempre existe, sólo la entrega respeta preferencias.
    try {
      socketManager.getBroadcastingService()?.broadcastNewNotification({
        notificationId: notificacion.id,
        recipientId: notificacion.recipientId,
        venueId: notificacion.venueId || '',
        userId: notificacion.recipientId,
        type: notificacion.type,
        title: notificacion.title,
        message: notificacion.message,
        priority: 'HIGH',
        isRead: false,
        metadata: (notificacion.metadata as Record<string, unknown>) || undefined,
      })
    } catch (err) {
      // La fila ya está guardada: el cajero la verá al abrir el buzón aunque el socket esté caído.
      logger.warn('⚠️ [TerminalPayment] el aviso quedó GUARDADO pero no se pudo emitir en vivo', {
        requestId: ctx.requestId,
        error: err instanceof Error ? err.message : String(err),
      })
    }

    logger.warn('🧾 [TerminalPayment] cobro tardío sobre una declaración del cajero — avisado en el aparato', {
      requestId: ctx.requestId,
      venueId: ctx.venueId,
      staffId: declaracion.staffId,
      paymentId: ctx.paymentId,
    })
  } catch (err) {
    logger.warn('⚠️ [TerminalPayment] no se pudo avisar al cajero del cobro tardío — el dinero SÍ quedó registrado', {
      requestId: ctx.requestId,
      venueId: ctx.venueId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/** Cómo se devuelve un cobro de más, por procesador (diseño §6; AngelPay, 19-nov; Blumon pide la tarjeta presente). */
export function comoDevolverlo(procesador: 'ANGELPAY' | 'BLUMON' | null): string {
  if (procesador === 'ANGELPAY')
    return 'Para devolverlo: cancélalo desde la terminal el mismo día antes de las 22:59; después, hazle un reembolso desde la terminal o con soporte de AngelPay.'
  if (procesador === 'BLUMON')
    return 'Para devolverlo: hazle un reembolso desde la terminal con la tarjeta del cliente; si no se puede, devuélvelo en efectivo.'
  return 'Para devolverlo: hazle un reembolso desde la terminal o devuélvelo en efectivo.'
}

/**
 * Cobro simple · S1.6 (22-nov): «el banco aprobó tarde un cobro que se había dado por no cobrado» — el aviso al DUEÑO y a los
 * GERENTES del negocio (no al cajero: desde S1 nadie declara; lo que pudo pasar es que la cajera cobrara otra vez, y quien devuelve
 * es el negocio). Campanita (`PAYMENT_RECEIVED`, el tipo que ya existe: iOS tira el arreglo con un tipo nuevo), en vivo, y correo.
 * Un aviso de DINERO no se silencia: la fila siempre se crea. Fire-and-forget: NUNCA lanza ni corre dentro de la transacción.
 */
export async function avisarAprobadoTardio(ctx: {
  venueId: string
  orderId: string | null
  orderNumber?: string | null
  paymentId: string
  montoPesos: number
  procesador: 'ANGELPAY' | 'BLUMON' | null
  /** Otros cobros con tarjeta del MISMO importe en el negocio desde el «no cobrado» (la cuenta pudo cobrarse en otra). */
  cobrosMismoImporte: { orderNumber: string; at: Date }[]
  requestId?: string | null
  /** hz:15ec4b14:D11: la caja la volvió a cobrar y lo de más ya se reembolsó: no se pide devolver otra vez. */
  yaSeDevolvioElOtro?: boolean
}): Promise<void> {
  const monto = '$' + ctx.montoPesos.toFixed(2)
  const cuenta = ctx.orderNumber ? ` de la cuenta ${ctx.orderNumber}` : ''
  const otros = ctx.cobrosMismoImporte.length
    ? ` Cobros de ${monto} con tarjeta desde entonces: ${ctx.cobrosMismoImporte.map(c => c.orderNumber).join(', ')}.`
    : ''
  await avisarADuenosYGerentes({
    venueId: ctx.venueId,
    paymentId: ctx.paymentId,
    monto,
    title: 'El banco aprobó tarde un cobro',
    message:
      `El banco aprobó tarde un cobro de ${monto}${cuenta} que se había dado por no cobrado. Ya quedó registrado. ` +
      (ctx.yaSeDevolvioElOtro
        ? 'Esa venta se había cobrado otra vez y ya se reembolsó: no tienes que devolver nada por el cobro repetido.'
        : `Si el cliente pagó otra vez, devuélvele ${monto}.${otros} ${comoDevolverlo(ctx.procesador)}`),
    metadata: { paymentId: ctx.paymentId, orderId: ctx.orderId, requestId: ctx.requestId ?? null, cobroTardio: true },
  })
}

/**
 * hz:15ec4b14:D11 — la tarjeta de una venta sí pasó y la caja, que no se enteró, la cobró otra vez. Se dice qué reembolsar: el segundo cobro,
 * que se devuelve en el momento y regresa sus productos al inventario. Sólo ARMA el aviso: se guarda con su caso (`ventaCobradaDosVeces.ts`).
 */
export function avisoDeVentaCobradaDosVeces(ctx: {
  venueId: string
  tarjeta: { paymentId: string; monto: Prisma.Decimal; folio: string | null }
  otro: { paymentId: string; monto: Prisma.Decimal; folio: string | null; forma: string }
  devuelto: Prisma.Decimal
  sobra: Prisma.Decimal
}): Aviso {
  const { tarjeta, otro } = ctx
  const folio = (f: string | null) => (f ? ` (folio ${f})` : '')
  return {
    venueId: ctx.venueId,
    paymentId: otro.paymentId,
    monto: '$' + ctx.sobra.toFixed(2),
    title: 'Una venta se cobró dos veces',
    message:
      `La tarjeta de $${tarjeta.monto.toFixed(2)}${folio(tarjeta.folio)} sí pasó, y la misma venta se cobró otra vez: ` +
      `$${otro.monto.toFixed(2)} en ${otro.forma}${folio(otro.folio)}. ` +
      // Un reembolso pudo ser por el cobro repetido o por un producto: con uno de por medio no se dice «reembolsa $X» a secas.
      (ctx.devuelto.greaterThan(0)
        ? `Ya se reembolsaron $${ctx.devuelto.toFixed(2)}: si fue por el cobro repetido, faltan $${ctx.sobra.toFixed(2)} por devolver.`
        : `Si el cliente pagó las dos veces, reembolsa $${ctx.sobra.toFixed(2)} de la segunda.`),
    metadata: { paymentId: otro.paymentId, tarjetaPaymentId: tarjeta.paymentId, ventaCobradaDosVeces: true },
  }
}

/**
 * hz:4583764e:D4 — Blumon canceló un cobro que Avoqado había registrado con su aviso (la terminal no volvió): ya quedó devuelto en Avoqado
 * y al dueño y a los gerentes se les dice que esa cuenta no se pagó. Mismas reglas que el aprobado tardío.
 */
export async function avisarCobroCancelado(ctx: {
  venueId: string
  orderId: string | null
  orderNumber?: string | null
  paymentId: string
  montoPesos: number
}): Promise<void> {
  const monto = '$' + ctx.montoPesos.toFixed(2)
  const cuenta = ctx.orderNumber ? ` (cuenta ${ctx.orderNumber})` : ''
  await avisarADuenosYGerentes({
    venueId: ctx.venueId,
    paymentId: ctx.paymentId,
    monto,
    title: 'Blumon canceló un cobro',
    message: `Blumon canceló un cobro de ${monto}${cuenta} que Avoqado había registrado: el cliente no pagó. Ya quedó como reembolsado. Revisa esa cuenta.`,
    metadata: { paymentId: ctx.paymentId, orderId: ctx.orderId, cobroCancelado: true },
  })
}

export type Aviso = {
  venueId: string
  paymentId: string
  monto: string
  title: string
  message: string
  metadata: Record<string, string | boolean | null>
}
type Destinatario = { staffId: string; email: string | null }

/** Campanita (`PAYMENT_RECEIVED`, el tipo que ya existe), en vivo y correo. NUNCA lanza ni corre dentro de la transacción del dinero. */
async function avisarADuenosYGerentes(aviso: Aviso): Promise<void> {
  try {
    const destinatarios = await duenosYGerentes(aviso.venueId)
    await entregarAviso(aviso, destinatarios, await guardarAviso(prisma, aviso, destinatarios))
  } catch (err) {
    logger.warn(`⚠️ [TerminalPayment] no se pudo avisar «${aviso.title}» — lo registrado no cambia`, {
      venueId: aviso.venueId,
      paymentId: aviso.paymentId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/** Las filas del buzón, una por persona. Con `db` de una transacción quedan guardadas junto con lo que avisan, o ninguna de las dos. */
export async function guardarAviso(db: Pick<Prisma.TransactionClient, 'notification'>, aviso: Aviso, destinatarios: Destinatario[]) {
  const guardadas = []
  for (const d of destinatarios) {
    guardadas.push(
      await db.notification.create({
        data: {
          recipientId: d.staffId,
          venueId: aviso.venueId,
          type: NotificationType.PAYMENT_RECEIVED,
          priority: NotificationPriority.HIGH,
          title: aviso.title,
          message: aviso.message,
          entityType: 'Payment',
          entityId: aviso.paymentId,
          metadata: aviso.metadata,
        },
      }),
    )
  }
  return guardadas
}

/** En vivo y por correo, con las filas ya guardadas: si algo falla aquí, la persona lo ve al abrir su buzón. */
export async function entregarAviso(
  aviso: Aviso,
  destinatarios: Destinatario[],
  guardadas: Awaited<ReturnType<typeof guardarAviso>>,
): Promise<void> {
  const { venueId, paymentId, title, message } = aviso
  for (const notificacion of guardadas) {
    try {
      socketManager.getBroadcastingService()?.broadcastNewNotification({
        notificationId: notificacion.id,
        recipientId: notificacion.recipientId,
        venueId,
        userId: notificacion.recipientId,
        type: notificacion.type,
        title,
        message,
        priority: 'HIGH',
        isRead: false,
        metadata: (notificacion.metadata as Record<string, unknown>) || undefined,
      })
    } catch {
      // La fila ya está guardada: la verá al abrir el buzón.
    }
  }
  for (const { email } of destinatarios) {
    if (!email) continue
    const { sendNotificationEmail } = await import('../resend.service')
    await sendNotificationEmail(email, `${title}: ${aviso.monto}`, title, message).catch(() => false)
  }
  logger.warn(`🧾 [TerminalPayment] «${title}» — avisado al dueño y a los gerentes`, {
    venueId,
    paymentId,
    destinatarios: destinatarios.length,
  })
}

/** Dueños, administradores y gerentes activos de la sucursal, más los dueños de la organización. Nunca el cajero. Con tope. */
export async function duenosYGerentes(venueId: string): Promise<{ staffId: string; email: string | null }[]> {
  const deLaSucursal = await prisma.staffVenue.findMany({
    where: { venueId, active: true, role: { in: [StaffRole.OWNER, StaffRole.ADMIN, StaffRole.MANAGER] }, staff: { active: true } },
    select: { staffId: true, staff: { select: { email: true } } },
    // Con más de 50, el tope deja fuera a gerentes, nunca a un dueño (el enum ordena OWNER, ADMIN, MANAGER). Codex r3 #2 de D8.
    orderBy: [{ role: 'asc' }, { staffId: 'asc' }],
    take: 50,
  })
  const deLaOrganizacion = await prisma.staffOrganization.findMany({
    where: { role: OrgRole.OWNER, isActive: true, staff: { active: true }, organization: { venues: { some: { id: venueId } } } },
    select: { staffId: true, staff: { select: { email: true } } },
    orderBy: { staffId: 'asc' },
    take: 50,
  })
  const porPersona = new Map<string, string | null>()
  for (const f of [...deLaSucursal, ...deLaOrganizacion]) porPersona.set(f.staffId, f.staff.email ?? null)
  return [...porPersona].map(([staffId, email]) => ({ staffId, email }))
}

/**
 * Lo que arma el aviso a partir de la SOLICITUD que se reabrió (la llama `avisarAprobacionTardiaTrasVentana` tras el commit): el
 * importe REGISTRADO (con propina), el procesador de la cuenta del cobro y los cobros con tarjeta del mismo importe desde el
 * «no cobrado» (Review Focus 5). Nunca lanza.
 */
export async function avisarAprobadoTardioDeLaSolicitud(ctx: {
  requestId: string
  venueId: string
  paymentId: string
  orderId: string | null
  /** Desde cuándo se dio por no cobrado. */
  desde: Date | null
}): Promise<void> {
  try {
    // hz:15ec4b14:D11: si la caja ya dijo que volvió a cobrar esa venta, un solo aviso: el que dice cuál reembolsar.
    const otro = await otroCobroDeEsaVenta(ctx.venueId, ctx.paymentId)
    if (otro === 'COBRADO') return
    const pago = await prisma.payment.findFirst({
      where: { id: ctx.paymentId, venueId: ctx.venueId },
      select: {
        amount: true,
        tipAmount: true,
        order: { select: { orderNumber: true } },
        merchantAccount: { select: { provider: { select: { code: true } } } },
      },
    })
    if (!pago) return
    const codigo = pago.merchantAccount?.provider.code ?? null
    const total = pago.amount.add(pago.tipAmount ?? 0)
    // Codex S1 r1 #4: el mismo TOTAL (venta + propina), no sólo la venta. Codex S1 r2 (R2-5): el total se compara EN la consulta;
    // filtrar después de un tope perdía el posible duplicado número 51. A lo más 10 en el texto.
    const mismos = ctx.desde
      ? await prisma.$queryRaw<{ createdAt: Date; orderNumber: string | null }[]>`
          SELECT p."createdAt", o."orderNumber"
          FROM "Payment" p LEFT JOIN "Order" o ON o."id" = p."orderId"
          WHERE p."venueId" = ${ctx.venueId} AND p."id" <> ${ctx.paymentId} AND p."status"::text = 'COMPLETED'
            AND p."method"::text IN ('CREDIT_CARD', 'DEBIT_CARD') AND p."createdAt" >= ${utcTs(ctx.desde)}
            AND (p."type" IS NULL OR p."type"::text <> 'REFUND')
            AND p."amount" + COALESCE(p."tipAmount", 0) = ${total.toString()}::numeric
          ORDER BY p."createdAt" ASC, p."id" ASC
          LIMIT 10`
      : []
    await avisarAprobadoTardio({
      venueId: ctx.venueId,
      orderId: ctx.orderId,
      orderNumber: pago.order?.orderNumber ?? null,
      paymentId: ctx.paymentId,
      montoPesos: Number(pago.amount) + Number(pago.tipAmount ?? 0),
      procesador: codigo === 'ANGELPAY' || codigo === 'BLUMON' ? codigo : null,
      cobrosMismoImporte: mismos.map(m => ({ orderNumber: m.orderNumber ?? 'sin número', at: m.createdAt })),
      yaSeDevolvioElOtro: otro === 'DEVUELTO',
      requestId: ctx.requestId,
    })
  } catch (err) {
    logger.warn('⚠️ [TerminalPayment] no se pudo armar el aviso del aprobado tardío', {
      requestId: ctx.requestId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}
