// tests/integration/permisos/mermaConPin.integration.test.ts
/**
 * Integration (REAL DB) — Permisos como Square 4e-4 (hz:1c2e2347:D7): «Registrar merma» del POS (`POST /mobile/venues/:venueId/inventory/
 * waste`) con el PIN de un gerente atado al FOLIO de esa merma (`autorizacion` en el cuerpo, llave `merma:<folio>`). El PIN se gasta UNA
 * vez, en la MISMA transacción que descuenta la existencia y escribe la bitácora con quién autorizó. Sin `autorizacion`, lo de hoy.
 *
 * La llave va escrita a mano, como la arma el POS. El arranque de integración simula `logAction`: toda bitácora que está en la base la
 * escribió la transacción. Dos envíos a la vez se fuerzan con candados de verdad, no con la suerte de un `Promise.all`.
 */
import { randomUUID } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'

// La sesión (el JWT) la da la cabecera de la prueba; el puesto, el permiso y la sucursal se resuelven de verdad en la base.
jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: Request, _res: Response, next: NextFunction) => {
    ;(req as any).authContext = { userId: req.headers['x-test-staff'], venueId: req.params.venueId, role: 'WAITER' }
    next()
  },
}))
// El plan de inventario: aquí se prueba el PIN, y que con el plan apagado no se gaste.
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))

import prisma from '@/utils/prismaClient'
import mobileRoutes from '@/routes/mobile.routes'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { aparcarLaSiguienteTransaccion, aTiempo, enEspera, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'

jest.setTimeout(120_000)

const pos = express()
pos.use(express.json())
pos.use('/m', mobileRoutes)
pos.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message })
})

const PERMISO = 'inventory:log-waste'
const YA_NO_SIRVE = 'La autorización ya no sirve para esta merma. Pide el PIN otra vez.'
const SIN_GASTAR = { consumedAt: null, consumedRoute: null }
const UNA_MERMA = { existencia: '8', reportes: 1, bitacoras: 1 }
const SIN_MERMA = { existencia: '10', reportes: 0, bitacoras: 0 }

