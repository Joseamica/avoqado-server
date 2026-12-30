import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { deleteVenue } from '@/services/dashboard/venue.dashboard.service'

/** Encargos, bloque 1a-1: lo que la BASE garantiza sola (un borrador a la vez, folio por sucursal y la ficha de cliente que quedó). */
describe('Encargos: lo que garantizan las tablas', () => {
  const venueIds: string[] = []
  let orgId: string | undefined
  let venueId = ''
  let customerId = ''
  let encargoId = ''
  let folio = 0

  async function sucursal() {
    const nombre = `itest-encargos-${randomUUID()}`
    const { id } = await prisma.venue.create({
      data: { organizationId: orgId!, name: nombre, slug: nombre, timezone: 'America/Mexico_City' },
    })
    venueIds.push(id)
    return id
  }

  const cliente = async (deQuien: string, firstName = 'Cliente') =>
    (await prisma.customer.create({ data: { venueId: deQuien, firstName } })).id

  const crearEncargo = (datos: Partial<Prisma.WorkOrderUncheckedCreateInput> = {}) =>
    prisma.workOrder.create({
      data: {
        venueId,
        customerId,
        customerName: 'Cliente',
        number: ++folio,
        publicToken: randomUUID(),
        altaKey: randomUUID(),
        ivaTratamiento: 'IVA_16',
        ...datos,
      },
    })

  const crearVersion = (datos: { number: number; sentAt: Date | null }) =>
    prisma.workOrderQuote.create({
      data: {
        workOrderId: encargoId,
        ivaTratamiento: 'IVA_16',
        total: new Prisma.Decimal(100),
        depositAmount: new Prisma.Decimal(50),
        validUntil: new Date('2027-01-15'),
        ...datos,
      },
    })

  beforeAll(async () => {
    const sufijo = randomUUID()
    orgId = (
      await prisma.organization.create({
        data: { name: `ITEST Encargos ${sufijo}`, email: `itest-encargos-${sufijo}@example.test`, phone: '5550000000' },
      })
    ).id
    venueId = await sucursal()
    customerId = await cliente(venueId)
  })

  beforeEach(async () => {
    encargoId = (await crearEncargo()).id
  })

  afterAll(async () => {
    // Sin fixture no se limpia nada: un filtro con ids undefined borraría tablas enteras.
    if (orgId && venueIds.length > 0) {
      await prisma.workOrder.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
    }
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
    await prisma.$disconnect()
  })

  it('no deja dos borradores a la vez en un encargo', async () => {
    await crearVersion({ number: 1, sentAt: null })
    await expect(crearVersion({ number: 2, sentAt: null })).rejects.toMatchObject({ code: 'P2002' })
  })

  it('deja un borrador junto a una versión ya mandada', async () => {
    await crearVersion({ number: 1, sentAt: new Date() })
    await crearVersion({ number: 2, sentAt: null })
    expect(await prisma.workOrderQuote.count({ where: { workOrderId: encargoId } })).toBe(2)
  })

  it('el mismo folio no se repite en una sucursal y sí en otra', async () => {
    const { number } = await crearEncargo()
    await expect(crearEncargo({ number })).rejects.toMatchObject({ code: 'P2002' })

    const otra = await sucursal()
    expect(await crearEncargo({ venueId: otra, customerId: await cliente(otra), number })).toMatchObject({ venueId: otra, number })
  })

  it('un encargo que llega con una ficha ya juntada queda en la ficha que quedó', async () => {
    const queda = await cliente(venueId, 'Queda')
    const juntada = await cliente(venueId, 'Juntada')
    await prisma.customer.update({ where: { id: juntada }, data: { active: false, juntadaConId: queda } })

    const { id } = await crearEncargo({ customerId: juntada })
    expect((await prisma.workOrder.findUniqueOrThrow({ where: { id } })).customerId).toBe(queda)
  })

  it('un negocio de prueba se puede borrar aunque un encargo tenga piezas en una etapa', async () => {
    const dePrueba = await sucursal()
    await prisma.venue.update({ where: { id: dePrueba }, data: { status: 'TRIAL' } })
    const etapa = await prisma.workOrderStage.create({ data: { venueId: dePrueba, name: 'Taller', position: 0 } })
    const encargo = await crearEncargo({ venueId: dePrueba, customerId: await cliente(dePrueba) })
    await prisma.workOrderItem.create({ data: { workOrderId: encargo.id, title: 'Pieza', stageId: etapa.id } })

    await deleteVenue(orgId!, dePrueba)
    expect(await prisma.workOrder.count({ where: { id: encargo.id } })).toBe(0)
    expect(await prisma.venue.count({ where: { id: dePrueba } })).toBe(0)
  })
})
