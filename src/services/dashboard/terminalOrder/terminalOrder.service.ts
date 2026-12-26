import prisma from '@/utils/prismaClient'
import { TPV_CATALOG, TAX_RATE } from '@/config/tpvCatalog'
import type {
  ApproveSpeiInput,
  AssignSerialsInput,
  ComprobanteRevisado,
  CreateOrderInput,
  CreateOrderItemInput,
  OrderTotals,
  RejectSpeiInput,
  UploadSpeiProofInput,
} from './types'
import { generateOrderNumber } from './orderNumber.service'
import emailService from '@/services/email.service'
import logger from '@/config/logger'
import { uploadFileToStorage, buildStoragePath } from '@/services/storage.service'
import { signApprovalToken, signSerialAssignmentToken } from './token.service'
import { buildMagicLinkUrls, buildPaymentActivationUrl, buildSerialAssignmentUrls, buildVenueOrderDetailUrl } from './urls'
import { cajaPorDefectoDelNegocio } from '@/services/shared/cajaPorDefecto'
import { calificacionAlNacer } from '@/utils/calificacion'
import { serieDeUnaRetirada } from '@/services/shared/terminalScopedWrites'
import { SERIE_DE_UNA_RETIRADA } from '@/utils/serieRetirada'
import cuid from 'cuid'
import type { Prisma, Terminal, TerminalOrder, TerminalOrderItem } from '@prisma/client'
import { ConflictError, NotFoundError } from '@/errors/AppError'
import {
  conCasoSiElImporteNoCuadra,
  darDestino,
  pesos,
  porQueNoSePuede,
  registrarAbono,
  type DepositoNormalizado,
} from '@/services/depositos/depositos.service'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { conPlazo } from '@/utils/conPlazo'
import { formasGuardadasDeLaSerie, normalizeTerminalSerialNumber, terminalIdentityKey } from '@/utils/terminalSerial'
import { logAction } from '@/services/dashboard/activity-log.service'
import { getEffectivePaymentConfig } from '@/services/organization-payment-config.service'
import { cerrarCasoDelPedido, faltanDocumentos, porQueNoSale } from './puedeSalir'

export function calculateTotals(items: CreateOrderItemInput[]): OrderTotals {
  if (items.length === 0) {
    throw new Error('Agrega al menos un producto')
  }

  let subtotalCents = 0
  for (const item of items) {
    if (item.quantity < 1) {
      throw new Error('La cantidad debe ser al menos 1')
    }
    const entry = TPV_CATALOG[item.catalogKey]
    if (!entry) {
      throw new Error(`Producto de catálogo desconocido: ${item.catalogKey}`)
    }
    subtotalCents += entry.unitPriceCents * item.quantity
  }

  const taxCents = Math.round(subtotalCents * TAX_RATE)
  const totalCents = subtotalCents + taxCents

  return { subtotalCents, taxCents, totalCents, currency: 'MXN' }
}

export async function createOrder(input: CreateOrderInput) {
  const totals = calculateTotals(input.items)
  const orderNumber = await generateOrderNumber()

  const initialPaymentStatus = input.paymentMethod === 'CARD_STRIPE' ? 'AWAITING_PAYMENT' : 'AWAITING_PROOF'

  const created = await prisma.terminalOrder.create({
    data: {
      orderNumber,
      venueId: input.venueId,
      createdById: input.createdById,
      contactName: input.contactName,
      contactEmail: input.contactEmail,
      contactPhone: input.contactPhone,
      shippingAddress: input.shippingAddress,
      shippingAddress2: input.shippingAddress2,
      shippingCity: input.shippingCity,
      shippingState: input.shippingState,
      shippingZip: input.shippingZip,
      shippingCountry: input.shippingCountry ?? 'México',
      paymentMethod: input.paymentMethod,
      paymentStatus: initialPaymentStatus,
      subtotalCents: totals.subtotalCents,
      taxCents: totals.taxCents,
      totalCents: totals.totalCents,
      currency: totals.currency,
      fulfillmentStatus: 'NEW',
      items: {
        create: input.items.map(item => {
          const entry = TPV_CATALOG[item.catalogKey]
          return {
            brand: entry.brand,
            model: entry.model,
            productName: entry.name,
            quantity: item.quantity,
            unitPriceCents: entry.unitPriceCents,
            namePrefix: item.namePrefix ?? entry.name,
          }
        }),
      },
    },
    include: { items: true },
  })

  // SPEI: send bank-details email (don't fail order creation if email fails)
  if (created.paymentMethod === 'SPEI') {
    try {
      const baseUrl = process.env.DASHBOARD_URL ?? process.env.FRONTEND_URL ?? process.env.APP_URL ?? 'https://dashboard.avoqado.io'
      const venue = await prisma.venue.findUniqueOrThrow({
        where: { id: created.venueId },
        select: { slug: true },
      })
      const orderDetailUrl = `${baseUrl}/venues/${venue.slug}/tpv/orders/${created.id}`

      const emailSvc = (await import('@/services/email.service')).default
      await emailSvc.sendTerminalOrderSpeiInstructions({
        order: created as any,
        items: created.items as any,
        speiRecipient: {
          beneficiary: process.env.SPEI_RECIPIENT_BENEFICIARY ?? '',
          clabe: process.env.SPEI_RECIPIENT_CLABE ?? '',
          rfc: process.env.SPEI_RECIPIENT_RFC ?? '',
          bank: process.env.SPEI_RECIPIENT_BANK ?? '',
        },
        orderDetailUrl,
      })
    } catch (err) {
      logger.error('createOrder: failed to send SPEI instructions email', {
        orderId: created.id,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  return created
}

/**
 * Generates a 6-char alphanumeric activation code (matches existing Terminal model pattern).
 * Excludes ambiguous chars (0, O, 1, I) for clarity when typed on a PAX device.
 */
function generateActivationCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let code = ''
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)]
  }
  return code
}

