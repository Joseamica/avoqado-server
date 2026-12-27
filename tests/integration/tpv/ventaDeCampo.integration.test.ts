/**
 * La venta del celular (App de campo, bloque 0, Tarea 4) por la RUTA real (app + token) y contra Postgres REAL.
 *
 * Lo que el unit no puede probar: los dos únicos de la ficha en la base, la transacción de `sellSerializedItem` que se
 * revierte con el gancho, el cobro idempotente por la llave y que la venta deja lo MISMO que una de la PAX. Al final, la
 * ruta de la PAX (`/tpv/serialized-inventory/sell` + su cobro) sigue respondiendo como siempre.
 *
 * Correr (va a la nube con su base propia; nunca contra av-db-25):
 *   AVQ_TREE=<worktree> ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration \
 *     --testPathPattern "tpv/ventaDeCampo" --detectOpenHandles=false --ci
 */
import type { Server } from 'http'
import { randomUUID } from 'crypto'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { mismoNombre } from '@/utils/mismoNombre'
import { generateAccessToken } from '@/security'
import { revocarSesionesDelCelular } from '@/services/tpv/campo/celular/sesionDeCelular'
import { crearCelularConSesion } from '../../helpers/celularDeCampo'
import { moduleService } from '@/services/modules/module.service'
import { serializedInventoryService } from '@/services/serialized-inventory/serializedInventory.service'
import * as pagos from '@/services/tpv/payment.tpv.service'
import { addSerializedItemToOrder } from '@/services/tpv/order.tpv.service'
import { esperarAQueAlguienEspereA, pidDe } from '../giftCards/sembrarTarjetasDeRegalo'

jest.setTimeout(120000)

const sufijo = randomUUID().slice(0, 8)
let server: Server
let orgId: string
let venueId: string
let otraSucursalId: string
let promotorId: string
let otroPromotorId: string
let categoriaDeCaja: string // «de caja»: precio sugerido $0
let categoria100: string

/** Token de la API (como el de la PAX) para las rutas de la TPV. */
const token = () =>
  jwt.sign({ sub: promotorId, orgId, venueId, role: 'CASHIER' }, process.env.ACCESS_TOKEN_SECRET as string, { expiresIn: '15m' })
/** Las rutas del celular entran con la sesión del celular (bloque 1). */
let sesionDelCelular: string
let celularId: string

const vender = (body: Record<string, unknown>, sucursal = venueId, conToken = sesionDelCelular) =>
  request(server).post(`/api/v1/tpv/campo/venues/${sucursal}/ventas`).set('Authorization', `Bearer ${conToken}`).send(body)

let consecutivo = 0
/** Una SIM ya aceptada por el promotor (custodia en ENFORCE), como la tendría en su celular. */
async function nuevaSim(categoryId: string, extra: Record<string, unknown> = {}) {
  consecutivo += 1
  const serialNumber = `8952${String(Date.now()).slice(-9)}${String(consecutivo).padStart(6, '0')}`
  return prisma.serializedItem.create({
    data: {
      venueId,
      categoryId,
      serialNumber,
      createdBy: promotorId,
      custodyState: 'PROMOTER_HELD',
      assignedPromoterId: promotorId,
      ...extra,
    },
  })
}

const ventaDe = (serialNumber: string, extra: Record<string, unknown> = {}) => ({
  llave: randomUUID(),
  serialNumber,
  precioVisto: 0,
  ...extra,
})

/** Lo que quedó en Postgres para una SIM y su llave. */
async function filas(serialNumber: string, llave: string) {
  const [ordenes, cobros, fichas] = await Promise.all([
    prisma.order.findMany({ where: { venueId, items: { some: { productSku: serialNumber } } }, include: { items: true } }),
    prisma.payment.findMany({ where: { venueId, idempotencyKey: llave } }),
    prisma.ventaDeCampo.findMany({ where: { llave } }),
  ])
  const evidencias = await prisma.saleVerification.findMany({ where: { paymentId: { in: cobros.map(c => c.id) } } })
  return { ordenes, cobros, fichas, evidencias }
}

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `Campo ${sufijo}`, email: `campo-${sufijo}@example.test`, phone: '5500000000', simCustodyEnforcementMode: 'ENFORCE' },
    })
  ).id
  venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: `Campo ${sufijo}`, slug: `campo-${sufijo}` } })).id
  otraSucursalId = (await prisma.venue.create({ data: { organizationId: orgId, name: `Campo B ${sufijo}`, slug: `campo-b-${sufijo}` } })).id
  promotorId = (
    await prisma.staff.create({
      data: {
        email: `campo-promotor-${sufijo}@example.test`,
        firstName: 'Promotor',
        lastName: 'Campo',
        organizations: { create: { organizationId: orgId, role: 'MEMBER', isPrimary: true, isActive: true } },
        // Dado de baja en la otra sucursal: su token sigue vivo, pero ahí ya no vende.
        venues: {
          create: [
            { venueId, role: 'CASHIER', active: true },
            { venueId: otraSucursalId, role: 'CASHIER', active: false },
          ],
        },
      },
    })
  ).id
  otroPromotorId = (
    await prisma.staff.create({
      data: {
        email: `campo-otro-${sufijo}@example.test`,
        firstName: 'Otro',
        lastName: 'Promotor',
        organizations: { create: { organizationId: orgId, role: 'MEMBER', isPrimary: true, isActive: true } },
        venues: { create: { venueId, role: 'CASHIER', active: true } },
      },
    })
  ).id
  const conSesion = await crearCelularConSesion({ staffId: promotorId, organizationId: orgId, venueId, role: 'CASHIER' })
  sesionDelCelular = conSesion.token
  celularId = conSesion.celular.id
  categoriaDeCaja = (await prisma.itemCategory.create({ data: { venueId, name: 'Chip de caja', suggestedPrice: 0 } })).id
  categoria100 = (await prisma.itemCategory.create({ data: { venueId, name: 'Chip Negra', suggestedPrice: 100 } })).id
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})

beforeEach(() => jest.spyOn(moduleService, 'isModuleEnabled').mockResolvedValue(true))
afterEach(() => jest.restoreAllMocks())

