/**
 * Integración (base REAL desechable) — hz:c222f6db:D1: importar clientas con su paquete vigente desde un Excel.
 *
 * Lo que un mock no ve: repetir el archivo, dos pestañas a la vez, el alta normal en el mismo instante y lo que queda escrito de verdad. La
 * decisión de cada renglón, caso por caso, está en `tests/unit/services/customers/revisarRenglones.test.ts`.
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { importarClientas, previsualizar, type RenglonConfirmado, type Resultado } from '@/services/customers/importar/importarClientas'
import type { RenglonPedido } from '@/services/customers/importar/revisarRenglones'
import { createCustomer } from '@/services/dashboard/customer.dashboard.service'
import {
  getCreditPackById,
  getCreditPacks,
  getCustomerPurchases,
  redeemItemManually,
  refundPurchase,
} from '@/services/dashboard/creditPack.dashboard.service'
import { sellPackInPerson } from '@/services/mobile/creditPack.mobile.service'
import { addCivilDays, venueDayKey } from '@/utils/venueDateKeys'

const RUN = Date.now()
const TZ = 'America/Mexico_City'
const hoy = venueDayKey(new Date(), TZ)
const haceUnaSemana = addCivilDays(hoy, -7)

describe('Importar clientas con su paquete (integración, base real)', () => {
  let orgId: string | undefined
  let staffId: string
  let venueId: string
  let staffVenueId: string
  let ocho: { id: string }
  let ilimitado: { id: string }
  let n = 0
  let fila = 1
  const venues: string[] = []

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST Importar', email: `itest-importar-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    const staff = await prisma.staff.create({
      data: { email: `itest-importar-${RUN}@test.com`, firstName: 'Dueña', lastName: 'Prueba' },
      select: { id: true },
    })
    staffId = staff.id
  })

  // Un negocio por prueba: así cada una cuenta sus propias fichas y compras.
  beforeEach(async () => {
    n += 1
    const venue = await prisma.venue.create({
      data: {
        name: `ITEST Importar ${n}`,
        slug: `itest-importar-${n}-${RUN}`,
        organizationId: orgId!,
        address: 'X',
        city: 'X',
        state: 'X',
        country: 'MX',
        zipCode: '00000',
        timezone: TZ,
        status: 'TRIAL' as any,
      },
      select: { id: true },
    })
    venueId = venue.id
    venues.push(venueId)
    const sv = await prisma.staffVenue.create({ data: { staffId, venueId, role: 'OWNER' as any }, select: { id: true } })
    staffVenueId = sv.id
    const category = await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `clases-${n}-${RUN}` } })
    const yoga = await prisma.product.create({
      data: {
        venueId,
        sku: `IM-${n}-${RUN}`,
        name: 'Yoga',
        type: 'CLASS',
        categoryId: category.id,
        price: new Prisma.Decimal(200),
        allowCreditRedemption: true,
      },
      select: { id: true },
    })
    const crear = (name: string, quantity: number, unlimited: boolean) =>
      prisma.creditPack.create({
        data: {
          venueId,
          name,
          price: new Prisma.Decimal(1500),
          validityDays: 30,
          items: { create: [{ productId: yoga.id, quantity, unlimited }] },
        },
        select: { id: true },
      })
    ocho = await crear('8 CLASES', 8, false)
    ilimitado = await crear('Ilimitado', 99999, true)
  })

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    for (const id of venues) {
      await step(() => prisma.creditTransaction.deleteMany({ where: { venueId: id } }))
      await step(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId: id } } }))
      await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId: id } }))
      await step(() => prisma.creditPack.deleteMany({ where: { venueId: id } }))
      await step(() => prisma.referralProgramConfig.deleteMany({ where: { venueId: id } }))
      await step(() => prisma.customer.deleteMany({ where: { venueId: id } }))
      await step(() => prisma.product.deleteMany({ where: { venueId: id } }))
      await step(() => prisma.menuCategory.deleteMany({ where: { venueId: id } }))
      await step(() => prisma.activityLog.deleteMany({ where: { venueId: id } }))
      await step(() => prisma.staffVenue.deleteMany({ where: { venueId: id } }))
      await step(() => prisma.venue.deleteMany({ where: { id } }))
    }
    if (staffId) await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  const ana = (extra: Partial<RenglonPedido> = {}): RenglonPedido => ({
    fila: ++fila,
    nombre: 'Ana',
    apellidos: 'López',
    telefono: '55 1234 5678',
    correo: 'Ana@Correo.com',
    paquete: '8 clases',
    fechaDeCompra: haceUnaSemana,
    quedan: '5',
    ...extra,
  })
  /** Vista previa y palomita en todo, como lo hace la ventana. */
  const confirmar = async (renglones: RenglonPedido[]): Promise<RenglonConfirmado[]> => {
    const revisados = await previsualizar(venueId, renglones)
    return renglones.map((r, i) => ({ ...r, huella: revisados[i].huella, aceptados: revisados[i].avisos.map(a => a.codigo) }))
  }
  const guardar = (renglones: RenglonConfirmado[]) => importarClientas(venueId, renglones, { staffId, origen: 'PANEL' })
  const importar = async (...renglones: RenglonPedido[]) => guardar(await confirmar(renglones))
  const estados = (r: Resultado[]) => r.map(x => x.resultado)
  const fichas = () => prisma.customer.findMany({ where: { venueId }, orderBy: { createdAt: 'asc' } })
  const compras = () =>
    prisma.creditPackPurchase.findMany({
      where: { venueId },
      include: { itemBalances: true, transactions: true },
      orderBy: { createdAt: 'asc' },
    })

  it('quien no ve el contacto (hz:e255fb63:D1) no lo lee en los avisos, y la huella es la misma', async () => {
    await prisma.customer.createMany({
      data: [
        { venueId, firstName: 'Ana', lastName: 'López', phone: '+525599998888' },
        { venueId, phone: '+525512345678', email: 'otro@ejemplo.mx' },
      ],
    })
    const [todo] = await previsualizar(venueId, [ana()])
    const [tapado] = await previsualizar(venueId, [ana()], { sinContacto: true })
    expect(JSON.stringify(todo)).toContain('otro@ejemplo.mx')
    expect(JSON.stringify(todo)).toContain('+525599998888')
    expect(JSON.stringify(tapado)).not.toMatch(/otro@ejemplo\.mx|5599998888/)
    expect(tapado).toMatchObject({ huella: todo.huella, estado: todo.estado, persona: todo.persona })
  })

  it('nueva con dos paquetes: una ficha, dos compras, 5 de 8 en un solo movimiento y ni un peso', async () => {
    const r = await importar(ana({ nota: 'Le debemos una' }), ana({ paquete: 'Ilimitado', quedan: undefined }))
    expect(estados(r)).toEqual(['IMPORTADA', 'IMPORTADA'])

    const [ficha, ...otras] = await fichas()
    expect(otras).toEqual([])
    expect(ficha).toMatchObject({
      firstName: 'Ana',
      lastName: 'López',
      phone: '+525512345678',
      email: 'ana@correo.com',
      marketingConsent: false,
    })
    expect(Number(ficha.totalSpent)).toBe(0)

    const [a, b] = await compras()
    expect(Number(a.amountPaid)).toBe(0)
    expect(venueDayKey(a.purchasedAt, TZ)).toBe(haceUnaSemana)
    expect(venueDayKey(a.expiresAt!, TZ)).toBe(addCivilDays(haceUnaSemana, 30))
    expect(a.itemBalances).toEqual([expect.objectContaining({ originalQuantity: 8, remainingQuantity: 5, unlimited: false })])
    expect(a.transactions).toEqual([
      expect.objectContaining({
        type: 'PURCHASE',
        quantity: 5,
        reason: 'Traído de otro sistema · Le debemos una',
        createdById: staffVenueId,
      }),
    ])
    expect(b.itemBalances).toEqual([expect.objectContaining({ originalQuantity: 99999, remainingQuantity: 99999, unlimited: true })])

    const bitacora = await prisma.activityLog.findMany({ where: { venueId }, select: { action: true, staffId: true } })
    expect(bitacora.map(l => l.action).sort()).toEqual(['CREDIT_PACK_IMPORTED', 'CREDIT_PACK_IMPORTED', 'CUSTOMER_CREATED'])
    expect(bitacora.every(l => l.staffId === staffId)).toBe(true)
  })

  it('se perdió la respuesta: la misma petición contesta «ya estaba», también la del paquete vencido', async () => {
    const pedido = await confirmar([
      ana(),
      ana({ telefono: '5587654321', correo: undefined, nombre: 'Eva', fechaDeCompra: addCivilDays(hoy, -60) }),
    ])
    expect(estados(await guardar(pedido))).toEqual(['IMPORTADA', 'IMPORTADA'])
    expect(estados(await guardar(pedido))).toEqual(['YA_ESTABA', 'YA_ESTABA'])
    expect(await fichas()).toHaveLength(2)
    expect(await compras()).toHaveLength(1)
  })

  it('dos pestañas a la vez con el mismo archivo: una ficha y una compra', async () => {
    const pedido = await confirmar([ana()])
    const [a, b] = await Promise.all([guardar(pedido), guardar(pedido)])
    expect([...estados(a), ...estados(b)].sort()).toEqual(['IMPORTADA', 'YA_ESTABA'])
    expect(await fichas()).toHaveLength(1)
    expect(await compras()).toHaveLength(1)
  })

  it('el alta normal en el mismo instante, con el número escrito distinto: queda una sola ficha', async () => {
    for (let vuelta = 0; vuelta < 5; vuelta += 1) {
      const telefono = `55${String(10_000_000 + vuelta)}`
      const pedido = await confirmar([ana({ telefono, correo: undefined })])
      await Promise.allSettled([
        guardar(pedido),
        createCustomer(venueId, { firstName: 'Ana', lastName: 'López', phone: telefono } as any, staffId),
      ])
      const suyas = await prisma.customer.count({ where: { venueId, phone: { endsWith: telefono } } })
      expect(suyas).toBe(1)
    }
  })

  it('dos homónimas nuevas, con su palomita, entran las dos en la primera vuelta', async () => {
    const r = await importar(ana({ correo: undefined }), ana({ correo: undefined, telefono: '5587654321' }))
    expect(estados(r)).toEqual(['IMPORTADA', 'IMPORTADA'])
  })

  it('el segundo renglón cambió desde la vista previa: no se crea ni la ficha', async () => {
    const pedido = await confirmar([ana(), ana({ paquete: 'Ilimitado', quedan: undefined })])
    await prisma.creditPack.update({ where: { id: ilimitado.id }, data: { validityDays: 60 } })
    const r = await guardar(pedido)
    expect(estados(r)).toEqual(['CAMBIO', 'CAMBIO'])
    expect(r[1].ahora?.paquete?.venceEl).toBe(addCivilDays(haceUnaSemana, 60))
    expect(await fichas()).toEqual([])
  })

  it('un aviso sin palomita no entra', async () => {
    const [pedido] = await confirmar([ana({ nota: 'ojo' })])
    const [r] = await guardar([{ ...pedido, aceptados: [] }])
    expect(r).toMatchObject({ resultado: 'CAMBIO', ahora: { avisos: [{ codigo: 'NOTA' }] } })
    expect(await compras()).toEqual([])
  })

  it('una persona con error no detiene a las demás', async () => {
    const pedido = await confirmar([ana(), ana({ telefono: '5587654321', correo: undefined, nombre: 'Eva' })])
    const r = await guardar([{ ...pedido[0], quedan: '99' }, pedido[1]])
    expect(estados(r)).toEqual(['ERROR', 'IMPORTADA'])
    expect(r[0].error).toMatch(/de 0 a 8/)
  })

  it('volver a subir el archivo no duplica aunque la ficha se juntó, el paquete cambió de nombre, se devolvió o cambió la zona', async () => {
    const renglon = ana()
    await importar(renglon)
    const [vieja] = await fichas()
    const queda = await prisma.customer.create({ data: { venueId, firstName: 'Ana', phone: '5500000000' }, select: { id: true } })
    const [compra] = await compras()
    await prisma.creditPackPurchase.update({ where: { id: compra.id }, data: { customerId: queda.id } })
    await prisma.customer.update({ where: { id: vieja.id }, data: { active: false, phone: null, email: null, juntadaConId: queda.id } })
    expect(estados(await importar(renglon))).toEqual(['YA_ESTABA'])

    await prisma.creditPack.update({ where: { id: ocho.id }, data: { name: 'Paquete de ocho' } })
    await prisma.venue.update({ where: { id: venueId }, data: { timezone: 'America/Tijuana' } })
    await refundPurchase(venueId, compra.id, staffVenueId, 'error')
    expect(estados(await importar(renglon))).toEqual(['YA_ESTABA'])
    expect(await compras()).toHaveLength(1)
    expect(await fichas()).toHaveLength(2)
  })

  it('la ficha se eliminó entre la vista previa y guardar: no le queda paquete a la eliminada', async () => {
    const existe = await prisma.customer.create({ data: { venueId, firstName: 'Ana', lastName: 'López', phone: '5512345678' } })
    const pedido = await confirmar([ana({ correo: undefined })])
    await prisma.customer.update({ where: { id: existe.id }, data: { active: false, phone: null } })
    expect(estados(await guardar(pedido))).toEqual(['CAMBIO'])
    expect(await compras()).toEqual([])
  })

  it('una ficha que ya existía no se modifica', async () => {
    const antes = await prisma.customer.create({
      data: { venueId, firstName: 'ANA', lastName: 'LÓPEZ', phone: '5512345678', notes: 'alergia' },
    })
    expect(estados(await importar(ana()))).toEqual(['IMPORTADA'])
    const [despues] = await fichas()
    expect({ ...despues, updatedAt: null }).toEqual({ ...antes, updatedAt: null })
  })

  it('la sucursal dejó de vender después de la vista previa: error que lo dice y no queda nada', async () => {
    const pedido = await confirmar([ana()])
    await prisma.venue.update({ where: { id: venueId }, data: { salesEnabled: false } })
    const [r] = await guardar(pedido)
    expect(r).toMatchObject({ resultado: 'ERROR', error: 'Esta sucursal no está habilitada para registrar ventas' })
    expect(await fichas()).toEqual([])
  })

  it('no cuenta como vendido, dice que es importada y descontar justo después no pregunta «¿es otro?»', async () => {
    await importar(ana())
    const [ficha] = await fichas()
    await sellPackInPerson(venueId, ocho.id, ficha.id, staffVenueId)
    await sellPackInPerson(venueId, ocho.id, ficha.id, staffVenueId, { deliveryKey: `pos-${n}-${RUN}` })

    const vendidos = (p: { _count: { purchases: number } } | undefined) => p?._count.purchases
    expect(vendidos((await getCreditPacks(venueId)).find(p => p.id === ocho.id))).toBe(2)
    expect(vendidos(await getCreditPackById(venueId, ocho.id))).toBe(2)

    const { purchases } = await getCustomerPurchases(venueId, { customerId: ficha.id })
    expect(purchases.filter(p => (p as { importada?: boolean }).importada).map(p => p.itemBalances[0].remainingQuantity)).toEqual([5])

    const importada = (await compras()).find(c => c.deliveryKey?.startsWith('importado:'))!
    await redeemItemManually(venueId, importada.itemBalances[0].id, staffVenueId, undefined, `canje-${n}-${RUN}`)
    const saldo = await prisma.creditItemBalance.findUniqueOrThrow({ where: { id: importada.itemBalances[0].id } })
    expect(saldo.remainingQuantity).toBe(4)
  })

  it('con referidos prendidos, sólo las nuevas reciben su código', async () => {
    const vieja = await prisma.customer.create({ data: { venueId, firstName: 'Vieja' }, select: { id: true } })
    await prisma.referralProgramConfig.create({ data: { venueId, active: true, codePrefix: 'ITEST' } as any })
    await importar(ana())
    const [a, b] = await fichas()
    expect(a).toMatchObject({ id: vieja.id, referralCode: null })
    expect(b.referralCode).toMatch(/^ITEST/)
  })
})
