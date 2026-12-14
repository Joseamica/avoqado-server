/**
 * hz:54570a1c:D1 — «Equipo» del panel entregaba el PIN de cada persona en texto claro. Un MESERO tiene `teams:read` de fábrica:
 * con la lista o el detalle obtenía el PIN de su gerente y autorizaba descuentos, cortesías o retiros en la caja.
 * El panel sólo pregunta si hay PIN (`!!pin`) y sólo el SUPERADMIN lo revela con el ojo (TeamId.tsx), así que a los demás les
 * llega tapado («••••»): sigue siendo verdadero cuando hay PIN y `null` cuando no.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { StaffRole } from '@prisma/client'
import { getTeamMember, getTeamMembers, PIN_TAPADO, updateTeamMember } from '@/services/dashboard/team.dashboard.service'
import {
  getTeamMember as getTeamMemberController,
  getTeamMembers as getTeamMembersController,
} from '@/controllers/dashboard/team.dashboard.controller'
import { esSuperadminReal } from '@/services/access/rolVigente'

jest.mock('@/services/access/rolVigente', () => ({
  ...jest.requireActual('@/services/access/rolVigente'),
  esSuperadminReal: jest.fn(),
}))
const esSuperadminRealMock = esSuperadminReal as jest.MockedFunction<typeof esSuperadminReal>

/** «Ver como» a una persona (modo usuario): el token lleva a la persona simulada en `userId` y al superadmin en `realUserId`. */
const SUPERADMIN_REAL = 'csuperadmin00000000000000'
const VER_COMO = { isImpersonating: true, userId: 'cstgerentesimulado0000000', realUserId: SUPERADMIN_REAL }

/** Llama al controlador como lo haría Express y devuelve el cuerpo de la respuesta. */
async function pedir(controlador: (req: any, res: any, next: any) => Promise<void>, req: Record<string, unknown>) {
  const json = jest.fn()
  const res = { status: jest.fn().mockReturnValue({ json }) }
  const next = jest.fn()
  await controlador({ params: { venueId: VENUE, teamMemberId: GERENTE }, query: {}, ...req }, res, next)
  expect(next).not.toHaveBeenCalled()
  return json.mock.calls[0][0]
}

const VENUE = 'cvenue000000000000000000a'
const GERENTE = 'csvgerente000000000000000'
const PIN_DEL_GERENTE = '4821'

function membresia(id: string, pin: string | null) {
  return {
    id,
    staffId: `st-${id}`,
    venueId: VENUE,
    role: StaffRole.MANAGER,
    active: true,
    startDate: new Date('2026-01-01T00:00:00.000Z'),
    endDate: null,
    pin,
    permissionSet: null,
    staff: { id: `st-${id}`, firstName: 'Gerente', lastName: 'Prueba', email: 'g@x.mx', active: true },
    venue: { name: 'Sede', organization: { name: 'Org' }, timezone: 'America/Mexico_City' },
    plantillaDactilar: null,
    totalSales: 0,
    totalTips: 0,
    totalOrders: 0,
    averageRating: 0,
  }
}

beforeEach(() => {
  esSuperadminRealMock.mockReset()
  prismaMock.$transaction.mockImplementation((arg: any) => (Array.isArray(arg) ? Promise.all(arg) : arg(prismaMock)))
  prismaMock.venue.findUnique.mockResolvedValue({ organizationId: 'org-1' } as any)
  prismaMock.order.groupBy.mockResolvedValue([] as any)
  prismaMock.payment.groupBy.mockResolvedValue([] as any)
  prismaMock.order.aggregate.mockResolvedValue({ _sum: { total: 0 }, _count: 0 } as any)
  prismaMock.payment.aggregate.mockResolvedValue({ _sum: { tipAmount: 0 } } as any)
  prismaMock.review.aggregate.mockResolvedValue({ _avg: { overallRating: null } } as any)
  prismaMock.staffAssignment.findMany.mockResolvedValue([])
})

