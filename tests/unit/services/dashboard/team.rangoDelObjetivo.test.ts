/**
 * hz:4f44541a:D3 — En «Equipo» de una sucursal nadie toca a alguien de rango MAYOR al suyo. Antes la jerarquía sólo se revisaba al
 * cambiar el ROL: un GERENTE (`teams:update` y `teams:delete` de fábrica) le ponía un PIN nuevo al DUEÑO y autorizaba en la caja a
 * su nombre (o registraba su propio dedo en la ficha del dueño, que pide el PIN de la persona), lo apagaba o lo quitaba del equipo.
 * Mismo rango y menor siguen pasando. El dueño activo de la organización cuenta como DUEÑO aunque su fila aquí sea menor.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { OrgRole, StaffRole } from '@prisma/client'
import { assignPermissionSet, removeTeamMember, updateTeamMember } from '@/services/dashboard/team.dashboard.service'
import {
  quitarDactilar as quitarDactilarController,
  removeTeamMember as removeTeamMemberController,
} from '@/controllers/dashboard/team.dashboard.controller'
import { quitarPlantillaDactilar } from '@/services/mobile/dactilar/plantillaDactilar.service'

jest.mock('@/services/mobile/dactilar/plantillaDactilar.service', () => ({
  quitarPlantillaDactilar: jest.fn().mockResolvedValue({ quitada: true }),
  quienAutoriza: jest.fn().mockResolvedValue('csvquienpide0000000000000'),
}))
const quitarPlantillaMock = quitarPlantillaDactilar as jest.MockedFunction<typeof quitarPlantillaDactilar>

const VENUE = 'cvenue000000000000000000a'
const ORG = 'corg00000000000000000000a'
const OBJETIVO = 'csvobjetivo00000000000000'
const RANGO_MAYOR = 'No puedes cambiar a alguien con un rol mayor al tuyo.'

function fila(role: StaffRole) {
  return {
    id: OBJETIVO,
    staffId: 'cstobjetivo00000000000000',
    venueId: VENUE,
    role,
    active: true,
    pin: '4821',
    startDate: new Date('2026-01-01T00:00:00.000Z'),
    endDate: null,
    staff: { id: 'cstobjetivo00000000000000', firstName: 'Ana', lastName: 'Prueba', email: 'a@x.mx', active: true },
    permissionSet: null,
    totalSales: 0,
    totalTips: 0,
    totalOrders: 0,
    averageRating: 0,
  }
}

/** La persona a la que se le cambia algo: su fila en la sucursal y, si la hay, su membresía en la organización. */
function objetivo(role: StaffRole, org: { role: OrgRole; isActive: boolean } | null = null) {
  // La búsqueda de «¿ese PIN ya lo usa otra persona?» (lleva `pin` en el where) contesta que está libre.
  prismaMock.staffVenue.findFirst.mockImplementation(((args: any) => Promise.resolve(args?.where?.pin ? null : fila(role))) as any)
  prismaMock.staffVenue.update.mockResolvedValue(fila(role) as any)
  prismaMock.staffOrganization.findUnique.mockResolvedValue(org as any)
}

beforeEach(() => {
  quitarPlantillaMock.mockClear()
  prismaMock.venue.findUnique.mockResolvedValue({ organizationId: ORG } as any)
  prismaMock.staffVenue.count.mockResolvedValue(3) // nunca es «el último administrador»
  prismaMock.staffVenue.findFirst.mockReset()
})