/** La escritura exige el estado que se leyó: si alguien más lo cambió, la base contesta P2025 y se dice en claro. */
function siElPedidoCambio(err: unknown): never {
  if ((err as { code?: string })?.code === 'P2025')
    throw new Error('El pedido cambió mientras lo trabajabas. Ábrelo otra vez para ver cómo quedó.')
  throw err
}

/**
 * Como la guarda el alta normal y como la manda el aparato: «AVQD-…». Con PIN se entra buscando la serie EXACTA: guardada como viene en la
 * etiqueta, la terminal se activaba y nadie podía entrar (hz:710814b0:D6).
 */
const serieDe = (unit: { serial: string }) => normalizeTerminalSerialNumber(unit.serial, 'TPV_ANDROID')

/** ¿Lo que mandan es lo que ya quedó? La misma serie con el mismo nombre y modelo, en cualquier orden. */
function sonLasMismasTerminales(
  items: AssignSerialsInput['items'],
  order: { items: TerminalOrderItem[]; terminals: Pick<Terminal, 'serialNumber' | 'name' | 'brand' | 'model'>[] },
): boolean {
  const mandadas = items.flatMap(p => {
    const item = order.items.find(i => i.id === p.orderItemId)
    return p.units.map(u => JSON.stringify([serieDe(u), u.name.trim(), item?.brand, item?.model]))
  })
  const quedaron = order.terminals.map(t => JSON.stringify([t.serialNumber, t.name, t.brand, t.model]))
  return mandadas.sort().join() === quedaron.sort().join()
}

export async function assignSerials(input: AssignSerialsInput) {
  const order = await prisma.terminalOrder.findUnique({
    where: { id: input.orderId },
    include: { items: true, terminals: true },
  })
  if (!order) throw new Error('Pedido no encontrado')
  if (order.paymentStatus !== 'PAID') {
    throw new Error(`El pedido ${order.orderNumber} no está pagado (estado: ${order.paymentStatus})`)
  }
  if (order.fulfillmentStatus === 'SERIALS_ASSIGNED' || order.fulfillmentStatus === 'SHIPPED' || order.fulfillmentStatus === 'DELIVERED') {
    // Se perdió la respuesta y volvieron a tocar: es el mismo pedido ya hecho, sin otro correo (hz:710814b0:D2).
    if (sonLasMismasTerminales(input.items, order)) return order
    throw new Error(
      `El pedido ${order.orderNumber} ya está asignado con otras series u otros nombres. Lo que mandaste no se guardó: revisa en el pedido cuáles quedaron.`,
    )
  }

  // Validate payloads against order items
  const itemsById = Object.fromEntries(order.items.map(i => [i.id, i]))
  for (const payload of input.items) {
    const item = itemsById[payload.orderItemId]
    if (!item) throw new Error(`Renglón del pedido desconocido: ${payload.orderItemId}`)
    if (payload.units.length !== item.quantity) {
      throw new Error(`Para ${item.productName} se esperaban ${item.quantity} unidades y llegaron ${payload.units.length}`)
    }
    for (const unit of payload.units) {
      if (!unit.serial || terminalIdentityKey(unit.serial) === '') {
        throw new Error('Cada número de serie es obligatorio')
      }
      if (!unit.name || unit.name.trim() === '') {
        throw new Error('Cada nombre de terminal es obligatorio')
      }
    }
  }
  // Ensure every order item has a corresponding payload
  for (const item of order.items) {
    if (!input.items.find(p => p.orderItemId === item.id)) {
      throw new Error(`Faltan unidades de ${item.productName}`)
    }
  }
  const series = input.items.flatMap(p => p.units.map(serieDe))
  const repetida = series.find((s, i) => series.indexOf(s) !== i)
  if (repetida) throw new Error(`Pusiste la misma serie dos veces: ${repetida}`)
  const freno = await porQueNoSale(order)
  if (freno) throw new Error(freno.motivo)

  const updatedOrder = await prisma
    .$transaction(async tx => {
      const retirada = await serieDeUnaRetirada(series, tx)
      if (retirada) throw new Error(`${retirada}: ${SERIE_DE_UNA_RETIRADA}`)
      const existing = await tx.terminal.findFirst({
        where: { serialNumber: { in: series.flatMap(formasGuardadasDeLaSerie) } },
      })
      if (existing) {
        throw new Error(`Ese número de serie ya está en uso: ${existing.serialNumber}`)
      }

      const { sinCaja } = await cajaPorDefectoDelNegocio(tx, order.venueId, 'TPV_ANDROID')
      const calificacion = await calificacionAlNacer(tx, order.venueId)
      const terminalsToCreate = input.items.flatMap(payload => {
        const item = itemsById[payload.orderItemId]
        return payload.units.map(unit => ({
          venueId: order.venueId,
          terminalOrderId: order.id,
          brand: item.brand,
          model: item.model,
          name: unit.name.trim(),
          serialNumber: serieDe(unit),
          type: 'TPV_ANDROID' as const,
          sinCaja,
          ...calificacion,
          status: 'PENDING_ACTIVATION' as const,
          activationCode: generateActivationCode(),
          activationCodeExpiry: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        }))
      })

      await tx.terminal.createMany({ data: terminalsToCreate })

      return tx.terminalOrder.update({
        // Si lo devolvieron, o alguien más asignó otras series mientras tanto, la transacción se deshace con sus terminales.
        where: { id: order.id, paymentStatus: 'PAID', fulfillmentStatus: order.fulfillmentStatus },
        data: {
          fulfillmentStatus: 'SERIALS_ASSIGNED',
          serialsAssignedAt: new Date(),
          serialsAssignedBy: input.assignedBy,
        },
        include: { items: true, terminals: { omit: { activationCode: false } } }, // van en el correo al comprador
      })
    })
    .catch(siElPedidoCambio)
  const porLiga = input.assignedBy === 'magic-link'
  void logAction({
    staffId: porLiga ? null : input.assignedBy,
    venueId: order.venueId,
    action: 'PEDIDO_TERMINAL_SERIES_ASIGNADAS',
    entity: 'TerminalOrder',
    entityId: order.id,
    data: {
      orderNumber: order.orderNumber,
      series,
      ...(porLiga && { via: 'liga' }),
    },
  })

  return { ...updatedOrder, clienteAvisado: await avisarCodigos(updatedOrder) }
}