describe('lista de Equipo (GET /team)', () => {
  beforeEach(() => {
    prismaMock.staffVenue.findMany.mockResolvedValue([
      membresia(GERENTE, PIN_DEL_GERENTE),
      membresia('csvsinpin0000000000000000', null),
    ] as any)
    prismaMock.staffVenue.count.mockResolvedValue(2)
  })

  it.each([StaffRole.WAITER, StaffRole.MANAGER, StaffRole.OWNER, undefined])('%s recibe el PIN tapado, nunca el número', async rol => {
    const r = await getTeamMembers(VENUE, 1, 10, undefined, undefined, rol)
    expect(r.data.map(m => m.pin)).toEqual([PIN_TAPADO, null])
    expect(JSON.stringify(r)).not.toContain(PIN_DEL_GERENTE)
  })

  it('el SUPERADMIN sigue recibiendo el número', async () => {
    const r = await getTeamMembers(VENUE, 1, 10, undefined, undefined, StaffRole.SUPERADMIN)
    expect(r.data.map(m => m.pin)).toEqual([PIN_DEL_GERENTE, null])
  })

  it('la ruta decide por quien pide: MESERO tapado, SUPERADMIN el número', async () => {
    expect((await pedir(getTeamMembersController, { resolvedRole: StaffRole.WAITER })).data[0].pin).toBe(PIN_TAPADO)
    expect((await pedir(getTeamMembersController, { resolvedRole: StaffRole.SUPERADMIN })).data[0].pin).toBe(PIN_DEL_GERENTE)
  })
})

describe('detalle de una persona (GET /team/:id)', () => {
  beforeEach(() => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(membresia(GERENTE, PIN_DEL_GERENTE) as any)
  })

  it('sin decir quién pide, el PIN llega tapado', async () => {
    const r = await getTeamMember(VENUE, GERENTE)
    expect(r.pin).toBe(PIN_TAPADO)
    expect(JSON.stringify(r)).not.toContain(PIN_DEL_GERENTE)
  })

  it('sin PIN sigue llegando null', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(membresia(GERENTE, null) as any)
    expect((await getTeamMember(VENUE, GERENTE)).pin).toBeNull()
  })

  it.each([StaffRole.WAITER, StaffRole.MANAGER, StaffRole.OWNER])('por la ruta, %s recibe el PIN tapado', async rol => {
    const r = await pedir(getTeamMemberController, { resolvedRole: rol })
    expect(r.pin).toBe(PIN_TAPADO)
    expect(JSON.stringify(r)).not.toContain(PIN_DEL_GERENTE)
    expect(esSuperadminRealMock).not.toHaveBeenCalled()
  })

  it('por la ruta, el SUPERADMIN recibe el número (el ojo de la ficha)', async () => {
    expect((await pedir(getTeamMemberController, { resolvedRole: StaffRole.SUPERADMIN })).pin).toBe(PIN_DEL_GERENTE)
  })

  it('en «Ver como» de un superadmin vigente llega el número: quien mira es él (Codex r1 #1 y #2)', async () => {
    esSuperadminRealMock.mockResolvedValue(true)
    const r = await pedir(getTeamMemberController, { resolvedRole: StaffRole.MANAGER, authContext: VER_COMO })
    expect(r.pin).toBe(PIN_DEL_GERENTE)
    // Se pregunta por la persona REAL, nunca por la simulada (Codex r2).
    expect(esSuperadminRealMock).toHaveBeenCalledWith(SUPERADMIN_REAL)
    expect(esSuperadminRealMock).not.toHaveBeenCalledWith(VER_COMO.userId)
  })

  it('en «Ver como» de alguien que ya no es superadmin, tapado', async () => {
    esSuperadminRealMock.mockResolvedValue(false)
    const r = await pedir(getTeamMemberController, { resolvedRole: StaffRole.SUPERADMIN, authContext: VER_COMO })
    expect(r.pin).toBe(PIN_TAPADO)
  })
})

describe('cambiar a una persona (PATCH /team/:id)', () => {
  beforeEach(() => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(membresia(GERENTE, PIN_DEL_GERENTE) as any)
    prismaMock.staffVenue.update.mockResolvedValue(membresia(GERENTE, PIN_DEL_GERENTE) as any)
    prismaMock.staffOrganization.findUnique.mockResolvedValue(null)
  })

  it('un GERENTE que toca a otra persona no recibe su PIN en la respuesta', async () => {
    const r = await updateTeamMember(VENUE, GERENTE, { active: true, callerRole: StaffRole.MANAGER } as any)
    expect(r.pin).toBe(PIN_TAPADO)
    expect(JSON.stringify(r)).not.toContain(PIN_DEL_GERENTE)
  })

  it('el SUPERADMIN lo sigue recibiendo', async () => {
    const r = await updateTeamMember(VENUE, GERENTE, { active: true, callerRole: StaffRole.SUPERADMIN } as any)
    expect(r.pin).toBe(PIN_DEL_GERENTE)
  })
})
