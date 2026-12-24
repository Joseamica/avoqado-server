import logger from '@/config/logger'
import { DeviceFormFactor, FulfillmentMode, Prisma, Terminal, TerminalStatus, TerminalType } from '@prisma/client'
import { BadRequestError, ConflictError, NotFoundError } from '../../errors/AppError'
import { normalizeTerminalBrand } from '../../lib/providerDeviceCompatibility'
import { countUpdatedTerminals, lockTerminalRow, scopedTerminalWhere, writeScopedTerminal } from '../shared/terminalScopedWrites'
import { CreateTpvBody, PaginatedTerminalsResponse, UpdateTpvBody } from '../../schemas/dashboard/tpv.schema'
import { venueStartOfDay } from '../../utils/datetime'
import { normalizeTerminalSerialNumber } from '../../utils/terminalSerial'
import prisma from '../../utils/prismaClient'
import { ACTIVATABLE_TERMINAL_TYPES, type DeviceManagementDto, toDeviceManagementDto } from '../device-capabilities.service'
import emailService from '../email.service'
import { logAction } from './activity-log.service'
import { cajaPorDefectoDelNegocio } from '../shared/cajaPorDefecto'
import { subirVersionDeCajas } from '../shared/versionDeCajas'
import { olvidarCajasAbiertas } from '../shared/cajasAbiertasEnMemoria'
import { extrasDeLaFicha, type ExtrasDeLaFicha } from './tpvDetailExtras'
import { venueHasFeatureAccess } from '../access/basePlan.service'
import { esSuperadminDeLaSesion } from '../access/rolVigente'
import { configSinLlaveReservada, sinLlaveReservada } from '@/lib/llaveReservadaSdkPropio'
import { getContext } from '@/observability/executionContext'

/**
 * Aparatos claros, Paso 2: letrero opcional de la lista. Misma regla que `extrasDeLaFicha` (interruptor + plan).
 * Si falla, la lista responde como siempre, sin `areaTickets`.
 */
async function leerValesDeLaLista(venueId: string): Promise<{ enabled: boolean; activeAreaCount: number } | undefined> {
  try {
    const [ajustes, activeAreaCount] = await Promise.all([
      prisma.venueAreaTicketSettings.findUnique({ where: { venueId }, select: { enabled: true } }),
      prisma.fulfillmentArea.count({ where: { venueId, active: true } }),
    ])
    const enabled = Boolean(ajustes?.enabled) && (await venueHasFeatureAccess(venueId, 'AREA_TICKETS'))
    return { enabled, activeAreaCount }
  } catch (error) {
    logger.warn('[Lista de aparatos] no se pudieron leer los vales; se responde sin ellos', { venueId, error })
    return undefined
  }
}

/**
 * Obtiene los datos de las terminales para un venue, con paginación y filtros.
 * @param venueId - El ID del venue.
 * @param page - El número de página actual.
 * @param pageSize - El tamaño de la página.
 * @param filters - Un objeto con filtros opcionales (status, type).
 * @returns Un objeto con la lista de terminales y metadatos de paginación.
 */
export interface TerminalFilters {
  // Legacy single-value filters (kept for backward compat)
  status?: TerminalStatus
  type?: TerminalType
  // Multi-select arrays
  statuses?: TerminalStatus[]
  types?: TerminalType[]
  versions?: string[]
  /** Clase de aparato (teléfono, tablet, POS de mano…). Device registry, 2026-07-28. */
  formFactors?: DeviceFormFactor[]
  // Derived filters
  connections?: Array<'online' | 'offline'>
  activations?: Array<'activated' | 'notActivated'>
  /**
   * Separa hardware provisionado por un admin de dispositivos que aparecieron solos al
   * hacer login. Ambos seleccionados (o ninguno) = sin filtro, igual que los demás.
   */
  origins?: Array<'provisioned' | 'selfRegistered'>
  search?: string
}

const ONLINE_THRESHOLD_MS = 5 * 60 * 1000 // 5 minutes — matches frontend isTerminalOnline()

export async function getTerminalsData(
  venueId: string,
  page: number,
  pageSize: number,
  filters: TerminalFilters,
): Promise<PaginatedTerminalsResponse> {
  // 1. Validar parámetros de entrada
  if (!venueId) {
    throw new NotFoundError('El ID de la sucursal es requerido.')
  }

  // 2. Calcular valores para la consulta de paginación
  const skip = (page - 1) * pageSize
  const take = pageSize

  // 3. Construir la cláusula 'where' para ser reutilizada
  const whereClause: any = { venueId }

  // Status filter (array > legacy single value)
  if (filters.statuses && filters.statuses.length > 0) {
    whereClause.status = { in: filters.statuses }
  } else if (filters.status) {
    whereClause.status = filters.status
  }

  // Type filter (array > legacy single value)
  if (filters.types && filters.types.length > 0) {
    whereClause.type = { in: filters.types }
  } else if (filters.type) {
    whereClause.type = filters.type
  }

  // Version filter
  if (filters.versions && filters.versions.length > 0) {
    whereClause.version = { in: filters.versions }
  }

  // Form factor filter (device registry). Las terminales viejas que nunca reportaron
  // salud tienen formFactor null; se incluyen cuando se filtra por UNKNOWN, porque para
  // el dueño "desconocido" y "sin clasificar" son la misma cosa y esperaría verlas ahí.
  if (filters.formFactors && filters.formFactors.length > 0) {
    whereClause.formFactor = filters.formFactors.includes(DeviceFormFactor.UNKNOWN)
      ? { in: [...filters.formFactors, null] }
      : { in: filters.formFactors }
  }

  // Origin filter: provisionado por admin vs auto-registrado al hacer login.
  // Ambos seleccionados = sin filtro, misma semántica que connections/activations.
  if (filters.origins && filters.origins.length === 1) {
    whereClause.selfRegistered = filters.origins[0] === 'selfRegistered'
  }

  // Activation only exists for explicitly provisioned TPV types. Apply this in
  // Prisma before pagination so self-registered POS devices never look pending.
  // If both options are selected, preserve the existing "all devices" behavior.
  if (filters.activations && filters.activations.length === 1) {
    const onlyOption = filters.activations[0]
    const requestedTypes =
      filters.types && filters.types.length > 0 ? filters.types : filters.type ? [filters.type] : [...ACTIVATABLE_TERMINAL_TYPES]
    whereClause.type = {
      in: requestedTypes.filter(type => (ACTIVATABLE_TERMINAL_TYPES as readonly TerminalType[]).includes(type)),
    }
    if (onlyOption === 'activated') whereClause.activatedAt = { not: null }
    if (onlyOption === 'notActivated') whereClause.activatedAt = null
  }

  // Connection filter (online = status=ACTIVE AND lastHeartbeat within 5min).
  // Same "both selected = all" semantics.
  if (filters.connections && filters.connections.length === 1) {
    const threshold = new Date(Date.now() - ONLINE_THRESHOLD_MS)
    const onlyOption = filters.connections[0]
    if (onlyOption === 'online') {
      whereClause.status = 'ACTIVE'
      whereClause.lastHeartbeat = { gte: threshold }
    } else {
      // offline: status not ACTIVE, OR no heartbeat, OR stale heartbeat
      whereClause.OR = [{ status: { not: 'ACTIVE' } }, { lastHeartbeat: null }, { lastHeartbeat: { lt: threshold } }]
    }
  }

  // Search filter: matches name, serialNumber or version (case-insensitive)
  if (filters.search && filters.search.trim().length > 0) {
    const term = filters.search.trim()
    const searchOr = [
      { name: { contains: term, mode: 'insensitive' as const } },
      { serialNumber: { contains: term, mode: 'insensitive' as const } },
      { version: { contains: term, mode: 'insensitive' as const } },
    ]
    // Compose with existing OR if connection filter already set one
    whereClause.AND = [{ OR: whereClause.OR ?? undefined }, { OR: searchOr }].filter((c: any) => c.OR !== undefined)
    if (whereClause.AND.length === 0) {
      whereClause.OR = searchOr
      delete whereClause.AND
    } else {
      delete whereClause.OR
    }
  }

  // 4. Ejecutar las consultas a la base de datos en paralelo
  const [terminals, total] = await prisma.$transaction([
    prisma.terminal.findMany({
      where: whereClause,
      orderBy: [{ name: 'asc' }, { id: 'asc' }], // alfabético; el id desempata nombres repetidos entre páginas
      skip,
      take,
      include: {
        fulfillmentArea: { select: { id: true, name: true, active: true, sendsComanda: true, fulfillmentMode: true } },
      },
    }),
    prisma.terminal.count({
      where: whereClause,
    }),
  ])

  // 5. Fetch today's payment stats per terminal (grouped aggregate)
  const terminalIds = terminals.map(t => t.id)
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  const todayStart = venueStartOfDay(venue?.timezone || 'America/Mexico_City')

  const paymentStats =
    terminalIds.length > 0
      ? await prisma.payment.groupBy({
          by: ['terminalId'],
          where: {
            terminalId: { in: terminalIds },
            status: 'COMPLETED',
            createdAt: { gte: todayStart },
          },
          _sum: { amount: true, tipAmount: true },
          _count: true,
        })
      : []

  const statsMap = new Map(
    paymentStats.map(s => [
      s.terminalId,
      {
        todayPaymentCount: s._count,
        todayPaymentTotal: Number(s._sum.amount || 0) + Number(s._sum.tipAmount || 0),
        todayPaymentSubtotal: Number(s._sum.amount || 0),
        todayTipTotal: Number(s._sum.tipAmount || 0),
      },
    ]),
  )

  const projectionNow = new Date()
  const terminalsWithStats = terminals.map(t =>
    toDeviceManagementDto(
      {
        ...t,
        ...(statsMap.get(t.id) || { todayPaymentCount: 0, todayPaymentTotal: 0, todayPaymentSubtotal: 0, todayTipTotal: 0 }),
      },
      { now: projectionNow },
    ),
  )

  const areaTickets = await leerValesDeLaLista(venueId)

  // 6. Estructurar y devolver la respuesta final
  return {
    data: terminalsWithStats,
    meta: {
      total,
      page,
      pageSize,
      pageCount: Math.ceil(total / pageSize),
    },
    ...(areaTickets ? { areaTickets } : {}),
  }
}