/**
 * Le manda al cliente los códigos de activación cuando las series YA quedaron (la guía va en el correo del envío). Dice si salió, con las
 * mismas reglas que `avisarQueVaEnCamino`: un correo que falla o tarda no tumba la asignación (hz:710814b0:D5).
 */
async function avisarCodigos(order: TerminalOrder & { items: TerminalOrderItem[]; terminals: Terminal[] }): Promise<boolean> {
  try {
    return await conPlazo(
      emailService.sendTerminalOrderTerminalsShipped({ order, items: order.items as any, terminals: order.terminals as any }),
      10_000,
    )
  } catch (err) {
    logger.error('No se confirmó el correo con los códigos de activación', {
      orderId: order.id,
      error: err instanceof Error ? err.message : String(err),
    })
    return false
  }
}

interface MarkShippedInput {
  orderId: string
  trackingNumber: string
  carrier: string
  /** Quién lo hizo, para la bitácora. */
  staffId?: string
}

/**
 * Le manda la guía al cliente cuando el envío YA quedó guardado (hz:7ec64f51:D8). Dice si el correo salió: `sendEmail` contesta `false`
 * sin lanzar. Un correo que falla o tarda no tumba el envío; el plazo es menor que los 20 s que espera el SUPERADMIN.
 */
async function avisarQueVaEnCamino(order: TerminalOrder, corrige?: true): Promise<boolean> {
  const mandar = async () => {
    const venue = await prisma.venue.findUniqueOrThrow({ where: { id: order.venueId }, select: { slug: true } })
    return emailService.sendTerminalOrderOnItsWay({
      order,
      orderDetailUrl: buildVenueOrderDetailUrl(venue.slug, order.id),
      ...(corrige && { corrige }),
    })
  }
  try {
    return await conPlazo(mandar(), 10_000)
  } catch (err) {
    logger.error('No se confirmó el correo de envío del pedido de terminal', {
      orderId: order.id,
      error: err instanceof Error ? err.message : String(err),
    })
    return false
  }
}

export async function markShipped(input: MarkShippedInput) {
  const order = await prisma.terminalOrder.findUnique({ where: { id: input.orderId } })
  if (!order) throw new Error('Pedido no encontrado')
  if (order.fulfillmentStatus !== 'SERIALS_ASSIGNED') {
    throw new Error(`El pedido debe tener series asignadas antes de enviarse (estado actual: ${order.fulfillmentStatus})`)
  }
  if (order.paymentStatus !== 'PAID') {
    throw new Error(`El pedido ${order.orderNumber} no está pagado (estado: ${order.paymentStatus})`)
  }
  // Entre asignar las series y enviarla pudo devolverse el dinero o suspenderse el negocio.
  const freno = await porQueNoSale(order)
  if (freno) throw new Error(freno.motivo)
  const enviado = await prisma
    .$transaction(async tx => {
      const enviado = await tx.terminalOrder.update({
        where: { id: input.orderId, paymentStatus: 'PAID', fulfillmentStatus: 'SERIALS_ASSIGNED' },
        data: {
          fulfillmentStatus: 'SHIPPED',
          trackingNumber: input.trackingNumber,
          carrier: input.carrier,
          shippedAt: new Date(),
        },
      })
      await cerrarCasoDelPedido(tx, order.id, {
        resolutionKind: 'EXPLICADO',
        resolution: `La terminal ya se envió (${input.carrier} ${input.trackingNumber})`,
      })
      return enviado
    })
    .catch(siElPedidoCambio)
  void logAction({
    staffId: input.staffId,
    venueId: enviado.venueId,
    action: 'PEDIDO_TERMINAL_ENVIADO',
    entity: 'TerminalOrder',
    entityId: order.id,
    data: { orderNumber: enviado.orderNumber, carrier: input.carrier, trackingNumber: input.trackingNumber },
  })
  return { ...enviado, clienteAvisado: await avisarQueVaEnCamino(enviado) }
}

