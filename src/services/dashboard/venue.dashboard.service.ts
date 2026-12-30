// src/services/dashboard/venue.dashboard.service.ts

/**
 * Venue Dashboard Service
 *
 * ⚠️ DESIGN PRINCIPLE: HTTP-Agnostic Business Logic Layer
 *
 * Services are the CORE of the application and contain ALL business logic:
 * - Database operations (via Prisma)
 * - Business validations (uniqueness checks, constraints)
 * - Complex calculations and transformations
 * - Integration with external services (Stripe, Storage, etc.)
 *
 * Services are HTTP-agnostic:
 * ✅ Accept primitive types and DTOs (string, number, objects)
 * ✅ Return data or throw errors (never touch req/res)
 * ✅ Throw AppError subclasses for business rule violations
 * ❌ Never import Express types (Request, Response)
 * ❌ Never deal with HTTP status codes directly
 *
 * Why HTTP-agnostic?
 * - Reusable from anywhere: HTTP controllers, CLI scripts, background jobs, tests
 * - Easier to test: No HTTP mocking needed, just call functions with data
 * - True separation of concerns: Business logic ≠ Transport layer
 * - Framework independent: Could switch from Express to Fastify without touching services
 */
import prisma from '../../utils/prismaClient'
import { CON_DOCUMENTOS_KYC } from '@/utils/documentosKyc'
import { withDeadlockRetry } from '../../utils/serializableRetry'
import { effectiveExchangesEnabled } from '../exchanges/exchangeRules'
import { storeCreditAvailable } from '../storeCredit/storeCreditTender'
import { CreateVenueDto } from '../../schemas/dashboard/venue.schema'
import { EnhancedCreateVenueBody } from '../../schemas/dashboard/cost-management.schema'
import {
  Prisma,
  Venue,
  AccountType,
  EntityType,
  StaffRole,
  VerificationStatus,
  VenueStatus,
  VenueOperationalRole,
  VenueType,
} from '@prisma/client'
import AppError, { BadRequestError, ConflictError, NotFoundError } from '../../errors/AppError'
import { isValidIANATimezone } from '../../utils/sanitizeTimezone'
import { apagarVentasSoloSinEstrenar } from '../venueSalesGuard'
import { PAID_PLAN_TIER_CODES } from '../access/basePlan.service'
import { elegirFilaDelPlan } from '../access/filaDelPlan'
import { MARGEN_CHECKOUT_MS, finDePruebaDiferible } from '../billing/cobroDiferido'
import { generateSlug, validateSlug } from '../../utils/slugify'
import logger from '../../config/logger'
import { deleteVenueFolder, deleteFileFromStorage, estaEnLaCarpetaDelNegocio, extractFilePathFromUrl } from '../storage.service'
import { CAMPOS_DE_LA_VISTA_DE_DATOS, igualALoGuardado } from '../../middlewares/permisoDelGuardadoDeLaSucursal.middleware'
import { historiaDeSede, sedeConPagoAlPersonalError } from './staffPay/participacion'
import { PresupuestoDeEspera, tomarCandado } from '../../utils/esperaDeCandados'
import {
  exigirSinObligacionViva,
  getOrCreateStripeCustomer,
  updatePaymentMethod,
  createTrialSubscriptions,
  createCustomerPortalSession,
  createPlanCheckoutSession,
  versionDeFuncionesVigente,
  syncFeaturesToStripe,
  listPaymentMethods,
  detachPaymentMethod,
  setDefaultPaymentMethod,
  cobrarConLaPredeterminada,
  createTrialSetupIntent,
} from '../stripe.service'
import { autorizarObligacionNueva } from '../access/autorizarObligacionNueva'
import { exigirPrecioDeStripe, resolverPrecioDelPlan } from '../billing/precioDelPlan'
import { tarjetasDelPlan } from '../billing/tarjetaDelPlan'
import { quitarSiYaNoHayConQueCobrar } from '../planesLibres/cobroAlVencer/tarjeta.service'
import { exigirNombreDelPlanAlDia } from '../billing/nombreDelPlanEnStripe'
import {
  MENSAJE_PLAN_NO_CONFIGURADO,
  numeroDeLaVigente,
  ofertaPorNumero,
  ofertaVigente,
  versionQueCobra,
  type OfertaVigente,
  type Periodicidad,
  type PlanPagado,
} from '../billing/planOffer'
import { planDeLaOferta } from '../billing/planOfferV2'
import { escribirPruebaLocal, exigirSinPlanPagado, pruebaDe, puedeEmpezarPruebaLocal } from '../planesLibres/pruebaLocal.service'
import { cobroEnCursoSiVencio, tomarCandadoDeObligaciones } from '../planesLibres/planQueManda'
import { exigirQueStripeNoCobreUnPlan, TIMEOUT_CON_STRIPE_MS } from '../planesLibres/sinPlanQueStripeCobre'
import { executeSeatReconciliation } from './seatReconciliation.service'
import {
  PLAN_ACCEPTANCE_TTL_MS,
  aceptacionSinUsar,
  exigirLaMismaCompra,
  exigirLaMismaOpcion,
  leerFilaDelPlan,
  leerPlanDeLaConversion,
  revisarCompraDeTuPlan,
  revisarLaOpcion,
} from '../billing/cotizacionDeLaOferta'
import { ofertaCambio } from '../billing/opcionesDeCompra'
import { verificarCotizacion } from '../billing/comprobanteDeCotizacion'
import { getPlanStateYSuscripcion } from './planState.service'
import { STANDARD_PLAN_GROSS_CENTS } from '../access/planPricing.constants'
import { ventaSueltaAbierta } from '../access/ventaSuelta'
import { notifySuperadminsNewKycSubmission } from '../superadmin/kycReview.service'
import { TIMEOUT_DE_LA_LIMPIEZA_DEMO_MS, cleanDemoData } from '../onboarding/demoCleanup.service'
import { deleteOnboardingProgress } from '../onboarding/onboardingProgress.service'
import { OPERATIONAL_VENUE_STATUSES, canDeleteVenue, isDemoVenue, isTrialVenue } from '@/lib/venueStatus.constants'
import { logAction } from './activity-log.service'
import { conciliarSinFrenar } from '@/services/billing/cobroDeSucursalSuspendida'
import { asegurarCuentasDeCobroDelAlta } from './cuentasDeCobroDelAlta'
import { getContext } from '@/observability/executionContext'

export async function createVenueForOrganization(orgId: string, venueData: CreateVenueDto): Promise<Venue> {
  let slugToUse = venueData.slug

  // 1. Lógica de negocio: generar slug si no se provee
  if (!slugToUse) {
    slugToUse = generateSlug(venueData.name)
  }

  // 1.5. Validate slug is not a reserved word
  const slugValidation = validateSlug(slugToUse)
  if (!slugValidation.isValid) {
    throw new BadRequestError(slugValidation.error || 'Invalid slug')
  }

  // 2. Lógica de negocio: Verificar unicidad del slug GLOBALMENTE (DB constraint is unique on slug)
  const existingVenueWithSlug = await prisma.venue.findFirst({
    where: { slug: slugToUse },
  })

  if (existingVenueWithSlug) {
    // Append random suffix to make it unique
    const suffix = Math.random().toString(36).substring(2, 6)
    slugToUse = `${slugToUse}-${suffix}`
  }

  // 3. Interacción con la base de datos
  const newVenue = await prisma.venue.create({
    data: {
      ...venueData, // Los datos ya validados del DTO
      type: venueData.operationalRole === VenueOperationalRole.CEDIS ? VenueType.OTHER : venueData.type,
      salesEnabled: venueData.operationalRole === VenueOperationalRole.CEDIS ? false : venueData.salesEnabled,
      slug: slugToUse, // El slug final
      organizationId: orgId, // Asociar con la organización
      // Asegúrate de que los campos del DTO coincidan con los del modelo Prisma Venue
      // o realiza las transformaciones necesarias aquí.
      // latitude y longitude pueden necesitar conversión si Zod los parsea como string y Prisma espera Decimal/Number
      latitude: venueData.latitude !== undefined ? venueData.latitude : null,
      longitude: venueData.longitude !== undefined ? venueData.longitude : null,
      website: venueData.website !== undefined ? venueData.website : null,
      logo: venueData.logo !== undefined ? venueData.logo : null,
      primaryColor: venueData.primaryColor !== undefined ? venueData.primaryColor : null,
      secondaryColor: venueData.secondaryColor !== undefined ? venueData.secondaryColor : null,
      operationalSince: venueData.operationalSince !== undefined ? venueData.operationalSince : null,
    },
  })
  return newVenue
}

/**
 * hz:025bca09:D2 · `GET /dashboard/venues`: sólo la sucursal de la petición, la misma que `checkPermission('venues:read')` acaba de
 * validar (`resolveRequestVenueId`: URL → x-venue-id → token). Antes traía TODAS las de la organización, sin tope, a quien tuviera
 * «Ver configuración del venue» en UNA. Repetir aquí la regla de permisos sucursal por sucursal daba dos autoridades que no coincidían
 * (Codex r1 y r2: dueño con permisos recortados, «Ver como», sesiones de aparato). Ningún cliente la llama (grep 14-dic); se conserva
 * para quien la llame de una versión vieja. La lista de toda la organización para el dueño es `GET /organizations/:orgId/venues`.
 */
export async function listVenuesForOrganization(orgId: string, venueId: string, queryOptions: { search?: string } = {}): Promise<Venue[]> {
  const venue = await prisma.venue.findFirst({
    where: {
      id: venueId,
      organizationId: orgId,
      ...(queryOptions.search ? { name: { contains: queryOptions.search, mode: 'insensitive' as const } } : {}),
    },
  })
  return venue ? [venue] : []
}

/**
 * La ficha corta de «Este local» (hz:a3cf9914:D31, Codex r8 #5): para quien entra sólo con «Editar datos de la sucursal». Pide a la
 * base sólo sus campos; no carga menús, mesas, personal, terminales ni ajustes para luego recortarlos.
 */
export async function getDatosDeLaSucursal(orgId: string, venueId: string, options?: { skipOrgCheck?: boolean }) {
  const venue = await prisma.venue.findFirst({
    where: options?.skipOrgCheck ? { id: venueId } : { id: venueId, organizationId: orgId },
    select: Object.fromEntries(CAMPOS_DE_LA_VISTA_DE_DATOS.map(campo => [campo, true])) as Prisma.VenueSelect,
  })
  if (!venue) throw new NotFoundError(`Venue with ID ${venueId} not found in organization`)
  return venue
}

export async function getVenueById(
  orgId: string,
  venueId: string,
  options?: { skipOrgCheck?: boolean; conDocumentosKyc?: boolean },
): Promise<Venue & { exchangesEnabledEffective: boolean; storeCreditOnly: boolean; storeCreditAvailable: boolean }> {
  // SUPERADMIN can access venues across organizations (skipOrgCheck = true)
  // Other roles (including OWNER) are restricted to their own organization
  const whereClause: any = { id: venueId }
  if (!options?.skipOrgCheck) {
    whereClause.organizationId = orgId
  }

  const venue = await prisma.venue.findFirst({
    where: whereClause,
    // Las ligas del KYC sólo para quien puede verlas (hz:9ec1f8a5:D2); el controlador lo decide con puedeVerDocumentosKyc.
    ...(options?.conDocumentosKyc ? { omit: CON_DOCUMENTOS_KYC } : {}),
    // 🔴 Aquí NUNCA se incluyen relaciones que crecen con cada venta (orders, payments,
    // transactions, shifts, reviews). Incidente 2026-09-01: con 33k órdenes + 33k pagos
    // de Testarudo, cada carga del dashboard materializaba ~66k filas → bloqueos del
    // event loop de 4-14 s, /health muerto de hambre y Render reemplazando la instancia.
    // Nadie leía esos arreglos (verificado en dashboard y desktop). El historial se
    // consulta por sus endpoints paginados. Guardia: venue-detalle-sin-historial.test.ts
    include: {
      menuCategories: { where: { deletedAt: null } }, // una eliminada ya no existe para el dueño (19-nov)
      modifierGroups: true,
      menus: true,
      terminals: true,
      // El PIN del personal nunca sale aquí: casi todo el personal tiene venues:read, y con el PIN de su gerente un mesero
      // autorizaba descuentos o retiros en la caja (hz:82a72277:D1). Ningún cliente lo lee de esta ficha.
      staff: { omit: { pin: true } },
      inventories: true,
      tables: true,
      features: true,
      settings: true, // VenueSettings with enableShifts, autoCloseShifts, etc.
    },
  })
  if (!venue) {
    throw new NotFoundError(`Venue with ID ${venueId} not found`)
  }
  return {
    ...venue,
    exchangesEnabledEffective: effectiveExchangesEnabled(venue.settings?.exchangesEnabled, venue.type),
    // Saldo a favor (spec 2026-10-30 §5.1): el ajuste del negocio y si el SERVIDOR sabe darlo (las dos llaves de las tarjetas).
    storeCreditOnly: venue.settings?.storeCreditOnly ?? false,
    storeCreditAvailable: storeCreditAvailable(),
  }
}

/**
 * Comprueba que el venue exista y pertenezca a la organización — y nada más.
 *
 * Es el chequeo de acceso que usan los controladores (29 handlers del menú, entre
 * otros) antes de operar sobre un venue. Antes llamaban a `getVenueById`, que carga
 * el objeto completo con sus relaciones: pagar ese costo sólo para verificar
 * existencia fue la causa del incidente del 2026-09-01. Esto consulta UN campo.
 *
 * `oOperativa` (`esPanelConSucursal`): acepta además una sucursal operativa de OTRA organización; suspendida o cerrada, no: rumbo A
 * del founder (hz:82a72277:D2), como `sinFiltroParaEscribir`, en la misma consulta (hz:76b83345:D3).
 */
export async function assertVenueAccessible(
  orgId: string,
  venueId: string,
  options?: { skipOrgCheck?: boolean; oOperativa?: boolean },
): Promise<void> {
  const where: Prisma.VenueWhereInput = { id: venueId }
  if (!options?.skipOrgCheck) {
    if (options?.oOperativa) where.OR = [{ organizationId: orgId }, { status: { in: OPERATIONAL_VENUE_STATUSES } }]
    else where.organizationId = orgId
  }

  const venue = await prisma.venue.findFirst({
    where,
    select: { id: true },
  })
  if (!venue) {
    throw new NotFoundError(`Venue with ID ${venueId} not found or not accessible by your organization.`)
  }
}

/**
 * Get venue by slug (for KYC resubmission page)
 * Returns minimal venue data with KYC status
 */
export async function getVenueBySlug(
  orgId: string,
  venueSlug: string,
  options?: { skipOrgCheck?: boolean; venueId?: string },
): Promise<Venue> {
  // Con `venueId` (la sucursal cuyo permiso ya se revisó) se busca por id: el slug pudo cambiar de dueño entre las dos lecturas.
  const whereClause: any = options?.venueId ? { id: options.venueId } : { slug: venueSlug }
  if (!options?.skipOrgCheck) {
    whereClause.organizationId = orgId
  }

  const venue = await prisma.venue.findUnique({
    where: whereClause,
    select: {
      id: true,
      name: true,
      slug: true,
      kycStatus: true,
      kycRejectionReason: true,
      entityType: true,
      organizationId: true,
    },
  })

  if (!venue) {
    throw new NotFoundError(`Venue with slug ${venueSlug} not found`)
  }

  return venue as Venue
}

// hz:f32fb920:D6 — campos cuyo VALOR no va a la bitácora, sólo que cambiaron: los que por su nombre son llaves, contraseñas, tokens o
// cuentas de cobro (también uno que se agregue después), y las imágenes, cuya liga de Firebase trae el token de descarga (Codex r1 #1).
// Por nombre y no con una lista de comillas: GitGuardian tomaba la lista por contraseñas reales.
const NOMBRE_SENSIBLE = /pass|key|token|secret|merchantid|account|image|logo/i
const sinValorEnBitacora = (campo: string) => NOMBRE_SENSIBLE.test(campo)

/** Lo que cambió en un guardado, campo por campo (antes → después), para la bitácora. Los campos sin cambio no se anotan. */
function cambiosParaLaBitacora(antes: Record<string, unknown>, despues: Record<string, unknown>, campos: string[]) {
  const cambios: Record<string, { antes: unknown; despues: unknown } | { cambio: true }> = {}
  for (const campo of campos) {
    const a = antes[campo] ?? null
    const d = despues[campo] ?? null
    if (JSON.stringify(a) === JSON.stringify(d)) continue
    cambios[campo] = sinValorEnBitacora(campo) ? { cambio: true } : { antes: a, despues: d }
  }
  return cambios
}

/** hz:a3cf9914:D31: imágenes de la marca que un `null` explícito quita. */
const IMAGENES_QUE_SE_QUITAN_CON_NULL: ReadonlySet<string> = new Set(['logo', 'logoFull', 'heroImageUrl'])
/**
 * hz:a3cf9914:D31 (Codex r1 #4): al cambiar el logo sólo se borra el viejo si está en las carpetas de la marca (donde las suben «Contacto
 * e imágenes» e «Identidad de marca»). La liga del logo la escribe quien edita: sin esto, un GERENTE con «Editar datos de la sucursal»
 * podía poner la liga de un documento de la sucursal como logo y, al cambiarlo, borrarlo.
 */
const CARPETAS_DE_MARCA = ['logos/', 'branding/', 'hero/'] as const

