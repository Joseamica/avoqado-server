/**
 * «Duplicar tienda» contra Postgres real (diseño docs/superpowers/specs/2026-11-04-duplicar-tienda-design.md).
 * Corre en la nube con su base propia, como el CI:
 *   cd Avoqado && AVQ_TREE=<worktree> ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects integration \
 *     --testPathPattern "venueDuplication.service" --ci
 */
import { randomUUID } from 'crypto'
import cuid from 'cuid'
import prisma from '@/utils/prismaClient'
import * as notificationService from '@/services/dashboard/notification.service'
import { getVenueBaseTier } from '@/services/access/basePlan.service'
import { getVenueSeatCap } from '@/services/access/seatCap.service'
import { getVenueSeatStatus } from '@/services/dashboard/seatReconciliation.service'
import { generateSlug } from '@/utils/slugify'
import { duplicateVenue, getVenueDuplicationOptions } from '@/services/organization-dashboard/venueDuplication.service'
import { aTiempo, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'
import { listaExacta } from '@tests/__helpers__/listaExacta'

const tag = `dup${randomUUID().slice(0, 8)}`
const ORG_A = cuid()
const ORG_B = cuid()
const ORG_C = cuid() // módulo apagado
const DIA = 24 * 60 * 60 * 1000

// Columnas de Venue que se copian (diseño, «Cambios tras Codex r1», punto 3). Si la modelo es un almacén, `operationalRole` y
// `salesEnabled` no: la nueva nace STORE y vende (hz:ddfcd1d0:D5).
const COLUMNAS = [
  'type',
  'currency',
  'timezone',
  'language',
  'country',
  'status',
  'active',
  'kycStatus',
  'operationalRole',
  'posStatus',
  'salesEnabled',
  'whatsappContactMode',
  'feeType',
  'feeValue',
  'planTier',
  'seatCapExempt',
] as const

const s: Record<string, string> = {} // staff
let modeloId = ''
let modeloCId = ''
let venueBId = ''
let merchantId = ''
let permisoAdminId = ''
let featureId = ''
const hibridos: { campaign: string; publication: string; purchase: string; contract: string }[] = []
let n = 0

const plano = (x: unknown) => JSON.parse(JSON.stringify(x))
const LLAVES_DE_REGISTRO = new Set(['id', 'venueId', 'createdAt', 'updatedAt', 'enabledAt'])
const sinLlaves = (fila: Record<string, unknown>, fuera: string[] = []) =>
  plano(Object.fromEntries(Object.entries(fila).filter(([k]) => !LLAVES_DE_REGISTRO.has(k) && !fuera.includes(k))))
const direccion = {
  address: 'Av. Siempre Viva 742',
  city: 'Querétaro',
  state: 'Querétaro',
  zipCode: '76000',
  latitude: 20.5888,
  longitude: -100.3899,
}
const entrada = (extra: Partial<Parameters<typeof duplicateVenue>[0]> = {}) => ({
  orgId: ORG_A,
  actorStaffId: s.owner,
  idempotencyKey: randomUUID(),
  templateVenueId: modeloId,
  name: `TIENDA NUEVA (${9000 + ++n})`,
  address: direccion,
  supervisorStaffId: s.supervisor,
  ...extra,
})
const tiendasDe = (organizationId: string) => prisma.venue.count({ where: { organizationId } })

async function staff(clave: string, organizationId?: string, role: 'OWNER' | 'ADMIN' | 'MEMBER' = 'MEMBER', isActive = true) {
  s[clave] = (await prisma.staff.create({ data: { email: `${tag}-${clave}@example.test`, firstName: clave, lastName: tag } })).id
  if (organizationId) await prisma.staffOrganization.create({ data: { staffId: s[clave], organizationId, role, isActive } })
}

async function tienda(organizationId: string, name: string, data: Record<string, unknown> = {}) {
  return (await prisma.venue.create({ data: { organizationId, name, slug: `${tag}-${++n}`, status: 'ACTIVE', ...data } })).id
}

/** Contrato híbrido sin `endedAt`, como en tests/integration/staffPay/acceso.feature.test.ts. */
async function contratoVigente(venueId: string, cancelAt: Date | null = null) {
  const key = `${tag}h${++n}`
  const terms = {
    currency: 'MXN',
    interval: 'MONTHLY',
    price: 999,
    taxIncluded: true,
    promotionCycles: null,
    renewal: { kind: 'SAME_PRICE' },
  }
  const definition = { schemaVersion: 1, kind: 'PLAN', planTier: 'PRO', terms }
  const campaign = await prisma.hybridCampaign.create({
    data: {
      code: key,
      slug: key,
      name: key,
      draftDefinition: definition,
      startsAt: new Date(),
      endsAt: new Date(Date.now() + DIA),
      capacity: 5,
      audience: 'ALL',
      createdById: s.owner,
    },
  })
  const publication = await prisma.hybridOfferPublication.create({
    data: {
      campaignId: campaign.id,
      version: 1,
      name: key,
      definition,
      definitionHash: 'b'.repeat(64),
      includedFeatureCodes: [],
      createdById: s.owner,
    },
  })
  const purchase = await prisma.hybridPurchase.create({
    data: {
      venueId,
      quotedById: s.owner,
      quote: { schemaVersion: 1, lines: [] },
      quoteHash: key,
      quoteExpiresAt: new Date(Date.now() + 300000),
      status: 'COMPLETED',
      stripeCustomerId: `cus_${key}`,
      stripeSubscriptionId: `sub_${key}`,
      initialInvoiceId: `in_${key}`,
    },
  })
  const contract = await prisma.hybridContract.create({
    data: {
      venueId,
      purchaseId: purchase.id,
      publicationId: publication.id,
      stripeSubscriptionId: `sub_${key}`,
      stripeItemId: `si_${key}`,
      featureCodes: [],
      planTier: 'PRO',
      startsAt: new Date(Date.now() - DIA),
      paidThrough: new Date(Date.now() + 10 * DIA),
      cancelAt,
    },
  })
  hibridos.push({ campaign: campaign.id, publication: publication.id, purchase: purchase.id, contract: contract.id })
}

beforeAll(async () => {
  for (const [id, sufijo] of [
    [ORG_A, 'A'],
    [ORG_B, 'B'],
    [ORG_C, 'C'],
  ])
    await prisma.organization.create({
      data: { id, name: `${tag} ${sufijo}`, email: `${tag}-${sufijo}@example.test`, phone: '5500000000' },
    })

  await staff('owner', ORG_A, 'OWNER')
  await staff('admin', ORG_A, 'ADMIN')
  await staff('adminSinOrg') // ADMIN de la tienda sin StaffOrganization: no se copia
  await staff('manager', ORG_A)
  await staff('waiter', ORG_A)
  await staff('supervisor', ORG_A)
  await staff('supInactivo', ORG_A, 'MEMBER', false)
  await staff('supApagado', ORG_A) // StaffOrganization activo, pero Staff.active=false
  await prisma.staff.update({ where: { id: s.supApagado }, data: { active: false } })
  await staff('supOtraOrg', ORG_B)
  await staff('superadmin')
  await staff('ownerC', ORG_C, 'OWNER')
  await staff('owner2', ORG_A, 'OWNER') // OWNER de la organización sin fila en la modelo

  const dup = await prisma.module.upsert({
    where: { code: 'VENUE_DUPLICATION' },
    update: {},
    create: { code: 'VENUE_DUPLICATION', name: 'Duplicar tiendas', scope: 'ORGANIZATION_ONLY', defaultConfig: {} },
  })
  await prisma.organizationModule.create({ data: { organizationId: ORG_A, moduleId: dup.id, enabled: true, enabledBy: s.owner } })
  const serial = await prisma.module.upsert({
    where: { code: 'SERIALIZED_INVENTORY' },
    update: {},
    create: { code: 'SERIALIZED_INVENTORY', name: 'Inventario serializado', defaultConfig: {} },
  })

  const angelpay = await prisma.paymentProvider.upsert({
    where: { code: 'ANGELPAY' },
    update: {},
    create: { code: 'ANGELPAY', name: 'AngelPay', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
  })
  merchantId = (
    await prisma.merchantAccount.create({ data: { providerId: angelpay.id, externalMerchantId: `${tag}-m`, credentialsEncrypted: {} } })
  ).id

  modeloId = await tienda(ORG_A, 'BAE MISION SAN PEDRO (3952)', {
    type: 'OTHER',
    currency: 'MXN',
    timezone: 'America/Mexico_City',
    language: 'es',
    country: 'MX',
    active: true,
    kycStatus: 'VERIFIED',
    operationalRole: 'STORE',
    posStatus: 'NOT_INTEGRATED',
    salesEnabled: true,
    whatsappContactMode: 'DISABLED',
    feeType: 'PERCENTAGE',
    feeValue: 0.03,
    planTier: null,
    seatCapExempt: true,
    // Lo que NO se copia:
    address: 'Calle modelo 1',
    city: 'San Luis Potosí',
    latitude: 22.1,
    longitude: -100.9,
    phone: '4440000000',
    googleBusinessProfileConnected: true,
    googlePlaceId: `place-${tag}`,
    googleAccessToken: 'tok-acceso',
    googleRefreshToken: 'tok-refresco',
    stripeCustomerId: `cus_${tag}`,
    pendingSeatReconciliation: { pendiente: true },
  })
  await prisma.venueSettings.create({
    data: {
      venueId: modeloId,
      requirePinLogin: false,
      trackPromoterLocation: true,
      promoterLocationStartHour: 9,
      tipSuggestions: [10, 15],
      hiddenSidebarItems: ['/menu'],
      googleReviewLink: 'https://search.google.com/local/writereview?placeid=modelo',
    },
  })
  await prisma.venueModule.create({
    data: { venueId: modeloId, moduleId: serial.id, config: { labels: { item: 'SIM' }, enablePortabilidad: true }, enabledBy: s.owner },
  })
  await prisma.venuePaymentConfig.create({
    data: { venueId: modeloId, primaryAccountId: merchantId, routingRules: { factura: 'primary' } },
  })
  await prisma.venuePricingStructure.create({
    data: {
      venueId: modeloId,
      accountType: 'PRIMARY',
      debitRate: 0.03,
      creditRate: 0.03,
      amexRate: 0.035,
      internationalRate: 0.033,
      fixedFeePerTransaction: 3,
      effectiveFrom: new Date('2026-01-01T00:00:00Z'),
    },
  })
  for (const [role, displayName] of [
    ['OWNER', 'Propietario'],
    ['MANAGER', 'Supervisor'],
    ['WAITER', 'Promotor'],
  ] as const)
    await prisma.venueRoleConfig.create({ data: { venueId: modeloId, role, displayName } })
  await prisma.venueRolePermission.create({
    data: { venueId: modeloId, role: 'WAITER', ...listaExacta('WAITER', ['orders:read']), modifiedBy: s.owner },
  })
  // Un puesto en LISTA EXACTA (hz:e255fb63:D3, Codex f1-r4 #7): la lista y su fecha son distintas de las columnas viejas, así se
  // nota si la copia las pierde (perder la fecha devolvería el puesto al cálculo viejo).
  await prisma.venueRolePermission.create({
    data: {
      venueId: modeloId,
      role: 'MANAGER',
      permissions: ['menu:read'],
      // El nombre viejo de la cortesía de la terminal no se copia (4d-1, Codex 4d código r5 #2).
      exactPermissions: ['orders:read', 'menu:update', 'tpv-orders:comp'],
      exactSince: new Date('2026-12-02T00:00:00Z'),
      modifiedBy: s.owner,
    },
  })
  permisoAdminId = (
    await prisma.permissionSet.create({
      data: { venueId: modeloId, name: 'Back office', permissions: ['reports:read', 'staff:read', 'tpv-orders:comp'], createdBy: s.owner },
    })
  ).id
  await prisma.staffVenue.createMany({
    data: [
      { staffId: s.owner, venueId: modeloId, role: 'OWNER' },
      { staffId: s.admin, venueId: modeloId, role: 'ADMIN', permissionSetId: permisoAdminId },
      { staffId: s.adminSinOrg, venueId: modeloId, role: 'ADMIN' },
      { staffId: s.manager, venueId: modeloId, role: 'MANAGER' },
      { staffId: s.waiter, venueId: modeloId, role: 'WAITER', pin: '3952' },
    ],
  })
  featureId = (await prisma.feature.create({ data: { code: `${tag}-F`, name: tag, category: 'OPERATIONS', monthlyPrice: 0 } })).id
  await prisma.venueFeature.create({
    data: { venueId: modeloId, featureId, active: false, monthlyPrice: 0, stripeSubscriptionId: `sub_${tag}` }, // inactiva: no bloquea
  })
  const cat = await prisma.menuCategory.create({ data: { venueId: modeloId, name: 'SIMs', slug: `${tag}-cat` } })
  await prisma.product.create({ data: { venueId: modeloId, sku: `${tag}-sku`, name: 'SIM', categoryId: cat.id, price: 100 } })
  await prisma.terminal.create({ data: { venueId: modeloId, name: 'PAX', serialNumber: `AVQD-${tag}`, type: 'TPV_ANDROID' } })
  await prisma.order.create({ data: { venueId: modeloId, orderNumber: `${tag}-o`, subtotal: 100, taxAmount: 0, total: 100 } })

  // El supervisor es MANAGER en otra tienda de A (así sale en las opciones).
  const otraA = await tienda(ORG_A, 'BAE LOMAS (4120)')
  await prisma.staffVenue.create({ data: { staffId: s.supervisor, venueId: otraA, role: 'MANAGER' } })

  venueBId = await tienda(ORG_B, 'TIENDA DE B (7777)')
  await prisma.staffVenue.create({ data: { staffId: s.superadmin, venueId: venueBId, role: 'SUPERADMIN' } })

  modeloCId = await tienda(ORG_C, 'TIENDA DE C (1)')
})

let aviso: jest.SpyInstance
beforeEach(() => {
  aviso = jest.spyOn(notificationService, 'sendNotification').mockResolvedValue(null)
})
afterEach(() => jest.restoreAllMocks())

afterAll(async () => {
  const orgs = [ORG_A, ORG_B, ORG_C]
  const venues = (await prisma.venue.findMany({ where: { organizationId: { in: orgs } }, select: { id: true } })).map(v => v.id)
  // La compra COMPLETED es inmutable por trigger (`hybrid_purchase_immutable_quote`): se borra con los triggers
  // apagados sólo en esta transacción, como en tests/integration/staffPay/acceso.catchUp.test.ts.
  if (venues.length)
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`
      await tx.capabilityGrant.deleteMany({ where: { venueId: { in: venues } } })
      await tx.hybridContract.deleteMany({ where: { id: { in: hibridos.map(h => h.contract) } } })
      await tx.hybridPurchase.deleteMany({ where: { id: { in: hibridos.map(h => h.purchase) } } })
      await tx.hybridOfferPublication.deleteMany({ where: { id: { in: hibridos.map(h => h.publication) } } })
      await tx.hybridCampaign.deleteMany({ where: { id: { in: hibridos.map(h => h.campaign) } } })
    })
  if (venues.length) {
    await prisma.order.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.product.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.menuCategory.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.terminal.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.activityLog.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.venue.deleteMany({ where: { id: { in: venues } } })
  }
  await prisma.activityLog.deleteMany({ where: { organizationId: { in: orgs } } })
  if (featureId) await prisma.feature.deleteMany({ where: { id: featureId } })
  if (merchantId) await prisma.merchantAccount.deleteMany({ where: { id: merchantId } })
  const staffIds = Object.values(s)
  if (staffIds.length) await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
  await prisma.organization.deleteMany({ where: { id: { in: orgs } } })
  await prisma.$disconnect()
})

describe('duplicateVenue — qué copia', () => {
  let nueva = ''
  let llave = ''

  beforeAll(async () => {
    jest.spyOn(notificationService, 'sendNotification').mockResolvedValue(null)
    const input = entrada({ name: 'BAE VALENTIN AMADOR (2973)' })
    llave = input.idempotencyKey
    nueva = (await duplicateVenue(input)).venueId
    jest.restoreAllMocks()
  })

  it('copia la configuración: columnas permitidas, ajustes, módulo, cobro, tarifa, puestos y permisos', async () => {
    const [m, v] = await Promise.all([modeloId, nueva].map(id => prisma.venue.findUniqueOrThrow({ where: { id } })))
    expect(v.organizationId).toBe(ORG_A)
    expect(v.name).toBe('BAE VALENTIN AMADOR (2973)')
    expect(v.slug).not.toBe(m.slug)
    for (const c of COLUMNAS) expect([c, plano(v[c])]).toEqual([c, plano(m[c])])
    expect(v.status).toBe('ACTIVE')
    expect(v.active).toBe(true)
    expect({ address: v.address, city: v.city, state: v.state, zipCode: v.zipCode }).toEqual({
      address: direccion.address,
      city: direccion.city,
      state: direccion.state,
      zipCode: direccion.zipCode,
    })
    expect(Number(v.latitude)).toBeCloseTo(direccion.latitude, 6)
    expect(Number(v.longitude)).toBeCloseTo(direccion.longitude, 6)
    expect(v.phone).toBeNull() // fuera de la lista: nace en su default

    const settings = await Promise.all([modeloId, nueva].map(venueId => prisma.venueSettings.findUniqueOrThrow({ where: { venueId } })))
    // googleReviewLink es la liga de reseñas del lugar de la modelo: no se copia (abajo).
    expect(sinLlaves(settings[1], ['googleReviewLink'])).toEqual(sinLlaves(settings[0], ['googleReviewLink']))

    const modulos = await Promise.all([modeloId, nueva].map(venueId => prisma.venueModule.findMany({ where: { venueId } })))
    expect(modulos[1].map(f => sinLlaves(f))).toEqual(modulos[0].map(f => sinLlaves(f)))

    const pago = await prisma.venuePaymentConfig.findUniqueOrThrow({ where: { venueId: nueva } })
    expect(pago.primaryAccountId).toBe(merchantId)
    expect(sinLlaves(pago)).toEqual(sinLlaves(await prisma.venuePaymentConfig.findUniqueOrThrow({ where: { venueId: modeloId } })))

    const tarifas = await Promise.all([modeloId, nueva].map(venueId => prisma.venuePricingStructure.findMany({ where: { venueId } })))
    expect(tarifas[1].map(f => sinLlaves(f))).toEqual(tarifas[0].map(f => sinLlaves(f)))

    const orden = { orderBy: { role: 'asc' as const } }
    const puestos = await Promise.all([modeloId, nueva].map(venueId => prisma.venueRoleConfig.findMany({ where: { venueId }, ...orden })))
    expect(puestos[1]).toHaveLength(3)
    expect(puestos[1].map(f => sinLlaves(f))).toEqual(puestos[0].map(f => sinLlaves(f)))

    const permisos = await Promise.all(
      [modeloId, nueva].map(venueId => prisma.venueRolePermission.findMany({ where: { venueId }, ...orden })),
    )
    expect(permisos[1]).toHaveLength(2)
    const sinViejo = (f: (typeof permisos)[0][0]) => ({ ...f, exactPermissions: f.exactPermissions.filter(p => p !== 'tpv-orders:comp') })
    expect(permisos[1].map(f => sinLlaves(f))).toEqual(permisos[0].map(f => sinLlaves(sinViejo(f))))
    const exacta = permisos[1].find(f => f.role === 'MANAGER')
    expect(exacta).toMatchObject({ exactPermissions: ['orders:read', 'menu:update'], exactSince: new Date('2026-12-02T00:00:00Z') })
  })

  it('no copia conexiones, suscripciones ni comisiones', async () => {
    // Las llaves de Google salen del omit global (hz:b82ca1b7:D1): se piden a propósito para comprobar que no se copian.
    const v = await prisma.venue.findUniqueOrThrow({ where: { id: nueva }, omit: { googleAccessToken: false, googleRefreshToken: false } })
    expect(v).toMatchObject({
      googleBusinessProfileConnected: false,
      googlePlaceId: null,
      googleAccessToken: null,
      googleRefreshToken: null,
      stripeCustomerId: null,
      stripePaymentMethodId: null,
      pendingSeatReconciliation: null,
    })
    expect(await prisma.venueFeature.count({ where: { venueId: nueva } })).toBe(0)
    expect(await prisma.venueCommission.count({ where: { venueId: nueva } })).toBe(0)
    const ajustes = await prisma.venueSettings.findUniqueOrThrow({ where: { venueId: nueva }, select: { googleReviewLink: true } })
    expect(ajustes.googleReviewLink).toBeNull()
  })

  it('PermissionSet: el ADMIN copiado apunta a un clon propio de la tienda nueva', async () => {
    const fila = await prisma.staffVenue.findUniqueOrThrow({ where: { staffId_venueId: { staffId: s.admin, venueId: nueva } } })
    expect(fila.permissionSetId).not.toBeNull()
    expect(fila.permissionSetId).not.toBe(permisoAdminId)
    const [original, clon] = await Promise.all(
      [permisoAdminId, fila.permissionSetId!].map(id => prisma.permissionSet.findUniqueOrThrow({ where: { id } })),
    )
    expect(clon.venueId).toBe(nueva)
    expect({ name: clon.name, permissions: clon.permissions }).toEqual({ name: original.name, permissions: ['reports:read', 'staff:read'] })
  })

  it('gente: OWNER y ADMIN de la organización + el supervisor como MANAGER; nadie más', async () => {
    const filas = await prisma.staffVenue.findMany({ where: { venueId: nueva }, select: { staffId: true, role: true, active: true } })
    expect(filas.map(f => [f.staffId, f.role, f.active]).sort()).toEqual(
      [
        [s.owner, 'OWNER', true],
        [s.admin, 'ADMIN', true],
        [s.supervisor, 'MANAGER', true],
      ].sort(),
    )
  })

  it('quien la crea siendo OWNER de la organización, sin fila en la modelo, queda OWNER de la tienda nueva', async () => {
    jest.spyOn(notificationService, 'sendNotification').mockResolvedValue(null)
    const { venueId } = await duplicateVenue(entrada({ actorStaffId: s.owner2 }))
    jest.restoreAllMocks()
    const fila = await prisma.staffVenue.findFirst({ where: { venueId, staffId: s.owner2 }, select: { role: true, active: true } })
    expect(fila).toEqual({ role: 'OWNER', active: true })
  })

  it('un superadmin que la crea sin ser de la organización no entra a la tienda nueva', async () => {
    jest.spyOn(notificationService, 'sendNotification').mockResolvedValue(null)
    const { venueId } = await duplicateVenue(entrada({ actorStaffId: s.superadmin }))
    jest.restoreAllMocks()
    expect(await prisma.staffVenue.count({ where: { venueId, staffId: s.superadmin } })).toBe(0)
  })

  it('no copia operación: productos, terminales ni órdenes', async () => {
    expect(await prisma.product.count({ where: { venueId: nueva } })).toBe(0)
    expect(await prisma.terminal.count({ where: { venueId: nueva } })).toBe(0)
    expect(await prisma.order.count({ where: { venueId: nueva } })).toBe(0)
  })

  it('bitácora: VENUE_DUPLICATED con modelo, organización, llave y actor', async () => {
    const log = await prisma.activityLog.findFirstOrThrow({ where: { action: 'VENUE_DUPLICATED', entityId: nueva } })
    expect(log).toMatchObject({ staffId: s.owner, venueId: nueva, organizationId: ORG_A, entity: 'Venue' })
    expect(log.data).toMatchObject({ templateVenueId: modeloId, organizationId: ORG_A, idempotencyKey: llave })
  })
})

describe('duplicateVenue — un almacén de modelo (hz:ddfcd1d0:D5)', () => {
  it('🔴 la tienda nueva nace STORE y vende, aunque la modelo sea un almacén sin ventas', async () => {
    const almacen = await tienda(ORG_A, `ALMACEN ${tag}`, { active: true, operationalRole: 'CEDIS', salesEnabled: false })
    jest.spyOn(notificationService, 'sendNotification').mockResolvedValue(null)
    const { venueId } = await duplicateVenue(entrada({ templateVenueId: almacen }))
    jest.restoreAllMocks()

    const v = await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { operationalRole: true, salesEnabled: true } })
    expect(v).toEqual({ operationalRole: 'STORE', salesEnabled: true })
  })

  it('una modelo HYBRID con las ventas apagadas se copia tal cual (sólo el almacén se convierte en tienda)', async () => {
    const hibrida = await tienda(ORG_A, `HIBRIDA ${tag}`, { active: true, operationalRole: 'HYBRID', salesEnabled: false })
    jest.spyOn(notificationService, 'sendNotification').mockResolvedValue(null)
    const { venueId } = await duplicateVenue(entrada({ templateVenueId: hibrida }))
    jest.restoreAllMocks()

    const v = await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { operationalRole: true, salesEnabled: true } })
    expect(v).toEqual({ operationalRole: 'HYBRID', salesEnabled: false })
  })
})

describe('duplicateVenue — mismo plan que la modelo', () => {
  it.each([true, false])('seatCapExempt=%s: mismo tier y mismo tope de usuarios', async exento => {
    const modelo = await tienda(ORG_A, `PLAN ${exento} (${8000 + ++n})`, { seatCapExempt: exento, planTier: null })
    const { venueId } = await duplicateVenue(entrada({ templateVenueId: modelo }))
    expect(await getVenueBaseTier(venueId)).toEqual(await getVenueBaseTier(modelo))
    expect(await getVenueSeatCap(venueId)).toEqual(await getVenueSeatCap(modelo))
    expect(await getVenueSeatCap(venueId)).toEqual(exento ? null : 2)
  })

  // Planes libres (B4): el `planTier` de una modelo con la marca es el reflejo de un contrato que se queda con ella.
  it.each([
    { conContratosNuevos: true, esperado: 'GRATIS' },
    { conContratosNuevos: false, esperado: 'PREMIUM' },
  ])('modelo en Premium con la marca de contratos nuevos=$conContratosNuevos: la copia nace en $esperado y sin la marca', async o => {
    const modelo = await tienda(ORG_A, `MARCA (${6000 + ++n})`, { planTier: 'PREMIUM', conContratosNuevos: o.conContratosNuevos })
    const { venueId } = await duplicateVenue(entrada({ templateVenueId: modelo }))
    const copia = await prisma.venue.findUniqueOrThrow({
      where: { id: venueId },
      select: { planTier: true, conContratosNuevos: true },
    })
    expect(copia).toEqual({ planTier: o.esperado, conContratosNuevos: false })
  })
})

describe('duplicateVenue — tope de usuarios del plan (hz:fcd47470:D1)', () => {
  const equipo = async (venueId: string) =>
    Object.fromEntries(
      (
        await prisma.staffVenue.findMany({
          where: { venueId },
          select: { staffId: true, role: true, active: true, deactivatedBySeatCap: true, pin: true, endDate: true },
        })
      ).map(f => [f.staffId, f]),
    )
  /** Una modelo en Gratis (tope 2) con dos ADMIN: uno entró hace poco y el otro nunca. */
  async function modeloGratis() {
    const id = await tienda(ORG_A, `GRATIS (${7000 + ++n})`, { seatCapExempt: false })
    const reciente = `reciente${n}`
    const nunca = `nunca${n}`
    await staff(reciente, ORG_A, 'ADMIN')
    await staff(nunca, ORG_A, 'ADMIN')
    await prisma.staff.update({ where: { id: s[reciente] }, data: { lastLoginAt: new Date() } })
    await prisma.staffVenue.createMany({
      data: [
        { staffId: s[nunca], venueId: id, role: 'ADMIN', pin: '7001' },
        { staffId: s[reciente], venueId: id, role: 'ADMIN', pin: '7002' },
      ],
    })
    return { id, reciente: s[reciente], nunca: s[nunca] }
  }

  it('🔴 dueña + supervisor + 2 administradores en Gratis: entran la dueña y el supervisor; los demás quedan apagados, con su PIN', async () => {
    const modelo = await modeloGratis()
    const input = entrada({ templateVenueId: modelo.id })
    const hecha = await duplicateVenue(input)
    const e = await equipo(hecha.venueId)
    expect(e[s.owner]).toMatchObject({ role: 'OWNER', active: true, deactivatedBySeatCap: false })
    expect(e[s.supervisor]).toMatchObject({ role: 'MANAGER', active: true, deactivatedBySeatCap: false })
    expect(e[modelo.reciente]).toMatchObject({ role: 'ADMIN', active: false, deactivatedBySeatCap: true, pin: '7002' })
    expect(e[modelo.nunca]).toMatchObject({ role: 'ADMIN', active: false, deactivatedBySeatCap: true, pin: '7001' })
    expect(e[modelo.nunca].endDate).toBeInstanceOf(Date)
    expect(hecha.seatCapSuspended).toBe(2)
    // La dueña los ve en «Volver a activarlas».
    expect((await getVenueSeatStatus(hecha.venueId)).suspendedByCap.total).toBe(2)
    const bitacora = await prisma.activityLog.findFirstOrThrow({ where: { action: 'VENUE_DUPLICATED', entityId: hecha.venueId } })
    expect(bitacora.data).toMatchObject({ seatCapSuspended: 2 })
    // La misma llave dice lo mismo, aunque mientras tanto ya haya vuelto alguien (Codex r1a #2).
    await prisma.staffVenue.updateMany({
      where: { venueId: hecha.venueId, staffId: modelo.nunca },
      data: { active: true, deactivatedBySeatCap: false },
    })
    expect(await duplicateVenue(input)).toEqual(hecha)
  })

  it('🔴 tres dueñas: quien la crea y el supervisor entran; nunca más activos que el tope (Codex r1a #1)', async () => {
    const modelo = await modeloGratis()
    for (const k of ['duenaB', 'duenaC']) {
      const clave = `${k}${n}`
      await staff(clave, ORG_A, 'ADMIN')
      await prisma.staffVenue.create({ data: { staffId: s[clave], venueId: modelo.id, role: 'OWNER' } })
    }
    const { venueId, seatCapSuspended } = await duplicateVenue(entrada({ templateVenueId: modelo.id }))
    const activos = Object.values(await equipo(venueId)).filter(f => f.active)
    expect(activos.map(f => f.staffId).sort()).toEqual([s.owner, s.supervisor].sort())
    expect(seatCapSuspended).toBe(4)
  })

  it('sin dueña en la tienda nueva (la crea un superadmin): el supervisor y el administrador que entró más recientemente', async () => {
    const modelo = await modeloGratis()
    const { venueId, seatCapSuspended } = await duplicateVenue(entrada({ templateVenueId: modelo.id, actorStaffId: s.superadmin }))
    const e = await equipo(venueId)
    expect(e[s.supervisor].active).toBe(true)
    expect(e[modelo.reciente].active).toBe(true)
    expect(e[modelo.nunca].active).toBe(false)
    expect(seatCapSuspended).toBe(1)
  })

  it('exenta: entran todos', async () => {
    const modelo = await modeloGratis()
    await prisma.venue.update({ where: { id: modelo.id }, data: { seatCapExempt: true } })
    const { venueId, seatCapSuspended } = await duplicateVenue(entrada({ templateVenueId: modelo.id }))
    expect(Object.values(await equipo(venueId)).map(f => f.active)).toEqual([true, true, true, true])
    expect(seatCapSuspended).toBe(0)
  })
})

describe('duplicateVenue — rechazos (ninguno crea tienda)', () => {
  async function rechaza(input: ReturnType<typeof entrada>, esperado: Record<string, unknown>, org = ORG_A) {
    const antes = await tiendasDe(org)
    await expect(duplicateVenue(input)).rejects.toMatchObject(esperado)
    expect(await tiendasDe(org)).toBe(antes)
  }

  it('modelo con una VenueFeature activa → TEMPLATE_HAS_PAID_PLAN', async () => {
    const modelo = await tienda(ORG_A, `CON PLAN (${8000 + ++n})`)
    await prisma.venueFeature.create({ data: { venueId: modelo, featureId, active: true, monthlyPrice: 0 } })
    await rechaza(entrada({ templateVenueId: modelo }), {
      code: 'TEMPLATE_HAS_PAID_PLAN',
      message: 'Esta tienda tiene un plan contratado; para duplicarla habla con Avoqado',
    })
  })

  it('modelo con un HybridContract vigente → TEMPLATE_HAS_PAID_PLAN', async () => {
    const modelo = await tienda(ORG_A, `CON CONTRATO (${8000 + ++n})`)
    await contratoVigente(modelo)
    await rechaza(entrada({ templateVenueId: modelo }), { code: 'TEMPLATE_HAS_PAID_PLAN' })
  })

  it('modelo con un HybridContract sin endedAt aunque su cancelAt ya pasó → TEMPLATE_HAS_PAID_PLAN', async () => {
    const modelo = await tienda(ORG_A, `CONTRATO CANCELADO (${8000 + ++n})`)
    await contratoVigente(modelo, new Date(Date.now() - DIA))
    await rechaza(entrada({ templateVenueId: modelo }), { code: 'TEMPLATE_HAS_PAID_PLAN' })
  })

  it('modelo con un CapabilityGrant vivo (sin contrato) → TEMPLATE_HAS_PAID_PLAN', async () => {
    const modelo = await tienda(ORG_A, `CON CONCESION (${8000 + ++n})`)
    await prisma.capabilityGrant.create({
      data: {
        venueId: modelo,
        featureCode: 'SERVICE_PAY',
        sourceId: `${tag}-grant`,
        startsAt: new Date(Date.now() - 60_000),
        endsAt: new Date(Date.now() + DIA),
      },
    })
    await rechaza(entrada({ templateVenueId: modelo }), { code: 'TEMPLATE_HAS_PAID_PLAN' })
  })

  it.each([{ status: 'SUSPENDED' }, { status: 'TRIAL' }, { status: 'LIVE_DEMO' }, { status: 'ACTIVE', active: false }])(
    'modelo no activa %o → TEMPLATE_NOT_ACTIVE',
    async estado => {
      const modelo = await tienda(ORG_A, `NO ACTIVA (${8000 + ++n})`, estado)
      await rechaza(entrada({ templateVenueId: modelo }), {
        code: 'TEMPLATE_NOT_ACTIVE',
        message: 'Esa tienda ya no está activa; elige otra',
      })
    },
  )

  it('falla la bitácora → error y la tienda no queda', async () => {
    // El tx real, salvo `activityLog.create`, que truena.
    const atado = (o: any, k: PropertyKey) => (typeof o[k] === 'function' ? o[k].bind(o) : o[k])
    const original = prisma.$transaction.bind(prisma)
    jest.spyOn(prisma, '$transaction').mockImplementationOnce(((fn: (tx: any) => Promise<unknown>, opciones?: unknown) =>
      original(
        (tx: any) =>
          fn(
            new Proxy(tx, {
              get: (t, k) =>
                k === 'activityLog'
                  ? new Proxy(t.activityLog, {
                      get: (d, m) => (m === 'create' ? () => Promise.reject(new Error('bitácora caída')) : atado(d, m)),
                    })
                  : atado(t, k),
            }),
          ),
        opciones as any,
      )) as any)
    const input = entrada()
    await rechaza(input, { message: 'bitácora caída' })
    expect(await prisma.venue.count({ where: { organizationId: ORG_A, name: input.name } })).toBe(0)
  })

  it('módulo apagado → module_disabled', async () => {
    await rechaza(
      entrada({ orgId: ORG_C, actorStaffId: s.ownerC, templateVenueId: modeloCId }),
      { code: 'module_disabled', statusCode: 403 },
      ORG_C,
    )
  })

  it('modelo de otra organización → NotFound', async () => {
    await rechaza(entrada({ templateVenueId: venueBId }), { statusCode: 404 })
    expect(await tiendasDe(ORG_B)).toBe(1)
  })

  it.each(['supOtraOrg', 'supInactivo', 'supApagado', 'waiter'])('supervisor %s → SUPERVISOR_NOT_IN_ORG', async clave => {
    await rechaza(entrada({ supervisorStaffId: s[clave] }), { code: 'SUPERVISOR_NOT_IN_ORG', statusCode: 400 })
  })

  it('número repetido → VENUE_NAME_TAKEN', async () => {
    await rechaza(entrada({ name: 'BAE X (3952)' }), { code: 'VENUE_NAME_TAKEN', message: 'Ya hay una tienda con el número 3952' })
  })

  it('mismo nombre sin número → «Ya hay una tienda con ese nombre»', async () => {
    await tienda(ORG_A, 'TIENDA SIN NUMERO')
    await rechaza(entrada({ name: '  tienda   sin número ' }), { code: 'VENUE_NAME_TAKEN', message: 'Ya hay una tienda con ese nombre' })
  })
})

describe('duplicateVenue — entradas que no mandan', () => {
  it('address.timezone: la tienda nueva la usa; sin ella hereda la de la modelo', async () => {
    const con = await duplicateVenue(entrada({ address: { ...direccion, timezone: 'America/Tijuana' } }))
    const sin = await duplicateVenue(entrada())
    const [c, sn] = await Promise.all([con.venueId, sin.venueId].map(id => prisma.venue.findUniqueOrThrow({ where: { id } })))
    expect(c.timezone).toBe('America/Tijuana')
    expect(sn.timezone).toBe('America/Mexico_City')
  })

  it('llaves de más en address no llegan a la tienda nueva (plan, tarifa, Stripe)', async () => {
    const extra = { ...direccion, planTier: 'PREMIUM', seatCapExempt: false, feeValue: 0.5, stripeCustomerId: `cus_extra_${tag}` }
    const { venueId } = await duplicateVenue(entrada({ address: extra as any }))
    const [m, v] = await Promise.all([modeloId, venueId].map(id => prisma.venue.findUniqueOrThrow({ where: { id } })))
    expect(plano({ planTier: v.planTier, seatCapExempt: v.seatCapExempt, feeValue: v.feeValue })).toEqual(
      plano({ planTier: m.planTier, seatCapExempt: m.seatCapExempt, feeValue: m.feeValue }),
    )
    expect(v.stripeCustomerId).toBeNull()
  })

  it('el slug ya lo tiene una tienda de OTRA organización → crea con otro slug, sin 500', async () => {
    const name = `SLUG TOMADO (${8000 + ++n})`
    const ajena = await prisma.venue.create({ data: { organizationId: ORG_C, name: 'ajena', slug: generateSlug(name) } })
    const { venueId, slug } = await duplicateVenue(entrada({ name }))
    expect(slug).not.toBe(ajena.slug)
    expect(slug.startsWith(ajena.slug)).toBe(true)
    expect((await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })).organizationId).toBe(ORG_A)
    expect((await prisma.venue.findUniqueOrThrow({ where: { id: ajena.id } })).organizationId).toBe(ORG_C)
  })
})

describe('duplicateVenue — reintentos', () => {
  it('doble envío en paralelo con la misma llave → una sola tienda, mismo venueId', async () => {
    const input = entrada()
    const antes = await tiendasDe(ORG_A)
    const [a, b] = await Promise.allSettled([duplicateVenue(input), duplicateVenue(input)])
    expect(a.status).toBe('fulfilled')
    expect(b.status).toBe('fulfilled')
    if (a.status !== 'fulfilled' || b.status !== 'fulfilled') return
    expect(b.value.venueId).toBe(a.value.venueId)
    expect(await tiendasDe(ORG_A)).toBe(antes + 1)
    expect(aviso.mock.calls.filter(c => c[0].recipientId === s.superadmin)).toHaveLength(1) // el reintento no avisa otra vez
  })

  it('reintento tras renombrar → la misma tienda', async () => {
    const input = entrada()
    const primera = await duplicateVenue(input)
    await prisma.venue.update({ where: { id: primera.venueId }, data: { name: `RENOMBRADA (${8000 + ++n})` } })
    const antes = await tiendasDe(ORG_A)
    const segunda = await duplicateVenue(input)
    expect(segunda.venueId).toBe(primera.venueId)
    expect(await tiendasDe(ORG_A)).toBe(antes)
  })

  it('llave distinta, mismo nombre → VENUE_NAME_TAKEN', async () => {
    const input = entrada()
    await duplicateVenue(input)
    await expect(duplicateVenue({ ...input, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: 'VENUE_NAME_TAKEN' })
  })
})

describe('duplicateVenue — aviso a superadmins', () => {
  it('ALERT por IN_APP y EMAIL, una vez por superadmin', async () => {
    const input = entrada()
    const { venueId, name } = await duplicateVenue(input)
    const mios = aviso.mock.calls.filter(c => c[0].recipientId === s.superadmin)
    expect(mios).toHaveLength(1)
    expect(mios[0][0]).toMatchObject({
      type: 'ALERT',
      channels: ['IN_APP', 'EMAIL'],
      title: 'Tienda nueva por duplicado',
      message: `owner ${tag} creó ${name} copiando BAE MISION SAN PEDRO (3952)`,
      entityId: venueId,
    })
  })

  it('un aviso que falla no revierte la tienda', async () => {
    aviso.mockRejectedValue(new Error('correo caído'))
    const { venueId } = await duplicateVenue(entrada())
    expect(await prisma.venue.count({ where: { id: venueId } })).toBe(1)
  })
})

describe('getVenueDuplicationOptions', () => {
  it('módulo apagado → nada', async () => {
    expect(await getVenueDuplicationOptions(ORG_C)).toEqual({ enabled: false, templates: [], supervisors: [] })
  })

  it('tiendas ACTIVE ordenadas y supervisores MANAGER con StaffOrganization activo', async () => {
    const opciones = await getVenueDuplicationOptions(ORG_A)
    expect(opciones.enabled).toBe(true)
    const nombres = opciones.templates.map(t => t.name)
    // Orden por nombre (el de Postgres): «BAE LOMAS» antes que «BAE MISION».
    expect(nombres.indexOf('BAE LOMAS (4120)')).toBeGreaterThanOrEqual(0)
    expect(nombres.indexOf('BAE LOMAS (4120)')).toBeLessThan(nombres.indexOf('BAE MISION SAN PEDRO (3952)'))
    expect(nombres.some(x => x.startsWith('NO ACTIVA'))).toBe(false)
    expect(opciones.templates.every(t => !!t.id)).toBe(true)
    const supIds = opciones.supervisors.map(x => x.staffId)
    expect(supIds).toContain(s.supervisor)
    expect(supIds).toContain(s.manager)
    expect(supIds).not.toContain(s.supInactivo)
    expect(supIds).not.toContain(s.supOtraOrg)
    expect(supIds).not.toContain(s.waiter)
  })
})

// «Permisos como Square», fase 3 (hz:e255fb63:D3): el corte en un solo paso. Si el script de la lista exacta corre mientras se
// duplica una tienda, la copia espera su candado de tabla y lee los permisos de la modelo YA convertidos; nunca deja en la tienda
// nueva una fila heredada vieja después de que el script decidió que no quedaba ninguna.
describe('duplicateVenue — con el script de la lista exacta corriendo a la vez', () => {
  it('🔴 espera al script y copia la fila de la modelo ya convertida a lista exacta', async () => {
    jest.spyOn(notificationService, 'sendNotification').mockResolvedValue(null)
    const waiter = { venueId_role: { venueId: modeloId, role: 'WAITER' as const } }
    // Desde la fase 3c la modelo ya es lista exacta (la base no acepta heredadas): el «script» la reescribe con otra lista y otra
    // fecha, y la copia debe traer las de DESPUÉS del candado.
    const sembrada = await prisma.venueRolePermission.findUniqueOrThrow({ where: waiter })
    let soltar: () => void = () => undefined
    const puedeSoltar = new Promise<void>(r => (soltar = r))
    let avisar: (pid: number) => void = () => undefined
    const pidScript = new Promise<number>(r => (avisar = r))
    const script = prisma.$transaction(
      async tx => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '10s'`
        await tx.$executeRaw`LOCK TABLE "VenueRolePermission" IN EXCLUSIVE MODE`
        await tx.venueRolePermission.update({
          where: waiter,
          data: { exactPermissions: ['orders:read', 'orders:create'], exactSince: new Date('2026-12-04T00:00:00Z') },
        })
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
        avisar(Number(pid))
        await aTiempo(puedeSoltar, 20_000, 'nadie soltó al script')
      },
      { timeout: 30_000 },
    )
    // Atada desde que nace: si el pid nunca llega y la prueba sale antes de esperarla, su rechazo no queda sin manejar.
    script.catch(() => undefined)
    let duplicada: ReturnType<typeof duplicateVenue> | undefined
    try {
      const pid = await aTiempo(pidScript, 10_000, 'el script no tomó la tabla')
      duplicada = duplicateVenue(entrada())
      duplicada.catch(() => undefined)
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /LOCK TABLE/i })).not.toBeNull()
    } finally {
      soltar()
    }
    try {
      await aTiempo(script, 10_000, 'el script no terminó')
      const { venueId } = await aTiempo(duplicada!, 15_000, 'la duplicación no terminó')
      const copia = await prisma.venueRolePermission.findUniqueOrThrow({ where: { venueId_role: { venueId, role: 'WAITER' } } })
      expect(copia).toMatchObject({
        permissions: ['orders:read'],
        exactPermissions: ['orders:read', 'orders:create'],
        exactSince: new Date('2026-12-04T00:00:00Z'),
      })
    } finally {
      // La modelo vuelve a la lista que se sembró (por si alguna prueba la lee después).
      await prisma.venueRolePermission.update({
        where: waiter,
        data: { exactPermissions: sembrada.exactPermissions, exactSince: sembrada.exactSince },
      })
      jest.restoreAllMocks()
    }
  })
})

