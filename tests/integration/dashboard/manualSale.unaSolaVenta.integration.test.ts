/**
 * Una SIM, una venta en «Subir ventas fuera de TPV» (hz:0b19f986:D5), contra Postgres REAL: la carrera sólo existe con
 * dos transacciones de verdad leyendo la misma fila.
 *
 * Antes: dos subidas a la vez leían la SIM como AVAILABLE y las dos escribían → 2 órdenes, 2 cobros y 2 verificaciones por
 * SIM (doble en Ventas y en las comisiones de Cash Out). Una SIM con ficha de organización y de sucursal se vendía por la
 * de sucursal y se podía volver a vender por la otra. Ahora se apartan todas las fichas del ICCID: la segunda espera, ve
 * una vendida y sale «ICCID ya vendido», sin escribir nada. Y un reintento tras perder la respuesta del COMMIT reconoce
 * su propia venta en vez de contarla como «omitida».
 *
 * Correr (va a la nube con su base propia; nunca contra av-db-25):
 *   AVQ_TREE=<worktree> ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration \
 *     --testPathPattern "dashboard/manualSale.unaSolaVenta" --detectOpenHandles=false --ci
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { bulkManualSales, createOneManualSale, llaveDeLaSim } from '@/services/dashboard/manualSale.service'
import { serializedInventoryService } from '@/services/serialized-inventory/serializedInventory.service'
import type { ManualSaleRowInput } from '@/schemas/dashboard/manualSale.schema'

jest.setTimeout(120000)

const sufijo = randomUUID().slice(0, 8)
const OPCIONES = { requireLinkingNumber: false }
let orgId: string
let venueId: string
let tienda: string
let vendedorId: string
let categoriaId: string

let consecutivo = 0
async function nuevaSim(): Promise<string> {
  consecutivo += 1
  const serialNumber = `8952${String(Date.now()).slice(-9)}${String(consecutivo).padStart(6, '0')}`
  // Como las de la carga real: de la ORGANIZACIÓN (sin sucursal), en custodia del supervisor.
  await prisma.serializedItem.create({
    data: { organizationId: orgId, categoryId: categoriaId, serialNumber, createdBy: vendedorId, custodyState: 'SUPERVISOR_HELD' },
  })
  return serialNumber
}

const filaDe = (iccid: string): ManualSaleRowInput => ({
  iccid,
  promoterCode: `D5-${sufijo}`,
  storeName: tienda,
  saleDate: '2026-11-30',
  saleType: 'Línea nueva',
  paymentForm: 'Efectivo',
  amount: 150,
})

/** Lo que quedó en Postgres para una SIM. */
async function ventasDe(serial: string) {
  const ordenes = await prisma.order.findMany({ where: { venueId, items: { some: { productSku: serial } } }, include: { items: true } })
  const cobros = await prisma.payment.findMany({ where: { orderId: { in: ordenes.map(o => o.id) } } })
  const verificaciones = await prisma.saleVerification.findMany({ where: { venueId, serialNumbers: { has: serial } } })
  const sim = await prisma.serializedItem.findFirstOrThrow({ where: { organizationId: orgId, serialNumber: serial } })
  return { ordenes, cobros, verificaciones, sim }
}

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: `D5 ${sufijo}`, email: `d5-${sufijo}@example.test`, phone: '5500000000' } })).id
  tienda = `Tienda D5 ${sufijo} (898)`
  venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: tienda, slug: `d5-${sufijo}` } })).id
  vendedorId = (
    await prisma.staff.create({
      data: {
        email: `d5-${sufijo}@example.test`,
        firstName: 'Promotor',
        lastName: 'D5',
        employeeCode: `D5-${sufijo}`,
        organizations: { create: { organizationId: orgId, role: 'MEMBER', isPrimary: true, isActive: true } },
        venues: { create: { venueId, role: 'CASHIER', active: true } },
      },
    })
  ).id
  categoriaId = (await prisma.itemCategory.create({ data: { organizationId: orgId, name: `SIM D5 ${sufijo}` } })).id
})

afterEach(() => jest.restoreAllMocks())

