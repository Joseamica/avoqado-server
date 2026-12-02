import { AreaSettlementRoute, AreaTicketStatus, FulfillmentMode, Prisma, StaffRole, TerminalStatus, TerminalType } from '@prisma/client'

import { getEndOfDaySummary } from '@/services/mobile/end-of-day.mobile.service'
import { VALES_SIN_COBRAR_MAX, valesSinCobrar } from '@/services/shared/valesSinCobrar'
import prisma from '@/utils/prismaClient'

/**
 * Vales sin cobrar (hz:ddfcd1d0:D2), contra Postgres real.
 *
 * La prueba unitaria fija la FORMA del filtro con prisma simulado; un simulacro no puede decir si ese filtro deja fuera
 * lo que debe. Aquí se siembran vales de verdad —cobrados, cancelados, de ayer, de otra ruta y de OTRO negocio— y se mira
 * cuáles regresa la base.
 *
 * El día del negocio va fijo (1-dic-2026 en Ciudad de México = 06:00Z del 1 a 05:59:59.999Z del 2): no depende de cuándo
 * corra la prueba.
 */
describe('Vales sin cobrar del día (lectura del cierre)', () => {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const desde = new Date('2026-12-01T06:00:00.000Z')
  const hasta = new Date('2026-12-02T05:59:59.999Z')
  const hoy = (hora: string) => new Date(`2026-12-01T${hora}:00.000Z`)

  let organizationId: string
  let venueId: string
  let otroVenueId: string
  let sinValesVenueId: string
  let staffId: string
  let cremeriaId: string
  let panaderiaId: string
  let externaId: string
  let otraAreaId: string
  let terminalId: string
  let otraTerminalId: string
  let contador = 0

  async function sembrarVale(
    datos: {
      venue?: string
      area?: string
      terminal?: string
      status?: AreaTicketStatus
      route?: AreaSettlementRoute
      total?: string
      issuedAt?: Date
      conEmpleado?: boolean
    } = {},
  ) {
    contador += 1
    const total = new Prisma.Decimal(datos.total ?? '100.00')
    return prisma.areaTicket.create({
      data: {
        venueId: datos.venue ?? venueId,
        fulfillmentAreaId: datos.area ?? cremeriaId,
        fulfillmentModeSnapshot: FulfillmentMode.HOLD_UNTIL_PAID,
        settlementRoute: datos.route ?? AreaSettlementRoute.AVOQADO,
        code: `9${String(contador).padStart(9, '0')}`,
        idempotencyKey: `vsc-${suffix}-${contador}`,
        status: datos.status ?? AreaTicketStatus.ISSUED,
        sourceTerminalId: datos.terminal ?? terminalId,
        issuedByStaffId: datos.conEmpleado === false ? null : staffId,
        subtotal: total,
        taxAmount: new Prisma.Decimal(0),
        total,
        pricingSnapshotHash: 'x'.repeat(64),
        issuedAt: datos.issuedAt ?? hoy('15:00'),
      },
    })
  }

  beforeAll(async () => {
    const organization = await prisma.organization.create({
      data: { name: `Vales sin cobrar ${suffix}`, email: `vales-sin-cobrar-${suffix}@example.com`, phone: '5555555555' },
    })
    organizationId = organization.id

    const crearVenue = async (nombre: string) =>
      (
        await prisma.venue.create({
          data: {
            organizationId,
            name: `${nombre} ${suffix}`,
            slug: `${nombre}-${suffix}`,
            seatCapExempt: true,
            timezone: 'America/Mexico_City',
          },
        })
      ).id
    venueId = await crearVenue('vsc-principal')
    otroVenueId = await crearVenue('vsc-otro')
    sinValesVenueId = await crearVenue('vsc-sin-vales')

    const staff = await prisma.staff.create({
      data: { email: `vales-sin-cobrar-staff-${suffix}@example.com`, firstName: 'Rosa', lastName: 'Pérez' },
    })
    staffId = staff.id
    await prisma.staffVenue.create({ data: { staffId, venueId, role: StaffRole.CASHIER } })

    const crearArea = async (venue: string, name: string, route: AreaSettlementRoute = AreaSettlementRoute.AVOQADO) =>
      (
        await prisma.fulfillmentArea.create({
          data: { venueId: venue, name, fulfillmentMode: FulfillmentMode.HOLD_UNTIL_PAID, settlementRoute: route },
        })
      ).id
    cremeriaId = await crearArea(venueId, 'Cremería')
    panaderiaId = await crearArea(venueId, 'Panadería')
    externaId = await crearArea(venueId, 'Farmacia externa', AreaSettlementRoute.EXTERNAL)
    otraAreaId = await crearArea(otroVenueId, 'Cremería')

    const crearTerminal = async (venue: string, name: string, area: string) =>
      (
        await prisma.terminal.create({
          data: {
            venueId: venue,
            name,
            type: TerminalType.POS_ANDROID,
            status: TerminalStatus.ACTIVE,
            deviceUid: `vsc-${venue}-${suffix}`,
            fulfillmentAreaId: area,
            canIssueAreaTickets: true,
          },
        })
      ).id
    terminalId = await crearTerminal(venueId, 'PC Cremería', cremeriaId)
    otraTerminalId = await crearTerminal(otroVenueId, 'PC del otro', otraAreaId)

    await prisma.venueAreaTicketSettings.create({ data: { venueId, enabled: true } })
    await prisma.venueAreaTicketSettings.create({ data: { venueId: otroVenueId, enabled: true } })
    // `sinValesVenueId` se queda sin ajustes: un negocio que nunca prendió los vales por área.
  })

  afterAll(async () => {
    if (!venueId) return
    const venues = [venueId, otroVenueId, sinValesVenueId].filter(Boolean)
    await prisma.areaTicket.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.terminal.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.fulfillmentArea.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.venueAreaTicketSettings.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.staffVenue.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.venue.deleteMany({ where: { id: { in: venues } } })
    if (staffId) await prisma.staff.delete({ where: { id: staffId } })
    if (organizationId) await prisma.organization.delete({ where: { id: organizationId } })
    await prisma.$disconnect()
  })

  afterEach(async () => {
    await prisma.areaTicket.deleteMany({ where: { venueId: { in: [venueId, otroVenueId, sinValesVenueId] } } })
  })

  it('negocio con vales y ninguno emitido hoy: lista vacía en ceros', async () => {
    expect(await valesSinCobrar(venueId, desde, hasta)).toEqual({ count: 0, totalCents: 0, tickets: [] })
  })

  it('🔴 sale el emitido, el que una caja tiene a medio cobro y el vencido; no el cobrado, el entregado ni el cancelado', async () => {
    const emitido = await sembrarVale({ status: AreaTicketStatus.ISSUED, total: '185.50', issuedAt: hoy('15:00') })
    const enCobro = await sembrarVale({ status: AreaTicketStatus.CLAIMED, total: '40.10', issuedAt: hoy('15:10') })
    const vencido = await sembrarVale({ status: AreaTicketStatus.EXPIRED, total: '12.00', issuedAt: hoy('15:20') })
    await sembrarVale({ status: AreaTicketStatus.PAID, total: '999.00' })
    await sembrarVale({ status: AreaTicketStatus.DELIVERED, total: '999.00' })
    await sembrarVale({ status: AreaTicketStatus.CANCELLED, total: '999.00' })

    const r = await valesSinCobrar(venueId, desde, hasta)

    expect(r!.tickets.map(t => [t.code, t.status])).toEqual([
      [emitido.code, 'ISSUED'],
      [enCobro.code, 'CLAIMED'],
      [vencido.code, 'EXPIRED'],
    ])
    expect(r!.count).toBe(3)
    expect(r!.totalCents).toBe(23760)
  })

  it('🔴 un vale de OTRO negocio nunca sale, aunque esté sin cobrar el mismo día', async () => {
    const mio = await sembrarVale({ total: '50.00' })
    await sembrarVale({ venue: otroVenueId, area: otraAreaId, terminal: otraTerminalId, total: '70.00', conEmpleado: false })

    const r = await valesSinCobrar(venueId, desde, hasta)
    expect(r!.tickets.map(t => t.code)).toEqual([mio.code])
    expect(r!.totalCents).toBe(5000)

    const delOtro = await valesSinCobrar(otroVenueId, desde, hasta)
    expect(delOtro!.count).toBe(1)
    expect(delOtro!.totalCents).toBe(7000)
    expect(delOtro!.tickets[0].code).not.toBe(mio.code)
  })

  it('🔴 un vale de ruta EXTERNAL (se cobra en la caja de otro sistema) no sale: tiene su propia cola', async () => {
    const nativo = await sembrarVale({ total: '50.00' })
    await sembrarVale({ area: externaId, route: AreaSettlementRoute.EXTERNAL, status: AreaTicketStatus.ISSUED, total: '80.00' })
    await sembrarVale({ area: externaId, route: AreaSettlementRoute.EXTERNAL, status: AreaTicketStatus.EXPIRED, total: '80.00' })

    const r = await valesSinCobrar(venueId, desde, hasta)

    expect(r!.tickets.map(t => t.code)).toEqual([nativo.code])
    expect(r!.count).toBe(1)
  })

  it('🔴 ayer y mañana no salen: sólo lo emitido dentro del día del negocio, con los dos bordes incluidos', async () => {
    await sembrarVale({ issuedAt: new Date('2026-12-01T05:59:59.999Z'), total: '11.00' }) // 30-nov 23:59:59.999 local
    const primero = await sembrarVale({ issuedAt: new Date('2026-12-01T06:00:00.000Z'), total: '22.00' }) // 1-dic 00:00 local
    const ultimo = await sembrarVale({ issuedAt: new Date('2026-12-02T05:59:59.999Z'), total: '33.00' }) // 1-dic 23:59:59.999 local
    await sembrarVale({ issuedAt: new Date('2026-12-02T06:00:00.000Z'), total: '44.00' }) // 2-dic 00:00 local

    const r = await valesSinCobrar(venueId, desde, hasta)

    expect(r!.tickets.map(t => t.code)).toEqual([primero.code, ultimo.code])
    expect(r!.totalCents).toBe(5500)
  })

  it('un negocio que nunca prendió los vales por área recibe null, y uno que los apagó también', async () => {
    expect(await valesSinCobrar(sinValesVenueId, desde, hasta)).toBeNull()

    await sembrarVale({ venue: otroVenueId, area: otraAreaId, terminal: otraTerminalId, conEmpleado: false })
    await prisma.venueAreaTicketSettings.update({ where: { venueId: otroVenueId }, data: { enabled: false } })
    try {
      expect(await valesSinCobrar(otroVenueId, desde, hasta)).toBeNull()
    } finally {
      await prisma.venueAreaTicketSettings.update({ where: { venueId: otroVenueId }, data: { enabled: true } })
    }
  })

  it('trae área, quién lo emitió y aparato, ordenado por área y luego por hora', async () => {
    const pan = await sembrarVale({ area: panaderiaId, issuedAt: hoy('14:00'), total: '30.00', conEmpleado: false })
    const cremaTarde = await sembrarVale({ area: cremeriaId, issuedAt: hoy('16:00'), total: '20.00' })
    const cremaTemprano = await sembrarVale({ area: cremeriaId, issuedAt: hoy('13:00'), total: '10.00' })

    const r = await valesSinCobrar(venueId, desde, hasta)

    expect(r!.tickets).toEqual([
      {
        code: cremaTemprano.code,
        areaName: 'Cremería',
        totalCents: 1000,
        issuedAt: '2026-12-01T13:00:00.000Z',
        issuedByName: 'Rosa Pérez',
        terminalName: 'PC Cremería',
        status: 'ISSUED',
      },
      {
        code: cremaTarde.code,
        areaName: 'Cremería',
        totalCents: 2000,
        issuedAt: '2026-12-01T16:00:00.000Z',
        issuedByName: 'Rosa Pérez',
        terminalName: 'PC Cremería',
        status: 'ISSUED',
      },
      {
        code: pan.code,
        areaName: 'Panadería',
        totalCents: 3000,
        issuedAt: '2026-12-01T14:00:00.000Z',
        issuedByName: null,
        terminalName: 'PC Cremería',
        status: 'ISSUED',
      },
    ])
  })

  it('🔴 con más vales que el tope, la lista se acota pero la cuenta y la suma son de TODOS', async () => {
    const cuantos = VALES_SIN_COBRAR_MAX + 5
    for (let i = 0; i < cuantos; i += 1) await sembrarVale({ total: '1.25', issuedAt: new Date(hoy('15:00').getTime() + i * 1000) })

    const r = await valesSinCobrar(venueId, desde, hasta)

    expect(r!.tickets).toHaveLength(VALES_SIN_COBRAR_MAX)
    expect(r!.count).toBe(cuantos)
    expect(r!.totalCents).toBe(cuantos * 125)
  })

  it('🔴 un vale que se cobra ENTRE la cuenta y la lista no las descuadra: las dos salen de la misma foto', async () => {
    const vale = await sembrarVale({ total: '100.00' })
    let cobrado = false

    // Otra conexión cobra el vale justo después de que la lectura contó y antes de que liste.
    const r = await valesSinCobrar(venueId, desde, hasta, VALES_SIN_COBRAR_MAX, async () => {
      await prisma.areaTicket.update({ where: { id: vale.id }, data: { status: AreaTicketStatus.PAID, paidAt: new Date() } })
      cobrado = true
    })

    expect(cobrado).toBe(true)
    // La foto es de ANTES del cobro, entera: 1 vale, $100 y ese mismo vale en la lista. Nunca «1 vale» con la lista vacía.
    expect(r).toEqual({
      count: 1,
      totalCents: 10000,
      tickets: [expect.objectContaining({ code: vale.code, totalCents: 10000, status: 'ISSUED' })],
    })
    // Y la lectura siguiente ya lo ve cobrado: cero y lista vacía, también cuadradas.
    expect(await valesSinCobrar(venueId, desde, hasta)).toEqual({ count: 0, totalCents: 0, tickets: [] })
  })

  it('el «Cierre del día» del POS los trae para el día del negocio y no cambia readyToClose', async () => {
    const vale = await sembrarVale({ total: '185.50', issuedAt: hoy('15:04') })
    await sembrarVale({ total: '70.00', issuedAt: new Date('2026-11-30T20:00:00.000Z') }) // ayer

    const resumen = await getEndOfDaySummary(venueId, hoy('20:00'))

    expect(resumen.from).toBe(desde.toISOString())
    expect(resumen.to).toBe(hasta.toISOString())
    expect(resumen.unpaidAreaTickets).toMatchObject({ count: 1, totalCents: 18550, tickets: [{ code: vale.code, areaName: 'Cremería' }] })
    expect(resumen.readyToClose).toBe(true)

    const sinVales = await getEndOfDaySummary(sinValesVenueId, hoy('20:00'))
    expect(sinVales).not.toHaveProperty('unpaidAreaTickets')
  })
})
