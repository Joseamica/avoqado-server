/**
 * Integración (base REAL desechable) — D4: un paquete vendido en el POS se entrega UNA vez.
 *
 * Lo que un mock no ve: el índice único de Postgres, la serialización de dos transacciones a la vez y lo que queda escrito de
 * verdad (una compra, un juego de clases y un solo incremento de `totalSpent`).
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { sellPackInPerson } from '@/services/mobile/creditPack.mobile.service'
import { deactivateCreditPack, updateCreditPack } from '@/services/dashboard/creditPack.dashboard.service'
import { firmarFotoDelPaquete, leerFotoDelPaquete } from '@/services/shared/creditPacksOnPaidOrder'

const RUN = Date.now()

describe('Venta en persona con llave de entrega (integración, base real)', () => {
  let orgId: string | undefined
  let venueId: string
  let staffVenueId: string
  let staffId: string
  let clienta: { id: string }
  let yoga: { id: string }
  let pack: { id: string }
  let n = 0

  const compras = (key: string) =>
    prisma.creditPackPurchase.findMany({ where: { venueId, deliveryKey: key }, include: { itemBalances: true } })
  const gastado = async () =>
    (await prisma.customer.findUniqueOrThrow({ where: { id: clienta.id }, select: { totalSpent: true } })).totalSpent
  const vender = (key: string, foto?: ReturnType<typeof leerFotoDelPaquete>) =>
    sellPackInPerson(venueId, pack.id, clienta.id, staffVenueId, { deliveryKey: key, foto })

  const crearVenue = async (sufijo: string) => {
    const venue = await prisma.venue.create({
      data: {
        name: `ITEST Paquete llave ${sufijo}`,
        slug: `itest-paquete-llave-${sufijo}-${RUN}`,
        organizationId: orgId!,
        address: 'X',
        city: 'X',
        state: 'X',
        country: 'MX',
        zipCode: '00000',
        timezone: 'America/Mexico_City',
        status: 'TRIAL' as any,
      },
      select: { id: true },
    })
    return venue.id
  }

  const limpiarVenue = async (id: string) => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    await step(() => prisma.creditTransaction.deleteMany({ where: { venueId: id } }))
    await step(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId: id } } }))
    await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId: id } }))
    await step(() => prisma.creditPack.deleteMany({ where: { venueId: id } }))
    await step(() => prisma.customer.deleteMany({ where: { venueId: id } }))
    await step(() => prisma.product.deleteMany({ where: { venueId: id } }))
    await step(() => prisma.menuCategory.deleteMany({ where: { venueId: id } }))
    await step(() => prisma.staffVenue.deleteMany({ where: { venueId: id } }))
    await step(() => prisma.venue.deleteMany({ where: { id } }))
  }

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST Paquete llave', email: `itest-paquete-llave-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    venueId = await crearVenue('a')
    const category = await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `clases-${RUN}` } })
    yoga = await prisma.product.create({
      data: { venueId, sku: `PL-yoga-${RUN}`, name: 'Yoga', type: 'CLASS', categoryId: category.id, price: new Prisma.Decimal(200) },
      select: { id: true },
    })
    const staff = await prisma.staff.create({
      data: { email: `itest-paquete-llave-${RUN}@test.com`, firstName: 'Ana', lastName: 'Caja' },
      select: { id: true },
    })
    staffId = staff.id
    const sv = await prisma.staffVenue.create({ data: { staffId, venueId, role: 'CASHIER' as any }, select: { id: true } })
    staffVenueId = sv.id
    clienta = await prisma.customer.create({ data: { venueId, firstName: 'Ana' }, select: { id: true } })
  })

  beforeEach(async () => {
    n += 1
    pack = await prisma.creditPack.create({
      data: {
        venueId,
        name: `10 clases ${n}`,
        price: new Prisma.Decimal(1500),
        validityDays: 30,
        items: { create: [{ productId: yoga.id, quantity: 10 }] },
      },
      select: { id: true },
    })
  })

  afterAll(async () => {
    if (!venueId) return
    await limpiarVenue(venueId)
    await prisma.staff.deleteMany({ where: { id: staffId } }).catch(() => {})
    await prisma.organization.deleteMany({ where: { id: orgId } }).catch(() => {})
  })

  it('🔴 se perdió la respuesta: el reintento contesta la misma compra, con sus clases, y no suma dos veces', async () => {
    const antes = await gastado()
    const primera = await vender(`resp-${n}`)
    const segunda = await vender(`resp-${n}`)

    expect(segunda.id).toBe(primera.id)
    expect(await compras(`resp-${n}`)).toHaveLength(1)
    expect((segunda as any).itemBalances).toHaveLength(1)
    expect((segunda as any).creditPack.name).toContain('10 clases')
    expect(Number(await gastado()) - Number(antes)).toBe(1500)
  })

  it('hz:95925cb6:D13 · se perdió la respuesta y la clienta se juntó con otra: el reintento con el id viejo contesta la misma compra', async () => {
    const vieja = await prisma.customer.create({ data: { venueId, firstName: 'Vieja' }, select: { id: true } })
    const primera = await sellPackInPerson(venueId, pack.id, vieja.id, staffVenueId, { deliveryKey: `junta-${n}` })
    // La junta de madrugada: la compra pasa a la que quedó y la vieja apunta a ella.
    const queda = await prisma.customer.create({ data: { venueId, firstName: 'Queda' }, select: { id: true } })
    await prisma.creditPackPurchase.update({ where: { id: primera.id }, data: { customerId: queda.id } })
    await prisma.customer.update({ where: { id: vieja.id }, data: { active: false, juntadaConId: queda.id } })
    // La tablet reintenta con lo que tenía (el id viejo y la misma llave).
    const segunda = await sellPackInPerson(venueId, pack.id, vieja.id, staffVenueId, { deliveryKey: `junta-${n}` })
    expect(segunda.id).toBe(primera.id)
    expect(await compras(`junta-${n}`)).toHaveLength(1)
  })

  it('Codex r5 #3 · una venta NUEVA con el id de una ficha juntada cuenta el máximo con las compras de la que quedó', async () => {
    const vieja = await prisma.customer.create({ data: { venueId, firstName: 'Vieja' }, select: { id: true } })
    const queda = await prisma.customer.create({ data: { venueId, firstName: 'Queda' }, select: { id: true } })
    await sellPackInPerson(venueId, pack.id, queda.id, staffVenueId, { deliveryKey: `tope-junta-a-${n}` })
    await prisma.customer.update({ where: { id: vieja.id }, data: { active: false, juntadaConId: queda.id } })
    await prisma.creditPack.update({ where: { id: pack.id }, data: { maxPerCustomer: 1 } })
    try {
      // La tablet tenía abierta la ficha vieja y vende otro paquete: la que quedó ya tiene uno de uno.
      await expect(sellPackInPerson(venueId, pack.id, vieja.id, staffVenueId, { deliveryKey: `tope-junta-b-${n}` })).rejects.toThrow(
        'alcanzó el máximo',
      )
      expect(await prisma.creditPackPurchase.count({ where: { venueId, creditPackId: pack.id, customerId: queda.id } })).toBe(1)
    } finally {
      await prisma.creditPack.update({ where: { id: pack.id }, data: { maxPerCustomer: null } })
    }
  })

  it('🔴 dos a la vez con la misma llave: una sola compra, y las dos contestan esa', async () => {
    const antes = await gastado()
    const r = await Promise.all(Array.from({ length: 5 }, () => vender(`dos-${n}`)))

    expect(new Set(r.map(c => c.id)).size).toBe(1)
    const filas = await compras(`dos-${n}`)
    expect(filas).toHaveLength(1)
    expect(filas[0].itemBalances).toHaveLength(1)
    expect(Number(await gastado()) - Number(antes)).toBe(1500)
  })

  it('🔴 dos a la vez con tope 1: la perdedora contesta la compra, no «alcanzó el máximo»', async () => {
    await prisma.creditPack.update({ where: { id: pack.id }, data: { maxPerCustomer: 1 } })
    const r = await Promise.all([vender(`tope-${n}`), vender(`tope-${n}`), vender(`tope-${n}`)])

    expect(new Set(r.map(c => c.id)).size).toBe(1)
    expect(await compras(`tope-${n}`)).toHaveLength(1)
  })

  // hz:nube0000:na7ffe52 · hz:develop0:b553e3a6: Postgres rechaza a la perdedora mientras la ganadora TERMINA de guardar, y en ese
  // instante su compra todavía no se ve. El peso extra alarga el guardado y las demás llegan escalonadas: sin el arreglo falla
  // cerca de la mitad de las vueltas (medido: 345 de 750).
  it.each([
    ['sin tope', null],
    ['con tope 1', 1],
  ])(
    '🔴 llegan mientras la primera termina de guardar (%s): una sola compra, y todas contestan esa',
    async (_caso, maxPerCustomer) => {
      await prisma.creditPack.update({ where: { id: pack.id }, data: { maxPerCustomer } })
      const real = prisma.$transaction.bind(prisma) as (...a: any[]) => Promise<any>
      let choques = 0
      const espia = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: any, opciones?: any) =>
        real(async (tx: any) => {
          const r = await fn(tx)
          if (opciones?.isolationLevel === 'Serializable')
            await tx.$executeRaw`SELECT pg_logical_emit_message(true, 'itest', repeat('x', 6291456))`
          return r
        }, opciones).catch(e => {
          if (e.code === 'P2034') choques += 1
          throw e
        })) as any)
      try {
        for (let vuelta = 0; vuelta < 15; vuelta += 1) {
          const key = `guardando-${n}-${vuelta}`
          const antes = await gastado()
          const r = await Promise.all(
            Array.from({ length: 5 }, async (_x, i) => {
              await new Promise(listo => setTimeout(listo, i * (5 + vuelta)))
              return vender(key)
            }),
          )

          expect(new Set(r.map(c => c.id)).size).toBe(1)
          expect(await compras(key)).toHaveLength(1)
          expect(Number(await gastado()) - Number(antes)).toBe(1500)
          // Devuelta, no cuenta para el tope de la siguiente vuelta.
          await prisma.creditPackPurchase.updateMany({ where: { venueId, deliveryKey: key }, data: { status: 'REFUNDED' } })
        }
        expect(choques).toBeGreaterThan(0) // sin choques, esta prueba no estaría probando nada
      } finally {
        espia.mockRestore()
      }
    },
    60_000,
  )

  it('🔴 el reintento gana aunque la dueña ya apagó el paquete', async () => {
    const primera = await vender(`apagado-${n}`)
    await deactivateCreditPack(venueId, pack.id)

    const segunda = await vender(`apagado-${n}`)

    expect(segunda.id).toBe(primera.id)
  })

  it('🔴 con la foto se entrega lo VENDIDO aunque la dueña lo editó y lo apagó', async () => {
    const hoy = await prisma.creditPack.findUniqueOrThrow({ where: { id: pack.id }, include: { items: true } })
    const foto = leerFotoDelPaquete(firmarFotoDelPaquete(hoy))
    await updateCreditPack(venueId, pack.id, { price: 2000, items: [{ productId: yoga.id, quantity: 5 }] } as any)
    await deactivateCreditPack(venueId, pack.id)

    const entregada = await vender(`foto-${n}`, foto)

    expect(Number(entregada.amountPaid)).toBe(1500)
    expect((entregada as any).itemBalances[0]).toMatchObject({ productId: yoga.id, originalQuantity: 10, creditPackItemId: null })
  })

  it('sin foto, el paquete apagado es un rechazo visible', async () => {
    await deactivateCreditPack(venueId, pack.id)

    await expect(vender(`sinfoto-${n}`)).rejects.toMatchObject({ statusCode: 400 })
    expect(await compras(`sinfoto-${n}`)).toHaveLength(0)
  })

  it('🔴 la misma llave en OTRO negocio no choca: la unicidad es por negocio', async () => {
    const otro = await crearVenue('b')
    const cat = await prisma.menuCategory.create({ data: { venueId: otro, name: 'C', slug: `c-${RUN}` } })
    const prod = await prisma.product.create({
      data: { venueId: otro, sku: `PL-o-${RUN}`, name: 'O', type: 'CLASS', categoryId: cat.id, price: new Prisma.Decimal(100) },
      select: { id: true },
    })
    const cli = await prisma.customer.create({ data: { venueId: otro, firstName: 'B' }, select: { id: true } })
    const pk = await prisma.creditPack.create({
      data: { venueId: otro, name: 'P', price: new Prisma.Decimal(100), items: { create: [{ productId: prod.id, quantity: 1 }] } },
      select: { id: true },
    })
    const sv = await prisma.staffVenue.create({ data: { staffId, venueId: otro, role: 'CASHIER' as any }, select: { id: true } })

    try {
      const aqui = await vender(`compartida-${n}`)
      const alla = await sellPackInPerson(otro, pk.id, cli.id, sv.id, { deliveryKey: `compartida-${n}` })
      expect(alla.id).not.toBe(aqui.id)
    } finally {
      await limpiarVenue(otro)
    }
  })

  // hz:1f4cd856:D1: vendió Ana sin red, entró Luis y la entrega sube con la sesión de Luis.
  describe('quién vendió', () => {
    let luis: { id: string }
    let svLuis: { id: string }

    beforeAll(async () => {
      luis = await prisma.staff.create({
        data: { email: `itest-paquete-llave-luis-${RUN}@test.com`, firstName: 'Luis', lastName: 'Gerente' },
        select: { id: true },
      })
      svLuis = await prisma.staffVenue.create({ data: { staffId: luis.id, venueId, role: 'MANAGER' as any }, select: { id: true } })
    })

    afterEach(async () => {
      await prisma.staffVenue.update({ where: { id: staffVenueId }, data: { active: true } })
      await prisma.staff.update({ where: { id: staffId }, data: { active: true } })
    })

    afterAll(async () => {
      if (!venueId || !luis) return
      await prisma.activityLog.deleteMany({ where: { venueId } }).catch(() => {})
      await prisma.creditTransaction
        .updateMany({ where: { venueId, createdById: svLuis?.id }, data: { createdById: null } })
        .catch(() => {})
      await prisma.staffVenue.deleteMany({ where: { staffId: luis.id } }).catch(() => {})
      await prisma.staff.deleteMany({ where: { id: luis.id } }).catch(() => {})
    })

    const entregaLuis = (key: string, soldByStaffId?: string) =>
      sellPackInPerson(venueId, pack.id, clienta.id, svLuis.id, { deliveryKey: key, soldByStaffId })
    const autores = async (purchaseId: string) =>
      (await prisma.creditTransaction.findMany({ where: { creditPackPurchaseId: purchaseId }, select: { createdById: true } })).map(
        t => t.createdById,
      )
    const notas = (purchaseId: string) =>
      prisma.activityLog.findMany({ where: { venueId, entityId: purchaseId, action: 'CREDIT_PACK_SALE_DELIVERED_BY_OTHER' } })

    it('🔴 la venta queda a nombre de quien vendió, y la bitácora dice quién la entregó', async () => {
      const compra = await entregaLuis(`autor-${n}`, staffId)

      expect(await autores(compra.id)).toEqual([staffVenueId])
      const [nota, ...mas] = await notas(compra.id)
      expect(mas).toHaveLength(0)
      expect(nota.staffId).toBe(luis.id)
      expect(nota.data).toEqual({ vendio: 'Ana Caja', vendioId: staffId, quedoASuNombre: true })
    })

    it('🔴 el reintento con otra sesión no cambia al vendedor ni repite la nota', async () => {
      const compra = await entregaLuis(`autor2-${n}`, staffId)
      const otra = await sellPackInPerson(venueId, pack.id, clienta.id, staffVenueId, {
        deliveryKey: `autor2-${n}`,
        soldByStaffId: luis.id,
      })

      expect(otra.id).toBe(compra.id)
      expect(await autores(compra.id)).toEqual([staffVenueId])
      expect(await notas(compra.id)).toHaveLength(1)
    })

    it.each([
      ['la dieron de baja en la sucursal', () => prisma.staffVenue.update({ where: { id: staffVenueId }, data: { active: false } })],
      ['su cuenta está desactivada', () => prisma.staff.update({ where: { id: staffId }, data: { active: false } })],
    ])('si %s, la entrega NO se atora: queda a nombre de quien la entregó, con nota', async (_caso, baja) => {
      await baja()
      const compra = await entregaLuis(`baja-${_caso.length}-${n}`, staffId)

      expect(await autores(compra.id)).toEqual([svLuis.id])
      expect((await notas(compra.id))[0].data).toEqual({ vendio: 'Ana Caja', vendioId: staffId, quedoASuNombre: false })
    })

    it('un id inventado o de otra sucursal no se cree', async () => {
      const compra = await entregaLuis(`ajeno-${n}`, 'cinventado0000000000000000')

      expect(await autores(compra.id)).toEqual([svLuis.id])
      expect((await notas(compra.id))[0].data).toEqual({ vendioId: 'cinventado0000000000000000', quedoASuNombre: false })
    })

    it('quien vendió la entrega ella misma, o la app no dice quién: como hoy y sin nota', async () => {
      const misma = await entregaLuis(`misma-${n}`, luis.id)
      const vieja = await entregaLuis(`vieja-${n}`)

      expect(await autores(misma.id)).toEqual([svLuis.id])
      expect(await autores(vieja.id)).toEqual([svLuis.id])
      expect([...(await notas(misma.id)), ...(await notas(vieja.id))]).toHaveLength(0)
    })
  })

  it('apps viejas: sin llave, cada llamada crea su compra, como hoy', async () => {
    const a = await sellPackInPerson(venueId, pack.id, clienta.id, staffVenueId)
    const b = await sellPackInPerson(venueId, pack.id, clienta.id, staffVenueId)

    expect(a.id).not.toBe(b.id)
    expect((a as any).deliveryKey).toBeNull()
  })

  // D679 (W7): el saldo copia la marca de lo vendido, del catálogo o de la foto firmada.
  it('vender un Ilimitado (catálogo y foto) deja saldo 99999 con la marca; la foto manda aunque la dueña lo cambie después', async () => {
    const ilimitado = await prisma.creditPack.create({
      data: {
        venueId,
        name: `Ilimitado ${n}`,
        price: new Prisma.Decimal(2500),
        validityDays: 30,
        items: { create: [{ productId: yoga.id, quantity: 99999, unlimited: true }] },
      },
      include: { items: true },
    })
    const saldo = (compra: any) => compra.itemBalances[0]

    const delCatalogo = await sellPackInPerson(venueId, ilimitado.id, clienta.id, staffVenueId, { deliveryKey: `ili-cat-${n}` })
    expect(saldo(delCatalogo)).toMatchObject({ originalQuantity: 99999, remainingQuantity: 99999, unlimited: true })

    const foto = leerFotoDelPaquete(firmarFotoDelPaquete(ilimitado))
    expect(foto!.items).toEqual([{ productId: yoga.id, quantity: 99999, unlimited: true }])
    // La dueña lo vuelve normal (10) antes de que llegue la venta sin red: se entrega lo vendido.
    await prisma.creditPackItem.updateMany({ where: { creditPackId: ilimitado.id }, data: { quantity: 10, unlimited: false } })
    const deLaFoto = await sellPackInPerson(venueId, ilimitado.id, clienta.id, staffVenueId, { deliveryKey: `ili-foto-${n}`, foto })
    expect(saldo(deLaFoto)).toMatchObject({ originalQuantity: 99999, remainingQuantity: 99999, unlimited: true, creditPackItemId: null })
  })
})
