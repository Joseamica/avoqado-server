/**
 * Customer TPV Service
 *
 * Optimized for fast customer lookup at checkout.
 * Returns minimal data needed for POS display.
 *
 * @see docs/CUSTOMER_DISCOUNT_IMPLEMENTATION_PLAN.md - Phase 1 TPV Customer Lookup
 */

import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { BadRequestError, NotFoundError } from '@/errors/AppError'
import logger from '@/config/logger'
import { taparLoEscrito, telefonoTapado } from '@/observability/contactosTapados'
import { mismoCorreo } from '@/utils/mismoNombre'
import { findCustomerIdByPhone } from '@/services/public/customerPhoneLookup'
import { condicionSqlDeBusqueda, interpretarBusquedaDeClientes, type CustomerSearch } from '@/services/shared/customerSearch'
import { descuentosDeLosClientes, type DescuentoDelCliente } from '@/services/shared/descuentoDelCliente.service'

// ==========================================
// TYPES & INTERFACES
// ==========================================

export interface CustomerSearchResult {
  id: string
  firstName: string | null
  lastName: string | null
  email: string | null
  phone: string | null
  loyaltyPoints: number
  totalVisits: number
  totalSpent: number
  customerGroup: {
    id: string
    name: string
    color: string | null
  } | null
  /** Siempre presente en las respuestas nuevas; null si el cliente no tiene descuento. Las terminales viejas lo ignoran. */
  descuentoDelCliente: DescuentoDelCliente | null
}

interface QuickCreateCustomerData {
  firstName?: string
  lastName?: string
  phone?: string
  email?: string
}

/** Agrega el descuento de cada cliente con UNA sola consulta para toda la lista. */
async function conDescuentoDelCliente(
  venueId: string,
  clientes: Omit<CustomerSearchResult, 'descuentoDelCliente'>[],
): Promise<CustomerSearchResult[]> {
  try {
    const descuentos = await descuentosDeLosClientes(
      venueId,
      clientes.map(c => c.id),
    )
    return clientes.map(c => ({ ...c, descuentoDelCliente: descuentos.get(c.id) ?? null }))
  } catch (err) {
    // Elegir cliente está en la ruta de cobro: si falla la consulta, se degrada (la cajera aplica el descuento a mano).
    logger.warn('[tpv-customer] no se pudo consultar el descuento de los clientes', {
      venueId,
      error: err instanceof Error ? err.message : String(err),
    })
    return clientes.map(c => ({ ...c, descuentoDelCliente: null }))
  }
}

// ==========================================
// CUSTOMER SEARCH OPERATIONS
// ==========================================

/**
 * hz:575c6f3a:D3: si el texto parece teléfono, los ids de las fichas cuyo teléfono GUARDADO trae esos dígitos, aunque se haya
 * guardado con espacios, guiones o «+52». Es la regla del panel (`interpretarBusquedaDeClientes` + `condicionSqlDeBusqueda`, la
 * misma de ANDROID sin red). Trae sólo las `limit` primeras en el MISMO orden de la lista (visitas, última visita): así la lista
 * final, que junta estas con las de nombre y correo, sale igual que si se ordenara todo (Codex r1 H2). `null` = no parece
 * teléfono (menos de 4 dígitos o con letras): se busca como antes.
 */
async function idsConEseTelefono(venueId: string, texto: string, limit: number): Promise<string[] | null> {
  const busqueda = interpretarBusquedaDeClientes(texto)
  return busqueda?.kind === 'PHONE' ? losPrimeros(venueId, busqueda, limit) : null
}

