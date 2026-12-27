/**
 * hz:5f9d6fb6:D1 · El recorrido entero contra Postgres: el dueño escribe sus dos mensajes por el asistente, da de alta a una clienta, ella
 * recomienda a alguien que paga, y cada correo lleva lo que él escribió. Sólo se simula al proveedor de correo.
 */
const mockSend = jest.fn().mockResolvedValue({ data: { id: 'r1' }, error: null })
jest.mock('resend', () => ({ Resend: jest.fn().mockImplementation(() => ({ emails: { send: (...a: unknown[]) => mockSend(...a) } })) }))
process.env.RESEND_API_KEY = 're_test_referidos'

import { registerReferralTools } from '@/mcp/tools/referrals'
import type { McpScope } from '@/mcp/scope'
import { createCustomer } from '@/services/dashboard/customer.dashboard.service'
import { captureReferral } from '@/services/referrals/referralCapture.service'
import { onOrderPaid } from '@/services/referrals/referralQualification.service'
import prisma from '@/utils/prismaClient'
import { cleanupReferralFixtureData, type ReferralFixtureIds, teardownReferralFixture } from '../../__helpers__/referral-fixture-cleanup'

jest.setTimeout(60_000)
jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))

const clave = `${process.pid}-${Date.now()}`
const ids: ReferralFixtureIds = { venueId: undefined, organizationId: undefined, staffIds: [] }
const correosA = (to: string) => mockSend.mock.calls.map(([m]) => m).filter(m => m.to === to)
type Handler = (a: Record<string, unknown>, e: unknown) => Promise<{ content: { text: string }[] }>

afterAll(async () => {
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
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: 'Barbería Norte', slug: `mensajes-${clave}` } })
  const venueId = (ids.venueId = venue.id)
  const staff = await prisma.staff.create({ data: { email: `dueno-${clave}@example.test`, firstName: 'Dueño', lastName: 'X' } })
  ids.staffIds.push(staff.id)
  await prisma.staffOrganization.create({ data: { staffId: staff.id, organizationId: org.id } })
  const sv = await prisma.staffVenue.create({ data: { staffId: staff.id, venueId, role: 'OWNER' } })
  await prisma.privacyNoticeVersion.create({ data: { venueId, content: 'Aviso', contentHash: 'aviso' } })

  const tools = new Map<string, Handler>()
  const scope = {
    staffId: staff.id,
    activeOrg: org.id,
    allowedVenueIds: [venueId],
    scopes: ['mcp:read', 'mcp:write'],
    perVenueAccess: new Map([[venueId, { role: 'OWNER', corePermissions: ['*:*'] }]]),
  } as unknown as McpScope
  registerReferralTools({ tool: (...a: unknown[]) => tools.set(a[0] as string, a[a.length - 1] as Handler) } as never, scope)
  const pedir = async (a: Record<string, unknown>) =>
    JSON.parse((await tools.get('configure_referral')!({ venueId, ...a }, {})).content[0].text)
  const config = {
    active: true,
    newCustomerDiscountPercent: 10,
    tier1ReferralsRequired: 1,
    tier2ReferralsRequired: 2,
    tier3ReferralsRequired: 3,
    rewardCouponExpiryDays: 90,
    codePrefix: 'TESTSMOKE',
    tiers: [{ tierLevel: 1, rewardType: 'PERCENT_COUPON', rewardPercent: 15 }],
  }

  expect(await pedir({ ...config, welcomeMessageTemplate: 'Hola {{precio}}' })).toMatchObject({
    ok: false,
    error: expect.stringContaining('{{precio}}, que no existe'),
  })
  expect(await prisma.referralProgramConfig.count({ where: { venueId } })).toBe(0)
  expect(
    await pedir({
      ...config,
      welcomeMessageTemplate: 'Hola {{nombre}}, trae tu identificación a {{negocio}}.',
      tierUpMessageTemplate: '{{nombre}}, ya trajiste a {{referidos}}: usa {{cupon}}.',
      confirm: true,
    }),
  ).toMatchObject({ ok: true })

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

  // Vacío: vuelve al de siempre.
  expect(await pedir({ welcomeMessageTemplate: '', confirm: true })).toMatchObject({ ok: true })
  const otro = `ana-${clave}@clientes.mx`
  await createCustomer(venueId, { firstName: 'Ana', phone: '5599999103', email: otro, marketingConsent: true }, staff.id)
  expect(correosA(otro)[0].html).toContain('Ya eres parte de Barbería Norte.')
})