afterAll(async () => {
  // Si el arranque falló antes de crear el negocio, un `venueId` vacío borraría filas ajenas (Prisma ignora el filtro undefined).
  if (!venueId || !orgId) return
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.saleVerification.deleteMany({ where: { venueId } })
  await prisma.payment.deleteMany({ where: { venueId } })
  // Las de organización y las de sucursal; sus eventos de custodia se van en cascada.
  await prisma.serializedItem.deleteMany({ where: { OR: [{ organizationId: orgId }, { venueId }] } })
  await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.itemCategory.deleteMany({ where: { organizationId: orgId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  await prisma.staffOrganization.deleteMany({ where: { organizationId: orgId } })
  // Sin vendedor creado, `id: undefined` sería un borrado sin filtro (Codex r2).
  if (vendedorId) await prisma.staff.deleteMany({ where: { id: vendedorId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

describe('Subir ventas fuera de TPV — dos peticiones iguales a la vez (D5)', () => {
  it('dos creaciones EN PARALELO con la misma SIM dejan 1 orden, 1 cobro y 1 verificación; la otra sale «ICCID ya vendido»', async () => {
    // Varias SIMs, una pareja a la vez: sin el candado, cada pareja vendía dos veces.
    for (let i = 0; i < 3; i++) {
      const serial = await nuevaSim()

      const resultados = await Promise.all([
        createOneManualSale(orgId, vendedorId, filaDe(serial), OPCIONES),
        createOneManualSale(orgId, vendedorId, filaDe(serial), OPCIONES),
      ])

      const ganadoras = resultados.filter(r => r.ok)
      expect(ganadoras).toHaveLength(1)
      expect(resultados.filter(r => !r.ok)).toEqual([{ ok: false, error: 'ICCID ya vendido' }])
      const { ordenes, cobros, verificaciones, sim } = await ventasDe(serial)
      expect(ordenes).toHaveLength(1)
      expect(cobros).toHaveLength(1)
      expect(verificaciones).toHaveLength(1)
      expect(ordenes[0].id).toBe((ganadoras[0] as { orderId: string }).orderId)
      expect(sim).toMatchObject({ status: 'SOLD', orderItemId: ordenes[0].items[0].id, sellingVenueId: venueId })
    }
  })

  it('dos subidas del mismo archivo a la vez: cada SIM se crea en una y sale en «Omitidas» de la otra, nunca en «Errores»', async () => {
    const seriales = [await nuevaSim(), await nuevaSim()]
    const archivo = seriales.map(filaDe)

    const [a, b] = await Promise.all([
      bulkManualSales(orgId, vendedorId, archivo, true, OPCIONES),
      bulkManualSales(orgId, vendedorId, archivo, true, OPCIONES),
    ])

    expect([...a.error, ...b.error]).toEqual([])
    expect([...a.crear, ...b.crear].map(r => r.iccid).sort()).toEqual([...seriales].sort())
    expect([...a.omitir, ...b.omitir].map(r => [r.iccid, r.motivo]).sort()).toEqual([...seriales].sort().map(s => [s, 'ICCID ya vendido']))
    for (const serial of seriales) {
      const { ordenes, cobros, verificaciones } = await ventasDe(serial)
      expect([ordenes.length, cobros.length, verificaciones.length]).toEqual([1, 1, 1])
    }
  })

  it('la SIM con ficha de organización Y de sucursal se vende una sola vez: a la vez y en otra carga después', async () => {
    const serial = await nuevaSim()
    // La segunda ficha, como la deja la carga de stock por sucursal.
    await prisma.serializedItem.create({ data: { venueId, categoryId: categoriaId, serialNumber: serial, createdBy: vendedorId } })

    const aLaVez = await Promise.all([
      createOneManualSale(orgId, vendedorId, filaDe(serial), OPCIONES),
      createOneManualSale(orgId, vendedorId, filaDe(serial), OPCIONES),
    ])
    const despues = await createOneManualSale(orgId, vendedorId, filaDe(serial), OPCIONES)

    expect(aLaVez.filter(r => r.ok)).toHaveLength(1)
    expect([...aLaVez.filter(r => !r.ok), despues]).toEqual([
      { ok: false, error: 'ICCID ya vendido' },
      { ok: false, error: 'ICCID ya vendido' },
    ])
    const { ordenes, cobros, verificaciones } = await ventasDe(serial)
    expect([ordenes.length, cobros.length, verificaciones.length]).toEqual([1, 1, 1])
    // `markAsSold` vende UNA ficha (la de la sucursal); la otra no se toca, pero ya no deja volver a vender la SIM.
    const fichas = await prisma.serializedItem.findMany({
      where: { serialNumber: serial, OR: [{ organizationId: orgId }, { venueId }] },
      select: { status: true, orderItemId: true },
      take: 5,
    })
    expect(fichas.filter(f => f.status === 'SOLD')).toEqual([{ status: 'SOLD', orderItemId: ordenes[0].items[0].id }])
  })

  // hz:3d4be3d8:D4: la carga validaba la ficha de la organización y vendía la de la sucursal, que estaba dañada.
  it('una SIM que una sucursal marcó dañada no se sube: lo dice la vista previa, y al subirla no se escribe nada', async () => {
    const serial = await nuevaSim()
    await prisma.serializedItem.create({ data: { venueId, categoryId: categoriaId, serialNumber: serial, createdBy: vendedorId } })
    await serializedInventoryService.markAsDamaged(venueId, serial)

    const previa = await bulkManualSales(orgId, vendedorId, [filaDe(serial)], false, OPCIONES)
    const subida = await bulkManualSales(orgId, vendedorId, [filaDe(serial.toLowerCase())], true, OPCIONES)

    for (const r of [previa, subida]) {
      expect(r.crear).toEqual([])
      expect(r.error.map(e => e.motivo)).toEqual(['ICCID marcado como dañado'])
    }
    const { ordenes, cobros, verificaciones } = await ventasDe(serial)
    expect([ordenes.length, cobros.length, verificaciones.length]).toEqual([0, 0, 0])
    const deLaSucursal = await prisma.serializedItem.findFirstOrThrow({ where: { venueId, serialNumber: serial } })
    expect(deLaSucursal).toMatchObject({ status: 'DAMAGED', orderItemId: null })
  })

  it('si la marcan dañada cuando la carga ya la revisó, no se vende y la marca no se pierde (hz:3d4be3d8:D4, Codex r2 #2)', async () => {
    const serial = await nuevaSim()
    await prisma.serializedItem.create({ data: { venueId, categoryId: categoriaId, serialNumber: serial, createdBy: vendedorId } })
    const vender = serializedInventoryService.markAsSold.bind(serializedInventoryService)
    const espia = jest.spyOn(serializedInventoryService, 'markAsSold').mockImplementationOnce(async (...a) => {
      await serializedInventoryService.markAsDamaged(venueId, serial) // el gerente, por el asistente, en ese momento
      return vender(...a)
    })
    try {
      expect(await createOneManualSale(orgId, vendedorId, filaDe(serial), OPCIONES)).toEqual({
        ok: false,
        error: `«${serial}» está marcado como dañado y no se puede vender. Avísale a tu gerente.`,
        code: 'ITEM_DAMAGED',
      })
    } finally {
      espia.mockRestore()
    }
    const { ordenes, cobros, verificaciones } = await ventasDe(serial)
    expect([ordenes.length, cobros.length, verificaciones.length]).toEqual([0, 0, 0])
    const deLaSucursal = await prisma.serializedItem.findFirstOrThrow({ where: { venueId, serialNumber: serial } })
    expect(deLaSucursal).toMatchObject({ status: 'DAMAGED', orderItemId: null })
  })

  it('una ficha de sucursal que se vende MIENTRAS esta carga espera el candado ya no deja vender la SIM (Codex r1, #2)', async () => {
    const serial = await nuevaSim()
    // Otra carga de la misma SIM tiene el candado; mientras esta espera, aparece y se vende una ficha de sucursal.
    let soltar!: () => void
    const puedeSeguir = new Promise<void>(r => (soltar = r))
    let avisar!: () => void
    const yaLoTiene = new Promise<void>(r => (avisar = r))
    const laOtra = prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${llaveDeLaSim(orgId, serial)}, 0))::text`
      avisar()
      await puedeSeguir
      await tx.serializedItem.create({
        data: { venueId, categoryId: categoriaId, serialNumber: serial, createdBy: vendedorId, status: 'SOLD', custodyState: 'SOLD' },
      })
    })
    await yaLoTiene
    const estaCarga = createOneManualSale(orgId, vendedorId, filaDe(serial), OPCIONES)
    await new Promise(r => setTimeout(r, 400)) // esta carga ya está esperando el candado
    soltar()
    await laOtra

    expect(await estaCarga).toEqual({ ok: false, error: 'ICCID ya vendido' })
    const { ordenes, cobros, verificaciones } = await ventasDe(serial)
    expect([ordenes.length, cobros.length, verificaciones.length]).toEqual([0, 0, 0])
  })

  it('si el COMMIT se guardó pero se perdió la respuesta, el reintento devuelve ESA venta (no «omitida») y no crea otra', async () => {
    const serial = await nuevaSim()
    const real = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>
    jest.spyOn(prisma, '$transaction').mockImplementationOnce((async (...a: unknown[]) => {
      await real(...a)
      throw Object.assign(new Error('Server has closed the connection.'), { code: 'P1017' })
    }) as never)

    const resultado = await createOneManualSale(orgId, vendedorId, filaDe(serial), OPCIONES)

    expect(prisma.$transaction).toHaveBeenCalledTimes(2)
    const { ordenes, cobros, verificaciones } = await ventasDe(serial)
    expect([ordenes.length, cobros.length, verificaciones.length]).toEqual([1, 1, 1])
    expect(resultado).toEqual({
      ok: true,
      orderId: ordenes[0].id,
      verificationId: verificaciones[0].id,
      venueId,
      saleStatus: 'COMPLETED',
    })
  })
})