describe('PATCH /team/:id — PIN y «activo» de alguien de mayor rango', () => {
  it('el GERENTE no le cambia el PIN al DUEÑO y nada se escribe', async () => {
    objetivo(StaffRole.OWNER)
    await expect(updateTeamMember(VENUE, OBJETIVO, { pin: '739154', callerRole: StaffRole.MANAGER } as any)).rejects.toThrow(RANGO_MAYOR)
    expect(prismaMock.staffVenue.update).not.toHaveBeenCalled()
  })

  it('el GERENTE no apaga al ADMIN', async () => {
    objetivo(StaffRole.ADMIN)
    await expect(updateTeamMember(VENUE, OBJETIVO, { active: false, callerRole: StaffRole.MANAGER } as any)).rejects.toThrow(RANGO_MAYOR)
    expect(prismaMock.staffVenue.update).not.toHaveBeenCalled()
  })

  it('el GERENTE tampoco le quita el PIN al DUEÑO (pin vacío)', async () => {
    objetivo(StaffRole.OWNER)
    await expect(updateTeamMember(VENUE, OBJETIVO, { pin: '', callerRole: StaffRole.MANAGER } as any)).rejects.toThrow(RANGO_MAYOR)
  })

  it('el ADMIN no le cambia el PIN al DUEÑO', async () => {
    objetivo(StaffRole.OWNER)
    await expect(updateTeamMember(VENUE, OBJETIVO, { pin: '739154', callerRole: StaffRole.ADMIN } as any)).rejects.toThrow(RANGO_MAYOR)
  })

  it('el dueño activo de la organización cuenta como DUEÑO aunque su fila aquí diga GERENTE', async () => {
    objetivo(StaffRole.MANAGER, { role: OrgRole.OWNER, isActive: true })
    await expect(updateTeamMember(VENUE, OBJETIVO, { pin: '739154', callerRole: StaffRole.MANAGER } as any)).rejects.toThrow(RANGO_MAYOR)
    expect(prismaMock.staffOrganization.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { staffId_organizationId: { staffId: 'cstobjetivo00000000000000', organizationId: ORG } } }),
    )
  })

  it('un dueño de la organización YA dado de baja ahí cuenta por su fila de la sucursal', async () => {
    objetivo(StaffRole.MANAGER, { role: OrgRole.OWNER, isActive: false })
    await expect(updateTeamMember(VENUE, OBJETIVO, { pin: '739154', callerRole: StaffRole.MANAGER } as any)).resolves.toBeDefined()
  })

  it('el DUEÑO no toca a un SUPERADMIN', async () => {
    objetivo(StaffRole.SUPERADMIN)
    await expect(updateTeamMember(VENUE, OBJETIVO, { pin: '739154', callerRole: StaffRole.OWNER } as any)).rejects.toThrow(RANGO_MAYOR)
  })

  // Lo que debe seguir igual
  it.each([
    ['GERENTE → MESERO', StaffRole.MANAGER, StaffRole.WAITER],
    ['GERENTE → otro GERENTE (mismo rango)', StaffRole.MANAGER, StaffRole.MANAGER],
    ['DUEÑO → GERENTE', StaffRole.OWNER, StaffRole.MANAGER],
    ['DUEÑO → otro DUEÑO', StaffRole.OWNER, StaffRole.OWNER],
    ['SUPERADMIN → DUEÑO', StaffRole.SUPERADMIN, StaffRole.OWNER],
  ])('%s sigue pudiendo cambiar el PIN', async (_n, quien, aQuien) => {
    objetivo(aQuien)
    await updateTeamMember(VENUE, OBJETIVO, { pin: '739154', callerRole: quien } as any)
    expect(prismaMock.staffVenue.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ pin: '739154' }) }))
  })

  it('una llamada interna (sin callerRole) no pasa por el candado', async () => {
    objetivo(StaffRole.OWNER)
    await expect(updateTeamMember(VENUE, OBJETIVO, { pin: '739154' } as any)).resolves.toBeDefined()
  })

  it('subir a alguien a un rol mayor que el propio sigue rechazado', async () => {
    objetivo(StaffRole.WAITER)
    await expect(updateTeamMember(VENUE, OBJETIVO, { role: StaffRole.OWNER, callerRole: StaffRole.MANAGER } as any)).rejects.toThrow(
      'No puedes asignar el rol OWNER',
    )
  })
})

describe('DELETE /team/:id — quitar del equipo a alguien de mayor rango', () => {
  it('el GERENTE no quita al ADMIN y nada se escribe', async () => {
    objetivo(StaffRole.ADMIN)
    await expect(removeTeamMember(VENUE, OBJETIVO, StaffRole.MANAGER)).rejects.toThrow(RANGO_MAYOR)
    expect(prismaMock.staffVenue.update).not.toHaveBeenCalled()
  })

  it('el GERENTE sigue quitando a un MESERO', async () => {
    objetivo(StaffRole.WAITER)
    await removeTeamMember(VENUE, OBJETIVO, StaffRole.MANAGER)
    expect(prismaMock.staffVenue.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ active: false }) }))
  })

  it('el controlador le pasa el rol de quien pide en ESTA sucursal', async () => {
    objetivo(StaffRole.ADMIN)
    const next = jest.fn()
    const res = { status: jest.fn().mockReturnValue({ json: jest.fn() }) }
    await removeTeamMemberController(
      {
        params: { venueId: VENUE, teamMemberId: OBJETIVO },
        resolvedRole: StaffRole.MANAGER,
        authContext: { userId: 'cstgerente000000000000000' },
      } as any,
      res as any,
      next,
    )
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: RANGO_MAYOR }))
    expect(prismaMock.staffVenue.update).not.toHaveBeenCalled()
  })
})

