/**
 * 🔴 «¿Es otro?» al ajustar existencias a mano (hz:5b427945:D1 y D2), contra PostgreSQL real y por la RUTA real.
 *
 * La GERENTE agrega 5, se pierde la respuesta, cierra la ventana, la vuelve a abrir y captura lo mismo: esa ventana trae otra llave, así
 * que `conClave` no la reconoce y entraban 10. Ahora el SERVIDOR ve que ya hay uno igual hecho a mano hace poco, no escribe nada y contesta
 * 409 con quién, cuánto y a qué hora; «Sí, es otro» regresa lo que esa pregunta enseñó. Sin `lastSeenMovementId` (paneles viejos, MCP) no
 * se pregunta.
 */
import { randomUUID } from 'node:crypto'
import type { Server } from 'node:http'
import { FeatureCategory, Prisma, Unit, UnitType } from '@prisma/client'
import jwt from 'jsonwebtoken'
import request from 'supertest'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
jest.setTimeout(60_000)

import app from '@/app'
import { adjustInventoryStock, getGlobalMovements } from '@/services/dashboard/productInventory.service'
import { adjustStock } from '@/services/dashboard/rawMaterial.service'
import prisma from '@/utils/prismaClient'
import { ponerModoDeLotes } from '@tests/__helpers__/modoDeLotes'

const N = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const run = `es-otro-ajuste-${Date.now()}`
const HORA = 3_600_000

