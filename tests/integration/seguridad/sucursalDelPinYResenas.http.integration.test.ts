// tests/integration/seguridad/sucursalDelPinYResenas.http.integration.test.ts
/**
 * Cosas de UNA sucursal que se escribían en otra, por la RUTA real (app + token) y contra Postgres REAL:
 * - hz:99e19f75:D25 · el PIN de «Perfil» se guardaba en la sucursal de la sesión, no en la que la persona tiene en pantalla.
 * - hz:adc7c2e8:D1 · con el PIN ocupado, «Perfil» decía error pero lo demás ya se había guardado.
 * - hz:4c6cc82a:D9 · cambiar el PIN propio en «Perfil» tiene tope por persona.
 * - hz:99e19f75:D26 · responder una reseña no revisaba que fuera del negocio de quien la responde.
 *
 * Correr: TZ=UTC TEST_DATABASE_URL="<base de prueba>" npx jest --selectProjects=integration \
 *   --runTestsByPath tests/integration/seguridad/sucursalDelPinYResenas.http.integration.test.ts --ci --runInBand
 */
import type { Server } from 'http'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import type { StaffRole, VenueStatus } from '@prisma/client'
import app from '@/app'
import prisma from '@/utils/prismaClient'

const mockPublicarEnGoogle = jest.fn(async () => undefined)
jest.mock('@/services/googleBusinessProfile.service', () => ({
  ...jest.requireActual('@/services/googleBusinessProfile.service'),
  postReviewResponse: (...a: unknown[]) => mockPublicarEnGoogle(...(a as [])),
}))

let server: Server
let key: string
/** Norte y Sur son de la misma organización; Ajena es de otra. */
let norte: string
let sur: string
let ajena: string
let orgPropia: string
let orgAjena: string

beforeAll(async () => {
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})
afterAll(async () => {
  await new Promise<void>(listo => server.close(() => listo()))
})

beforeEach(async () => {
  mockPublicarEnGoogle.mockClear()
  key = `pinr-${process.pid}-${Date.now()}`
  const org = async (n: string) =>
    (
      await prisma.organization.create({
        data: { name: `${key}-${n}`, slug: `${key}-${n}`, email: `${key}-${n}@example.test`, phone: '5500000000' },
      })
    ).id
  const sede = async (organizationId: string, n: string) =>
    (
      await prisma.venue.create({
        data: { organizationId, name: `${key}-${n}`, slug: `${key}-${n}`, status: 'ACTIVE', googleBusinessProfileConnected: true },
      })
    ).id
  orgPropia = await org('propia')
  orgAjena = await org('ajena')
  norte = await sede(orgPropia, 'norte')
  sur = await sede(orgPropia, 'sur')
  ajena = await sede(orgAjena, 'ajena')
})
afterEach(async () => {
  const venueId = { in: [norte, sur, ajena] }
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.review.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  await prisma.staffOrganization.deleteMany({ where: { organizationId: { in: [orgPropia, orgAjena] } } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: { in: [orgPropia, orgAjena] } } })
  await prisma.staff.deleteMany({ where: { email: { startsWith: key } } })
})

/** Una persona con su puesto y su PIN en cada sucursal. */
async function persona(nombre: string, filas: Array<{ venueId: string; role: StaffRole; pin?: string; active?: boolean }>) {
  const { id } = await prisma.staff.create({
    data: {
      email: `${key}-${nombre}@example.test`,
      firstName: nombre,
      lastName: 'QA',
      active: true,
      password: await bcrypt.hash('Vieja-1234', 4),
    },
  })
  for (const f of filas) await prisma.staffVenue.create({ data: { staffId: id, active: true, ...f } })
  return id
}
const pinEn = async (staffId: string, venueId: string) =>
  (await prisma.staffVenue.findFirst({ where: { staffId, venueId }, select: { pin: true } }))?.pin
const token = (sub: string, venueId: string, role: StaffRole, extra: object = {}) =>
  jwt.sign({ sub, orgId: venueId === ajena ? orgAjena : orgPropia, venueId, role, ...extra }, process.env.ACCESS_TOKEN_SECRET as string, {
    expiresIn: '15m',
  })
const guardarPerfil = (tk: string, enPantalla: string, body: object) =>
  request(server).patch(`/api/v1/dashboard/${enPantalla}/account`).set('Authorization', `Bearer ${tk}`).send(body)

