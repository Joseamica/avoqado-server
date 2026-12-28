/**
 * hz:f26b3afc:D4 (Codex r1-r3) — El asistente de alta de SUPERADMIN da la membresía de la organización ANTES de que la
 * invitación se acepte. Si el dueño invitado era el correo de un usuario demo (contraseña pública, va en el PDF), cualquiera
 * entraba con ella a ese negocio real. Prueba de comportamiento, no de texto: con un correo demo en el equipo, el paso de
 * invitaciones falla entero y no escribe membresía ni invitación (Codex r3 pidió esto en vez de ampliar la guardia).
 */
import cuid from 'cuid'
jest.mock('@/services/access/basePlan.service', () => ({ PAID_PLAN_TIER_CODES: [] }))
const mockTope = jest.fn()
const mockCandado = jest.fn()
jest.mock('@/services/access/seatCap.service', () => ({
  canAddSeat: (...a: unknown[]) => mockTope(...a),
  lockSeatCap: (...a: unknown[]) => mockCandado(...a),
}))
jest.mock('@/services/access/concederPlan', () => ({ exigirQueSePuedaConceder: jest.fn() }))
jest.mock('@/services/access/concederPlanDecision', () => ({ planesPedidos: jest.fn() }))
jest.mock('@/services/superadmin/settlementConfiguration.service', () => ({ bulkCreateSettlementConfigurations: jest.fn() }))
jest.mock('@/services/organization-payment-config.service', () => ({ getEffectivePaymentConfig: jest.fn() }))
jest.mock('@/services/modules/module.service', () => ({ moduleService: { enableModule: jest.fn() } }))
jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendTeamInvitation: jest.fn() } }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/privateStorage.service', () => ({ signPrivateAttachmentUrl: jest.fn() }))
import prisma from '@/utils/prismaClient'
import { createVenueWizard } from '@/controllers/superadmin/onboarding.controller'

const venueId = cuid()
const organizationId = cuid()
const p = prisma as any

const payload = (dueno: string) => ({
  organization: { mode: 'new', name: 'Negocio Real', email: 'a@example.org', phone: '5512345678' },
  venue: { name: 'Negocio Real', venueType: 'SALON' },
  team: {
    owner: { email: dueno, firstName: 'Dueña', lastName: 'X', role: 'OWNER' },
    additionalStaff: [{ email: 'ana@negocio.mx', firstName: 'Ana', lastName: 'Ruiz', role: 'WAITER' }],
  },
})

let res: any
let tx: any
let ponerTope: (cap: number | null) => void
beforeEach(() => {
  jest.clearAllMocks()
  // Gratis, sucursal recién creada: cada invitación guardada ocupa un lugar.
  const conTope = (cap: number | null) => async () => {
    const current = p.invitation.create.mock.calls.length
    return { cap, current, allowed: cap === null || current < cap }
  }
  ponerTope = cap => mockTope.mockImplementation(conTope(cap))
  ponerTope(2)
  tx = {
    $executeRaw: jest.fn(),
    organization: { create: jest.fn().mockResolvedValue({ id: organizationId }) },
    venue: { create: jest.fn().mockResolvedValue({ id: venueId, slug: 'negocio-real' }) },
    venueSettings: { create: jest.fn() },
    staff: p.staff,
    invitation: p.invitation,
  }
  p.$transaction.mockImplementation((fn: (t: unknown) => unknown) => fn(tx))
  p.venue.findUnique.mockResolvedValue(null)
  p.venue.findMany.mockResolvedValue([{ id: venueId, type: 'SALON' }])
  p.venueRoleConfig.findMany.mockResolvedValue([])
  p.organization.findUnique.mockResolvedValue({ name: 'Negocio Real' })
  p.staff.findUnique.mockImplementation(async (args: any) =>
    args.where?.email === 'bloom@demo.avoqado.io' ? { id: 'staff-bloom', email: 'bloom@demo.avoqado.io' } : null,
  )
  p.staff.createMany.mockResolvedValue({ count: 1 })
  p.staffOrganization.findUnique.mockResolvedValue(null)
  p.staffOrganization.create.mockResolvedValue({})
  p.invitation.create.mockResolvedValue({})
  res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
})

