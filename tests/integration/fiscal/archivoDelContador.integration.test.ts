/**
 * hz:eebc2dd4:D1 — el archivo del mes para el contador, con la base real: lo cobrado sale UNA vez (facturado, falta o por revisar), en su mes, su
 * forma y su RFC, y la suma es la de los cobros guardados.
 */
import { randomUUID } from 'crypto'
import type { PaymentMethod } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import {
  MOTIVOS_DEL_CONTADOR,
  MOTIVO_GLOBAL_SIN_REGISTRO,
  paginaDelContador,
  type VentaDelMes,
} from '@/services/fiscal/archivoDelContador.service'

describe('archivo del mes para el contador (base real)', () => {
  const f = `contador-${randomUUID()}`
  const NOW = new Date('2027-01-05T18:00:00Z')
  const DIC = new Date('2026-12-15T18:00:00Z')
  const comercio = { A: `${f}-mA`, B: `${f}-mB` }

  beforeAll(async () => {
    await prisma.organization.create({ data: { id: f, name: f, email: `${f}@example.test`, phone: '5500000000' } })
    await prisma.venue.create({ data: { id: f, organizationId: f, name: f, slug: f, timezone: 'America/Tijuana' } })
    await prisma.paymentProvider.create({ data: { id: f, code: f, name: f, type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] } })
    for (const id of Object.values(comercio))
      await prisma.merchantAccount.create({ data: { id, providerId: f, externalMerchantId: id, credentialsEncrypted: {} } })
  })
  const limpiar = async () => {
    await prisma.cfdiGlobalOrden.deleteMany({ where: { cfdi: { venueId: f } } })
    await prisma.cfdi.deleteMany({ where: { venueId: f } })
    await prisma.payment.deleteMany({ where: { venueId: f } })
    await prisma.orderItem.deleteMany({ where: { order: { venueId: f } } })
    await prisma.order.deleteMany({ where: { venueId: f } })
    await prisma.merchantFiscalConfig.deleteMany({ where: { venueId: f } })
    await prisma.fiscalEmisor.deleteMany({ where: { venueId: f } })
  }
  beforeEach(limpiar)
  afterAll(async () => {
    await limpiar()
    await prisma.activityLog.deleteMany({ where: { venueId: f } })
    await prisma.venue.deleteMany({ where: { id: f } })
    await prisma.merchantAccount.deleteMany({ where: { providerId: f } })
    await prisma.paymentProvider.deleteMany({ where: { id: f } })
    await prisma.organization.deleteMany({ where: { id: f } })
    await prisma.$disconnect()
  })

  const crearRfc = async (s: 'A' | 'B', extra: object = {}) =>
    (
      await prisma.fiscalEmisor.create({
        data: {
          venueId: f,
          rfc: s === 'A' ? 'AAA010101AAA' : 'BBB010101BBB',
          legalName: `Razón ${s}`,
          regimenFiscal: '601',
          lugarExpedicion: '01000',
          ...extra,
        },
      })
    ).id
  const ligar = (s: 'A' | 'B', fiscalEmisorId: string, includeInGlobal = false) =>
    prisma.merchantFiscalConfig.create({
      data: { venueId: f, merchantAccountId: comercio[s], fiscalEmisorId, facturacionEnabled: true, includeInGlobal },
    })
  type Cobro = { method: PaymentMethod; amount: number; con?: 'A' | 'B'; type?: 'REFUND'; at?: Date }
  type Renglon = { nombre: string; total: number; iva: 'IVA_16' | 'IVA_8' | 'IVA_0' | 'EXENTO' }
  let n = 0
  const venta = async (cobros: Cobro[], renglones: Renglon[] = []) => {
    const total = cobros.filter(c => !c.type).reduce((s, c) => s + c.amount, 0)
    const o = await prisma.order.create({
      data: {
        venueId: f,
        orderNumber: `F-${String(++n).padStart(6, '0')}`,
        subtotal: total,
        taxAmount: 0,
        total,
        paymentStatus: 'PAID',
        contratoDePrecio: 'IVA_INCLUIDO',
        items: {
          create: renglones.map(r => ({
            productName: r.nombre,
            quantity: 1,
            unitPrice: r.total,
            taxAmount: 0,
            total: r.total,
            ivaTratamiento: r.iva,
          })),
        },
        payments: {
          create: cobros.map(c => ({
            venueId: f,
            amount: c.amount,
            tipAmount: c.type ? 0 : 10, // la propina nunca entra
            feePercentage: 0,
            feeAmount: 0,
            netAmount: c.amount,
            method: c.method,
            status: 'COMPLETED' as const,
            createdAt: c.at ?? DIC,
            ...(c.type ? { type: c.type } : {}),
            ...(c.con ? { merchantAccountId: comercio[c.con] } : {}),
          })),
        },
      },
    })
    return o.id
  }
  const cfdi = (fiscalEmisorId: string, x: object) =>
    prisma.cfdi.create({
      data: {
        venueId: f,
        fiscalEmisorId,
        flow: 'STAFF_B',
        status: 'STAMPED',
        receptorRfc: 'XAXX010101000',
        receptorNombre: 'X',
        receptorRegimen: '616',
        receptorCp: '01000',
        usoCfdi: 'S01',
        formaPago: '01',
        metodoPago: 'PUE',
        subtotalCents: 100,
        taxCents: 16,
        totalCents: 116,
        serie: 'F',
        folio: String(++n),
        uuid: randomUUID(),
        stampedAt: NOW,
        ...x,
      },
    })
  const pagina = (emisorId: string, x: object = {}) => paginaDelContador({ venueId: f, emisorId, mes: '2026-12', now: NOW, ...x })
  const de = (ventas: VentaDelMes[], id: string) => ventas.find(v => v.orderId === id)

  it('🔴 un solo RFC, con todo apagado en Avoqado: cada venta una vez, y cuadra con los cobros guardados', async () => {
    const e = await crearRfc('A')
    const efectivo = await venta([{ method: 'CASH', amount: 116 }], [{ nombre: 'Té', total: 116, iva: 'IVA_16' }])
    const mezcla = await venta(
      [{ method: 'CREDIT_CARD', amount: 344, con: 'A' }],
      [
        { nombre: 'Té', total: 116, iva: 'IVA_16' },
        { nombre: 'Galleta', total: 108, iva: 'IVA_8' },
        { nombre: 'Pan', total: 100, iva: 'IVA_0' },
        { nombre: 'Libro', total: 20, iva: 'EXENTO' },
      ],
    )
    const mixta = await venta([
      { method: 'CASH', amount: 40 },
      { method: 'DEBIT_CARD', amount: 60, con: 'A' },
    ])
    const parcial = await venta([
      { method: 'CASH', amount: 100 },
      { method: 'CASH', amount: -30, type: 'REFUND' },
    ])
    const devuelta = await venta([
      { method: 'CASH', amount: 50 },
      { method: 'CASH', amount: -50, type: 'REFUND' },
    ])
    const facturada = await venta([{ method: 'CASH', amount: 200 }])
    const suya = await cfdi(e, { orderId: facturada })
    const cancelada = await venta([{ method: 'CASH', amount: 70 }])
    await cfdi(e, { orderId: cancelada, status: 'CANCELLED', cancelStatus: 'ACCEPTED' })
    const enCancelacion = await venta([{ method: 'CASH', amount: 80 }])
    await cfdi(e, { orderId: enCancelacion, status: 'CANCEL_REQUESTED', cancelStatus: 'REQUESTED' })
    const enGlobal = await venta([{ method: 'CASH', amount: 90 }])
    const g = await cfdi(e, { isGlobal: true, protocoloIva: 1, serie: 'G' })
    await prisma.cfdiGlobalOrden.create({ data: { cfdiId: g.id, orderId: enGlobal, huella: 'x' } })
    // 31 de diciembre a las 23:30 en Tijuana: es de diciembre. Media hora después del mes, no.
    const ultima = await venta([{ method: 'CASH', amount: 11, at: new Date('2027-01-01T07:30:00Z') }])
    const deEnero = await venta([{ method: 'CASH', amount: 13, at: new Date('2027-01-01T08:30:00Z') }])

    const p = await pagina(e)
    expect(p).toMatchObject({ total: 10, siguiente: null, zona: 'America/Tijuana', variosRfc: false, rfc: 'AAA010101AAA', sucursal: f })
    expect(
      Object.fromEntries(
        [efectivo, mezcla, mixta, parcial, devuelta, facturada, cancelada, enCancelacion, enGlobal, ultima].map((id, i) => [
          i,
          de(p.ventas, id)?.estado,
        ]),
      ),
    ).toEqual({
      0: 'FALTA',
      1: 'FALTA',
      2: 'FALTA',
      3: 'REVISAR',
      4: 'DEVUELTA',
      5: 'FACTURADA',
      6: 'FALTA',
      7: 'REVISAR',
      8: 'EN_GLOBAL',
      9: 'FALTA',
    })
    expect(de(p.ventas, deEnero)).toBeUndefined()
    expect(de(p.ventas, facturada)!.factura).toBe(`F-${suya.folio}`)
    expect(de(p.ventas, parcial)).toMatchObject({ cobradoCents: 10000, devueltoCents: 3000 })
    expect(de(p.ventas, mixta)).toMatchObject({
      forma: '28',
      formas: [
        { forma: '28', cents: 6000 },
        { forma: '01', cents: 4000 },
      ],
    })
    expect(
      de(p.ventas, mezcla)!
        .iva.map(i => [i.tasa, i.baseCents, i.ivaCents])
        .sort(),
    ).toEqual([
      ['EXENTO', 2000, 0],
      ['IVA_0', 10000, 0],
      ['IVA_16', 10000, 1600],
      ['IVA_8', 10000, 800],
    ])

    // Lo mismo que hay cobrado en la base (sin propina), menos la devuelta completa y la de enero.
    const [{ cents }] = await prisma.$queryRaw<[{ cents: bigint }]>`
      SELECT (SUM(amount) * 100)::bigint AS cents FROM "Payment" WHERE "venueId" = ${f} AND type <> 'REFUND'`
    const suma = (k: 'cobradoCents' | 'facturadoCents' | 'faltaCents' | 'revisarCents') => p.resumen.reduce((s, r) => s + r[k], 0)
    expect(suma('cobradoCents')).toBe(Number(cents) - 5000 - 1300)
    expect(suma('facturadoCents') + suma('faltaCents') + suma('revisarCents')).toBe(suma('cobradoCents'))
    expect(p.devueltas).toEqual({ ventas: 1, cents: 5000 })
    expect(p.productos.reduce((s, x) => s + x.totalCents, 0)).toBe(suma('faltaCents'))
    expect(p.productos.find(x => x.nombre === 'Té')).toMatchObject({ tasa: 'IVA_16', cantidad: 2, totalCents: 23200 })
  })

  it('🔴 con la global de Avoqado encendida, lo que ella va a timbrar no se le da al contador; lo de antes de prenderla, sí', async () => {
    const e = await crearRfc('A', { globalPeriodicity: 'DIARIO', globalDesde: new Date('2026-12-10T20:00:00Z') })
    await ligar('A', e, true)
    const antes = await venta([{ method: 'CREDIT_CARD', amount: 100, con: 'A', at: new Date('2026-12-05T18:00:00Z') }])
    const despues = await venta([{ method: 'CREDIT_CARD', amount: 100, con: 'A' }])
    const efectivo = await venta([{ method: 'CASH', amount: 100 }]) // fuera de la terminal: esa global no la toma
    const { ventas } = await pagina(e)
    expect(de(ventas, antes)!.estado).toBe('FALTA')
    expect(de(ventas, efectivo)!.estado).toBe('FALTA')
    expect(de(ventas, despues)).toMatchObject({ estado: 'REVISAR', motivo: MOTIVOS_DEL_CONTADOR.VA_A_LA_GLOBAL })
  })

  it('🔴 dos RFC: cada uno lo suyo; lo que no se sabe de cuál es, por revisar en los dos', async () => {
    const [a, b] = [await crearRfc('A'), await crearRfc('B')]
    await ligar('A', a)
    await ligar('B', b)
    const deA = await venta([{ method: 'CREDIT_CARD', amount: 100, con: 'A' }])
    const deB = await venta([{ method: 'CREDIT_CARD', amount: 100, con: 'B' }])
    const deLosDos = await venta([
      { method: 'CREDIT_CARD', amount: 60, con: 'A' },
      { method: 'CREDIT_CARD', amount: 40, con: 'B' },
    ])
    const efectivo = await venta([{ method: 'CASH', amount: 100 }])
    const facturadaPorB = await venta([{ method: 'CASH', amount: 100 }])
    await cfdi(b, { orderId: facturadaPorB })
    const [pa, pb] = [await pagina(a), await pagina(b)]
    expect(pa.total).toBe(4)
    expect([deA, deB, deLosDos, efectivo, facturadaPorB].map(id => de(pa.ventas, id)?.motivo ?? de(pa.ventas, id)?.estado)).toEqual([
      'FALTA',
      undefined,
      MOTIVOS_DEL_CONTADOR.DOS_RFC,
      MOTIVOS_DEL_CONTADOR.SIN_RFC,
      MOTIVOS_DEL_CONTADOR.LA_FACTURO_OTRO_RFC,
    ])
    expect(de(pb.ventas, facturadaPorB)!.estado).toBe('FACTURADA')
  })

  it('🔴 por páginas: cada venta una vez, y lo cobrado después de empezar no se cuela', async () => {
    const e = await crearRfc('A')
    for (let i = 0; i < 130; i += 26) await Promise.all(Array.from({ length: 26 }, () => venta([{ method: 'CASH', amount: 10 }])))
    const primera = await pagina(e, { now: new Date('2026-12-20T18:00:00Z') })
    expect([primera.total, primera.ventas.length]).toEqual([130, 100])
    await venta([{ method: 'CASH', amount: 10, at: new Date('2026-12-20T19:00:00Z') }])
    const segunda = await pagina(e, { corte: primera.corte, cursor: primera.siguiente })
    expect(segunda).toMatchObject({ total: null, porAdelantado: null, siguiente: null, corte: primera.corte })
    expect(new Set([...primera.ventas, ...segunda.ventas].map(v => v.orderId)).size).toBe(130)
  })

  it('una global de antes del registro de sus ventas detiene su mes; el RFC de otra sucursal no se encuentra; un mes futuro se rechaza', async () => {
    const e = await crearRfc('A')
    await cfdi(e, { isGlobal: true, globalPeriod: { periodicidad: '04', meses: '12', anio: 2026 } })
    await expect(pagina(e)).rejects.toThrow(MOTIVO_GLOBAL_SIN_REGISTRO)
    await expect(pagina(e, { mes: '2027-01' })).resolves.toMatchObject({ total: 0, ventas: [] })
    await expect(pagina(e, { venueId: 'otra' })).rejects.toThrow('not found')
    await expect(pagina(e, { mes: '2027-02' })).rejects.toThrow('todavía no empieza')
  })
})