describe('D25 · el PIN de «Perfil» es de la sucursal en pantalla', () => {
  it('🔴 con la sesión en Norte y Sur en pantalla, cambia el de Sur y el de Norte no se mueve', async () => {
    const ana = await persona('ana', [
      { venueId: norte, role: 'WAITER', pin: '1111' },
      { venueId: sur, role: 'CASHIER', pin: '2222' },
    ])
    const r = await guardarPerfil(token(ana, norte, 'WAITER'), sur, { firstName: 'Ana María', pin: '4567' })
    expect(r.status).toBe(200)
    expect([await pinEn(ana, norte), await pinEn(ana, sur)]).toEqual(['1111', '4567'])
    expect((await prisma.staff.findUnique({ where: { id: ana } }))?.firstName).toBe('Ana María')
  })

  it('🔴 borrar el PIN borra el de la sucursal en pantalla', async () => {
    const ana = await persona('ana', [
      { venueId: norte, role: 'WAITER', pin: '1111' },
      { venueId: sur, role: 'CASHIER', pin: '2222' },
    ])
    expect((await guardarPerfil(token(ana, norte, 'WAITER'), sur, { pin: null })).status).toBe(200)
    expect([await pinEn(ana, norte), await pinEn(ana, sur)]).toEqual(['1111', null])
  })

  it('🔴 el PIN repetido se busca entre el equipo de la sucursal en pantalla', async () => {
    const ana = await persona('ana', [
      { venueId: norte, role: 'WAITER', pin: '1111' },
      { venueId: sur, role: 'CASHIER', pin: '2222' },
    ])
    await persona('beto', [{ venueId: sur, role: 'WAITER', pin: '4567' }])
    const r = await guardarPerfil(token(ana, norte, 'WAITER'), sur, { pin: '4567' })
    expect([r.status, r.body.message]).toEqual([400, 'Este PIN ya está en uso por otro miembro del equipo.'])
    expect(await pinEn(ana, sur)).toBe('2222')
  })

  it.each([
    ['no tiene ficha ahí', undefined],
    ['su ficha ahí está apagada', false],
  ])('🔴 la dueña que ve Sur pero %s: se le dice y no se guarda nada en ninguna', async (_, active) => {
    const duena = await persona('duena', [{ venueId: norte, role: 'OWNER', pin: '1111' }])
    await prisma.staffOrganization.create({ data: { staffId: duena, organizationId: orgPropia, role: 'OWNER', isActive: true } })
    if (active === false) await prisma.staffVenue.create({ data: { staffId: duena, venueId: sur, role: 'OWNER', pin: '2222', active } })
    const r = await guardarPerfil(token(duena, norte, 'OWNER'), sur, { firstName: 'Otra', pin: '4567' })
    expect(r.status).toBe(400)
    expect(r.body.message).toContain('equipo de esta sucursal')
    expect([await pinEn(duena, norte), (await pinEn(duena, sur)) ?? null]).toEqual(['1111', active === false ? '2222' : null])
    expect((await prisma.staff.findUnique({ where: { id: duena } }))?.firstName).toBe('duena')
  })

  it('🔴 una sucursal donde no trabaja: 403, y ni su PIN ni el de nadie cambia', async () => {
    const ana = await persona('ana', [{ venueId: norte, role: 'WAITER', pin: '1111' }])
    const r = await guardarPerfil(token(ana, norte, 'WAITER'), ajena, { pin: '4567' })
    expect(r.status).toBe(403)
    expect(await pinEn(ana, norte)).toBe('1111')
  })

  it('una sesión abierta con PIN en un aparato es de una sola sucursal: no cambia el PIN de otra', async () => {
    const ana = await persona('ana', [
      { venueId: norte, role: 'WAITER', pin: '1111' },
      { venueId: sur, role: 'CASHIER', pin: '2222' },
    ])
    expect((await guardarPerfil(token(ana, norte, 'WAITER', { origen: 'POS' }), sur, { pin: '4567' })).status).not.toBe(200)
    expect([await pinEn(ana, norte), await pinEn(ana, sur)]).toEqual(['1111', '2222'])
  })

  // hz:adc7c2e8:D1: si dice que no se guardó, no se guardó nada.
  const OCUPADO = [400, 'Este PIN ya está en uso por otro miembro del equipo.']
  it.each([
    ['otra persona del equipo', true],
    ['una ficha apagada (la base también la cuenta)', false],
  ])('🔴 con un PIN que tiene %s, no se guarda ni el nombre ni el teléfono ni la contraseña', async (_, active) => {
    const ana = await persona('ana', [{ venueId: sur, role: 'CASHIER', pin: '2222' }])
    await persona('beto', [{ venueId: sur, role: 'WAITER', pin: '4567', active }])
    const antes = await prisma.staff.findUniqueOrThrow({ where: { id: ana } })
    const r = await guardarPerfil(token(ana, sur, 'CASHIER'), sur, {
      firstName: 'Otra',
      phone: '5512345678',
      old_password: 'Vieja-1234',
      password: 'Nueva-Clave-5678',
      pin: '4567',
    })
    expect([r.status, r.body.message]).toEqual(OCUPADO)
    expect(await prisma.staff.findUniqueOrThrow({ where: { id: ana } })).toEqual(antes)
    expect(await pinEn(ana, sur)).toBe('2222')
  })

  it('🔴 dos personas ponen el mismo PIN a la vez: gana una y a la otra no se le guarda nada', async () => {
    const dos = [
      await persona('ana', [{ venueId: sur, role: 'CASHIER', pin: '2222' }]),
      await persona('beto', [{ venueId: sur, role: 'CASHIER', pin: '3333' }]),
    ]
    // Las dos revisan antes de que cualquiera guarde: así la que decide es la base.
    const buscar = prisma.staffVenue.findFirst.bind(prisma.staffVenue)
    let revisaron = 0
    let abrir: () => void
    const ambas = new Promise<void>(listo => (abrir = listo))
    const espia = jest.spyOn(prisma.staffVenue, 'findFirst').mockImplementation((async (args: any) => {
      const fila = await buscar(args)
      if (args?.where?.pin === '4567') {
        if (++revisaron === 2) abrir()
        await ambas
      }
      return fila
    }) as any)
    const r = await Promise.all(dos.map(id => guardarPerfil(token(id, sur, 'CASHIER'), sur, { firstName: 'Nuevo', pin: '4567' }))).finally(
      () => espia.mockRestore(),
    )
    expect(revisaron).toBe(2)
    expect(r.map(x => x.status).sort()).toEqual([200, 400])
    const pierde = r[0].status === 400 ? 0 : 1
    expect(r[pierde].body.message).toBe(OCUPADO[1])
    expect((await prisma.staff.findUnique({ where: { id: dos[pierde] } }))?.firstName).toBe(['ana', 'beto'][pierde])
    expect(await pinEn(dos[pierde], sur)).toBe(['2222', '3333'][pierde])
    expect(await pinEn(dos[1 - pierde], sur)).toBe('4567')
  })

  describe('regresión: lo que es de la persona no depende de la sucursal', () => {
    it('con una sucursal suspendida de otra organización en pantalla, su teléfono y su contraseña se siguen guardando', async () => {
      const ana = await persona('ana', [
        { venueId: norte, role: 'WAITER', pin: '1111' },
        { venueId: ajena, role: 'OWNER' },
      ])
      await prisma.venue.update({ where: { id: ajena }, data: { status: 'SUSPENDED' as VenueStatus } })
      expect((await guardarPerfil(token(ana, norte, 'WAITER'), ajena, { phone: '5512345678' })).status).toBe(200)
      const r = await guardarPerfil(token(ana, norte, 'WAITER'), ajena, { old_password: 'Vieja-1234', password: 'Nueva-Clave-5678' })
      expect(r.status).toBe(200)
      const guardada = await prisma.staff.findUniqueOrThrow({ where: { id: ana } })
      expect(guardada.phone).toBe('5512345678')
      expect(await bcrypt.compare('Nueva-Clave-5678', guardada.password!)).toBe(true)
    })

    it('un panel viejo reenvía su PIN de 8 de Sur al cambiar el teléfono: guarda y no mueve ningún PIN', async () => {
      const ana = await persona('ana', [
        { venueId: norte, role: 'WAITER', pin: '1111' },
        { venueId: sur, role: 'CASHIER', pin: '12345678' },
      ])
      expect((await guardarPerfil(token(ana, norte, 'WAITER'), sur, { phone: '5512345678', pin: '12345678' })).status).toBe(200)
      expect([await pinEn(ana, norte), await pinEn(ana, sur)]).toEqual(['1111', '12345678'])
    })

    it('con la misma sucursal en la sesión y en pantalla, el PIN cambia como siempre', async () => {
      const ana = await persona('ana', [{ venueId: norte, role: 'WAITER', pin: '1111' }])
      expect((await guardarPerfil(token(ana, norte, 'WAITER'), norte, { pin: '4567' })).status).toBe(200)
      expect(await pinEn(ana, norte)).toBe('4567')
    })
  })
})

