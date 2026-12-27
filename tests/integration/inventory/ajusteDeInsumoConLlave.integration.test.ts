/**
 * 🔴 «Ajustar existencias» de un INGREDIENTE con la respuesta perdida (hz:5b427945:D1), contra PostgreSQL real y por la RUTA real
 * (app + sesión firmada + permiso + validación).
 *
 * El GERENTE agrega 3 kg, se pierde la respuesta y vuelve a tocar «Guardar»: entraban 6 kg, con dos lotes, y si el insumo debía
 * existencia, el costo de ventas se corregía dos veces. Contrato con el panel, el mismo del ajuste de productos: una `Idempotency-Key`
 * por ajuste; la repetición recibe la respuesta del primero. Sin llave, como siempre.
 */
import { randomUUID } from 'node:crypto'
import type { Server } from 'node:http'
import { FeatureCategory, Prisma, RawMaterialMovementType, Unit, UnitType } from '@prisma/client'
import jwt from 'jsonwebtoken'
import request from 'supertest'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
jest.setTimeout(60_000)

import app from '@/app'
import prisma from '@/utils/prismaClient'
import { ponerModoDeLotes } from '@tests/__helpers__/modoDeLotes'

const N = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const run = `d1-ajuste-${Date.now()}`

describe('ajustar un ingrediente dos veces con la misma llave (hz:5b427945:D1)', () => {
  let server: Server
  let orgId = ''
  let venueId = ''
  let staffId = ''

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: run, email: `${run}@example.test`, phone: '5500000000' } })).id
    venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: run, slug: run, status: 'ACTIVE', seatCapExempt: true } }))
      .id
    staffId = (await prisma.staff.create({ data: { email: `g-${run}@example.test`, firstName: 'Gerente', lastName: 'D1' } })).id
    await prisma.staffVenue.create({ data: { staffId, venueId, role: 'MANAGER', active: true } })
    const feature = await prisma.feature.upsert({
      where: { code: 'INVENTORY_TRACKING' },
      update: {},
      create: { code: 'INVENTORY_TRACKING', name: 'Inventario', category: FeatureCategory.OPERATIONS, monthlyPrice: 0 },
    })
    await prisma.venueFeature.create({ data: { venueId, featureId: feature.id, monthlyPrice: 0 } })
    await ponerModoDeLotes(new Date(Date.now() - 3_600_000))
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>(listo => server.once('listening', () => listo()))
  })
  afterEach(() => jest.restoreAllMocks())
  afterAll(async () => {
    if (server) await new Promise<void>(listo => server.close(() => listo()))
    await ponerModoDeLotes(null)
    // Sin ids no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
    if (!orgId || !venueId || !staffId) return
    await prisma.idempotencyRequest.deleteMany({ where: { organizationId: orgId } })
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId } })
    await prisma.inventoryWasteReport.deleteMany({ where: { venueId } })
    await prisma.lowStockAlert.deleteMany({ where: { venueId } })
    await prisma.stockBatch.deleteMany({ where: { venueId } })
    await prisma.rawMaterial.deleteMany({ where: { venueId } })
    await prisma.notification.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.venueFeature.deleteMany({ where: { venueId } })
    await prisma.staffVenue.deleteMany({ where: { venueId } })
    await prisma.staff.deleteMany({ where: { id: staffId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  /** Un insumo que ya cuesta $15 y debe 5 kg que salieron sin existencia, anotados a $10: cada entrada de 3 kg corrige lo que paga. */
  const queDebeCincoKilos = async () =>
    (
      await prisma.rawMaterial.create({
        data: {
          venueId,
          name: `Harina ${randomUUID()}`,
          sku: randomUUID(),
          unit: Unit.KILOGRAM,
          unitType: UnitType.WEIGHT,
          currentStock: N(-5),
          negativeStockQuantity: N(5),
          negativeStockValue: N(50),
          minimumStock: N(0),
          reorderPoint: N(0),
          costPerUnit: N(15),
          avgCostPerUnit: N(15),
        },
      })
    ).id

  const entrada = { type: 'ADJUSTMENT', quantity: 3, reason: 'llegó harina', reference: '' }
  const ajustar = (rm: string, cuerpo: object, llave?: string) => {
    const token = jwt.sign({ sub: staffId, orgId, venueId, role: 'MANAGER' }, process.env.ACCESS_TOKEN_SECRET as string, {
      expiresIn: '15m',
    })
    const req = request(server)
      .post(`/api/v1/dashboard/venues/${venueId}/inventory/raw-materials/${rm}/adjust-stock`)
      .set('Authorization', `Bearer ${token}`)
    return (llave ? req.set('Idempotency-Key', llave) : req).send(cuerpo)
  }
  /** Existencia, entradas, lotes y cuántas veces se corrigió el costo de ventas. */
  async function loQueQuedo(rm: string) {
    const { currentStock } = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rm } })
    const movimientos = await prisma.rawMaterialMovement.findMany({ where: { rawMaterialId: rm }, take: 20 })
    return {
      existencia: currentStock.toFixed(),
      entradas: movimientos.filter(m => m.type === RawMaterialMovementType.ADJUSTMENT).length,
      lotes: await prisma.stockBatch.count({ where: { rawMaterialId: rm } }),
      correcciones: movimientos
        .filter(m => m.type === RawMaterialMovementType.USAGE && m.quantity.isZero())
        .map(m => N(m.costImpact!).toFixed(2)),
    }
  }
  const UNA_VEZ = { existencia: '-2', entradas: 1, lotes: 1, correcciones: ['-15.00'] }

  it('🔴 misma llave dos veces: entra una sola vez y la segunda recibe la MISMA respuesta', async () => {
    const rm = await queDebeCincoKilos()
    const llave = randomUUID()

    const primera = await ajustar(rm, entrada, llave)
    const segunda = await ajustar(rm, entrada, llave)

    expect([primera.status, segunda.status]).toEqual([200, 200])
    expect(await loQueQuedo(rm)).toEqual(UNA_VEZ)
    expect(segunda.body).toEqual(primera.body)
    // Lo que el SERVIDOR no enseña (cuánto vale lo que se debe) tampoco sale en la repetición.
    expect(JSON.stringify([primera.body, segunda.body])).not.toContain('negativeStock')
  })

  it('🔴 dos a la vez con la misma llave: entra una sola vez', async () => {
    const rm = await queDebeCincoKilos()
    const llave = randomUUID()

    const dos = await Promise.all([ajustar(rm, entrada, llave), ajustar(rm, entrada, llave)])

    expect(await loQueQuedo(rm)).toEqual(UNA_VEZ)
    // La que llega mientras la otra trabaja recibe su respuesta o un 409 «en curso»; nunca otro resultado.
    expect(dos.some(r => r.status === 200)).toBe(true)
    for (const r of dos.filter(x => x.status !== 200)) {
      expect([r.status, r.body.error]).toEqual([409, 'IDEMPOTENCY_IN_FLIGHT'])
    }
  })

  it('🔴 misma llave con otra cantidad: 409 y no entra', async () => {
    const rm = await queDebeCincoKilos()
    const llave = randomUUID()
    await ajustar(rm, entrada, llave)

    const otra = await ajustar(rm, { ...entrada, quantity: 5 }, llave)

    expect([otra.status, otra.body.error]).toEqual([409, 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_BODY'])
    expect(await loQueQuedo(rm)).toEqual(UNA_VEZ)
  })

  it('un ajuste rechazado (400) no gasta la llave: corregido, entra', async () => {
    const rm = await queDebeCincoKilos()
    const llave = randomUUID()

    expect((await ajustar(rm, { ...entrada, quantity: -9 }, llave)).status).toBe(400)
    expect((await ajustar(rm, entrada, llave)).status).toBe(200)

    expect(await loQueQuedo(rm)).toEqual(UNA_VEZ)
  })

  it('🔴 el ajuste ya entró y falla el aviso de «se está acabando»: contesta 200 y repetirlo no lo suma otra vez', async () => {
    const rm = await queDebeCincoKilos()
    const llave = randomUUID()
    const aviso = jest.spyOn(prisma.lowStockAlert, 'create').mockRejectedValueOnce(new Error('sin base'))

    const primera = await ajustar(rm, entrada, llave)
    await ajustar(rm, entrada, llave)

    expect(aviso).toHaveBeenCalled()
    expect(await loQueQuedo(rm)).toEqual(UNA_VEZ)
    expect(primera.status).toBe(200)
  })

  it('🔴 código r1 #1: quitar 2 kg y que falle la lectura de después: contesta 200 con lo que quedó y repetirlo no quita otros 2', async () => {
    const rm = await queDebeCincoKilos()
    await ajustar(rm, { ...entrada, quantity: 15 }) // quedan 10
    const llave = randomUUID()
    const salida = { ...entrada, quantity: -2, reason: 'se usó' }
    jest.spyOn(prisma.rawMaterial, 'findUnique').mockRejectedValue(new Error('sin base'))

    const primera = await ajustar(rm, salida, llave)
    await ajustar(rm, salida, llave)

    expect((await loQueQuedo(rm)).existencia).toBe('8')
    expect([primera.status, primera.body.data?.id, primera.body.data?.currentStock]).toEqual([200, rm, '8'])
  })

  // ── lo que no cambia ──────────────────────────────────────────────────────

  it('otra llave (la ventana se cerró y se volvió a abrir) es otro ajuste: entra otra vez', async () => {
    const rm = await queDebeCincoKilos()
    await ajustar(rm, entrada, randomUUID())
    await ajustar(rm, entrada, randomUUID())
    expect(await loQueQuedo(rm)).toMatchObject({ existencia: '1', entradas: 2, lotes: 2 })
  })

  it('sin llave, como siempre: cada petición es un ajuste', async () => {
    const rm = await queDebeCincoKilos()
    expect((await ajustar(rm, entrada)).status).toBe(200)
    expect((await ajustar(rm, entrada)).status).toBe(200)
    expect(await loQueQuedo(rm)).toMatchObject({ existencia: '1', entradas: 2, lotes: 2 })
    expect(await prisma.idempotencyRequest.count({ where: { organizationId: orgId, endpoint: { contains: rm } } })).toBe(0)
  })

  it('la merma sigue con su folio en el cuerpo: repetida, descuenta una vez', async () => {
    const rm = await queDebeCincoKilos()
    await ajustar(rm, { ...entrada, quantity: 7 })
    const merma = { type: 'SPOILAGE', quantity: -1, reasonCode: 'EXPIRED', idempotencyKey: randomUUID() }

    const primera = await ajustar(rm, merma)
    const segunda = await ajustar(rm, merma)

    expect([primera.status, segunda.status]).toEqual([200, 200])
    expect(segunda.body.waste.reportId).toBe(primera.body.waste.reportId)
    expect((await loQueQuedo(rm)).existencia).toBe('1')
  })
})