export async function updateVenue(
  orgId: string,
  venueId: string,
  updateData: any,
  options?: { skipOrgCheck?: boolean; staffId?: string },
): Promise<Venue> {
  // Verify that the venue belongs to the organization (unless SUPERADMIN)
  const whereClause: any = { id: venueId }
  if (!options?.skipOrgCheck) {
    whereClause.organizationId = orgId
  }

  const existingVenue = await prisma.venue.findFirst({
    where: whereClause,
  })

  if (!existingVenue) {
    throw new NotFoundError(`Venue with ID ${venueId} not found in organization`)
  }

  // Exclude organizationId from updates (prevent accidental modification)
  const { organizationId: _, ...safeUpdateData } = updateData
  // Una zona nueva que no es IANA («GMT-7») hace que el SERVIDOR y el POS corten el día distinto (hz:e9a05344:D2). La que ya
  // tenía guardada pasa: altas viejas traen «GMT-6» y la pantalla de Ajustes la reenvía en cada guardado.
  const zona = safeUpdateData.timezone
  if (zona != null && zona !== existingVenue.timezone && !isValidIANATimezone(zona)) throw new BadRequestError('Zona horaria inválida')
  // hz:ddfcd1d0:D5 (Codex r10 #4): «Ventas habilitadas» y el papel de la sucursal llegan del formulario de Editar; antes se
  // descartaban al armar el UPDATE y el panel decía «actualizado» con la sucursal vendiendo igual.
  if (safeUpdateData.salesEnabled !== undefined && typeof safeUpdateData.salesEnabled !== 'boolean')
    throw new BadRequestError('salesEnabled debe ser booleano.')
  if (
    safeUpdateData.operationalRole !== undefined &&
    !Object.values(VenueOperationalRole).includes(safeUpdateData.operationalRole as VenueOperationalRole)
  )
    throw new BadRequestError('Papel de la sucursal inválido.')
  const resultingOperationalRole = safeUpdateData.operationalRole ?? existingVenue.operationalRole
  // hz:a3cf9914:D31 (Codex r1 #2): sólo un guardado que toca el giro, las ventas o el papel los fija para el almacén. Guardar el nombre o
  // el logo (lo que puede un GERENTE con «Editar datos de la sucursal») no escribe giro ni ventas, ni entra al apagado de ventas.
  const tocaGiroVentasOPapel = ['type', 'salesEnabled', 'operationalRole'].some(campo => safeUpdateData[campo] !== undefined)
  if (tocaGiroVentasOPapel && resultingOperationalRole === VenueOperationalRole.CEDIS) {
    safeUpdateData.type = VenueType.OTHER
    safeUpdateData.salesEnabled = false
  }

  // Prepare the update data
  const venueUpdateData: any = {
    name: safeUpdateData.name,
    address: safeUpdateData.address,
    city: safeUpdateData.city,
    state: safeUpdateData.state,
    country: safeUpdateData.country,
    zipCode: safeUpdateData.zipCode,
    latitude: safeUpdateData.latitude !== undefined ? safeUpdateData.latitude : undefined,
    longitude: safeUpdateData.longitude !== undefined ? safeUpdateData.longitude : undefined,
    phone: safeUpdateData.phone,
    email: safeUpdateData.email,
    website: safeUpdateData.website,
    instagram: safeUpdateData.instagram,
    image: safeUpdateData.image,
    logo: safeUpdateData.logo,
    logoFull: safeUpdateData.logoFull,
    heroImageUrl: safeUpdateData.heroImageUrl,
    primaryColor: safeUpdateData.primaryColor,
    secondaryColor: safeUpdateData.secondaryColor,
    cuisine: safeUpdateData.cuisine,
    type: safeUpdateData.type,
    timezone: safeUpdateData.timezone,
    utc: safeUpdateData.utc,
    language: safeUpdateData.language,
    dynamicMenu: safeUpdateData.dynamicMenu,
    wifiName: safeUpdateData.wifiName,
    wifiPassword: safeUpdateData.wifiPassword,
    posName: safeUpdateData.posName,
    posUniqueId: safeUpdateData.posUniqueId,
    softRestaurantVenueId: safeUpdateData.softRestaurantVenueId,
    tipPercentage1: safeUpdateData.tipPercentage1,
    tipPercentage2: safeUpdateData.tipPercentage2,
    tipPercentage3: safeUpdateData.tipPercentage3,
    tipPercentages: safeUpdateData.tipPercentages,
    askNameOrdering: safeUpdateData.askNameOrdering,
    googleBusinessId: safeUpdateData.googleBusinessId,
    stripeAccountId: safeUpdateData.stripeAccountId,
    specialPayment: safeUpdateData.specialPayment,
    specialPaymentRef: safeUpdateData.specialPaymentRef,
    operationalRole: safeUpdateData.operationalRole,
    salesEnabled: safeUpdateData.salesEnabled,
  }

  // Handle feature updates if provided
  if (safeUpdateData.feature) {
    venueUpdateData.feature = safeUpdateData.feature
  }

  // Handle menta updates if provided (simplified for now)
  if (safeUpdateData.merchantIdA !== undefined) venueUpdateData.merchantIdA = safeUpdateData.merchantIdA
  if (safeUpdateData.merchantIdB !== undefined) venueUpdateData.merchantIdB = safeUpdateData.merchantIdB
  if (safeUpdateData.apiKeyA !== undefined) venueUpdateData.apiKeyA = safeUpdateData.apiKeyA
  if (safeUpdateData.apiKeyB !== undefined) venueUpdateData.apiKeyB = safeUpdateData.apiKeyB

  // Remove null/undefined values. hz:a3cf9914:D31 (Codex r1 #4): un `null` en el logo, el logo completo o la portada SÍ los quita (antes
  // se descartaba aquí, pero la limpieza de abajo borraba el archivo y la sucursal se quedaba con la liga rota).
  Object.keys(venueUpdateData).forEach(key => {
    const quitaUnaImagen = venueUpdateData[key] === null && IMAGENES_QUE_SE_QUITAN_CON_NULL.has(key)
    if (venueUpdateData[key] === undefined || (venueUpdateData[key] === null && !quitaUnaImagen)) {
      delete venueUpdateData[key]
    }
  })
  // hz:a3cf9914:D31 (Codex r1 #6): sin nada que cambiar no se escribe ni se anota «VENUE_UPDATED».
  if (Object.keys(venueUpdateData).length === 0) {
    return (await prisma.venue.findUnique({ where: { id: venueId }, include: { features: true } })) ?? existingVenue
  }

  // hz:f32fb920:D6 (Codex r2 #1): el «antes» de la bitácora es la fila releída con la sucursal tomada (la toma quien llama a `escribir`):
  // con dos guardados casi a la vez, el segundo no se atribuye lo que ya cambió el primero, en ningún campo.
  let antesDelGuardado: Record<string, unknown> = existingVenue
  const escribir = async (client: Prisma.TransactionClient) => {
    antesDelGuardado = (await client.venue.findUnique({ where: { id: venueId } })) ?? existingVenue
    // hz:a3cf9914:D31 (Codex r3 #5): con la fila tomada, lo que ya quedó igual (otro guardado idéntico llegó antes) no se escribe; si
    // no queda nada, no hay UPDATE ni se mueve `updatedAt`.
    const porEscribir = Object.fromEntries(
      Object.entries(venueUpdateData).filter(([campo, valor]) => !igualALoGuardado(valor, antesDelGuardado, campo)),
    )
    if (Object.keys(porEscribir).length === 0) {
      const sinCambios = await client.venue.findUnique({ where: { id: venueId }, include: { features: true } })
      if (sinCambios) return sinCambios
    }
    return client.venue.update({
      where: { id: venueId },
      data: porEscribir,
      include: {
        features: true,
      },
    })
  }
  // hz:ddfcd1d0:D5 (Codex r13 #4): todo guardado que toque las ventas o el papel decide con lo releído con la fila tomada; si el papel
  // vigente es CEDIS, las ventas quedan apagadas aunque este guardado sólo quisiera prenderlas. Apagarlas (rumbo A) sólo pasa en una
  // sucursal sin estrenar: si ya vendió, el 409 deshace todo el guardado.
  const updatedVenue =
    venueUpdateData.salesEnabled !== undefined || venueUpdateData.operationalRole !== undefined
      ? await apagarVentasSoloSinEstrenar(venueId, (tx, antes) => {
          if ((venueUpdateData.operationalRole ?? antes.operationalRole) === VenueOperationalRole.CEDIS) {
            venueUpdateData.type = VenueType.OTHER
            venueUpdateData.salesEnabled = false
          }
          return escribir(tx)
        })
      : await prisma.$transaction(
          async tx => {
            await tx.$queryRaw`SELECT id FROM "Venue" WHERE id = ${venueId} FOR NO KEY UPDATE`
            return escribir(tx)
          },
          { timeout: 15_000 }, // Codex r4 #2: espera la fila como el UPDATE suelto de antes, no los 5 s de Prisma
        )

  // hz:a3cf9914:D31 (Codex r2 #8): un archivo que la sucursal todavía usa en otra imagen (la misma liga pegada como logo y portada) no
  // se borra.
  // Por el archivo, no por la liga: dos ligas con distinto `token` apuntan al mismo archivo (Codex r3 #6).
  const archivo = (url: string | null | undefined) => (url ? (extractFilePathFromUrl(url) ?? url) : null)
  const sigueEnUso = (url: string) =>
    [updatedVenue.logo, updatedVenue.logoFull, updatedVenue.heroImageUrl].some(enUso => !!enUso && archivo(enUso) === archivo(url))

  // hz:ddfcd1d0:D5 (Codex r13 #5): los logos viejos se borran de Firebase sólo después de confirmar el guardado; un 409 deja el anterior.
  // 🗑️ AUTO-CLEANUP: Delete old logo from Firebase Storage if it's being changed/removed
  if (safeUpdateData.logo !== undefined) {
    // Logo field is being updated
    const oldLogo = (antesDelGuardado as { logo?: string | null }).logo ?? null // la fila releída con la sucursal tomada (Codex r1 #4)
    const newLogo = safeUpdateData.logo || null // Treat empty string as null

    // If logo is changing and there was an old logo, delete it from storage
    // Sólo un archivo de la carpeta de este negocio: la URL del logo la escribe quien edita y puede ser de otro negocio.
    if (
      oldLogo &&
      oldLogo !== newLogo &&
      !sigueEnUso(oldLogo) &&
      estaEnLaCarpetaDelNegocio(oldLogo, existingVenue.slug, undefined, CARPETAS_DE_MARCA)
    ) {
      logger.info(`🗑️  Auto-cleanup: Deleting old logo from Firebase Storage`, {
        venueId,
        oldLogo,
        newLogo: newLogo || '(removed)',
      })

      await deleteFileFromStorage(oldLogo).catch(error => {
        logger.error(`❌ Failed to auto-delete old logo from storage (non-blocking)`, {
          venueId,
          oldLogo,
          error: error.message,
        })
        // Don't throw - continue with update even if storage cleanup fails
        // This prevents blocking venue updates if Firebase Storage has issues
      })
    }
  }

  // 🗑️ AUTO-CLEANUP: Delete old full logo from Firebase Storage if it's being changed/removed
  if (safeUpdateData.logoFull !== undefined) {
    const oldLogoFull = (antesDelGuardado as { logoFull?: string | null }).logoFull ?? null
    const newLogoFull = safeUpdateData.logoFull || null // Treat empty string as null

    if (
      oldLogoFull &&
      oldLogoFull !== newLogoFull &&
      !sigueEnUso(oldLogoFull) &&
      estaEnLaCarpetaDelNegocio(oldLogoFull, existingVenue.slug, undefined, CARPETAS_DE_MARCA)
    ) {
      logger.info(`🗑️  Auto-cleanup: Deleting old full logo from Firebase Storage`, {
        venueId,
        oldLogoFull,
        newLogoFull: newLogoFull || '(removed)',
      })

      await deleteFileFromStorage(oldLogoFull).catch(error => {
        logger.error(`❌ Failed to auto-delete old full logo from storage (non-blocking)`, {
          venueId,
          oldLogoFull,
          error: error.message,
        })
        // Don't throw - continue with update even if storage cleanup fails
      })
    }
  }

  // hz:f32fb920:D6: quién guardó y qué cambió (antes → después). Antes iba sin autor y sólo con los nombres de los campos enviados.
  // hz:a3cf9914:D31 (Codex r2 #9): dos guardados iguales casi a la vez: el segundo no cambia nada y no se anota.
  const cambios = cambiosParaLaBitacora(antesDelGuardado, updatedVenue, Object.keys(venueUpdateData))
  if (Object.keys(cambios).length > 0) {
    void logAction({
      staffId: options?.staffId ?? null,
      venueId,
      action: 'VENUE_UPDATED',
      entity: 'Venue',
      entityId: venueId,
      data: { changes: cambios } as Prisma.InputJsonValue,
    })
  }

  return updatedVenue
}

/** El borrado declara su timeout (antes heredaba los 5 s de Prisma); su presupuesto de espera sale de él (B9: 6 s). */
const TIMEOUT_BORRADO_MS = 10_000
const OPCIONES_BORRADO = { timeout: TIMEOUT_BORRADO_MS }

const negocioConCuentaDeCobro = () =>
  new ConflictError(
    'Este negocio ya tiene una cuenta de cobro en Stripe: no se borra, se cierra (conserva su historial de cobros).',
    'VENUE_HAS_BILLING_CUSTOMER',
  )