// Cada prueba estrena personas, así que estrena cuenta. Todas llaman desde la misma IP.
describe('hz:4c6cc82a:D9 · cambiar el PIN propio: 10 veces en 24 horas por persona', () => {
  const TOPE =
    'No se guardó nada: probaste demasiados PIN. Deja el que tenías para guardar lo demás. Podrás cambiarlo en 24 horas o pedírselo a tu gerente.'
  const enNorte = (id: string, body: object) => guardarPerfil(token(id, norte, 'WAITER'), norte, body)
  /** Cambia el PIN `veces` veces, yendo y viniendo entre dos. Deja puesto 7001 o 7002. */
  const cambiar = async (id: string, veces: number) => {
    const estados = []
    for (let i = 1; i <= veces; i++) estados.push((await enNorte(id, { pin: i % 2 ? '7001' : '7002' })).status)
    return estados
  }

  it('🔴 cuentan los guardados, los repetidos y los que no se guardan por otra cosa; el siguiente se frena y no guarda nada', async () => {
    const ana = await persona('ana', [{ venueId: norte, role: 'WAITER', pin: '1111' }])
    await persona('beto', [{ venueId: norte, role: 'WAITER', pin: '4567' }])
    expect(await cambiar(ana, 6)).toEqual(Array(6).fill(200))
    for (let i = 0; i < 3; i++) expect((await enNorte(ana, { pin: '4567' })).status).toBe(400)
    const mala = await enNorte(ana, { pin: '7009', old_password: 'No-es-esta-1', password: 'Nueva-Clave-5678' })
    expect([mala.status, mala.body.message]).toEqual([400, 'La contraseña actual es incorrecta.'])

    for (const pin of ['4567', '7010']) {
      const r = await enNorte(ana, { firstName: 'Otra', pin })
      expect([r.status, r.body.code, r.body.message]).toEqual([429, 'RATE_LIMIT_EXCEEDED', TOPE])
      expect(r.body.retryAfter).toBeGreaterThan(24 * 3600 - 60)
      expect(r.body.retryAfter).toBeLessThanOrEqual(24 * 3600)
    }
    expect(await pinEn(ana, norte)).toBe('7002')
    expect((await prisma.staff.findUnique({ where: { id: ana } }))?.firstName).toBe('ana')
  })

  it('con el tope agotado, lo demás se sigue guardando: sin PIN, con el que ya tiene y al borrarlo', async () => {
    const ana = await persona('ana', [{ venueId: norte, role: 'WAITER', pin: '1111' }])
    await cambiar(ana, 10)
    expect((await enNorte(ana, { pin: '7001' })).status).toBe(429)
    expect((await enNorte(ana, { firstName: 'Ana María', phone: '5512345678' })).status).toBe(200)
    expect((await enNorte(ana, { lastName: 'Ruiz', pin: '7002' })).status).toBe(200)
    expect((await enNorte(ana, { pin: null })).status).toBe(200)
    expect((await enNorte(ana, { pin: '7002' })).status).toBe(429)
    expect((await enNorte(ana, { old_password: 'Vieja-1234', password: 'Nueva-Clave-5678' })).status).toBe(200)
    expect(await prisma.staff.findUnique({ where: { id: ana } })).toMatchObject({
      firstName: 'Ana María',
      lastName: 'Ruiz',
      phone: '5512345678',
    })
  })

  it('reenviar el PIN que ya tiene, o cambiar otra cosa, no gasta', async () => {
    const ana = await persona('ana', [{ venueId: norte, role: 'WAITER', pin: '1111' }])
    for (let i = 0; i < 12; i++) expect((await enNorte(ana, i % 2 ? { pin: '1111' } : { firstName: `Ana ${i}` })).status).toBe(200)
    expect(await cambiar(ana, 10)).toEqual(Array(10).fill(200))
  })

  it('la cuenta es de la persona: sigue en otra sucursal y en otra sesión, y no estorba a quien comparte su red', async () => {
    const ana = await persona('ana', [
      { venueId: norte, role: 'WAITER', pin: '1111' },
      { venueId: sur, role: 'CASHIER', pin: '2222' },
    ])
    const beto = await persona('beto', [{ venueId: norte, role: 'WAITER', pin: '3333' }])
    await cambiar(ana, 10)
    expect((await guardarPerfil(token(ana, norte, 'WAITER'), sur, { pin: '4567' })).status).toBe(429)
    expect((await guardarPerfil(token(ana, sur, 'CASHIER', { origen: 'POS' }), sur, { pin: '4567' })).status).toBe(429)
    expect(await pinEn(ana, sur)).toBe('2222')
    expect((await enNorte(beto, { pin: '4567' })).status).toBe(200)
  })

  it('🔴 quince a la vez: sólo diez se revisan', async () => {
    const ana = await persona('ana', [{ venueId: norte, role: 'WAITER', pin: '1111' }])
    await persona('beto', [{ venueId: norte, role: 'WAITER', pin: '4567' }])
    const r = await Promise.all(Array.from({ length: 15 }, () => enNorte(ana, { pin: '4567' })))
    expect(r.map(x => x.status).sort()).toEqual([...Array(10).fill(400), ...Array(5).fill(429)])
  })

  it('a las 24 horas puede otra vez, y el aviso dice lo que falta', async () => {
    const ana = await persona('ana', [{ venueId: norte, role: 'WAITER', pin: '1111' }])
    await cambiar(ana, 10)
    const real = Date.now
    const enHoras = (h: number) => jest.spyOn(Date, 'now').mockImplementation(() => real.call(Date) + h * 3600_000)
    try {
      enHoras(23.5)
      expect((await enNorte(ana, { pin: '7001' })).body.message).toContain('Podrás cambiarlo en 1 hora o ')
      enHoras(24.1)
      expect((await enNorte(ana, { pin: '7001' })).status).toBe(200)
    } finally {
      jest.restoreAllMocks()
    }
  })
})

