/**
 * Customer Dashboard Service
 *
 * HTTP-agnostic business logic for customer management.
 * Controllers orchestrate HTTP, services contain logic.
 *
 * @see CLAUDE.md - Layered Architecture section
 */

import { storeCreditDeClientes, type StoreCreditDeCliente } from '../storeCredit/customerStoreCreditBalance'
import { enqueuePaymentCommissionInTx } from '@/services/tpv/paymentEffects.service'
import prisma from '@/utils/prismaClient'
import { fromZonedTime } from 'date-fns-tz'
import { zonaValida } from '@/utils/datetime'
import { venueMonthKey } from '@/utils/venueDateKeys'
import { getVenueTimezone } from './commission/commission-utils'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '@/errors/AppError'
import { assertVenueSalesEnabledInTx } from '@/utils/ventasApagadas'
import logger from '@/config/logger'
import { CustomerApprovalStatus, OnlineOrderPaymentMode, OrderStatus, PaymentStatus, Prisma } from '@prisma/client'
import { logAction } from './activity-log.service'
import { candadoDelTelefono } from '@/services/customers/candadoDelTelefono'
import { eliminarCliente } from '@/services/customers/eliminarCliente'
import { decideCustomerApproval } from '@/services/public/customerBookingAccess.service'
import { applySalePosting, createSalePostingInTx } from '../inventory/inventoryPosting.service'
import { alQuedarPagadaEnTx } from '../creditPacks/entregaDelFolio'
import { avisarEfectivoConTarjetaEnDuda } from '../shared/avisoDeEfectivoConTarjetaEnDuda'
import { postCashSaleToDrawer } from '../shared/cashDrawerPosting'
import { paymentCountsAsDrawerCash } from '../shared/tenderSemantics'
import { esRappiEnEfectivo } from '../shared/rappiEfectivoGuard'
import { assertNotCardOnlineOrderInTx } from '../online-ordering/card/guards'
import { lockOrdersForUpdate } from '../shared/tableOrderLock'
import {
  ORDER_LOCK_WAIT_BUDGET,
  claimShiftForCapturedPayment,
  recordPendingPaymentShiftReconciliation,
  resolvePaymentShiftReconciliationEnabled,
  guardarLaCajaDelCobroEnTx,
} from '../shared/paymentShiftClaim'
import { phonesMatch } from '@/utils/phone'
import { olvidarLigasEnviadas } from '@/services/reservation/contactoDeLaReserva'
import { findCustomerIdByPhone } from '@/services/public/customerPhoneLookup'
import { grantMarketingConsent, revokeMarketingConsent } from '@/services/customer/consent.service'
import { YA_ES_VENTA } from '../shared/cuentaDeEncargo'
import { NO_ES_COBRO_DEL_MOMENTO } from '../shared/porCobrar'
import { notarDineroEnFolioCerradoEnTx } from '../shared/cuentaCancelada'
import {
  CUSTOMER_PAGE_SIZE_DEFAULT,
  CUSTOMER_PAGE_SIZE_MAX,
  SEARCH_PREFILTER_CAP,
  interpretarBusquedaDeClientes,
  sqlDeConteoDeClientes,
  sqlDeIdsDeClientes,
  sqlDeSaldosPendientesDeClientes,
  type FiltrosDeClientes,
} from '@/services/shared/customerSearch'
import { conNombreRepetido } from '@/services/customers/nombreRepetido'
import { sinPisarLoOculto } from '@/services/customers/contactoOculto'
import { getContext } from '@/observability/executionContext'

/**
 * 🔴 Forma del aviso cuando el consentimiento NO se pudo capturar/actualizar (Task 5).
 * El cliente/orden YA se creó o actualizó — esto NUNCA revierte esa operación, sólo se
 * adjunta a la respuesta para que el controller lo propague como
 * `{ warning: 'CONSENT_NOT_CAPTURED', reason }`.
 */
interface ConsentWarning {
  code: 'CONSENT_NOT_CAPTURED'
  reason: string
}

// Una cuenta cancelada o borrada no se debe. Cancelar NO pone `remainingBalance` en 0, así que todo lo que lee
// «saldo pendiente del cliente» la excluye por estado — si no, se muestra como deuda y «Liquidar saldo» la
// marcaría PAGADA con un efectivo que nunca entró a caja (prod 28-sep: Amaena $2,871, Testarudo $418.50).
const CUENTA_NO_CANCELADA = { status: { notIn: [OrderStatus.CANCELLED, OrderStatus.DELETED] } }

// ==========================================
// TYPES & INTERFACES
// ==========================================

interface CustomerListItem extends PendienteEnEncargos {
  id: string
  email: string | null
  phone: string | null
  firstName: string | null
  lastName: string | null
  loyaltyPoints: number
  totalVisits: number
  totalSpent: number
  averageOrderValue: number
  lastVisitAt: Date | null
  customerGroup: {
    id: string
    name: string
    color: string | null
  } | null
  tags: string[]
  active: boolean
  createdAt: Date
  /** 'YYYY-MM-DD' */
  birthDate: string | null
  marketingConsent?: boolean
  pendingOrderCount: number // Count of pay-later orders
  pendingBalance: number // Total balance pending
  /** Otro cliente activo del negocio se ve igual; sólo para quien no ve el contacto (hz:e255fb63:D1). */
  nombreRepetido?: true
  /** S8c: saldo a favor del cliente en esta sucursal (`null` = sin sobre). Opcional para quien no lo conozca. */
  storeCredit?: StoreCreditDeCliente | null
}

interface PaginatedCustomersResponse {
  data: CustomerListItem[]
  meta: {
    totalCount: number
    pageSize: number
    currentPage: number
    totalPages: number
    hasNextPage: boolean
    hasPrevPage: boolean
    /** Auditoría A #7 + ruling B3: SÓLO cuando la búsqueda tuvo más de SEARCH_PREFILTER_CAP coincidencias. Entonces sólo se
     * paginan las más nuevas, `totalCount` dice cuántas son ALCANZABLES (el dashboard pinta tantas páginas como
     * `totalCount`: nunca ofrece páginas vacías) y el total exacto va en `totalMatches`. Opcionales y nuevos: ausentes
     * = la búsqueda no se topó y `totalCount` ya es el total exacto (clientes viejos no cambian). */
    totalMatches?: number
    searchCapped?: boolean
  }
}

interface CreateCustomerRequest {
  email?: string
  phone?: string
  firstName?: string
  lastName?: string
  birthDate?: Date
  gender?: string
  customerGroupId?: string
  notes?: string
  tags?: string[]
  marketingConsent?: boolean
}

interface UpdateCustomerRequest {
  email?: string
  phone?: string
  firstName?: string
  lastName?: string
  birthDate?: Date | null
  gender?: string
  customerGroupId?: string | null
  notes?: string
  tags?: string[]
  marketingConsent?: boolean
  active?: boolean
}

interface CustomerStatsResponse {
  totalCustomers: number
  activeCustomers: number
  newCustomersThisMonth: number
  vipCustomers: number // Customers with >10 visits or >$1000 spent
  averageLifetimeValue: number
  averageVisitsPerCustomer: number
  topSpenders: Array<{
    id: string
    name: string
    totalSpent: number
    totalVisits: number
  }>
}

/** Lo que debe en encargos, ya contado en su saldo pendiente: se cobra en Encargos. El campo sólo viene si debe alguno. */
interface PendienteEnEncargos {
  pendingInWorkOrders?: { count: number; amount: number }
}

type SaldoPendiente = { pendientes: number; saldo: number; deEncargos: PendienteEnEncargos }

/** Las cuentas por cobrar de esos clientes, en UN agregado de la base. Quien no debe nada no sale. */
async function saldosPendientesDe(venueId: string, customerIds: string[]): Promise<Map<string, SaldoPendiente>> {
  if (customerIds.length === 0) return new Map()
  type Importe = Prisma.Decimal | number | string
  type Fila = { customerId: string; pendientes: number; saldo: Importe; encargos: number; enEncargos: Importe }
  const filas = (await prisma.$queryRaw<Fila[]>(sqlDeSaldosPendientesDeClientes(venueId, customerIds))) ?? []
  return new Map(
    filas.map(f => [
      f.customerId,
      {
        pendientes: Number(f.pendientes),
        saldo: Number(f.saldo),
        deEncargos: f.encargos > 0 ? { pendingInWorkOrders: { count: f.encargos, amount: Number(f.enEncargos) } } : {},
      },
    ]),
  )
}

// ==========================================
// CUSTOMER CRUD OPERATIONS
// ==========================================