export async function deleteVenue(orgId: string, venueId: string, options?: { skipOrgCheck?: boolean }): Promise<void> {
  // Verify that the venue belongs to the organization (unless SUPERADMIN)
  const whereClause: any = { id: venueId }
  if (!options?.skipOrgCheck) {
    whereClause.organizationId = orgId
  }

  const existingVenue = await prisma.venue.findFirst({
    where: whereClause,
  })

  if (!existingVenue) {
    throw new NotFoundError(`Venue with ID ${venueId} not found in organization`)
  }

  // SECURITY: Mexican law (SAT) requires data retention for tax audits
  // Only demo venues (status: LIVE_DEMO or TRIAL) can be hard deleted
  // Real venues must use closeVenue() instead to retain data
  if (!canDeleteVenue(existingVenue.status)) {
    throw new BadRequestError(
      'Cannot delete real venues (Mexican law requires data retention for SAT audits). Use closeVenue() to mark the venue as permanently closed while retaining data.',
    )
  }

  // 🔴 R0 (Codex, rondas 3 y 4): un negocio con cliente de Stripe puede tener cobros vivos que la base no ve
  // (un pago ya hecho y aún no ligado, un checkout que se paga después). Preguntarle a Stripe deja siempre una
  // ventana: un checkout abierto justo después. Por eso no se borra: se CIERRA, que conserva su historial.
  // Ningún negocio borrable (LIVE_DEMO/TRIAL) lo tenía en producción al 21-sep.
  if (existingVenue.stripeCustomerId) throw negocioConCuentaDeCobro()
  //    Y los vínculos locales, TODOS (páginas estables), por si alguno apunta a otra cuenta.
  let cursor: string | undefined
  for (;;) {
    const vinculos = await prisma.venueFeature.findMany({
      where: { venueId, stripeSubscriptionId: { not: null } },
      select: { id: true, stripeSubscriptionId: true },
      orderBy: { id: 'asc' },
      take: 100,
      ...(cursor && { cursor: { id: cursor }, skip: 1 }),
    })
    for (const v of vinculos) {
      await exigirSinObligacionViva(v.stripeSubscriptionId, 'borrar este negocio')
    }
    if (vinculos.length < 100) break
    cursor = vinculos[vinculos.length - 1].id
  }

  logger.info(`🗑️ Deleting demo venue: ${existingVenue.name} (${existingVenue.slug})`, {
    venueId,
    status: existingVenue.status, // Single source of truth
    isDemoVenue: isDemoVenue(existingVenue.status),
  })

  // Use a transaction to delete all related data in the correct order
  await withDeadlockRetry(
    async tx => {
      // B9: el presupuesto de espera de la transacción, creado al entrar.
      const presupuesto = PresupuestoDeEspera.para(TIMEOUT_BORRADO_MS)
      // La fila del negocio queda BLOQUEADA hasta confirmar: quien quiera ligarle un cliente de Stripe
      // (`getOrCreateStripeCustomer` lo reclama con un UPDATE condicional) espera, y ya no encuentra el negocio.
      const [bloqueada] = await tomarCandado(
        tx,
        () => tx.$queryRaw<{ status: VenueStatus; stripeCustomerId: string | null }[]>`
      SELECT "status", "stripeCustomerId" FROM "Venue" WHERE id = ${venueId} FOR UPDATE /* B9:sede:exclusivo */`,
        { presupuesto },
      )
      if (bloqueada?.stripeCustomerId) throw negocioConCuentaDeCobro()
      // El estado se leyó antes de bloquear: si Avoqado la cerró mientras tanto, ya no es demo y se conserva (Codex r6 #2 de
      // hz:82a72277:D2).
      if (bloqueada && !canDeleteVenue(bloqueada.status)) {
        throw new BadRequestError('Este negocio ya no es de demostración: no se puede borrar. Vuelve a cargarlo.')
      }
      // Pago al personal (fase 3, B9): con la fila ya bloqueada, en OTRA sentencia, ve el primer devengo que confirmó quien
      // esperábamos. Una sede con historia de pago al personal no se borra.
      if (await historiaDeSede(tx, venueId)) throw sedeConPagoAlPersonalError('borrar')
      // Tarjetas de regalo (nota 1 del coordinador, C6): el saldo vendido es dinero de los clientes del negocio y la libreta es
      // de sólo inserción. Con la fila ya bloqueada, un sobre que se esté creando espera y luego choca con su llave foránea.
      if (await tx.giftCard.findFirst({ where: { venueId }, select: { id: true } }))
        throw new ConflictError(
          'Este negocio vendió tarjetas de regalo: su saldo es dinero de sus clientes y no se puede borrar. Ciérralo para conservar su historial.',
          'VENUE_HAS_GIFT_CARDS',
        )

      logger.info(`🗑️  Starting venue deletion for venueId: ${venueId}`)

      // El crédito restringe sus cobros: el cambio del mismo negocio se elimina primero.
      await tx.exchangeCreditLink.deleteMany({ where: { venueId } })
      await tx.exchange.deleteMany({ where: { venueId } })

      // Reembolsos a la tarjeta (hz:866db0a4:D5): la reversa → su fila → el cobro de la liga o el cargo del pedido, los dos con RESTRICT.
      await tx.onlineOrderCardRefundReversal.deleteMany({ where: { venueId } })
      await tx.onlineOrderCardRefund.deleteMany({ where: { venueId } })

      // 1. Delete OrderItems (depends on Orders)
      const orderIds = await tx.order.findMany({
        where: { venueId },
        select: { id: true },
      })
      const orderIdList = orderIds.map(o => o.id)

      if (orderIdList.length > 0) {
        const deletedOrderItems = await tx.orderItem.deleteMany({
          where: { orderId: { in: orderIdList } },
        })
        logger.info(`  ✓ Deleted ${deletedOrderItems.count} OrderItems`)

        // 2. Delete OrderItemModifiers (depends on OrderItems)
        const deletedOrderItemModifiers = await tx.orderItemModifier.deleteMany({
          where: { orderItem: { orderId: { in: orderIdList } } },
        })
        logger.info(`  ✓ Deleted ${deletedOrderItemModifiers.count} OrderItemModifiers`)

        // 3. Delete Payments (depends on Orders)
        const deletedPayments = await tx.payment.deleteMany({
          where: { orderId: { in: orderIdList } },
        })
        logger.info(`  ✓ Deleted ${deletedPayments.count} Payments`)

        // 4. Delete PaymentAllocations (depends on Payments)
        const deletedPaymentAllocations = await tx.paymentAllocation.deleteMany({
          where: { payment: { orderId: { in: orderIdList } } },
        })
        logger.info(`  ✓ Deleted ${deletedPaymentAllocations.count} PaymentAllocations`)

        // 5. Delete VenueTransactions (depends on Payments via paymentId)
        const paymentIds = await tx.payment.findMany({
          where: { orderId: { in: orderIdList } },
          select: { id: true },
        })
        const paymentIdList = paymentIds.map(p => p.id)

        if (paymentIdList.length > 0) {
          const deletedVenueTransactions = await tx.venueTransaction.deleteMany({
            where: { paymentId: { in: paymentIdList } },
          })
          logger.info(`  ✓ Deleted ${deletedVenueTransactions.count} VenueTransactions`)
        }

        // 6. Delete Orders
        const deletedOrders = await tx.order.deleteMany({
          where: { venueId },
        })
        logger.info(`  ✓ Deleted ${deletedOrders.count} Orders`)
      }

      // 7. Delete Product-related data
      const productIds = await tx.product.findMany({
        where: { venueId },
        select: { id: true },
      })
      const productIdList = productIds.map(p => p.id)

      if (productIdList.length > 0) {
        // Delete RecipeLines (depends on Recipes)
        const recipeIds = await tx.recipe.findMany({
          where: { productId: { in: productIdList } },
          select: { id: true },
        })
        const recipeIdList = recipeIds.map(r => r.id)

        if (recipeIdList.length > 0) {
          const deletedRecipeLines = await tx.recipeLine.deleteMany({
            where: { recipeId: { in: recipeIdList } },
          })
          logger.info(`  ✓ Deleted ${deletedRecipeLines.count} RecipeLines`)
        }

        // Delete Recipes
        const deletedRecipes = await tx.recipe.deleteMany({
          where: { productId: { in: productIdList } },
        })
        logger.info(`  ✓ Deleted ${deletedRecipes.count} Recipes`)

        // Delete ProductModifierGroups
        const deletedProductModifierGroups = await tx.productModifierGroup.deleteMany({
          where: { productId: { in: productIdList } },
        })
        logger.info(`  ✓ Deleted ${deletedProductModifierGroups.count} ProductModifierGroups`)

        // Delete Inventory records
        const deletedInventory = await tx.inventory.deleteMany({
          where: { productId: { in: productIdList } },
        })
        logger.info(`  ✓ Deleted ${deletedInventory.count} Inventory records`)

        // Hard delete Products (venue deletion is destructive, so we remove all data)
        const deletedProducts = await tx.product.deleteMany({
          where: { venueId },
        })
        logger.info(`  ✓ Deleted ${deletedProducts.count} Products`)
      }
      // Variantes: el padre va después de sus productos (Product.productGroupId es RESTRICT). Fuera del `if`: un padre sin
      // productos también bloquearía el borrado de su categoría (ProductGroup.categoryId es RESTRICT).
      await tx.productGroup.deleteMany({ where: { venueId } })

      // 8. Delete Modifiers and ModifierGroups
      const modifierGroupIds = await tx.modifierGroup.findMany({
        where: { venueId },
        select: { id: true },
      })
      const modifierGroupIdList = modifierGroupIds.map(mg => mg.id)

      if (modifierGroupIdList.length > 0) {
        const deletedModifiers = await tx.modifier.deleteMany({
          where: { groupId: { in: modifierGroupIdList } },
        })
        logger.info(`  ✓ Deleted ${deletedModifiers.count} Modifiers`)
      }

      const deletedModifierGroups = await tx.modifierGroup.deleteMany({
        where: { venueId },
      })
      logger.info(`  ✓ Deleted ${deletedModifierGroups.count} ModifierGroups`)

      // 9. Delete MenuCategories and MenuCategoryAssignments
      const categoryIds = await tx.menuCategory.findMany({
        where: { venueId },
        select: { id: true },
      })
      const categoryIdList = categoryIds.map(c => c.id)

      if (categoryIdList.length > 0) {
        const deletedMenuCategoryAssignments = await tx.menuCategoryAssignment.deleteMany({
          where: { categoryId: { in: categoryIdList } },
        })
        logger.info(`  ✓ Deleted ${deletedMenuCategoryAssignments.count} MenuCategoryAssignments`)
      }

      const deletedMenuCategories = await tx.menuCategory.deleteMany({
        where: { venueId },
      })
      logger.info(`  ✓ Deleted ${deletedMenuCategories.count} MenuCategories`)

      // 10. Delete RawMaterials and related data
      const rawMaterialIds = await tx.rawMaterial.findMany({
        where: { venueId },
        select: { id: true },
      })
      const rawMaterialIdList = rawMaterialIds.map(rm => rm.id)

      if (rawMaterialIdList.length > 0) {
        const deletedStockBatches = await tx.stockBatch.deleteMany({
          where: { rawMaterialId: { in: rawMaterialIdList } },
        })
        logger.info(`  ✓ Deleted ${deletedStockBatches.count} StockBatches`)

        const deletedRawMaterialMovements = await tx.rawMaterialMovement.deleteMany({
          where: { rawMaterialId: { in: rawMaterialIdList } },
        })
        logger.info(`  ✓ Deleted ${deletedRawMaterialMovements.count} RawMaterialMovements`)

        const deletedLowStockAlerts = await tx.lowStockAlert.deleteMany({
          where: { rawMaterialId: { in: rawMaterialIdList } },
        })
        logger.info(`  ✓ Deleted ${deletedLowStockAlerts.count} LowStockAlerts`)
      }

      const deletedRawMaterials = await tx.rawMaterial.deleteMany({
        where: { venueId },
      })
      logger.info(`  ✓ Deleted ${deletedRawMaterials.count} RawMaterials`)

      // 11. Delete StaffVenue relationships
      const deletedStaffVenue = await tx.staffVenue.deleteMany({
        where: { venueId },
      })
      logger.info(`  ✓ Deleted ${deletedStaffVenue.count} StaffVenue relationships`)

      // 12. Delete VenueFeatures
      const deletedVenueFeatures = await tx.venueFeature.deleteMany({
        where: { venueId },
      })
      logger.info(`  ✓ Deleted ${deletedVenueFeatures.count} VenueFeatures`)

      // 13. Delete VenueSettings
      const deletedVenueSettings = await tx.venueSettings.deleteMany({
        where: { venueId },
      })
      logger.info(`  ✓ Deleted ${deletedVenueSettings.count} VenueSettings`)

      // 14. Delete Terminals
      const deletedTerminals = await tx.terminal.deleteMany({
        where: { venueId },
      })
      logger.info(`  ✓ Deleted ${deletedTerminals.count} Terminals`)

      // La caja, en el orden de liveDemoCleanup: eventos → sesiones → turnos. Sesión y turno apuntan al venue con RESTRICT
      // (una sucursal de prueba con un turno no se podía borrar) y a su caja extra también (hz:de3ca3e4:D1).
      const deletedCashDrawerEvents = await tx.cashDrawerEvent.deleteMany({
        where: { venueId },
      })
      logger.info(`  ✓ Deleted ${deletedCashDrawerEvents.count} CashDrawerEvents`)

      const deletedCashDrawerSessions = await tx.cashDrawerSession.deleteMany({
        where: { venueId },
      })
      logger.info(`  ✓ Deleted ${deletedCashDrawerSessions.count} CashDrawerSessions`)

      const deletedShifts = await tx.shift.deleteMany({
        where: { venueId },
      })
      logger.info(`  ✓ Deleted ${deletedShifts.count} Shifts`)

      // Varias cajas (hz:de3ca3e4:D1): la caja extra apunta al venue con RESTRICT; se va después de las terminales, sesiones,
      // turnos y pagos que la referencian, y antes del venue.
      const deletedCashRegisters = await tx.cashRegister.deleteMany({
        where: { venueId },
      })
      logger.info(`  ✓ Deleted ${deletedCashRegisters.count} CashRegisters`)

      // 15. Delete Reviews (not linked to payments, which cascade delete automatically)
      const deletedReviews = await tx.review.deleteMany({
        where: { venueId },
      })
      logger.info(`  ✓ Deleted ${deletedReviews.count} Reviews`)

      // 16. Delete Areas and Tables
      const areaIds = await tx.area.findMany({
        where: { venueId },
        select: { id: true },
      })
      const areaIdList = areaIds.map(a => a.id)

      if (areaIdList.length > 0) {
        const deletedTables = await tx.table.deleteMany({
          where: { areaId: { in: areaIdList } },
        })
        logger.info(`  ✓ Deleted ${deletedTables.count} Tables`)
      }

      const deletedAreas = await tx.area.deleteMany({
        where: { venueId },
      })
      logger.info(`  ✓ Deleted ${deletedAreas.count} Areas`)

      // 17. Delete other venue-related data
      const deletedVenuePaymentConfig = await tx.venuePaymentConfig.deleteMany({
        where: { venueId },
      })
      logger.info(`  ✓ Deleted ${deletedVenuePaymentConfig.count} VenuePaymentConfigs`)

      const deletedVenuePricingStructure = await tx.venuePricingStructure.deleteMany({
        where: { venueId },
      })
      logger.info(`  ✓ Deleted ${deletedVenuePricingStructure.count} VenuePricingStructures`)

      const deletedVenueRolePermissions = await tx.venueRolePermission.deleteMany({
        where: { venueId },
      })
      logger.info(`  ✓ Deleted ${deletedVenueRolePermissions.count} VenueRolePermissions`)

      const deletedMonthlyVenueProfit = await tx.monthlyVenueProfit.deleteMany({
        where: { venueId },
      })
      logger.info(`  ✓ Deleted ${deletedMonthlyVenueProfit.count} MonthlyVenueProfits`)

      // Puestos de RH (fase 1a): la asignación referencia su puesto con RESTRICT y los dos caen con el cascade del venue.
      // Se van primero, en UNA sentencia (la cadena `supersedesId` se revisa al final), igual que en liveDemoCleanup.
      const deletedStaffAssignments = await tx.staffAssignment.deleteMany({
        where: { venueId },
      })
      logger.info(`  ✓ Deleted ${deletedStaffAssignments.count} StaffAssignments`)

      // Encargos: sus piezas referencian su etapa con RESTRICT y las dos caen con el cascade del venue. Se van antes, igual que en
      // liveDemoCleanup.
      const deletedWorkOrders = await tx.workOrder.deleteMany({
        where: { venueId },
      })
      logger.info(`  ✓ Deleted ${deletedWorkOrders.count} WorkOrders`)

      // 18. Finally, delete the Venue itself
      await tx.venue.delete({
        where: { id: venueId },
      })
      logger.info(`  ✅ Venue ${venueId} deleted successfully`)
    },
    { etiqueta: 'deleteVenue', ...OPCIONES_BORRADO },
  )

  logger.info(`🎉 Venue deletion complete for venueId: ${venueId}`)

  // Auditoría y archivos DESPUÉS de confirmar: un borrado rechazado no deja rastro falso ni archivos borrados.
  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'VENUE_DELETED',
    entity: 'Venue',
    entityId: venueId,
    data: { name: existingVenue.name, slug: existingVenue.slug },
  })
  // Best effort: la limpieza de Storage no revierte un borrado ya confirmado.
  logger.info(`🗑️  Deleting Firebase Storage files for venue: ${existingVenue.slug}`)
  await deleteVenueFolder(existingVenue.slug).catch(error => {
    logger.error(`❌ Failed to delete Firebase Storage folder for venue ${existingVenue.slug}`, error)
  })

  // Check if organization has any remaining venues
  const remainingVenues = await prisma.venue.count({
    where: { organizationId: existingVenue.organizationId },
  })

  // If no more venues, reset onboarding so user can start fresh
  if (remainingVenues === 0) {
    logger.info(`🔄 No remaining venues for organization ${existingVenue.organizationId}, resetting onboarding progress`)

    try {
      // Delete onboarding progress
      await deleteOnboardingProgress(existingVenue.organizationId)
      logger.info(`  ✅ Deleted onboarding progress`)

      // Reset organization's onboarding completed status
      await prisma.organization.update({
        where: { id: existingVenue.organizationId },
        data: { onboardingCompletedAt: null },
      })
      logger.info(`  ✅ Reset organization onboarding status`)
    } catch (error) {
      // Don't fail venue deletion if onboarding reset fails
      logger.warn(`⚠️ Failed to reset onboarding progress: ${error}`)
    }
  }
}

/**
 * Enhanced venue creation with payment processing and pricing configuration
 *
 * hz:nube0000:na5adb84 · decisión «A» del founder (17-nov): esta ruta es SÓLO de superadmin (`authorizeRole([SUPERADMIN])` en la
 * ruta). Con eso se cerraron la cuenta de cobro de otro negocio (1b) y la tarifa propia desde 0 %: el superadmin elige cuentas y
 * tarifa. El negocio nace en la organización del negocio donde está parado el superadmin (`resolveRequestVenueId`, leído
 * `FOR SHARE`: un traslado espera). El superadmin no queda como personal; el dueño lo dice la petición (`ownerStaffId`) y tiene
 * que ser dueño activo de ESA organización: queda OWNER del negocio nuevo (sin esa fila, activar cobros y el KYC dan 403 y el
 * KYC no tiene contacto). Sólo un dueño de la organización: una fila OWNER a otro lo volvería dueño de toda la cadena (regla de
 * cuentas viejas, `esDuenoDeLaOrganizacion`).
 */
export async function createEnhancedVenue(quien: { userId: string; venueDelPermisoId: string }, venueData: EnhancedCreateVenueBody) {
  const { userId } = quien
  logger.info('Creating enhanced venue', { venueDelPermisoId: quien.venueDelPermisoId, userId, venueName: venueData.name })

  // Start a transaction to ensure data consistency
  return await prisma.$transaction(async tx => {
    // `FOR SHARE`: un traslado de ese negocio a otra organización (que lo toma `FOR UPDATE`) espera a que terminemos.
    const [delPermiso] = await tx.$queryRaw<Array<{ organizationId: string }>>`
      SELECT "organizationId" FROM "Venue" WHERE id = ${quien.venueDelPermisoId} FOR SHARE`
    if (!delPermiso) throw new NotFoundError('No encontramos el negocio desde donde creas el nuevo. Recarga la página.')
    const orgId = delPermiso.organizationId
    // El superadmin no queda como personal, aunque además sea dueño de esa organización (Codex r8 #2).
    if (venueData.ownerStaffId === userId) {
      throw new BadRequestError('Elige como dueño a alguien del negocio, no a ti mismo.', 'DUENO_ES_QUIEN_CREA')
    }
    // `FOR SHARE` de la persona y luego de su membresía, en ese orden (el mismo del borrado de personal: Codex r9 #4). Una baja de
    // la organización o de la cuenta a la vez espera a que el alta termine y después ya ve el negocio nuevo (Codex r8 #1, r9 #2).
    await tx.$queryRaw`SELECT id FROM "Staff" WHERE id = ${venueData.ownerStaffId} FOR SHARE`
    const [dueno] = await tx.$queryRaw<Array<{ staffId: string }>>`
      SELECT so."staffId" FROM "StaffOrganization" so JOIN "Staff" s ON s.id = so."staffId"
      WHERE so."staffId" = ${venueData.ownerStaffId} AND so."organizationId" = ${orgId} AND so.role = 'OWNER'
        AND so."isActive" AND s.active
      FOR SHARE OF so`
    if (!dueno) {
      throw new BadRequestError('La persona que elegiste como dueña no es dueña activa de este negocio.', 'DUENO_NO_ES_DE_LA_ORGANIZACION')
    }

    // 1. Generate slug if not provided
    let slugToUse = generateSlug(venueData.name)

    // 1.5. Validate slug is not a reserved word
    const slugValidation = validateSlug(slugToUse)
    if (!slugValidation.isValid) {
      throw new BadRequestError(slugValidation.error || 'Invalid slug')
    }

    // 2. Check slug uniqueness within organization
    const existingVenueWithSlug = await tx.venue.findFirst({
      where: {
        organizationId: orgId,
        slug: slugToUse,
      },
    })

    if (existingVenueWithSlug) {
      slugToUse = `${slugToUse}-${Date.now()}` // Make it unique
    }

    // 3. Create the venue with enhanced data
    const newVenue = await tx.venue.create({
      data: {
        name: venueData.name,
        type: venueData.type as any, // Cast to enum
        logo: venueData.logo,
        slug: slugToUse,
        organizationId: orgId,

        // Location information
        address: venueData.address,
        city: venueData.city,
        state: venueData.state,
        zipCode: venueData.zipCode,

        // Contact information
        phone: venueData.phone,
        email: venueData.email,
        website: venueData.website || null,

        // Business configuration
        // pos: venueData.pos as any, // Cast to enum
        currency: venueData.currency,
        timezone: venueData.timezone,

        // Set as active by default
        active: true,
      },
    })

    logger.info('Venue created', { venueId: newVenue.id, venueName: newVenue.name })

    // 4. Setup payment processing if enabled
    if (venueData.enablePaymentProcessing) {
      await setupPaymentProcessing(tx, newVenue.id, venueData)
    }

    // 5. Setup pricing structure if enabled
    if (venueData.setupPricingStructure) {
      await setupPricingStructure(tx, newVenue.id, venueData)
    }

    // 6. El dueño de la organización que dijo el superadmin queda OWNER del negocio (antes nacía sin nadie: ver arriba).
    await tx.staffVenue.create({ data: { staffId: dueno.staffId, venueId: newVenue.id, role: StaffRole.OWNER, active: true } })

    logger.info('Enhanced venue creation completed', {
      venueId: newVenue.id,
      paymentProcessing: venueData.enablePaymentProcessing,
      pricingStructure: venueData.setupPricingStructure,
    })

    logAction({
      staffId: userId,
      venueId: newVenue.id,
      action: 'VENUE_CREATED',
      entity: 'Venue',
      entityId: newVenue.id,
      data: { name: newVenue.name, slug: newVenue.slug, dueno: dueno.staffId },
    })

    return {
      venueId: newVenue.id,
      venue: newVenue,
      paymentProcessing: venueData.enablePaymentProcessing,
      pricingStructure: venueData.setupPricingStructure,
    }
  })
}

