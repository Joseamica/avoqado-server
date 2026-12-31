/**
 * hz:0e700fcf:D1: agregar un comercio en Facturación, con la base real. Dos sucursales cobran con la MISMA cuenta y sólo cabe una
 * configuración por comercio: la de una no decide en la otra, ni se la quita (Codex plan r1 #1 y código r1 #1, #2 y #4).
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { ConflictError } from '@/errors/AppError'
import {
  COMERCIO_CONFIGURADO_EN_OTRA_SUCURSAL,
  COMERCIO_YA_AGREGADO,
  getFiscalConfig,
  upsertMerchantFiscalConfig,
} from '@/services/fiscal/fiscalConfig.service'

describe('agregar un comercio en Facturación (base real)', () => {
  const f = `hereda-${randomUUID()}`
  const cuenta = `${f}-compartida`
  const deLaOrg = `${f}-org`
  const deLaTerminal = `${f}-terminal`
  const venue = { A: `${f}-A`, B: `${f}-B` }
  const rfc = { A: `${f}-rfcA`, B: `${f}-rfcB` }

  const crearRfc = (s: 'A' | 'B', id: string, clave = 'AAA010101AAA') =>
    prisma.fiscalEmisor.create({
      data: {
        id,
        venueId: venue[s],
        rfc: clave,
        legalName: f,
        regimenFiscal: '601',
        lugarExpedicion: '01000',
        autofacturaSinComercio: true,
        csdStatus: 'ACTIVE',
      },
    })

  beforeAll(async () => {
    await prisma.organization.create({ data: { id: f, name: f, email: `${f}@example.test`, phone: '5500000000' } })
    await prisma.paymentProvider.create({ data: { id: f, code: f, name: f, type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] } })
    for (const id of [cuenta, deLaOrg, deLaTerminal])
      await prisma.merchantAccount.create({
        data: { id, providerId: f, externalMerchantId: id, displayName: id, credentialsEncrypted: {} },
      })
    await prisma.organizationPaymentConfig.create({ data: { organizationId: f, primaryAccountId: deLaOrg } })
    for (const s of ['A', 'B'] as const)
      await prisma.venue.create({ data: { id: venue[s], organizationId: f, name: venue[s], slug: venue[s], seatCapExempt: true } })
  })
  beforeEach(async () => {
    await prisma.merchantFiscalConfig.deleteMany({ where: { merchantAccount: { providerId: f } } })
    await prisma.fiscalEmisor.deleteMany({ where: { venue: { organizationId: f } } })
    await prisma.venuePaymentConfig.deleteMany({ where: { venue: { organizationId: f } } })
    await prisma.terminal.deleteMany({ where: { venue: { organizationId: f } } })
    for (const s of ['A', 'B'] as const) {
      await prisma.venuePaymentConfig.create({ data: { venueId: venue[s], primaryAccountId: cuenta } })
      await crearRfc(s, rfc[s])
    }
  })
  afterAll(async () => {
    await prisma.merchantFiscalConfig.deleteMany({ where: { merchantAccount: { providerId: f } } })
    await prisma.fiscalEmisor.deleteMany({ where: { venue: { organizationId: f } } })
    await prisma.venuePaymentConfig.deleteMany({ where: { venue: { organizationId: f } } })
    await prisma.organizationPaymentConfig.deleteMany({ where: { organizationId: f } })
    await prisma.terminal.deleteMany({ where: { venue: { organizationId: f } } })
    await prisma.activityLog.deleteMany({ where: { OR: [{ organizationId: f }, { venueId: { in: Object.values(venue) } }] } })
    await prisma.venue.deleteMany({ where: { organizationId: f } })
    await prisma.merchantAccount.deleteMany({ where: { providerId: f } })
    await prisma.paymentProvider.deleteMany({ where: { id: f } })
    await prisma.organization.deleteMany({ where: { id: f } })
    await prisma.$disconnect()
  })

  const agregar = (s: 'A' | 'B', o: Partial<Parameters<typeof upsertMerchantFiscalConfig>[0]> = {}) =>
    upsertMerchantFiscalConfig({
      venueId: venue[s],
      merchantAccountId: cuenta,
      fiscalEmisorId: rfc[s],
      facturacionEnabled: true,
      includeInGlobal: false,
      ...o,
    })
  const sinLigar = async (s: 'A' | 'B') => (await getFiscalConfig({ venueId: venue[s] })).comerciosSinLigar
  const laFila = () => prisma.merchantFiscalConfig.findUniqueOrThrow({ where: { merchantAccountId: cuenta } })
  const unComercio = (id: string, seAgrega: boolean) => ({ kind: 'merchantAccount', id, nombre: id, seAgrega })

  it('🔴 agregarla en A no le quita a B lo suyo: B la sigue viendo como sin agregar y con el QR, y ya no se le ofrece agregarla', async () => {
    expect(await sinLigar('B')).toEqual([unComercio(cuenta, true)])
    await agregar('A')
    expect(await sinLigar('B')).toEqual([unComercio(cuenta, false)])
    expect(await sinLigar('A')).toEqual([])
  })

  it('🔴 B no le quita a A su configuración: 409 y nada cambia', async () => {
    await agregar('A')
    const intento = agregar('B')
    await expect(intento).rejects.toBeInstanceOf(ConflictError)
    await expect(intento).rejects.toThrow(COMERCIO_CONFIGURADO_EN_OTRA_SUCURSAL)
    expect((await laFila()).fiscalEmisorId).toBe(rfc.A)
    expect((await prisma.fiscalEmisor.findUniqueOrThrow({ where: { id: rfc.B } })).autofacturaSinComercio).toBe(true)
  })

  it('🔴 aunque A ya no cobre con ella: lo que A apagó sigue apagado para las ventas que ya hizo', async () => {
    await agregar('A', { facturacionEnabled: false })
    await prisma.venuePaymentConfig.deleteMany({ where: { venueId: venue.A } })
    await expect(agregar('B')).rejects.toThrow(COMERCIO_CONFIGURADO_EN_OTRA_SUCURSAL)
    expect(await laFila()).toMatchObject({ fiscalEmisorId: rfc.A, facturacionEnabled: false })
  })

  it('🔴 las dos al mismo tiempo ⇒ gana una sola, la otra recibe el 409', async () => {
    const r = await Promise.allSettled([agregar('A'), agregar('B')])
    expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1)
    expect((r.find(x => x.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(ConflictError)
  })

  it('🔴 la cuenta que sólo tiene asignada una terminal nueva también sale, y la de la organización; ésas no se agregan desde el panel', async () => {
    await prisma.terminal.create({ data: { venueId: venue.A, name: f, type: 'TPV_ANDROID', assignedMerchantIds: [deLaTerminal] } })
    expect(await sinLigar('A')).toEqual(expect.arrayContaining([unComercio(cuenta, true), unComercio(deLaTerminal, false)]))
    await prisma.venuePaymentConfig.deleteMany({ where: { venueId: venue.B } })
    expect(await sinLigar('B')).toEqual([unComercio(deLaOrg, false)])
    await expect(agregar('B', { merchantAccountId: deLaOrg })).rejects.toThrow('Merchant not found')
  })

  it('🔴 el alta sin decir la autofactura nace como la tenían sus ventas EN ESE MOMENTO, no como la leyó el panel', async () => {
    expect((await agregar('A')).autofacturaEnabled).toBe(true)
    await prisma.merchantFiscalConfig.deleteMany({ where: { merchantAccountId: cuenta } })
    await prisma.fiscalEmisor.update({ where: { id: rfc.B }, data: { autofacturaSinComercio: false } })
    expect((await agregar('B')).autofacturaEnabled).toBe(false)
  })

  it('🔴 la cuenta que sólo tenía una terminal RETIRADA ya no sale', async () => {
    await prisma.terminal.create({
      data: { venueId: venue.A, name: f, type: 'TPV_ANDROID', status: 'RETIRED', assignedMerchantIds: [deLaTerminal] },
    })
    expect(await sinLigar('A')).toEqual([unComercio(cuenta, true)])
  })

  it.each([{ includeInGlobal: true }, { includeInAccounting: false }, { fiscalEmisorId: `${f}-otro` }])(
    '🔴 agregar lo que ya quedó distinto sólo en %j ⇒ 409 y no se pisa',
    async cambio => {
      await crearRfc('A', `${f}-otro`, 'BBB010101BBB')
      await agregar('A', { autofacturaEnabled: true })
      await agregar('A', { autofacturaEnabled: true, includeInAccounting: true, ...cambio })
      const antes = await laFila()
      await expect(agregar('A', { includeInAccounting: true })).rejects.toThrow(COMERCIO_YA_AGREGADO)
      expect(await laFila()).toEqual(antes)
    },
  )

  it('🔴 si sólo cambió la autofactura (el alta no la dice), contesta lo que quedó: apagada sigue apagada', async () => {
    await agregar('A', { autofacturaEnabled: false })
    expect((await agregar('A')).autofacturaEnabled).toBe(false)
    expect((await laFila()).autofacturaEnabled).toBe(false)
  })

  it('🔴 dos paneles abiertos: agregar lo que otra persona ya agregó y apagó no lo vuelve a prender', async () => {
    await agregar('A')
    await agregar('A', { facturacionEnabled: false, autofacturaEnabled: true })
    await expect(agregar('A')).rejects.toThrow(COMERCIO_YA_AGREGADO)
    expect(await laFila()).toMatchObject({ facturacionEnabled: false, autofacturaEnabled: true })
  })

  it('control — el mismo alta dos veces (respuesta perdida o doble toque) contesta la que ya quedó', async () => {
    const primera = await agregar('A')
    expect(await agregar('A')).toEqual(primera)
  })

  it('control — lo que el dueño sí dice manda: en el alta y en un cambio', async () => {
    expect((await agregar('A', { autofacturaEnabled: false })).autofacturaEnabled).toBe(false)
    expect(await agregar('A', { autofacturaEnabled: true, includeInGlobal: true })).toMatchObject({
      autofacturaEnabled: true,
      includeInGlobal: true,
    })
  })
})
