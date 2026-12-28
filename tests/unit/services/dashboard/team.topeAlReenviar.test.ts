/**
 * «Reenviar» una invitación VENCIDA respeta el tope de usuarios del plan (hz:6aeee04e:D1). Vencida no ocupa lugar; reenviarla le
 * da 7 días y vuelve a ocuparlo. Con el plan lleno, el SERVIDOR contesta el 403 SEAT_CAP_REACHED y no la revive. Una invitación
 * vigente ya tenía su lugar: se reenvía sin contar.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { resendInvitation } from '@/services/dashboard/team.dashboard.service'
import { SEAT_CAP_REACHED_CODE } from '@/services/access/seatCap.service'
import { StaffRole } from '@prisma/client'

const VENUE_ID = 'venue-gratis'
const AYER = new Date(Date.now() - 86_400_000)
const MANANA = new Date(Date.now() + 86_400_000)

function invitacion(expiresAt: Date, role: StaffRole = StaffRole.WAITER) {
  return {
    id: 'inv-1',
    venueId: VENUE_ID,
    organizationId: 'org-1',
    email: 'ana@ejemplo.com',
    token: 'tok',
    role,
    permissions: null,
    attemptCount: 1,
    expiresAt,
    venue: { name: 'Sucursal' },
    organization: { name: 'Org' },
    invitedBy: { firstName: 'Dueña', lastName: 'X' },
  }
}

/** La fila de la invitación que «Reenviar» aparta con FOR UPDATE (null = ya no está pendiente). */
let filaTomada: { expiresAt: Date; role: StaffRole } | null = null
const sqlDe = (sql: any) => (Array.isArray(sql) ? sql.join('?') : String(sql))
const esFilaDeLaInvitacion = (sql: any) => /FROM "Invitation"[\s\S]*FOR UPDATE/.test(sqlDe(sql))
const esCandadoDelTope = (sql: any) => sqlDe(sql).includes('pg_advisory_xact_lock')

function conLaInvitacion(expiresAt: Date, role: StaffRole = StaffRole.WAITER) {
  prismaMock.invitation.findFirst.mockResolvedValue(invitacion(expiresAt, role) as any)
  filaTomada = { expiresAt, role }
}

beforeEach(() => {
  filaTomada = null
  ;(prismaMock.$queryRaw as jest.Mock).mockImplementation((sql: any) =>
    Promise.resolve(esFilaDeLaInvitacion(sql) ? (filaTomada ? [filaTomada] : []) : undefined),
  )
  // Sucursal en Gratis (tope 2), no exenta, sin plan de pago ni Básico.
  prismaMock.venue.findUnique.mockResolvedValue({
    id: VENUE_ID,
    organizationId: 'org-1',
    seatCapExempt: false,
    organization: { seatCapExempt: false },
  } as any)
  prismaMock.venueFeature.findMany.mockResolvedValue([])
  prismaMock.venueRoleConfig.findMany.mockResolvedValue([])
  prismaMock.venue.findMany.mockResolvedValue([])
  prismaMock.invitation.count.mockResolvedValue(0)
  prismaMock.invitation.update.mockResolvedValue({} as any)
})

describe('resendInvitation — reenviar una vencida respeta el tope del plan', () => {
  it('vencida con el plan lleno (2 de 2 activas): 403 SEAT_CAP_REACHED y no se revive', async () => {
    conLaInvitacion(AYER)
    prismaMock.staffVenue.count.mockResolvedValue(2)

    await expect(resendInvitation(VENUE_ID, 'inv-1', 'duena')).rejects.toMatchObject({ statusCode: 403, code: SEAT_CAP_REACHED_CODE })
    expect(prismaMock.invitation.update).not.toHaveBeenCalled()
  })

  it('aparta la fila de la invitación ANTES del candado del tope (el orden de aceptar) y no se cuenta a sí misma', async () => {
    conLaInvitacion(AYER)
    prismaMock.staffVenue.count.mockResolvedValue(1)

    await resendInvitation(VENUE_ID, 'inv-1', 'duena')

    const llamadas = (prismaMock.$queryRaw as jest.Mock).mock.calls.map(([sql]) => sql)
    const fila = llamadas.findIndex(esFilaDeLaInvitacion)
    const tope = llamadas.findIndex(esCandadoDelTope)
    expect(fila).toBeGreaterThanOrEqual(0)
    expect(tope).toBeGreaterThan(fila)
    expect(prismaMock.invitation.count).toHaveBeenCalledWith({ where: expect.objectContaining({ id: { not: 'inv-1' } }) })
    expect(prismaMock.invitation.update).toHaveBeenCalled()
  })

  it('la aceptaron o cancelaron mientras tanto (ya no está pendiente con la fila tomada): 404 y no se toca', async () => {
    prismaMock.invitation.findFirst.mockResolvedValue(invitacion(AYER) as any)
    filaTomada = null

    await expect(resendInvitation(VENUE_ID, 'inv-1', 'duena')).rejects.toMatchObject({ statusCode: 404 })
    expect(prismaMock.invitation.update).not.toHaveBeenCalled()
  })

  it('vencida con lugar libre (1 de 2): se reenvía', async () => {
    conLaInvitacion(AYER)
    prismaMock.staffVenue.count.mockResolvedValue(1)

    await resendInvitation(VENUE_ID, 'inv-1', 'duena')
    expect(prismaMock.invitation.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'inv-1' } }))
  })

  it('regresión: una VIGENTE ya tenía su lugar y se reenvía aunque el plan esté lleno', async () => {
    conLaInvitacion(MANANA)
    prismaMock.staffVenue.count.mockResolvedValue(2)

    await resendInvitation(VENUE_ID, 'inv-1', 'duena')
    expect(prismaMock.staffVenue.count).not.toHaveBeenCalled()
    expect(prismaMock.invitation.update).toHaveBeenCalled()
    // …y no espera el candado del tope: ya tiene su lugar (Codex r3 #1).
    expect((prismaMock.$queryRaw as jest.Mock).mock.calls.some(([sql]) => esCandadoDelTope(sql))).toBe(false)
  })

  it('a punto de vencer (menos de un minuto): toma el candado y, si venció en la espera, cuenta (Codex r2 #1)', async () => {
    const enUnRato = new Date(Date.now() + 1_000)
    conLaInvitacion(enUnRato)
    prismaMock.staffVenue.count.mockResolvedValue(2)
    // Mientras espera el candado, el reloj pasa el vencimiento.
    const deFabrica = (prismaMock.$queryRaw as jest.Mock).getMockImplementation()
    ;(prismaMock.$queryRaw as jest.Mock).mockImplementation((sql: any, ...v: any[]) => {
      if (esCandadoDelTope(sql)) {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'] })
        jest.setSystemTime(enUnRato.getTime() + 1)
      }
      return deFabrica?.(sql, ...v)
    })
    try {
      await expect(resendInvitation(VENUE_ID, 'inv-1', 'duena')).rejects.toMatchObject({ code: SEAT_CAP_REACHED_CODE })
    } finally {
      jest.useRealTimers()
    }
    expect(prismaMock.invitation.update).not.toHaveBeenCalled()
  })

  it('regresión: soporte (SUPERADMIN) nunca cuenta ni se frena', async () => {
    conLaInvitacion(AYER, StaffRole.SUPERADMIN)
    prismaMock.staffVenue.count.mockResolvedValue(2)

    await resendInvitation(VENUE_ID, 'inv-1', 'duena', StaffRole.SUPERADMIN)
    expect(prismaMock.invitation.update).toHaveBeenCalled()
  })
})