/**
 * La guía se tecleó mal al marcar enviado: se corrige mientras va en camino y al cliente le llega la buena (hz:7ec64f51:D15). La misma guía otra
 * vez no hace nada: es un reintento, y el primero ya avisó.
 */
export async function corregirGuia(input: MarkShippedInput) {
  const ahora = { carrier: input.carrier.trim(), trackingNumber: input.trackingNumber.trim() }
  if (!ahora.carrier || !ahora.trackingNumber) throw new Error('Escribe la paquetería y el número de guía')
  const order = await prisma.terminalOrder.findUnique({ where: { id: input.orderId } })
  if (!order) throw new Error('Pedido no encontrado')
  if (order.fulfillmentStatus !== 'SHIPPED') throw new Error('La guía sólo se corrige mientras el pedido va en camino')
  const antes = { carrier: order.carrier, trackingNumber: order.trackingNumber }
  if (antes.carrier === ahora.carrier && antes.trackingNumber === ahora.trackingNumber) return order

  // Dos a la vez dejan una. Quien traía la pantalla abierta desde antes sí pisa la corrección ajena: las dos quedan en la bitácora.
  const corregido = await prisma.terminalOrder
    .update({ where: { id: order.id, fulfillmentStatus: 'SHIPPED', ...antes }, data: ahora })
    .catch(siElPedidoCambio)
  void logAction({
    staffId: input.staffId,
    venueId: order.venueId,
    action: 'PEDIDO_TERMINAL_GUIA_CORREGIDA',
    entity: 'TerminalOrder',
    entityId: order.id,
    data: { orderNumber: order.orderNumber, antes, despues: ahora },
  })
  return { ...corregido, clienteAvisado: await avisarQueVaEnCamino(corregido, true) }
}

interface MarkDeliveredInput {
  orderId: string
}

export async function markDelivered(input: MarkDeliveredInput) {
  const order = await prisma.terminalOrder.findUnique({ where: { id: input.orderId } })
  if (!order) throw new Error('Pedido no encontrado')
  if (order.fulfillmentStatus !== 'SHIPPED') {
    throw new Error(`El pedido debe enviarse antes de entregarse (estado actual: ${order.fulfillmentStatus})`)
  }
  return prisma.terminalOrder.update({
    where: { id: input.orderId },
    data: { fulfillmentStatus: 'DELIVERED', deliveredAt: new Date() },
  })
}

const MAX_PROOF_BYTES = 10 * 1024 * 1024 // 10 MB
const ALLOWED_PROOF_MIME = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/jpg', 'image/webp'])