/**
 * Obtiene una terminal específica por ID y venueId.
 * @param venueId - El ID del venue.
 * @param tpvId - El ID de la terminal.
 * @returns La terminal encontrada.
 */
export async function getTpvById(
  venueId: string,
  tpvId: string,
): Promise<
  DeviceManagementDto<
    Terminal & {
      fulfillmentArea: { id: string; name: string; sendsComanda: boolean; active: boolean; fulfillmentMode: FulfillmentMode } | null
    }
  > &
    ExtrasDeLaFicha
> {
  // 1. Validar parámetros de entrada
  if (!venueId) {
    throw new NotFoundError('El ID de la sucursal es requerido.')
  }
  if (!tpvId) {
    throw new NotFoundError('El ID del TPV es requerido.')
  }

  // 2. Buscar la terminal en la base de datos
  const terminal = await prisma.terminal.findFirst({
    where: {
      id: tpvId,
      venueId: venueId,
    },
    // Aparatos claros: el área que emite y si manda comanda, para el letrero de arriba de la ficha (campo nuevo, opcional).
    include: { fulfillmentArea: { select: { id: true, name: true, sendsComanda: true, active: true, fulfillmentMode: true } } },
    // Cómo dibuja el POS de Windows (hz:a5fa2439:D1), tal cual está guardado: sólo esta ficha lo pide; el cliente lo omite en las demás.
    omit: { deviceDiagnostics: false },
  })

  // 3. Verificar si la terminal existe
  if (!terminal) {
    throw new NotFoundError(`Terminal con ID ${tpvId} no encontrada en la sucursal ${venueId}.`)
  }

  return { ...toDeviceManagementDto(terminal), ...(await extrasDeLaFicha(venueId, terminal)) }
}

export interface UpdateTpvActor {
  staffId?: string
  /** Rol efectivo de quien edita. Sólo SUPERADMIN convierte «Estado: Activa» en activación (ver updateTpv). */
  role?: string
}

/** El formulario manda la configuración como texto JSON; se guarda como objeto o se rechaza. */
function parseTerminalConfig(config: unknown): Prisma.InputJsonValue {
  let parsed: unknown = config
  if (typeof config === 'string') {
    try {
      parsed = JSON.parse(config)
    } catch {
      throw new BadRequestError('La configuración no es un JSON válido.')
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BadRequestError('La configuración debe ser un objeto JSON.')
  }
  return parsed as Prisma.InputJsonValue
}

/**
 * Actualiza una terminal específica. Sólo escribe los campos de UPDATABLE_TPV_FIELDS y sólo si la
 * terminal sigue perteneciendo al venue.
 * @param venueId - El ID del venue.
 * @param tpvId - El ID de la terminal.
 * @param updateData - Los datos a actualizar; cualquier otra llave se descarta.
 * @param actor - Quién hace el cambio, para la bitácora.
 * @returns La terminal actualizada.
 */
export async function updateTpv(venueId: string, tpvId: string, updateData: UpdateTpvBody, actor: UpdateTpvActor = {}): Promise<Terminal> {
  // 1. Validar parámetros de entrada
  if (!venueId) {
    throw new NotFoundError('El ID de la sucursal es requerido.')
  }
  if (!tpvId) {
    throw new NotFoundError('El ID del TPV es requerido.')
  }

  // 2. Verificar que la terminal existe y pertenece al venue
  const existingTerminal = await prisma.terminal.findFirst({
    where: {
      id: tpvId,
      venueId: venueId,
    },
    select: { id: true, type: true, serialNumber: true, activatedAt: true },
  })

  if (!existingTerminal) {
    throw new NotFoundError(`Terminal con ID ${tpvId} no encontrada en la sucursal ${venueId}.`)
  }

  // 3. 🔴 Sólo los campos editables llegan a Prisma, venga de donde venga la llamada (auditoría de
  // Codex, 2026-09-16, D1). Antes se hacía `{ ...updateData }`: `venueId`, `assignedMerchantIds` o
  // `deviceUid` viajaban tal cual. La lista es UPDATABLE_TPV_FIELDS (tpv.schema.ts).
  const data: Prisma.TerminalUncheckedUpdateInput = {}
  if (updateData.name !== undefined) data.name = updateData.name
  if (updateData.type !== undefined) data.type = updateData.type
  // Varias cajas (D-M18, Codex r1 #11): otro tipo de aparato toma la caja que le toca a ese tipo en su sucursal.
  if (updateData.type !== undefined && updateData.type !== existingTerminal.type) {
    const caja = await cajaPorDefectoDelNegocio(prisma, venueId, updateData.type)
    data.cashRegisterId = caja.cashRegisterId
    data.sinCaja = caja.sinCaja
  }
  if (updateData.status !== undefined) data.status = updateData.status
  // Un superadmin que pone «Activa» a una terminal que nunca se activó la ACTIVA: se sella `activatedAt`, igual que en
  // su propia ruta (terminals.superadmin.service). Sin esto la terminal decía «Activa» y seguía pidiendo código. Sólo el
  // superadmin: dueños y gerentes también entran aquí con `tpv:update`, y para ellos el código de activación es el candado.
  // hz:0817eb11:D6: «superadmin» lo confirma la base, no el token (24 h): quien ya no lo es no se salta el código.
  if (
    updateData.status === TerminalStatus.ACTIVE &&
    !existingTerminal.activatedAt &&
    (await esSuperadminDeLaSesion({ userId: actor.staffId, role: actor.role }))
  ) {
    data.activatedAt = new Date()
    data.activatedBy = actor.staffId ?? null
  }
  if (updateData.model !== undefined) data.model = updateData.model
  if (updateData.customerDisplayInverted !== undefined) data.customerDisplayInverted = updateData.customerDisplayInverted
  // Una marca como «Nexgo» deja a la terminal sin AngelPay en silencio: se guarda la forma canónica.
  if (updateData.brand !== undefined) data.brand = normalizeTerminalBrand(updateData.brand)
  if (updateData.config !== undefined) data.config = configSinLlaveReservada(parseTerminalConfig(updateData.config))
  if (updateData.serialNumber !== undefined) {
    // El formulario reenvía la serie que ya tenía: ésa no se toca, ni siquiera para normalizarla, porque
    // la terminal se autentica con ella. Una serie NUEVA se normaliza igual que al crear la terminal.
    const requested = updateData.serialNumber.trim()
    if (requested !== existingTerminal.serialNumber) {
      const normalized = normalizeTerminalSerialNumber(requested, updateData.type ?? existingTerminal.type)
      if (normalized !== existingTerminal.serialNumber) data.serialNumber = normalized
    }
  }
  const updatedFields = Object.keys(data).sort()
  data.updatedAt = new Date()

  // 4. Actualizar la terminal, acotada a su negocio: si se mudó entre la lectura y la escritura, no se escribe.
  let updatedTerminal: Terminal
  // hz:de3ca3e4:D1 (salida A, S1; Codex plan r2 #1): si el cambio de tipo le cambió la caja, el número de las cajas de la sucursal
  // sube en la MISMA transacción, como última escritura.
  const cambiaLaCaja = 'cashRegisterId' in data || 'sinCaja' in data
  try {
    updatedTerminal = cambiaLaCaja
      ? await prisma.$transaction(async tx => {
          const t = await tx.terminal.update({ where: { id: tpvId, venueId }, data })
          await subirVersionDeCajas(tx, venueId)
          return t
        })
      : await prisma.terminal.update({
          where: {
            id: tpvId,
            venueId,
          },
          data,
        })
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
      throw new NotFoundError(`Terminal con ID ${tpvId} no encontrada en la sucursal ${venueId}.`)
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ConflictError('Ya existe otra terminal con esa serie.', 'TERMINAL_SERIAL_TAKEN')
    }
    throw error
  }
  // Codex plan r3 #1: después del commit, la foto de las cajas guardada todavía trae al aparato en su caja de antes.
  if (cambiaLaCaja) olvidarCajasAbiertas(venueId)

  logAction({
    venueId,
    staffId: actor.staffId,
    action: 'TPV_UPDATED',
    entity: 'Terminal',
    entityId: updatedTerminal.id,
    // Sólo los nombres de los campos: la configuración puede traer datos que no van a la bitácora.
    data: { name: updatedTerminal.name, updatedFields },
  })

  return updatedTerminal
}

