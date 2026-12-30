/**
 * hz:7dc9092c:D18 (D18b) · el ISR de una SOCIEDAD por coeficiente de utilidad, por la RUTA real (app + token firmado + Postgres real):
 * lo que hace el DASHBOARD. Sin coeficiente de enero, el ISR contesta 409 con código y el mes que falta (nunca $0.00); el DUEÑO lo
 * captura con PUT y el ISR sale; el GERENTE (sólo accounting:read) lo ve pero no lo cambia; y una persona física no lo usa.
 */
import type { Server } from 'http'
import { Prisma } from '@prisma/client'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { limpiarNegocios, nuevoNegocio, type Negocio } from './exclusionContable.fixtures'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))
jest.setTimeout(60000)

let x: Negocio
let server: Server
const staff: string[] = []

async function persona(role: 'OWNER' | 'MANAGER') {
  const p = await prisma.staff.create({
    data: {
      email: `${role.toLowerCase()}-${x.venueId}@example.test`,
      firstName: role,
      lastName: 'D18b',
      organizations: {
        create: { organizationId: x.organizationId, role: role === 'OWNER' ? 'OWNER' : 'MEMBER', isPrimary: true, isActive: true },
      },
      venues: { create: { venueId: x.venueId, role, active: true } },
    },
  })
  staff.push(p.id)
  return jwt.sign({ sub: p.id, orgId: x.organizationId, venueId: x.venueId, role }, process.env.ACCESS_TOKEN_SECRET as string, {
    expiresIn: '15m',
  })
}

let dueno: string
let gerente: string
const base = () => `/api/v1/dashboard/venues/${x.venueId}/accounting`

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '')
  expect(['localhost', '127.0.0.1']).toContain(url.hostname)
  x = await nuevoNegocio({ contabilidad: false }) // RFC de 12: sociedad
  // Un cobro con tarjeta de $116 en junio de 2026 (importe libre: 16 %, base $100).
  const o = await prisma.order.create({
    data: { venueId: x.venueId, orderNumber: `D18B-${Date.now()}`, subtotal: 0, taxAmount: 0, total: 0 },
  })
  await prisma.orderItem.create({
    data: {
      orderId: o.id,
      productName: 'Importe libre',
      quantity: 1,
      unitPrice: new Prisma.Decimal('116.00'),
      taxAmount: 0,
      total: new Prisma.Decimal('116.00'),
    },
  })
  await prisma.payment.create({
    data: {
      venueId: x.venueId,
      orderId: o.id,
      createdAt: new Date('2026-06-15T18:00:00.000Z'),
      amount: new Prisma.Decimal('116.00'),
      tipAmount: new Prisma.Decimal('0'),
      netAmount: new Prisma.Decimal('116.00'),
      method: 'CREDIT_CARD',
      status: 'COMPLETED',
      type: 'REGULAR',
      splitType: 'FULLPAYMENT',
      source: 'TPV',
      feePercentage: 0,
      feeAmount: new Prisma.Decimal('0'),
    },
  })
  dueno = await persona('OWNER')
  gerente = await persona('MANAGER')
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})

afterAll(async () => {
  await new Promise<void>(listo => server.close(() => listo()))
  await prisma.staffVenue.deleteMany({ where: { staffId: { in: staff } } })
  await prisma.staffOrganization.deleteMany({ where: { staffId: { in: staff } } })
  await prisma.activityLog.deleteMany({ where: { staffId: { in: staff } } })
  await limpiarNegocios()
  await prisma.staff.deleteMany({ where: { id: { in: staff } } })
})

it('🔴 sin coeficiente de enero: 409 con código y el mes, sin importes', async () => {
  const r = await request(server)
    .get(`${base()}/isr`)
    .query({ period: '2026-06', regime: 'GENERAL' })
    .set('Authorization', `Bearer ${dueno}`)
  expect(r.status).toBe(409)
  expect(r.body).toMatchObject({ code: 'FALTA_COEFICIENTE_DE_UTILIDAD', details: { periodo: '2026-01' } })
  expect(r.body.message).toContain('enero de 2026')
  expect(r.body).not.toHaveProperty('isrAPagarCents')
})

it('control · RESICO y la persona física no piden coeficiente', async () => {
  const r = await request(server)
    .get(`${base()}/isr`)
    .query({ period: '2026-06', regime: 'RESICO' })
    .set('Authorization', `Bearer ${dueno}`)
  expect([r.status, r.body.ingresosMesCents, r.body.isrCausadoCents]).toEqual([200, 10_000, 100])
})