/**
 * Setup payment processing configuration for venue
 */
async function setupPaymentProcessing(tx: any, venueId: string, venueData: EnhancedCreateVenueBody) {
  logger.info('Setting up payment processing', { venueId })

  // Default routing rules if not provided
  const defaultRoutingRules = {
    factura: 'secondary',
    amount_over: 5000,
    peak_hours: {
      start: '18:00',
      end: '22:00',
      account: 'secondary',
    },
  }

  const routingRules = venueData.routingRules || defaultRoutingRules

  // D25: una cuenta de cobro que no existe es un 400 en español, no la llave foránea tronando como 500.
  await asegurarCuentasDeCobroDelAlta(tx, venueData)

  // Create venue payment configuration
  const paymentConfig = await tx.venuePaymentConfig.create({
    data: {
      venueId: venueId,
      primaryAccountId: venueData.primaryAccountId || null,
      secondaryAccountId: venueData.secondaryAccountId || null,
      tertiaryAccountId: venueData.tertiaryAccountId || null,
      routingRules: routingRules,
      preferredProcessor: 'AUTO',
    },
  })

  logger.info('Payment processing configured', { venueId, configId: paymentConfig.id })
}

/**
 * Setup pricing structure for venue
 */
async function setupPricingStructure(tx: any, venueId: string, venueData: EnhancedCreateVenueBody) {
  logger.info('Setting up pricing structure', { venueId, pricingTier: venueData.pricingTier })

  // Define pricing tiers
  const pricingTiers = {
    STANDARD: {
      debitRate: 0.02, // 2.0%
      creditRate: 0.03, // 3.0%
      amexRate: 0.04, // 4.0%
      internationalRate: 0.045, // 4.5%
      fixedFeePerTransaction: 0.75,
      monthlyServiceFee: 799.0,
    },
    PREMIUM: {
      debitRate: 0.018, // 1.8%
      creditRate: 0.028, // 2.8%
      amexRate: 0.038, // 3.8%
      internationalRate: 0.043, // 4.3%
      fixedFeePerTransaction: 0.7,
      monthlyServiceFee: 1299.0,
    },
    ENTERPRISE: {
      debitRate: 0.015, // 1.5%
      creditRate: 0.025, // 2.5%
      amexRate: 0.035, // 3.5%
      internationalRate: 0.04, // 4.0%
      fixedFeePerTransaction: 0.65,
      monthlyServiceFee: 1999.0,
    },
    // `??` y no `||`: una tarifa en 0 (renta $0 para un socio, sin cuota fija) es un dato, no «sin dato» (hz:b269897f:D9).
    CUSTOM: {
      debitRate: venueData.debitRate ?? 0.02,
      creditRate: venueData.creditRate ?? 0.03,
      amexRate: venueData.amexRate ?? 0.04,
      internationalRate: venueData.internationalRate ?? 0.045,
      fixedFeePerTransaction: venueData.fixedFeePerTransaction ?? 0.75,
      monthlyServiceFee: venueData.monthlyServiceFee ?? 799.0,
    },
  }

  const tier = pricingTiers[venueData.pricingTier || 'STANDARD']

  // Create pricing structure for PRIMARY account type
  const pricingStructure = await tx.venuePricingStructure.create({
    data: {
      venueId: venueId,
      accountType: AccountType.PRIMARY,
      debitRate: tier.debitRate,
      creditRate: tier.creditRate,
      amexRate: tier.amexRate,
      internationalRate: tier.internationalRate,
      // Si el caller envió flag de IVA, persistirlo. Default null (legacy).
      includesTax: (venueData as any).includesTax ?? null,
      ...((venueData as any).taxRate !== undefined ? { taxRate: (venueData as any).taxRate } : {}),
      fixedFeePerTransaction: tier.fixedFeePerTransaction,
      monthlyServiceFee: tier.monthlyServiceFee,
      minimumMonthlyVolume: venueData.minimumMonthlyVolume || null,
      effectiveFrom: new Date(),
      active: true,
      contractReference: `VENUE-${venueId}-${venueData.pricingTier || 'STANDARD'}-${Date.now()}`,
      notes: `Automatic pricing setup for ${venueData.pricingTier || 'STANDARD'} tier`,
    },
  })

  logger.info('Pricing structure configured', {
    venueId,
    pricingId: pricingStructure.id,
    tier: venueData.pricingTier,
    monthlyFee: tier.monthlyServiceFee,
  })
}

/**
 * Convert a demo venue to a real (production) venue
 */
export async function convertDemoVenue(
  orgId: string,
  venueId: string,
  staffId: string, // Who performed the conversion (audit trail)
  conversionData: {
    // Entity type (PERSONA_FISICA or PERSONA_MORAL)
    entityType: EntityType
    // Fiscal info - Optional for PERSONA_FISICA, required for PERSONA_MORAL
    // For PERSONA_FISICA: extracted from Constancia de Situación Fiscal during verification
    rfc?: string | null
    legalName?: string | null
    fiscalRegime?: string | null
    // Documents - Required for all entity types (Blumonpay requirements)
    idDocumentUrl: string
    rfcDocumentUrl: string
    comprobanteDomicilioUrl: string
    caratulaBancariaUrl: string
    // Documents - PERSONA_MORAL only
    actaDocumentUrl?: string | null
    poderLegalUrl?: string | null
    // Legacy field (backwards compatibility)
    taxDocumentUrl?: string | null
    // Stripe integration
    selectedFeatures?: string[]
    paymentMethodId?: string
    /**
     * Planes editables (B2, Task 8): el plan que eligió la persona (`{ tier: 'FREE' }` o `{ tier, interval, quoteToken }`). Sin
     * versión del editor no se lee; con ella es obligatorio (lo revisa `leerPlanDeLaConversion`).
     */
    plan?: unknown
    /** Planes libres B5 (E3): la prueba local sin tarjeta de este plan de la oferta v2. Sin él, la conversión es la de siempre. */
    planId?: string
    /** La liga de un plan OCULTO. */
    ligaToken?: string
  },
  options?: { skipOrgCheck?: boolean },
): Promise<
  Venue & {
    canalesEnLineaSinTarifa: CanalSinTarifaEnLaRespuesta[]
    planAcceptance?: { id: string; expiresAt: string }
    pruebaLocal?: { id: string; planId: string; startsAt: Date; endsAt: Date; yaExistia: boolean }
  }
> {
  logger.info('Converting demo venue to real', { orgId, venueId })

  // Verify that the venue belongs to the organization (unless SUPERADMIN)
  const whereClause: any = { id: venueId }
  if (!options?.skipOrgCheck) {
    whereClause.organizationId = orgId
  }

  const existingVenue = await prisma.venue.findFirst({
    where: whereClause,
  })

  if (!existingVenue) {
    logger.error('Venue not found for conversion', { venueId, orgId })
    throw new NotFoundError(`Venue with ID ${venueId} not found in organization`)
  }

  const pruebaPedida = conversionData.planId !== undefined ? { planId: conversionData.planId, ligaToken: conversionData.ligaToken } : null

  // Verify that the venue is actually in demo mode (TRIAL status)
  // Uses status as single source of truth instead of deprecated isOnboardingDemo boolean
  if (!isTrialVenue(existingVenue.status)) {
    // C4 (Codex b1b r1 #4): con planId, una respuesta perdida que se reintenta contesta como la primera vez si ya tiene su PRUEBA.
    const yaHecha = pruebaPedida ? await conversionYaHechaConLaPrueba(venueId) : null
    if (yaHecha) return yaHecha
    logger.error('Attempted to convert non-demo venue', { venueId, status: existingVenue.status })
    throw new BadRequestError('This venue is not in demo mode')
  }

  // Planes editables (B2, Task 8): con una versión del editor, el plan elegido se revisa ANTES de limpiar (codex-r5 #7): un rechazo
  // no toca nada. Sin ella, `plan` no se lee y todo sigue como hoy.
  // Planes libres B5 (E3): con `planId`, la prueba local se revisa también ANTES de limpiar (un 409 deja la demo como estaba) y
  // reemplaza al plan del editor; se vuelve a revisar dentro de la transacción de la conversión.
  let pruebaDecidida: Parameters<typeof escribirPruebaLocal>[3]
  // Codex b1b r16 #5: el reintento de una conversión a medias ya tiene su PRUEBA (la escribió su limpieza): se termina con ésa, sin
  // volver a decidir la oferta (pudo cambiar mientras tanto).
  if (pruebaPedida && !(await pruebaDe(prisma, venueId))) {
    const ofertaDeLaPrueba = await ofertaVigente()
    const r = puedeEmpezarPruebaLocal(ofertaDeLaPrueba, pruebaPedida.planId, pruebaPedida.ligaToken)
    if (!r.ok) throw new ConflictError(r.mensaje, r.codigo)
    // La oferta y el plan se deciden aquí UNA vez y la transacción ya no los vuelve a decidir (Codex b1b r9 #3, como la conversión
    // clásica). El plan pagado y lo que Stripe todavía puede cobrar se revisan DENTRO de la limpieza (abajo).
    pruebaDecidida = { vigente: ofertaDeLaPrueba, plan: r.plan }
  }
  const vigente = pruebaPedida ? null : await versionDeLaConversion(venueId)
  const compra = vigente ? await revisarPlanDeLaConversion(vigente, venueId, conversionData.plan) : null

  // 🧹 Clean demo data before converting to real venue
  // This removes demo orders, payments, reviews, etc. while keeping menu/products/tables
  // ⭐ Tarjetas de regalo: si el negocio vendió alguna, no borra nada (`skippedReason: 'GIFT_CARDS'`) y la conversión sigue.
  // na4b2c82: los canales en línea de ESTE negocio que ESTA limpieza dejó sin tarifa o costo (los de otros negocios sólo van a
  // la bitácora de su negocio: Codex r1 #10). Límite aceptado (Codex r2 #8, r3 #5 y #6): si la conversión falla DESPUÉS de la
  // limpieza (Stripe), el reintento ya no los trae; la bitácora (escrita en la transacción de la limpieza) sí.
  let canalesEnLineaSinTarifa: CanalSinTarifaEnLaRespuesta[] = []
  // B2 Task 8 (b2-r1 #10): la limpieza vio, dentro de su candado, que el negocio ya no es demo (otra pestaña lo convirtió).
  let yaNoEraDemo = false
  let stripeCustomerId: string | undefined
  let stripePaymentMethodId: string | undefined
  // Update the venue to convert from demo to real. Una función (D8, r17): la conversión con prueba la usa DENTRO de la limpieza.
  const datosDeLaConversion = () => ({
    // ✅ Update status from TRIAL to PENDING_ACTIVATION (single source of truth)
    status: VenueStatus.PENDING_ACTIVATION,
    statusChangedAt: new Date(),
    statusChangedBy: staffId, // Audit trail: who performed the conversion
    demoExpiresAt: null,
    // Entity type (PERSONA_FISICA or PERSONA_MORAL)
    entityType: conversionData.entityType,
    // Store tax/business information
    rfc: conversionData.rfc,
    legalName: conversionData.legalName,
    fiscalRegime: conversionData.fiscalRegime,
    // Store all KYC documents (Blumonpay requirements)
    idDocumentUrl: conversionData.idDocumentUrl,
    rfcDocumentUrl: conversionData.rfcDocumentUrl,
    comprobanteDomicilioUrl: conversionData.comprobanteDomicilioUrl,
    caratulaBancariaUrl: conversionData.caratulaBancariaUrl,
    actaDocumentUrl: conversionData.actaDocumentUrl,
    poderLegalUrl: conversionData.poderLegalUrl,
    // Legacy field (backwards compatibility - use rfcDocumentUrl if taxDocumentUrl not provided)
    taxDocumentUrl: conversionData.taxDocumentUrl || conversionData.rfcDocumentUrl,
    // Set KYC status to PENDING_REVIEW since all documents are uploaded
    kycStatus: VerificationStatus.PENDING_REVIEW,
    kycRejectionReason: null,
    kycRejectedDocuments: [],
    // Store Stripe IDs if payment method was provided
    stripeCustomerId,
    stripePaymentMethodId,
  })
  // C1 + R3 + D8 (paradas 5 y 6 «A» del founder): con la prueba, TODO en la transacción de la limpieza. Su PRIMERA sentencia toma el
  // candado de obligaciones y revisa el plan pagado que manda y lo que Stripe todavía puede cobrar (también suspendido; las compras de
  // plan abiertas se expiran); después la limpieza sigue con los candados de develop (posiciones → fila del negocio). Lo ÚLTIMO escribe
  // la PRUEBA y convierte el negocio. En cuanto confirma, ninguna compra de plan puede abrirse encima (B4); después sólo quedan el
  // ajuste del equipo a su tope (parada 12) y el aviso de documentos. Si algo falla antes, nada se limpió ni se escribió, y no se
  // convierte: la dueña reintenta.
  let pruebaDeLaLimpieza: { id: string; planId: string; startsAt: Date; endsAt: Date; yaExistia: boolean } | undefined
  let venueConvertido: Prisma.VenueGetPayload<{ include: { features: true } }> | undefined
  const conLaPruebaEnLaLimpieza = {
    antesDeLimpiar: async (tx: Prisma.TransactionClient) => {
      await tomarCandadoDeObligaciones(tx, venueId, { esperar: true })
      // Codex b1b r16 #6: si otra pestaña ya lo convirtió, no se le cierra su liga (la limpieza de abajo tampoco borra nada).
      const ahora = await tx.venue.findUnique({ where: { id: venueId }, select: { status: true } })
      if (ahora?.status !== VenueStatus.TRIAL) return
      await exigirSinPlanPagado(tx, venueId, new Date())
      await exigirQueStripeNoCobreUnPlan(tx, venueId)
      // Codex b1b r25 #2: ya sin Stripe y antes de borrar nada, la ficha de quien convierte (la llave de la bitácora y de la PRUEBA la
      // pide al final): un «Eliminar usuario» de esa persona espera esta conversión en vez de cruzarse con su borrado de la demo.
      await tx.$queryRaw`SELECT 1 FROM "Staff" WHERE "id" = ${staffId} FOR KEY SHARE`
      // D8 parada 11 «A»: la conversión NO toma el tope de usuarios ni aparta nada para el recorte del fin del Pro de esta misma demo. Si
      // ese aviso llega a media conversión y apaga a alguien, queda como si hubiera llegado un minuto antes: la dueña lo regresa con
      // «Volver a activarlas» (nadie vuelve solo, hz:4f44541a:D13). Apartarlo cruzaba a aceptar, «Activo», «Reenviar», «Dar
      // sucursales» y las compras (Codex b1b r28–r31).
    },
    alTerminar: async (tx: Prisma.TransactionClient) => {
      const { contrato, yaExistia } = await escribirPruebaLocal(tx, venueId, { ...pruebaPedida!, staffId }, pruebaDecidida)
      // Codex b1b r17: también el cambio de estado, en la MISMA transacción (la fila del negocio es de esta limpieza y seguía en demo):
      // nunca queda una demo con su prueba a medias. Una conversión clásica en otra pestaña espera la fila y ve que ya no es demo.
      const cas = await tx.venue.updateMany({ where: { id: venueId, status: VenueStatus.TRIAL }, data: datosDeLaConversion() })
      if (cas.count !== 1) throw negocioYaConvertido()
      // El equipo no se toca aquí: se ajusta al tope de la prueba al confirmar, con el recorte de siempre (abajo; D8 parada 12).
      // Codex b1b r18 #2: la respuesta también se lee aquí (después de confirmar no queda otra lectura que pueda fallar).
      venueConvertido = await tx.venue.findUniqueOrThrow({ where: { id: venueId }, include: { features: true } })
      pruebaDeLaLimpieza = { id: contrato.id, planId: contrato.planId, startsAt: contrato.startsAt, endsAt: contrato.endsAt, yaExistia }
    },
    timeoutExtraMs: TIMEOUT_CON_STRIPE_MS,
  }
  try {
    // Sin la prueba, la limpieza de siempre (ni candado ni Stripe).
    const cleanupResult = pruebaPedida
      ? await cleanDemoData(venueId, staffId, conLaPruebaEnLaLimpieza)
      : await cleanDemoData(venueId, staffId)
    yaNoEraDemo = cleanupResult.skippedReason === 'NOT_DEMO'
    // Con NOT_DEMO no se limpió nada (la limpieza ya avisó).
    if (!yaNoEraDemo) logger.info(`🧹 Demo data cleaned for venue ${venueId}:`, cleanupResult)
    canalesEnLineaSinTarifa = cleanupResult.canalesEnLineaSinTarifa
      .filter(c => c.venueId === venueId)
      .map(({ id, channelName, perdio }) => ({ id, channelName, perdio }))
  } catch (cleanupError) {
    // hz:5fad4f26:D10: un 400 es la limpieza NEGÁNDOSE (dejaría un grupo de extras sin vender) y ya deshizo todo: el dueño recibe el
    // motivo y no se convierte. Tragarlo convertía el negocio con todo lo demo adentro.
    if (cleanupError instanceof BadRequestError) throw cleanupError
    // Con la prueba, cualquier falla de la limpieza (la revisión se negó, Stripe no contestó, ni siquiera arrancó) deja todo como estaba
    // y no se convierte.
    if (pruebaPedida) throw cobroEnCursoSiVencio(cleanupError)
    logger.error(`⚠️ Demo cleanup failed for venue ${venueId}:`, cleanupError)
    // Don't block conversion if cleanup fails - venue can still operate
    // The demo data will just remain but venue will be marked as real
  }
  // Sin versión del editor la conversión sigue como hoy (la limpieza ya no borró nada); con ella, la otra pestaña ganó.
  if ((compra || pruebaPedida) && yaNoEraDemo) {
    // C4: si la otra pestaña la convirtió con su PRUEBA, se contesta como la primera vez.
    const yaHecha = pruebaPedida ? await conversionYaHechaConLaPrueba(venueId) : null
    if (yaHecha) return yaHecha
    throw negocioYaConvertido()
  }

  // 🎯 STRIPE INTEGRATION: Create customer and attach payment method (las variables viven arriba, con `datosDeLaConversion`)

  // Only process Stripe if payment method is provided
  // C5 (Codex b1b r1 #5): con la prueba local no hay paso de Stripe (el esquema ya rechaza planId con paymentMethodId).
  if (conversionData.paymentMethodId && !pruebaPedida) {
    logger.info('🔄 Processing Stripe customer and payment method', { venueId, orgId })

    try {
      // Get organization to obtain contact email and name
      // La organización de la SUCURSAL, no la de la sesión: un dueño con dos organizaciones convierte la demo de la otra desde la
      // liga, y su cliente de Stripe salía con el correo y el nombre de la organización equivocada (hz:82a72277:D2).
      const organization = await prisma.organization.findUnique({
        where: { id: existingVenue.organizationId },
        include: {
          staffOrganizations: {
            include: { staff: true },
            take: 1, // Get first staff member for billing contact
            orderBy: { joinedAt: 'asc' }, // Oldest = likely owner
          },
        },
      })

      if (!organization) {
        throw new NotFoundError(`Organization with ID ${existingVenue.organizationId} not found`)
      }

      // Use organization email or first staff member's email for Stripe customer
      const billingEmail = organization.email || organization.staffOrganizations[0]?.staff?.email
      if (!billingEmail) {
        throw new BadRequestError('Organization does not have a valid email for billing')
      }

      // Create or get Stripe customer for the venue
      // Use organization name, then legal name, then venue name as fallback
      stripeCustomerId = await getOrCreateStripeCustomer(
        venueId,
        billingEmail,
        organization.name || conversionData.legalName || existingVenue.name,
        existingVenue.name, // venueName
        existingVenue.slug, // venueSlug
      )

      // Attach payment method to customer and set as default
      await updatePaymentMethod(stripeCustomerId, conversionData.paymentMethodId)
      stripePaymentMethodId = conversionData.paymentMethodId

      logger.info('✅ Stripe customer and payment method configured', {
        venueId,
        stripeCustomerId,
        stripePaymentMethodId,
      })
    } catch (error) {
      logger.error('❌ Error setting up Stripe customer/payment method', { error, venueId, orgId })
      // Re-throw error to prevent venue conversion if Stripe setup fails
      throw error
    }
  }

  // Sin versión del editor, el `update` de hoy (sin CAS ni aceptación). Con ella, el CAS y la aceptación en una transacción.
  let pruebaLocal: { id: string; planId: string; startsAt: Date; endsAt: Date; yaExistia: boolean } | undefined
  let conLaPrueba: { updatedVenue: Prisma.VenueGetPayload<{ include: { features: true } }> } | null = null
  if (pruebaPedida) {
    // La limpieza ya convirtió el negocio con su prueba (y leyó la respuesta); sin ella (no debería pasar), el 409 de siempre.
    if (!pruebaDeLaLimpieza || !venueConvertido) throw negocioYaConvertido()
    conLaPrueba = { updatedVenue: venueConvertido }
    pruebaLocal = pruebaDeLaLimpieza
    // D8 parada 12: el equipo, al tope de la prueba ya confirmada (C2: la demo era sin límite; el dueño se queda y nadie vuelve solo). Es
    // el MISMO recorte del fin del Pro, en su propia transacción corta y formado con los demás en el candado del tope: dentro de la
    // limpieza recortaba sin turno y, junto con el aviso de Stripe, dejaba un equipo que ningún orden deja (Codex b1b r33 #1). La
    // conversión ya está hecha: si esto falla o el servidor se reinicia aquí, no se le dice a la dueña; lo termina el vigilante.
    await executeSeatReconciliation(venueId).catch(error =>
      logger.error('La demo se convirtió con su prueba, pero el equipo no se ajustó a su tope; lo ajusta el vigilante', { venueId, error }),
    )
  }
  const { updatedVenue, aceptacion } = conLaPrueba
    ? { updatedVenue: conLaPrueba.updatedVenue, aceptacion: null }
    : compra
      ? await convertirConElCas(venueId, staffId, datosDeLaConversion(), compra)
      : {
          updatedVenue: await prisma.venue.update({
            where: { id: venueId },
            data: datosDeLaConversion(),
            include: {
              features: true,
            },
          }),
          aceptacion: null,
        }

  logger.info('Demo venue successfully converted to real with KYC documents', {
    venueId: updatedVenue.id,
    venueName: updatedVenue.name,
    entityType: conversionData.entityType,
    rfc: conversionData.rfc,
    kycStatus: updatedVenue.kycStatus,
  })

  // Notify superadmins about new KYC submission
  try {
    await notifySuperadminsNewKycSubmission(venueId, updatedVenue.name)
    logger.info('Superadmins notified about new KYC submission', { venueId })
  } catch (notifyError) {
    // Don't fail the conversion if notification fails - log and continue
    logger.error('Failed to notify superadmins about new KYC submission', { error: notifyError, venueId })
  }

  // 🎯 STRIPE INTEGRATION: Create trial subscriptions for selected features
  // 🔴 Venta suelta CERRADA (founder, 21-sep): el asistente ya no manda sueltas, pero la API las aceptaba.
  if (conversionData.selectedFeatures?.length && !ventaSueltaAbierta()) {
    logger.warn('Conversión de demo: funciones sueltas pedidas pero la venta suelta está cerrada; no se activan', {
      venueId,
      features: conversionData.selectedFeatures,
    })
  }
  if (conversionData.selectedFeatures && conversionData.selectedFeatures.length > 0 && stripeCustomerId && ventaSueltaAbierta()) {
    logger.info('🔄 Creating trial subscriptions for selected features', {
      venueId,
      featureCount: conversionData.selectedFeatures.length,
      features: conversionData.selectedFeatures,
    })

    try {
      // Ensure features are synced to Stripe (creates products/prices if missing)
      logger.info('🔄 Ensuring features are synced to Stripe...')
      await syncFeaturesToStripe()

      const subscriptionIds = await createTrialSubscriptions(
        stripeCustomerId,
        venueId,
        conversionData.selectedFeatures,
        5, // 5 days trial period
        updatedVenue.name, // venueName
        updatedVenue.slug, // venueSlug
      )

      logger.info('✅ Trial subscriptions created successfully', {
        venueId,
        subscriptionCount: subscriptionIds.length,
        subscriptionIds,
      })
    } catch (error) {
      logger.error('❌ Error creating trial subscriptions', {
        error,
        venueId,
        features: conversionData.selectedFeatures,
      })
      // Don't throw - venue conversion already succeeded, subscriptions can be created later
      // This allows user to still access the venue even if Stripe subscriptions fail
    }
  }

  // na4b2c82: campo nuevo y opcional para los clientes; el resto de la respuesta no cambia. B2 Task 8: `planAcceptance`, sólo con una
  // aceptación (con ella «Tu plan» abre el checkout de lo que se aceptó).
  return {
    ...updatedVenue,
    canalesEnLineaSinTarifa,
    ...(aceptacion ? { planAcceptance: { id: aceptacion.id, expiresAt: aceptacion.expiresAt.toISOString() } } : {}),
    ...(pruebaLocal ? { pruebaLocal } : {}),
  }
}