/**
 * Get all customers for a venue with pagination and search
 *
 * @param venueId - Venue ID (multi-tenant filter)
 * @param page - Page number (1-indexed; 0, negativo o no numérico ⇒ 1)
 * @param pageSize - Items per page (default 20; el SERVIDOR lo topa en 100)
 * @param search - teléfono (dígitos; 52/521 sobrantes se ignoran) o palabras (nombre/apellido/correo, sin acentos ni
 *   mayúsculas); con más de 5000 coincidencias, las más nuevas: meta.totalCount = alcanzables, meta.totalMatches = exacto y
 *   meta.searchCapped = true
 * @param customerGroupId - Filter by customer group
 * @param noGroup - Filter customers without a group
 * @param tags - Filter by tags (comma-separated)
 */
export async function getCustomers(
  venueId: string,
  page: number = 1,
  pageSize: number = 20,
  search?: string,
  customerGroupId?: string,
  noGroup?: boolean,
  tags?: string,
  sortBy: 'createdAt' | 'totalSpent' | 'visitCount' | 'lastVisit' | 'name' = 'createdAt',
  sortOrder: 'asc' | 'desc' = 'desc',
  hasPendingBalance?: boolean,
  /**
   * `sinContacto` (hz:e255fb63:D1): quien pregunta no ve teléfonos ni correos: la búsqueda es exacta y se marca el nombre repetido.
   * `topeDeBusqueda`, SÓLO pruebas: el tope del prefiltro (el real es SEARCH_PREFILTER_CAP).
   */
  opciones: { sinContacto?: boolean; topeDeBusqueda?: number } = {},
): Promise<PaginatedCustomersResponse> {
  // 🔴 El SERVIDOR pone el tope (regla de consultas acotadas): la ruta móvil no valida y un `pageSize` hostil pedía todo.
  const tamano = Math.min(Math.max(Math.trunc(Number(pageSize)) || CUSTOMER_PAGE_SIZE_DEFAULT, 1), CUSTOMER_PAGE_SIZE_MAX)
  const pagina = Math.max(Math.trunc(Number(page)) || 1, 1)
  const skip = (pagina - 1) * tamano

  // Map sortBy to Prisma field names (with fallback for undefined)
  const sortFieldMap: Record<string, string> = {
    createdAt: 'createdAt',
    totalSpent: 'totalSpent',
    visitCount: 'totalVisits',
    lastVisit: 'lastVisitAt',
    name: 'firstName',
  }
  const effectiveSortBy = sortBy || 'createdAt'
  const effectiveSortOrder = sortOrder || 'desc'
  const orderByField = sortFieldMap[effectiveSortBy] || 'createdAt'

  // Build tag filter
  const tagFilter = tags
    ? {
        tags: {
          hasSome: tags.split(',').map(t => t.trim()),
        },
      }
    : {}

  // Build group filter (customerGroupId takes precedence over noGroup)
  const groupFilter = customerGroupId ? { customerGroupId } : noGroup ? { customerGroupId: null } : {}

  // Build pending balance filter (only customers with pay-later orders)
  const pendingBalanceFilter = hasPendingBalance
    ? {
        orderAssociations: {
          some: {
            order: {
              paymentStatus: { in: [PaymentStatus.PENDING, PaymentStatus.PARTIAL] },
              remainingBalance: { gt: 0 },
              ...CUENTA_NO_CANCELADA,
              ...NO_ES_COBRO_DEL_MOMENTO,
            },
          },
        },
      }
    : {}

  // Búsqueda (spec 2026-10-14 §3.2; auditoría A #7): UNA regla —teléfono por dígitos, nombre sin acentos— en SQL acotado del
  // negocio, con los filtros de arriba ANTES del tope. Prisma pagina, ordena y cuenta sobre esos ids, como siempre.
  let searchConditions: Prisma.CustomerWhereInput = {}
  let busquedaTopada = false
  let totalExacto = 0
  const tope = opciones.topeDeBusqueda ?? SEARCH_PREFILTER_CAP
  const busqueda = interpretarBusquedaDeClientes(search, opciones)
  if (busqueda) {
    const filtros: FiltrosDeClientes = {
      customerGroupId: customerGroupId || undefined,
      noGroup: Boolean(noGroup),
      tags: tags ? tags.split(',').map(t => t.trim()) : undefined,
      hasPendingBalance: Boolean(hasPendingBalance),
    }
    const filas = (await prisma.$queryRaw<Array<{ id: string }>>(sqlDeIdsDeClientes(venueId, busqueda, { tope, filtros }))) ?? []
    busquedaTopada = filas.length > tope
    searchConditions = { id: { in: filas.slice(0, tope).map(f => f.id) } }
    if (busquedaTopada) {
      // Más coincidencias que el tope: se paginan las `tope` más nuevas, y el total EXACTO (misma regla y filtros) se dice aparte.
      const [conteo] = (await prisma.$queryRaw<Array<{ total: number }>>(sqlDeConteoDeClientes(venueId, busqueda, filtros))) ?? []
      totalExacto = Number(conteo?.total ?? filas.length)
    }
  }

  const whereCondition = {
    venueId, // ✅ CRITICAL: Multi-tenant filter
    // hz:575c6f3a:D1: una ficha eliminada (o juntada con otra, D13) ya no es del negocio: ni lista, ni búsqueda, ni POS.
    active: true,
    ...groupFilter,
    ...tagFilter,
    ...searchConditions,
    ...pendingBalanceFilter,
  }

  const [customers, conteoDePrisma] = await prisma.$transaction([
    prisma.customer.findMany({
      where: whereCondition,
      skip,
      take: tamano,
      // Desempate por `id`: con un orden no único (muchos `createdAt` iguales de una importación) las páginas pierden filas.
      orderBy: [{ [orderByField]: effectiveSortOrder }, { id: effectiveSortOrder }],
      select: {
        id: true,
        email: true,
        phone: true,
        firstName: true,
        lastName: true,
        loyaltyPoints: true,
        totalVisits: true,
        totalSpent: true,
        averageOrderValue: true,
        lastVisitAt: true,
        customerGroup: {
          select: {
            id: true,
            name: true,
            color: true,
          },
        },
        tags: true,
        active: true,
        createdAt: true,
        // El panel edita desde la lista: sin estos dos, la ficha los enseñaba vacíos (hz:2d85d6fc:D15).
        birthDate: true,
        marketingConsent: true,
      },
    }),
    prisma.customer.count({ where: whereCondition }),
  ])

  // 🔴 H6 (auditoría de Codex del código, 15-oct-2026): las cuentas por cobrar de los clientes de ESTA página, en UN agregado
  // de la base (antes: todas las cuentas pendientes de cada cliente, sin tope, sumadas en JavaScript). Mismos campos.
  const saldos = await saldosPendientesDe(
    venueId,
    customers.map(c => c.id),
  )

  // S8c: el saldo a favor de los clientes de ESTA página (UN agregado; campo opcional, nada se quita).
  const saldoAFavor = await storeCreditDeClientes(
    prisma,
    venueId,
    customers.map(c => c.id),
  )

  // 🔴 Ruling B3: `totalCount` es SIEMPRE lo que Prisma puede paginar con este `where`. Sin tope ya es el total exacto; con la
  // búsqueda topada son las `tope` más nuevas (lo ALCANZABLE), así el dashboard —que pinta tantas páginas como
  // `totalCount`— nunca ofrece una página vacía. El exacto de la MISMA regla viaja en `totalMatches`.
  const totalCount = conteoDePrisma
  const totalPages = Math.ceil(totalCount / tamano)

  const filasDeLaPagina = opciones.sinContacto ? await conNombreRepetido(venueId, customers) : customers

  return {
    data: filasDeLaPagina.map(customer => ({
      ...customer,
      // Sólo el día: con hora, un panel sin actualizar deja apagado «Guardar Cambios».
      birthDate: customer.birthDate?.toISOString().slice(0, 10) ?? null,
      totalSpent: customer.totalSpent.toNumber(),
      averageOrderValue: customer.averageOrderValue.toNumber(),
      // Map backend field names to frontend expected names
      visitCount: customer.totalVisits,
      lastVisit: customer.lastVisitAt,
      pendingOrderCount: saldos.get(customer.id)?.pendientes ?? 0,
      pendingBalance: saldos.get(customer.id)?.saldo ?? 0,
      ...saldos.get(customer.id)?.deEncargos,
      storeCredit: saldoAFavor.get(customer.id) ?? null,
    })),
    meta: {
      totalCount,
      ...(busquedaTopada ? { totalMatches: Math.max(totalExacto, totalCount) } : {}),
      pageSize: tamano,
      currentPage: pagina,
      totalPages,
      hasNextPage: pagina < totalPages,
      hasPrevPage: pagina > 1,
      ...(busquedaTopada ? { searchCapped: true } : {}),
    },
  }
}

/**
 * Get a single customer by ID
 */
