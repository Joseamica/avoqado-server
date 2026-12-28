/**
 * hz:5f9d6fb6:D1 · El recorrido entero contra Postgres: el dueño escribe sus dos mensajes por el asistente, da de alta a una clienta, ella
 * recomienda a alguien que paga, y cada correo lleva lo que él escribió. Sólo se simula al proveedor de correo.
 */
const mockSend = jest.fn().mockResolvedValue({ data: { id: 'r1' }, error: null })
jest.mock('resend', () => ({ Resend: jest.fn().mockImplementation(() => ({ emails: { send: (...a: unknown[]) => mockSend(...a) } })) }))
process.env.RESEND_API_KEY = 're_test_referidos'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { configureToolCatalog } from '@/mcp/catalog'
import { instrumentTools } from '@/mcp/instrument'
import type { McpScope } from '@/mcp/scope'
import { registerReferralTools } from '@/mcp/tools/referrals'
import { createCustomer } from '@/services/dashboard/customer.dashboard.service'
import { captureReferral } from '@/services/referrals/referralCapture.service'
import { onOrderPaid } from '@/services/referrals/referralQualification.service'
import prisma from '@/utils/prismaClient'
import { cleanupReferralFixtureData, type ReferralFixtureIds, teardownReferralFixture } from '../../__helpers__/referral-fixture-cleanup'

jest.setTimeout(60_000)

const clave = `${process.pid}-${Date.now()}`
const ids: ReferralFixtureIds = { venueId: undefined, organizationId: undefined, staffIds: [] }
const correosA = (to: string) => mockSend.mock.calls.map(([m]) => m).filter(m => m.to === to)
const abiertos: { close(): Promise<void> }[] = []

afterAll(async () => {
  await Promise.all(abiertos.map(x => x.close()))
  if (ids.venueId) {
    await cleanupReferralFixtureData(prisma, ids.venueId)
    await prisma.privacyNoticeVersion.deleteMany({ where: { venueId: ids.venueId } }).catch(() => undefined)
  }
  await teardownReferralFixture(prisma, ids)
})