// hz:4f44541a:D9 (Codex r2, #2): la dueña desactiva al supervisor en «Usuarios» mientras SOPORTE duplica una tienda con él. La
// duplicación lo validaba sin candado y lo copiaba prendido a la tienda nueva después de la baja: apagado en sus tiendas y prendido
// en la nueva, un resultado que no sale de ningún orden (baja antes: se rechaza; duplicación antes: la baja apaga también la nueva).
describe('duplicateVenue — con «Desactivar» de la dueña a la vez (hz:4f44541a:D9)', () => {
  it('🔴 espera la baja del supervisor y lo rechaza: no le deja una ficha prendida en la tienda nueva', async () => {
    jest.spyOn(notificationService, 'sendNotification').mockResolvedValue(null)
    const antes = await tiendasDe(ORG_A)
    const prendidas = await prisma.staffVenue.findMany({
      where: { staffId: s.supervisor, active: true, venue: { organizationId: ORG_A } },
      select: { id: true },
      take: 50,
    })
    let soltar: () => void = () => undefined
    const puedeSoltar = new Promise<void>(r => (soltar = r))
    let avisar: (pid: number) => void = () => undefined
    const pidBaja = new Promise<number>(r => (avisar = r))
    // Lo mismo que hace «Desactivar»: toma las fichas de la persona en la organización y las apaga; aquí se queda sin commit.
    const baja = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`
          SELECT sv.id FROM "StaffVenue" sv JOIN "Venue" v ON v.id = sv."venueId"
          WHERE sv."staffId" = ${s.supervisor} AND v."organizationId" = ${ORG_A} ORDER BY sv.id FOR UPDATE OF sv`
        await tx.staffVenue.updateMany({ where: { id: { in: prendidas.map(f => f.id) } }, data: { active: false } })
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
        avisar(Number(pid))
        await aTiempo(puedeSoltar, 20_000, 'nadie soltó la baja')
      },
      { timeout: 30_000 },
    )
    baja.catch(() => undefined)
    let duplicada: ReturnType<typeof duplicateVenue> | undefined
    try {
      const pid = await aTiempo(pidBaja, 10_000, 'la baja no tomó las fichas')
      duplicada = duplicateVenue(entrada())
      duplicada.catch(() => undefined)
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /FOR SHARE/i })).not.toBeNull()
    } finally {
      soltar()
    }
    try {
      await aTiempo(baja, 10_000, 'la baja no terminó')
      await expect(aTiempo(duplicada!, 15_000, 'la duplicación no terminó')).rejects.toMatchObject({
        code: 'SUPERVISOR_NOT_IN_ORG',
        statusCode: 400,
      })
      expect(await tiendasDe(ORG_A)).toBe(antes)
    } finally {
      await prisma.staffVenue.updateMany({ where: { id: { in: prendidas.map(f => f.id) } }, data: { active: true } })
      jest.restoreAllMocks()
    }
  })
})