it('🔴 el GERENTE lo lee pero no lo cambia; el DUEÑO lo valida, lo guarda «desde» enero y el ISR sale por coeficiente', async () => {
  const vacio = await request(server)
    .get(`${base()}/isr-coefficient`)
    .query({ period: '2026-01' })
    .set('Authorization', `Bearer ${gerente}`)
  expect(vacio.status).toBe(200)
  expect(vacio.body).toMatchObject({ personaMoral: true, coeficiente: null, desde: null, ptuPagadaCents: 0 })

  const prohibido = await request(server)
    .put(`${base()}/isr-coefficient`)
    .set('Authorization', `Bearer ${gerente}`)
    .send({ period: '2026-01', coeficiente: 0.5 })
  expect(prohibido.status).toBe(403)

  for (const malo of [
    { period: '2026-01', coeficiente: 0.12345 }, // 5 decimales (el SAT usa 4)
    { period: '2026-01', coeficiente: -0.1 },
    { period: '2026-01', coeficiente: 10_000 },
    { period: '2026-13', coeficiente: 0.5 },
    { period: '2026-01', coeficiente: 0.5, ptuPagadaCents: -1 },
    { period: '2026-01', coeficiente: 0.5, ptuPagadaCents: 1.5 },
    { period: '2026-01', ptuPagadaCents: 100 }, // sin coeficiente, y todavía no hay uno vigente
  ]) {
    const r = await request(server).put(`${base()}/isr-coefficient`).set('Authorization', `Bearer ${dueno}`).send(malo)
    expect([JSON.stringify(malo), r.status]).toEqual([JSON.stringify(malo), 400])
  }
  expect(await prisma.isrProfitCoefficient.count({ where: { organizationId: x.organizationId } })).toBe(0)

  const ok = await request(server)
    .put(`${base()}/isr-coefficient`)
    .set('Authorization', `Bearer ${dueno}`)
    .send({ period: '2026-01', coeficiente: 0.5, ptuPagadaCents: 0 })
  expect(ok.status).toBe(200)
  expect(ok.body).toMatchObject({ coeficiente: 0.5, desde: '2026-01', capturadoEnEsteMes: true })

  // Junio usa el de enero: $100 × 0.5 = $50 de utilidad × 30 % = $15.
  const isr = await request(server)
    .get(`${base()}/isr`)
    .query({ period: '2026-06', regime: 'GENERAL' })
    .set('Authorization', `Bearer ${gerente}`)
  expect(isr.status).toBe(200)
  expect(isr.body).toMatchObject({
    personaMoral: true,
    coeficienteDeUtilidad: 0.5,
    coeficienteDesde: '2026-01',
    ingresosAcumCents: 10_000,
    utilidadFiscalCents: 5_000,
    isrCausadoCents: 1_500,
    pagosProvisionalesPreviosCents: 0,
    isrAPagarCents: 1_500,
  })
  const bitacora = await prisma.activityLog.findFirstOrThrow({ where: { venueId: x.venueId, action: 'ISR_PROFIT_COEFFICIENT_SET' } })
  expect(bitacora.organizationId).toBe(x.organizationId)
  expect(bitacora.data).toMatchObject({
    origen: 'DASHBOARD',
    antes: { coeficiente: null },
    despues: { coeficiente: 0.5, desde: '2026-01' },
  })

  // hz:f2a864fc:D7: cambiar sólo la PTU conserva el coeficiente que otra persona acaba de guardar.
  const manda = (cuerpo: object) => request(server).put(`${base()}/isr-coefficient`).set('Authorization', `Bearer ${dueno}`).send(cuerpo)
  await manda({ period: '2026-07', coeficiente: 0.2 })
  const soloPtu = await manda({ period: '2026-07', ptuPagadaCents: 150_00 })
  expect([soloPtu.status, soloPtu.body.coeficiente, soloPtu.body.ptuPagadaCents]).toEqual([200, 0.2, 150_00])
  const julio = await prisma.isrProfitCoefficient.findFirstOrThrow({ where: { organizationId: x.organizationId, period: '2026-07' } })
  expect([Number(julio.profitCoefficient), julio.ptuPaidCents]).toEqual([0.2, 150_00])
})

it('una persona física (RFC de 13) no lo usa: 400 que lo dice', async () => {
  await prisma.venue.update({ where: { id: x.venueId }, data: { rfc: `${x.rfc}F` } })
  try {
    const r = await request(server)
      .put(`${base()}/isr-coefficient`)
      .set('Authorization', `Bearer ${dueno}`)
      .send({ period: '2026-02', coeficiente: 0.3 })
    expect(r.status).toBe(400)
    expect(r.body.message).toContain('sociedad')
  } finally {
    await prisma.venue.update({ where: { id: x.venueId }, data: { rfc: x.rfc } })
  }
})
