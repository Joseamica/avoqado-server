/**
 * hz:720bed89:D4 — Lo que el equipo de la organización ENSEÑA (`accionesSobreMiembro`) es lo que el guardado ACEPTA
 * (`updateTeamMember`). Tabla: cada puesto de quien pide × cada puesto del miembro × (dueño de la org o no) × cada puesto nuevo,
 * y desactivar/activar. Si alguien cambia una regla en un lado y no en el otro, esta prueba falla.
 */
import fs from 'fs'
import path from 'path'
import { prismaMock } from '@tests/__helpers__/setup'
import { OrgRole, StaffRole } from '@prisma/client'
import { updateTeamMember } from '@/services/dashboard/team.dashboard.service'
import { PERMISO_PARA_CAMBIAR_AL_EQUIPO, accionesSobreMiembro } from '@/services/access/accionesSobreMiembro'

const VENUE = 'cvenue000000000000000000a'
const ORG = 'corg00000000000000000000a'
const FICHA = 'csvobjetivo00000000000000'
const PUESTOS = Object.values(StaffRole).filter(r => r !== StaffRole.SUPERADMIN)
const QUIEN_PIDE = Object.values(StaffRole)

function sembrar(rolLocal: StaffRole, activo: boolean, duenoDeLaOrg: boolean, otrosAdmins: number) {
  const fila = {
    id: FICHA,
    staffId: 'cstobjetivo00000000000000',
    venueId: VENUE,
    role: rolLocal,
    active: activo,
    pin: null,
    startDate: new Date('2026-01-01T00:00:00.000Z'),
    endDate: null,
    staff: { id: 'cstobjetivo00000000000000', firstName: 'Ana', lastName: 'Prueba', email: 'a@x.mx', active: true },
    permissionSet: null,
    totalSales: 0,
    totalTips: 0,
    totalOrders: 0,
    averageRating: 0,
  }
  prismaMock.staffVenue.findFirst.mockReset()
  prismaMock.staffVenue.findFirst.mockResolvedValue(fila as any)
  prismaMock.staffVenue.update.mockResolvedValue(fila as any)
  // Sucursal sin tope de usuarios: aquí se mide el rango, no el plan (el tope al prender: team.topeAlPrender.test.ts, D15).
  prismaMock.venue.findUnique.mockResolvedValue({ organizationId: ORG, seatCapExempt: true } as any)
  prismaMock.staffOrganization.findUnique.mockResolvedValue((duenoDeLaOrg ? { role: OrgRole.OWNER, isActive: true } : null) as any)
  prismaMock.staff.findFirst.mockResolvedValue(null) // el miembro no es superadmin
  prismaMock.staffVenue.count.mockResolvedValue(otrosAdmins)
}

const acepta = (p: Promise<unknown>) =>
  p.then(
    () => true,
    () => false,
  )

describe('el equipo de la org enseña exactamente lo que el guardado acepta', () => {
  it('la ruta del guardado pide el mismo permiso con que se calculan los botones', () => {
    const rutas = fs.readFileSync(path.join(__dirname, '../../../../src/routes/dashboard.routes.ts'), 'utf8')
    expect(rutas).toMatch(
      new RegExp(
        `router\\.patch\\(\\s*'/venues/:venueId/team/:teamMemberId',\\s*authenticateTokenMiddleware,\\s*checkPermission\\('${PERMISO_PARA_CAMBIAR_AL_EQUIPO}'\\)`,
      ),
    )
  })

  for (const duenoDeLaOrg of [false, true]) {
    for (const rolLocal of PUESTOS) {
      for (const quienPide of QUIEN_PIDE) {
        it(`quien pide ${quienPide} · miembro ${rolLocal}${duenoDeLaOrg ? ' (dueño de la org)' : ''}`, async () => {
          const rolDelMiembro = duenoDeLaOrg ? StaffRole.OWNER : rolLocal
          for (const otrosAdmins of [0, 1]) {
            for (const activo of [true, false]) {
              const ui = accionesSobreMiembro({
                quienPide,
                rolDelMiembro,
                rolLocal,
                activo,
                duenoDeLaOrg,
                otrosAdministradoresActivos: otrosAdmins,
              })
              for (const nuevo of PUESTOS.filter(p => p !== rolLocal)) {
                sembrar(rolLocal, activo, duenoDeLaOrg, otrosAdmins)
                const guardado = await acepta(updateTeamMember(VENUE, FICHA, { role: nuevo, callerRole: quienPide } as any))
                expect({ nuevo, activo, otrosAdmins, ok: ui.puedeCambiarPuesto && ui.puestosAsignables.includes(nuevo) }).toEqual({
                  nuevo,
                  activo,
                  otrosAdmins,
                  ok: guardado,
                })
              }
              sembrar(rolLocal, activo, duenoDeLaOrg, otrosAdmins)
              const objetivo = !activo
              const guardado = await acepta(updateTeamMember(VENUE, FICHA, { active: objetivo, callerRole: quienPide } as any))
              expect({ activo, otrosAdmins, ok: objetivo ? ui.puedeActivar : ui.puedeDesactivar }).toEqual({
                activo,
                otrosAdmins,
                ok: guardado,
              })
            }
          }
        })
      }
    }
  }
})