describe('«¿Es otro?» al ajustar existencias a mano (hz:5b427945:D1 y D2)', () => {
  let server: Server
  let orgId = ''
  let venueId = ''
  let categoryId = ''
  const personas: Record<'gerente' | 'duena', string> = { gerente: '', duena: '' }

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: run, email: `${run}@example.test`, phone: '5500000000' } })).id
    venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: run, slug: run, status: 'ACTIVE', seatCapExempt: true } }))
      .id
    for (const [quien, nombre] of [
      ['gerente', 'Lupita'],
      ['duena', 'Rosa'],
    ] as const) {
      personas[quien] = (
        await prisma.staff.create({ data: { email: `${quien}-${run}@example.test`, firstName: nombre, lastName: 'Ruiz' } })
      ).id
      await prisma.staffVenue.create({ data: { staffId: personas[quien], venueId, role: 'MANAGER', active: true } })
    }
    const feature = await prisma.feature.upsert({
      where: { code: 'INVENTORY_TRACKING' },
      update: {},
      create: { code: 'INVENTORY_TRACKING', name: 'Inventario', category: FeatureCategory.OPERATIONS, monthlyPrice: 0 },
    })
    await prisma.venueFeature.create({ data: { venueId, featureId: feature.id, monthlyPrice: 0 } })
    categoryId = (await prisma.menuCategory.create({ data: { venueId, name: run, slug: run } })).id
    await ponerModoDeLotes(new Date(Date.now() - HORA))
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>(listo => server.once('listening', () => listo()))
  })
  afterAll(async () => {
    if (server) await new Promise<void>(listo => server.close(() => listo()))
    await ponerModoDeLotes(null)
    // Sin ids no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
    if (!orgId || !venueId || !personas.gerente || !personas.duena) return
    await prisma.idempotencyRequest.deleteMany({ where: { organizationId: orgId } })
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId } })
    await prisma.inventoryMovement.deleteMany({ where: { inventory: { venueId } } })
    await prisma.inventoryWasteReport.deleteMany({ where: { venueId } })
    await prisma.lowStockAlert.deleteMany({ where: { venueId } })
    await prisma.stockBatch.deleteMany({ where: { venueId } })
    await prisma.rawMaterial.deleteMany({ where: { venueId } })
    await prisma.inventory.deleteMany({ where: { venueId } })
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.notification.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.venueFeature.deleteMany({ where: { venueId } })
    await prisma.staffVenue.deleteMany({ where: { venueId } })
    await prisma.staff.deleteMany({ where: { id: { in: Object.values(personas) } } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  type Articulo = { ruta: string; id: string; nombre: string; existencia: () => Promise<number> }

  /** Un ingrediente con dos lotes de 10: una salida grande escribe dos movimientos. */
  async function ingrediente(): Promise<Articulo> {
    const nombre = `Harina ${randomUUID()}`
    const { id } = await prisma.rawMaterial.create({
      data: {
        venueId,
        name: nombre,
        sku: randomUUID(),
        unit: Unit.KILOGRAM,
        unitType: UnitType.WEIGHT,
        currentStock: N(20),
        minimumStock: N(0),
        reorderPoint: N(0),
        costPerUnit: N(10),
        avgCostPerUnit: N(10),
      },
    })
    for (const dia of [2, 1])
      await prisma.stockBatch.create({
        data: {
          venueId,
          rawMaterialId: id,
          batchNumber: `L${dia}-${randomUUID()}`,
          initialQuantity: N(10),
          remainingQuantity: N(10),
          remainingValue: N(100),
          unit: Unit.KILOGRAM,
          costPerUnit: N(10),
          receivedDate: new Date(Date.now() - dia * 24 * HORA),
        },
      })
    const existencia = async () => (await prisma.rawMaterial.findUniqueOrThrow({ where: { id } })).currentStock.toNumber()
    return { ruta: 'raw-materials', id, nombre, existencia }
  }

  async function producto(): Promise<Articulo> {
    const nombre = `Croissant ${randomUUID()}`
    const { id } = await prisma.product.create({
      data: {
        venueId,
        categoryId,
        name: nombre,
        sku: randomUUID(),
        price: N(40),
        trackInventory: true,
        inventoryMethod: 'QUANTITY',
        inventory: { create: { venueId, currentStock: N(20), minimumStock: N(0) } },
      },
    })
    const existencia = async () => (await prisma.inventory.findUniqueOrThrow({ where: { productId: id } })).currentStock.toNumber()
    return { ruta: 'products', id, nombre, existencia }
  }

  const ajustar = (a: Articulo, cuerpo: object, { llave = randomUUID() as string, quien = personas.gerente } = {}) =>
    request(server)
      .post(`/api/v1/dashboard/venues/${venueId}/inventory/${a.ruta}/${a.id}/adjust-stock`)
      .set(
        'Authorization',
        `Bearer ${jwt.sign({ sub: quien, orgId, venueId, role: 'MANAGER' }, process.env.ACCESS_TOKEN_SECRET as string, { expiresIn: '15m' })}`,
      )
      .set('Idempotency-Key', llave)
      .send(cuerpo)
  /** Lo que manda una ventana recién abierta: todavía no ha enseñado nada. */
  const nueva = (cuerpo: object) => ({ lastSeenMovementId: null, ...cuerpo })

  const deCadaUno = [
    ['un ingrediente', ingrediente],
    ['un producto', producto],
  ] as const

  describe.each(deCadaUno)('%s', (_n, crear) => {
    const entrada = { type: 'PURCHASE', quantity: 5 }

    it('🔴 la misma entrada desde otra ventana: no entra y contesta quién, cuánto y a qué hora', async () => {
      const a = await crear()
      expect((await ajustar(a, nueva(entrada))).status).toBe(200)

      const otra = await ajustar(a, nueva(entrada), { quien: personas.duena })

      expect([otra.status, otra.body.code]).toEqual([409, 'STOCK_ADJUST_LOOKS_REPEATED'])
      expect(otra.body.details).toMatchObject({ quantity: 5, count: 1, createdByName: 'Lupita Ruiz', itemName: a.nombre })
      expect(Date.now() - Date.parse(otra.body.details.createdAt)).toBeLessThan(60_000)
      expect(otra.body.message).toContain('Lupita Ruiz')
      expect(await a.existencia()).toBe(25)
    })

    it('«Sí, es otro» entra con la misma llave, y repetir ese «Sí» (respuesta perdida) no lo suma otra vez', async () => {
      const a = await crear()
      await ajustar(a, nueva(entrada))
      const llave = randomUUID()
      const { lastMovementId } = (await ajustar(a, nueva(entrada), { llave })).body.details

      const si = await ajustar(a, { ...entrada, lastSeenMovementId: lastMovementId }, { llave })
      const repetido = await ajustar(a, { ...entrada, lastSeenMovementId: lastMovementId }, { llave })

      expect([si.status, repetido.status]).toEqual([200, 200])
      expect(await a.existencia()).toBe(30)
    })

    it('🔴 el «Sí» sólo vale para lo que enseñó: si mientras tanto entró otro igual, vuelve a preguntar por los dos', async () => {
      const a = await crear()
      await ajustar(a, nueva(entrada))
      const primera = (await ajustar(a, nueva(entrada))).body.details.lastMovementId
      await ajustar(a, { ...entrada, lastSeenMovementId: primera }, { quien: personas.duena })

      const otra = await ajustar(a, { ...entrada, lastSeenMovementId: primera })

      expect([otra.status, otra.body.details?.count, otra.body.details?.createdByName]).toEqual([409, 2, 'Rosa Ruiz'])
      expect(await a.existencia()).toBe(30)
      expect((await ajustar(a, { ...entrada, lastSeenMovementId: otra.body.details.lastMovementId })).status).toBe(200)
    })

    it('🔴 dos ventanas a la vez con lo mismo: entra una y la otra pregunta', async () => {
      const a = await crear()
      const dos = await Promise.all([ajustar(a, nueva(entrada)), ajustar(a, nueva(entrada), { quien: personas.duena })])
      expect(dos.map(r => r.status).sort()).toEqual([200, 409])
      expect(dos.find(r => r.status === 409)?.body.code).toBe('STOCK_ADJUST_LOOKS_REPEATED')
      expect(await a.existencia()).toBe(25)
    })

    it('🔴 dos salidas iguales a la vez: sale una y la otra pregunta', async () => {
      const a = await crear()
      const salida = nueva({ type: 'ADJUSTMENT', quantity: -5 })
      const dos = await Promise.all([ajustar(a, salida), ajustar(a, salida)])
      expect(dos.map(r => r.status).sort()).toEqual([200, 409])
      expect(await a.existencia()).toBe(15)
    })

    it('🔴 la misma merma con otro folio: no descuenta y pregunta; «Sí» descuenta', async () => {
      const a = await crear()
      const merma = () => ({
        type: a.ruta === 'products' ? 'LOSS' : 'SPOILAGE',
        quantity: -2,
        reasonCode: 'EXPIRED',
        idempotencyKey: randomUUID(),
      })
      const primera = merma()
      expect((await ajustar(a, nueva(primera))).status).toBe(200)
      // El mismo folio es la misma merma: se contesta la que ya quedó, sin preguntar.
      expect((await ajustar(a, nueva(primera))).status).toBe(200)

      const otra = await ajustar(a, nueva(merma()))
      expect([otra.status, otra.body.code, otra.body.details?.quantity]).toEqual([409, 'STOCK_ADJUST_LOOKS_REPEATED', -2])
      expect(await a.existencia()).toBe(18)

      expect((await ajustar(a, { ...merma(), lastSeenMovementId: otra.body.details.lastMovementId })).status).toBe(200)
      expect(await a.existencia()).toBe(16)
    })

    it('🔴 una pérdida que ya se registró por el MCP (sin folio) también se pregunta al registrar la merma (código r6 #1)', async () => {
      const a = await crear()
      const type = a.ruta === 'products' ? 'LOSS' : 'SPOILAGE'
      const porMcp = a.ruta === 'products' ? adjustInventoryStock : adjustStock
      await porMcp(venueId, a.id, { type, quantity: -2 } as never, personas.duena)

      const merma = () => ({ type, quantity: -2, reasonCode: 'EXPIRED', idempotencyKey: randomUUID() })
      const otra = await ajustar(a, nueva(merma()))
      expect([otra.status, otra.body.details]).toEqual([
        409,
        expect.objectContaining({ quantity: -2, count: 1, createdByName: 'Rosa Ruiz' }),
      ])
      expect(await a.existencia()).toBe(18)

      const si = await ajustar(a, { ...merma(), lastSeenMovementId: otra.body.details.lastMovementId })
      expect([si.status, await a.existencia()]).toEqual([200, 16])
      // La siguiente cuenta las dos, la de la bitácora y la del folio.
      expect((await ajustar(a, nueva(merma()))).body.details).toMatchObject({ count: 2, createdByName: 'Lupita Ruiz' })
    })

    it('el mismo recuento (la misma diferencia) también pregunta', async () => {
      const a = await crear()
      await ajustar(a, nueva({ type: 'COUNT', quantity: 2 }))
      expect((await ajustar(a, nueva({ type: 'COUNT', quantity: 2 }))).status).toBe(409)
      expect(await a.existencia()).toBe(22)
    })

    // ── lo que no pregunta ──────────────────────────────────────────────────

    it('otra cantidad, otro tipo o al revés: entran sin preguntar', async () => {
      const a = await crear()
      await ajustar(a, nueva(entrada))
      for (const cuerpo of [
        { type: 'PURCHASE', quantity: 6 },
        { type: 'ADJUSTMENT', quantity: 5 },
        { type: 'ADJUSTMENT', quantity: -5 },
      ])
        expect((await ajustar(a, nueva(cuerpo))).status).toBe(200)
      expect(await a.existencia()).toBe(31)
    })

    it('uno igual de hace más de 12 horas no cuenta', async () => {
      const a = await crear()
      await ajustar(a, nueva(entrada))
      const createdAt = new Date(Date.now() - 12 * HORA - 60_000)
      await prisma.activityLog.updateMany({ where: { venueId, entityId: a.id }, data: { createdAt } })
      expect((await ajustar(a, nueva(entrada))).status).toBe(200)
      expect(await a.existencia()).toBe(30)
    })

    it('🔴 la referencia que escribió la persona no esconde el ajuste, aunque parezca del sistema (código r5 #1)', async () => {
      for (const reference of ['produccion: turno 1', categoryId]) {
        const a = await crear()
        expect((await ajustar(a, nueva({ ...entrada, reference }))).status).toBe(200)
        expect((await ajustar(a, nueva({ ...entrada, reference }))).status).toBe(409)
      }
    })

    it('🔴 dos ajustes distintos que suman lo mismo no son «uno igual» (código r5 #2)', async () => {
      const a = await crear()
      for (const quantity of [-2, -3, -5]) expect((await ajustar(a, nueva({ type: 'ADJUSTMENT', quantity }))).status).toBe(200)
      expect(await a.existencia()).toBe(10)
    })

    it('sin `lastSeenMovementId` (paneles viejos, MCP) no se pregunta: no sabrían contestar', async () => {
      const a = await crear()
      expect((await ajustar(a, entrada)).status).toBe(200)
      expect((await ajustar(a, entrada)).status).toBe(200)
      expect(await a.existencia()).toBe(30)
    })
  })

  it('🔴 lo que movió otra operación no cuenta: ni el conteo que cerró el POS ni lo que regresó un reembolso (código r5 #3)', async () => {
    const p = await producto()
    const { id: inventoryId } = await prisma.inventory.findUniqueOrThrow({ where: { productId: p.id } })
    // Como lo escribe `confirmStockCount`: sin referencia.
    const conteo = { previousStock: 15, newStock: 20, reason: 'Conteo de inventario #1', createdBy: personas.duena }
    await prisma.inventoryMovement.create({ data: { inventoryId, type: 'COUNT', quantity: 5, ...conteo } })
    expect((await ajustar(p, nueva({ type: 'COUNT', quantity: 5 }))).status).toBe(200)

    const i = await ingrediente()
    const data = { name: i.nombre, quantity: 5, type: 'COUNT' }
    await prisma.activityLog.create({ data: { venueId, action: 'STOCK_ADJUSTED', entity: 'RawMaterial', entityId: i.id, data } })
    expect((await ajustar(i, nueva({ type: 'COUNT', quantity: 5 }))).status).toBe(200)

    const regreso = { type: 'ADJUSTMENT', quantity: 5, reference: categoryId, reason: 'Devolución' } as const
    await adjustStock(venueId, i.id, regreso, personas.gerente, null)
    expect((await ajustar(i, nueva({ type: 'ADJUSTMENT', quantity: 5 }))).status).toBe(200)
  })

  it('🔴 un conteo sin diferencia no se queda a medias: si no se puede anotar, tampoco queda la fecha del conteo (código r6 #4)', async () => {
    const { id } = await ingrediente()
    await expect(adjustStock(venueId, id, { type: 'COUNT', quantity: 0 }, 'cnoexisteestapersona00000')).rejects.toThrow()
    const { lastCountAt } = await prisma.rawMaterial.findUniqueOrThrow({ where: { id } })
    expect([lastCountAt, await prisma.activityLog.count({ where: { venueId, entityId: id } })]).toEqual([null, 0])
  })

  it('🔴 una llave cuyo primer intento no ha terminado no afirma que se guardó, aunque ahora traiga otra cantidad (código r5 #5)', async () => {
    const a = await producto()
    const llave = randomUUID()
    await ajustar(a, nueva({ type: 'PURCHASE', quantity: 3 }), { llave })
    await prisma.idempotencyRequest.updateMany({ where: { organizationId: orgId, idempotencyKey: llave }, data: { responseStatus: 0 } })
    const otra = await ajustar(a, nueva({ type: 'PURCHASE', quantity: 2 }), { llave })
    expect([otra.status, otra.body.error]).toEqual([409, 'IDEMPOTENCY_IN_FLIGHT'])
  })

  it('🔴 una salida que tomó de dos lotes (dos movimientos) también se reconoce', async () => {
    const a = await ingrediente()
    const salida = nueva({ type: 'ADJUSTMENT', quantity: -12 })
    expect((await ajustar(a, salida)).status).toBe(200)
    await ajustar(a, nueva({ type: 'PURCHASE', quantity: 30 }))
    expect(await prisma.rawMaterialMovement.count({ where: { rawMaterialId: a.id, quantity: { lt: 0 } } })).toBe(2)

    const otra = await ajustar(a, salida)

    expect([otra.status, otra.body.details?.quantity, otra.body.details?.count]).toEqual([409, -12, 1])
    // Un pedazo de esa salida no es «uno igual» (código r5 #2).
    expect((await ajustar(a, nueva({ type: 'ADJUSTMENT', quantity: -10 }))).status).toBe(200)
    expect(await a.existencia()).toBe(28)
  })

  // ── hz:5b427945:D4 · un recuento deja lo que se contó ──────────────────────
  describe.each(deCadaUno)('recuento de %s', (_n, crear) => {
    const recuento = (contado: number, vio: number) => ({ type: 'COUNT', quantity: contado - vio, expectedStock: vio })
    /**
     * Una salida de 4. Si el conteo tiene apartado el lote más de lo que ella reintenta (3 veces en ~120 ms; pasa con la máquina cargada),
     * contesta «intente de nuevo» sin mover nada: se repite, como haría la persona.
     */
    const salidaDe4 = async (a: Articulo) => {
      let r = await ajustar(a, { type: 'ADJUSTMENT', quantity: -4 })
      while (r.status === 409 && /intente de nuevo/.test(r.body.message)) r = await ajustar(a, { type: 'ADJUSTMENT', quantity: -4 })
      return r
    }

    it('nadie lo movió: queda en lo contado', async () => {
      const a = await crear()
      expect((await ajustar(a, recuento(17, 20))).status).toBe(200)
      expect(await a.existencia()).toBe(17)
    })

    it('🔴 se vendió algo después de abrir la pantalla: no escribe nada y dice cuánto hay; con eso, queda en lo contado', async () => {
      const a = await crear()
      const llave = randomUUID()
      await ajustar(a, { type: 'ADJUSTMENT', quantity: -3 })

      const r = await ajustar(a, recuento(17, 20), { llave })
      expect([r.status, r.body.code, r.body.details]).toEqual([409, 'STOCK_CHANGED_SINCE_SEEN', { itemName: a.nombre, currentStock: 17 }])
      expect(await a.existencia()).toBe(17)

      // «Dejar en 17», con la misma llave de la ventana; repetirlo (respuesta perdida) tampoco mueve nada.
      for (const _ of [1, 2]) expect((await ajustar(a, recuento(17, 17), { llave })).status).toBe(200)
      expect(await a.existencia()).toBe(17)
    })

    it('ya no alcanza porque se vendió casi todo: dice que cambió, no «No alcanza»', async () => {
      const a = await crear()
      await ajustar(a, { type: 'ADJUSTMENT', quantity: -18 })
      const r = await ajustar(a, recuento(5, 20))
      expect([r.status, r.body.code, r.body.details?.currentStock]).toEqual([409, 'STOCK_CHANGED_SINCE_SEEN', 2])
    })

    it('🔴 el recuento que no cambia nada, en el mismo instante que una salida: si se rechaza, tampoco deja su fecha (Codex código r1 #4)', async () => {
      for (let i = 0; i < 8; i++) {
        const a = await crear()
        const [r, salida] = await Promise.all([ajustar(a, recuento(20, 20)), salidaDe4(a)])
        expect(salida.status).toBe(200)
        expect([200, 409]).toContain(r.status)
        if (a.ruta === 'products') continue
        const { lastCountAt } = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: a.id } })
        expect(lastCountAt !== null).toBe(r.status === 200)
      }
    })

    it.each([17, 23])(
      '🔴 en el mismo instante que una salida (contó %i): si se guarda, partió de lo que vio; si no, no movió nada',
      async contado => {
        for (let i = 0; i < 6; i++) {
          const a = await crear()
          const [r, salida] = await Promise.all([ajustar(a, recuento(contado, 20)), salidaDe4(a)])
          expect(salida.status).toBe(200)
          expect([200, 409]).toContain(r.status)
          expect(await a.existencia()).toBe(r.status === 200 ? contado - 4 : 16)
          const conteo =
            a.ruta === 'products'
              ? await prisma.inventoryMovement.findFirst({
                  where: { inventory: { productId: a.id }, type: 'COUNT' },
                  orderBy: { createdAt: 'asc' },
                })
              : await prisma.rawMaterialMovement.findFirst({ where: { rawMaterialId: a.id, type: 'COUNT' }, orderBy: { createdAt: 'asc' } })
          expect(conteo ? conteo.previousStock.toNumber() : null).toBe(r.status === 200 ? 20 : null)
        }
      },
    )
  })

  it('🔴 «Último conteo» del ingrediente: lo pone un conteo que baja, sube o sale igual; ni un ajuste ni un conteo rechazado (hz:19f33a0b:D1)', async () => {
    const fecha = async (id: string) => (await prisma.rawMaterial.findUniqueOrThrow({ where: { id } })).lastCountAt
    for (const quantity of [-3, 3, 0]) {
      const a = await ingrediente()
      expect((await ajustar(a, { type: 'COUNT', quantity, expectedStock: 20 })).status).toBe(200)
      expect([quantity, await fecha(a.id)]).toEqual([quantity, expect.any(Date)])
    }
    const b = await ingrediente()
    expect((await ajustar(b, { type: 'ADJUSTMENT', quantity: -3 })).status).toBe(200)
    expect((await ajustar(b, { type: 'COUNT', quantity: -3, expectedStock: 20 })).status).toBe(409)
    expect(await fecha(b.id)).toBeNull()

    // Un ajuste de 0 que ya había leído la ficha no borra la fecha del conteo que entró antes que él (Codex código r3 #3).
    const c = await ingrediente()
    let cero!: ReturnType<typeof ajustar>
    await prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "RawMaterial" WHERE id = ${c.id} FOR UPDATE`
        cero = ajustar(c, { type: 'ADJUSTMENT', quantity: 0 })
        void cero.then(() => {})
        const formado = async () =>
          (
            await prisma.$queryRaw<Array<{ n: number }>>`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%"RawMaterial"%'`
          )[0].n > 0
        while (!(await formado())) await new Promise(r => setTimeout(r, 50))
        await tx.rawMaterial.update({ where: { id: c.id }, data: { lastCountAt: new Date() } })
      },
      { timeout: 30_000 },
    )
    expect((await cero).status).toBe(200)
    expect(await fecha(c.id)).not.toBeNull()
  })

  it('🔴 una entrada de producto con costo 0 (regalo) se guarda en $0 y no pisa el costo del producto (hz:5b427945:D3)', async () => {
    const a = await producto()
    await prisma.product.update({ where: { id: a.id }, data: { cost: N(12) } })
    expect((await ajustar(a, nueva({ type: 'PURCHASE', quantity: 5, unitCost: 0 }))).status).toBe(200)
    const movimiento = await prisma.inventoryMovement.findFirstOrThrow({ where: { inventory: { productId: a.id }, type: 'PURCHASE' } })
    const { cost } = await prisma.product.findUniqueOrThrow({ where: { id: a.id } })
    expect([await a.existencia(), movimiento.unitCost?.toNumber(), cost?.toNumber()]).toEqual([25, 0, 12])
    expect((await ajustar(a, nueva({ type: 'PURCHASE', quantity: 5, unitCost: -1 }))).status).toBe(400)
    // El Historial la valúa a lo que costó, no a los $12 de la ficha (Codex código r1 #6).
    const historial = await getGlobalMovements(venueId, { page: 1, limit: 20, search: a.nombre })
    expect(historial.data.map(m => [m.type, m.cost, m.unitCost, m.totalCost])).toContainEqual(['PURCHASE', 0, 0, 0])
    // $0.004 se guarda en $0.00: tampoco pisa el costo de la ficha (Codex código r4 #2).
    expect((await ajustar(a, nueva({ type: 'PURCHASE', quantity: 1000, unitCost: 0.004 }))).status).toBe(200)
    expect((await prisma.product.findUniqueOrThrow({ where: { id: a.id } })).cost?.toNumber()).toBe(12)
  })

  it('🔴 0.0004 kg se guarda en 0: no suma nada y no cambia el costo (hz:19f33a0b:D5); 0.7 × $10.35 son $7.245 (D4)', async () => {
    const a = await producto()
    await prisma.product.update({ where: { id: a.id }, data: { cost: N(25) } })
    const ficha = async () => (await prisma.product.findUniqueOrThrow({ where: { id: a.id } })).cost?.toNumber()
    expect((await ajustar(a, nueva({ type: 'PURCHASE', quantity: 0.0004, unitCost: 60 }))).status).toBe(200)
    expect([await a.existencia(), await ficha()]).toEqual([20, 25])
    expect((await ajustar(a, nueva({ type: 'PURCHASE', quantity: -1, unitCost: 60 }))).status).toBe(200)
    expect([await a.existencia(), await ficha()]).toEqual([19, 25])
    expect((await ajustar(a, nueva({ type: 'PURCHASE', quantity: 0.7, unitCost: 10.35 }))).status).toBe(200)
    expect([await a.existencia(), await ficha()]).toEqual([19.7, 10.35])
    const historial = await getGlobalMovements(venueId, { page: 1, limit: 20, search: a.nombre })
    expect(historial.data.map(m => m.totalCost)).toContain(7.245)
  })
})
