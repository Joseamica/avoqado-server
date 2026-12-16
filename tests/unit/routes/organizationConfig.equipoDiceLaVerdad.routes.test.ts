/**
 * Equipo de la organización: la pantalla tiene que decir la VERDAD.
 *
 * Nació de un incidente real (Asana 1218125347443126, 4-sep-2026): la terminal
 * `AVQD-2840744306` de BAE CANDILES respondía «Pin Incorrecto» durante dos días.
 * El PIN estaba bien y la membresía estaba activa — lo apagado era `Staff.active`,
 * la CUENTA. El login de la TPV exige las tres cosas y devuelve el mismo 404 para
 * las tres, a propósito, para que nadie pueda enumerar PINes.
 *
 * El operador no tenía forma de saberlo porque esta pantalla —la única que podía
 * decírselo— devolvía `status: 'ACTIVE'` escrito a mano, y su botón de activar
 * sólo toca `StaffVenue`. Cambió el PIN dos veces contra la única de las tres
 * condiciones que ya estaba bien.
 *
 * Estas pruebas fijan que la respuesta no pueda volver a mentir.
 */

import express from 'express'
import type { Server } from 'http'
import request from 'supertest'
import { prismaMock } from '@tests/__helpers__/setup'

// Los tokens de superadmin de este archivo son de un superadmin REAL: se simula ese veredicto.
// El caso contrario (token que DICE superadmin sin serlo) lo fija `candadosDeOrganizacion.test.ts`.
jest.mock('@/services/access/rolVigente', () => ({
  esSuperadminReal: jest.fn(async () => true),
  esSuperadminDeLaSesion: jest.fn(async (s: any) => s?.role === 'SUPERADMIN'),
}))

jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: any, _res: any, next: any) => {
    const ctx = req.headers['x-test-auth-context']
    if (ctx) req.authContext = JSON.parse(ctx as string)
    next()
  },
}))

jest.mock('@/services/dashboard/commission/goal-resolution.service', () => ({
  getOrgGoals: jest.fn(),
  createOrgGoal: jest.fn(),
  updateOrgGoal: jest.fn(),
  deleteOrgGoal: jest.fn(),
}))

jest.mock('@/services/organization-dashboard/organizationDashboard.service', () => ({
  organizationDashboardService: {
    getOrgAttendanceConfig: jest.fn(),
    upsertOrgAttendanceConfig: jest.fn(),
    deleteOrgAttendanceConfig: jest.fn(),
    getOrgTpvDefaults: jest.fn(),
    upsertOrgTpvDefaults: jest.fn(),
    getOrgTpvStats: jest.fn(),
  },
}))

import organizationConfigRouter from '@/routes/dashboard/organizationConfig.routes'
import { logAction } from '@/services/dashboard/activity-log.service'

const ORG_ID = 'org-test-123'
const VENUE_A = 'venue-aaa'
const VENUE_B = 'venue-bbb'
const STAFF_ID = 'staff-isaac-promotor'

const superadminContext = { userId: 'user-1', orgId: ORG_ID, venueId: VENUE_A, role: 'SUPERADMIN' }
const header = ['x-test-auth-context', JSON.stringify(superadminContext)] as [string, string]

function createApp() {
  const app = express()
  app.use(express.json())
  app.use('/dashboard/organizations/:orgId', organizationConfigRouter)
  return app
}

/** Fila de `StaffOrganization` tal como la arma el include del handler. */
function staffOrgFixture(staffActive: boolean, venues: Array<{ id: string; name: string; active: boolean; pin: string | null }>) {
  return {
    staffId: STAFF_ID,
    organizationId: ORG_ID,
    isActive: true,
    role: 'MEMBER',
    staff: {
      id: STAFF_ID,
      firstName: 'Isaac',
      lastName: 'Promotor',
      email: 'isaac@internal.avoqado.io',
      phone: null,
      photoUrl: null,
      employeeCode: null,
      active: staffActive,
      venues: venues.map((v, i) => ({
        id: `sv-${i}`,
        role: 'WAITER',
        active: v.active,
        pin: v.pin,
        venue: { id: v.id, name: v.name, slug: v.name.toLowerCase() },
      })),
    },
  }
}