// hz:4f44541a:D9 (Codex r3, #1): SOPORTE saca al supervisor de la organización mientras la dueña duplica una tienda con él.
// «Removido de organización» apaga la membresía, lee la lista de tiendas y luego apaga sus fichas en ESAS tiendas; la duplicación
// validaba al supervisor sin esperar a la membresía y la tienda nueva quedaba fuera de esa lista: ficha prendida de quien ya salió.
describe('duplicateVenue — con «Removido de organización» de SOPORTE a la vez (hz:4f44541a:D9)', () => {
  it('🔴 si sacan a quien la crea (dueña sin ficha en la modelo), espera y no le da ficha OWNER en la tienda nueva (Codex r4)', async () => {
    jest.spyOn(notificationService, 'sendNotification').mockResolvedValue(null)
    const prendidas = await prisma.staffVenue.findMany({
      where: { staffId: s.owner2, active: true, venue: { organizationId: ORG_A } },
      select: { id: true },
      take: 50,
    })
    let soltar: () => void = () => undefined
    const puedeSoltar = new Promise<void>(r => (soltar = r))
    let avisar: (pid: number) => void = () => undefined
    const pidBaja = new Promise<number>(r => (avisar = r))
    const baja = prisma.$transaction(
      async tx => {
        await tx.staffOrganization.update({
          where: { staffId_organizationId: { staffId: s.owner2, organizationId: ORG_A } },
          data: { isActive: false, leftAt: new Date() },
        })
        const tiendas = await tx.venue.findMany({ where: { organizationId: ORG_A }, select: { id: true }, take: 500 })
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
        avisar(Number(pid))
        await aTiempo(puedeSoltar, 20_000, 'nadie soltó la baja')
        await tx.staffVenue.updateMany({
          where: { staffId: s.owner2, venueId: { in: tiendas.map(t => t.id) }, active: true },
          data: { active: false },
        })
      },
      { timeout: 30_000 },
    )
    baja.catch(() => undefined)
    let duplicada: ReturnType<typeof duplicateVenue> | undefined
    try {
      const pid = await aTiempo(pidBaja, 10_000, 'la baja no tomó la membresía')
      duplicada = duplicateVenue(entrada({ actorStaffId: s.owner2 }))
      duplicada.catch(() => undefined)
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /StaffOrganization/i })).not.toBeNull()
    } finally {
      soltar()
    }
    try {
      await aTiempo(baja, 10_000, 'la baja no terminó')
      const { venueId } = await aTiempo(duplicada!, 15_000, 'la duplicación no terminó')
      expect(await prisma.staffVenue.count({ where: { staffId: s.owner2, venueId } })).toBe(0)
      expect(await prisma.staffVenue.count({ where: { staffId: s.owner2, active: true, venue: { organizationId: ORG_A } } })).toBe(0)
    } finally {
      await prisma.staffOrganization.update({
        where: { staffId_organizationId: { staffId: s.owner2, organizationId: ORG_A } },
        data: { isActive: true, leftAt: null },
      })
      await prisma.staffVenue.updateMany({ where: { id: { in: prendidas.map(f => f.id) } }, data: { active: true } })
      jest.restoreAllMocks()
    }
  })

  it('🔴 espera a que soporte lo saque y lo rechaza: ninguna ficha prendida en la organización', async () => {
    jest.spyOn(notificationService, 'sendNotification').mockResolvedValue(null)
    const antes = await tiendasDe(ORG_A)
    const prendidas = await prisma.staffVenue.findMany({
      where: { staffId: s.supervisor, active: true, venue: { organizationId: ORG_A } },
      select: { id: true },
      take: 50,
    })
    let soltar: () => void = () => undefined
    const puedeSoltar = new Promise<void>(r => (soltar = r))
    let avisar: (pid: number) => void = () => undefined
    const pidBaja = new Promise<number>(r => (avisar = r))
    // Los pasos de `removeFromOrganization`, en su orden: membresía, lista de tiendas y, al soltarla, sus fichas en esa lista.
    const baja = prisma.$transaction(
      async tx => {
        await tx.staffOrganization.update({
          where: { staffId_organizationId: { staffId: s.supervisor, organizationId: ORG_A } },
          data: { isActive: false, leftAt: new Date() },
        })
        const tiendas = await tx.venue.findMany({ where: { organizationId: ORG_A }, select: { id: true }, take: 500 })
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
        avisar(Number(pid))
        await aTiempo(puedeSoltar, 20_000, 'nadie soltó la baja')
        await tx.staffVenue.updateMany({
          where: { staffId: s.supervisor, venueId: { in: tiendas.map(t => t.id) }, active: true },
          data: { active: false },
        })
      },
      { timeout: 30_000 },
    )
    baja.catch(() => undefined)
    let duplicada: ReturnType<typeof duplicateVenue> | undefined
    try {
      const pid = await aTiempo(pidBaja, 10_000, 'la baja no tomó la membresía')
      duplicada = duplicateVenue(entrada())
      duplicada.catch(() => undefined)
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /StaffOrganization/i })).not.toBeNull()
    } finally {
      soltar()
    }
    try {
      await aTiempo(baja, 10_000, 'la baja no terminó')
      await expect(aTiempo(duplicada!, 15_000, 'la duplicación no terminó')).rejects.toMatchObject({
        code: 'SUPERVISOR_NOT_IN_ORG',
        statusCode: 400,
      })
      expect(await tiendasDe(ORG_A)).toBe(antes)
      expect(await prisma.staffVenue.count({ where: { staffId: s.supervisor, active: true, venue: { organizationId: ORG_A } } })).toBe(0)
    } finally {
      await prisma.staffOrganization.update({
        where: { staffId_organizationId: { staffId: s.supervisor, organizationId: ORG_A } },
        data: { isActive: true, leftAt: null },
      })
      await prisma.staffVenue.updateMany({ where: { id: { in: prendidas.map(f => f.id) } }, data: { active: true } })
      jest.restoreAllMocks()
    }
  })
})