it('lo que el dueño escribe por el asistente es lo que leen sus clientes', async () => {
  const org = await prisma.organization.create({
    data: { name: `Mensajes ${clave}`, slug: `mensajes-${clave}`, email: `mensajes-${clave}@example.test`, phone: '5500000000' },
  })
  ids.organizationId = org.id
  const venue = await prisma.venue.create({
    data: { organizationId: org.id, name: 'Barbería Norte', slug: `mensajes-${clave}`, seatCapExempt: true },
  })
  const venueId = (ids.venueId = venue.id)
  const staff = await prisma.staff.create({ data: { email: `dueno-${clave}@example.test`, firstName: 'Dueño', lastName: 'X' } })
  ids.staffIds.push(staff.id)
  await prisma.staffOrganization.create({ data: { staffId: staff.id, organizationId: org.id } })
  const sv = await prisma.staffVenue.create({ data: { staffId: staff.id, venueId, role: 'OWNER' } })
  await prisma.privacyNoticeVersion.create({ data: { venueId, content: 'Aviso', contentHash: 'aviso' } })

  // El asistente conectado por el catálogo de verdad: esquema, permisos, plan y firma de la confirmación.
  const scope = {
    staffId: staff.id,
    activeOrg: org.id,
    scopes: ['mcp:read', 'mcp:write'],
    allowedVenueIds: [venueId],
    perVenueAccess: new Map([[venueId, { corePermissions: ['referral:configure'] }]]),
  } as unknown as McpScope
  const server = new McpServer({ name: 'd1', version: '1' })
  instrumentTools(server, { staffId: scope.staffId, org: scope.activeOrg })
  configureToolCatalog(server, scope)
  registerReferralTools(server, scope)
  const client = new Client({ name: 'd1', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  abiertos.push(client, server)
  const pedir = async (args: Record<string, unknown>) => {
    const r = await client.callTool({ name: 'configure_referral', arguments: { venueId, ...args } })
    return JSON.parse((r.content as { text: string }[])[0].text)
  }
  const pedirYConfirmar = async (args: Record<string, unknown>) => {
    const vista = await pedir(args)
    expect(vista).toMatchObject({ requiresConfirmation: true, confirmationToken: expect.any(String) })
    expect(await pedir({ ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken })).toMatchObject({
      ok: true,
    })
  }

  const config = {
    active: true,
    newCustomerDiscountPercent: 10,
    tier1ReferralsRequired: 1,
    tier2ReferralsRequired: 2,
    tier3ReferralsRequired: 3,
    rewardCouponExpiryDays: 90,
    codePrefix: 'NORTE',
    tiers: [{ tierLevel: 1, rewardType: 'PERCENT_COUPON', rewardPercent: 15 }],
  }

  expect(await pedir({ ...config, welcomeMessageTemplate: 'Hola {{precio}}' })).toMatchObject({
    ok: false,
    error: expect.stringContaining('{{precio}}, que no existe'),
  })
  expect(await prisma.referralProgramConfig.count({ where: { venueId } })).toBe(0)
  await pedirYConfirmar({
    ...config,
    welcomeMessageTemplate: 'Hola {{nombre}}, trae tu identificación a {{negocio}}.',
    tierUpMessageTemplate: '{{nombre}}, ya trajiste a {{referidos}}: usa {{cupon}}.',
  })

  const correo = `carlos-${clave}@clientes.mx`
  const carlos = await createCustomer(
    venueId,
    { firstName: 'Carlos', phone: '5599999101', email: correo, marketingConsent: true },
    staff.id,
  )
  const [bienvenida] = correosA(correo)
  expect(bienvenida.html).toContain('Hola Carlos, trae tu identificación a Barbería Norte.')
  expect(bienvenida.html).not.toContain('Ya eres parte de')
  const { referralCode } = await prisma.customer.findUniqueOrThrow({ where: { id: carlos.id } })
  expect(bienvenida.html).toContain(`>${referralCode}</div>`)

  const nueva = await prisma.customer.create({ data: { venueId, firstName: 'María', phone: '5599999102' } })
  const referral = await captureReferral({
    venueId,
    referralCode: referralCode!,
    newCustomerId: nueva.id,
    capturedByStaffVenueId: sv.id,
  })
  const order = await prisma.order.create({
    data: {
      venueId,
      customerId: nueva.id,
      orderNumber: `TEST-REF-MSG-${clave}`,
      status: 'COMPLETED',
      paymentStatus: 'PAID',
      subtotal: 500,
      taxAmount: 80,
      total: 580,
      paidAmount: 580,
      remainingBalance: 0,
    },
  })
  await prisma.referral.update({ where: { id: referral.id }, data: { qualifyingOrderId: order.id } })
  await onOrderPaid({ orderId: order.id, venueId })

  const cupon = await prisma.couponCode.findFirstOrThrow({ where: { discount: { venueId } } })
  const [, nivel] = correosA(correo)
  expect(nivel.html).toContain(`Carlos, ya trajiste a 1: usa ${cupon.code}.`)
  expect(nivel.html).toContain('15% de descuento · válido 90 días')

  // Al reactivar con otro mensaje, sale ése y no el de antes; vacío, vuelve al de siempre.
  const bienvenidaDe = async (nombre: string, phone: string) => {
    const email = `${nombre.toLowerCase()}-${clave}@clientes.mx`
    await createCustomer(venueId, { firstName: nombre, phone, email, marketingConsent: true }, staff.id)
    return correosA(email)[0].html as string
  }
  await pedirYConfirmar({ active: false, reason: 'Vacaciones' })
  await pedirYConfirmar({ active: true, welcomeMessageTemplate: 'Feliz enero, {{nombre}}.' })
  expect(await bienvenidaDe('Ana', '5599999103')).toContain('Feliz enero, Ana.')
  await pedirYConfirmar({ welcomeMessageTemplate: '' })
  expect(await bienvenidaDe('Luis', '5599999104')).toContain('Ya eres parte de Barbería Norte.')
})