afterAll(async () => {
  await new Promise<void>(listo => server.close(() => listo()))
  const sucursales = [venueId, otraSucursalId]
  await prisma.ventaDeCampo.deleteMany({ where: { venueId: { in: sucursales } } })
  await prisma.celularDeCampo.deleteMany({ where: { organizationId: orgId } })
  await prisma.refreshGrant.deleteMany({ where: { session: { staffId: { in: [promotorId, otroPromotorId] } } } })
  await prisma.session.deleteMany({ where: { staffId: { in: [promotorId, otroPromotorId] } } })
  await prisma.activityLog.deleteMany({ where: { venueId: { in: sucursales } } })
  await prisma.saleVerification.deleteMany({ where: { venueId } })
  await prisma.payment.deleteMany({ where: { venueId } })
  await prisma.serializedItem.deleteMany({ where: { venueId } })
  await prisma.orderAction.deleteMany({ where: { order: { venueId } } })
  await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.itemCategory.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId: { in: sucursales } } })
  await prisma.staffOrganization.deleteMany({ where: { organizationId: orgId } })
  await prisma.staff.deleteMany({ where: { id: { in: [promotorId, otroPromotorId] } } })
  await prisma.venue.deleteMany({ where: { id: { in: sucursales } } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

describe('POST /tpv/campo/venues/:venueId/ventas', () => {
  it('una venta «de caja» deja UNA orden, UN cobro CASH de $0 con la llave, la SIM vendida en su renglón y la evidencia con la hora del celular; la misma llave otra vez devuelve lo mismo', async () => {
    const sim = await nuevaSim(categoriaDeCaja)
    const hora = new Date(Date.now() - 3 * 60 * 60 * 1000)
    // Como lo teclearía una persona: con espacios (se normaliza a como lo guarda el inventario).
    const tecleado = `${sim.serialNumber.slice(0, 8)} ${sim.serialNumber.slice(8)}`
    const cuerpo = ventaDe(tecleado, { ocurrioAt: hora.toISOString(), origenHora: 'RELOJ_ANCLADO' })

    const res = await vender(cuerpo)

    expect(res.status).toBe(201)
    expect(res.body).toEqual({
      orderId: expect.any(String),
      paymentId: expect.any(String),
      saleVerificationId: expect.any(String),
      repetida: false,
      precio: '0.00',
      hora: hora.toISOString(),
    })
    const { ordenes, cobros, fichas, evidencias } = await filas(sim.serialNumber, cuerpo.llave)
    expect(ordenes).toHaveLength(1)
    expect(ordenes[0]).toMatchObject({ id: res.body.orderId, paymentStatus: 'PAID', createdById: promotorId, terminalId: null })
    expect(ordenes[0].items).toHaveLength(1)
    expect(cobros).toHaveLength(1)
    expect(cobros[0]).toMatchObject({ id: res.body.paymentId, orderId: res.body.orderId, method: 'CASH', status: 'COMPLETED' })
    expect(Number(cobros[0].amount)).toBe(0)
    const vendida = await prisma.serializedItem.findUniqueOrThrow({ where: { id: sim.id } })
    expect(vendida).toMatchObject({ status: 'SOLD', orderItemId: ordenes[0].items[0].id })
    expect(evidencias).toHaveLength(1)
    expect(evidencias[0]).toMatchObject({
      id: res.body.saleVerificationId,
      status: 'PENDING',
      staffId: promotorId,
      serialNumbers: [sim.serialNumber],
    })
    expect(evidencias[0].createdAt.toISOString()).toBe(hora.toISOString())
    expect(fichas).toHaveLength(1)
    // Completa: la SIM ya está vendida y la ficha suelta su reclamo (si regresa, se puede volver a vender).
    expect(fichas[0]).toMatchObject({ estado: 'COMPLETA', serializedItemId: null, origenHora: 'RELOJ_ANCLADO', ocupacion: null })
    expect(fichas[0].celularId).toBe(celularId) // bloque 1: la ficha dice qué celular la mandó

    const otra = await vender(cuerpo)
    expect(otra.status).toBe(200)
    expect(otra.body).toEqual({ ...res.body, repetida: true })
    const despues = await filas(sim.serialNumber, cuerpo.llave)
    expect([despues.ordenes.length, despues.cobros.length, despues.fichas.length, despues.evidencias.length]).toEqual([1, 1, 1, 1])
  })

  it('dos llamadas a la vez con la misma llave dejan una sola venta', async () => {
    const sim = await nuevaSim(categoriaDeCaja)
    const cuerpo = ventaDe(sim.serialNumber)

    const [a, b] = await Promise.all([vender(cuerpo), vender(cuerpo)])

    // Una gana (201). La otra: 409 VENTA_EN_PROCESO, o 200 repetida si llegó cuando la primera ya había terminado.
    const [ganadora, otra] = a.status === 201 ? [a, b] : [b, a]
    expect(ganadora.status).toBe(201)
    expect([otra.status, otra.body.code ?? otra.body.repetida]).toEqual(otra.status === 409 ? [409, 'VENTA_EN_PROCESO'] : [200, true])
    const reintento = await vender(cuerpo)
    expect(reintento.status).toBe(200)
    expect(reintento.body.repetida).toBe(true)
    const { ordenes, cobros, fichas, evidencias } = await filas(sim.serialNumber, cuerpo.llave)
    expect([ordenes.length, cobros.length, fichas.length, evidencias.length]).toEqual([1, 1, 1, 1])
    expect(reintento.body.orderId).toBe(ordenes[0].id)
  })

  it('dos llaves distintas con la misma SIM a la vez: una vende y la otra se rechaza sin dejar nada', async () => {
    const sim = await nuevaSim(categoriaDeCaja)
    const [cuerpoA, cuerpoB] = [ventaDe(sim.serialNumber), ventaDe(sim.serialNumber)]

    const [a, b] = await Promise.all([vender(cuerpoA), vender(cuerpoB)])

    const [ganadora, otra] = a.status === 201 ? [a, b] : [b, a]
    expect(ganadora.status).toBe(201)
    // Lo normal: la otra choca con el reclamo de la SIM. Si la primera ya terminó (o la cerró entre los dos escaneos): SIM vendida.
    // Y con la custodia en ENFORCE, si la escaneó disponible y revisó la custodia después de que la primera la marcó: la custodia.
    expect([
      [409, 'SIM_EN_OTRA_VENTA'],
      [409, 'SIM_YA_VENDIDA'],
      [409, 'SIM_NOT_ACCEPTED'],
    ]).toContainEqual([otra.status, otra.body.code])
    const [deA, deB] = await Promise.all([filas(sim.serialNumber, cuerpoA.llave), filas(sim.serialNumber, cuerpoB.llave)])
    expect(deA.ordenes).toHaveLength(1) // por la SIM: la misma lista en las dos
    expect(deA.cobros.length + deB.cobros.length).toBe(1)
    expect(deA.fichas.length + deB.fichas.length).toBe(1)
    expect((await prisma.serializedItem.findUniqueOrThrow({ where: { id: sim.id } })).status).toBe('SOLD')
  })

  it('el cobro se cae una vez tras crear la venta: el reintento cobra ESA orden', async () => {
    const sim = await nuevaSim(categoriaDeCaja)
    const cuerpo = ventaDe(sim.serialNumber)
    jest.spyOn(pagos, 'recordOrderPayment').mockRejectedValueOnce(new Error('se cortó la conexión'))

    const caida = await vender(cuerpo)
    expect(caida.status).toBe(500)
    const aMedias = await filas(sim.serialNumber, cuerpo.llave)
    expect(aMedias.ordenes).toHaveLength(1)
    expect(aMedias.cobros).toHaveLength(0)
    expect(aMedias.fichas[0]).toMatchObject({ estado: 'EN_CURSO', orderId: aMedias.ordenes[0].id, paymentId: null, ocupacion: null })

    const reintento = await vender(cuerpo)
    expect(reintento.status).toBe(201)
    expect(reintento.body.orderId).toBe(aMedias.ordenes[0].id)
    const { ordenes, cobros } = await filas(sim.serialNumber, cuerpo.llave)
    expect(ordenes).toHaveLength(1)
    expect(cobros).toHaveLength(1)
    expect(cobros[0].orderId).toBe(ordenes[0].id)
  })

  // Codex C1: entre la caída y el reintento cambió lo de HOY; sin dinero, el reintento lo revisa otra vez y limpia.
  it.each([
    [
      'el precio de su categoría',
      async (sim: { id: string; categoryId: string }) => {
        await prisma.itemCategory.update({ where: { id: sim.categoryId }, data: { suggestedPrice: 50 } })
      },
      422,
      'PRECIO_CAMBIO',
    ],
    [
      'la custodia de la SIM',
      async (sim: { id: string }) => {
        await prisma.serializedItem.update({ where: { id: sim.id }, data: { assignedPromoterId: otroPromotorId } })
      },
      409,
      'SIM_NOT_ACCEPTED',
    ],
  ])(
    'el cobro se cae y luego cambia %s: el reintento sale con el rechazo, la orden cancelada y sin ficha',
    async (_n, cambiar, status, code) => {
      const categoria = await prisma.itemCategory.create({ data: { venueId, name: `Chip que cambia ${randomUUID()}`, suggestedPrice: 0 } })
      const sim = await nuevaSim(categoria.id)
      const cuerpo = ventaDe(sim.serialNumber)
      jest.spyOn(pagos, 'recordOrderPayment').mockRejectedValueOnce(new Error('se cortó la conexión'))
      expect((await vender(cuerpo)).status).toBe(500)
      const aMedias = await filas(sim.serialNumber, cuerpo.llave)
      expect(aMedias.fichas[0]).toMatchObject({ estado: 'EN_CURSO', orderId: aMedias.ordenes[0].id, paymentId: null })

      await cambiar(sim)
      const reintento = await vender(cuerpo)

      expect(reintento.status).toBe(status)
      expect(reintento.body.code).toBe(code)
      const { ordenes, cobros, fichas } = await filas(sim.serialNumber, cuerpo.llave)
      expect(ordenes).toHaveLength(1)
      expect(ordenes[0].status).toBe('CANCELLED')
      expect([cobros.length, fichas.length]).toEqual([0, 0])
      expect((await prisma.serializedItem.findUniqueOrThrow({ where: { id: sim.id } })).status).toBe('AVAILABLE')
    },
  )

  it('Codex r2 #1: la petición vieja cobra ESTA orden con la llave justo antes del escaneo del reintento → el reintento completa la venta, no la rechaza', async () => {
    const sim = await nuevaSim(categoriaDeCaja)
    const cuerpo = ventaDe(sim.serialNumber)
    jest.spyOn(pagos, 'recordOrderPayment').mockRejectedValueOnce(new Error('se cortó la conexión'))
    expect((await vender(cuerpo)).status).toBe(500)
    const orderId = (await filas(sim.serialNumber, cuerpo.llave)).ordenes[0].id

    // Entre la primera revisión del reintento (sin cobro) y su escaneo, «A» cobra esa orden con la llave y marca la SIM.
    const escaneoReal = serializedInventoryService.scan.bind(serializedInventoryService)
    jest.spyOn(serializedInventoryService, 'scan').mockImplementationOnce(async (...args) => {
      const cobroDeA = await request(server)
        .post(`/api/v1/tpv/venues/${venueId}/orders/${orderId}`)
        .set('Authorization', `Bearer ${token()}`)
        .send({
          venueId,
          amount: 0,
          tip: 0,
          status: 'COMPLETED',
          method: 'CASH',
          source: 'TPV',
          splitType: 'FULLPAYMENT',
          staffId: promotorId,
          idempotencyKey: cuerpo.llave,
          serialNumbers: [sim.serialNumber],
          isPortabilidad: false,
        })
      expect(cobroDeA.status).toBe(201)
      return escaneoReal(...args)
    })

    const reintento = await vender(cuerpo)

    expect(reintento.status).toBe(201)
    expect(reintento.body).toMatchObject({ orderId, repetida: false })
    const { ordenes, cobros, fichas, evidencias } = await filas(sim.serialNumber, cuerpo.llave)
    expect(ordenes).toHaveLength(1)
    expect(ordenes[0].status).not.toBe('CANCELLED')
    expect(cobros).toHaveLength(1)
    expect(reintento.body.paymentId).toBe(cobros[0].id)
    expect(fichas[0]).toMatchObject({ estado: 'COMPLETA', paymentId: cobros[0].id })
    expect(evidencias).toHaveLength(1)
    expect((await prisma.serializedItem.findUniqueOrThrow({ where: { id: sim.id } })).status).toBe('SOLD')
  })

  it('la SIM no se marcó (el cobro se tragó el error): el reintento la marca en su renglón', async () => {
    const sim = await nuevaSim(categoriaDeCaja)
    const cuerpo = ventaDe(sim.serialNumber)
    // 1ª: la que hace el cobro tras su commit (se la traga). 2ª: la del paso 7.
    jest
      .spyOn(serializedInventoryService, 'markAsSold')
      .mockRejectedValueOnce(new Error('lector ocupado'))
      .mockRejectedValueOnce(new Error('lector ocupado'))

    const caida = await vender(cuerpo)
    expect(caida.status).toBe(500)
    expect((await prisma.serializedItem.findUniqueOrThrow({ where: { id: sim.id } })).status).toBe('AVAILABLE')
    const aMedias = await filas(sim.serialNumber, cuerpo.llave)
    expect(aMedias.cobros).toHaveLength(1)
    expect(aMedias.fichas[0]).toMatchObject({ paymentId: aMedias.cobros[0].id, ocupacion: null })

    const reintento = await vender(cuerpo)
    expect(reintento.status).toBe(201)
    const { ordenes, cobros } = await filas(sim.serialNumber, cuerpo.llave)
    expect(cobros).toHaveLength(1)
    expect(await prisma.serializedItem.findUniqueOrThrow({ where: { id: sim.id } })).toMatchObject({
      status: 'SOLD',
      orderItemId: ordenes[0].items[0].id,
    })
  })

  it('una SIM en custodia de otra persona → 409 SIM_NOT_ACCEPTED y ninguna fila', async () => {
    const sim = await nuevaSim(categoriaDeCaja, { assignedPromoterId: otroPromotorId })
    const cuerpo = ventaDe(sim.serialNumber)

    const res = await vender(cuerpo)

    expect(res.status).toBe(409)
    expect(res.body.code).toBe('SIM_NOT_ACCEPTED')
    const { ordenes, cobros, fichas } = await filas(sim.serialNumber, cuerpo.llave)
    expect([ordenes.length, cobros.length, fichas.length]).toEqual([0, 0, 0])
  })

  it('un precio distinto al de hoy → 422 PRECIO_CAMBIO con precioActual y ninguna fila', async () => {
    const sim = await nuevaSim(categoria100)
    const cuerpo = ventaDe(sim.serialNumber, { precioVisto: 90 })

    const res = await vender(cuerpo)

    expect(res.status).toBe(422)
    expect(res.body).toMatchObject({ code: 'PRECIO_CAMBIO', precioActual: '100.00' })
    const { ordenes, cobros, fichas } = await filas(sim.serialNumber, cuerpo.llave)
    expect([ordenes.length, cobros.length, fichas.length]).toEqual([0, 0, 0])
  })

  it('las ventas se deshabilitan entre la venta y el cobro: la orden se cancela, no queda ficha y sale el rechazo', async () => {
    const sim = await nuevaSim(categoriaDeCaja)
    const cuerpo = ventaDe(sim.serialNumber)
    const real = pagos.recordOrderPayment
    jest.spyOn(pagos, 'recordOrderPayment').mockImplementationOnce(async (...args) => {
      await prisma.venue.update({ where: { id: venueId }, data: { salesEnabled: false } })
      return real(...args)
    })

    try {
      const res = await vender(cuerpo)
      expect(res.status).toBe(403)
      expect(res.body.code).toBe('VENUE_SALES_DISABLED')
    } finally {
      await prisma.venue.update({ where: { id: venueId }, data: { salesEnabled: true } })
    }
    const { ordenes, cobros, fichas } = await filas(sim.serialNumber, cuerpo.llave)
    expect(ordenes).toHaveLength(1)
    expect(ordenes[0].status).toBe('CANCELLED')
    expect(cobros).toHaveLength(0)
    expect(fichas).toHaveLength(0)
    expect((await prisma.serializedItem.findUniqueOrThrow({ where: { id: sim.id } })).status).toBe('AVAILABLE')
  })

  it('alguien cancela la cuenta entre la venta y el cobro: el efectivo NO la reabre; sale VENTA_EN_PROCESO y el reintento vende de nuevo', async () => {
    const sim = await nuevaSim(categoriaDeCaja)
    const cuerpo = ventaDe(sim.serialNumber)
    const real = pagos.recordOrderPayment
    let cancelada = ''
    jest.spyOn(pagos, 'recordOrderPayment').mockImplementationOnce(async (...args) => {
      cancelada = args[1] // el panel (o un trabajador viejo) la cancela justo antes del cobro
      await prisma.order.update({ where: { id: cancelada }, data: { status: 'CANCELLED' } })
      return real(...args)
    })

    const res = await vender(cuerpo)

    expect(res.status).toBe(409)
    expect(res.body.code).toBe('VENTA_EN_PROCESO')
    expect(await prisma.payment.count({ where: { orderId: cancelada } })).toBe(0)
    expect((await prisma.order.findUniqueOrThrow({ where: { id: cancelada } })).status).toBe('CANCELLED')
    expect(await prisma.ventaDeCampo.count({ where: { llave: cuerpo.llave } })).toBe(0)

    const reintento = await vender(cuerpo)
    expect(reintento.status).toBe(201)
    expect(reintento.body.orderId).not.toBe(cancelada)
    const { cobros } = await filas(sim.serialNumber, cuerpo.llave)
    expect(cobros).toHaveLength(1)
    expect(cobros[0].orderId).toBe(reintento.body.orderId)
    expect(await prisma.payment.count({ where: { orderId: cancelada } })).toBe(0)
    expect((await prisma.order.findUniqueOrThrow({ where: { id: cancelada } })).status).toBe('CANCELLED')
  })

  it('una persona dada de baja en la sucursal de su sesión, con su token vivo → 403 SIN_ACCESO_A_LA_SUCURSAL y nada se escribe', async () => {
    const sim = await nuevaSim(categoriaDeCaja)
    const cuerpo = ventaDe(sim.serialNumber)
    // La sesión nace en la otra sucursal con el StaffVenue activo y luego la dan de baja ahí: el token sigue vivo.
    await prisma.staffVenue.updateMany({ where: { staffId: promotorId, venueId: otraSucursalId }, data: { active: true } })
    const deLaOtra = await crearCelularConSesion({ staffId: promotorId, organizationId: orgId, venueId: otraSucursalId, role: 'CASHIER' })
    await prisma.staffVenue.updateMany({ where: { staffId: promotorId, venueId: otraSucursalId }, data: { active: false } })
    try {
      const res = await vender(cuerpo, otraSucursalId, deLaOtra.token)

      expect(res.status).toBe(403)
      expect(res.body.code).toBe('SIN_ACCESO_A_LA_SUCURSAL')
      expect(await prisma.ventaDeCampo.count({ where: { llave: cuerpo.llave } })).toBe(0)
    } finally {
      // El celular de la prueba reemplazó al de siempre: se vuelve a dejar uno vivo en la sucursal de las demás.
      const vigente = await crearCelularConSesion({ staffId: promotorId, organizationId: orgId, venueId, role: 'CASHIER' })
      sesionDelCelular = vigente.token
      celularId = vigente.celular.id
    }
  })
})

describe('el candado del bloque 1 en la venta', () => {
  it('un token de PAX (como los de auth.tpv.service) → 401 SESION_INVALIDA y nada se escribe; con ese mismo token la venta de la PAX sigue igual', async () => {
    const sim = await nuevaSim(categoriaDeCaja)
    const cuerpo = ventaDe(sim.serialNumber)
    const pax = generateAccessToken({
      userId: promotorId,
      staffId: promotorId,
      orgId,
      venueId,
      role: 'CASHIER',
      terminalSerialNumber: `AVQD-${sufijo}`,
    })

    const res = await vender(cuerpo, venueId, pax)

    expect(res.status).toBe(401)
    expect(res.body).toEqual({ code: 'SESION_INVALIDA', message: expect.any(String) })
    expect(await prisma.ventaDeCampo.count({ where: { llave: cuerpo.llave } })).toBe(0)

    const venta = await request(server)
      .post('/api/v1/tpv/serialized-inventory/sell')
      .set('Authorization', `Bearer ${pax}`)
      .send({ serialNumber: sim.serialNumber, price: 0, isPortabilidad: false })
    expect(venta.status).toBe(201)
    expect(venta.body).toMatchObject({ venueId, status: 'PENDING', paymentStatus: 'PENDING', createdById: promotorId })
  })

  it('la sesión del celular revocada → 401 SESION_CERRADA en la siguiente petición (pendiente de la Tarea 3)', async () => {
    const otra = await crearCelularConSesion({ staffId: otroPromotorId, organizationId: orgId, venueId, role: 'CASHIER' })
    const sim = await nuevaSim(categoriaDeCaja, { assignedPromoterId: otroPromotorId })
    await revocarSesionesDelCelular(otra.celular.id, 'prueba_revocada')

    const res = await vender(ventaDe(sim.serialNumber), venueId, otra.token)

    expect(res.status).toBe(401)
    expect(res.body.code).toBe('SESION_CERRADA')
    expect(await prisma.serializedItem.findUniqueOrThrow({ where: { id: sim.id } })).toMatchObject({ status: 'AVAILABLE' })
  })
})

describe('las rutas espejo de la TPV (bloque 1)', () => {
  const foto = (n: string) => `https://firebasestorage.googleapis.com/v0/b/prueba/o/venues%2F${venueId}%2F${n}.jpg`
  const vendida = async () => {
    const sim = await nuevaSim(categoriaDeCaja)
    const res = await vender(ventaDe(sim.serialNumber))
    expect(res.status).toBe(201)
    return res.body as { paymentId: string; saleVerificationId: string }
  }

  it('evidencia responde lo mismo que POST /tpv/verification/proof-of-sale (cada una sobre su venta)', async () => {
    const a = await vendida()
    const b = await vendida()

    const original = await request(server)
      .post('/api/v1/tpv/verification/proof-of-sale')
      .set('Authorization', `Bearer ${token()}`)
      .send({ paymentId: a.paymentId, verificationId: a.saleVerificationId, photoUrls: [foto('a')] })
    const espejo = await request(server)
      .post(`/api/v1/tpv/campo/venues/${venueId}/evidencia`)
      .set('Authorization', `Bearer ${sesionDelCelular}`)
      .send({ paymentId: b.paymentId, verificationId: b.saleVerificationId, photoUrls: [foto('b')] })

    expect(original.status).toBe(200)
    expect(espejo.status).toBe(original.status)
    expect({ ...espejo.body, verificationId: 'x' }).toEqual({ ...original.body, verificationId: 'x' })
    expect(espejo.body.verificationId).toBe(b.saleVerificationId)
    expect((await prisma.saleVerification.findUniqueOrThrow({ where: { id: b.saleVerificationId } })).photos).toEqual([foto('b')])
  })

  it('evidencia con el paymentId de una venta de OTRA sucursal → 403 OTRA_SUCURSAL y la evidencia no se toca', async () => {
    const v = await vendida()
    await prisma.payment.update({ where: { id: v.paymentId }, data: { venueId: otraSucursalId } })
    try {
      const res = await request(server)
        .post(`/api/v1/tpv/campo/venues/${venueId}/evidencia`)
        .set('Authorization', `Bearer ${sesionDelCelular}`)
        .send({ paymentId: v.paymentId, photoUrls: [foto('ajena')] })

      expect(res.status).toBe(403)
      expect(res.body).toEqual({ code: 'OTRA_SUCURSAL', message: expect.any(String) })
      expect((await prisma.saleVerification.findUniqueOrThrow({ where: { id: v.saleVerificationId } })).photos).toEqual([])
    } finally {
      await prisma.payment.update({ where: { id: v.paymentId }, data: { venueId } })
    }
  })

  it('mis-sims responde lo mismo que GET /tpv/sim-custody/my-sims', async () => {
    await nuevaSim(categoriaDeCaja)

    const original = await request(server).get('/api/v1/tpv/sim-custody/my-sims').set('Authorization', `Bearer ${token()}`)
    const espejo = await request(server)
      .get(`/api/v1/tpv/campo/venues/${venueId}/mis-sims`)
      .set('Authorization', `Bearer ${sesionDelCelular}`)

    expect(original.status).toBe(200)
    expect(espejo.status).toBe(200)
    expect(espejo.body).toEqual(original.body)
  })
})

describe('la venta de la PAX no cambia', () => {
  it('POST /tpv/serialized-inventory/sell y su cobro responden igual que antes con el cuerpo de una TPV', async () => {
    const sim = await nuevaSim(categoriaDeCaja)
    const fichasAntes = await prisma.ventaDeCampo.count({ where: { venueId } })

    const venta = await request(server)
      .post('/api/v1/tpv/serialized-inventory/sell')
      .set('Authorization', `Bearer ${token()}`)
      .send({ serialNumber: sim.serialNumber, price: 0, isPortabilidad: false })

    expect(venta.status).toBe(201)
    expect(venta.body).toMatchObject({ venueId, status: 'PENDING', paymentStatus: 'PENDING', createdById: promotorId, tableName: null })
    expect(venta.body.orderNumber).toMatch(/^SN\d{5}$/)
    expect(venta.body.items).toHaveLength(1)
    expect(venta.body.items[0].productSku).toBe(sim.serialNumber)

    const cobro = await request(server)
      .post(`/api/v1/tpv/venues/${venueId}/orders/${venta.body.id}`)
      .set('Authorization', `Bearer ${token()}`)
      .send({
        venueId,
        amount: 0,
        tip: 0,
        status: 'COMPLETED',
        method: 'CASH',
        source: 'TPV',
        splitType: 'FULLPAYMENT',
        staffId: promotorId,
        idempotencyKey: randomUUID(),
        serialNumbers: [sim.serialNumber],
        isPortabilidad: false,
      })

    expect(cobro.status).toBe(201)
    expect(cobro.body).toMatchObject({
      success: true,
      message: 'Payment recorded successfully',
      data: { orderId: venta.body.id, method: 'CASH' },
    })
    expect(await prisma.serializedItem.findUniqueOrThrow({ where: { id: sim.id } })).toMatchObject({
      status: 'SOLD',
      orderItemId: venta.body.items[0].id,
    })
    expect(await prisma.saleVerification.count({ where: { paymentId: cobro.body.data.id, status: 'PENDING' } })).toBe(1)
    expect(await prisma.ventaDeCampo.count({ where: { venueId } })).toBe(fichasAntes)
  })
})

/** hz:3d4be3d8:D4: el escaneo sólo reconocía lo vendido, y un artículo marcado como dañado se podía vender. */
describe('un artículo dañado no se vende', () => {
  const pax = (ruta: string, body: Record<string, unknown>) =>
    request(server).post(`/api/v1/tpv/${ruta}`).set('Authorization', `Bearer ${token()}`).send(body)
  const aviso = (serial: string) => `«${serial}» está marcado como dañado y no se puede vender. Avísale a tu gerente.`
  /** Como lo deja `markAsDamaged` en un artículo de la sucursal. */
  const danada = async (categoryId = categoriaDeCaja) => {
    const sim = await nuevaSim(categoryId, { serialNumber: `8952${randomUUID().replace(/-/g, '').slice(0, 14).toUpperCase()}F` })
    await serializedInventoryService.markAsDamaged(venueId, sim.serialNumber)
    return sim
  }
  const custodia = (modo: 'OFF' | 'WARN' | 'ENFORCE') =>
    prisma.organization.update({ where: { id: orgId }, data: { simCustodyEnforcementMode: modo } })

  afterEach(() => custodia('ENFORCE'))

  it.each(['OFF', 'WARN', 'ENFORCE'] as const)(
    'custodia en %s: la terminal lo dice al escanear y al vender, y no queda ninguna orden',
    async modo => {
      await custodia(modo)
      const sim = await danada()

      const escaneo = await pax('serialized-inventory/scan', { serialNumber: sim.serialNumber.toLowerCase() })
      const venta = await pax('serialized-inventory/sell', { serialNumber: sim.serialNumber, price: 100, isPortabilidad: false })

      for (const res of [escaneo, venta]) {
        expect(res.status).toBe(409)
        expect(res.body).toMatchObject({ code: 'ITEM_DAMAGED', message: aviso(sim.serialNumber) })
      }
      expect(await prisma.order.count({ where: { venueId, items: { some: { productSku: sim.serialNumber } } } })).toBe(0)
      expect((await prisma.serializedItem.findUniqueOrThrow({ where: { id: sim.id } })).status).toBe('DAMAGED')
    },
  )

  it('uno de toda la organización (sin sucursal) también', async () => {
    await custodia('OFF')
    const sim = await nuevaSim(categoriaDeCaja, { venueId: null, organizationId: orgId, status: 'DAMAGED' })
    try {
      const res = await pax('serialized-inventory/scan', { serialNumber: sim.serialNumber })
      expect(res.status).toBe(409)
      expect(res.body.message).toBe(aviso(sim.serialNumber))
    } finally {
      await prisma.serializedItem.delete({ where: { id: sim.id } })
    }
  })

  it('la misma serie con ficha de la organización y otra tienda que la marcó dañada: aquí tampoco se vende', async () => {
    await custodia('OFF')
    const deLaOrg = await nuevaSim(categoriaDeCaja, { venueId: null, organizationId: orgId })
    const enOtraTienda = await nuevaSim(categoriaDeCaja, { venueId: otraSucursalId, serialNumber: deLaOrg.serialNumber })
    try {
      expect((await pax('serialized-inventory/scan', { serialNumber: deLaOrg.serialNumber })).body.status).toBe('available')
      await serializedInventoryService.markAsDamaged(otraSucursalId, deLaOrg.serialNumber)

      const escaneo = await pax('serialized-inventory/scan', { serialNumber: deLaOrg.serialNumber })
      const venta = await pax('serialized-inventory/sell', { serialNumber: deLaOrg.serialNumber, price: 100, isPortabilidad: false })

      for (const res of [escaneo, venta]) {
        expect(res.status).toBe(409)
        expect(res.body).toMatchObject({ code: 'ITEM_DAMAGED', message: aviso(deLaOrg.serialNumber) })
      }
      expect(await prisma.order.count({ where: { venueId, items: { some: { productSku: deLaOrg.serialNumber } } } })).toBe(0)

      // Si ya se había vendido, lo dice como siempre: «ya vendido» y no «dañado».
      await prisma.serializedItem.update({ where: { id: deLaOrg.id }, data: { status: 'SOLD' } })
      expect((await pax('serialized-inventory/scan', { serialNumber: deLaOrg.serialNumber })).body.status).toBe('already_sold')
    } finally {
      await prisma.serializedItem.deleteMany({ where: { id: { in: [deLaOrg.id, enOtraTienda.id] } } })
    }
  })

  it('la ficha de la organización dada por perdida y otra disponible en la tienda: tampoco se vende', async () => {
    await custodia('OFF')
    // Las de la organización se marcan por script, no por `markAsDamaged`.
    const deLaOrg = await nuevaSim(categoriaDeCaja, { venueId: null, organizationId: orgId, status: 'DAMAGED' })
    const deLaTienda = await nuevaSim(categoriaDeCaja, { serialNumber: deLaOrg.serialNumber })
    const enOtraOrg = await prisma.organization.create({
      data: { name: `Ajena ${sufijo}`, email: `ajena-${sufijo}@example.test`, phone: '5500000000' },
    })
    try {
      const escaneo = await pax('serialized-inventory/scan', { serialNumber: deLaOrg.serialNumber })
      const venta = await pax('serialized-inventory/sell', { serialNumber: deLaOrg.serialNumber, price: 100, isPortabilidad: false })
      for (const res of [escaneo, venta]) {
        expect(res.status).toBe(409)
        expect(res.body).toMatchObject({ code: 'ITEM_DAMAGED', message: aviso(deLaOrg.serialNumber) })
      }

      // La misma serie dañada en OTRA organización no frena a ésta.
      await prisma.serializedItem.update({ where: { id: deLaOrg.id }, data: { organizationId: enOtraOrg.id } })
      expect((await pax('serialized-inventory/scan', { serialNumber: deLaOrg.serialNumber })).body.status).toBe('available')
    } finally {
      await prisma.serializedItem.deleteMany({ where: { id: { in: [deLaOrg.id, deLaTienda.id] } } })
      await prisma.organization.delete({ where: { id: enOtraOrg.id } })
    }
  })

  it('ficha de la organización y dos tiendas con la suya: si otra tienda la marcó dañada, en ésta tampoco se vende (Codex r2 #1)', async () => {
    await custodia('OFF')
    const deLaOrg = await nuevaSim(categoriaDeCaja, { venueId: null, organizationId: orgId })
    const aqui = await nuevaSim(categoriaDeCaja, { serialNumber: deLaOrg.serialNumber })
    const alla = await nuevaSim(categoriaDeCaja, { venueId: otraSucursalId, serialNumber: deLaOrg.serialNumber })
    try {
      await serializedInventoryService.markAsDamaged(otraSucursalId, deLaOrg.serialNumber)

      const res = await pax('serialized-inventory/scan', { serialNumber: deLaOrg.serialNumber })
      expect(res.status).toBe(409)
      expect(res.body).toMatchObject({ code: 'ITEM_DAMAGED', message: aviso(deLaOrg.serialNumber) })
    } finally {
      await prisma.serializedItem.deleteMany({ where: { id: { in: [deLaOrg.id, aqui.id, alla.id] } } })
    }
  })

  it('dos tiendas con la misma serie y sin ficha de la organización son artículos distintos: el daño de una no frena a la otra', async () => {
    await custodia('OFF')
    const aqui = await nuevaSim(categoriaDeCaja)
    const alla = await nuevaSim(categoriaDeCaja, { venueId: otraSucursalId, serialNumber: aqui.serialNumber })
    try {
      await serializedInventoryService.markAsDamaged(otraSucursalId, aqui.serialNumber)
      expect((await pax('serialized-inventory/scan', { serialNumber: aqui.serialNumber })).body.status).toBe('available')
    } finally {
      await prisma.serializedItem.delete({ where: { id: alla.id } })
    }
  })

  it('si lo marcan dañado mientras entra a la cuenta, la cuenta espera y lo rechaza: la marca no se pierde', async () => {
    await custodia('OFF')
    const sim = await nuevaSim(categoriaDeCaja)
    const buena = await nuevaSim(categoriaDeCaja)
    const cuenta = (await pax('serialized-inventory/sell', { serialNumber: buena.serialNumber, price: 50, isPortabilidad: false })).body
    let guardar!: () => void
    const puedeGuardar = new Promise<void>(r => (guardar = r))
    let avisar!: (pid: number) => void
    const yaLoMarco = new Promise<number>(r => (avisar = r))
    // El gerente ya lo marcó, pero su cambio todavía no se guarda: la cuenta lo escanea «disponible».
    const marca = prisma.$transaction(async tx => {
      await tx.serializedItem.update({ where: { id: sim.id }, data: { status: 'DAMAGED', custodyState: 'ADMIN_HELD' } })
      avisar(await pidDe(tx))
      await puedeGuardar
    })
    const pid = await yaLoMarco
    const agregar = addSerializedItemToOrder(
      venueId,
      cuenta.id,
      { serialNumber: sim.serialNumber, price: 100 },
      cuenta.version,
      promotorId,
    ).catch(error => error)
    await esperarAQueAlguienEspereA(pid)
    guardar()
    await marca

    expect(await agregar).toMatchObject({ statusCode: 409, code: 'ITEM_DAMAGED' })
    expect(await prisma.serializedItem.findUniqueOrThrow({ where: { id: sim.id } })).toMatchObject({ status: 'DAMAGED', orderItemId: null })
    expect(await prisma.orderItem.count({ where: { orderId: cuenta.id } })).toBe(1)
  })

  it('si tras el escaneo aparece la ficha de esta tienda y la marcan dañada, no se vende ésa en lugar de la escaneada (Codex r2 #4)', async () => {
    await custodia('OFF')
    const deLaOrg = await nuevaSim(categoriaDeCaja, { venueId: null, organizationId: orgId })
    const buena = await nuevaSim(categoriaDeCaja)
    const cuenta = (await pax('serialized-inventory/sell', { serialNumber: buena.serialNumber, price: 50, isPortabilidad: false })).body
    const escanear = serializedInventoryService.scan.bind(serializedInventoryService)
    const espia = jest.spyOn(serializedInventoryService, 'scan').mockImplementationOnce(async (...a) => {
      const visto = await escanear(...a)
      await nuevaSim(categoriaDeCaja, { serialNumber: deLaOrg.serialNumber })
      await serializedInventoryService.markAsDamaged(venueId, deLaOrg.serialNumber)
      return visto
    })
    try {
      await expect(
        addSerializedItemToOrder(venueId, cuenta.id, { serialNumber: deLaOrg.serialNumber, price: 100 }, cuenta.version, promotorId),
      ).rejects.toMatchObject({ statusCode: 409, code: 'ITEM_DAMAGED' })
      expect(await prisma.serializedItem.findFirstOrThrow({ where: { venueId, serialNumber: deLaOrg.serialNumber } })).toMatchObject({
        status: 'DAMAGED',
        orderItemId: null,
      })
      expect(await prisma.orderItem.count({ where: { orderId: cuenta.id } })).toBe(1)
    } finally {
      espia.mockRestore()
      await prisma.serializedItem.deleteMany({ where: { serialNumber: deLaOrg.serialNumber } })
    }
  })

  it('si tras el escaneo otra tienda la marca dañada y aparece la ficha de ésta, no se vende la que nadie revisó (Codex r3 #1)', async () => {
    await custodia('OFF')
    const deLaOrg = await nuevaSim(categoriaDeCaja, { venueId: null, organizationId: orgId })
    const { serialNumber } = deLaOrg
    await nuevaSim(categoriaDeCaja, { venueId: otraSucursalId, serialNumber })
    const buena = await nuevaSim(categoriaDeCaja)
    const cuenta = (await pax('serialized-inventory/sell', { serialNumber: buena.serialNumber, price: 50, isPortabilidad: false })).body
    const escanear = serializedInventoryService.scan.bind(serializedInventoryService)
    const espia = jest.spyOn(serializedInventoryService, 'scan').mockImplementationOnce(async (...a) => {
      const visto = await escanear(...a)
      await serializedInventoryService.markAsDamaged(otraSucursalId, serialNumber)
      await nuevaSim(categoriaDeCaja, { serialNumber })
      return visto
    })
    const agregar = () => addSerializedItemToOrder(venueId, cuenta.id, { serialNumber, price: 100 }, cuenta.version, promotorId)
    try {
      await expect(agregar()).rejects.toMatchObject({ statusCode: 409, code: 'ITEM_DAMAGED' })
      expect(await prisma.serializedItem.count({ where: { serialNumber, status: 'SOLD' } })).toBe(0)
      expect(await prisma.orderItem.count({ where: { orderId: cuenta.id } })).toBe(1)
    } finally {
      espia.mockRestore()
      await prisma.serializedItem.deleteMany({ where: { serialNumber } })
    }
  })

  it('una serie con «\\» o «_» se busca tal cual: ni se escapa la dañada ni se confunde con otra (Codex r3 #2)', async () => {
    await custodia('OFF')
    const cola = randomUUID().slice(0, 8).toUpperCase()
    const con = (simbolo: string) => `SN${simbolo}${cola}`
    const datos = { venueId: null, organizationId: orgId }
    await nuevaSim(categoriaDeCaja, { ...datos, serialNumber: con('\\') })
    await nuevaSim(categoriaDeCaja, { venueId: otraSucursalId, serialNumber: con('\\') })
    await nuevaSim(categoriaDeCaja, { ...datos, serialNumber: con('7') })
    try {
      await serializedInventoryService.markAsDamaged(otraSucursalId, con('\\'))
      const danada = await pax('serialized-inventory/scan', { serialNumber: con('\\') })
      expect(danada.body).toMatchObject({ code: 'ITEM_DAMAGED', message: aviso(con('\\')) })
      expect((await pax('serialized-inventory/scan', { serialNumber: con('_') })).body.status).toBe('not_registered')
      expect((await pax('serialized-inventory/scan', { serialNumber: con('7').toLowerCase() })).body.status).toBe('available')
    } finally {
      await prisma.serializedItem.deleteMany({ where: { serialNumber: { endsWith: cola } } })
    }
  })

  it('al marcarla vendida también se pregunta por las otras fichas: la carga de ventas del panel no manda cuál revisó (Codex r4 #1)', async () => {
    const deLaOrg = await nuevaSim(categoriaDeCaja, { venueId: null, organizationId: orgId })
    const { serialNumber } = deLaOrg
    await nuevaSim(categoriaDeCaja, { venueId: otraSucursalId, serialNumber })
    await serializedInventoryService.markAsDamaged(otraSucursalId, serialNumber)
    await nuevaSim(categoriaDeCaja, { serialNumber })
    const buena = await nuevaSim(categoriaDeCaja)
    const cuenta = (await pax('serialized-inventory/sell', { serialNumber: buena.serialNumber, price: 50, isPortabilidad: false })).body
    const renglon = await prisma.orderItem.findFirstOrThrow({ where: { orderId: cuenta.id } })
    try {
      await expect(
        prisma.$transaction(tx => serializedInventoryService.markAsSold(venueId, serialNumber, renglon.id, tx, { skipCustodyCheck: true })),
      ).rejects.toMatchObject({ statusCode: 409, code: 'ITEM_DAMAGED' })
      expect(await prisma.serializedItem.count({ where: { serialNumber, status: 'SOLD' } })).toBe(0)
    } finally {
      await prisma.serializedItem.deleteMany({ where: { serialNumber } })
    }
  })

  it('una serie vieja guardada en minúsculas entra a la cuenta con la misma ficha que se revisó (Codex r4 #2)', async () => {
    await custodia('OFF')
    const vieja = await nuevaSim(categoriaDeCaja, { serialNumber: `8952${randomUUID().replace(/-/g, '').slice(0, 14)}f` })
    const buena = await nuevaSim(categoriaDeCaja)
    const cuenta = (await pax('serialized-inventory/sell', { serialNumber: buena.serialNumber, price: 50, isPortabilidad: false })).body
    await addSerializedItemToOrder(venueId, cuenta.id, { serialNumber: vieja.serialNumber, price: 100 }, cuenta.version, promotorId)
    expect((await prisma.serializedItem.findUniqueOrThrow({ where: { id: vieja.id } })).status).toBe('SOLD')
  })

  it.each(['mayúsculas', 'minúsculas'])(
    'dos fichas de la misma tienda, sin la de la organización, y la dañada es la guardada en %s: no se vende la otra (Codex r5)',
    async cual => {
      await custodia('OFF')
      const serie = `8952${randomUUID().replace(/-/g, '').slice(0, 14)}f`
      const [buena, mala] = cual === 'mayúsculas' ? [serie.toLowerCase(), serie.toUpperCase()] : [serie.toUpperCase(), serie.toLowerCase()]
      const laBuena = await nuevaSim(categoriaDeCaja, { serialNumber: buena }) // primero: es la que encuentra el escaneo
      await nuevaSim(categoriaDeCaja, { serialNumber: mala, status: 'DAMAGED' })
      expect((await prisma.serializedItem.findFirst({ where: { venueId, serialNumber: mismoNombre(serie) } }))?.id).toBe(laBuena.id)
      const res = await pax('serialized-inventory/scan', { serialNumber: serie })
      expect(res.body).toMatchObject({ code: 'ITEM_DAMAGED' })
    },
  )

  it('no entra a una cuenta abierta, y la cuenta no cambia', async () => {
    await custodia('OFF')
    const sim = await danada()
    const buena = await nuevaSim(categoriaDeCaja)
    const cuenta = (await pax('serialized-inventory/sell', { serialNumber: buena.serialNumber, price: 50, isPortabilidad: false })).body
    const antes = await prisma.order.findUniqueOrThrow({ where: { id: cuenta.id }, include: { items: true } })

    await expect(
      addSerializedItemToOrder(venueId, cuenta.id, { serialNumber: sim.serialNumber, price: 100 }, antes.version, promotorId),
    ).rejects.toMatchObject({ statusCode: 409, code: 'ITEM_DAMAGED' })

    expect(await prisma.order.findUniqueOrThrow({ where: { id: cuenta.id }, include: { items: true } })).toEqual(antes)
  })

  it('la venta del celular se rechaza con el mismo aviso y ninguna fila', async () => {
    await custodia('OFF')
    const sim = await danada()
    const cuerpo = ventaDe(sim.serialNumber)

    const res = await vender(cuerpo)

    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ code: 'ITEM_DAMAGED', message: aviso(sim.serialNumber) })
    expect(await filas(sim.serialNumber, cuerpo.llave)).toEqual({ ordenes: [], cobros: [], fichas: [], evidencias: [] })
  })

  it('un devuelto se sigue vendiendo, y un vendido sigue diciendo «ya vendido»', async () => {
    await custodia('OFF')
    const sim = await nuevaSim(categoriaDeCaja)
    await serializedInventoryService.markAsReturned(venueId, sim.serialNumber)
    expect((await pax('serialized-inventory/scan', { serialNumber: sim.serialNumber })).body.status).toBe('available')
    expect((await vender(ventaDe(sim.serialNumber))).status).toBe(201)

    const otraVez = await pax('serialized-inventory/scan', { serialNumber: sim.serialNumber })
    expect(otraVez.status).toBe(200)
    expect(otraVez.body).toMatchObject({ found: true, status: 'already_sold' })
  })

  it('si lo marcan dañado con la venta ya abierta, el cobro lo deja vendido: el dinero ya entró', async () => {
    await custodia('OFF')
    const sim = await nuevaSim(categoriaDeCaja)
    const venta = await pax('serialized-inventory/sell', { serialNumber: sim.serialNumber, price: 0, isPortabilidad: false })
    await serializedInventoryService.markAsDamaged(venueId, sim.serialNumber)

    const cobro = await pax(`venues/${venueId}/orders/${venta.body.id}`, {
      venueId,
      amount: 0,
      tip: 0,
      status: 'COMPLETED',
      method: 'CASH',
      source: 'TPV',
      splitType: 'FULLPAYMENT',
      staffId: promotorId,
      idempotencyKey: randomUUID(),
      serialNumbers: [sim.serialNumber],
      isPortabilidad: false,
    })

    expect(cobro.status).toBe(201)
    expect(await prisma.serializedItem.findUniqueOrThrow({ where: { id: sim.id } })).toMatchObject({
      status: 'SOLD',
      orderItemId: venta.body.items[0].id,
    })
  })
})