export async function uploadSpeiProof(input: UploadSpeiProofInput) {
  // Planes libres C2: la forma de aprobación viaja en la misma lectura (la omite `serverOnlyOmit`); no se lee la marca del estreno.
  const order = await prisma.terminalOrder.findUnique({ where: { id: input.orderId }, omit: { aprobacionSpei: false } })
  // Same answer for "missing" and "another venue's": no existence oracle across tenants.
  if (!order || order.venueId !== input.venueId) throw new Error('Pedido no encontrado')
  if (order.paymentMethod !== 'SPEI') {
    throw new Error('Este pedido no es por SPEI')
  }
  if (order.paymentStatus === 'PAID') {
    throw new Error('El pedido ya está pagado')
  }
  if (order.paymentStatus !== 'AWAITING_PROOF' && order.paymentStatus !== 'REJECTED') {
    throw new Error(`No se puede subir el comprobante con el pago en estado ${order.paymentStatus}`)
  }

  if (input.file.size > MAX_PROOF_BYTES) {
    throw new Error('El archivo es muy grande (máximo 10 MB)')
  }
  if (!ALLOWED_PROOF_MIME.has(input.file.mimetype)) {
    throw new Error(`Tipo de archivo no permitido: ${input.file.mimetype}`)
  }

  const extByMime: Record<string, string> = {
    'application/pdf': 'pdf',
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/webp': 'webp',
  }
  const ext = extByMime[input.file.mimetype]
  // Un archivo por subida (hz:7ec64f51:D13): los archivos públicos se guardan una hora en caché, y con el mismo nombre el navegador y el
  // correo podían enseñar el comprobante que ya se rechazó. Los correos ya enviados siguen abriendo el suyo.
  const nombre = `proof-${cuid()}.${ext}`
  // LIGA (todo pedido de antes del estreno) escribe como B, `where { id }`; CON_DEPOSITO, condicionado al estado.
  const conDeposito = order.aprobacionSpei === 'CON_DEPOSITO'
  const path = buildStoragePath(`venues/${order.venueId}/tpv-orders/${order.id}/${nombre}`)
  const proofUrl = await uploadFileToStorage(input.file.buffer, path, input.file.mimetype)

  const token = signApprovalToken({ orderId: order.id, action: 'approve' })
  const tokenExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)

  const wasRejected = order.paymentStatus === 'REJECTED'

  const escribir = () =>
    prisma.terminalOrder.update({
      where: conDeposito ? { id: order.id, paymentStatus: { in: ['AWAITING_PROOF', 'REJECTED'] } } : { id: order.id },
      data: {
        paymentStatus: 'PROOF_UPLOADED',
        speiProofUrl: proofUrl,
        speiProofMimeType: input.file.mimetype,
        speiProofUploadedAt: new Date(),
        speiApprovalToken: token,
        speiTokenExpiresAt: tokenExpiresAt,
        speiRejectionReason: null,
      },
      include: { items: true },
    })
  let updated: Awaited<ReturnType<typeof escribir>>
  try {
    updated = await escribir()
  } catch (err) {
    if (conDeposito && (err as { code?: string } | null)?.code === 'P2025')
      throw new ConflictError('Este pedido ya no acepta comprobantes', 'PEDIDO_NO_ACEPTA_COMPROBANTES')
    throw err
  }
  // Codex C r5 #5: quién subió cada comprobante CON_DEPOSITO (sin transacción: `logAction` sin esperar, nunca tumba la subida).
  // LIGA queda exactamente como en develop.
  if (conDeposito)
    void logAction({
      staffId: input.staffId,
      venueId: order.venueId,
      action: 'PEDIDO_TERMINAL_COMPROBANTE_SUBIDO',
      entity: 'TerminalOrder',
      entityId: order.id,
      data: {
        orderNumber: order.orderNumber,
        archivo: nombre,
        nombreOriginal: input.file.originalname,
        mimeType: input.file.mimetype,
        desdeRechazo: wasRejected,
      },
    })

  // Fire sales notification (with attachment + magic links).
  // Don't fail the upload flow if email fails.
  try {
    const { approveUrl, rejectUrl, adminUiUrl } = buildMagicLinkUrls(updated.id, token)
    const emailSvc = (await import('@/services/email.service')).default
    await emailSvc.sendTerminalOrderSpeiProofForSales({
      order: updated as any,
      items: updated.items as any,
      proofUrl: updated.speiProofUrl!,
      proofMimeType: updated.speiProofMimeType!,
      approveUrl,
      rejectUrl,
      adminUiUrl,
      isResubmit: wasRejected,
    })
  } catch (err) {
    logger.error('uploadSpeiProof: failed to send sales notification', {
      orderId: updated.id,
      error: err instanceof Error ? err.message : String(err),
    })
  }

  return updated
}

/**
 * La firma sola no basta: rechazar borra la llave y cada subida firma otra, así que sólo vale la del ÚLTIMO correo a
 * ventas. Sin esto, una llave vieja (filtrada al comprador antes del 1-nov) aprobaba el comprobante nuevo (D1, Codex r1).
 * Con sesión (hz:7ec64f51:D13) no hay liga que venza: vale la hora del comprobante que la persona tenía en pantalla.
 * Va DESPUÉS de revisar el estado: un segundo clic sobre un pedido ya aprobado sigue siendo un «ya avanzó» inofensivo.
 */
function exigirComprobanteVigente(
  order: Pick<TerminalOrder, 'paymentStatus' | 'speiApprovalToken' | 'speiProofUploadedAt'>,
  i: ComprobanteRevisado,
) {
  if (order.paymentStatus !== 'PROOF_UPLOADED') throw sinComprobante(order.paymentStatus)
  const vigente =
    'token' in i ? order.speiApprovalToken === i.token : order.speiProofUploadedAt?.getTime() === i.comprobanteSubidoEn.getTime()
  if (!vigente) throw comprobanteCambio(i)
}

const sinComprobante = (estado: string) =>
  new ConflictError(`El pedido no tiene comprobante por revisar (estado actual: ${estado})`, 'SIN_COMPROBANTE')

const comprobanteCambio = (i: ComprobanteRevisado) =>
  new ConflictError(
    'token' in i ? 'Esta liga ya no es la vigente: usa la del correo más reciente' : 'Subieron otro comprobante: revísalo',
    'COMPROBANTE_CAMBIO',
  )

/**
 * Lo de arriba es la vía rápida; la garantía es la ESCRITURA, que filtra por estado y comprobante (Codex r2 P1): una
 * aprobación demorada no escribe encima de un rechazo y una nueva subida. Si no casó, se dice por qué: «ya avanzó»
 * (un segundo clic, inofensivo) o hay otro comprobante.
 */