/**
 * Crea una nueva terminal (TPV) para un venue.
 */
export async function createTpv(venueId: string, payload: CreateTpvBody): Promise<Terminal> {
  if (!venueId) throw new NotFoundError('El ID de la sucursal es requerido.')
  const { name, serialNumber, status } = payload
  if (!name) {
    throw new NotFoundError('Nombre es requerido')
  }

  const terminalType = (payload.type as TerminalType) || TerminalType.TPV_ANDROID
  const normalizedSerialNumber = serialNumber ? normalizeTerminalSerialNumber(serialNumber, terminalType) : null

  // If serial number is provided, ensure it's unique
  if (normalizedSerialNumber) {
    const existing = await prisma.terminal.findUnique({ where: { serialNumber: normalizedSerialNumber } })
    if (existing) {
      throw new NotFoundError(`Ya existe un terminal con número de serie ${normalizedSerialNumber}`)
    }
  }

  const created = await prisma.terminal.create({
    data: {
      venueId,
      name,
      serialNumber: normalizedSerialNumber,
      type: terminalType,
      sinCaja: (await cajaPorDefectoDelNegocio(prisma, venueId, terminalType)).sinCaja,
      status: (status as any) || TerminalStatus.INACTIVE,
      config: configSinLlaveReservada(payload.config) as any,
    },
  })

  // Check if this is a purchase order (config contains purchaseOrder data)
  const config = payload.config as any
  if (config?.purchaseOrder) {
    const purchaseOrder = config.purchaseOrder

    // Send purchase confirmation and admin notification emails
    // Only send for the first terminal (sendEmail flag set to true by frontend)
    if (purchaseOrder.sendEmail && purchaseOrder.shipping?.contactEmail) {
      // Get venue info for email
      const venue = await prisma.venue.findUnique({
        where: { id: venueId },
        select: { name: true },
      })

      const emailData = {
        venueName: venue?.name || 'Tu restaurante',
        contactName: purchaseOrder.shipping.contactName || 'Cliente',
        contactEmail: purchaseOrder.shipping.contactEmail || '',
        quantity: purchaseOrder.quantity || 1,
        productName: purchaseOrder.product?.name || 'Terminal PAX A910S',
        productPrice: purchaseOrder.product?.price || 349,
        shippingAddress: purchaseOrder.shipping.address || '',
        shippingCity: purchaseOrder.shipping.city || '',
        shippingState: purchaseOrder.shipping.state || '',
        shippingPostalCode: purchaseOrder.shipping.postalCode || '',
        shippingCountry: purchaseOrder.shipping.country || '',
        shippingSpeed: purchaseOrder.shipping.shippingSpeed || 'standard',
        subtotal: (purchaseOrder.product?.price || 349) * (purchaseOrder.quantity || 1),
        shippingCost:
          purchaseOrder.shipping.shippingSpeed === 'express' ? 15 : purchaseOrder.shipping.shippingSpeed === 'overnight' ? 35 : 0,
        tax: purchaseOrder.totalAmount ? (purchaseOrder.totalAmount * 0.16) / 1.16 : 0,
        totalAmount: purchaseOrder.totalAmount || 0,
        currency: purchaseOrder.currency || 'USD',
        orderDate: purchaseOrder.orderDate || new Date().toISOString(),
      }

      try {
        // Send customer confirmation email
        await emailService.sendTerminalPurchaseEmail(purchaseOrder.shipping.contactEmail, emailData)
        logger.info(`Purchase confirmation email sent to ${purchaseOrder.shipping.contactEmail}`)

        // Send admin notification email
        await emailService.sendTerminalPurchaseAdminNotification(emailData)
        logger.info(`Purchase admin notification sent`)
      } catch (error) {
        logger.error('Failed to send purchase emails:', error)
        // Don't fail the terminal creation if email fails
      }
    }
  }

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'TPV_CREATED',
    entity: 'Terminal',
    entityId: created.id,
    data: { name: created.name },
  })

  return created
}

/**
 * Elimina una terminal específica.
 * IMPORTANT: Solo permite eliminar terminales que NO estén activadas.
 * Terminales activadas deben ser marcadas como RETIRED en lugar de eliminadas.
 *
 * @param venueId - El ID del venue.
 * @param tpvId - El ID de la terminal.
 * @returns void
 */