describe('DELETE /team/:id/dactilar — la huella de alguien de mayor rango', () => {
  async function quitar(rolDeQuienPide: StaffRole) {
    const next = jest.fn()
    const json = jest.fn()
    const res = { status: jest.fn().mockReturnValue({ json }) }
    await quitarDactilarController(
      {
        params: { venueId: VENUE, teamMemberId: OBJETIVO },
        query: { revision: 'crevision0000000000000000' },
        resolvedRole: rolDeQuienPide,
        authContext: { userId: 'cstquienpide0000000000000' },
      } as any,
      res as any,
      next,
    )
    return { next, json }
  }

  // La regla vive en el servicio común (panel, caja y MCP; su prueba está en plantillaDactilar.service.test.ts): el panel le pasa
  // el rol de quien pide en ESTA sucursal.
  it('el panel le pasa al servicio el rol de quien quita', async () => {
    objetivo(StaffRole.OWNER)
    const { next, json } = await quitar(StaffRole.MANAGER)
    expect(next).not.toHaveBeenCalled()
    expect(json).toHaveBeenCalledWith({ quitada: true })
    expect(quitarPlantillaMock).toHaveBeenCalledWith(expect.objectContaining({ rolDeQuienQuita: StaffRole.MANAGER, por: 'dashboard' }))
  })
})

describe('PUT /team/:id/permission-set — el conjunto de permisos de alguien de mayor rango', () => {
  it('el ADMIN no le pone un conjunto al DUEÑO', async () => {
    objetivo(StaffRole.OWNER)
    await expect(assignPermissionSet(VENUE, OBJETIVO, null, StaffRole.ADMIN)).rejects.toThrow(RANGO_MAYOR)
    expect(prismaMock.staffVenue.update).not.toHaveBeenCalled()
  })

  it('el ADMIN sigue quitándole el conjunto a un GERENTE', async () => {
    objetivo(StaffRole.MANAGER)
    await assignPermissionSet(VENUE, OBJETIVO, null, StaffRole.ADMIN)
    expect(prismaMock.staffVenue.update).toHaveBeenCalled()
  })
})

// Codex r2 (hz:4f44541a:D3).
describe('ronda 2: el rango no baja a nadie y el guardado no pisa un ascenso', () => {
  it('🔴 #1 una ficha de SUPERADMIN que además es dueña de la organización sigue siendo SUPERADMIN: el DUEÑO no la rebaja', async () => {
    objetivo(StaffRole.SUPERADMIN, { role: OrgRole.OWNER, isActive: true })
    await expect(updateTeamMember(VENUE, OBJETIVO, { role: StaffRole.ADMIN, callerRole: StaffRole.OWNER })).rejects.toThrow(RANGO_MAYOR)
    expect(prismaMock.staffVenue.update).not.toHaveBeenCalled()
  })

  it('🔴 #3 el guardado sólo se escribe si la persona sigue con el rol que se revisó', async () => {
    objetivo(StaffRole.WAITER)
    await updateTeamMember(VENUE, OBJETIVO, { pin: '5555', callerRole: StaffRole.MANAGER })
    expect(prismaMock.staffVenue.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: OBJETIVO, role: StaffRole.WAITER }) }),
    )
  })

  it('🔴 #3 si alguien la ascendió mientras tanto, contesta «cambió mientras guardabas» (409) y no pisa nada', async () => {
    objetivo(StaffRole.WAITER)
    prismaMock.staffVenue.update.mockRejectedValue(Object.assign(new Error('no encontrado'), { code: 'P2025' }))
    await expect(updateTeamMember(VENUE, OBJETIVO, { pin: '5555', callerRole: StaffRole.MANAGER })).rejects.toMatchObject({
      statusCode: 409,
      message: 'Esta persona cambió mientras guardabas. Abre su ficha otra vez.',
    })
  })

  it('#3 quitar del equipo también exige el rol que se revisó', async () => {
    objetivo(StaffRole.WAITER)
    prismaMock.staffVenue.update.mockRejectedValue(Object.assign(new Error('no encontrado'), { code: 'P2025' }))
    await expect(removeTeamMember(VENUE, OBJETIVO, StaffRole.MANAGER)).rejects.toMatchObject({ statusCode: 409 })
    expect(prismaMock.staffVenue.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: OBJETIVO, role: StaffRole.WAITER } }))
  })

  it('una llamada interna (sin callerRole) escribe como siempre, sin condición de rol', async () => {
    objetivo(StaffRole.WAITER)
    await updateTeamMember(VENUE, OBJETIVO, { active: false })
    expect(prismaMock.staffVenue.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: OBJETIVO } }))
  })
})