async function decidirComprobante(orderId: string, i: ComprobanteRevisado, data: Prisma.TerminalOrderUpdateInput) {
  try {
    return await prisma.terminalOrder.update({
      where: {
        id: orderId,
        paymentStatus: 'PROOF_UPLOADED',
        ...('token' in i ? { speiApprovalToken: i.token } : { speiProofUploadedAt: i.comprobanteSubidoEn }),
      },
      data: { ...data, speiApprovalToken: null, speiTokenExpiresAt: null },
      include: { items: true },
    })
  } catch (err) {
    if ((err as { code?: string } | null)?.code !== 'P2025') throw err
    const ahora = await prisma.terminalOrder.findUnique({ where: { id: orderId }, select: { paymentStatus: true } })
    throw ahora && ahora.paymentStatus !== 'PROOF_UPLOADED' ? sinComprobante(ahora.paymentStatus) : comprobanteCambio(i)
  }
}

/**
 * Quien repitió su pedido, aunque sea desde otra sucursal, pudo mandar el MISMO depósito en los dos: quien aprueba ve los otros por
 * ese monto. `total` cuenta también los que no caben, para que la pantalla no calle ninguno (hz:7ec64f51:D13).
 */
export async function buscarOtrosPedidosSpei(order: {
  id: string
  totalCents: number
  currency: string
  venue: { organizationId: string }
}) {
  const where: Prisma.TerminalOrderWhereInput = {
    venue: { organizationId: order.venue.organizationId },
    id: { not: order.id },
    paymentMethod: 'SPEI',
    paymentStatus: { in: ['PROOF_UPLOADED', 'PAID', 'REFUNDED'] },
    totalCents: order.totalCents,
    currency: order.currency,
  }
  const [pedidos, total] = await Promise.all([
    prisma.terminalOrder.findMany({
      where,
      select: {
        id: true,
        orderNumber: true,
        paymentStatus: true,
        totalCents: true,
        currency: true,
        createdAt: true,
        venue: { select: { name: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 20,
    }),
    prisma.terminalOrder.count({ where }),
  ])
  return { pedidos, total }
}

export async function approveSpei(input: ApproveSpeiInput) {
  const order = await prisma.terminalOrder.findUnique({
    where: { id: input.orderId },
    include: { items: true },
  })
  if (!order) throw new NotFoundError('Pedido no encontrado')
  exigirComprobanteVigente(order, input)

  const serialToken = signSerialAssignmentToken(order.id)
  const tokenExpires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)

  const updated = await decidirComprobante(order.id, input, {
    paymentStatus: 'PAID',
    fulfillmentStatus: 'AWAITING_SERIALS',
    speiApprovedAt: new Date(),
    speiApprovedBy: input.approvedBy,
    serialAssignmentToken: serialToken,
    serialAssignmentTokenExpiresAt: tokenExpires,
  })
  // La liga del correo no identifica a nadie y no deja asiento; con sesión, sí.
  const staffId = 'staffId' in input ? input.staffId : null
  if (staffId)
    void logAction({
      staffId,
      venueId: order.venueId,
      action: 'PEDIDO_TERMINAL_SPEI_APROBADO',
      entity: 'TerminalOrder',
      entityId: order.id,
      data: { orderNumber: order.orderNumber, totalCents: order.totalCents, aprobadoPor: input.approvedBy },
    })

  await avisarPagoAprobado(updated, order.items, serialToken)
  return updated
}

/**
 * Correos #4 (al cliente: pago confirmado) y #5 (al equipo: asignar series), después del commit. Lo comparten el aviso de Stripe, la liga
 * del correo (`approveSpei`) y la aprobación con depósito (Planes libres C2). Si faltan documentos, los dos lo dicen: el equipo no la
 * envía y el cliente sabe qué sigue. Se lee DESPUÉS de escribir PAID, y la aprobación lee los pedidos después de escribir VERIFIED:
 * si pasan a la vez, al menos uno ve al otro.
 */
export async function avisarPagoAprobado(updated: TerminalOrder, items: TerminalOrderItem[], serialToken: string): Promise<void> {
  let esperaDocumentos = false
  let sinCuenta = false
  let subirDocumentosUrl: string | undefined
  let subirDocumentosBoton: string | undefined
  try {
    const venue = await prisma.venue.findUnique({ where: { id: updated.venueId }, select: { kycStatus: true, slug: true } })
    esperaDocumentos = await faltanDocumentos(updated.venueId, venue?.kycStatus)
    sinCuenta = !(await getEffectivePaymentConfig(updated.venueId))
    if (esperaDocumentos && venue) {
      // «Activar mis cobros» sólo abre para dueño y administrador; a quien compró sin serlo, su pedido le dice a quién pedírselo.
      const puedeActivar = await prisma.staffVenue.findFirst({
        where: { venueId: updated.venueId, staffId: updated.createdById, active: true, role: { in: ['OWNER', 'ADMIN'] } },
        select: { id: true },
      })
      if (!puedeActivar) subirDocumentosBoton = 'Ver mi pedido'
      subirDocumentosUrl = puedeActivar ? buildPaymentActivationUrl(venue.slug) : buildVenueOrderDetailUrl(venue.slug, updated.id)
    }
  } catch (err) {
    // Los correos salen como siempre; el freno de verdad está en `assignSerials`.
    logger.error('avisarPagoAprobado: no se pudo leer si faltan documentos', {
      orderId: updated.id,
      error: err instanceof Error ? err.message : String(err),
    })
  }
  try {
    await emailService.sendTerminalOrderPaymentConfirmed({ order: updated as any, items, subirDocumentosUrl, subirDocumentosBoton })
  } catch (err) {
    logger.error('Failed to send payment-confirmed email', { orderId: updated.id, error: err instanceof Error ? err.message : String(err) })
  }
  try {
    await emailService.sendTerminalOrderSerialAssignmentRequest({
      order: updated as any,
      items,
      ...buildSerialAssignmentUrls(updated.id, serialToken),
      esperaDocumentos,
      sinCuenta,
    })
  } catch (err) {
    logger.error('Failed to send serial-assignment email', { orderId: updated.id, error: err instanceof Error ? err.message : String(err) })
  }
}

/**
 * Al aprobar los documentos: el equipo recibe «ya puedes enviarla» de cada pedido que ya estaba pagado, o por qué todavía no (negocio
 * suspendido, cobro en disputa). De uno que ya se devolvió no sale nada. La liga es nueva porque la del pago dura 30 días y los documentos
 * pueden tardar más. Nunca lanza: no puede tumbar la aprobación.
 */
export async function avisarPedidosPorEnviar(venueId: string): Promise<void> {
  try {
    const pedidos = await prisma.terminalOrder.findMany({
      where: { venueId, paymentStatus: 'PAID', fulfillmentStatus: 'AWAITING_SERIALS' },
      include: { items: true },
      orderBy: { createdAt: 'asc' },
      take: 50, // de UN negocio y sin enviar: hoy uno o dos
    })
    if (pedidos.length === 0) return
    const sinCuenta = !(await getEffectivePaymentConfig(venueId))
    for (const pedido of pedidos) {
      try {
        // Si Stripe no contesta, el correo sale igual: `assignSerials` lo vuelve a preguntar.
        const freno = await porQueNoSale(pedido).catch(() => null)
        if (freno?.devuelto) continue
        await emailService.sendTerminalOrderSerialAssignmentRequest({
          order: pedido as any,
          items: pedido.items,
          ...buildSerialAssignmentUrls(pedido.id, signSerialAssignmentToken(pedido.id)),
          documentosAprobados: true,
          noEnviar: freno?.motivo,
          sinCuenta,
        })
      } catch (err) {
        logger.error('avisarPedidosPorEnviar: falló un correo', {
          orderId: pedido.id,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
  } catch (err) {
    logger.error('avisarPedidosPorEnviar falló', { venueId, error: err instanceof Error ? err.message : String(err) })
  }
}

/** Quién aprueba con depósito (su correo queda en `speiApprovedBy`, como el de ventas en la liga). */
export async function quienAprueba(staffId: string): Promise<{ id: string; email: string }> {
  const s = await prisma.staff.findUnique({ where: { id: staffId }, select: { email: true } })
  return { id: staffId, email: s?.email ?? staffId }
}

/**
 * Planes libres C2: la revisión autenticada de un pedido SPEI con los datos de su depósito (la única forma de pagar uno
 * `CON_DEPOSITO`; la base lo exige). Dos pasos: registrar el abono en su transacción (el dinero comprobado no se pierde con un
 * rollback) y, en otra, aplicarlo al pedido y pagarlo. Un abono ya aplicado a este pedido es `yaEstaba` (respuesta perdida).
 */
export async function aprobarSpeiConDeposito(
  orderId: string,
  staff: { id: string; email: string },
  i: { comprobanteSubidoEn: Date; deposito: DepositoNormalizado },
): Promise<{ pedido: TerminalOrder; yaEstaba: boolean }> {
  const leerPedido = (db: Pick<typeof prisma, 'terminalOrder'>) => db.terminalOrder.findUnique({ where: { id: orderId } })
  // Codex C r1 #1: la misma llave con otro importe deja su caso de dinero (lo abre el envoltorio, con la transacción ya revertida).
  const abono = await conCasoSiElImporteNoCuadra(() =>
    prisma.$transaction(async tx => {
      const pedido = await leerPedido(tx)
      if (!pedido) throw new NotFoundError('Pedido no encontrado')
      if (pedido.paymentMethod !== 'SPEI') throw new ConflictError('Este pedido no es por SPEI', 'PEDIDO_NO_ES_SPEI')
      return registrarAbono(tx, i.deposito, { venueId: pedido.venueId, staffId: staff.id, registradoEnPedidoId: pedido.id })
    }),
  )
  if (abono.destino === 'PEDIDO_TERMINAL' && abono.terminalOrderId === orderId) {
    const pedido = await prisma.terminalOrder.findUniqueOrThrow({ where: { id: orderId } })
    return { pedido, yaEstaba: true }
  }

  const serialToken = signSerialAssignmentToken(orderId)
  const tokenExpires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
  // Codex C r4 #1: si el depósito ya tiene otro destino, el 409 de `darDestino` abre su caso después del rollback.
  const pedido = await conCasoSiElImporteNoCuadra(() =>
    prisma.$transaction(async tx => {
      const actual = await leerPedido(tx)
      if (!actual) throw new NotFoundError('Pedido no encontrado')
      // Codex C r5 #1 y r7 #2: antes que el estado del pedido y el importe, como «Confirmar» y «Devolver» (r14 #3): un depósito ya
      // usado en otro destino se dice tal cual, con su caso. La garantía sigue siendo el CAS de `darDestino`.
      const porQue = await porQueNoSePuede(tx, abono.id, actual.venueId, { tipo: 'PEDIDO_TERMINAL', id: orderId, venueId: actual.venueId })
      if (porQue) throw porQue
      if (actual.paymentStatus !== 'PROOF_UPLOADED')
        throw new ConflictError(`El pedido no tiene comprobante por revisar (estado actual: ${actual.paymentStatus})`, 'SIN_COMPROBANTE')
      if (abono.montoCents !== actual.totalCents)
        throw new ConflictError(
          `El depósito es de ${pesos(abono.montoCents)} y el pedido de ${pesos(actual.totalCents)}. Si falta o sobra, devuélvelo y pide una transferencia por el total`,
          'IMPORTE_NO_CUADRA',
        )
      await darDestino(
        tx,
        abono.id,
        abono.revision,
        { venueId: actual.venueId, staffId: staff.id },
        { destino: 'PEDIDO_TERMINAL', terminalOrderId: orderId },
      )
      const pagado = await tx.terminalOrder.updateMany({
        where: { id: orderId, paymentStatus: 'PROOF_UPLOADED', speiProofUploadedAt: i.comprobanteSubidoEn },
        data: {
          paymentStatus: 'PAID',
          fulfillmentStatus: 'AWAITING_SERIALS',
          speiApprovedAt: new Date(),
          speiApprovedBy: staff.email,
          speiApprovalToken: null,
          speiTokenExpiresAt: null,
          serialAssignmentToken: serialToken,
          serialAssignmentTokenExpiresAt: tokenExpires,
        },
      })
      if (pagado.count !== 1) throw new ConflictError('Subieron otro comprobante: revísalo', 'COMPROBANTE_CAMBIO')
      // La liga del correo (familia A) no audita su PAID en B; este camino sí, con quien aprobó.
      await writeLegacyActivityAuditTx(tx, {
        staffId: staff.id,
        venueId: actual.venueId,
        action: 'PEDIDO_TERMINAL_SPEI_APROBADO',
        entity: 'TerminalOrder',
        entityId: orderId,
        data: { orderNumber: actual.orderNumber, depositoId: abono.id, totalCents: actual.totalCents, aprobadoPor: staff.email },
      })
      return tx.terminalOrder.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } })
    }),
  )

  await avisarPagoAprobado(pedido, pedido.items, serialToken)
  return { pedido, yaEstaba: false }
}

export async function rejectSpei(input: RejectSpeiInput) {
  // La forma del pedido viaja en la misma consulta (Codex C r6 #2), como en la subida.
  const order = await prisma.terminalOrder.findUnique({ where: { id: input.orderId }, omit: { aprobacionSpei: false } })
  if (!order) throw new NotFoundError('Pedido no encontrado')
  exigirComprobanteVigente(order, input)

  const updated = await decidirComprobante(order.id, input, {
    paymentStatus: 'REJECTED',
    speiRejectionReason: input.reason,
    speiApprovedBy: input.rejectedBy,
  })
  // Codex C r6 #2: el rechazo de un comprobante CON_DEPOSITO deja su asiento, como la subida (`logAction` sin esperar, nunca tumba el
  // rechazo). La liga del correo no identifica a una persona y, en un pedido LIGA, no deja asiento; con sesión, siempre.
  const staffId = 'staffId' in input ? input.staffId : null
  if (staffId || order.aprobacionSpei === 'CON_DEPOSITO')
    void logAction({
      staffId,
      venueId: order.venueId,
      action: 'PEDIDO_TERMINAL_COMPROBANTE_RECHAZADO',
      entity: 'TerminalOrder',
      entityId: order.id,
      data: { orderNumber: order.orderNumber, motivo: input.reason, via: staffId ? 'superadmin' : 'liga' },
    })

  // Fire customer rejection email — don't fail the rejection if email fails
  try {
    const baseUrl = process.env.DASHBOARD_URL ?? process.env.FRONTEND_URL ?? process.env.APP_URL ?? 'https://dashboardv2.avoqado.io'
    const venue = await prisma.venue.findUniqueOrThrow({
      where: { id: updated.venueId },
      select: { slug: true },
    })
    const orderDetailUrl = `${baseUrl}/venues/${venue.slug}/tpv/orders/${updated.id}`

    const emailSvc = (await import('@/services/email.service')).default
    await emailSvc.sendTerminalOrderSpeiRejected({
      order: updated as any,
      items: updated.items as any,
      reason: input.reason,
      orderDetailUrl,
    })
  } catch (err) {
    logger.error('rejectSpei: failed to send customer rejection email', {
      orderId: updated.id,
      error: err instanceof Error ? err.message : String(err),
    })
  }

  return updated
}