export async function getCustomerById(venueId: string, customerId: string) {
  const customer = await prisma.customer.findFirst({
    where: {
      id: customerId,
      venueId, // ✅ CRITICAL: Multi-tenant filter
    },
    include: {
      customerGroup: true,
      orders: {
        where: { AND: [YA_ES_VENTA] },
        take: 10,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          orderNumber: true,
          total: true,
          status: true,
          createdAt: true,
        },
      },
      loyaltyTransactions: {
        take: 20,
        orderBy: { createdAt: 'desc' },
      },
    },
  })

  if (!customer) {
    throw new NotFoundError('El cliente no existe')
  }

  const saldoAFavor = await storeCreditDeClientes(prisma, venueId, [customer.id])
  const saldos = await saldosPendientesDe(venueId, [customer.id])

  // Map backend field names to frontend expected names
  return {
    ...customer,
    visitCount: customer.totalVisits,
    lastVisit: customer.lastVisitAt,
    storeCredit: saldoAFavor.get(customer.id) ?? null,
    ...saldos.get(customer.id)?.deEncargos,
  }
}

/**
 * Create a new customer
 *
 * @param performedBy - staffId del actor (authContext.userId del controller). Opcional para no
 *   romper a otros callers (ej. el MCP, que aún no manda actor) — patrón del repo.
 */
/**
 * Dos peticiones con el mismo correo o teléfono a la vez pasan las dos la búsqueda de duplicados y el índice único frena a
 * la segunda: es el mismo «ya existe», no un 500 (Codex r1 #7 de editar cliente; en español desde D15).
 */
function contactoRepetido(error: unknown, email?: string, phone?: string) {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
    const campos = String(error.meta?.target ?? '')
    if (campos.includes('phone'))
      return new BadRequestError(`Ya existe un cliente con el teléfono ${phone} en este negocio`, CUSTOMER_PHONE_TAKEN)
    if (campos.includes('email'))
      return new BadRequestError(`Ya existe un cliente con el correo ${email} en este negocio`, CUSTOMER_EMAIL_TAKEN)
  }
  return error
}

export async function createCustomer(
  venueId: string,
  data: CreateCustomerRequest,
  performedBy?: string,
  // `sinBitacora`: quien llama ya deja SU renglón del alta (el MCP, esperado y con su procedencia); así queda uno solo.
  opciones?: { sinBitacora?: boolean },
) {
  // D15: "" es «sin ese dato» (el alta de las apps llega aquí sin Zod). Guardar "" chocaría con el único por negocio.
  const phone = data.phone || undefined

  // Validate email or phone is provided
  if (!data.email && !phone) {
    throw new BadRequestError('Se requiere email o teléfono')
  }

  // Normalize email to lowercase for consistent lookups
  const normalizedEmail = data.email?.toLowerCase() || undefined

  // Check for duplicate email/phone in this venue
  if (normalizedEmail) {
    const existingByEmail = await prisma.customer.findFirst({
      where: {
        venueId,
        email: normalizedEmail,
      },
    })

    if (existingByEmail) {
      throw new BadRequestError(`Ya existe un cliente con el correo ${data.email} en este negocio`)
    }
  }

  if (phone) {
    // hz:95925cb6:D9: primero tal cual (también un número que no se entiende) y luego el mismo número escrito de otra forma.
    const existingByPhone =
      (await prisma.customer.findFirst({
        where: {
          venueId,
          phone,
        },
      })) ?? (await findCustomerIdByPhone(prisma, venueId, phone))

    if (existingByPhone) {
      throw new BadRequestError(`Ya existe un cliente con el teléfono ${phone} en este negocio`, CUSTOMER_PHONE_TAKEN)
    }
  }

  // Validate customerGroupId if provided
  if (data.customerGroupId) {
    const group = await prisma.customerGroup.findFirst({
      where: {
        id: data.customerGroupId,
        venueId, // ✅ Ensure group belongs to this venue
      },
    })

    if (!group) {
      throw new NotFoundError('El grupo de clientes no existe en este negocio')
    }
  }

  const customer = await withDeadlockRetry(
    async tx => {
      if (phone) {
        // hz:c222f6db:D1: otra alta o una importación pudo crearla después de la búsqueda de arriba.
        await candadoDelTelefono(tx, venueId, phone)
        if (await findCustomerIdByPhone(tx, venueId, phone))
          throw new BadRequestError(`Ya existe un cliente con el teléfono ${phone} en este negocio`, CUSTOMER_PHONE_TAKEN)
      }
      return tx.customer.create({
        data: {
          venueId, // ✅ CRITICAL: Multi-tenant assignment
          email: normalizedEmail,
          phone,
          firstName: data.firstName,
          lastName: data.lastName,
          birthDate: data.birthDate,
          gender: data.gender,
          customerGroupId: data.customerGroupId,
          notes: data.notes,
          tags: data.tags || [],
          // 🔴 marketingConsent ya NO se escribe aquí (Task 5) — el ledger de
          // consent.service es el ÚNICO escritor de ese campo (Task 3). El default
          // Boolean @default(false) de Prisma basta para "sin consentimiento".
        },
        include: {
          customerGroup: true,
        },
      })
    },
    { etiqueta: 'createCustomer' },
  ).catch(error => {
    throw contactoRepetido(error, data.email, phone)
  })

  logger.info(`Customer created: ${customer.id}`, {
    venueId,
    customerId: customer.id,
  })

  if (!opciones?.sinBitacora) {
    logAction({
      // hz:a3cf9914:D28: quién hizo el alta (con «PIN al tocar» la autoriza otra persona, que queda en PERMISSION_OVERRIDE_USED).
      staffId: performedBy,
      venueId,
      action: 'CUSTOMER_CREATED',
      entity: 'Customer',
      entityId: customer.id,
      data: { email: customer.email, phone: customer.phone },
    })
  }

  // 🔴 El consentimiento SOLO se otorga vía consent.service (ledger + cache + ActivityLog
  // atómicos, Task 3). Corre DESPUÉS de crear: el cliente ya existe, así que un fallo aquí
  // (ej. el venue no tiene aviso de privacidad — BadRequestError) NO revierte el create.
  // Se reporta como warning en la respuesta; el controller lo propaga.
  let consentWarning: ConsentWarning | undefined
  if (data.marketingConsent === true) {
    try {
      await grantMarketingConsent({ venueId, customerId: customer.id, channel: 'FORM_STAFF', actorStaffId: performedBy })
      // Refleja el estado real ya escrito por consent.service — sin esto el gancho de
      // referidos de abajo (que lee `customer.marketingConsent`) vería `false` a pesar de
      // que el consentimiento SÍ se otorgó, porque ya no se manda en el `create` de arriba.
      customer.marketingConsent = true
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'No se pudo capturar el consentimiento'
      logger.error(`[consent] No se pudo otorgar consentimiento al crear cliente ${customer.id}`, {
        venueId,
        customerId: customer.id,
        error: reason,
      })
      consentWarning = { code: 'CONSENT_NOT_CAPTURED', reason }
    }
  }

  // REFERRAL HOOK: auto-generate referralCode if program is active
  // for this venue, then fire the welcome email (with PNG card) when
  // the customer is reachable (has email + marketingConsent).
  //
  // The whole block is wrapped in try/catch and the email step is
  // wrapped again so a Resend failure can never bubble up and break
  // customer creation.
  try {
    const cfg = await prisma.referralProgramConfig.findUnique({
      where: { venueId: customer.venueId },
      select: { active: true, codePrefix: true, newCustomerDiscountPercent: true, welcomeMessageTemplate: true },
    })
    if (cfg?.active && !customer.referralCode) {
      const venue = await prisma.venue.findUnique({
        where: { id: customer.venueId },
        select: { slug: true, name: true },
      })
      const { generateReferralCode } = await import('@/services/referrals/referralCode.service')
      const generated = await generateReferralCode({
        venueId: customer.venueId,
        venuePrefix: cfg.codePrefix ?? venue?.slug ?? customer.venueId.slice(-8),
        customerName: [customer.firstName, customer.lastName].filter(Boolean).join(' '),
      })
      // Sólo si sigue sin código: el reparto en segundo plano (al activar o reactivar referidos) pudo darle uno, quizá ya
      // compartido. Entonces ése es el suyo y es el que va en el correo (D28, Codex r5 #2).
      const { count } = await withDeadlockRetry(
        tx => tx.customer.updateMany({ where: { id: customer.id, referralCode: null, active: true }, data: { referralCode: generated } }),
        { etiqueta: 'createCustomer' },
      )
      const code =
        count === 1
          ? generated
          : // Sin fila (se borró entretanto) no hay código guardado: nunca se manda uno que no existe (Codex r6).
            ((await prisma.customer.findUnique({ where: { id: customer.id }, select: { referralCode: true } }))?.referralCode ?? null)

      // Welcome email — only fire if the customer is contactable via
      // email AND has opted in to marketing. Both checks are required
      // to avoid sending unsolicited mail.
      if (code && customer.email && customer.marketingConsent && venue) {
        try {
          const { generateWelcomeCard } = await import('@/services/referrals/referralCard.service')
          const { sendReferralWelcomeEmail } = await import('@/services/email.service')
          const cardPng = await generateWelcomeCard({
            customerName: [customer.firstName, customer.lastName].filter(Boolean).join(' ') || 'Cliente',
            venueName: venue.name,
            referralCode: code,
            newCustomerDiscountPercent: Number(cfg.newCustomerDiscountPercent),
          })
          await sendReferralWelcomeEmail({
            to: customer.email,
            customerName: customer.firstName ?? 'Cliente',
            venueName: venue.name,
            referralCode: code,
            newCustomerDiscountPercent: Number(cfg.newCustomerDiscountPercent),
            mensaje: cfg.welcomeMessageTemplate,
            cardPng,
          })
        } catch (emailErr) {
          // Card or email send failure — log, don't throw.
          console.error('[referral-welcome-email] failed', { customerId: customer.id, err: emailErr })
        }
      }
    }
  } catch (err) {
    // Don't fail customer creation if referral hook fails — just log
    console.error('[referral hook] Failed to auto-generate referralCode for customer', customer.id, err)
  }

  return consentWarning ? { ...customer, consentWarning } : customer
}

