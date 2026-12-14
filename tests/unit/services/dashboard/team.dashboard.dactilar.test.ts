/**
 * Huella en lugar del PIN (hz:45c542ef:D1), Task 4: la ficha del equipo del DASHBOARD enseña si la persona tiene una huella
 * vigente (nunca la plantilla) y «Quitar» la quita con la revisión que se vio. La base es la copia simulada de siempre; el
 * servicio de quitar es el REAL (sus candados y cruces están en `tests/integration/dactilar/candados.integration.test.ts`).
 */
import { prismaMock } from '@tests/__helpers__/setup'
import router from '@/routes/dashboard.routes'
import { getTeamMember } from '@/services/dashboard/team.dashboard.service'
import { quitarDactilar } from '@/controllers/dashboard/team.dashboard.controller'
import { logAction } from '@/services/dashboard/activity-log.service'

const VENUE = 'cvenue000000000000000000a'
const ANA = 'csvana0000000000000000000'
const GERENTE = 'csvgerente000000000000000'
const REVISION = 'crevision00000000000000000a'
const OTRA_REVISION = 'crevision00000000000000000b'
const PLANTILLA_SECRETA = 'PLANTILLA-SECRETA-NO-SALE'

const REGISTRADA = new Date('2026-12-03T15:00:00.000Z')

function fichaDeAna(plantillaDactilar: unknown) {
  return {
    id: ANA,
    staffId: 'cstana0000000000000000000',
    venueId: VENUE,
    role: 'CASHIER',
    active: true,
    startDate: new Date('2026-01-01T00:00:00.000Z'),
    endDate: null,
    pin: '1111',
    staff: { id: 'cstana0000000000000000000', firstName: 'Ana', lastName: 'López', email: 'ana@x.mx', active: true },
    venue: { name: 'Sede', organization: { name: 'Org' }, timezone: 'America/Mexico_City' },
    plantillaDactilar,
  }
}

beforeEach(() => {
  prismaMock.order.aggregate.mockResolvedValue({ _sum: { total: 0 }, _count: 0 })
  prismaMock.payment.aggregate.mockResolvedValue({ _sum: { tipAmount: 0 } })
  prismaMock.review.aggregate.mockResolvedValue({ _avg: { overallRating: null } })
  prismaMock.staffAssignment.findMany.mockResolvedValue([])
})

describe('la ficha del equipo: huellaDactilar', () => {
  it('la ficha trae la huella vigente sin plantilla', async () => {
    // La base devuelve de más a propósito (la plantilla y quién la quitó): la ficha sólo escoge sus tres campos.
    prismaMock.staffVenue.findFirst.mockResolvedValue(
      fichaDeAna({
        revision: REVISION,
        registradaAt: REGISTRADA,
        registradaPorNombre: 'Gerente Prueba',
        quitadaAt: null,
        plantillasCifradas: Buffer.from(PLANTILLA_SECRETA),
        registradaPorStaffVenueId: GERENTE,
      }) as any,
    )

    const r = await getTeamMember(VENUE, ANA)

    expect(r.huellaDactilar).toEqual({ revision: REVISION, registradaAt: REGISTRADA, registradaPorNombre: 'Gerente Prueba' })
    const json = JSON.stringify(r)
    expect(json).not.toContain('plantillasCifradas')
    expect(json).not.toContain(Buffer.from(PLANTILLA_SECRETA).toString('base64'))
    expect(json).not.toContain(PLANTILLA_SECRETA)
    // Y ni siquiera se le pide a la base: `select` explícito, sin la plantilla.
    const { include } = prismaMock.staffVenue.findFirst.mock.calls[0][0] as any
    expect(include.plantillaDactilar).toEqual({
      select: { revision: true, registradaAt: true, registradaPorNombre: true, quitadaAt: true },
    })
    expect(include.plantillaDactilar.select).not.toHaveProperty('plantillasCifradas')
  })

  it('la ficha de siempre no cambia: el campo es nuevo y lo demás sigue igual', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(fichaDeAna(null) as any)
    const r = await getTeamMember(VENUE, ANA)
    expect(r).toMatchObject({
      id: ANA,
      firstName: 'Ana',
      lastName: 'López',
      role: 'CASHIER',
      pin: '••••', // sin rol de quien pide, el PIN llega tapado (hz:54570a1c:D1)
      totalSales: 0,
      venue: { name: 'Sede', organization: { name: 'Org' } },
      currentAssignments: [],
    })
  })

  it.each([
    [
      'quitada (constancia sin plantilla)',
      { revision: REVISION, registradaAt: REGISTRADA, registradaPorNombre: 'G', quitadaAt: new Date() },
    ],
    ['sin huella', null],
    ['sin la relación en la respuesta', undefined],
  ])('%s trae null', async (_caso, plantilla) => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(fichaDeAna(plantilla) as any)
    expect((await getTeamMember(VENUE, ANA)).huellaDactilar).toBeNull()
  })

  it('una huella vigente sin quién la registró (null) sigue siendo vigente', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(
      fichaDeAna({ revision: REVISION, registradaAt: null, registradaPorNombre: null, quitadaAt: null }) as any,
    )
    expect((await getTeamMember(VENUE, ANA)).huellaDactilar).toEqual({ revision: REVISION, registradaAt: null, registradaPorNombre: null })
  })
})