describe('Permisos 4e-4 · «Registrar merma» del POS con el PIN del gerente atado a su folio (integration, real DB)', () => {
  const RUN = randomUUID()
  const staffIds: string[] = []
  let organizationId = ''
  let venueId = ''
  let gerenteSV = ''
  /** Dos meseros con un Conjunto SIN «Registrar merma»: el POS les pide el PIN. */
  let mesero = { staffId: '', sv: '' }
  let otroMesero = { staffId: '', sv: '' }
  /** Un mesero de fábrica, que sí puede. */
  let conPermiso = { staffId: '', sv: '' }

  const persona = async (role: 'MANAGER' | 'WAITER', permissionSetId?: string) => {
    const s = await prisma.staff.create({
      data: { email: `itest-pin4e4-${randomUUID()}@test.com`, firstName: 'Persona', lastName: 'ITEST', active: true },
    })
    staffIds.push(s.id)
    const sv = await prisma.staffVenue.create({ data: { venueId, staffId: s.id, role, permissionSetId } })
    return { staffId: s.id, sv: sv.id }
  }

  beforeAll(async () => {
    const organization = await prisma.organization.create({
      data: {
        name: `ITEST pin4e4 Org ${RUN}`,
        slug: `itest-pin4e4-org-${RUN}`,
        email: `itest-pin4e4-${RUN}@test.com`,
        phone: '5550000000',
      },
    })
    organizationId = organization.id
    const venue = await prisma.venue.create({
      data: { name: `ITEST pin4e4 ${RUN}`, slug: `itest-pin4e4-${RUN}`, organizationId, timezone: 'America/Mexico_City' },
    })
    venueId = venue.id
    await prisma.venueSettings.create({ data: { venueId, managerPinOverrideEnabled: true } })
    gerenteSV = (await persona('MANAGER')).sv
    const sinMerma = await prisma.permissionSet.create({
      data: { venueId, name: `Sin merma ${RUN}`, permissions: ['payments:create', 'orders:read'] },
    })
    mesero = await persona('WAITER', sinMerma.id)
    otroMesero = await persona('WAITER', sinMerma.id)
    conPermiso = await persona('WAITER')
  })

  // Limpieza acotada al negocio: sin venueId no se borra nada.
  afterAll(async () => {
    if (!venueId) return
    const where = { venueId }
    await prisma.permissionOverride.deleteMany({ where })
    await prisma.activityLog.deleteMany({ where })
    await prisma.rawMaterialMovement.deleteMany({ where })
    await prisma.inventoryWasteReport.deleteMany({ where })
    await prisma.stockBatch.deleteMany({ where })
    await prisma.rawMaterial.deleteMany({ where })
    await prisma.staffVenue.deleteMany({ where })
    await prisma.permissionSet.deleteMany({ where })
    await prisma.venueSettings.deleteMany({ where })
    if (staffIds.length > 0) await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    if (organizationId) await prisma.organization.deleteMany({ where: { id: organizationId } })
  })

  /** Un insumo con 10 kg en dos lotes. */
  const insumo = async () => {
    const lote = (kilos: number, receivedDate: string) => ({
      venueId,
      batchNumber: randomUUID(),
      initialQuantity: kilos,
      remainingQuantity: kilos,
      unit: 'KILOGRAM' as const,
      costPerUnit: 30,
      receivedDate: new Date(receivedDate),
    })
    const { id } = await prisma.rawMaterial.create({
      data: {
        venueId,
        name: 'Jitomate',
        sku: randomUUID(),
        unit: 'KILOGRAM',
        unitType: 'WEIGHT',
        currentStock: 10,
        minimumStock: 0,
        reorderPoint: 0,
        costPerUnit: 30,
        avgCostPerUnit: 30,
        notifyOnLowStock: false,
        batches: { create: [lote(6, '2026-01-01T00:00:00.000Z'), lote(4, '2026-01-02T00:00:00.000Z')] },
      },
    })
    return id
  }

  /** El PIN que el gerente ya tecleó para la merma de `folio`, pedido por el mesero. */
  const pin = async (folio: string, otro: Partial<Prisma.PermissionOverrideUncheckedCreateInput> = {}) => {
    const token = randomUUID()
    await prisma.permissionOverride.create({
      data: {
        venueId,
        token,
        permission: PERMISO,
        authorizedById: gerenteSV,
        requestedById: mesero.sv,
        operationKey: `merma:${folio}`,
        expiresAt: new Date(Date.now() + 60 * 60_000),
        ...otro,
      },
    })
    return token
  }
  const delPin = (token: string) =>
    prisma.permissionOverride.findUniqueOrThrow({ where: { token }, select: { consumedAt: true, consumedRoute: true } })
  const gastadoEn = (folio: string) => ({ consumedAt: expect.any(Date), consumedRoute: `merma:${folio}` })
  const interruptor = (managerPinOverrideEnabled: boolean) =>
    prisma.venueSettings.update({ where: { venueId }, data: { managerPinOverrideEnabled } })

  /** «Registrar merma» de 2 kg, como lo manda el POS. */
  const registrar = (staffId: string, itemId: string, folio: string, extra: Record<string, unknown> = {}) =>
    request(pos)
      .post(`/m/venues/${venueId}/inventory/waste`)
      .set('x-test-staff', staffId)
      .send({ itemType: 'RAW_MATERIAL', itemId, quantity: '2', unit: 'KILOGRAM', reasonCode: 'DROPPED', idempotencyKey: folio, ...extra })

  const bitacoras = (itemId: string) =>
    prisma.activityLog.findMany({
      where: { venueId, action: 'INVENTORY_WASTE_LOGGED', data: { path: ['itemId'], equals: itemId } },
      select: { staffId: true, entityId: true, data: true },
    })
  /** Lo que quedó de ese insumo: su existencia, sus reportes de merma y sus bitácoras. */
  const quedo = async (itemId: string) => {
    const { currentStock } = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: itemId }, select: { currentStock: true } })
    return {
      existencia: currentStock.toString(),
      reportes: await prisma.inventoryWasteReport.count({ where: { venueId, rawMaterialId: itemId } }),
      bitacoras: (await bitacoras(itemId)).length,
    }
  }

  it('registra con el PIN atado: 201, PIN gastado, existencia descontada y bitácora con autorizadoPor', async () => {
    const itemId = await insumo()
    const folio = randomUUID()
    const autorizacion = await pin(folio)

    const r = await registrar(mesero.staffId, itemId, folio, { autorizacion })
    expect(r.status).toBe(201)
    // La respuesta de siempre: nada del PIN.
    expect(r.body).toEqual({ reportId: expect.any(String), declared: '2', deducted: '2', unrecorded: '0' })
    expect(await quedo(itemId)).toEqual(UNA_MERMA)
    expect(await delPin(autorizacion)).toEqual(gastadoEn(folio))
    expect(await bitacoras(itemId)).toEqual([
      {
        staffId: mesero.staffId,
        entityId: r.body.reportId,
        data: expect.objectContaining({ itemName: 'Jitomate', autorizadoPor: gerenteSV }),
      },
    ])
  })

  it('reenvío del mismo folio y PIN: 201 con el mismo reportId, un descuento y una bitácora', async () => {
    const itemId = await insumo()
    const folio = randomUUID()
    const autorizacion = await pin(folio)

    const primero = await registrar(mesero.staffId, itemId, folio, { autorizacion })
    const gastado = await delPin(autorizacion)
    const otraVez = await registrar(mesero.staffId, itemId, folio, { autorizacion })
    expect([primero.status, otraVez.status]).toEqual([201, 201])
    expect(otraVez.body).toEqual(primero.body)
    expect(await quedo(itemId)).toEqual(UNA_MERMA)
    expect(gastado).toEqual(gastadoEn(folio))
    expect(await delPin(autorizacion)).toEqual(gastado)
  })

  // La huella del folio no lleva la autorización.
  it('reenvío SIN la autorización: 201 con el mismo reportId', async () => {
    const itemId = await insumo()
    const folio = randomUUID()

    const primero = await registrar(mesero.staffId, itemId, folio, { autorizacion: await pin(folio) })
    const otraVez = await registrar(mesero.staffId, itemId, folio)
    expect([primero.status, otraVez.status]).toEqual([201, 201])
    expect(otraVez.body).toEqual(primero.body)
    expect(await quedo(itemId)).toEqual(UNA_MERMA)
  })

  it('el folio llega en MAYÚSCULAS y la llave va en minúsculas: 201 y PIN gastado', async () => {
    const itemId = await insumo()
    const folio = randomUUID()
    const autorizacion = await pin(folio)

    const r = await registrar(mesero.staffId, itemId, folio.toUpperCase(), { autorizacion })
    expect(r.status).toBe(201)
    expect(await quedo(itemId)).toEqual(UNA_MERMA)
    expect(await delPin(autorizacion)).toEqual(gastadoEn(folio))
  })

  it('si falla la última escritura (la bitácora), reporte, existencia y PIN se revierten juntos', async () => {
    const itemId = await insumo()
    const folio = randomUUID()
    const autorizacion = await pin(folio)
    // El disparador de `inventory-waste.integration.test.ts`, acotado a este negocio.
    const sufijo = randomUUID().replace(/-/g, '')
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION "merma_pin_${sufijo}"() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN
        IF NEW.action = 'INVENTORY_WASTE_LOGGED' AND NEW."venueId" = '${venueId}' THEN
          RAISE EXCEPTION 'merma-rollback-probe';
        END IF;
        RETURN NEW;
      END
      $body$
    `)
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER "merma_pin_trigger_${sufijo}" BEFORE INSERT ON "ActivityLog" FOR EACH ROW EXECUTE FUNCTION "merma_pin_${sufijo}"()`,
    )
    try {
      const r = await registrar(mesero.staffId, itemId, folio, { autorizacion })
      expect(r.status).toBe(500)
      expect(r.body.error).toContain('merma-rollback-probe')
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "merma_pin_trigger_${sufijo}" ON "ActivityLog"`)
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS "merma_pin_${sufijo}"()`)
    }
    expect(await quedo(itemId)).toEqual(SIN_MERMA)
    expect(await delPin(autorizacion)).toEqual(SIN_GASTAR)

    // Ese mismo PIN registra en el siguiente intento.
    expect((await registrar(mesero.staffId, itemId, folio, { autorizacion })).status).toBe(201)
    expect(await quedo(itemId)).toEqual(UNA_MERMA)
    expect(await delPin(autorizacion)).toEqual(gastadoEn(folio))
  })

  it('dos envíos a la vez: el mismo reportId, un descuento, una bitácora', async () => {
    const itemId = await insumo()
    const folio = randomUUID()
    const autorizacion = await pin(folio)
    // Una petición de supertest sale hasta que alguien la escucha (`then`).
    const enviar = () => enEspera(registrar(mesero.staffId, itemId, folio, { autorizacion }).then(r => r))

    // El primero se queda con todo escrito y sin confirmar; el segundo pasa la revisión del PIN (sigue libre) y espera el insumo.
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const primero = enviar()
      const pid = await aTiempo(aparcada.pid, 20_000, 'el primer envío no llegó a registrar')
      const segundo = enviar()
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /FROM "RawMaterial"/ })).not.toBeNull()
      aparcada.soltar()
      const [a, b] = await Promise.all([primero, segundo])
      expect([a.status, b.status]).toEqual([201, 201])
      expect(b.body).toEqual(a.body)
    } finally {
      aparcada.soltar()
      aparcada.restaurar()
    }
    expect(await quedo(itemId)).toEqual(UNA_MERMA)
    expect(await delPin(autorizacion)).toEqual(gastadoEn(folio))
  })

  it('artículo borrado: 404 y el PIN sigue libre; con ese folio y ese PIN otro artículo sí entra', async () => {
    const borrado = await insumo()
    await prisma.rawMaterial.update({ where: { id: borrado }, data: { active: false, deletedAt: new Date() } })
    const folio = randomUUID()
    const autorizacion = await pin(folio)

    const r = await registrar(mesero.staffId, borrado, folio, { autorizacion })
    expect([r.status, r.body.code]).toEqual([404, 'ITEM_NOT_FOUND'])
    expect(await quedo(borrado)).toEqual(SIN_MERMA)
    expect(await delPin(autorizacion)).toEqual(SIN_GASTAR)

    const otro = await insumo()
    expect((await registrar(mesero.staffId, otro, folio, { autorizacion })).status).toBe(201)
    expect(await quedo(otro)).toEqual(UNA_MERMA)
    expect(await delPin(autorizacion)).toEqual(gastadoEn(folio))
  })

  it.each<[string, string, (folio: string) => Promise<{ autorizacion: string; quien?: string }>]>([
    ['PIN de otro folio', YA_NO_SIRVE, async () => ({ autorizacion: await pin(randomUUID()) })],
    ['PIN vencido', YA_NO_SIRVE, async folio => ({ autorizacion: await pin(folio, { expiresAt: new Date(Date.now() - 1_000) }) })],
    [
      'interruptor apagado',
      YA_NO_SIRVE,
      async folio => {
        const autorizacion = await pin(folio)
        await interruptor(false)
        return { autorizacion }
      },
    ],
    [
      'gerente dado de baja',
      'El gerente que autorizó ya no puede autorizar esto. Pide el PIN a otro.',
      async folio => {
        const gerente = await persona('MANAGER')
        const autorizacion = await pin(folio, { authorizedById: gerente.sv })
        await prisma.staffVenue.update({ where: { id: gerente.sv }, data: { active: false } })
        return { autorizacion }
      },
    ],
    ['presentado por otra persona', YA_NO_SIRVE, async folio => ({ autorizacion: await pin(folio), quien: otroMesero.staffId })],
  ])('%s: 403 AUTORIZACION_NO_SIRVE, nada descontado y el PIN sin gastar', async (_caso, texto, preparar) => {
    const itemId = await insumo()
    const folio = randomUUID()
    try {
      const { autorizacion, quien = mesero.staffId } = await preparar(folio)
      const r = await registrar(quien, itemId, folio, { autorizacion })
      expect(r.status).toBe(403)
      expect(r.body).toEqual({ code: 'AUTORIZACION_NO_SIRVE', error: texto })
      expect(await quedo(itemId)).toEqual(SIN_MERMA)
      expect(await delPin(autorizacion)).toEqual(SIN_GASTAR)
    } finally {
      await interruptor(true)
    }
  })

  it('con el permiso, la autorización no se gasta', async () => {
    const itemId = await insumo()
    const folio = randomUUID()
    const autorizacion = await pin(folio, { requestedById: conPermiso.sv })

    expect((await registrar(conPermiso.staffId, itemId, folio, { autorizacion })).status).toBe(201)
    expect(await quedo(itemId)).toEqual(UNA_MERMA)
    expect(await delPin(autorizacion)).toEqual(SIN_GASTAR)
    expect((await bitacoras(itemId))[0].data).not.toHaveProperty('autorizadoPor')
  })

  it('plan apagado: 403 con featureCode y el PIN sin gastar', async () => {
    const itemId = await insumo()
    const folio = randomUUID()
    const autorizacion = await pin(folio)
    jest.mocked(venueHasFeatureAccess).mockResolvedValue(false)
    try {
      const r = await registrar(mesero.staffId, itemId, folio, { autorizacion })
      expect([r.status, r.body.featureCode]).toEqual([403, 'INVENTORY_TRACKING'])
    } finally {
      jest.mocked(venueHasFeatureAccess).mockResolvedValue(true)
    }
    expect(await quedo(itemId)).toEqual(SIN_MERMA)
    expect(await delPin(autorizacion)).toEqual(SIN_GASTAR)
  })

  it('sin autorización y sin permiso: el 403 de hoy', async () => {
    const itemId = await insumo()

    const r = await registrar(mesero.staffId, itemId, randomUUID())
    expect(r.status).toBe(403)
    expect(r.body).toMatchObject({ required: PERMISO, overridable: true })
    expect(r.body.code).not.toBe('AUTORIZACION_NO_SIRVE')
    expect(await quedo(itemId)).toEqual(SIN_MERMA)
  })

  it.each([['x'], [123]])('`autorizacion` que no es uuid (%p): 422 INVALID_WASTE_PAYLOAD', async autorizacion => {
    const itemId = await insumo()

    const r = await registrar(mesero.staffId, itemId, randomUUID(), { autorizacion })
    expect(r.status).toBe(422)
    expect(r.body).toEqual({ code: 'INVALID_WASTE_PAYLOAD', error: 'Datos de merma inválidos: Autorización inválida' })
    expect(await quedo(itemId)).toEqual(SIN_MERMA)
  })

  // Kotlin manda los nulos explícitos.
  it('`autorizacion: null` = ausente: con permiso 201; sin permiso el 403 de hoy', async () => {
    const itemId = await insumo()

    const sinPermiso = await registrar(mesero.staffId, itemId, randomUUID(), { autorizacion: null })
    expect(sinPermiso.status).toBe(403)
    expect(sinPermiso.body).toMatchObject({ required: PERMISO, overridable: true })
    expect((await registrar(conPermiso.staffId, itemId, randomUUID(), { autorizacion: null })).status).toBe(201)
    expect(await quedo(itemId)).toEqual(UNA_MERMA)
  })
})