export async function deleteTpv(venueId: string, tpvId: string): Promise<void> {
  // 1. Validar parámetros de entrada
  if (!venueId) {
    throw new NotFoundError('El ID de la sucursal es requerido.')
  }
  if (!tpvId) {
    throw new NotFoundError('El ID del TPV es requerido.')
  }

  // 2. Verificar que la terminal existe y pertenece al venue
  const existingTerminal = await prisma.terminal.findFirst({
    where: {
      id: tpvId,
      venueId: venueId,
    },
  })

  if (!existingTerminal) {
    throw new NotFoundError(`Terminal con ID ${tpvId} no encontrada en la sucursal ${venueId}.`)
  }

  // 3. SECURITY: No permitir eliminar terminales activadas
  // Square/Toast pattern: Terminales activadas deben ser RETIRED, no eliminadas
  // Esto previene eliminar dispositivos que tienen datos históricos importantes
  if (existingTerminal.activatedAt) {
    throw new BadRequestError(`No se puede eliminar una terminal activada. Use el estado RETIRED para desactivar terminales en uso.`)
  }

  // 3b. SECURITY (device registry, 2026-07-28): tampoco se borra un dispositivo que se
  // registró solo, ni ninguno que ya tenga historial de ventas.
  //
  // Por qué hacía falta: `activatedAt` sólo lo sella el flujo de activación de las PAX.
  // Un teléfono o un Sunmi que se auto-registra al hacer login nace con `activatedAt`
  // en null, así que el guard de arriba NO lo cubría — se podía borrar en duro un
  // aparato que llevaba semanas cobrando.
  //
  // Las FK de Order.terminalId y Payment.terminalId son ON DELETE SET NULL: borrar no
  // destruye las ventas, pero deja cada orden y cada pago SIN dispositivo, y eso no se
  // puede reconstruir. La atribución por dispositivo se pierde en silencio y para
  // siempre. Retirar (RETIRED) conserva el vínculo y logra lo mismo para el dueño.
  if (existingTerminal.selfRegistered) {
    throw new BadRequestError(
      `No se puede eliminar un dispositivo que se registró al iniciar sesión. Use el estado RETIRED para darlo de baja y conservar el historial de ventas.`,
    )
  }

  const [orderCount, paymentCount] = await Promise.all([
    prisma.order.count({ where: { terminalId: tpvId } }),
    prisma.payment.count({ where: { terminalId: tpvId } }),
  ])

  if (orderCount > 0 || paymentCount > 0) {
    throw new BadRequestError(
      `No se puede eliminar una terminal con historial (${orderCount} órdenes, ${paymentCount} pagos). Use el estado RETIRED para darla de baja sin perder la atribución de esas ventas.`,
    )
  }

  // 4. Eliminar la terminal, acotada al venue con el que se leyó: si se mudó a otro negocio entre la lectura y el
  //    borrado, el negocio anterior ya no puede borrarla (auditoría de Codex, 4ª ronda, 2026-09-17).
  await writeScopedTerminal(
    () => prisma.terminal.delete({ where: scopedTerminalWhere(tpvId, { venueId }) }),
    `Terminal con ID ${tpvId} no encontrada en la sucursal ${venueId}.`,
  )

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'TPV_DELETED',
    entity: 'Terminal',
    entityId: tpvId,
    data: { name: existingTerminal.name },
  })

  logger.info(`Terminal ${tpvId} eliminada del venue ${venueId}`)
}

/**
 * Desactiva una terminal (limpia activatedAt para permitir reactivación).
 * SUPERADMIN only: Permite regenerar código de activación para terminales activadas.
 *
 * @param venueId - El ID del venue.
 * @param tpvId - El ID de la terminal.
 * @returns La terminal desactivada.
 */
export async function deactivateTpv(venueId: string, tpvId: string): Promise<Terminal> {
  // 1. Validar parámetros de entrada
  if (!venueId) {
    throw new NotFoundError('El ID de la sucursal es requerido.')
  }
  if (!tpvId) {
    throw new NotFoundError('El ID del TPV es requerido.')
  }

  // 2. Verificar que la terminal existe y pertenece al venue
  const existingTerminal = await prisma.terminal.findFirst({
    where: {
      id: tpvId,
      venueId: venueId,
    },
  })

  if (!existingTerminal) {
    throw new NotFoundError(`Terminal con ID ${tpvId} no encontrada en la sucursal ${venueId}.`)
  }

  // 3. Verificar que la terminal está activada
  if (!existingTerminal.activatedAt) {
    throw new BadRequestError(`La terminal no está activada. No se puede desactivar una terminal que no está activada.`)
  }

  // 4. Limpiar activatedAt para permitir reactivación
  const deactivatedTerminal = await prisma.terminal.update({
    where: {
      id: tpvId,
    },
    data: {
      activatedAt: null,
      updatedAt: new Date(),
    },
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'TPV_DEACTIVATED',
    entity: 'Terminal',
    entityId: tpvId,
    data: { name: deactivatedTerminal.name },
  })

  logger.info(`Terminal ${tpvId} desactivada en venue ${venueId}. Se puede generar nuevo código de activación.`)

  return deactivatedTerminal
}

/**
 * TPV Settings interface - Matches frontend TpvSettings type
 */
export interface TpvSettings {
  showReviewScreen: boolean
  showTipScreen: boolean
  showReceiptScreen: boolean
  defaultTipPercentage: number | null
  tipSuggestions: number[]
  requirePinLogin: boolean
  // Card payment server-decoupling kill-switch.
  // true (default) = require Avoqado backend reachable before a card charge (legacy/safe).
  // false = allow the charge to proceed offline (goes straight to Blumon, records via offline queue).
  requireAvoqadoServerForCardPayment: boolean
  // Step 4: Sale Verification (for retail/telecomunicaciones venues)
  showVerificationScreen: boolean
  requireVerificationPhoto: boolean
  requireVerificationBarcode: boolean
  // Attendance verification (clock-in/out with photo + GPS)
  requireClockInPhoto: boolean // When true, GPS captured automatically with photo
  requireClockOutPhoto: boolean // When true, GPS captured automatically with photo
  requireClockInToLogin: boolean // When true, staff must have active clock-in to login
  // Kiosk Mode
  kioskModeEnabled: boolean // When true, terminal can enter self-service kiosk mode
  kioskDefaultMerchantId: string | null // Default merchant for kiosk mode (null = show selection)
  // Home screen button visibility
  showQuickPayment: boolean
  showOrderManagement: boolean
  showReports: boolean
  showPayments: boolean
  showSupport: boolean
  showGoals: boolean
  showMessages: boolean
  showTrainings: boolean
  showCheckout: boolean
  // Evidence rules (PlayTelecom — boolean toggles)
  requireDepositPhoto?: boolean
  requireFacadePhoto?: boolean
  // Module toggles for TPV
  enableCashPayments?: boolean
  enableCardPayments?: boolean
  enableBarcodeScanner?: boolean
  enableSerializedInventory?: boolean
  // Venue-level attendance toggle (sets requireClockInPhoto + requireClockInToLogin)
  attendanceTracking?: boolean
  // Cellular Failover (experimental — TPV auto-switches to cellular on bad Wi-Fi)
  // Mode: OFF (disabled) | MANUAL_TOGGLE (user opts in per session)
  //       | AUTO_SHADOW (log only, no switch) | AUTO_ENFORCED (auto-switch on bad readings)
  cellularFailoverMode: 'OFF' | 'MANUAL_TOGGLE' | 'AUTO_SHADOW' | 'AUTO_ENFORCED'
  cellularFailoverBadReadingsThreshold: number // consecutive bad readings to trigger switch (>=1)
  cellularFailoverCooldownSeconds: number // min seconds between switches (>=0)
  cellularFailoverMinCellHoldSeconds: number // min time to hold cellular after switching (>=0)
  // La libreta (write-ahead payment ledger) — OFF by default, canary per venue
  paymentLedgerMode: 'OFF' | 'SHADOW' | 'ACTIVE'
}

/**
 * Default TPV settings - Applied when no custom settings exist
 */
const DEFAULT_TPV_SETTINGS: TpvSettings = {
  showReviewScreen: true,
  showTipScreen: true,
  showReceiptScreen: true,
  defaultTipPercentage: null,
  tipSuggestions: [10, 15, 20],
  requirePinLogin: false,
  // Card payment kill-switch: default true (require backend before charge — legacy/safe behavior)
  requireAvoqadoServerForCardPayment: true,
  // Step 4: Verification disabled by default (only for retail/telecomunicaciones)
  showVerificationScreen: false,
  requireVerificationPhoto: false,
  requireVerificationBarcode: false,
  // Attendance verification disabled by default
  requireClockInPhoto: false,
  requireClockOutPhoto: false,
  requireClockInToLogin: false,
  // Kiosk Mode disabled by default
  kioskModeEnabled: false,
  kioskDefaultMerchantId: null, // null = show merchant selection screen
  // Home screen buttons enabled by default
  showQuickPayment: true,
  // "Órdenes" hidden by default — order management is restaurant-oriented and off
  // for the retail/appointment-services ICP; a venue that needs it opts in explicitly.
  showOrderManagement: false,
  showReports: true,
  showPayments: true,
  showSupport: true,
  showGoals: true,
  showMessages: true,
  showTrainings: true,
  showCheckout: true,
  // Cellular Failover — OFF by default for canary-style rollout
  cellularFailoverMode: 'OFF',
  cellularFailoverBadReadingsThreshold: 3,
  cellularFailoverCooldownSeconds: 60,
  cellularFailoverMinCellHoldSeconds: 120,
  // La libreta (write-ahead payment ledger) — SHADOW por default. Observacional
  // (runCatching — no altera el flujo del cobro), validada en device 2.7.1 (máquina de
  // estados + migración + crash-en-ventana-Mindform), y REVERSIBLE al instante (flip a OFF).
  // Terminales pre-2.7.1 ignoran el campo y la activan al actualizar; OFF explícito por venue la apaga.
  paymentLedgerMode: 'SHADOW',
}