/**
 * Update an existing customer
 *
 * @param performedBy - staffId del actor (authContext.userId del controller). Opcional para no
 *   romper a otros callers — patrón del repo.
 */
/** Códigos estables del 400 de «ya registrado»: las apps traducen por código, no por el texto en inglés. */
export const CUSTOMER_PHONE_TAKEN = 'CUSTOMER_PHONE_TAKEN'
export const CUSTOMER_EMAIL_TAKEN = 'CUSTOMER_EMAIL_TAKEN'
export const CUSTOMER_DELETED = 'CUSTOMER_DELETED'
export const CLIENTE_ELIMINADO = 'Este cliente fue eliminado.'

/** El correo y el teléfono nuevos no son de otra ficha del negocio. La corre también la vista previa del asistente (hz:3d4be3d8:D1). */
export async function exigirContactoLibre(
  venueId: string,
  existingCustomer: { id: string; email: string | null; phone: string | null },
  data: { email?: string | null; phone?: string | null },
): Promise<void> {
  const customerId = existingCustomer.id
  const phone = data.phone || undefined
  // Normalize email to lowercase for consistent lookups
  const normalizedEmail = data.email?.toLowerCase() || undefined
  const existingNormalizedEmail = existingCustomer.email?.toLowerCase()

  // Check for duplicate email/phone (excluding current customer)
  if (normalizedEmail && normalizedEmail !== existingNormalizedEmail) {
    const duplicateEmail = await prisma.customer.findFirst({
      where: {
        venueId,
        email: normalizedEmail,
        id: { not: customerId },
      },
    })

    if (duplicateEmail) {
      throw new BadRequestError(`Ya existe un cliente con el correo ${data.email} en este negocio`, CUSTOMER_EMAIL_TAKEN)
    }
  }

  if (phone && phone !== existingCustomer.phone) {
    const duplicatePhone =
      (await prisma.customer.findFirst({
        where: {
          venueId,
          phone,
          id: { not: customerId },
        },
      })) ??
      // hz:95925cb6:D9: otro formato también es repetido, salvo que sólo reescriban SU número: una ficha que ya estaba doble se
      // sigue pudiendo editar.
      (phonesMatch(phone, existingCustomer.phone) ? null : await findCustomerIdByPhone(prisma, venueId, phone))

    if (duplicatePhone) {
      throw new BadRequestError(`Ya existe un cliente con el teléfono ${phone} en este negocio`, CUSTOMER_PHONE_TAKEN)
    }
  }
}

export async function updateCustomer(
  venueId: string,
  customerId: string,
  recibido: UpdateCustomerRequest,
  performedBy?: string,
  /**
   * `sinContacto` (hz:e255fb63:D1): quien edita no ve el teléfono ni el correo, así que no puede reemplazarlos.
   * `puedeCambiarGrupo` (hz:2eb4740a:D14): tiene `customer-groups:update`. Quien llama sin decirlo, no puede.
   */
  opciones: { sinContacto?: boolean; puedeCambiarGrupo?: boolean } = {},
) {
  // Check if customer exists and belongs to this venue
  const existingCustomer = await prisma.customer.findFirst({
    where: {
      id: customerId,
      venueId, // ✅ CRITICAL: Multi-tenant filter
    },
    include: { customerGroup: { select: { name: true } } },
  })

  if (!existingCustomer) {
    throw new NotFoundError('El cliente no existe')
  }
  // hz:575c6f3a:D1: editar nunca revive ni le devuelve el teléfono a una ficha eliminada; eliminar es «Eliminar» (con sus frenos).
  if (!existingCustomer.active) throw new ConflictError(CLIENTE_ELIMINADO, CUSTOMER_DELETED)
  const data = opciones.sinContacto ? sinPisarLoOculto(existingCustomer, recibido) : recibido
  if (data.active === false) throw new BadRequestError('Para eliminar a un cliente usa «Eliminar cliente».')

  // D15: el panel manda "" en el campo que la persona dejó vacío. Si el cliente no tenía ese dato, no cambia nada; si lo
  // tenía, no se borra (igual que el POS: los datos de contacto no se vacían) y se dice, en vez de fingir que se guardó.
  if (data.email === '' && existingCustomer.email) {
    throw new BadRequestError('El correo del cliente no se puede borrar; escribe uno nuevo o déjalo como estaba')
  }
  if (data.phone === '' && existingCustomer.phone) {
    throw new BadRequestError('El teléfono del cliente no se puede borrar; escribe uno nuevo o déjalo como estaba')
  }
  const phone = data.phone || undefined
  const normalizedEmail = data.email?.toLowerCase() || undefined
  const existingNormalizedEmail = existingCustomer.email?.toLowerCase()
  await exigirContactoLibre(venueId, existingCustomer, data)

  // hz:2eb4740a:D14: un grupo da rebaja. El panel reenvía el campo en cada guardado: sólo cuenta si es OTRO. Si es el mismo ni se escribe,
  // para no deshacer lo que un gerente cambió después de la lectura de arriba.
  const grupo = data.customerGroupId || null
  const cambiaDeGrupo = data.customerGroupId !== undefined && grupo !== existingCustomer.customerGroupId
  if (cambiaDeGrupo && !opciones.puedeCambiarGrupo) {
    const que = grupo ? 'poner a un cliente en un grupo' : 'sacar a un cliente de su grupo'
    throw new ForbiddenError(`No tienes permiso para ${que}. Pídeselo a un gerente.`, 'PERMISSION_DENIED')
  }

  // Validate customerGroupId if provided
  if (data.customerGroupId) {
    const group = await prisma.customerGroup.findFirst({
      where: {
        id: data.customerGroupId,
        venueId,
      },
    })

    if (!group) {
      throw new NotFoundError('El grupo de clientes no existe en este negocio')
    }
  }

  // 🔴 El consentimiento SOLO cambia si el DTO lo trae Y difiere del valor actual — así una
  // actualización que no toca el campo (ej. sólo el nombre) no dispara un evento del ledger de
  // la nada. Corre ANTES del `update` principal de abajo (que ya NO manda `marketingConsent`
  // en su `data`), para que la fila que ese `update` relee refleje el estado nuevo —
  // consent.service hace su propio `tx.customer.update` de ese campo.
  //
  // 🔴 GRANT y REVOKE fallan DISTINTO a propósito (fix round 1, controlador): un opt-in que no
  // aterriza degrada al default seguro (sin consentimiento) y no merece bloquear el resto del
  // update; un opt-out (revoke) es evidencia legal de que la persona YA NO quiere marketing —
  // perderlo en silencio es peor que rechazar el PUT entero, así que su excepción se PROPAGA
  // (fail CLOSED) y nada se escribe (corre antes del `withDeadlockRetry(… customer.update …)` de abajo).
  let consentWarning: ConsentWarning | undefined
  if (data.marketingConsent !== undefined && data.marketingConsent !== existingCustomer.marketingConsent) {
    if (data.marketingConsent) {
      try {
        await grantMarketingConsent({ venueId, customerId, channel: 'FORM_STAFF', actorStaffId: performedBy })
      } catch (err) {
        const reason = err instanceof Error ? err.message : 'No se pudo actualizar el consentimiento'
        logger.error(`[consent] No se pudo otorgar consentimiento al actualizar cliente ${customerId}`, {
          venueId,
          customerId,
          error: reason,
        })
        consentWarning = { code: 'CONSENT_NOT_CAPTURED', reason }
      }
    } else {
      // Sin try/catch: si revoca truena, el PUT entero falla y el operador reintenta hasta que
      // la revocación aterrice de verdad — nunca un 200 que promete un opt-out que no ocurrió.
      await revokeMarketingConsent({ venueId, customerId, channel: 'FORM_STAFF', actorStaffId: performedBy })
    }
  }

  // El kiosco de llegadas confía en el contacto de la ficha salvo que el personal lo haya cambiado: la marca viaja en la MISMA
  // escritura (sin relleno histórico; sin `performedBy` no hay persona que marcar).
  const contactoCambiado =
    !!performedBy &&
    ((!!phone && !(existingCustomer.phone && phonesMatch(phone, existingCustomer.phone))) ||
      (!!normalizedEmail && normalizedEmail !== existingNormalizedEmail))

  const { vigente, updatedCustomer } = await withDeadlockRetry(
    async tx => {
      // Se relee bajo la fila: una baja que entró después de la lectura de arriba gana y la edición no la pisa.
      const [vigente] = await tx.$queryRaw<Array<{ active: boolean; phone: string | null; email: string | null }>>`
        SELECT "active", "phone", "email", "firstName", "lastName", "birthDate", "gender", "customerGroupId", "notes", "tags"
        FROM "Customer" WHERE "id" = ${customerId} AND "venueId" = ${venueId} FOR NO KEY UPDATE`
      if (!vigente?.active) throw new ConflictError(CLIENTE_ELIMINADO, CUSTOMER_DELETED)
      // Otra persona pudo llenar el contacto después de la lectura de arriba.
      if (opciones.sinContacto) sinPisarLoOculto(vigente, { phone, email: normalizedEmail })
      // D23: contra el teléfono de hoy: si otra persona lo cambió después de aquella lectura, la liga pudo salir al suyo.
      if (phone && phone !== vigente.phone && !phonesMatch(phone, vigente.phone)) await olvidarLigasEnviadas(tx, { venueId, customerId })
      const updatedCustomer = await tx.customer.update({
        where: { id: customerId },
        data: {
          email: normalizedEmail,
          phone,
          ...(contactoCambiado && { contactEditedByStaffAt: new Date() }),
          firstName: data.firstName,
          lastName: data.lastName,
          birthDate: data.birthDate,
          gender: data.gender,
          customerGroupId: cambiaDeGrupo ? grupo : undefined,
          notes: data.notes,
          tags: data.tags,
          // 🔴 marketingConsent ya NO se escribe aquí (Task 5) — sólo consent.service lo escribe,
          // arriba. Si el grant/revoke falló, la fila conserva el valor previo (consistente: no
          // hubo cambio de verdad).
        },
        include: {
          customerGroup: true,
        },
      })
      return { vigente, updatedCustomer }
    },
    { etiqueta: 'updateCustomer' },
  ).catch(error => {
    // Dos aparatos asignan el mismo teléfono/correo a la vez: los dos pasan la búsqueda de arriba y el índice único
    // frena al segundo. Es el mismo «ya registrado», no un 500 (Codex r1 #7, editar cliente desde el POS).
    throw contactoRepetido(error, data.email, phone)
  })

  logger.info(`Customer updated: ${customerId}`, {
    venueId,
    customerId,
  })

  // Sólo lo que cambió (hz:2d85d6fc:D16): el panel manda la ficha entera. Se compara contra lo leído bajo el candado: con
  // `fields` la llegada en el kiosco sabe si alguien los cambió (`sesionDeLlegada.ts`).
  const comparable = (v: unknown) => JSON.stringify(v || null)
  const antes: Record<string, unknown> = { ...existingCustomer, ...vigente }
  const despues: Record<string, unknown> = updatedCustomer
  const fields = Object.keys(data).filter(k => comparable(antes[k]) !== comparable(despues[k]))
  if (fields.length > 0) {
    logAction({
      venueId,
      staffId: performedBy,
      action: 'CUSTOMER_UPDATED',
      entity: 'Customer',
      entityId: customerId,
      data: {
        email: updatedCustomer.email,
        phone: updatedCustomer.phone,
        fields,
        ...(cambiaDeGrupo && {
          customerGroup: { antes: existingCustomer.customerGroup?.name ?? null, despues: updatedCustomer.customerGroup?.name ?? null },
        }),
      },
    })
  }

  return consentWarning ? { ...updatedCustomer, consentWarning } : updatedCustomer
}