async function losPrimeros(venueId: string, busqueda: CustomerSearch, limit: number): Promise<string[]> {
  const filas = await prisma.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Customer"
    WHERE "venueId" = ${venueId} AND "active" AND ${condicionSqlDeBusqueda(busqueda)}
    ORDER BY "totalVisits" DESC, "lastVisitAt" DESC NULLS FIRST, "id" DESC LIMIT ${limit}`
  return filas.map(f => f.id)
}

/** Los ids de una búsqueda de quien no ve el contacto (hz:e255fb63:D1); `clases` = las que admite esa caja de búsqueda. */
async function idsSinContacto(venueId: string, texto: string, limit: number, clases?: CustomerSearch['kind'][]): Promise<string[]> {
  const busqueda = interpretarBusquedaDeClientes(texto, { sinContacto: true })
  return busqueda && (!clases || clases.includes(busqueda.kind)) ? losPrimeros(venueId, busqueda, limit) : []
}

/**
 * Search customers by phone number
 * Most common lookup at checkout - optimized for speed
 *
 * @param venueId - Venue ID (multi-tenant filter)
 * @param phone - Phone number (partial match supported)
 * @param limit - Max results (default 5 for quick display)
 */
export async function findCustomerByPhone(
  venueId: string,
  phone: string,
  limit: number = 5,
  sinContacto = false,
): Promise<CustomerSearchResult[]> {
  logger.debug(`🔍 TPV Customer search by phone: ${telefonoTapado(phone)}`, { venueId })

  // Normalize phone: remove spaces, dashes, parentheses
  const normalizedPhone = phone.replace(/[\s\-()]/g, '')
  const ids = sinContacto
    ? await idsSinContacto(venueId, phone, limit, ['TELEFONO_COMPLETO', 'TERMINACION'])
    : await idsConEseTelefono(venueId, phone, limit)

  const customers = await prisma.customer.findMany({
    where: {
      venueId,
      active: true,
      ...(ids ? { id: { in: ids } } : { phone: { contains: normalizedPhone, mode: 'insensitive' as const } }),
    },
    take: limit,
    orderBy: [{ totalVisits: 'desc' }, { lastVisitAt: 'desc' }],
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
      phone: true,
      loyaltyPoints: true,
      totalVisits: true,
      totalSpent: true,
      customerGroup: {
        select: {
          id: true,
          name: true,
          color: true,
        },
      },
    },
  })

  logger.info(`✅ Found ${customers.length} customers by phone`, {
    venueId,
    phone: telefonoTapado(normalizedPhone),
    count: customers.length,
  })

  return conDescuentoDelCliente(
    venueId,
    customers.map(c => ({ ...c, totalSpent: c.totalSpent.toNumber() })),
  )
}

/**
 * Search customers by email address
 *
 * @param venueId - Venue ID (multi-tenant filter)
 * @param email - Email address (partial match supported)
 * @param limit - Max results (default 5)
 */
export async function findCustomerByEmail(
  venueId: string,
  email: string,
  limit: number = 5,
  sinContacto = false,
): Promise<CustomerSearchResult[]> {
  logger.debug(`🔍 TPV Customer search by email: ${taparLoEscrito(email)}`, { venueId })

  const customers = await prisma.customer.findMany({
    where: {
      venueId,
      active: true,
      ...(sinContacto
        ? { id: { in: await idsSinContacto(venueId, email, limit, ['CORREO_COMPLETO']) } }
        : { email: { contains: email, mode: 'insensitive' as const } }),
    },
    take: limit,
    orderBy: [{ totalVisits: 'desc' }, { lastVisitAt: 'desc' }],
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
      phone: true,
      loyaltyPoints: true,
      totalVisits: true,
      totalSpent: true,
      customerGroup: {
        select: {
          id: true,
          name: true,
          color: true,
        },
      },
    },
  })

  logger.info(`✅ Found ${customers.length} customers by email`, {
    venueId,
    email: taparLoEscrito(email),
    count: customers.length,
  })

  return conDescuentoDelCliente(
    venueId,
    customers.map(c => ({ ...c, totalSpent: c.totalSpent.toNumber() })),
  )
}

/**
 * General customer search (name, email, or phone)
 * For search box in TPV that accepts any input
 *
 * hz:2d85d6fc:D30: la regla del panel también para el nombre (cada palabra en nombre, apellido o correo, sin acentos): «Ana López»
 * no encontraba a nadie, porque se comparaba entero contra cada campo. Lo que esa regla no mira se sigue buscando como antes:
 * dígitos en un nombre o correo, letras que no pliega («Nguyễn») y un pedazo de teléfono corto (menos de 4) o con puntos.
 *
 * @param venueId - Venue ID (multi-tenant filter)
 * @param query - Search query (searches firstName, lastName, email, phone)
 * @param limit - Max results (default 10)
 */
export async function searchCustomers(
  venueId: string,
  query: string,
  limit: number = 10,
  sinContacto = false,
): Promise<CustomerSearchResult[]> {
  logger.debug(`🔍 TPV Customer general search: ${taparLoEscrito(query)}`, { venueId })

  if (!query || query.trim().length < 2) {
    return []
  }

  const searchTerm = query.trim()
  const busqueda = interpretarBusquedaDeClientes(searchTerm, { sinContacto })
  const ids = busqueda ? await losPrimeros(venueId, busqueda, limit) : []
  const entero = { contains: searchTerm, mode: 'insensitive' as const }
  const comoAntes: Prisma.CustomerWhereInput[] = sinContacto ? [] : [{ firstName: entero }, { lastName: entero }, { email: entero }]
  if (!sinContacto && busqueda?.kind !== 'PHONE' && /\d/.test(searchTerm))
    comoAntes.push({ phone: { contains: searchTerm.replace(/[\s\-()]/g, ''), mode: 'insensitive' } })

  const customers = await prisma.customer.findMany({
    where: {
      venueId,
      active: true,
      OR: [{ id: { in: ids } }, ...comoAntes],
    },
    take: limit,
    orderBy: [{ totalVisits: 'desc' }, { lastVisitAt: 'desc' }],
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
      phone: true,
      loyaltyPoints: true,
      totalVisits: true,
      totalSpent: true,
      customerGroup: {
        select: {
          id: true,
          name: true,
          color: true,
        },
      },
    },
  })

  logger.info(`✅ Found ${customers.length} customers by search`, {
    venueId,
    query: taparLoEscrito(searchTerm),
    count: customers.length,
  })

  return conDescuentoDelCliente(
    venueId,
    customers.map(c => ({ ...c, totalSpent: c.totalSpent.toNumber() })),
  )
}

/**
 * Get customer by ID (for checkout confirmation)
 * Returns customer data needed for order association
 *
 * @param venueId - Venue ID (multi-tenant filter)
 * @param customerId - Customer ID
 */
export async function getCustomerForCheckout(venueId: string, customerId: string): Promise<CustomerSearchResult> {
  const customer = await prisma.customer.findFirst({
    where: {
      id: customerId,
      venueId,
      active: true,
    },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
      phone: true,
      loyaltyPoints: true,
      totalVisits: true,
      totalSpent: true,
      customerGroup: {
        select: {
          id: true,
          name: true,
          color: true,
        },
      },
    },
  })

  if (!customer) {
    throw new NotFoundError(`Customer ${customerId} not found`)
  }

  const [conDescuento] = await conDescuentoDelCliente(venueId, [{ ...customer, totalSpent: customer.totalSpent.toNumber() }])
  return conDescuento
}

// ==========================================
// QUICK CREATE OPERATIONS
// ==========================================

/** hz:2eb4740a:D14: quien ya existía viene con su grupo, si no está eliminado. */
const CON_SU_GRUPO = {
  customerGroup: { where: { active: true }, select: { id: true, name: true, color: true } },
} as const

/**
 * Quick create a customer during checkout
 * Minimal required data - can be completed later in dashboard
 *
 * @param venueId - Venue ID (multi-tenant assignment)
 * @param data - Customer data (at least phone or email required)
 */
export async function quickCreateCustomer(venueId: string, data: QuickCreateCustomerData): Promise<CustomerSearchResult> {
  logger.info(`🆕 TPV Quick create customer`, { venueId })

  // Validate at least phone or email provided
  if (!data.phone && !data.email) {
    throw new BadRequestError('At least phone or email is required')
  }

  // Check for duplicate phone
  if (data.phone) {
    const normalizedPhone = data.phone.replace(/[\s\-()]/g, '')
    // hz:575c6f3a:D2: tal cual y luego el mismo número escrito de otra forma («+52 55…», con espacios), como el alta del panel.
    // Antes era `contains`: no veía esas formas y unos dígitos sueltos regresaban a OTRA persona cuyo teléfono los contenía.
    let existingByPhone = await prisma.customer.findFirst({ where: { venueId, phone: normalizedPhone }, include: CON_SU_GRUPO })
    if (!existingByPhone) {
      const id = await findCustomerIdByPhone(prisma, venueId, normalizedPhone)
      if (id) existingByPhone = await prisma.customer.findFirst({ where: { id, venueId }, include: CON_SU_GRUPO })
    }

    if (existingByPhone) {
      logger.info(`📋 Customer already exists by phone, returning existing`, {
        venueId,
        customerId: existingByPhone.id,
      })

      const [conDescuento] = await conDescuentoDelCliente(venueId, [
        {
          id: existingByPhone.id,
          firstName: existingByPhone.firstName,
          lastName: existingByPhone.lastName,
          email: existingByPhone.email,
          phone: existingByPhone.phone,
          loyaltyPoints: existingByPhone.loyaltyPoints,
          totalVisits: existingByPhone.totalVisits,
          totalSpent: existingByPhone.totalSpent.toNumber(),
          customerGroup: existingByPhone.customerGroup,
        },
      ])
      return conDescuento
    }
  }

  // Check for duplicate email
  if (data.email) {
    const existingByEmail = await prisma.customer.findFirst({
      where: {
        venueId,
        email: mismoCorreo(data.email),
      },
      include: CON_SU_GRUPO,
    })

    if (existingByEmail) {
      logger.info(`📋 Customer already exists by email, returning existing`, {
        venueId,
        customerId: existingByEmail.id,
      })

      const [conDescuento] = await conDescuentoDelCliente(venueId, [
        {
          id: existingByEmail.id,
          firstName: existingByEmail.firstName,
          lastName: existingByEmail.lastName,
          email: existingByEmail.email,
          phone: existingByEmail.phone,
          loyaltyPoints: existingByEmail.loyaltyPoints,
          totalVisits: existingByEmail.totalVisits,
          totalSpent: existingByEmail.totalSpent.toNumber(),
          customerGroup: existingByEmail.customerGroup,
        },
      ])
      return conDescuento
    }
  }

  // Create new customer
  const customer = await withDeadlockRetry(
    tx =>
      tx.customer.create({
        data: {
          venueId,
          firstName: data.firstName,
          lastName: data.lastName,
          phone: data.phone?.replace(/[\s\-()]/g, ''),
          email: data.email?.toLowerCase(),
        },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          phone: true,
          loyaltyPoints: true,
          totalVisits: true,
          totalSpent: true,
          referralCode: true,
          customerGroup: {
            select: {
              id: true,
              name: true,
              color: true,
            },
          },
        },
      }),
    { etiqueta: 'quickCreateCustomer' },
  )

  logger.info(`✅ Customer created from TPV`, {
    venueId,
    customerId: customer.id,
  })

  // REFERRAL HOOK: auto-generate referralCode if program is active
  // for this venue, then fire the welcome email when the customer is
  // both contactable (email present) and opted in. Wrapped in
  // try/catch to keep referral failures from breaking TPV flows.
  try {
    const cfg = await prisma.referralProgramConfig.findUnique({
      where: { venueId },
      select: { active: true, codePrefix: true, newCustomerDiscountPercent: true, welcomeMessageTemplate: true },
    })
    if (cfg?.active && !customer.referralCode) {
      const venue = await prisma.venue.findUnique({
        where: { id: venueId },
        select: { slug: true, name: true },
      })
      const { generateReferralCode } = await import('@/services/referrals/referralCode.service')
      const generated = await generateReferralCode({
        venueId,
        venuePrefix: cfg.codePrefix ?? venue?.slug ?? venueId.slice(-8),
        customerName: [customer.firstName, customer.lastName].filter(Boolean).join(' '),
      })
      // Sólo si sigue sin código: el reparto en segundo plano (al activar o reactivar referidos) pudo darle uno, quizá ya
      // compartido. Entonces ése es el suyo y es el que va en el correo (D28, Codex r5 #2).
      const { count } = await withDeadlockRetry(
        tx => tx.customer.updateMany({ where: { id: customer.id, referralCode: null, active: true }, data: { referralCode: generated } }),
        { etiqueta: 'quickCreateCustomer' },
      )
      const code =
        count === 1
          ? generated
          : // Sin fila (se borró entretanto) no hay código guardado: nunca se manda uno que no existe (Codex r6).
            ((await prisma.customer.findUnique({ where: { id: customer.id }, select: { referralCode: true } }))?.referralCode ?? null)

      // TPV quick-add does not capture marketingConsent, so we fetch
      // it explicitly. Default to false — if a customer hasn't opted
      // in via dashboard, no email goes out.
      if (code && customer.email && venue) {
        try {
          const flags = await prisma.customer.findUnique({
            where: { id: customer.id },
            select: { marketingConsent: true },
          })
          if (flags?.marketingConsent) {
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
          }
        } catch (emailErr) {
          logger.error('[referral-welcome-email] failed', { customerId: customer.id, err: emailErr })
        }
      }
    }
  } catch (err) {
    // Don't fail customer creation if referral hook fails — just log
    logger.error('[referral hook] Failed to auto-generate referralCode for customer', customer.id, err)
  }

  // Strip referralCode from response (kept above only for the hook check)
  const { referralCode: _referralCode, ...customerResponse } = customer

  // Cliente recién creado: aún no tiene descuento asignado.
  return {
    ...customerResponse,
    totalSpent: customer.totalSpent.toNumber(),
    descuentoDelCliente: null,
  }
}

// ==========================================
// RECENT CUSTOMERS (for quick selection)
// ==========================================

/**
 * Get recent customers for quick selection in TPV
 * Returns customers who visited recently or frequently
 *
 * @param venueId - Venue ID (multi-tenant filter)
 * @param limit - Max results (default 10)
 */
export async function getRecentCustomers(venueId: string, limit: number = 10): Promise<CustomerSearchResult[]> {
  const customers = await prisma.customer.findMany({
    where: {
      venueId,
      active: true,
    },
    take: limit,
    orderBy: [{ lastVisitAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
      phone: true,
      loyaltyPoints: true,
      totalVisits: true,
      totalSpent: true,
      customerGroup: {
        select: {
          id: true,
          name: true,
          color: true,
        },
      },
    },
  })

  return conDescuentoDelCliente(
    venueId,
    customers.map(c => ({ ...c, totalSpent: c.totalSpent.toNumber() })),
  )
}