/**
 * Acota una operación de ajustes a UNA terminal de UN venue.
 *
 * `venueId` llega de las rutas del dashboard (el venue real de la terminal, ya autorizado): con él,
 * lecturas y escrituras filtran por `{ id, venueId }` y una terminal ajena es indistinguible de una
 * inexistente. Los llamadores internos que ya resolvieron la terminal dentro de su venue (el POS
 * móvil, el alta de superadmin) lo omiten. `staffId` es el autor para la bitácora.
 */
export interface TerminalSettingsScope {
  venueId?: string
  staffId?: string
  /** Desde dónde se cambió, para la bitácora: `'pos'` (la app, en su propia ficha) o el default. */
  source?: 'pos' | 'dashboard'
  /** El aparato que lo cambió, cuando vino del POS. */
  deviceUid?: string
}

/** Tiempos explícitos de las transacciones con candado de los ajustes (S1 de F1), los mismos del diseño de la pantalla del cliente. */
const OPCIONES_DE_TRANSACCION_DE_AJUSTES = { timeout: 15_000, maxWait: 5_000 } as const

function terminalWhere(tpvId: string, scope: TerminalSettingsScope): { id: string; venueId?: string } {
  return scope.venueId ? { id: tpvId, venueId: scope.venueId } : { id: tpvId }
}

/**
 * Lo ÚNICO que escriben los ajustes de una terminal.
 */
interface ScopedTerminalSettingsWrite {
  config: Prisma.TerminalUpdateInput['config']
  configOverrides: Prisma.TerminalUpdateInput['configOverrides']
}

/**
 * Escribe la terminal con la MISMA condición con la que se leyó. Si otro proceso la movió de
 * venue (o la borró) entre la lectura y la escritura, la base rechaza el update con P2025: eso es
 * «esta terminal ya no existe aquí» (404), no un error del servidor.
 *
 * 🔴 El objeto de Prisma se arma campo por campo AQUÍ DENTRO (Task 10): aunque un llamador pasara más llaves
 * (TypeScript lo admite si llegan por una variable), no viajan. Mover una terminal de negocio es trabajo de los
 * escritores inventariados, que borran antes el diseño de la pantalla del cliente (`borrarDisenoAlCambiarDeNegocio`);
 * la prueba de arquitectura (`tests/unit/architecture/terminalVenueWriters.test.ts`) lee este `data` literal y
 * falla si alguien lo vuelve a abrir.
 */
async function updateScopedTerminal(
  cliente: Prisma.TransactionClient,
  tpvId: string,
  scope: TerminalSettingsScope,
  campos: ScopedTerminalSettingsWrite,
): Promise<void> {
  try {
    await cliente.terminal.update({
      where: terminalWhere(tpvId, scope),
      data: { config: campos.config, configOverrides: campos.configOverrides, updatedAt: new Date() },
    })
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
      throw new NotFoundError(`Terminal con ID ${tpvId} no encontrada.`)
    }
    throw error
  }
}

/**
 * Get TPV settings for a specific terminal
 * Returns default settings if none exist
 */
export async function getTpvSettings(
  tpvId: string,
  scope: TerminalSettingsScope = {},
): Promise<TpvSettings & { trackPromoterLocationOverride: boolean | null }> {
  const terminal = await prisma.terminal.findUnique({
    where: terminalWhere(tpvId, scope),
    select: { config: true, configOverrides: true },
  })

  if (!terminal) {
    throw new NotFoundError(`Terminal con ID ${tpvId} no encontrada.`)
  }

  // If config exists and has settings property, return it merged with defaults.
  // `inHouseSdkEnabled` es RESERVADA (SDK propio): la verdad es la columna; el eco de un aparato viejo en su JSON no se
  // devuelve. Este lector lo comparten el DASHBOARD, el SUPERADMIN y el POS móvil.
  const savedSettings = sinLlaveReservada((terminal.config as any)?.settings || {})
  const existingOverrides = (terminal.configOverrides as Record<string, any>) || {}
  // Tri-state per-terminal override for promoter location tracking (absent = inherit venue flag).
  // Surfaced separately from TpvSettings so the dashboard editor can render the explicit
  // on/off/inherit control instead of a plain boolean.
  const trackPromoterLocationOverride: boolean | null =
    typeof existingOverrides.trackPromoterLocation === 'boolean' ? existingOverrides.trackPromoterLocation : null

  return {
    ...DEFAULT_TPV_SETTINGS,
    ...savedSettings,
    trackPromoterLocationOverride,
  }
}

/**
 * Update TPV settings for a specific terminal.
 * Computes the diff against org defaults and stores only overrides in configOverrides.
 * Full merged settings are saved to config.settings for TPV Android compatibility.
 *
 * `trackPromoterLocation` is handled OUTSIDE the diff mechanism: it is a tri-state
 * per-terminal override (absent = inherit venue flag, true = always track, false = never
 * track) that lives only in Terminal.configOverrides, never in Terminal.config.settings —
 * a diff-based override can't express "explicitly false" because a value equal to the org
 * default would silently vanish and be re-read as "inherit". Mirrors how
 * `updateVenueTpvSettings` destructures it out of the venue-level settings blob.
 */