/** na4b2c82: un canal en línea de este negocio que la limpieza del demo dejó sin su tarifa o su costo. */
type CanalSinTarifaEnLaRespuesta = { id: string; channelName: string; perdio: Array<'tarifa' | 'costo'> }

// ---------------------------------------------------------------------------------------------------------------------
// Planes editables (B2, Task 8): la conversión de demo guarda su aceptación con el CAS
// ---------------------------------------------------------------------------------------------------------------------

/** El plan elegido, ya revisado contra la vigente. Uno de pago lleva lo que se guarda en su `PlanAcceptance`. */
type PlanDeLaConversionRevisado =
  | { tier: 'FREE' }
  | { tier: PlanPagado; interval: Periodicidad; quoteToken: string; validadoAt: Date; offerVersionId: string; offerVersion: number }

const negocioYaConvertido = () =>
  new ConflictError('Este negocio ya se convirtió en otra pestaña. Recarga la página.', 'VENUE_ALREADY_CONVERTED')

/**
 * El CAS puede esperar la fila del negocio mientras la limpieza de OTRA pestaña la tiene (`FOR UPDATE`, hasta el timeout de esa
 * limpieza): el `update` de hoy también espera. Con los 5 s de Prisma, esa espera sería un 500 en vez de un 200 y un 409. Se deriva
 * del timeout de la limpieza, más un margen para el CAS mismo.
 */
const TIMEOUT_DEL_CAS_DE_LA_CONVERSION_MS = TIMEOUT_DE_LA_LIMPIEZA_DEMO_MS + 10_000

/**
 * La versión que decide la conversión. Si no se puede leer, decide el número del puntero (`numeroDeLaVigente`, sin leer la
 * definición):
 * - en la v1 (o sin versiones): la conversión de hoy, que nunca leyó la oferta, con un aviso (nada cambia con el editor apagado);
 * - en una versión del editor, sin número válido o si ni el puntero se puede leer: 503 `PLAN_NOT_CONFIGURED` ANTES de limpiar, sin
 *   CAS ni aceptación. Convertir «como hoy» ahí soltaría en silencio el plan que eligió la persona (b2-r1 #9), y limpiar no tiene
 *   vuelta.
 */
async function versionDeLaConversion(venueId: string): Promise<OfertaVigente | null> {
  try {
    return await versionQueCobra()
  } catch (error) {
    const motivo = error instanceof Error ? error.message : String(error)
    const numero = await numeroDeLaVigente().catch(() => null)
    if (numero === 1) {
      logger.warn('La conversión de demo no pudo leer la v1 de la oferta; se convierte como hoy, sin leer el plan elegido', {
        venueId,
        error: motivo,
      })
      return null
    }
    logger.warn('La conversión de demo no pudo leer la oferta del editor; no se limpia ni se convierte', {
      venueId,
      numero,
      error: motivo,
    })
    throw new AppError(MENSAJE_PLAN_NO_CONFIGURADO, 503, true, 'PLAN_NOT_CONFIGURED')
  }
}

/**
 * Antes de limpiar (codex-r5 #7): con una versión del editor el plan es obligatorio (sin él, QUOTE_REQUIRED: una demo nunca pasa a
 * Gratis en silencio, b2-r1 #9). Uno de pago se revisa como el checkout de «Tu plan» (el comprobante de la vigente con alcance
 * `venue:<id>`, la opción con el margen de 48 h y su precio) con `validadoAt`, la hora que la aceptación guarda: el checkout verifica
 * su comprobante con ESA hora (b2-r2 #8), así que una limpieza lenta nunca deja una aceptación inservible.
 */
async function revisarPlanDeLaConversion(vigente: OfertaVigente, venueId: string, raw: unknown): Promise<PlanDeLaConversionRevisado> {
  const plan = leerPlanDeLaConversion(raw)
  if (!plan) throw ofertaCambio('QUOTE_REQUIRED', vigente.number)
  if (plan.tier === 'FREE') return plan
  // `versionQueCobra` nunca da el respaldo (sin id); se comprueba por si acaso.
  if (!vigente.versionId) throw ofertaCambio('VERSION', vigente.number)
  const validadoAt = new Date()
  revisarCompraDeTuPlan({
    vigente,
    venueId,
    tier: plan.tier,
    interval: plan.interval,
    quoteToken: plan.quoteToken,
    fila: await leerFilaDelPlan(venueId),
    ahora: validadoAt,
  })
  return {
    tier: plan.tier,
    interval: plan.interval,
    // `verificarCotizacion` (dentro de la revisión) ya exigió un texto.
    quoteToken: String(plan.quoteToken),
    validadoAt,
    offerVersionId: vigente.versionId,
    offerVersion: vigente.number,
  }
}

/**
 * C4 (Codex b1b r1 #4): la conversión con la prueba ya se hizo (respuesta perdida, otra pestaña). Si el negocio tiene su PRUEBA, la
 * respuesta es la de la primera vez con `yaExistia: true`; sin ella, `null` y quien llama sigue con su error de hoy.
 */
async function conversionYaHechaConLaPrueba(venueId: string) {
  const prueba = await prisma.contratoLocal.findFirst({ where: { venueId, tipo: 'PRUEBA' } })
  if (!prueba) return null
  // La conversión y la prueba confirmaron juntas. Si su ajuste del equipo no alcanzó a correr, lo termina el vigilante (D8 parada 12).
  const venue = await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, include: { features: true } })
  return {
    ...venue,
    canalesEnLineaSinTarifa: [] as CanalSinTarifaEnLaRespuesta[],
    pruebaLocal: { id: prueba.id, planId: prueba.planId, startsAt: prueba.startsAt, endsAt: prueba.endsAt, yaExistia: true },
  }
}

/**
 * La conversión con una versión del editor: el CAS (`TRIAL` → `PENDING_ACTIVATION`; si otra pestaña ganó, 409
 * VENUE_ALREADY_CONVERTED) y, con un plan de pago, su `PlanAcceptance` en la MISMA transacción (§12 #5: la aceptación es de la
 * conversión que ganó el CAS). Sin llamadas a Stripe dentro. La aceptación vive `PLAN_ACCEPTANCE_TTL_MS` desde `validadoAt`.
 */
async function convertirConElCas<D extends Prisma.VenueUpdateManyMutationInput>(
  venueId: string,
  staffId: string,
  datos: D,
  compra: PlanDeLaConversionRevisado,
) {
  const resultado = await prisma.$transaction(
    async tx => {
      const cas = await tx.venue.updateMany({ where: { id: venueId, status: VenueStatus.TRIAL }, data: datos })
      if (cas.count !== 1) throw negocioYaConvertido()
      const aceptacion =
        compra.tier === 'FREE'
          ? null
          : await tx.planAcceptance.create({
              data: {
                venueId,
                offerVersionId: compra.offerVersionId,
                tier: compra.tier,
                interval: compra.interval,
                quoteToken: compra.quoteToken,
                validadoAt: compra.validadoAt,
                createdById: staffId,
                expiresAt: new Date(compra.validadoAt.getTime() + PLAN_ACCEPTANCE_TTL_MS),
              },
            })
      const updatedVenue = await tx.venue.findUniqueOrThrow({ where: { id: venueId }, include: { features: true } })
      return { updatedVenue, aceptacion }
    },
    { timeout: TIMEOUT_DEL_CAS_DE_LA_CONVERSION_MS },
  )
  if (resultado.aceptacion && compra.tier !== 'FREE') {
    await logAction({
      staffId,
      venueId,
      action: 'PLAN_ACCEPTANCE_CREATED',
      entity: 'PlanAcceptance',
      entityId: resultado.aceptacion.id,
      data: {
        tier: compra.tier,
        interval: compra.interval,
        offerVersion: compra.offerVersion,
        expiresAt: resultado.aceptacion.expiresAt.toISOString(),
      },
    })
  }
  return resultado
}

// ==========================================
// VENUE STATUS MANAGEMENT (Mexican Regulatory Compliance)
// ==========================================
// Mexican law requires data retention - venues cannot be hard deleted
// Only Live Demo venues can be deleted (they are ephemeral by design)
// All other venues must be SUSPENDED or CLOSED (data retained for audit)

/**
 * Valid status transitions for venue lifecycle
 * State machine to prevent invalid transitions
 *
 * Key Design Decisions:
 * - LIVE_DEMO has no transitions (ephemeral - just delete)
 * - TRIAL → PENDING_ACTIVATION is NOT allowed (demos don't need KYC)
 * - TRIAL venues can only be SUSPENDED or CLOSED
 * - ADMIN_SUSPENDED can only be reactivated by SUPERADMIN (enforced in reactivateVenue)
 */