it('🔴 con un correo demo en el equipo, el paso de invitaciones falla y no escribe membresía ni invitación', async () => {
  await createVenueWizard({ body: payload('bloom@demo.avoqado.io'), authContext: { userId: cuid() } } as any, res, jest.fn())

  expect(p.staffOrganization.create).not.toHaveBeenCalled()
  expect(p.invitation.create).not.toHaveBeenCalled()
  const respuesta = res.json.mock.calls.at(-1)?.[0]
  expect(respuesta.steps).toEqual(expect.arrayContaining([expect.objectContaining({ step: 'invitations', status: 'error' })]))
})

it('regresión: sin correos demo, invita al dueño y al equipo', async () => {
  await createVenueWizard({ body: payload('duena@negocio.mx'), authContext: { userId: cuid() } } as any, res, jest.fn())

  expect(p.invitation.create).toHaveBeenCalledTimes(2)
  expect(res.json.mock.calls.at(-1)?.[0].steps).toEqual(
    expect.arrayContaining([expect.objectContaining({ step: 'invitations', status: 'success' })]),
  )
})

// hz:f65dda20:D4 (Codex r7 #1): la membresía de dueña no se adelanta a una cuenta que ya entra al panel.
it('🔴 una cuenta que ya existe no recibe la membresía al invitarla: la gana al aceptar', async () => {
  p.staff.findUnique.mockImplementation(async (args: any) =>
    args.where?.email === 'duena@negocio.mx' ? { id: 'staff-existente', email: 'duena@negocio.mx', active: true } : null,
  )
  await createVenueWizard({ body: payload('duena@negocio.mx'), authContext: { userId: cuid() } } as any, res, jest.fn())

  expect(p.staffOrganization.create).not.toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ staffId: 'staff-existente' }) }),
  )
  expect(p.invitation.create).toHaveBeenCalledTimes(2)
  expect(p.staff.createMany).toHaveBeenCalledTimes(1) // sólo Ana: la dueña ya existía
})

// hz:77148fd2:D1 (Codex r2 #4): con la membresía creada al invitar, una invitación cancelada dejaba una dueña pendiente que
// contaba en «Remover de la organización» y que «Activo» de Soporte revivía. Ahora la membresía nace al aceptar.
it('🔴 la cuenta nueva nace provisional y SIN membresía: la gana al aceptar', async () => {
  await createVenueWizard({ body: payload('duena@negocio.mx'), authContext: { userId: cuid() } } as any, res, jest.fn())

  expect(p.staff.createMany).toHaveBeenCalledWith(
    expect.objectContaining({ data: [expect.objectContaining({ email: 'duena@negocio.mx', active: false, emailVerified: false })] }),
  )
  expect(p.staffOrganization.create).not.toHaveBeenCalled()
  expect(p.invitation.create).toHaveBeenCalledTimes(2)
})

// hz:77148fd2:D1 (Codex r2 #1): con el alta «sin terminar», el panel mandaba a la dueña al asistente de alta propia, que
// podía crearle otra sucursal.
it('🔴 la organización nueva nace con el alta terminada', async () => {
  await createVenueWizard({ body: payload('duena@negocio.mx'), authContext: { userId: cuid() } } as any, res, jest.fn())

  expect(tx.organization.create).toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ onboardingCompletedAt: expect.any(Date) }) }),
  )
})

// hz:77148fd2:D1 (Codex r1 #1): el correo llevaba a `/invitations/<64 hex>` y el formulario vive en `/invite/:token` y
// sólo acepta el código de la base (cuid). Ninguna dueña del alta asistida podía aceptar con el formulario.
it('🔴 la invitación usa el código de la base y la liga del formulario, como las del panel', async () => {
  const email = require('@/services/email.service').default
  p.invitation.create.mockImplementation(async (args: any) => ({ token: 'cinvitaciondelabase00000001', ...args.data }))
  await createVenueWizard({ body: payload('duena@negocio.mx'), authContext: { userId: cuid() } } as any, res, jest.fn())

  expect(p.invitation.create.mock.calls[0][0].data).not.toHaveProperty('token')
  expect(email.sendTeamInvitation).toHaveBeenCalledWith(
    'duena@negocio.mx',
    expect.objectContaining({ inviteLink: expect.stringMatching(/\/invite\/cinvitaciondelabase00000001$/) }),
  )
})