export async function updateTpvSettings(
  tpvId: string,
  settingsUpdate: Partial<TpvSettings> & { trackPromoterLocation?: boolean | null },
  scope: TerminalSettingsScope = {},
): Promise<TpvSettings> {
  // Pull trackPromoterLocation out before it ever touches config.settings / the diff.
  const { trackPromoterLocation, ...restSettingsUpdate } = settingsUpdate

  // 🔴 Leer y escribir BAJO el candado de la fila (S1 de F1, Codex F1 r1 #2). Antes se leía fuera de toda transacción y se
  // escribía el JSON COMPLETO: dos guardados de llaves distintas (dos pestañas, o el POS y el dashboard) leían lo mismo y
  // el segundo devolvía la llave del primero a su valor viejo, con 200 para los dos. `lockTerminalRow` es el MISMO candado
  // del diseño de la pantalla del cliente y del gancho del cambio de negocio.
  const { venueId, newSettings, overrides } = await prisma.$transaction(async tx => {
    const bloqueada = await lockTerminalRow(tx, tpvId)
    // Revalidación bajo el candado: si se mudó de negocio mientras esperábamos, el mismo 404 de siempre.
    if (!bloqueada || (scope.venueId !== undefined && bloqueada.venueId !== scope.venueId)) {
      throw new NotFoundError(`Terminal con ID ${tpvId} no encontrada.`)
    }

    // 1. Get terminal with venue → org relationship for org defaults lookup (ya con el candado)
    const terminal = await tx.terminal.findUnique({
      where: terminalWhere(tpvId, scope),
      select: { venueId: true, config: true, configOverrides: true, venue: { select: { organizationId: true } } },
    })
    if (!terminal) {
      throw new NotFoundError(`Terminal con ID ${tpvId} no encontrada.`)
    }

    // 2. Get org defaults (if org exists)
    const orgDefaults = await getOrgDefaultsForTerminal(terminal.venue.organizationId, tx)

    // 3. Build full merged settings
    const existingConfig = (terminal.config as any) || {}
    const existingSettings = existingConfig.settings || {}
    // La llave reservada del SDK propio no entra ni de lo guardado ni de lo que llega: sin ella aquí, tampoco va a las
    // excepciones (se calculan de esto) ni a la respuesta.
    const newSettings = sinLlaveReservada({
      ...DEFAULT_TPV_SETTINGS,
      ...existingSettings,
      ...restSettingsUpdate,
    }) as TpvSettings

    // 4. Compute overrides: only fields that differ from org defaults
    const baseSettings = { ...DEFAULT_TPV_SETTINGS, ...orgDefaults }
    const overrides = computeOverrides(newSettings, baseSettings)

    // 4b. Tri-state trackPromoterLocation override (explicit, not diff-based):
    //   true/false → set the override explicitly
    //   null       → explicit "clear the override" (back to inherit)
    //   undefined  → untouched by this call; preserve whatever override already existed so an
    //                unrelated settings save doesn't silently wipe it
    const prevOverrides = (terminal.configOverrides as Record<string, any>) || {}
    if (trackPromoterLocation === true || trackPromoterLocation === false) {
      overrides.trackPromoterLocation = trackPromoterLocation
    } else if (trackPromoterLocation === null) {
      delete overrides.trackPromoterLocation
    } else if (prevOverrides.trackPromoterLocation !== undefined) {
      overrides.trackPromoterLocation = prevOverrides.trackPromoterLocation
    }

    // 5. Save full merged config.settings (TPV Android compat) + configOverrides (diff only)
    await updateScopedTerminal(tx, tpvId, scope, {
      config: { ...existingConfig, settings: newSettings },
      // Una COPIA propia: una llave colada como propiedad heredada (`__proto__` en el cuerpo) no llega a Prisma.
      configOverrides: Object.keys(overrides).length > 0 ? sinLlaveReservada(overrides) : Prisma.JsonNull,
    })

    return { venueId: terminal.venueId, newSettings, overrides }
  }, OPCIONES_DE_TRANSACCION_DE_AJUSTES)

  // La bitácora va DESPUÉS del commit y fuera de la transacción: `logAction` nunca lanza y no puede tumbar un guardado
  // confirmado, ni quedar escrita si el guardado se deshace.
  logAction({
    staffId: scope.staffId,
    venueId,
    action: 'TPV_SETTINGS_UPDATED',
    entity: 'Terminal',
    entityId: tpvId,
    // QUÉ cambió y desde dónde. Sin esto la bitácora del dueño dice «alguien cambió los ajustes
    // de esta terminal» y no sirve para responder «¿quién apagó la propina de la tablet?».
    // `source` lo pasa el carril que llamó (el POS manda 'pos'; el dashboard, nada ⇒ 'dashboard').
    data: { changes: restSettingsUpdate, source: scope.source ?? 'dashboard', ...(scope.deviceUid ? { deviceUid: scope.deviceUid } : {}) },
  })

  logger.info(`TPV settings updated for terminal ${tpvId}`, {
    overrides: Object.keys(overrides),
    overrideCount: Object.keys(overrides).length,
  })

  return newSettings
}

/**
 * Get org-level TPV defaults for a terminal's organization.
 * Returns the settings JSON from OrganizationAttendanceConfig, or empty object.
 * `cliente` es la transacción de quien ya tiene el candado de la terminal (`updateTpvSettings`); los demás llamadores
 * no lo pasan y leen con el cliente global, como siempre.
 */
export async function getOrgDefaultsForTerminal(
  organizationId: string | null,
  cliente: Prisma.TransactionClient = prisma,
): Promise<Record<string, any>> {
  if (!organizationId) return {}
  const config = await cliente.organizationAttendanceConfig.findUnique({ where: { organizationId }, select: { settings: true } })
  return (config?.settings as Record<string, any>) || {}
}

/**
 * Compute the diff between terminal settings and org base settings.
 * Returns only the fields that differ (the overrides).
 * kioskDefaultMerchantId is always included if non-null (always per-terminal).
 */
export function computeOverrides(terminalSettings: Record<string, any>, baseSettings: Record<string, any>): Record<string, any> {
  const overrides: Record<string, any> = {}
  for (const [key, value] of Object.entries(terminalSettings)) {
    // kioskDefaultMerchantId is always per-terminal
    if (key === 'kioskDefaultMerchantId') {
      if (value != null) overrides[key] = value
      continue
    }
    // Only store if different from base
    if (JSON.stringify(value) !== JSON.stringify(baseSettings[key])) {
      overrides[key] = value
    }
  }
  return overrides
}

/**
 * Reset a terminal's settings to org defaults.
 * Clears configOverrides and recomputes config.settings from org defaults.
 */
export async function resetTerminalToDefaults(tpvId: string, scope: TerminalSettingsScope = {}): Promise<TpvSettings> {
  const terminal = await prisma.terminal.findUnique({
    where: terminalWhere(tpvId, scope),
    select: { venueId: true, config: true, venue: { select: { organizationId: true } } },
  })

  if (!terminal) {
    throw new NotFoundError(`Terminal con ID ${tpvId} no encontrada.`)
  }

  const orgDefaults = await getOrgDefaultsForTerminal(terminal.venue.organizationId)
  const existingConfig = (terminal.config as any) || {}
  const existingSettings = existingConfig.settings || {}

  // Recompute from org defaults, preserving only kioskDefaultMerchantId
  const resetSettings = sinLlaveReservada({
    ...DEFAULT_TPV_SETTINGS,
    ...orgDefaults,
    kioskDefaultMerchantId: existingSettings.kioskDefaultMerchantId ?? null,
  }) as TpvSettings

  await updateScopedTerminal(prisma, tpvId, scope, {
    config: { ...existingConfig, settings: resetSettings },
    configOverrides: Prisma.JsonNull,
  })

  // Restablecer borra de golpe todas las excepciones de la terminal: el dueño tiene que poder ver
  // quién lo hizo. Antes esta mutación no dejaba ningún rastro.
  logAction({
    staffId: scope.staffId,
    venueId: terminal.venueId,
    action: 'TPV_SETTINGS_RESET',
    entity: 'Terminal',
    entityId: tpvId,
  })

  logger.info(`Terminal ${tpvId} reset to org defaults`)

  return resetSettings
}

/**
 * Activate a terminal by registering its hardware serial number
 * @param venueId - The venue ID
 * @param tpvId - The terminal ID
 * @param serialNumber - The hardware serial number
 * @returns The updated terminal
 */
export async function activateTerminal(venueId: string, tpvId: string, serialNumber: string): Promise<Terminal> {
  // 1. Verify terminal exists and belongs to the venue
  const terminal = await prisma.terminal.findFirst({
    where: {
      id: tpvId,
      venueId,
    },
  })

  if (!terminal) {
    throw new NotFoundError(`Terminal ${tpvId} not found in venue ${venueId}`)
  }

  // 2. Check if terminal is already activated
  if (terminal.status === 'ACTIVE' && terminal.serialNumber) {
    throw new BadRequestError(`Terminal ${tpvId} is already activated with serial number ${terminal.serialNumber}`)
  }

  // 3. Check if terminal is in pending activation status
  if (terminal.status !== 'PENDING_ACTIVATION') {
    throw new BadRequestError(`Terminal ${tpvId} is not in PENDING_ACTIVATION status (current status: ${terminal.status})`)
  }

  // 4. Check if serial number already exists (must be unique globally)
  const normalizedSerialNumber = normalizeTerminalSerialNumber(serialNumber, terminal.type)
  const existingTerminal = await prisma.terminal.findUnique({
    where: { serialNumber: normalizedSerialNumber },
  })

  if (existingTerminal && existingTerminal.id !== terminal.id) {
    throw new BadRequestError(`Serial number ${normalizedSerialNumber} is already registered to another terminal`)
  }

  // 5. Update terminal with serial number and set status to ACTIVE — scoped to the venue it was read in: if the
  //    terminal moved to another venue in between, this venue can no longer activate it (Codex audit, round 4).
  const updatedTerminal = await writeScopedTerminal(
    () =>
      prisma.terminal.update({
        where: scopedTerminalWhere(tpvId, { venueId }),
        data: {
          serialNumber: normalizedSerialNumber,
          status: 'ACTIVE',
          updatedAt: new Date(),
        },
      }),
    `Terminal ${tpvId} not found in venue ${venueId}`,
  )

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'TPV_ACTIVATED',
    entity: 'Terminal',
    entityId: tpvId,
    data: { name: updatedTerminal.name, serialNumber: normalizedSerialNumber },
  })

  logger.info(`Terminal ${tpvId} activated with serial number ${normalizedSerialNumber}`)

  return updatedTerminal
}