const VALID_STATUS_TRANSITIONS: Record<VenueStatus, VenueStatus[]> = {
  // Demo states - ephemeral, typically just deleted
  [VenueStatus.LIVE_DEMO]: [], // No transitions - just delete when done
  [VenueStatus.TRIAL]: [VenueStatus.SUSPENDED, VenueStatus.CLOSED, VenueStatus.ONBOARDING], // Can convert to real venue via ONBOARDING
  // Production states
  [VenueStatus.ONBOARDING]: [VenueStatus.TRIAL, VenueStatus.PENDING_ACTIVATION],
  [VenueStatus.PENDING_ACTIVATION]: [VenueStatus.ACTIVE, VenueStatus.SUSPENDED],
  [VenueStatus.ACTIVE]: [VenueStatus.SUSPENDED, VenueStatus.ADMIN_SUSPENDED, VenueStatus.CLOSED],
  [VenueStatus.SUSPENDED]: [VenueStatus.ACTIVE, VenueStatus.CLOSED],
  [VenueStatus.ADMIN_SUSPENDED]: [VenueStatus.ACTIVE, VenueStatus.CLOSED], // Only SUPERADMIN can reactivate
  [VenueStatus.CLOSED]: [], // Terminal state - no transitions allowed
}

/**
 * ¿La sucursal está operativa? La misma lista que usa el selector de sucursal (`switchVenueForStaff`) para dejar entrar a alguien
 * que no es superadmin. El panel la usa para abrir desde la liga una sucursal de OTRA organización (rumbo A de hz:82a72277:D2):
 * suspendida o cerrada, conserva el filtro de la organización de la sesión, como antes de D2. Con `oSuspendida` (sólo reactivar)
 * acepta además la que el dueño suspendió (SUSPENDED): es la salida de lo que la misma liga dejó suspender.
 */
export async function sucursalOperativa(venueId: string, opciones: { oSuspendida?: boolean } = {}): Promise<boolean> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { status: true } })
  return !!venue && seAbreDesdeOtraOrganizacion(venue.status, opciones)
}

function seAbreDesdeOtraOrganizacion(status: VenueStatus, { oSuspendida = false }: { oSuspendida?: boolean } = {}): boolean {
  return OPERATIONAL_VENUE_STATUSES.includes(status) || (oSuspendida && status === VenueStatus.SUSPENDED)
}

/** Qué deja en la bitácora cada estado que guarda el panel del negocio (hz:54570a1c:D5). */
const ACCION_DEL_ESTADO = {
  [VenueStatus.SUSPENDED]: 'VENUE_SUSPENDED',
  [VenueStatus.CLOSED]: 'VENUE_CLOSED',
  [VenueStatus.ACTIVE]: 'VENUE_REACTIVATED',
} as const

/**
 * Guarda el cambio de estado sólo si el estado sigue siendo el que se leyó (CAS, como `venueAdministration.updateVenueStatus` del
 * SUPERADMIN). Si Avoqado suspende la sucursal entre la lectura y la escritura, el cambio del negocio no se guarda encima de la
 * suspensión (Codex r5 de hz:82a72277:D2).
 */
async function guardarEstadoSiNoCambio(
  venueId: string,
  estadoLeido: VenueStatus,
  data: Omit<Prisma.VenueUpdateInput, 'status' | 'statusChangedBy' | 'suspensionReason'> & {
    status: keyof typeof ACCION_DEL_ESTADO
    statusChangedBy: string
    suspensionReason: string | null
  },
): Promise<Venue> {
  try {
    const guardada = await prisma.venue.update({ where: { id: venueId, status: estadoLeido }, data })
    // hz:54570a1c:D5: suspender, cerrar y reactivar quedan en la bitácora del dueño, sólo si este CAS guardó (la repetición que sale
    // bien en el catch no deja otra fila). Fuera de transacción y sin esperarla: nunca tumba el cambio.
    void logAction({
      staffId: data.statusChangedBy,
      venueId,
      action: ACCION_DEL_ESTADO[data.status],
      entity: 'Venue',
      entityId: venueId,
      data: { previousStatus: estadoLeido, newStatus: data.status, reason: data.suspensionReason },
    })
    // hz:627e2d60:D8: suspender o cerrar detiene la renovación del plan; reactivar la regresa. Sin esperarla: lo que falle, el barrido.
    void conciliarSinFrenar(venueId)
    return guardada
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
      // Dos personas con el mismo botón a la vez: si ya quedó EXACTAMENTE como pidió (estado y motivo), sale bien, como antes del
      // CAS (Codex r6 #4 de D2). Con otro motivo no: el suyo no quedó guardado (Codex r7 #1).
      const ahora = await prisma.venue.findUnique({ where: { id: venueId } })
      if (ahora?.status === data.status && ahora.suspensionReason === data.suspensionReason) return ahora
      throw new ConflictError('El estado de la sucursal cambió mientras tanto. Vuelve a cargarla e inténtalo otra vez.')
    }
    throw error
  }
}

/**
 * Rumbo A de hz:82a72277:D2, en la MISMA lectura que después usa el CAS (Codex r6 #1): el controlador ya lo revisó con
 * `sucursalOperativa`, pero si otro la suspende entre esa lectura y ésta, una sucursal de OTRA organización ya no operativa da el
 * 404 de antes de D2. El superadmin, siempre (como el selector).
 */
function exigirOperativaSiEsDeOtraOrganizacion(
  venue: { id: string; organizationId: string; status: VenueStatus },
  orgId: string,
  esSuperadmin?: boolean,
  opciones: { oSuspendida?: boolean } = {},
): void {
  if (venue.organizationId !== orgId && !esSuperadmin && !seAbreDesdeOtraOrganizacion(venue.status, opciones)) {
    throw new NotFoundError(`Venue with ID ${venue.id} not found`)
  }
}

/**
 * Suspend venue (user-initiated)
 * Venue owner or admin can suspend their own venue
 * Staff can no longer login, but all data is retained
 *
 * @param orgId - Organization ID
 * @param venueId - Venue ID to suspend
 * @param staffId - Staff ID performing the action
 * @param reason - Reason for suspension (for audit trail)
 * @param options - Optional parameters
 * @returns Updated venue
 */
export async function suspendVenue(
  orgId: string,
  venueId: string,
  staffId: string,
  reason: string,
  options: { skipOrgCheck?: boolean } = {},
): Promise<Venue> {
  logger.info(`🔒 Suspending venue ${venueId} by staff ${staffId}`)

  // Get venue with current status
  const venue = await prisma.venue.findFirst({
    where: {
      id: venueId,
      ...(options.skipOrgCheck ? {} : { organizationId: orgId }),
    },
  })

  if (!venue) {
    throw new NotFoundError(`Venue with ID ${venueId} not found`)
  }

  // Validate transition
  if (!VALID_STATUS_TRANSITIONS[venue.status].includes(VenueStatus.SUSPENDED)) {
    throw new BadRequestError(
      `Cannot suspend venue from status ${venue.status}. Venue must be in TRIAL, PENDING_ACTIVATION, or ACTIVE status.`,
    )
  }

  // Update venue status
  const updatedVenue = await guardarEstadoSiNoCambio(venueId, venue.status, {
    status: VenueStatus.SUSPENDED,
    statusChangedAt: new Date(),
    statusChangedBy: staffId,
    suspensionReason: reason,
    active: false, // Backwards compatibility
  })

  logger.info(`✅ Venue ${venueId} suspended successfully. Reason: ${reason}`)
  return updatedVenue
}

/**
 * Admin suspend venue (Avoqado-initiated)
 * Only SUPERADMIN can use this - for non-payment, policy violations, etc.
 *
 * @param venueId - Venue ID to suspend
 * @param staffId - Superadmin staff ID performing the action
 * @param reason - Reason for suspension (for audit trail)
 * @returns Updated venue
 */
export async function adminSuspendVenue(venueId: string, staffId: string, reason: string): Promise<Venue> {
  logger.info(`🔒 Admin suspending venue ${venueId} by superadmin ${staffId}`)

  // Get venue with current status
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
  })

  if (!venue) {
    throw new NotFoundError(`Venue with ID ${venueId} not found`)
  }

  // Validate transition
  if (!VALID_STATUS_TRANSITIONS[venue.status].includes(VenueStatus.ADMIN_SUSPENDED)) {
    throw new BadRequestError(`Cannot admin-suspend venue from status ${venue.status}. Venue must be in ACTIVE status.`)
  }

  // Update venue status
  const updatedVenue = await prisma.venue.update({
    where: { id: venueId },
    data: {
      status: VenueStatus.ADMIN_SUSPENDED,
      statusChangedAt: new Date(),
      statusChangedBy: staffId,
      suspensionReason: reason,
      active: false, // Backwards compatibility
    },
  })

  logger.info(`✅ Venue ${venueId} admin-suspended by superadmin. Reason: ${reason}`)
  return updatedVenue
}

/**
 * Close venue permanently
 * Data is retained for Mexican regulatory compliance (SAT audit requirements)
 * This is a TERMINAL state - cannot be reversed
 *
 * @param orgId - Organization ID
 * @param venueId - Venue ID to close
 * @param staffId - Staff ID performing the action
 * @param reason - Reason for closure (for audit trail)
 * @param options - Optional parameters
 * @returns Updated venue
 */
export async function closeVenue(
  orgId: string,
  venueId: string,
  staffId: string,
  reason: string,
  options: { skipOrgCheck?: boolean; esSuperadmin?: boolean } = {},
): Promise<Venue> {
  logger.warn(`⚠️ CLOSING venue ${venueId} permanently (terminal state) by staff ${staffId}`)

  // Get venue with current status
  const venue = await prisma.venue.findFirst({
    where: {
      id: venueId,
      ...(options.skipOrgCheck ? {} : { organizationId: orgId }),
    },
  })

  if (!venue) {
    throw new NotFoundError(`Venue with ID ${venueId} not found`)
  }
  exigirOperativaSiEsDeOtraOrganizacion(venue, orgId, options.esSuperadmin)

  // Validate transition - can only close from SUSPENDED or ADMIN_SUSPENDED
  if (!VALID_STATUS_TRANSITIONS[venue.status].includes(VenueStatus.CLOSED)) {
    throw new BadRequestError(
      `Cannot close venue from status ${venue.status}. Venue must be in ACTIVE, SUSPENDED, or ADMIN_SUSPENDED status.`,
    )
  }

  // Una suspensión de Avoqado no se vuelve cierre sin el superadmin: el cierre borra su motivo y no tiene vuelta (Codex r4 de
  // hz:82a72277:D2; misma regla que reactivateVenue). Ningún cliente llama esta ruta.
  if (venue.status === VenueStatus.ADMIN_SUSPENDED && !options.esSuperadmin) {
    throw new BadRequestError('ADMIN_SUSPENDED venues can only be closed by a superadmin.')
  }

  // Update venue status
  const updatedVenue = await guardarEstadoSiNoCambio(venueId, venue.status, {
    status: VenueStatus.CLOSED,
    statusChangedAt: new Date(),
    statusChangedBy: staffId,
    suspensionReason: reason || venue.suspensionReason, // Keep existing reason if not provided
    active: false, // Backwards compatibility
  })

  logger.warn(`⚠️ Venue ${venueId} CLOSED permanently. This action cannot be reversed. Reason: ${reason}`)
  return updatedVenue
}

/**
 * Reactivate suspended venue
 * Only SUPERADMIN can reactivate venues
 * Cannot reactivate CLOSED venues (terminal state)
 *
 * @param venueId - Venue ID to reactivate
 * @param staffId - Superadmin staff ID performing the action
 * @returns Updated venue
 */
export async function reactivateVenue(
  orgId: string,
  venueId: string,
  staffId: string,
  options: { skipOrgCheck?: boolean; esSuperadmin?: boolean } = {},
): Promise<Venue> {
  logger.info(`🔓 Reactivating venue ${venueId} by staff ${staffId}`)

  // Get venue with current status
  const venue = await prisma.venue.findFirst({
    where: {
      id: venueId,
      ...(options.skipOrgCheck ? {} : { organizationId: orgId }),
    },
  })

  if (!venue) {
    throw new NotFoundError(`Venue with ID ${venueId} not found`)
  }
  exigirOperativaSiEsDeOtraOrganizacion(venue, orgId, options.esSuperadmin, { oSuspendida: true })

  // Can only reactivate SUSPENDED venues (user-initiated)
  // ADMIN_SUSPENDED sólo la levanta el superadmin: lo dice `esSuperadmin`, NO `skipOrgCheck` (que desde hz:82a72277:D2 también
  // se prende para el dueño en la sesión del panel).
  if (venue.status !== VenueStatus.SUSPENDED && venue.status !== VenueStatus.ADMIN_SUSPENDED) {
    throw new BadRequestError(
      `Cannot reactivate venue from status ${venue.status}. Only SUSPENDED or ADMIN_SUSPENDED venues can be reactivated.`,
    )
  }

  // If ADMIN_SUSPENDED, only superadmin can reactivate
  if (venue.status === VenueStatus.ADMIN_SUSPENDED && !options.esSuperadmin) {
    throw new BadRequestError('ADMIN_SUSPENDED venues can only be reactivated by a superadmin.')
  }

  // Update venue status back to ACTIVE
  const updatedVenue = await guardarEstadoSiNoCambio(venueId, venue.status, {
    status: VenueStatus.ACTIVE,
    statusChangedAt: new Date(),
    statusChangedBy: staffId,
    suspensionReason: null, // Clear suspension reason
    active: true, // Backwards compatibility
  })

  logger.info(`✅ Venue ${venueId} reactivated successfully`)
  return updatedVenue
}

/**
 * Update venue status (generic transition)
 * Use this for status transitions during onboarding flow
 *
 * @param venueId - Venue ID
 * @param newStatus - New status to set
 * @param staffId - Staff ID performing the action (optional)
 * @returns Updated venue
 */
export async function updateVenueStatus(venueId: string, newStatus: VenueStatus, staffId?: string): Promise<Venue> {
  logger.info(`📝 Updating venue ${venueId} status to ${newStatus}`)

  // Get venue with current status
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
  })

  if (!venue) {
    throw new NotFoundError(`Venue with ID ${venueId} not found`)
  }

  // Validate transition
  if (!VALID_STATUS_TRANSITIONS[venue.status].includes(newStatus)) {
    throw new BadRequestError(`Invalid status transition from ${venue.status} to ${newStatus}`)
  }

  // Calculate active boolean based on new status (using centralized constants)
  const isActive = OPERATIONAL_VENUE_STATUSES.includes(newStatus)

  // Update venue status
  const updatedVenue = await prisma.venue.update({
    where: { id: venueId },
    data: {
      status: newStatus,
      statusChangedAt: new Date(),
      statusChangedBy: staffId || null,
      active: isActive, // Backwards compatibility
      // Clear suspension reason if transitioning to non-suspended state
      ...(isActive ? { suspensionReason: null } : {}),
    },
  })

  logger.info(`✅ Venue ${venueId} status updated to ${newStatus}`)
  return updatedVenue
}

/**
 * Update venue payment method
 * Updates the Stripe payment method for a venue
 *
 * @param orgId - Organization ID
 * @param venueId - Venue ID
 * @param paymentMethodId - New Stripe payment method ID
 * @param options - Optional parameters
 * @returns Updated venue
 */
export async function updateVenuePaymentMethod(
  orgId: string,
  venueId: string,
  paymentMethodId: string,
  options: { skipOrgCheck?: boolean } = {},
): Promise<void> {
  logger.info('Updating venue payment method', { venueId, paymentMethodId })

  // Get venue with Stripe customer ID
  const venue = await prisma.venue.findFirst({
    where: {
      id: venueId,
      ...(options.skipOrgCheck ? {} : { organizationId: orgId }),
    },
    select: {
      id: true,
      name: true,
      stripeCustomerId: true,
    },
  })

  if (!venue) {
    throw new NotFoundError(`Venue with ID ${venueId} not found`)
  }

  if (!venue.stripeCustomerId) {
    throw new BadRequestError('Venue does not have Stripe customer configured')
  }

  // Update payment method in Stripe
  await updatePaymentMethod(venue.stripeCustomerId, paymentMethodId)

  // Update payment method ID in database
  await prisma.venue.update({
    where: { id: venueId },
    data: {
      stripePaymentMethodId: paymentMethodId,
    },
  })

  logger.info('✅ Venue payment method updated successfully', {
    venueId,
    venueName: venue.name,
    paymentMethodId,
  })
}

/**
 * Create Stripe Customer Portal session
 * Generates a secure URL to Stripe's hosted billing portal
 *
 * @param orgId - Organization ID
 * @param venueId - Venue ID
 * @param returnUrl - URL to redirect user after they're done
 * @param options - Optional parameters
 * @returns Portal session URL
 */