describe('D26 · una reseña sólo la responde su negocio', () => {
  const resena = (venueId: string) =>
    prisma.review.create({ data: { venueId, overallRating: 5, comment: 'Muy bien', source: 'GOOGLE', externalId: `${key}-${venueId}` } })
  const llamar = (tk: string, id: string, accion: string, body: object, enPantalla?: string) => {
    const r = request(server).post(`/api/v1/dashboard/reviews/${id}/${accion}`).set('Authorization', `Bearer ${tk}`)
    return (enPantalla ? r.set('x-venue-id', enPantalla) : r).send(body)
  }
  const acciones: Array<[string, object]> = [
    ['generate-response', {}],
    ['submit-response', { responseText: 'Gracias por venir' }],
    ['response-feedback', { trainingDataId: 't', feedback: 'positive' }],
  ]

  it.each(acciones)('🔴 %s con el id de la reseña de otro negocio: 404, no se escribe ni se publica en Google', async (accion, body) => {
    const duena = await persona('duena', [{ venueId: norte, role: 'OWNER' }])
    const { id } = await resena(ajena)
    expect((await llamar(token(duena, norte, 'OWNER'), id, accion, body)).status).toBe(404)
    expect(await prisma.review.findUnique({ where: { id } })).toMatchObject({ responseText: null, respondedAt: null })
    expect(mockPublicarEnGoogle).not.toHaveBeenCalled()
  })

  it('🔴 quien responde en Norte pero en Sur es mesera no responde la de Sur, ni diciendo que está en Norte', async () => {
    const ana = await persona('ana', [
      { venueId: norte, role: 'OWNER' },
      { venueId: ajena, role: 'WAITER' },
    ])
    const { id } = await resena(ajena)
    expect((await llamar(token(ana, norte, 'OWNER'), id, 'submit-response', { responseText: 'x' }, norte)).status).toBe(404)
    expect((await llamar(token(ana, norte, 'OWNER'), id, 'submit-response', { responseText: 'x' }, ajena)).status).toBe(403)
    expect((await prisma.review.findUnique({ where: { id } }))?.responseText).toBeNull()
  })

  it.each(acciones)('%s con la de la sucursal en pantalla funciona, aunque la sesión sea de otra', async (accion, body) => {
    const duena = await persona('duena', [
      { venueId: norte, role: 'OWNER' },
      { venueId: sur, role: 'OWNER' },
    ])
    const { id, externalId } = await resena(sur)
    expect((await llamar(token(duena, norte, 'OWNER'), id, accion, body, sur)).status).toBe(200)
    if (accion !== 'submit-response') return
    expect((await prisma.review.findUnique({ where: { id } }))?.responseText).toBe('Gracias por venir')
    expect(mockPublicarEnGoogle).toHaveBeenCalledWith(sur, externalId, 'Gracias por venir')
  })
})