describe('quitar la huella desde el panel', () => {
  const ruta = '/venues/:venueId/team/:teamMemberId/dactilar'
  const cadena = () => {
    const capa = (router as any).stack.find((l: any) => l.route?.path === ruta && l.route.methods.delete)
    return capa.route.stack.map((rl: any) => rl.handle) as any[]
  }

  function pedir(opciones: { query?: object; userId?: string | undefined } = {}) {
    const req: any = {
      params: { venueId: VENUE, teamMemberId: ANA },
      query: 'query' in opciones ? opciones.query : { revision: REVISION },
      body: {},
      headers: {},
      authContext: { userId: 'userId' in opciones ? opciones.userId : 'cstgerente00000000000000000', venueId: VENUE, role: 'MANAGER' },
    }
    const out: { status?: number; json?: any; error?: any } = {}
    const res: any = { status: (s: number) => ((out.status = s), res), json: (j: unknown) => ((out.json = j), res) }
    return { req, res, out }
  }

  const vigente = (revision = REVISION) => ({ id: 'cplantilla0000000000000000a', revision, quitadaAt: null })

  beforeEach(() => {
    // Quien está en el panel y su ficha en esta sucursal.
    prismaMock.staffVenue.findUnique.mockResolvedValue({ staffId: 'cstgerente00000000000000000' } as any)
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: GERENTE } as any)
    prismaMock.plantillaDactilar.findFirst.mockResolvedValue(vigente() as any)
    prismaMock.plantillaDactilar.update.mockResolvedValue({} as any)
    prismaMock.dactilarDeLaSucursal.update.mockResolvedValue({ version: 2 } as any)
  })

  it('quitar desde el panel con la revisión vista', async () => {
    const { req, res, out } = pedir()
    await quitarDactilar(req, res, e => (out.error = e))

    expect(out.error).toBeUndefined()
    expect(out.status).toBe(200)
    expect(out.json).toEqual({ quitada: true })
    expect(prismaMock.plantillaDactilar.update).toHaveBeenCalledTimes(1)
    expect(prismaMock.plantillaDactilar.update.mock.calls[0][0]).toMatchObject({
      where: { id: 'cplantilla0000000000000000a' },
      data: { plantillasCifradas: null, formato: null, quitadaPor: 'dashboard', quitadaPorStaffVenueId: GERENTE },
    })
    expect(prismaMock.dactilarDeLaSucursal.update).toHaveBeenCalledWith({ where: { venueId: VENUE }, data: { version: { increment: 1 } } })
    // La ficha de quien quita se busca por SU persona y en ESTA sucursal (nunca por un id de la URL).
    expect(prismaMock.staffVenue.findFirst.mock.calls[0][0]).toMatchObject({
      where: { staffId: 'cstgerente00000000000000000', venueId: VENUE, active: true },
    })
  })

  it('con otra revisión responde «cambio» y no quita nada', async () => {
    prismaMock.plantillaDactilar.findFirst.mockResolvedValue(vigente(OTRA_REVISION) as any)
    const { req, res, out } = pedir()
    await quitarDactilar(req, res, e => (out.error = e))

    expect(out.error).toBeUndefined()
    expect(out.status).toBe(200)
    expect(out.json).toEqual({ quitada: false, motivo: 'cambio' })
    expect(prismaMock.plantillaDactilar.update).not.toHaveBeenCalled()
    expect(prismaMock.dactilarDeLaSucursal.update).not.toHaveBeenCalled()
  })

  it('si ya no había huella contesta «ya-no-estaba» tal cual', async () => {
    prismaMock.plantillaDactilar.findFirst.mockResolvedValue(null)
    const { req, res, out } = pedir()
    await quitarDactilar(req, res, e => (out.error = e))
    expect(out.status).toBe(200)
    expect(out.json).toEqual({ quitada: false, motivo: 'ya-no-estaba' })
    expect(prismaMock.plantillaDactilar.update).not.toHaveBeenCalled()
  })

  it('quien está en el panel sin ficha en la sucursal (dueña sólo por organización) quita con quitadaPorStaffVenueId: null', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(null)
    const { req, res, out } = pedir()
    await quitarDactilar(req, res, e => (out.error = e))
    expect(out.json).toEqual({ quitada: true })
    expect(prismaMock.plantillaDactilar.update.mock.calls[0][0]).toMatchObject({
      data: { quitadaPor: 'dashboard', quitadaPorStaffVenueId: null },
    })
    // 🔴 La bitácora nombra a quien está en el panel aunque no tenga ficha aquí (revisión final, menor 3): nunca staffId null.
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'DACTILAR_QUITADA', staffId: 'cstgerente00000000000000000', venueId: VENUE }),
    )
  })

  it('🔴 sin sesión (sin userId) no busca ninguna ficha ni quita: 401', async () => {
    const { req, res, out } = pedir({ userId: undefined })
    await quitarDactilar(req, res, e => (out.error = e))
    expect(out.status).toBe(401)
    expect(prismaMock.staffVenue.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.plantillaDactilar.update).not.toHaveBeenCalled()
  })

  it('un cruce o bloqueo cruzado (HUELLA_REINTENTA, 503) pasa tal cual', async () => {
    prismaMock.$transaction.mockRejectedValueOnce(Object.assign(new Error('Transaction already closed'), { code: 'P2028' }))
    const { req, res, out } = pedir()
    await quitarDactilar(req, res, e => (out.error = e))
    expect(out.error).toMatchObject({ statusCode: 503, code: 'HUELLA_REINTENTA' })
    expect(out.status).toBeUndefined()
  })

  describe('la ruta', () => {
    it('DELETE …/team/:teamMemberId/dactilar pide teams:update, valida antes del permiso y el controlador va al final', () => {
      const h = cadena()
      const permiso = h.findIndex(x => x.requiredPermission === 'teams:update')
      expect(permiso).toBeGreaterThan(1) // tras el JWT y la validación
      expect(h.filter(x => typeof x.requiredPermission === 'string').map(x => x.requiredPermission)).toEqual(['teams:update'])
      expect(h[h.length - 1]).toBe(quitarDactilar)
      expect(h.length - 1).toBe(permiso + 1)
    })

    it('sin `revision` ⇒ 400 y no llega al permiso ni al servicio', async () => {
      const validar = cadena()[1]
      const { req, res, out } = pedir({ query: {} })
      let avanzo = false
      await validar(req, res, (e?: unknown) => (e ? (out.error = e) : (avanzo = true)))
      expect(avanzo).toBe(false)
      expect(out.error).toMatchObject({ statusCode: 400 })
      expect(out.error.message).toContain('Falta la revisión de la huella que viste.')
      expect(prismaMock.plantillaDactilar.update).not.toHaveBeenCalled()
    })

    it('con una revisión que no es un cuid ⇒ 400', async () => {
      const validar = cadena()[1]
      const { req, res, out } = pedir({ query: { revision: 'no-es-cuid' } })
      await validar(req, res, (e?: unknown) => (out.error = e))
      expect(out.error).toMatchObject({ statusCode: 400 })
    })

    it('con la revisión vista pasa la validación', async () => {
      const validar = cadena()[1]
      const { req, res, out } = pedir()
      let avanzo = false
      await validar(req, res, (e?: unknown) => (e ? (out.error = e) : (avanzo = true)))
      expect(out.error).toBeUndefined()
      expect(avanzo).toBe(true)
    })
  })
})