/**
 * Terminal merchant info for kiosk settings dropdown
 */
export interface TerminalMerchant {
  id: string
  displayName: string
  active: boolean
}

/**
 * Get merchants assigned to a specific terminal
 * Used by Dashboard for kiosk default merchant dropdown
 *
 * @param tpvId - The terminal ID
 * @returns Array of merchants assigned to this terminal (active ones only by default)
 */
export async function getTerminalMerchants(
  tpvId: string,
  includeInactive = false,
  scope: TerminalSettingsScope = {},
): Promise<TerminalMerchant[]> {
  // 1. Get terminal with assigned merchant IDs
  const terminal = await prisma.terminal.findUnique({
    where: terminalWhere(tpvId, scope),
    select: { assignedMerchantIds: true },
  })

  if (!terminal) {
    throw new NotFoundError(`Terminal con ID ${tpvId} no encontrada.`)
  }

  // 2. If no merchants assigned, return empty array
  if (!terminal.assignedMerchantIds || terminal.assignedMerchantIds.length === 0) {
    return []
  }

  // 3. Fetch merchant details
  const merchants = await prisma.merchantAccount.findMany({
    where: {
      id: { in: terminal.assignedMerchantIds },
      ...(includeInactive ? {} : { active: true }), // Filter by active unless includeInactive is true
    },
    select: {
      id: true,
      displayName: true,
      active: true,
    },
    orderBy: {
      displayName: 'asc',
    },
  })

  // Transform to ensure displayName is always a string
  return merchants.map(m => ({
    id: m.id,
    displayName: m.displayName || `Merchant ${m.id.slice(-6)}`, // Fallback to partial ID if no name
    active: m.active,
  }))
}

/**
 * Venue-level TPV settings subset (used by TpvConfiguration page)
 * These fields are applied uniformly to ALL terminals in a venue
 */
export interface VenueTpvSettings {
  attendanceTracking: boolean
  // "Cambaceo" (stored in VenueSettings, not TpvConfig): hourly promoter
  // location pings 11:00–18:00 venue-local. Venue-level opt-in, default false.
  trackPromoterLocation: boolean
  enableCashPayments: boolean
  enableCardPayments: boolean
  enableBarcodeScanner: boolean
  enableSerializedInventory: boolean
  requireDepositPhoto: boolean
  requireFacadePhoto: boolean
  // Attendance — lateness detection (stored in VenueSettings, not TpvConfig)
  expectedCheckInTime: string
  latenessThresholdMinutes: number
  geofenceRadiusMeters: number
}

const DEFAULT_VENUE_TPV_SETTINGS: VenueTpvSettings = {
  attendanceTracking: false,
  trackPromoterLocation: false,
  enableCashPayments: true,
  enableCardPayments: true,
  enableBarcodeScanner: true,
  enableSerializedInventory: false,
  requireDepositPhoto: false,
  requireFacadePhoto: false,
  expectedCheckInTime: '09:00',
  latenessThresholdMinutes: 30,
  geofenceRadiusMeters: 500,
}

/**
 * Get venue-level TPV settings
 * Reads from the most recently updated terminal in the venue.
 * Since terminals can diverge (edited individually on per-terminal page),
 * we pick the latest-updated one as the "current" venue-level state.
 * Returns defaults if no terminals exist.
 */
export async function getVenueTpvSettings(venueId: string): Promise<VenueTpvSettings> {
  if (!venueId) {
    throw new NotFoundError('El ID de la sucursal es requerido.')
  }

  const [terminal, venueSettings, venue] = await Promise.all([
    prisma.terminal.findFirst({
      where: { venueId },
      select: { config: true },
      orderBy: { updatedAt: 'desc' },
    }),
    prisma.venueSettings.findFirst({
      where: { venueId },
      select: { expectedCheckInTime: true, latenessThresholdMinutes: true, geofenceRadiusMeters: true, trackPromoterLocation: true },
    }),
    prisma.venue.findUnique({
      where: { id: venueId },
      select: { organizationId: true },
    }),
  ])

  // Fetch org config as intermediate fallback (terminal → org → hardcoded)
  const orgConfig = venue?.organizationId
    ? await prisma.organizationAttendanceConfig.findUnique({ where: { organizationId: venue.organizationId } })
    : null

  // Read org-level settings JSON (preferred) with fallback to individual columns
  const orgSettings = (orgConfig?.settings as Record<string, unknown>) || {}

  // Resolve defaults: org config (JSON first, then columns) → hardcoded defaults
  const defaults: VenueTpvSettings = {
    attendanceTracking:
      (orgSettings.attendanceTracking as boolean) ?? orgConfig?.attendanceTracking ?? DEFAULT_VENUE_TPV_SETTINGS.attendanceTracking,
    // Cambaceo is venue-level only (VenueSettings) — no org/terminal fallback
    trackPromoterLocation: venueSettings?.trackPromoterLocation ?? DEFAULT_VENUE_TPV_SETTINGS.trackPromoterLocation,
    enableCashPayments:
      (orgSettings.enableCashPayments as boolean) ?? orgConfig?.enableCashPayments ?? DEFAULT_VENUE_TPV_SETTINGS.enableCashPayments,
    enableCardPayments:
      (orgSettings.enableCardPayments as boolean) ?? orgConfig?.enableCardPayments ?? DEFAULT_VENUE_TPV_SETTINGS.enableCardPayments,
    enableBarcodeScanner:
      (orgSettings.enableBarcodeScanner as boolean) ?? orgConfig?.enableBarcodeScanner ?? DEFAULT_VENUE_TPV_SETTINGS.enableBarcodeScanner,
    enableSerializedInventory: (orgSettings.enableSerializedInventory as boolean) ?? DEFAULT_VENUE_TPV_SETTINGS.enableSerializedInventory,
    requireDepositPhoto:
      (orgSettings.requireDepositPhoto as boolean) ?? orgConfig?.requireDepositPhoto ?? DEFAULT_VENUE_TPV_SETTINGS.requireDepositPhoto,
    requireFacadePhoto:
      (orgSettings.requireFacadePhoto as boolean) ?? orgConfig?.requireFacadePhoto ?? DEFAULT_VENUE_TPV_SETTINGS.requireFacadePhoto,
    expectedCheckInTime:
      venueSettings?.expectedCheckInTime ??
      (orgSettings.expectedCheckInTime as string) ??
      orgConfig?.expectedCheckInTime ??
      DEFAULT_VENUE_TPV_SETTINGS.expectedCheckInTime,
    latenessThresholdMinutes:
      venueSettings?.latenessThresholdMinutes ??
      (orgSettings.latenessThresholdMinutes as number) ??
      orgConfig?.latenessThresholdMinutes ??
      DEFAULT_VENUE_TPV_SETTINGS.latenessThresholdMinutes,
    geofenceRadiusMeters:
      venueSettings?.geofenceRadiusMeters ??
      (orgSettings.geofenceRadiusMeters as number) ??
      orgConfig?.geofenceRadiusMeters ??
      DEFAULT_VENUE_TPV_SETTINGS.geofenceRadiusMeters,
  }

  if (!terminal) {
    return defaults
  }

  const savedSettings = (terminal.config as any)?.settings || {}

  // requireClockInPhoto is the source of truth (written by both per-terminal page and TpvConfig).
  // Never read from stored attendanceTracking — it can be stale if the per-terminal page changed requireClockInPhoto.
  const attendanceTracking = savedSettings.requireClockInPhoto ?? defaults.attendanceTracking

  return {
    attendanceTracking,
    trackPromoterLocation: defaults.trackPromoterLocation,
    enableCashPayments: savedSettings.enableCashPayments ?? defaults.enableCashPayments,
    enableCardPayments: savedSettings.enableCardPayments ?? defaults.enableCardPayments,
    enableBarcodeScanner: savedSettings.enableBarcodeScanner ?? defaults.enableBarcodeScanner,
    enableSerializedInventory: savedSettings.enableSerializedInventory ?? defaults.enableSerializedInventory,
    requireDepositPhoto: savedSettings.requireDepositPhoto ?? defaults.requireDepositPhoto,
    requireFacadePhoto: savedSettings.requireFacadePhoto ?? defaults.requireFacadePhoto,
    expectedCheckInTime: defaults.expectedCheckInTime,
    latenessThresholdMinutes: defaults.latenessThresholdMinutes,
    geofenceRadiusMeters: defaults.geofenceRadiusMeters,
  }
}