// hz:99e19f75:D11: el correo decía «como OWNER»; ahora dice el puesto como «Roles y permisos», según el giro.
it('el correo llama al puesto por su nombre, no por su clave', async () => {
  const email = require('@/services/email.service').default
  await createVenueWizard({ body: payload('duena@negocio.mx'), authContext: { userId: cuid() } } as any, res, jest.fn())
  const nombres = Object.fromEntries(email.sendTeamInvitation.mock.calls.map(([a, d]: [string, any]) => [a, d.roleDisplayName]))
  expect(nombres['duena@negocio.mx']).toBe('Propietario')
  expect(nombres['ana@negocio.mx']).toBe('Especialista')
})

it('si no se pudo leer el nombre del puesto, la invitación se manda igual', async () => {
  p.venueRoleConfig.findMany.mockRejectedValue(new Error('se cayó la base'))
  const email = require('@/services/email.service').default
  await createVenueWizard({ body: payload('duena@negocio.mx'), authContext: { userId: cuid() } } as any, res, jest.fn())
  expect(email.sendTeamInvitation.mock.calls.map(([a, d]: [string, any]) => [a, d.role, d.roleDisplayName])).toEqual([
    ['duena@negocio.mx', 'OWNER', undefined],
    ['ana@negocio.mx', 'WAITER', undefined],
  ])
})

// hz:77148fd2:D1 (Codex r1 #2): con una mayúscula no encontraba la cuenta existente y creaba otra.
it('🔴 el correo se busca y se guarda en minúsculas', async () => {
  const body = payload('Duena@Negocio.MX')
  await createVenueWizard({ body, authContext: { userId: cuid() } } as any, res, jest.fn())

  expect(p.staff.findUnique).toHaveBeenCalledWith({ where: { email: 'duena@negocio.mx' }, select: { id: true } })
  expect(p.staff.createMany).toHaveBeenCalledWith(
    expect.objectContaining({ data: [expect.objectContaining({ email: 'duena@negocio.mx' })] }),
  )
  expect(p.invitation.create).toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ email: 'duena@negocio.mx' }) }),
  )
})

// hz:77148fd2:D1 (revisión de publicar): ni comodines ni cuentas con mayúsculas. «juan_perez» no puede caer en «juan.perez»
// (ILIKE) y una cuenta vieja con mayúsculas no se reutiliza: el login del panel, del POS y de la TPV no la encuentra.
it('🔴 busca SÓLO el correo exacto en minúsculas: un parecido no se lleva la invitación', async () => {
  p.staff.findUnique.mockImplementation(async (args: any) =>
    args.where?.email === 'juan.perez@negocio.mx' ? { id: 'staff-otro', email: 'juan.perez@negocio.mx' } : null,
  )
  await createVenueWizard({ body: payload('juan_perez@negocio.mx'), authContext: { userId: cuid() } } as any, res, jest.fn())

  expect(p.staff.findFirst).not.toHaveBeenCalled()
  expect(p.invitation.create).toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ email: 'juan_perez@negocio.mx' }) }),
  )
  expect(p.invitation.create).not.toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ email: 'juan.perez@negocio.mx' }) }),
  )
})