/**
 * Eliminar un cliente (hz:575c6f3a:D1): la baja de verdad vive en `services/customers/eliminarCliente.ts`, con sus frenos, sus
 * candados y su bitácora en la misma transacción. El mensaje de siempre se conserva para las apps que lo lean.
 */
export async function deleteCustomer(venueId: string, customerId: string, staffId: string | null = null) {
  const r = await eliminarCliente(venueId, customerId, staffId)
  logger.info(`Customer deleted: ${customerId}`, { venueId, customerId, yaEstaba: r.yaEstaba })
  return { ...r, message: 'Customer deactivated successfully' }
}

// ==========================================
// CUSTOMER STATISTICS & ANALYTICS
// ==========================================

/**
 * Get customer statistics for dashboard
 */
export async function getCustomerStats(venueId: string): Promise<CustomerStatsResponse> {
  // D19: el día 1 a la medianoche del NEGOCIO; `new Date(año, mes, 1)` daba la del proceso (UTC en producción).
  const timezone = zonaValida(await getVenueTimezone(venueId))
  const firstDayOfMonth = fromZonedTime(`${venueMonthKey(new Date(), timezone)}-01T00:00:00.000`, timezone)

  const [totalCustomers, activeCustomers, newCustomersThisMonth, vipCustomers, avgStats, topSpenders] = await prisma.$transaction([
    // Total customers
    prisma.customer.count({
      where: { venueId, active: true },
    }),

    // Active customers
    prisma.customer.count({
      where: { venueId, active: true },
    }),

    // New customers this month
    prisma.customer.count({
      where: {
        venueId,
        active: true,
        createdAt: { gte: firstDayOfMonth },
      },
    }),

    // VIP customers (>10 visits OR >$1000 spent)
    prisma.customer.count({
      where: {
        venueId,
        active: true,
        OR: [{ totalVisits: { gt: 10 } }, { totalSpent: { gt: 1000 } }],
      },
    }),

    // Average lifetime value and visits
    prisma.customer.aggregate({
      where: { venueId, active: true },
      _avg: {
        totalSpent: true,
        totalVisits: true,
      },
    }),

    // Top 5 spenders
    prisma.customer.findMany({
      where: { venueId, active: true },
      orderBy: { totalSpent: 'desc' },
      take: 5,
      select: {
        id: true,
        firstName: true,
        lastName: true,
        totalSpent: true,
        totalVisits: true,
      },
    }),
  ])

  return {
    totalCustomers,
    activeCustomers,
    newCustomersThisMonth,
    vipCustomers,
    averageLifetimeValue: avgStats._avg.totalSpent?.toNumber() || 0,
    averageVisitsPerCustomer: avgStats._avg.totalVisits || 0,
    topSpenders: topSpenders.map(c => ({
      id: c.id,
      name: `${c.firstName || ''} ${c.lastName || ''}`.trim() || 'Unknown',
      totalSpent: c.totalSpent.toNumber(),
      totalVisits: c.totalVisits,
    })),
  }
}

/**
 * Settle pending balance for a customer
 * Marks all pay-later orders as paid (for cash/deposit payments received outside the system)
 *
 * @param venueId - Venue ID (multi-tenant filter)
 * @param customerId - Customer ID
 * @param notes - Optional notes about the settlement (e.g., "Paid in cash", "Bank transfer received")
 * @returns Settlement result with settled orders count and total amount
 */
export async function settleCustomerBalance(
  venueId: string,
  customerId: string,
  notes?: string,
  actorStaffId: string | null = null,
): Promise<
  {
    settledOrderCount: number
    settledAmount: number
    message: string
  } & PendienteEnEncargos