describe('Equipo de la organización — la respuesta no puede mentir', () => {
  let server: Server

  beforeAll(() => {
    server = createApp().listen(0)
  })

  afterAll(done => {
    server.close(done)
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 1. GET /team — el estado sale de Staff.active, no de una cadena fija
  // ═══════════════════════════════════════════════════════════════════════

  describe('GET /team', () => {
    it('reporta INACTIVE cuando la CUENTA está desactivada (el caso de Isaac Promotor)', async () => {
      prismaMock.staffOrganization.findMany.mockResolvedValue([
        staffOrgFixture(false, [{ id: VENUE_A, name: 'BAE CANDILES', active: true, pin: '1292' }]),
      ] as any)

      const res = await request(server)
        .get(`/dashboard/organizations/${ORG_ID}/team`)
        .set(...header)

      expect(res.status).toBe(200)
      const miembro = res.body.data[0]
      // 🔴 Lo que costó dos días: la membresía está activa y aun así NO puede entrar.
      expect(miembro.venues[0].active).toBe(true)
      expect(miembro.status).toBe('INACTIVE')
      expect(miembro.accountActive).toBe(false)
    })

    it('reporta ACTIVE cuando la cuenta está activa (regresión)', async () => {
      prismaMock.staffOrganization.findMany.mockResolvedValue([
        staffOrgFixture(true, [{ id: VENUE_A, name: 'BAE CANDILES', active: true, pin: '1292' }]),
      ] as any)

      const res = await request(server)
        .get(`/dashboard/organizations/${ORG_ID}/team`)
        .set(...header)

      expect(res.status).toBe(200)
      expect(res.body.data[0].status).toBe('ACTIVE')
      expect(res.body.data[0].accountActive).toBe(true)
    })

    it('sigue entregando las sucursales con su rol y su PIN (regresión del contrato)', async () => {
      prismaMock.staffOrganization.findMany.mockResolvedValue([
        staffOrgFixture(true, [
          { id: VENUE_A, name: 'BAE CANDILES', active: true, pin: '1292' },
          { id: VENUE_B, name: 'BAE QUINTANA', active: false, pin: null },
        ]),
      ] as any)

      const res = await request(server)
        .get(`/dashboard/organizations/${ORG_ID}/team`)
        .set(...header)

      const venues = res.body.data[0].venues
      expect(venues).toHaveLength(2)
      // El número ya no viaja en la lista: sólo si hay PIN (hz:4f44541a:D2). Se ve con «Mostrar».
      expect(venues[0]).toMatchObject({ id: VENUE_A, name: 'BAE CANDILES', role: 'WAITER', active: true, pin: '••••' })
      expect(venues[1]).toMatchObject({ id: VENUE_B, active: false, pin: null })
    })

    it('manda la fecha de alta de la persona (Staff.createdAt), no la del relleno de StaffOrganization (hz:f65dda20:D6)', async () => {
      // Sin este campo la ficha de «Usuarios» pintaba «Invalid Date». `joinedAt` NO sirve: el relleno
      // de StaffOrganization (ene-2026) le puso la fecha del relleno a todos los que ya existían.
      const fila = staffOrgFixture(true, [{ id: VENUE_A, name: 'Sucursal A', active: true, pin: '1292' }])
      prismaMock.staffOrganization.findMany.mockResolvedValue([
        {
          ...fila,
          joinedAt: new Date('2026-01-29T12:00:00.000Z'),
          staff: { ...fila.staff, createdAt: new Date('2025-03-10T18:00:00.000Z') },
        },
      ] as any)

      const res = await request(server)
        .get(`/dashboard/organizations/${ORG_ID}/team`)
        .set(...header)

      expect(res.status).toBe(200)
      expect(res.body.data[0].createdAt).toBe('2025-03-10T18:00:00.000Z')
    })
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 2. PATCH /status — avisa cuando encender la membresía NO alcanza
  // ═══════════════════════════════════════════════════════════════════════

  describe('PATCH /team/:staffId/status', () => {
    beforeEach(() => {
      prismaMock.staffOrganization.findFirst.mockResolvedValue({ id: 'so-1', staffId: STAFF_ID } as any)
      // Exentas del tope de usuarios (desde hz:6aeee04e:D1 prender lo cuenta; el tope se prueba en equipoDeLaOrg).
      prismaMock.venue.findMany.mockResolvedValue([
        { id: VENUE_A, seatCapExempt: true },
        { id: VENUE_B, seatCapExempt: true },
      ] as any)
      prismaMock.staffVenue.updateMany.mockResolvedValue({ count: 2 } as any)
      // Los candados de la ruta (hz:4f44541a:D9): la membresía viva y sus dos fichas (apagadas) de la organización.
      ;(prismaMock.$queryRaw as jest.Mock).mockImplementation((sql: any) => {
        const texto = Array.isArray(sql) ? sql.join('?') : ''
        if (/FROM "StaffOrganization"[\s\S]*FOR SHARE/.test(texto)) return Promise.resolve([{ isActive: true }])
        if (/FROM "StaffVenue"[\s\S]*FOR UPDATE/.test(texto))
          return Promise.resolve([
            { id: 'sv-a', role: 'CASHIER', active: false, venueId: VENUE_A },
            { id: 'sv-b', role: 'CASHIER', active: false, venueId: VENUE_B },
          ])
        if (/FROM "StaffVenue"[\s\S]*NOT sv\.active/.test(texto)) return Promise.resolve([{ venueId: VENUE_A }, { venueId: VENUE_B }])
        return undefined
      })
    })

    it('activar con la CUENTA apagada devuelve 200 pero lo DICE', async () => {
      prismaMock.staff.findUnique.mockResolvedValue({ id: STAFF_ID, active: false } as any)

      const res = await request(server)
        .patch(`/dashboard/organizations/${ORG_ID}/team/${STAFF_ID}/status`)
        .set(...header)
        .send({ active: true })

      expect(res.status).toBe(200)
      expect(res.body.data.accountActive).toBe(false)
      // No basta con que exista el campo: el operador tiene que leer qué hacer.
      expect(res.body.data.warning).toEqual(expect.stringContaining('cuenta'))
      expect(res.body.data.venuesUpdated).toBe(2)
    })

    it('activar con la cuenta viva no inventa advertencias', async () => {
      prismaMock.staff.findUnique.mockResolvedValue({ id: STAFF_ID, active: true } as any)

      const res = await request(server)
        .patch(`/dashboard/organizations/${ORG_ID}/team/${STAFF_ID}/status`)
        .set(...header)
        .send({ active: true })

      expect(res.status).toBe(200)
      expect(res.body.data.accountActive).toBe(true)
      expect(res.body.data.warning).toBeNull()
    })

    it('🔴 NUNCA escribe Staff.active: esa persona puede trabajar en otras organizaciones', async () => {
      prismaMock.staff.findUnique.mockResolvedValue({ id: STAFF_ID, active: false } as any)

      await request(server)
        .patch(`/dashboard/organizations/${ORG_ID}/team/${STAFF_ID}/status`)
        .set(...header)
        .send({ active: true })

      expect(prismaMock.staff.update).not.toHaveBeenCalled()
      expect(prismaMock.staff.updateMany).not.toHaveBeenCalled()
    })

    it('🔴 la cuenta se lee DENTRO de la transacción: si esa lectura falla, no queda nada guardado (Codex r3 de D9)', async () => {
      // Antes se leía después del guardado: un fallo de la base ahí respondía «error» sobre una activación que sí quedó.
      let dentro = false
      let leidaDentro: boolean | null = null
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (fn: any) => {
        dentro = true
        try {
          return await fn(prismaMock)
        } finally {
          dentro = false
        }
      })
      prismaMock.staff.findUnique.mockImplementation((() => {
        leidaDentro = dentro
        return Promise.resolve({ id: STAFF_ID, active: true })
      }) as any)

      const res = await request(server)
        .patch(`/dashboard/organizations/${ORG_ID}/team/${STAFF_ID}/status`)
        .set(...header)
        .send({ active: true })

      expect(res.status).toBe(200)
      expect(leidaDentro).toBe(true)
    })

    it('desactivar no consulta la cuenta ni advierte (sólo aplica al encender)', async () => {
      const res = await request(server)
        .patch(`/dashboard/organizations/${ORG_ID}/team/${STAFF_ID}/status`)
        .set(...header)
        .send({ active: false })

      expect(res.status).toBe(200)
      expect(res.body.data.warning).toBeNull()
    })
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 3. PATCH /pin — un 200 que no dice CUÁNTAS sucursales tocó es un 200 mudo
  // ═══════════════════════════════════════════════════════════════════════

  describe('PATCH /team/:staffId/pin', () => {
    beforeEach(() => {
      prismaMock.staffOrganization.findFirst.mockResolvedValue({ id: 'so-1', staffId: STAFF_ID } as any)
      prismaMock.venue.findMany.mockResolvedValue([
        { id: VENUE_A, name: 'Sucursal Centro' },
        { id: VENUE_B, name: 'Sucursal Norte' },
      ] as any)
      prismaMock.staffVenue.findFirst.mockResolvedValue(null) // sin conflicto de PIN
      prismaMock.staffVenue.findMany.mockResolvedValue([])
      ;(logAction as jest.Mock).mockClear()
    })

    const url = () => `/dashboard/organizations/${ORG_ID}/team/${STAFF_ID}/pin`

    it('🔴 hz:30834177:D1 · la bitácora lleva una fila POR SUCURSAL tocada, con su venueId (la de cada tienda filtra por venueId)', async () => {
      prismaMock.staffVenue.updateMany.mockResolvedValue({ count: 2 } as any)
      prismaMock.staffVenue.findMany.mockResolvedValue([
        { venueId: VENUE_A, staff: { firstName: 'Persona', lastName: 'Prueba' } },
        { venueId: VENUE_B, staff: { firstName: 'Persona', lastName: 'Prueba' } },
      ] as any)

      const res = await request(server)
        .patch(url())
        .set(...header)
        .send({ pin: '4321' })

      expect(res.status).toBe(200)
      const filas = (logAction as jest.Mock).mock.calls.map(([a]: any) => a)
      expect(filas.map((f: any) => f.venueId).sort()).toEqual([VENUE_A, VENUE_B])
      for (const f of filas) {
        expect(f).toMatchObject({ action: 'PIN_UPDATED', entity: 'Staff', entityId: STAFF_ID, organizationId: ORG_ID, staffId: 'user-1' })
        expect(f.data).toEqual({ orgId: ORG_ID, venuesUpdated: 2, nombre: 'Persona Prueba' })
        expect(JSON.stringify(f.data)).not.toContain('4321')
      }
    })

    it('hz:30834177:D1 · CERO sucursales: una sola fila de la organización (sin sucursal), como antes', async () => {
      prismaMock.staffVenue.updateMany.mockResolvedValue({ count: 0 } as any)

      await request(server)
        .patch(url())
        .set(...header)
        .send({ pin: '4321' })

      expect(prismaMock.staffVenue.findMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ pin: '4321' }) }),
      )
      const filas = (logAction as jest.Mock).mock.calls.map(([a]: any) => a)
      expect(filas).toHaveLength(1)
      expect(filas[0]).toMatchObject({
        venueId: null,
        organizationId: ORG_ID,
        action: 'PIN_UPDATED',
        data: { orgId: ORG_ID, venuesUpdated: 0 },
      })
    })

    it('🔴 hz:c2c36bfb:D2 · PIN repetido: el aviso dice el NOMBRE de la sucursal, nunca su clave interna', async () => {
      prismaMock.staffVenue.findFirst.mockResolvedValueOnce({ venueId: VENUE_B } as any)
      prismaMock.staffVenue.updateMany.mockClear()

      const res = await request(server)
        .patch(url())
        .set(...header)
        .send({ pin: '4321' })

      expect(res.status).toBe(409)
      expect(res.body.message).toBe('El PIN ya está en uso en la sucursal Sucursal Norte')
      expect(res.body.message).not.toContain(VENUE_B)
      expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
    })

    it('🔴 hz:c2c36bfb:D2 · el PIN que conserva una persona DE BAJA: 409 que dice dónde (antes: 500 por la llave única)', async () => {
      prismaMock.staffVenue.updateMany.mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }))
      prismaMock.staffVenue.findFirst
        .mockResolvedValueOnce(null) // ninguna ficha ACTIVA lo tiene
        .mockResolvedValueOnce({ venueId: VENUE_A, active: false } as any) // lo conserva una baja en Centro

      const res = await request(server)
        .patch(url())
        .set(...header)
        .send({ pin: '4321' })

      expect(res.status).toBe(409)
      expect(res.body.message).toBe('El PIN lo conserva una persona dada de baja en la sucursal Sucursal Centro. Elige otro.')
    })

    it('hz:c2c36bfb:D2 · dos a la vez con el mismo PIN (llave única): 409 con el nombre, no 500', async () => {
      prismaMock.staffVenue.updateMany.mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }))
      prismaMock.staffVenue.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ venueId: VENUE_B, active: true } as any)

      const res = await request(server)
        .patch(url())
        .set(...header)
        .send({ pin: '4321' })

      expect(res.status).toBe(409)
      expect(res.body.message).toBe('El PIN ya está en uso en la sucursal Sucursal Norte')
    })

    it('devuelve en cuántas sucursales quedó el PIN', async () => {
      prismaMock.staffVenue.updateMany.mockResolvedValue({ count: 2 } as any)

      const res = await request(server)
        .patch(`/dashboard/organizations/${ORG_ID}/team/${STAFF_ID}/pin`)
        .set(...header)
        .send({ pin: '4321' })

      expect(res.status).toBe(200)
      expect(res.body.data.venuesUpdated).toBe(2)
      expect(res.body.data.warning).toBeNull()
    })

    it('🔴 CERO sucursales se avisa: poner el PIN antes de asignar la tienda no hace nada', async () => {
      prismaMock.staffVenue.updateMany.mockResolvedValue({ count: 0 } as any)

      const res = await request(server)
        .patch(`/dashboard/organizations/${ORG_ID}/team/${STAFF_ID}/pin`)
        .set(...header)
        .send({ pin: '4321' })

      expect(res.status).toBe(200)
      expect(res.body.data.venuesUpdated).toBe(0)
      expect(res.body.data.warning).toEqual(expect.stringContaining('sucursal'))
    })

    it('acepta un PIN de 7 dígitos (antes el tope era 6) y rechaza uno de 8', async () => {
      prismaMock.staffVenue.updateMany.mockResolvedValue({ count: 2 } as any)
      const url = `/dashboard/organizations/${ORG_ID}/team/${STAFF_ID}/pin`

      const ok = await request(server)
        .patch(url)
        .set(...header)
        .send({ pin: '1234567' })
      expect(ok.status).toBe(200)

      prismaMock.staffVenue.updateMany.mockClear()
      const ocho = await request(server)
        .patch(url)
        .set(...header)
        .send({ pin: '12345678' })
      expect(ocho.status).toBe(400)
      expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
    })

    it('sigue rechazando un PIN con formato inválido (regresión)', async () => {
      const res = await request(server)
        .patch(`/dashboard/organizations/${ORG_ID}/team/${STAFF_ID}/pin`)
        .set(...header)
        .send({ pin: 'abc' })

      expect(res.status).toBe(400)
      expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
    })
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 4. PATCH /venues — una membresía nueva nace SIN PIN y hay que decirlo
  // ═══════════════════════════════════════════════════════════════════════

  describe('PATCH /team/:staffId/venues', () => {
    beforeEach(() => {
      prismaMock.staffOrganization.findFirst.mockResolvedValue({ id: 'so-1', staffId: STAFF_ID } as any)
      // La persona sigue activa: desde la ronda 7 la ruta no le devuelve sucursales a alguien dado de baja.
      prismaMock.staff.findUnique.mockResolvedValue({ id: STAFF_ID, active: true } as any)
      // Exentas del tope de usuarios (desde hz:6aeee04e:D1 darle sucursales lo cuenta; el tope se prueba en equipoDeLaOrg).
      prismaMock.venue.findMany.mockResolvedValue([
        { id: VENUE_A, name: 'BAE CANDILES', seatCapExempt: true },
        { id: VENUE_B, name: 'BAE QUINTANA', seatCapExempt: true },
      ] as any)
      prismaMock.timeEntry.findMany.mockResolvedValue([] as any)
      prismaMock.shift.findMany.mockResolvedValue([] as any)
    })

    it('🔴 avisa qué sucursales quedaron SIN PIN — ahí nadie puede entrar a la TPV', async () => {
      // Sólo tiene CANDILES (con PIN). Se le añade QUINTANA, que nace sin PIN.
      prismaMock.staffVenue.findMany.mockResolvedValue([
        { id: 'sv-a', venueId: VENUE_A, active: true, pin: '1292', role: 'WAITER', venue: { name: 'BAE CANDILES' } },
      ] as any)
      prismaMock.staffVenue.upsert.mockResolvedValue({ id: 'sv-b', venueId: VENUE_B, pin: null } as any)

      const res = await request(server)
        .patch(`/dashboard/organizations/${ORG_ID}/team/${STAFF_ID}/venues`)
        .set(...header)
        .send({ venueIds: [VENUE_A, VENUE_B] })

      expect(res.status).toBe(200)
      expect(res.body.data.added).toBe(1)
      expect(res.body.data.addedWithoutPin).toEqual([{ venueId: VENUE_B, venueName: 'BAE QUINTANA' }])
    })

    it('una sucursal reasignada que CONSERVÓ su PIN no se reporta como huérfana', async () => {
      prismaMock.staffVenue.findMany.mockResolvedValue([
        { id: 'sv-b', venueId: VENUE_B, active: false, pin: '7777', role: 'WAITER', venue: { name: 'BAE QUINTANA' } },
      ] as any)
      prismaMock.staffVenue.upsert.mockResolvedValue({ id: 'sv-b', venueId: VENUE_B, pin: '7777' } as any)

      const res = await request(server)
        .patch(`/dashboard/organizations/${ORG_ID}/team/${STAFF_ID}/venues`)
        .set(...header)
        .send({ venueIds: [VENUE_B] })

      expect(res.status).toBe(200)
      expect(res.body.data.added).toBe(1)
      expect(res.body.data.addedWithoutPin).toEqual([])
    })

    it('quitar una sucursal sigue liberando su PIN (regresión del @@unique)', async () => {
      prismaMock.staffVenue.findMany.mockResolvedValue([
        { id: 'sv-a', venueId: VENUE_A, active: true, pin: '1292', role: 'WAITER', venue: { name: 'BAE CANDILES' } },
      ] as any)
      prismaMock.staffVenue.updateMany.mockResolvedValue({ count: 1 } as any)

      const res = await request(server)
        .patch(`/dashboard/organizations/${ORG_ID}/team/${STAFF_ID}/venues`)
        .set(...header)
        .send({ venueIds: [] })

      expect(res.status).toBe(200)
      expect(res.body.data.removed).toBe(1)
      expect(prismaMock.staffVenue.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { active: false, pin: null, deactivatedBySeatCap: false } }),
      )
    })
  })
})