// hz:fcd47470:D4: las invitaciones pendientes ya ocupan lugar; con una de más no se podía aceptar NINGUNA, ni la de la dueña.
describe('el tope de usuarios del plan', () => {
  const conTres = () => {
    const body: any = payload('duena@negocio.mx')
    body.team.additionalStaff.push({ email: 'beto@negocio.mx', firstName: 'Beto', lastName: 'Paz', role: 'CASHIER' })
    return body
  }
  const paso = () => res.json.mock.calls.at(-1)?.[0].steps.find((s: any) => s.step === 'invitations')
  const invitados = () => p.invitation.create.mock.calls.map(([a]: any[]) => a.data.email)

  it('🔴 Gratis con 3 personas: invita a las que caben, la dueña primero, y dice a quién no', async () => {
    await createVenueWizard({ body: conTres(), authContext: { userId: cuid() } } as any, res, jest.fn())

    expect(invitados()).toEqual(['duena@negocio.mx', 'ana@negocio.mx'])
    expect(p.staff.createMany).toHaveBeenCalledTimes(2) // a quien no se invitó tampoco se le crea cuenta
    expect(paso()).toMatchObject({ status: 'error', data: { count: 2, notInvited: ['beto@negocio.mx'] } })
    expect(paso().message).toMatch(/^Sin invitar: beto@negocio\.mx\. El plan sólo permite 2 usuarios/)
  })

  it('un correo repetido o un renglón vacío no le quitan el lugar a nadie (Codex r1 #2)', async () => {
    const body = conTres()
    body.team.additionalStaff = [
      { email: ' ', firstName: '', lastName: '', role: 'CASHIER' },

      { email: 'Duena@negocio.mx', firstName: 'Dueña', lastName: 'X', role: 'CASHIER' },
      ...payload('x').team.additionalStaff,
    ]
    await createVenueWizard({ body, authContext: { userId: cuid() } } as any, res, jest.fn())

    expect(invitados()).toEqual(['duena@negocio.mx', 'ana@negocio.mx'])
    expect(p.invitation.create.mock.calls[0][0].data.role).toBe('OWNER')
    expect(paso()).toMatchObject({ status: 'success', data: { count: 2 } })
  })

  it('🔴 cuenta y guarda con el candado del tope tomado, por la misma conexión (Codex r1 #1)', async () => {
    await createVenueWizard({ body: conTres(), authContext: { userId: cuid() } } as any, res, jest.fn())

    expect(mockCandado).toHaveBeenCalledWith(tx, [venueId])
    expect(mockTope).toHaveBeenCalledWith(venueId, { db: tx })
    expect(mockCandado.mock.invocationCallOrder[0]).toBeLessThan(mockTope.mock.invocationCallOrder.at(-1)!)
    expect(mockCandado.mock.invocationCallOrder[0]).toBeLessThan(p.invitation.create.mock.invocationCallOrder[0])
  })

  it('🔴 si falla guardar a una persona, la dueña ya quedó invitada y con su correo (Codex r4)', async () => {
    const email = require('@/services/email.service').default
    p.staff.createMany.mockResolvedValueOnce({ count: 1 }).mockRejectedValueOnce(new Error('sin conexión'))
    await createVenueWizard({ body: conTres(), authContext: { userId: cuid() } } as any, res, jest.fn())

    expect(invitados()).toEqual(['duena@negocio.mx'])
    expect(email.sendTeamInvitation).toHaveBeenCalledWith('duena@negocio.mx', expect.anything())
    expect(paso()).toMatchObject({ status: 'error', message: 'sin conexión' })
  })

  it('una cuenta por transacción, y sin chocar si otra alta la crea a la vez (Codex r2)', async () => {
    p.$transaction.mockClear()
    await createVenueWizard({ body: payload('duena@negocio.mx'), authContext: { userId: cuid() } } as any, res, jest.fn())

    expect(mockCandado).toHaveBeenCalledTimes(2) // una transacción con candado por persona
    expect(p.staff.createMany).toHaveBeenCalledWith(expect.objectContaining({ skipDuplicates: true }))
  })

  it('sin tope (plan de pago o exenta): invita a todas', async () => {
    ponerTope(null)
    await createVenueWizard({ body: conTres(), authContext: { userId: cuid() } } as any, res, jest.fn())

    expect(invitados()).toHaveLength(3)
    expect(paso()).toEqual({ step: 'invitations', status: 'success', data: { count: 3 } })
  })

  it('🔴 el plan del alta se guarda ANTES de contar cuántas caben', async () => {
    p.feature.findMany.mockResolvedValue([{ id: 'f-pro', code: 'PLAN_PRO', monthlyPrice: 999 }])
    const { planesPedidos } = require('@/services/access/concederPlanDecision')
    planesPedidos.mockReturnValue([])
    p.venueFeature.create.mockResolvedValue({})
    await createVenueWizard({ body: { ...conTres(), features: ['PLAN_PRO'] }, authContext: { userId: cuid() } } as any, res, jest.fn())

    expect(p.venueFeature.create.mock.invocationCallOrder[0]).toBeLessThan(mockTope.mock.invocationCallOrder[0])
  })
})