export async function createVenueBillingPortalSession(
  orgId: string,
  venueId: string,
  returnUrl: string,
  /**
   * `flujo` (planes editables, B2 Task 7, §17): sin revisar. Sólo `PONER_TARJETA` con una versión del editor abre el portal en el
   * flujo de la tarjeta; cualquier otro valor, o sin versión del editor, el portal de hoy. Con `PONER_TARJETA` y la oferta ilegible,
   * 503 `PLAN_NOT_CONFIGURED` (fix round 1): el botón de la tarjeta nunca abre el portal genérico.
   */
  options: { skipOrgCheck?: boolean; flujo?: unknown } = {},
): Promise<string> {
  logger.info('Creating billing portal session', { venueId, returnUrl })

  // Get venue with Stripe customer ID
  const venue = await prisma.venue.findFirst({
    where: {
      id: venueId,
      ...(options.skipOrgCheck ? {} : { organizationId: orgId }),
    },
    select: {
      id: true,
      name: true,
      slug: true,
      stripeCustomerId: true,
      organizationId: true,
    },
  })

  if (!venue) {
    throw new NotFoundError(`Venue with ID ${venueId} not found`)
  }

  // Planes editables (B2, Task 7): se decide ANTES de crear nada (con la oferta ilegible, el 503 no deja un cliente nuevo a medias).
  const conFlujo = await pideElFlujoDeLaTarjeta(venueId, options.flujo)

  // If venue doesn't have Stripe customer, create one
  let stripeCustomerId = venue.stripeCustomerId
  if (!stripeCustomerId) {
    logger.info('🆕 Venue has no Stripe customer - creating one now', {
      venueId,
      venueName: venue.name,
      orgId: venue.organizationId,
    })

    // Get organization details
    const organization = await prisma.organization.findUnique({
      where: { id: venue.organizationId },
      select: {
        id: true,
        name: true,
        email: true,
      },
    })

    if (!organization) {
      throw new NotFoundError('Organization not found')
    }

    // Find an OWNER of this organization (via any venue in the org)
    const ownerStaffVenue = await prisma.staffVenue.findFirst({
      where: {
        role: 'OWNER',
        venue: {
          organizationId: organization.id,
        },
      },
      select: {
        staff: {
          select: {
            email: true,
            firstName: true,
            lastName: true,
          },
        },
      },
    })

    const ownerEmail = ownerStaffVenue?.staff.email || organization.email
    const ownerName = ownerStaffVenue ? `${ownerStaffVenue.staff.firstName} ${ownerStaffVenue.staff.lastName}` : organization.name

    // Create Stripe customer for this venue
    stripeCustomerId = await getOrCreateStripeCustomer(venueId, ownerEmail, ownerName, venue.name, venue.slug)

    // Update venue with new customer ID
    await prisma.venue.update({
      where: { id: venueId },
      data: { stripeCustomerId },
    })

    logger.info('✅ Stripe customer created and linked to venue', {
      venueId,
      stripeCustomerId,
    })
  }

  // Create portal session
  const portalUrl = conFlujo
    ? await createCustomerPortalSession(stripeCustomerId, returnUrl, { flujo: 'PONER_TARJETA' })
    : await createCustomerPortalSession(stripeCustomerId, returnUrl)

  logger.info('✅ Billing portal session created', {
    venueId,
    venueName: venue.name,
  })

  return portalUrl
}

/**
 * Planes editables (B2, Task 7): ¿se abre el portal en el flujo de la tarjeta? Sólo `PONER_TARJETA` con una versión del editor (la
 * prueba sin tarjeta sólo existe con ella); sin `flujo` no se lee nada. Si la oferta no se puede leer, decide el número del puntero
 * (`numeroDeLaVigente`, como `versionDeLaConversion`; Codex b2-code #8):
 * - en la v1 (dañada): el portal genérico de hoy, sin el flujo (B1 descartaba el campo: nada cambia con el editor apagado);
 * - en una versión del editor, sin número válido o si ni el puntero se puede leer: el 503 de «plan no configurado» de las compras
 *   (fix round 1, como `tarjeta-de-la-prueba`): el botón de la tarjeta de una prueba sin tarjeta nunca abre el portal genérico.
 */
async function pideElFlujoDeLaTarjeta(venueId: string, flujo: unknown): Promise<boolean> {
  if (flujo !== 'PONER_TARJETA') return false
  try {
    return (await versionQueCobra()) !== null
  } catch (error) {
    const motivo = error instanceof Error ? error.message : String(error)
    const numero = await numeroDeLaVigente().catch(() => null)
    if (numero === 1) {
      logger.warn('billing-portal: no se pudo leer la v1 de la oferta; se abre el portal de hoy, sin el flujo de la tarjeta', {
        venueId,
        error: motivo,
      })
      return false
    }
    logger.warn('billing-portal: no se pudo leer la oferta; el botón de la tarjeta no abre el portal', {
      venueId,
      numero,
      error: motivo,
    })
    throw new AppError(MENSAJE_PLAN_NO_CONFIGURADO, 503, true, 'PLAN_NOT_CONFIGURED')
  }
}

/**
 * Create a Stripe Checkout Session (mode: 'subscription') so a venue can
 * self-serve subscribe to a base plan (Pro o Premium) via Stripe's hosted checkout.
 * Ensures a Stripe customer exists (reusing the billing-portal create flow),
 * resolves the tier price for the requested interval, and short-circuits if the
 * venue already has ANY active base plan (Pro or Premium) — a fresh checkout would
 * create a duplicate base subscription. Tier upgrades/downgrades with proration are
 * a separate future flow (contact support).
 *
 * @param orgId - Organization ID
 * @param venueId - Venue ID
 * @param interval - Billing interval ('monthly' | 'annual')
 * @param tier - Base-plan tier to subscribe to ('PRO' | 'PREMIUM')
 * @param options - Optional parameters
 * @returns Hosted Stripe Checkout URL to redirect the browser to
 */
export async function createVenuePlanCheckoutSession(
  orgId: string,
  venueId: string,
  interval: 'monthly' | 'annual',
  tier: 'PRO' | 'PREMIUM',
  /**
   * `primerCobroAnunciado` (D3): la fecha que el DASHBOARD mostró con «hoy $0». Si ya no se puede diferir, o la prueba
   * cambió de fecha (el SUPERADMIN la acortó), 409 en vez de abrir un pago distinto de lo anunciado.
   *
   * Planes editables (B2, Task 7): `quoteToken` es el comprobante de «Tu plan» (`GET /plan` → `cotizacion`) y `acceptanceId` la
   * aceptación de la demo (Task 8). Sin revisar: sin versión del editor no se leen; con ella el comprobante es obligatorio y
   * sustituye a `primerCobroAnunciado` (su `trialEndsAt` es la fecha anunciada).
   */
  options: { skipOrgCheck?: boolean; primerCobroAnunciado?: string; quoteToken?: unknown; acceptanceId?: unknown } = {},
): Promise<string> {
  const tierCode = tier === 'PREMIUM' ? 'PLAN_PREMIUM' : 'PLAN_PRO'
  logger.info('Creating plan checkout session', { venueId, interval, tier })

  // Get venue with Stripe customer ID
  const venue = await prisma.venue.findFirst({
    where: {
      id: venueId,
      ...(options.skipOrgCheck ? {} : { organizationId: orgId }),
    },
    select: {
      id: true,
      name: true,
      slug: true,
      stripeCustomerId: true,
      organizationId: true,
      status: true,
    },
  })

  if (!venue) {
    throw new NotFoundError(`Venue with ID ${venueId} not found`)
  }
  // Una sucursal cerrada no contrata un plan: quedaría pagando una suscripción que no puede usar (Codex r5 de hz:82a72277:D2).
  if (venue.status === VenueStatus.CLOSED) {
    throw new BadRequestError('La sucursal está cerrada: no se puede contratar un plan para ella.')
  }

  // If venue doesn't have Stripe customer, create one (same flow as billing-portal).
  let stripeCustomerId = venue.stripeCustomerId
  if (!stripeCustomerId) {
    logger.info('🆕 Venue has no Stripe customer - creating one now', {
      venueId,
      venueName: venue.name,
      orgId: venue.organizationId,
    })

    // Get organization details
    const organization = await prisma.organization.findUnique({
      where: { id: venue.organizationId },
      select: {
        id: true,
        name: true,
        email: true,
      },
    })

    if (!organization) {
      throw new NotFoundError('Organization not found')
    }

    // Find an OWNER of this organization (via any venue in the org)
    const ownerStaffVenue = await prisma.staffVenue.findFirst({
      where: {
        role: 'OWNER',
        venue: {
          organizationId: organization.id,
        },
      },
      select: {
        staff: {
          select: {
            email: true,
            firstName: true,
            lastName: true,
          },
        },
      },
    })

    const ownerEmail = ownerStaffVenue?.staff.email || organization.email
    const ownerName = ownerStaffVenue ? `${ownerStaffVenue.staff.firstName} ${ownerStaffVenue.staff.lastName}` : organization.name

    // Create Stripe customer for this venue
    stripeCustomerId = await getOrCreateStripeCustomer(venueId, ownerEmail, ownerName, venue.name, venue.slug)

    // Update venue with new customer ID
    await prisma.venue.update({
      where: { id: venueId },
      data: { stripeCustomerId },
    })

    logger.info('✅ Stripe customer created and linked to venue', {
      venueId,
      stripeCustomerId,
    })
  }

  // Build success/cancel return URLs pointing at the dashboard billing subscriptions page.
  const FRONTEND_URL = process.env.FRONTEND_URL || 'https://dashboard.avoqado.io'
  const billingBase = `${FRONTEND_URL}/venues/${venue.slug}/settings/billing/subscriptions`

  // 🔴 V5-A (diseño v5.1): la sesión se abre DENTRO de la regla común de compra. Sustituye a los guardas locales de
  // antes, que miraban el ACCESO (un plan suspendido que Stripe sigue cobrando no contaba) y no impedían dos pestañas:
  // ahora se expiran las compras abiertas y se lee lo que el negocio tiene vivo en Stripe.
  const cliente = stripeCustomerId

  // Planes editables (B2, Task 7): con una versión del editor la compra cita el comprobante de «Tu plan». Sin ella, lo de hoy, literal
  // (el comprobante y la aceptación que lleguen ni se leen).
  const vigente = await versionQueCobra()
  if (vigente) {
    // Task 8: con `acceptanceId`, la compra que se aceptó al convertir la demo (con SU versión). Sin él, ANTES del comprobante (ruling
    // P8: el reintento de «Tu plan» depende de este orden), el 409 de una aceptación viva que todavía no se usa.
    if (options.acceptanceId !== undefined && options.acceptanceId !== null) {
      return checkoutDeLaAceptacion({
        venue,
        customerId: cliente,
        vigente,
        tier,
        interval,
        billingBase,
        acceptanceId: options.acceptanceId,
      })
    }
    const aceptacionYaRevisada = await exigirSinAceptacionPendiente(venueId, cliente)
    return checkoutConLaOferta({
      venue,
      customerId: cliente,
      vigente,
      tier,
      interval,
      billingBase,
      quoteToken: options.quoteToken,
      aceptacionYaRevisada,
    })
  }
  // El precio de Stripe se lee UNA vez; si no es el que el dashboard muestra, NO se abre sesión (nada se cobra).
  // 🔴 Codex B0 #3: ANTES de la regla común. La regla vence las compras abiertas del cliente antes de crear: si este 409
  // saliera dentro, el enlace de pago válido de otra pestaña quedaba vencido y el cliente sin uno nuevo. La sesión se abre
  // con este mismo priceId; dentro no se vuelve a leer.
  // Codex b2-code #1: este carril no cita comprobante. Si la relectura del precio ya ve una versión del editor (se publicó después de
  // la compuerta de arriba), 409 OFFER_CHANGED sin abrir sesión: nunca se cobra la versión nueva sin su comprobante.
  const { priceId, unitAmount } = await resolverPrecioDelPlan(tierCode, interval, { soloSinVersionDelEditor: true })
  const esperado = STANDARD_PLAN_GROSS_CENTS[tier][interval]
  if (unitAmount !== esperado) {
    logger.error('🚨 plan-checkout: el precio de Stripe no coincide con las constantes — NO se abre la sesión', {
      venueId,
      tierCode,
      interval,
      esperado,
      stripe: unitAmount,
    })
    throw new ConflictError('El precio del plan cambió. Recarga la página para ver el precio vigente.', 'PLAN_PRICE_MISMATCH', {
      esperado,
      stripe: unitAmount,
    })
  }
  // Planes editables (B1, Task 8): mientras Stripe muestre otro nombre del que publicó la oferta, 503 PLAN_RENAME_PENDING. También
  // ANTES de la regla común, por la misma razón que el precio: dentro vencería la sesión abierta de otra pestaña. Sin versiones o con
  // sólo la v1 no lee Stripe.
  await exigirNombreDelPlanAlDia(tier)
  const checkoutUrl = await autorizarObligacionNueva(venueId, cliente, { tipo: 'PLAN', tier }, async () => {
    // D3: dentro de la regla común (bajo su candado). Con una prueba regalada del MISMO plan, el primer cobro es el fin de
    // la prueba; la fecha la decide el servidor, nunca el cliente.
    const filas = await prisma.venueFeature.findMany({
      where: { venueId, feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } },
      select: {
        id: true,
        active: true,
        endDate: true,
        suspendedAt: true,
        stripeSubscriptionId: true,
        updatedAt: true,
        feature: { select: { code: true } },
      },
      take: PAID_PLAN_TIER_CODES.length,
    })
    const fila = elegirFilaDelPlan(filas)
    const trialEnd = finDePruebaDiferible(fila, tierCode, Date.now(), MARGEN_CHECKOUT_MS) ?? undefined
    // D3 full-testing WARN 1: con una prueba regalada de OTRO plan, la razón no es el tiempo sino el plan.
    const pruebaDeOtroPlan =
      !!fila && fila.active && !fila.suspendedAt && !fila.stripeSubscriptionId && !!fila.endDate && fila.feature.code !== tierCode
    if (options.primerCobroAnunciado && !trialEnd && pruebaDeOtroPlan) {
      throw new ConflictError(
        'Durante tu prueba sólo puedes quedarte con tu plan actual. Para cambiar de plan, escríbenos a hola@avoqado.io. Hoy no se te cobró nada.',
        'COBRO_DIFERIDO_CADUCO',
      )
    }
    if (options.primerCobroAnunciado && !trialEnd) {
      throw new ConflictError(
        'A tu prueba le quedan menos de 2 días: podrás contratar tu plan en cuanto termine. Hoy no se te cobró nada.',
        'COBRO_DIFERIDO_CADUCO',
      )
    }
    if (options.primerCobroAnunciado && trialEnd && trialEnd.toISOString() !== options.primerCobroAnunciado) {
      throw new ConflictError(
        'La fecha de tu prueba cambió: revisa el día del primer cobro y vuelve a intentarlo. Hoy no se te cobró nada.',
        'COBRO_DIFERIDO_CADUCO',
      )
    }
    return createPlanCheckoutSession({
      venueId,
      customerId: cliente,
      priceId,
      interval,
      tierCode,
      successUrl: `${billingBase}?checkout=success${trialEnd ? '&sinCobroHoy=1' : ''}`,
      cancelUrl: `${billingBase}?checkout=cancel`,
      venueName: venue.name,
      venueSlug: venue.slug,
      trialEnd,
      // Planes editables F2 (Task 9): sin cotización, entra con la vigente leída al abrir la sesión.
      planFeaturesVersion: await versionDeFuncionesVigente(),
    })
  })

  logger.info('✅ Plan checkout session created', {
    venueId,
    venueName: venue.name,
    interval,
    tierCode,
  })

  return checkoutUrl
}

/**
 * El checkout de «Tu plan» con una versión del editor (B2, Task 7). En este orden:
 *  1-3. el comprobante y la opción de la vigente (`revisarCompraDeTuPlan`; su rechazo se lanza);
 *  4. el precio de la versión en Stripe (activo y del bruto) y el nombre del plan, ANTES de la regla común: dentro vencería la
 *     sesión abierta de otra pestaña (Codex B0 #3);
 *  5. dentro de la regla común, con su `tx` y sólo la base: la aceptación de la demo que se guardó después del paso 0
 *     (`exigirSinAceptacionNueva`, Codex b2-code #3), la relectura de la vigente y de la fila (`exigirLaMismaCompra`) y la sesión
 *     con el priceId de la versión, su fin de prueba y la metadata que la cita.
 * Una prueba sin tarjeta viva del mismo plan la sigue negando la regla común (`PLAN_YA_CONTRATADO`).
 */
async function checkoutConLaOferta(args: {
  venue: { id: string; name: string; slug: string }
  customerId: string
  vigente: OfertaVigente
  tier: 'PRO' | 'PREMIUM'
  interval: 'monthly' | 'annual'
  billingBase: string
  quoteToken: unknown
  /** La aceptación viva que el paso 0 ya juzgó usada (o `null` si no había ninguna). */
  aceptacionYaRevisada: string | null
}): Promise<string> {
  const { venue, customerId, vigente, tier, interval, billingBase, quoteToken, aceptacionYaRevisada } = args
  const venueId = venue.id
  const tierCode = tier === 'PREMIUM' ? 'PLAN_PREMIUM' : 'PLAN_PRO'
  const n = vigente.number
  const { opcion, trialEnd } = revisarCompraDeTuPlan({
    vigente,
    venueId,
    tier,
    interval,
    quoteToken,
    fila: await leerFilaDelPlan(venueId),
    ahora: new Date(),
  })
  await exigirPrecioDeStripe(opcion.priceId, opcion.precioCents, {
    venueId,
    tierCode,
    interval,
    versionId: vigente.versionId,
    number: n,
  })
  await exigirNombreDelPlanAlDia(tier)
  const checkoutUrl = await autorizarObligacionNueva(
    venueId,
    customerId,
    { tipo: 'PLAN', tier },
    async tx => {
      // Como en el paso 0 (ruling P8), la aceptación va antes que la versión.
      await exigirSinAceptacionNueva(tx, venueId, aceptacionYaRevisada)
      await exigirLaMismaCompra(tx, { venueId, tier, interval, versionNumber: n, trialEnd })
      return createPlanCheckoutSession({
        venueId,
        customerId,
        priceId: opcion.priceId,
        interval,
        tierCode,
        successUrl: `${billingBase}?checkout=success${trialEnd ? '&sinCobroHoy=1' : ''}`,
        cancelUrl: `${billingBase}?checkout=cancel`,
        venueName: venue.name,
        venueSlug: venue.slug,
        trialEnd,
        // B4 Task 2: la descripción de la suscripción en Stripe lleva el nombre de la versión citada.
        planDisplayName: planDeLaOferta(vigente.definition, tier).displayName,
        // Task 9: entra con la versión que cotizó (la del comprobante); nunca se relee la vigente (Codex r3 #1).
        planFeaturesVersion: n,
        extraMetadata: { planOfferVersion: String(n), planOfferPrecioDe: String(n) },
      })
    },
    { versionDelPlan: n },
  )

  logger.info('✅ Plan checkout session created', { venueId, venueName: venue.name, interval, tierCode, offerVersion: n })
  return checkoutUrl
}