/**
 * Update venue-level TPV settings
 * Bulk updates ALL terminals in the venue atomically
 */
/**
 * Lo que respondió el guardado por negocio: los ajustes vigentes y a cuántas terminales llegó.
 *
 * `terminalsOmitted` son las que cambiaron de negocio entre la lectura y la escritura: ya no son de este negocio, así
 * que no reciben sus ajustes. Van en la respuesta porque omitirlas en silencio deja «guardado» un cambio que no tocó a
 * nadie (condición de la 5ª ronda de Codex del spec «pantalla del cliente», 2026-09-17).
 */
export type VenueTpvSettingsSaved = VenueTpvSettings & {
  terminalsUpdated: number
  terminalsOmitted: number
}

export async function updateVenueTpvSettings(venueId: string, settingsUpdate: Partial<VenueTpvSettings>): Promise<VenueTpvSettingsSaved> {
  if (!venueId) {
    throw new NotFoundError('El ID de la sucursal es requerido.')
  }

  // 1. Separate venue-level VenueSettings fields from TpvConfig fields
  const { expectedCheckInTime, latenessThresholdMinutes, geofenceRadiusMeters, trackPromoterLocation, ...tpvFields } = settingsUpdate
  const settingsToMerge: Partial<TpvSettings> = { ...tpvFields }

  // When attendanceTracking changes, set clock-in photo + login requirement
  // Note: requireClockOutPhoto is NOT set here — deposit photo replaces clock-out selfie
  if (tpvFields.attendanceTracking !== undefined) {
    settingsToMerge.requireClockInPhoto = tpvFields.attendanceTracking
    settingsToMerge.requireClockInToLogin = tpvFields.attendanceTracking
    settingsToMerge.attendanceTracking = tpvFields.attendanceTracking
  }

  // 2. Update VenueSettings if attendance config fields are provided
  const venueSettingsData: Record<string, any> = {}
  if (expectedCheckInTime !== undefined) venueSettingsData.expectedCheckInTime = expectedCheckInTime
  if (latenessThresholdMinutes !== undefined) venueSettingsData.latenessThresholdMinutes = latenessThresholdMinutes
  if (geofenceRadiusMeters !== undefined) venueSettingsData.geofenceRadiusMeters = geofenceRadiusMeters
  if (trackPromoterLocation !== undefined) venueSettingsData.trackPromoterLocation = trackPromoterLocation

  // 3. 🔴 Bajo los candados (S1 de F1, Codex F1 r2). Antes se leía el `config` de las terminales FUERA de la transacción y
  //    se reescribía entero: un guardado de UNA terminal que cayera en medio se perdía. Ahora se toman los candados de
  //    TODAS las terminales del negocio en UNA sentencia ordenada por id (el mismo orden que copiar el diseño: así no hay
  //    interbloqueo entre los dos) ANTES de leerlas. El horario del negocio y las terminales siguen en UNA transacción
  //    (todo o nada, auditoría de Codex C2), con el horario DESPUÉS de los candados: el mismo orden Terminal → VenueSettings
  //    que el carril de la terminal PAX. `FOR NO KEY UPDATE` y no `FOR UPDATE`: sigue chocando con `lockTerminalRow`, con
  //    copiar el diseño, con cualquier UPDATE y con otra cascada, pero NO con el KEY SHARE que toma un INSERT con llave
  //    foránea a Terminal (p. ej. `TpvMessageDelivery` para todas las terminales del negocio, sin orden): con FOR UPDATE
  //    eso podía interbloquearse (40P01) con esta cascada ordenada.
  const { terminalsCount, terminalWrites, terminalsUpdated } = await prisma.$transaction(async tx => {
    const bloqueadas = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "Terminal" WHERE "venueId" = ${venueId} ORDER BY id FOR NO KEY UPDATE
    `
    if (bloqueadas.length === 0) {
      throw new NotFoundError('No hay terminales en esta sucursal.')
    }
    // Se leen EXACTAMENTE las bloqueadas: una que llegue al negocio después no tiene candado y no se toca.
    const terminals = await tx.terminal.findMany({
      where: { id: { in: bloqueadas.map(t => t.id) } },
      select: { id: true, config: true, configOverrides: true },
      orderBy: { id: 'asc' },
    })

    if (Object.keys(venueSettingsData).length > 0) {
      await tx.venueSettings.upsert({
        where: { venueId },
        update: venueSettingsData,
        create: { venueId, ...venueSettingsData },
      })
    }

    // Cascade: venue settings + per-terminal overrides
    const resultados: unknown[] = []
    if (Object.keys(settingsToMerge).length > 0) {
      for (const terminal of terminals) {
        const existingConfig = (terminal.config as any) || {}
        const existingSettings = existingConfig.settings || {}
        const overrides = sinLlaveReservada((terminal.configOverrides as Record<string, any>) || {})

        // Cascade: existing base + venue update + per-terminal overrides
        const updatedConfig = {
          ...existingConfig,
          settings: sinLlaveReservada({
            ...existingSettings,
            ...settingsToMerge,
            ...overrides,
            // kioskDefaultMerchantId is always per-terminal
            kioskDefaultMerchantId: overrides.kioskDefaultMerchantId ?? existingSettings.kioskDefaultMerchantId ?? null,
          }),
        }

        // Acotada al venue que escogió las terminales (como siempre). Con el candado ya no puede mudarse en medio; el
        // conteo se conserva como cinturón y porque es el contrato de la respuesta.
        resultados.push(
          await tx.terminal.updateMany({
            where: scopedTerminalWhere(terminal.id, { venueId }),
            data: {
              config: updatedConfig,
              updatedAt: new Date(),
            },
          }),
        )
      }
    }
    return { terminalsCount: terminals.length, terminalWrites: resultados.length, terminalsUpdated: countUpdatedTerminals(resultados) }
  }, OPCIONES_DE_TRANSACCION_DE_AJUSTES)

  const terminalsOmitted = terminalWrites - terminalsUpdated
  if (terminalsOmitted > 0) {
    logger.info('Ajustes del negocio: se omitieron terminales que cambiaron de negocio a media operación', {
      venueId,
      omittedTerminals: terminalsOmitted,
    })
  }
  if (terminalWrites > 0 && terminalsUpdated === 0) {
    // Ninguna terminal recibió los ajustes: se guardó lo del negocio y nada más. No puede pasar en silencio.
    logger.warn('Ajustes del negocio: NINGUNA terminal recibió los ajustes; todas cambiaron de negocio a media operación', {
      venueId,
      omittedTerminals: terminalsOmitted,
    })
  }

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'VENUE_TPV_SETTINGS_UPDATED',
    entity: 'Venue',
    entityId: venueId,
  })

  logger.info(`Venue-level TPV settings updated for venue ${venueId} (${terminalsCount} terminals)`, {
    settings: settingsUpdate,
  })

  // 4. Return the current full settings, plus a cuántas terminales llegaron
  return { ...(await getVenueTpvSettings(venueId)), terminalsUpdated, terminalsOmitted }
}