// Codex r3 #1 (hz:4f44541a:D3): quien es SUPERADMIN en cualquier sucursal (fila activa, persona activa) cuenta como SUPERADMIN
// aquí aunque su ficha local diga otro puesto, igual que checkPermission resuelve a quien pide.
describe('ronda 3: un superadmin con ficha local menor', () => {
  it('🔴 el GERENTE no le cambia el PIN a quien es SUPERADMIN en otra sucursal y aquí figura como GERENTE', async () => {
    objetivo(StaffRole.MANAGER)
    prismaMock.staff.findFirst.mockResolvedValue({ id: 'cstobjetivo00000000000000' } as any)
    await expect(updateTeamMember(VENUE, OBJETIVO, { pin: '5555', callerRole: StaffRole.MANAGER })).rejects.toThrow(RANGO_MAYOR)
    expect(prismaMock.staffVenue.update).not.toHaveBeenCalled()
    expect(prismaMock.staff.findFirst).toHaveBeenCalledWith({
      where: { id: 'cstobjetivo00000000000000', active: true, venues: { some: { role: StaffRole.SUPERADMIN, active: true } } },
      select: { id: true },
    })
  })

  it('sin fila de superadmin activa, cuenta su ficha de aquí (el GERENTE sí toca a otra GERENTE)', async () => {
    objetivo(StaffRole.MANAGER)
    prismaMock.staff.findFirst.mockResolvedValue(null)
    await updateTeamMember(VENUE, OBJETIVO, { pin: '5555', callerRole: StaffRole.MANAGER })
    expect(prismaMock.staffVenue.update).toHaveBeenCalled()
  })
})

// Codex r4 #3: el guardado tampoco pasa si mientras tanto la hicieron dueña de la organización o superadmin (desde el SUPERADMIN):
// la ficha local no cambia en ese ascenso, así que el rol de la ficha no basta. El PIN que se eligió no queda puesto.
describe('ronda 4: el guardado no pasa si la ascendieron fuera de la ficha', () => {
  it('🔴 el GERENTE guarda sólo si sigue sin ser dueña de la organización ni superadmin', async () => {
    objetivo(StaffRole.WAITER)
    prismaMock.staff.findFirst.mockResolvedValue(null)
    await updateTeamMember(VENUE, OBJETIVO, { pin: '5555', callerRole: StaffRole.MANAGER })
    const { where } = prismaMock.staffVenue.update.mock.calls[0][0] as any
    // Codex r5 #2: una persona dada de baja en toda la plataforma no cuenta como superadmin (igual que la primera revisión).
    expect(where.staff).toEqual({
      OR: [{ active: false }, { venues: { none: { role: StaffRole.SUPERADMIN, active: true } } }],
      organizations: { none: { role: OrgRole.OWNER, isActive: true, organization: { venues: { some: { id: VENUE } } } } },
    })
  })
  it('el DUEÑO puede tocar a otra dueña: sólo se exige que no la hicieran superadmin', async () => {
    objetivo(StaffRole.WAITER)
    prismaMock.staff.findFirst.mockResolvedValue(null)
    await updateTeamMember(VENUE, OBJETIVO, { pin: '5555', callerRole: StaffRole.OWNER })
    const { where } = prismaMock.staffVenue.update.mock.calls[0][0] as any
    expect(where.staff).toEqual({ OR: [{ active: false }, { venues: { none: { role: StaffRole.SUPERADMIN, active: true } } }] })
  })
  it('un SUPERADMIN no lleva condición de cargos', async () => {
    objetivo(StaffRole.WAITER)
    await updateTeamMember(VENUE, OBJETIVO, { pin: '5555', callerRole: StaffRole.SUPERADMIN })
    expect((prismaMock.staffVenue.update.mock.calls[0][0] as any).where.staff).toBeUndefined()
  })
})