/**
 * El checkout de la aceptación de la demo (B2, Task 8, §11 N2), con una versión del editor:
 *  - la aceptación de ESTE negocio y viva (`expiresAt > ahora`), o 409 `OFFER_CHANGED` reason `VERSION` (con el número de la vigente);
 *    otro plan o periodicidad → `QUOTE_MISMATCH`;
 *  - su comprobante se verifica con `validadoAt`, la hora con la que se validó al convertir (b2-r2 #8: nunca nace inservible);
 *  - la versión es la ACEPTADA (`ofertaPorNumero`), aunque ya no sea la vigente ni venda ningún plan, y con ella corren los pasos 2-5
 *    de «Tu plan» (sin la relectura del número vigente): sus rechazos citan su número (ruling P3);
 *  - la sesión (y su suscripción) llevan `planAcceptanceId`: así `aceptacionSinUsar` la reconoce como usada (b2-r9 #5).
 * Si ya se pagó, la regla común responde `PLAN_YA_CONTRATADO`.
 */
async function checkoutDeLaAceptacion(args: {
  venue: { id: string; name: string; slug: string }
  customerId: string
  vigente: OfertaVigente
  tier: 'PRO' | 'PREMIUM'
  interval: 'monthly' | 'annual'
  billingBase: string
  acceptanceId: unknown
}): Promise<string> {
  const { venue, customerId, vigente, tier, interval, billingBase, acceptanceId } = args
  const venueId = venue.id
  const tierCode = tier === 'PREMIUM' ? 'PLAN_PREMIUM' : 'PLAN_PRO'
  const ahora = new Date()
  const aceptacion =
    typeof acceptanceId === 'string'
      ? await prisma.planAcceptance.findFirst({
          where: { id: acceptanceId, venueId, expiresAt: { gt: ahora } },
          include: { offerVersion: { select: { number: true } } },
        })
      : null
  const aceptada = aceptacion?.offerVersion.number ?? null
  if (!aceptacion || aceptada === null) throw ofertaCambio('VERSION', vigente.number)
  if (aceptacion.tier !== tier || aceptacion.interval !== interval) throw ofertaCambio('QUOTE_MISMATCH', aceptada)
  const comprobante = verificarCotizacion(aceptacion.quoteToken, `venue:${venueId}`, aceptacion.validadoAt)
  // Lo guardó la conversión después de revisarlo: sólo un dato roto llega aquí.
  if (comprobante.versionNumber !== aceptada || comprobante.tier !== tier || comprobante.interval !== interval) {
    throw ofertaCambio('VERSION', aceptada)
  }
  const version = await ofertaPorNumero(comprobante.versionNumber)
  const n = version.number
  const { opcion, trialEnd } = revisarLaOpcion({ version, comprobante, fila: await leerFilaDelPlan(venueId), tier, interval, ahora })
  await exigirPrecioDeStripe(opcion.priceId, opcion.precioCents, {
    venueId,
    tierCode,
    interval,
    versionId: version.versionId,
    number: n,
    acceptanceId: aceptacion.id,
  })
  await exigirNombreDelPlanAlDia(tier)
  const checkoutUrl = await autorizarObligacionNueva(
    venueId,
    customerId,
    { tipo: 'PLAN', tier },
    async tx => {
      await exigirLaMismaOpcion(tx, { version, venueId, tier, interval, trialEnd })
      return createPlanCheckoutSession({
        venueId,
        customerId,
        priceId: opcion.priceId,
        interval,
        tierCode,
        successUrl: `${billingBase}?checkout=success${trialEnd ? '&sinCobroHoy=1' : ''}`,
        cancelUrl: `${billingBase}?checkout=cancel`,
        venueName: venue.name,
        venueSlug: venue.slug,
        trialEnd,
        // B4 Task 2: la descripción de la suscripción en Stripe lleva el nombre de la versión aceptada.
        planDisplayName: planDeLaOferta(version.definition, tier).displayName,
        // Task 9: entra con la versión ACEPTADA, aunque ya se haya publicado otra (Codex r3 #1).
        planFeaturesVersion: n,
        extraMetadata: { planOfferVersion: String(n), planOfferPrecioDe: String(n), planAcceptanceId: aceptacion.id },
      })
    },
    { versionDelPlan: n },
  )

  logger.info('✅ Plan checkout session created', {
    venueId,
    venueName: venue.name,
    interval,
    tierCode,
    offerVersion: n,
    acceptanceId: aceptacion.id,
  })
  return checkoutUrl
}

/**
 * Sin `acceptanceId` (B2, Task 8, b2-r7 #4): si el negocio tiene una aceptación de la demo viva que todavía no se usó
 * (`aceptacionSinUsar`), 409 `PLAN_ACCEPTANCE_REQUIRED` con lo necesario para retomarla (la conversión confirmó y su respuesta se
 * perdió). La lectura de Stripe sólo existe con una aceptación viva, y es de compra (sin el tope de las lecturas informativas). Si no
 * se puede saber si ya se usó, se trata como sin usar (b2-r9 #5): al retomarla, si ya se pagó, la regla común responde
 * `PLAN_YA_CONTRATADO`.
 *
 * Devuelve el id de la aceptación viva que juzgó ya usada (o `null` si no había ninguna): la relectura dentro del candado
 * (`exigirSinAceptacionNueva`) no la vuelve a frenar.
 */
async function exigirSinAceptacionPendiente(venueId: string, customerId: string): Promise<string | null> {
  const ahora = new Date()
  const viva = await prisma.planAcceptance.findFirst({
    where: { venueId, expiresAt: { gt: ahora } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, tier: true, interval: true },
  })
  if (!viva) return null
  let pendiente: { id: string; tier: string; interval: string } | null
  try {
    const { planState, suscripcion } = await getPlanStateYSuscripcion(venueId)
    pendiente = await aceptacionSinUsar(venueId, planState, suscripcion, customerId, ahora, {})
  } catch (error) {
    logger.warn('plan-checkout: no se pudo saber si la aceptación de la demo ya se usó; se trata como sin usar', {
      venueId,
      acceptanceId: viva.id,
      error: error instanceof Error ? error.message : String(error),
    })
    pendiente = viva
  }
  if (!pendiente) return viva.id
  throw aceptacionRequerida(pendiente)
}

/** 409 `PLAN_ACCEPTANCE_REQUIRED`, con lo necesario para retomar la aceptación de la demo. */
function aceptacionRequerida(a: { id: string; tier: string; interval: string }): ConflictError {
  return new ConflictError(
    'Termina la contratación que empezaste al convertir tu negocio, o espera 30 minutos.',
    'PLAN_ACCEPTANCE_REQUIRED',
    { acceptanceId: a.id, tier: a.tier, interval: a.interval },
  )
}

/**
 * Codex b2-code #3: dentro del candado del checkout de «Tu plan» (paso 5, con su `tx`), la aceptación de la demo viva que se guardó
 * DESPUÉS del paso 0 (la conversión terminó a media petición). Sólo la base, sin Stripe: si hay una y no es la que el paso 0 ya
 * juzgó usada, el mismo 409 `PLAN_ACCEPTANCE_REQUIRED`. Residuo aceptado: la conversión no toma este candado, así que lo que guarde
 * entre esta lectura y la sesión de Stripe pasa; nadie paga otro precio del que vio y la regla común impide un segundo plan.
 */
async function exigirSinAceptacionNueva(tx: Prisma.TransactionClient, venueId: string, aceptacionYaRevisada: string | null): Promise<void> {
  const viva = await tx.planAcceptance.findFirst({
    where: { venueId, expiresAt: { gt: new Date() } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, tier: true, interval: true },
  })
  if (!viva || viva.id === aceptacionYaRevisada) return
  throw aceptacionRequerida(viva)
}

/**
 * List payment methods for a venue
 *
 * @param orgId - Organization ID
 * @param venueId - Venue ID
 * @param options - Optional parameters
 * @returns Array of payment methods; `cobroDelPlan` dice si con ella se cobra el plan (`tarjetasDelPlan`)
 */
export async function listVenuePaymentMethods(
  orgId: string,
  venueId: string,
  options: { skipOrgCheck?: boolean; puedeElegirPredeterminada?: () => Promise<boolean> } = {},
) {
  const venue = await prisma.venue.findFirst({
    where: {
      id: venueId,
      ...(options.skipOrgCheck ? {} : { organizationId: orgId }),
    },
    select: {
      id: true,
      stripeCustomerId: true,
      stripePaymentMethodId: true,
      conContratosNuevos: true,
    },
  })

  if (!venue) {
    throw new NotFoundError(`Venue with ID ${venueId} not found`)
  }

  if (!venue.stripeCustomerId) {
    // No customer yet - return empty array
    return []
  }

  // En paralelo y con tope: la lista no espera más ni se cae por este dato (hz:126035cb:D13).
  let delPlan = tarjetasDelPlan(venueId, venue.conContratosNuevos)
  const paymentMethods = await listPaymentMethods(venue.stripeCustomerId)

  // Auto-set first payment method as default if none is set. Sólo si quien la abre puede ADMINISTRAR tarjetas en esta sucursal: ver
  // la lista no puede cambiar qué tarjeta se cobra (Codex r2 de hz:82a72277:D2). Sin la pregunta, no escribe.
  if (paymentMethods.length > 0 && !venue.stripePaymentMethodId && (await options.puedeElegirPredeterminada?.())) {
    const firstPaymentMethod = paymentMethods[0]
    logger.info('🔄 Auto-setting first payment method as default', {
      venueId,
      paymentMethodId: firstPaymentMethod.id,
    })

    // Set as default in Stripe
    await setDefaultPaymentMethod(venue.stripeCustomerId, firstPaymentMethod.id)

    // Update venue record
    await prisma.venue.update({
      where: { id: venueId },
      data: { stripePaymentMethodId: firstPaymentMethod.id },
    })

    logger.info('✅ First payment method auto-set as default', {
      venueId,
      paymentMethodId: firstPaymentMethod.id,
    })

    // Acaba de cambiar la predeterminada, la que cobra un plan sin tarjeta propia: lo leído antes ya no vale.
    delPlan = tarjetasDelPlan(venueId, venue.conContratosNuevos)
  }

  // `null` = con ésa no se cobra el plan; sin el campo = no se sabe, y la pantalla no afirma nada.
  const cobros = await delPlan
  return cobros ? paymentMethods.map(pm => ({ ...pm, cobroDelPlan: cobros.get(pm.id) ?? null })) : paymentMethods
}

/**
 * Detach a payment method from a venue
 *
 * @param orgId - Organization ID
 * @param venueId - Venue ID
 * @param paymentMethodId - Stripe payment method ID
 * @param options - Optional parameters
 */
export async function detachVenuePaymentMethod(
  orgId: string,
  venueId: string,
  paymentMethodId: string,
  options: { skipOrgCheck?: boolean; staffId?: string } = {},
) {
  const venue = await prisma.venue.findFirst({
    where: {
      id: venueId,
      ...(options.skipOrgCheck ? {} : { organizationId: orgId }),
    },
    select: {
      id: true,
      stripeCustomerId: true,
      conContratosNuevos: true,
    },
  })

  if (!venue) {
    throw new NotFoundError(`Venue with ID ${venueId} not found`)
  }

  if (!venue.stripeCustomerId) {
    throw new BadRequestError('Venue does not have Stripe customer configured')
  }

  const tarjeta = await detachPaymentMethod(venue.stripeCustomerId, paymentMethodId)
  // hz:b3728f6e:D1: si un cobro falla después, la dueña sabe quién la borró y cuál era.
  await logAction({
    staffId: options.staffId,
    venueId,
    action: 'TARJETA_ELIMINADA',
    entity: 'Venue',
    entityId: venueId,
    data: { tarjeta, stripePaymentMethodId: paymentMethodId },
  })
  logger.info('✅ Payment method detached from venue', { venueId, paymentMethodId })

  // `Venue.stripePaymentMethodId` se queda a propósito: vacío, la lista pondría sola otra como predeterminada y el plan se cobraría a una
  // tarjeta que nadie eligió (hz:126035cb:D16; workspace, docs/audit/2026-12-23-tarjeta-borrada-plan/promesa.md).
  if (!venue.conContratosNuevos || !options.staffId) return
  // Ya está borrada: si esto falla, el día del cobro lo descubre y le avisa a la dueña, como antes.
  await quitarSiYaNoHayConQueCobrar(venueId, options.staffId, venue.stripeCustomerId).catch(error =>
    logger.warn('Métodos de pago: la tarjeta se borró, pero no se pudo quitar el cobro que la esperaba', {
      venueId,
      paymentMethodId,
      error: error instanceof Error ? error.message : String(error),
    }),
  )
}

/**
 * Set default payment method for a venue
 *
 * @param orgId - Organization ID
 * @param venueId - Venue ID
 * @param paymentMethodId - Stripe payment method ID
 * @param options - Optional parameters
 */
export async function setVenueDefaultPaymentMethod(
  orgId: string,
  venueId: string,
  paymentMethodId: string,
  options: { skipOrgCheck?: boolean; staffId?: string } = {},
) {
  const venue = await prisma.venue.findFirst({
    where: {
      id: venueId,
      ...(options.skipOrgCheck ? {} : { organizationId: orgId }),
    },
    select: {
      id: true,
      stripeCustomerId: true,
      conContratosNuevos: true,
    },
  })

  if (!venue) {
    throw new NotFoundError(`Venue with ID ${venueId} not found`)
  }

  if (!venue.stripeCustomerId) {
    throw new BadRequestError('Venue does not have Stripe customer configured')
  }

  await setDefaultPaymentMethod(venue.stripeCustomerId, paymentMethodId)
  // La suscripción de su plan, el de hoy o uno nuevo (con `planId`), pasa a cobrarse con ella. Las funciones sueltas y las campañas (sin
  // `planId`) conservan la tarjeta que se eligió para cada una.
  const plan = await prisma.venueFeature.findMany({
    where: { venueId, stripeSubscriptionId: { not: null }, feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } },
    select: { stripeSubscriptionId: true },
    take: PAID_PLAN_TIER_CODES.length,
  })
  const nuevos = venue.conContratosNuevos
    ? await prisma.hybridContract.findMany({
        where: { venueId, planId: { not: null }, endedAt: null },
        select: { stripeSubscriptionId: true },
        orderBy: { id: 'desc' },
        take: 20,
      })
    : []
  const stripeSubscriptionIds: string[] = []
  for (const id of new Set([...plan, ...nuevos].map(p => p.stripeSubscriptionId!)))
    if (await cobrarConLaPredeterminada(id)) stripeSubscriptionIds.push(id)

  // Update venue record with the default payment method ID
  await prisma.venue.update({
    where: { id: venueId },
    data: { stripePaymentMethodId: paymentMethodId },
  })

  // B4 P6: ante un cargo reclamado, quién la cambió, cuándo y qué se cobra con ella desde entonces.
  await logAction({
    staffId: options.staffId,
    venueId,
    action: 'TARJETA_PREDETERMINADA_CAMBIADA',
    entity: 'Venue',
    entityId: venueId,
    data: { stripePaymentMethodId: paymentMethodId, stripeSubscriptionIds },
  })

  logger.info('✅ Default payment method set for venue', { venueId, paymentMethodId })
}

/**
 * Create SetupIntent for a venue (to collect payment method)
 *
 * @param orgId - Organization ID
 * @param venueId - Venue ID
 * @param options - Optional parameters
 * @returns SetupIntent client secret
 */
export async function createVenueSetupIntent(orgId: string, venueId: string, options: { skipOrgCheck?: boolean } = {}) {
  const venue = await prisma.venue.findFirst({
    where: {
      id: venueId,
      ...(options.skipOrgCheck ? {} : { organizationId: orgId }),
    },
    select: {
      id: true,
      name: true,
      slug: true,
      stripeCustomerId: true,
      organizationId: true,
    },
  })

  if (!venue) {
    throw new NotFoundError(`Venue with ID ${venueId} not found`)
  }

  // If venue doesn't have Stripe customer, create one
  let stripeCustomerId = venue.stripeCustomerId
  if (!stripeCustomerId) {
    logger.info('🆕 Venue has no Stripe customer - creating one now', {
      venueId,
      venueName: venue.name,
      orgId: venue.organizationId,
    })

    // Get organization details
    const organization = await prisma.organization.findUnique({
      where: { id: venue.organizationId },
      select: { id: true, name: true, email: true },
    })

    if (!organization) {
      throw new NotFoundError(`Organization with ID ${venue.organizationId} not found`)
    }

    // Find an OWNER of this organization
    const ownerStaffVenue = await prisma.staffVenue.findFirst({
      where: {
        role: 'OWNER',
        venue: { organizationId: organization.id },
      },
      select: {
        staff: {
          select: { email: true, firstName: true, lastName: true },
        },
      },
    })

    const ownerEmail = ownerStaffVenue?.staff.email || organization.email
    const ownerName = ownerStaffVenue ? `${ownerStaffVenue.staff.firstName} ${ownerStaffVenue.staff.lastName}` : organization.name

    // Create Stripe customer for venue
    stripeCustomerId = await getOrCreateStripeCustomer(venueId, ownerEmail, ownerName, venue.name, venue.slug)

    // Update venue with new customer ID
    await prisma.venue.update({
      where: { id: venueId },
      data: { stripeCustomerId },
    })

    logger.info('✅ Stripe customer created and linked to venue', { venueId, stripeCustomerId })
  }

  // Create SetupIntent
  const clientSecret = await createTrialSetupIntent(stripeCustomerId)
  logger.info('✅ SetupIntent created for venue', { venueId, stripeCustomerId })

  return clientSecret
}