> {
  // Verify customer exists and belongs to this venue
  const customer = await prisma.customer.findFirst({
    where: {
      id: customerId,
      venueId, // ✅ CRITICAL: Multi-tenant filter
    },
    include: {
      orderAssociations: {
        where: {
          order: {
            paymentStatus: { in: ['PENDING', 'PARTIAL'] },
            remainingBalance: { gt: 0 },
            ...CUENTA_NO_CANCELADA,
            // Un cobro con tarjeta que falló no es fiado: «Liquidar todo» lo marcaría pagado en efectivo sin que nadie pagara.
            ...NO_ES_COBRO_DEL_MOMENTO,
            // Pedidos en línea fase 2 (Codex r1 C1): uno pagado con tarjeta en línea tampoco, aunque la TPV le haya ligado un
            // cliente: su dinero ya está en Stripe. `NOT` + `is` también deja pasar las cuentas sin pedido en línea.
            NOT: [{ onlineOrder: { is: { paymentMode: OnlineOrderPaymentMode.CARD_ONLINE } } }],
          },
        },
        include: {
          order: {
            select: {
              id: true,
              orderNumber: true,
              remainingBalance: true,
              total: true,
              workOrderId: true,
            },
          },
        },
      },
    },
  })

  if (!customer) {
    throw new NotFoundError('El cliente no existe')
  }

  // Un encargo se cobra en Encargos, con su forma de pago: aquí quedaría como efectivo. No se liquida, y se dice.
  const porCobrar = customer.orderAssociations || []
  const pendingOrders = porCobrar.filter(oc => !oc.order.workOrderId)
  const encargos = porCobrar.filter(oc => oc.order.workOrderId)
  const deEncargos: PendienteEnEncargos = encargos.length
    ? {
        pendingInWorkOrders: {
          count: encargos.length,
          amount: Prisma.Decimal.sum(...encargos.map(oc => oc.order.remainingBalance)).toNumber(),
        },
      }
    : {}

  if (pendingOrders.length === 0) {
    return {
      settledOrderCount: 0,
      settledAmount: 0,
      message: encargos.length ? 'Lo que debe es de encargos. Se cobra en Encargos, con su forma de pago.' : 'No pending balance to settle',
      ...deEncargos,
    }
  }

  // Update all pending orders to mark them as paid and create payment records
  //
  // 🔴 CAS por orden (fase 5, audit Codex): el update era CIEGO, así que esta
  // liquidación masiva competía con `settleOrder` y con los cobros del TPV —
  // dos caminos podían crear DOS pagos por la MISMA orden. Ahora sólo quien
  // gana la transición PENDING/PARTIAL → PAID crea el Payment.
  //
  // 🔴 Y también deduce: marcaba PAID sin tocar inventario. El vale nace dentro
  // del mismo CAS, así que el perdedor tampoco puede descontar.
  // 🔴 LA lista de lo que ESTA llamada liquidó de verdad — no las que estaban
  // pendientes al leer al cliente. TODO lo que se reporta hacia afuera sale de
  // aquí: el hook de referidos, el conteo, el monto, el mensaje y el
  // ActivityLog. Una sola fuente, para que no se puedan desincronizar.
  //
  // `pendingOrders` es una FOTO tomada en `:702`; entre esa lectura y el CAS de
  // abajo el TPV puede cobrar una de esas órdenes. Antes el reporte salía de la
  // foto: con 3 cuentas de $300 y una cobrada por otro camino, se creaban 2
  // Payment ($600) pero se le respondía al cajero "3 order(s) totaling 900" y se
  // escribía un ActivityLog con 900 — la bitácora contando el dinero DOS veces,
  // justo el registro del que dependemos para investigar un incidente.
  const reconciliationEnabled = await resolvePaymentShiftReconciliationEnabled(prisma, venueId)
  const targetOrderIds = [...new Set(pendingOrders.map(oc => oc.order.id))].sort()
  // R11-8: los vales v7 de cada venta; se importa ANTES de abrir la transacción (para no cargar módulos dentro de ella).
  const { lockAreaTicketCheckoutHierarchy, cerrarSesionDeValesAlCerrarLaVenta } = await import(
    '@/services/mobile/areaTicketV7.mobile.service'
  )
  // R65 b: lo que el cuerpo acumula (cobros, vales, sesiones cerradas) nace DENTRO de cada intento y sale en su RETORNO; un intento
  // abortado por 40P01 no deja nada a medias y lo de después del commit lee sólo lo del ganador.
  const { settled, postingIds, sesionesDeValesCerradas } = await withDeadlockRetry(
    async tx => {
      const settled: Array<{ orderId: string; amount: number; paymentId?: string; baseParaLealtad: number; tableId: string | null }> = []
      const postingIds: string[] = []
      let sesionesDeValesCerradas = 0
      // El mismo cerco de borrado de demo que el cobro individual, antes de reclamar cualquier fila de su unidad.
      await tx.$queryRaw`SELECT id FROM "Venue" WHERE id=${venueId} FOR KEY SHARE`
      // Orden global para writers de dinero sobre Orders EXISTENTES: primero se
      // toma el conjunto completo de Orders en orden estable; sólo después puede
      // tocarse Shift. Así un settle masivo nunca queda con Order A + Shift
      // esperando Order B frente a un writer unitario que ya posee B.
      // R11-8: TODAS las sesiones/vales antes de cualquier Order; después la unión canónica de ventas, como topología y fiscal.
      const sesionesDeVales = new Map<string, NonNullable<Awaited<ReturnType<typeof lockAreaTicketCheckoutHierarchy>>>['session']>()
      for (const orderId of targetOrderIds) {
        const vales = await lockAreaTicketCheckoutHierarchy(tx, { venueId, orderId }, { lockOrder: false })
        if (vales) sesionesDeVales.set(orderId, vales.session)
      }
      await lockOrdersForUpdate(tx, { venueId, orderIds: targetOrderIds })
      // hz:ddfcd1d0:D5 (Codex r7 #2): una sucursal con las ventas apagadas no cobra una cuenta, tampoco desde el panel (como el efectivo del POS,
      // Codex r3 #1). Bajo el candado de las ventas, después del de la venta: o termina antes del apagado o ya lo lee.
      await assertVenueSalesEnabledInTx(tx, venueId)

      for (const orderId of targetOrderIds) {
        // `pendingOrders` es únicamente el conjunto candidato. Monto, estado y
        // fencing se releen bajo lock y con alcance tenant+cliente.
        const fresh = await tx.order.findFirst({
          where: { id: orderId, venueId, orderCustomers: { some: { customerId } }, workOrderId: null, ...NO_ES_COBRO_DEL_MOMENTO },
          select: {
            total: true,
            tipAmount: true,
            remainingBalance: true,
            paymentStatus: true,
            version: true,
            thirdPartyCashDue: true,
            status: true,
            tableId: true,
          },
        })
        if (!fresh || fresh.paymentStatus === 'PAID' || fresh.remainingBalance.lte(0)) continue
        // Rappi 2b (T7): el barrido no liquida un pedido de Rappi en efectivo (no sabe repartir venta, propina y lo de Rappi).
        if (esRappiEnEfectivo(fresh)) continue
        // Pedidos en línea fase 2 (Codex r1 C1): la selección ya los excluye; bajo el candado, la guarda de siempre (T8).
        await assertNotCardOnlineOrderInTx(tx, { venueId, orderId })

        const paidAgg = await tx.payment.aggregate({
          where: { orderId, venueId, status: 'COMPLETED' },
          _sum: { amount: true, tipAmount: true },
        })
        const paidSum = new Prisma.Decimal(paidAgg._sum.amount ?? 0)
        const orderTotalSansTips = new Prisma.Decimal(fresh.total).minus(fresh.tipAmount ?? 0)
        const remainingByPayments = Prisma.Decimal.max(0, orderTotalSansTips.minus(paidSum)).toDecimalPlaces(2)
        const remainingBalance = Prisma.Decimal.min(new Prisma.Decimal(fresh.remainingBalance), remainingByPayments).toDecimalPlaces(2)
        if (remainingBalance.lte(0)) continue

        const transition = await tx.order.updateMany({
          where: {
            id: orderId,
            venueId,
            paymentStatus: { in: ['PENDING', 'PARTIAL'] },
            ...CUENTA_NO_CANCELADA, // la candidata pudo cancelarse entre la lectura del cliente y el candado
            version: fresh.version,
            remainingBalance: fresh.remainingBalance as any,
          },
          data: {
            paymentStatus: 'PAID',
            paidAmount: fresh.total,
            remainingBalance: 0,
            version: { increment: 1 },
            // Queda cerrada, como al cobrarla en la caja (hz:15ec4b14:D2). Una cancelada no llega aquí: la excluye el `where`.
            ...(fresh.status !== 'COMPLETED' && { status: 'COMPLETED' as const, completedAt: new Date() }),
            // 🔴 Liquidar ES el momento en que la orden queda PAGADA: elegibilidad de lealtad como en
            // la PAX y el efectivo móvil (revisión del 5-sep-2026). Todo lo que este camino liquida
            // tiene cliente por construcción — era el sello que más seguro se perdía.
            loyaltyEligibleAt: new Date(),
            loyaltyStaffId: actorStaffId,
          },
        })
        if (transition.count === 0) continue
        const priorCompletedPaymentCount =
          (await tx.payment.count({
            where: { orderId, venueId, status: 'COMPLETED', type: { not: 'REFUND' } },
          })) ?? 0
        // Se registra el MISMO `remainingBalance` que va al Payment de abajo: el
        // monto reportado es la suma exacta de los pagos creados, no un recálculo
        // que pueda divergir de ellos.
        const remainingBalancePesos = remainingBalance.toNumber()
        settled.push({
          orderId,
          amount: remainingBalancePesos,
          baseParaLealtad: Math.max(0, orderTotalSansTips.toNumber()),
          tableId: fresh.tableId,
        })

        const shiftAmount = remainingBalance
        const shiftTip = new Prisma.Decimal(0)
        const shiftClaim = await claimShiftForCapturedPayment(tx, {
          venueId,
          amountPesos: shiftAmount,
          tipPesos: shiftTip,
          incrementTotalOrders: priorCompletedPaymentCount === 0,
          orderId,
        })

        // Create a payment record to track the settlement
        const settlementPayment = await tx.payment.create({
          data: {
            venueId,
            orderId,
            shiftId: shiftClaim.shiftId ? shiftClaim.shiftId : undefined,
            amount: remainingBalance,
            tipAmount: 0,
            method: 'CASH', // Default to cash for manual settlements
            // 🔴 Decisión del founder (27-ago): este efectivo SÍ entró al cajón (fase 2).
            fundsFlow: 'CASH_DRAWER',
            status: 'COMPLETED',
            feePercentage: 0,
            feeAmount: 0,
            netAmount: remainingBalance,
            source: 'OTHER',
            processorData: notes ? { settlementNote: notes, settledViaDashboard: true } : { settledViaDashboard: true },
          },
        })

        await recordPendingPaymentShiftReconciliation(tx, {
          claim: shiftClaim,
          venueId,
          paymentId: settlementPayment.id,
          orderId,
          staffId: actorStaffId,
          channel: 'settleCustomerBalance',
          amountPesos: shiftAmount,
          tipPesos: shiftTip,
          reconciliationEnabled,
        })

        // hz:de3ca3e4:D1 (v12.3 B1): la gaveta abierta de su caja se GUARDA en el pago aquí (ayudante común de los escritores de efectivo):
        // si alguien firma antes de que se anote el movimiento, entra NORMAL a ese corte.
        await guardarLaCajaDelCobroEnTx(tx, {
          venueId,
          paymentId: settlementPayment.id,
          caja: { tipo: 'PRINCIPAL' },
          llegada: settlementPayment.createdAt,
          horaDelCobro: null,
          efectivo: paymentCountsAsDrawerCash(settlementPayment),
        })

        // 🔴 S9 v5 (B3): la nota del dinero que entra en cada cuenta; «Liquidar todo» nunca reabre (rechaza las canceladas).
        await notarDineroEnFolioCerradoEnTx(tx, {
          venueId,
          orderId,
          entra: remainingBalance,
          reabierta: false,
          canal: 'settleCustomerBalance',
          paymentId: settlementPayment.id,
          staffId: actorStaffId,
        })

        settled[settled.length - 1].paymentId = settlementPayment.id

        const itemsParaPosting = await tx.orderItem.findMany({
          where: { orderId },
          include: { modifiers: { include: { modifier: true } } },
        })
        const posting = await createSalePostingInTx(tx, {
          venueId,
          orderId,
          items: itemsParaPosting as any,
          staffId: null,
        })
        if (posting?.id) postingIds.push(posting.id)
        // 🔴 R11-8: este vale ya tomó todos los renglones (también los del vale v7): la sesión deja de presentarse cobrable.
        const sesion = sesionesDeVales.get(orderId)
        if (sesion && (await cerrarSesionDeValesAlCerrarLaVenta(tx, sesion, { venueId, orderId }))) sesionesDeValesCerradas += 1
        // R8: liquidar el saldo de un cliente también activa los sobres de una cuenta de tarjetas.
        await alQuedarPagadaEnTx(tx, { venueId, orderId, staffId: null, items: itemsParaPosting })
        // FT-GRAVES T2: el MISMO gancho de comisión que la terminal, con el dinero. El esquema decide a quién; sin persona, nada.
        await enqueuePaymentCommissionInTx(tx, settlementPayment.id)
      }
      return { settled, postingIds, sesionesDeValesCerradas }
    },
    { etiqueta: 'settleCustomerBalance', ...ORDER_LOCK_WAIT_BUDGET },
  )

  // D10-B: liquidar en efectivo una cuenta con una tarjeta en duda deja su rastro. Sin esperarlo, y de una en una: «Liquidar todo»
  // puede traer muchas cuentas y esto no debe gastar una conexión por cada una al mismo tiempo.
  void (async () => {
    for (const s of settled) {
      if (!s.paymentId) continue
      await avisarEfectivoConTarjetaEnDuda({
        id: s.paymentId,
        venueId,
        orderId: s.orderId,
        amount: s.amount,
        tipAmount: 0,
        method: 'CASH',
        fundsFlow: 'CASH_DRAWER',
        processedById: actorStaffId,
      })
    }
  })()

  // Fase 2 de la unificación de caja: cada liquidación en efectivo sube el cajón. Después del
  // commit y fail-open, igual que el vale de inventario de abajo.
  for (const s of settled) {
    if (!s.paymentId) continue
    try {
      await postCashSaleToDrawer({
        venueId,
        paymentId: s.paymentId,
        // Varias cajas: la liquidación del panel es un pago nuevo sin aparato, de la principal (D-M15).
        caja: { tipo: 'PRINCIPAL' },
        orderId: s.orderId,
        status: 'COMPLETED',
        type: 'REGULAR',
        amount: s.amount,
        tipAmount: 0,
        method: 'CASH',
        fundsFlow: 'CASH_DRAWER',
        staffId: null,
      })
    } catch (err) {
      logger.error('[CASH-DRAWER] Falló registrar la liquidación del cliente en el cajón (la liquidación NO se afecta)', {
        customerId,
        orderId: s.orderId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const { liberarMesasLiquidadas } = await import('../tpv/table.tpv.service')
  await liberarMesasLiquidadas(
    venueId,
    settled.flatMap(s => s.tableId ?? []),
  )

  // 🔴 Lealtad por cada orden liquidada: la MISMA regla que todos los canales de cobro. El cliente
  // es el de esta liquidación (todas sus órdenes lo llevan por construcción); `OrderCustomer` manda
  // si existe y el cliente entra como respaldo. Import dinámico: el helper importa de este archivo.
  for (const s of settled) {
    try {
      const { awardLoyaltyForPaidOrder } = await import('@/services/shared/loyaltyOnPaidOrder')
      await awardLoyaltyForPaidOrder({
        venueId,
        orderId: s.orderId,
        orderTotal: s.baseParaLealtad,
        staffId: actorStaffId,
        legacyCustomer: { id: customer.id, firstName: customer.firstName, lastName: customer.lastName },
      })
    } catch (err) {
      logger.error('[LOYALTY] Falló acreditar la lealtad al liquidar el saldo del cliente (la liquidación NO se afecta)', {
        customerId,
        orderId: s.orderId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  // Aplicar los vales ya commiteados. Un fallo aquí NO afecta la liquidación:
  // el posting queda pendiente y el sweeper lo reintenta.
  for (const postingId of postingIds) {
    try {
      await applySalePosting(postingId, actorStaffId)
    } catch (err) {
      logger.error('[InventoryPosting] Falló la deducción al liquidar el saldo del cliente', {
        customerId,
        postingId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  // REFERRAL HOOK: each settled order may have had a pending referral — trigger qualification
  // (idempotent: no-ops if no PENDING Referral matches each orderId)
  //
  // 🔴 Sobre `settled`, NO sobre `pendingOrders`: la que perdió el CAS no la
  // liquidó ESTA llamada (se le adelantó `settleOrder` o un cobro del TPV).
  // Dispararle el hook es afirmar un cobro que este camino no hizo — y
  // `onOrderPaid` reclama el referido y quema un `ReferralTierUnlock`, que se
  // gana UNA vez en la vida y no se re-emite.
  //
  // Corre DESPUÉS del commit de la transacción de arriba, y eso es obligatorio:
  // `onOrderPaid` abre su propia transacción y relee la orden, así que llamarlo
  // dentro de la nuestra le escondería el `PAID` sin commitear y mataría la
  // calificación en silencio. Ver su precondición.
  //
  // El try/catch por orden se conserva: un fallo del hook nunca puede tumbar una
  // liquidación ya commiteada.
  try {
    const { onOrderPaid } = await import('@/services/referrals/referralQualification.service')
    for (const { orderId } of settled) {
      try {
        await onOrderPaid({ orderId, venueId })
      } catch (err) {
        console.error('[referral hook] onOrderPaid failed for order', orderId, err)
      }
    }
  } catch (err) {
    console.error('[referral hook] Failed to import referralQualification.service', err)
  }

  // 🔴 Conteo, monto, mensaje y bitácora: los CUATRO salen de `settled`, nunca
  // de `pendingOrders`. Arreglar sólo el referido y dejar los pesos colgados de
  // la foto inicial era la asimetría que nadie iba a poder explicar después.
  const settledOrderCount = settled.length
  const settledAmount = settled.reduce((sum, s) => sum + s.amount, 0)

  logger.info(`Customer balance settled: ${customerId}`, {
    venueId,
    customerId,
    settledOrderCount,
    settledAmount,
    // Cuántas candidatas había al leer al cliente. Si no cuadra con
    // `settledOrderCount`, otro camino cobró en medio — es dato de diagnóstico,
    // no un error.
    candidateOrderCount: pendingOrders.length,
    notes,
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'CUSTOMER_BALANCE_SETTLED',
    entity: 'Customer',
    entityId: customerId,
    data: { settledOrderCount, settledAmount, ...(sesionesDeValesCerradas > 0 ? { sesionesDeValesCerradas } : {}) },
  })

  return {
    settledOrderCount,
    settledAmount,
    message: `Successfully settled ${settledOrderCount} order(s) totaling ${settledAmount}`,
    ...deEncargos,
  }
}

/**
 * Update customer metrics when an order is completed
 * (Called from order/payment service)
 *
 * `options.skipVisit`: la venta nueva de un cambio de producto (spec 2026-10-20 §7.7) no es una visita nueva. Sólo suma al gasto
 * lo cobrado de más (`orderTotal` = esa base): ni visita ni fechas de visita. Sin la opción, todo como siempre.
 */
export async function updateCustomerMetrics(
  customerId: string,
  orderTotal: number,
  orderId?: string,
  venueId?: string,
  options?: { skipVisit?: boolean },
) {
  if (orderId) {
    const applied = await withDeadlockRetry(
      async tx => {
        // Metrics for different orders of the same customer must serialize. Without
        // the row lock, two payments can read the same counters and the later
        // absolute update silently overwrites the earlier one.
        // NO KEY: con `FOR UPDATE`, quien ya tiene la cuenta y guarda en ella (la base revisa su cliente) se traba con esta métrica, que
        // espera esa cuenta. Le tocaba a la tarjeta de la terminal, que no se repite sola.
        type Fila = {
          id: string
          venueId: string
          totalVisits: number
          totalSpent: Prisma.Decimal
          firstVisitAt: Date | null
          juntadaConId: string | null
        }
        const leer = async (id: string) =>
          (
            await tx.$queryRaw<Fila[]>`
            SELECT "id", "venueId", "totalVisits", "totalSpent", "firstVisitAt", "juntadaConId"
            FROM "Customer"
            WHERE "id" = ${id}
            FOR NO KEY UPDATE
          `
          )[0]
        let customer = await leer(customerId)
        // hz:95925cb6:D13: una venta que llega con el id de una ficha que se juntó con otra suma en la que quedó (la base ya guardó ahí
        // la venta y su métrica). Un salto basta: juntar frena las cadenas.
        if (customer?.juntadaConId) customer = await leer(customer.juntadaConId)

        if (!customer) {
          logger.warn(`Customer ${customerId} not found for metrics update`)
          return false
        }
        if (venueId && customer.venueId !== venueId) {
          logger.warn('Customer metrics tenant mismatch ignored', { customerId, orderId, venueId, customerVenueId: customer.venueId })
          return false
        }

        const existing = await tx.customerOrderMetric.findUnique({
          where: { customerId_orderId: { customerId: customer.id, orderId } },
          select: { id: true },
        })
        if (existing) return false

        const newTotalVisits = customer.totalVisits + 1
        const newTotalSpent = customer.totalSpent.toNumber() + orderTotal
        const now = new Date()

        await tx.customerOrderMetric.create({
          data: { customerId: customer.id, orderId, venueId: customer.venueId, amount: orderTotal },
        })
        if (options?.skipVisit) {
          // No es una visita nueva: el gasto sí sube; el promedio se reparte entre las visitas que ya había (sin visitas, no se toca).
          await tx.customer.update({
            where: { id: customer.id },
            data: {
              totalSpent: newTotalSpent,
              ...(customer.totalVisits > 0 ? { averageOrderValue: newTotalSpent / customer.totalVisits } : {}),
            },
          })
          return true
        }
        await tx.customer.update({
          where: { id: customer.id },
          data: {
            totalVisits: newTotalVisits,
            totalSpent: newTotalSpent,
            averageOrderValue: newTotalSpent / newTotalVisits,
            lastVisitAt: now,
            firstVisitAt: customer.firstVisitAt || now,
          },
        })

        return true
      },
      { etiqueta: 'updateCustomerMetrics' },
    )

    if (applied) {
      logger.info(`Customer metrics updated: ${customerId}`, { customerId, orderId, orderTotal })
    }
    return
  }

  // Backward-compatible path for non-order adjustments. Paid-order callers must
  // always provide orderId so retries are structurally idempotent.
  const customer = await prisma.customer.findUnique({
    where: { id: customerId },
    select: {
      totalVisits: true,
      totalSpent: true,
      firstVisitAt: true,
    },
  })

  if (!customer) {
    logger.warn(`Customer ${customerId} not found for metrics update`)
    return
  }

  const newTotalVisits = customer.totalVisits + 1
  const newTotalSpent = customer.totalSpent.toNumber() + orderTotal
  const newAverageOrderValue = newTotalSpent / newTotalVisits

  await withDeadlockRetry(
    tx =>
      tx.customer.update({
        where: { id: customerId },
        data: {
          totalVisits: newTotalVisits,
          totalSpent: newTotalSpent,
          averageOrderValue: newAverageOrderValue,
          lastVisitAt: new Date(),
          firstVisitAt: customer.firstVisitAt || new Date(), // Set only if null
        },
      }),
    { etiqueta: 'updateCustomerMetrics' },
  )

  logger.info(`Customer metrics updated: ${customerId}`, {
    customerId,
    totalVisits: newTotalVisits,
    totalSpent: newTotalSpent,
  })
}

// ==========================================
// FASE 1 — APROBACIÓN DE CLIENTES (el negocio decide quién reserva en línea)
// ==========================================

/**
 * La decisión del staff, desde el dashboard.
 *
 * La lógica dura (lock de fila, write-CAS sobre `approvalVersion`, ActivityLog y outbox de
 * correo) vive en `customerBookingAccess.service`; aquí sólo se abre la transacción y se
 * resuelve la organización.
 *
 * 🔴 `organizationId` sale del VENUE, no del token de quien aprueba. Un SUPERADMIN —o alguien
 * con varias organizaciones— traería en su token la organización equivocada, y el rastro de
 * auditoría quedaría archivado bajo un negocio que no es.
 */
export async function decideCustomerApprovalFromDashboard(
  venueId: string,
  customerId: string,
  input: { decision: 'APPROVED' | 'REJECTED'; reason?: string; expectedVersion: number; actorStaffId: string },
): Promise<{ approvalStatus: CustomerApprovalStatus; approvalVersion: number; changed: boolean }> {
  return withDeadlockRetry(
    async tx => {
      const venue = await tx.venue.findUnique({ where: { id: venueId }, select: { organizationId: true } })
      if (!venue) throw new NotFoundError('Negocio no encontrado')

      return decideCustomerApproval(tx, {
        customerId,
        venueId,
        organizationId: venue.organizationId,
        decision: input.decision,
        reason: input.reason,
        expectedVersion: input.expectedVersion,
        actorStaffId: input.actorStaffId,
      })
    },
    { etiqueta: 'decideCustomerApprovalFromDashboard' },
  )
}

/**
 * La bandeja "En espera de aprobación".
 *
 * Orden ASCENDENTE por `approvalRequestedAt`: quien lleva más tiempo esperando se atiende
 * primero. Al revés, en un día ocupado la que pidió en la mañana queda sepultada bajo las de
 * la tarde y nunca la aprueban.
 */
export async function listCustomersAwaitingApproval(
  venueId: string,
  opts: { page?: number; pageSize?: number } = {},
): Promise<{ data: unknown[]; meta: { page: number; pageSize: number; total: number } }> {
  const page = Math.max(1, opts.page ?? 1)
  const pageSize = Math.min(100, Math.max(1, opts.pageSize ?? 20))

  // hz:575c6f3a:D1: una ficha eliminada ya no espera aprobación.
  const where = { venueId, approvalStatus: CustomerApprovalStatus.PENDING, active: true }
  const [data, total] = await Promise.all([
    prisma.customer.findMany({
      where,
      // 🔴 `id` como desempate al final, o la paginación pierde filas: `approvalRequestedAt`
      // NO es único —dos personas que se registran en el mismo instante lo comparten— y
      // Postgres es libre de ordenarlas distinto en cada página. Lo cazó el guardia
      // `pagination-stability.guard`.
      orderBy: [{ approvalRequestedAt: 'asc' }, { id: 'asc' }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        phone: true,
        approvalStatus: true,
        approvalVersion: true,
        approvalRequestedAt: true,
        accountActivatedAt: true,
        createdAt: true,
      },
    }),
    prisma.customer.count({ where }),
  ])

  return { data, meta: { page, pageSize, total } }
}
