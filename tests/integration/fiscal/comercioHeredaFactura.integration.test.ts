/**
 * hz:0e700fcf:D1 (Codex plan r1 #1, #2 y #3): agregar un comercio en Facturación, con la base real. Dos sucursales de una organización cobran
 * con la MISMA cuenta (la de la organización) y sólo cabe una configuración por comercio.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { ConflictError } from '@/errors/AppError'
import { COMERCIO_CONFIGURADO_EN_OTRA_SUCURSAL, getFiscalConfig, upsertMerchantFiscalConfig } from '@/services/fiscal/fiscalConfig.service'

describe('agregar un comercio en Facturación (base real)', () => {
  const f = `hereda-${randomUUID()}`
  const cuenta = `${f}-compartida`
  const venue = { A: `${f}-A`, B: `${f}-B` }
  const rfc = { A: `${f}-rfcA`, B: `${f}-rfcB` }

  beforeAll(async () => {
    await prisma.organization.create({ data: { id: f, name: f, email: `${f}@example.test`, phone: '5500000000' } })
    await prisma.paymentProvider.create({ data: { id: f, code: f, name: f, type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] } })
    for (const id of [cuenta, `${f}-propia`])
      await prisma.merchantAccount.create({
        data: { id, providerId: f, externalMerchantId: id, displayName: id, credentialsEncrypted: {} },
      })
    await prisma.organizationPaymentConfig.create({ data: { organizationId: f, primaryAccountId: cuenta } })
    for (const s of ['A', 'B'] as const)
      await prisma.venue.create({ data: { id: venue[s], organizationId: f, name: venue[s], slug: venue[s], seatCapExempt: true } })
  })
  beforeEach(async () => {
    await prisma.merchantFiscalConfig.deleteMany({ where: { merchantAccount: { providerId: f } } })
    await prisma.fiscalEmisor.deleteMany({ where: { venue: { organizationId: f } } })
    await prisma.venuePaymentConfig.deleteMany({ where: { venue: { organizationId: f } } })
    for (const s of ['A', 'B'] as const)
      await prisma.fiscalEmisor.create({
        data: {
          id: rfc[s],
          venueId: venue[s],
          rfc: 'AAA010101AAA',
          legalName: f,
          regimenFiscal: '601',
          lugarExpedicion: '01000',
          autofacturaSinComercio: true,
        },
      })
  })
  afterAll(async () => {
    await prisma.merchantFiscalConfig.deleteMany({ where: { merchantAccount: { providerId: f } } })
    await prisma.fiscalEmisor.deleteMany({ where: { venue: { organizationId: f } } })
    await prisma.venuePaymentConfig.deleteMany({ where: { venue: { organizationId: f } } })
    await prisma.organizationPaymentConfig.deleteMany({ where: { organizationId: f } })
    await prisma.activityLog.deleteMany({ where: { OR: [{ organizationId: f }, { venueId: { in: Object.values(venue) } }] } })
    await prisma.venue.deleteMany({ where: { organizationId: f } })
    await prisma.merchantAccount.deleteMany({ where: { providerId: f } })
    await prisma.paymentProvider.deleteMany({ where: { id: f } })
    await prisma.organization.deleteMany({ where: { id: f } })
    await prisma.$disconnect()
  })

  const agregar = (s: 'A' | 'B', o: { autofacturaEnabled?: boolean; merchantAccountId?: string } = {}) =>
    upsertMerchantFiscalConfig({
      venueId: venue[s],
      merchantAccountId: cuenta,
      fiscalEmisorId: rfc[s],
      facturacionEnabled: true,
      includeInGlobal: false,
      ...o,
    })
  const sinLigar = async (s: 'A' | 'B') => (await getFiscalConfig({ venueId: venue[s] })).comerciosSinLigar

  it('🔴 #2: la cuenta heredada de la organización se puede agregar (antes: «Comercio o emisor no encontrado»)', async () => {
    await expect(agregar('A')).resolves.toMatchObject({ merchantAccountId: cuenta, fiscalEmisorId: rfc.A })
  })

  it('🔴 #1: agregarla en A no le quita a B lo suyo, y B la sigue viendo como sin agregar y con el QR', async () => {
    await agregar('A')
    expect(await sinLigar('B')).toEqual({
      comercios: [{ kind: 'merchantAccount', id: cuenta, nombre: cuenta }],
      autofactura: true,
      motivo: null,
    })
    expect((await sinLigar('A')).comercios).toEqual([])
  })

  it('🔴 #1: B no le puede quitar a A la configuración que A sigue usando: 409 y nada cambia', async () => {
    await agregar('A')
    const intento = agregar('B')
    await expect(intento).rejects.toBeInstanceOf(ConflictError)
    await expect(intento).rejects.toThrow(COMERCIO_CONFIGURADO_EN_OTRA_SUCURSAL)
    const fila = await prisma.merchantFiscalConfig.findUniqueOrThrow({ where: { merchantAccountId: cuenta } })
    expect(fila.fiscalEmisorId).toBe(rfc.A)
    expect((await prisma.fiscalEmisor.findUniqueOrThrow({ where: { id: rfc.B } })).autofacturaSinComercio).toBe(true)
  })

  it('🔴 #1: las dos al mismo tiempo ⇒ gana una sola, la otra recibe el 409', async () => {
    const r = await Promise.allSettled([agregar('A'), agregar('B')])
    expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1)
    expect((r.find(x => x.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(ConflictError)
  })

  it('control — si A ya no cobra con esa cuenta (la terminal se mudó a B), B sí se la queda', async () => {
    await agregar('A')
    await prisma.venuePaymentConfig.create({ data: { venueId: venue.A, primaryAccountId: `${f}-propia` } })
    await expect(agregar('B')).resolves.toMatchObject({ fiscalEmisorId: rfc.B, autofacturaEnabled: true })
  })

  it('🔴 #3: el alta sin decir la autofactura nace como la tenían sus ventas EN ESE MOMENTO, no como la leyó el panel', async () => {
    expect((await agregar('A')).autofacturaEnabled).toBe(true)
    await prisma.fiscalEmisor.update({ where: { id: rfc.B }, data: { autofacturaSinComercio: false } })
    await prisma.merchantFiscalConfig.deleteMany({ where: { merchantAccountId: cuenta } })
    expect((await agregar('B')).autofacturaEnabled).toBe(false)
  })

  it('control — lo que el dueño sí dice manda, y un cambio que no la trae no la mueve', async () => {
    expect((await agregar('A', { autofacturaEnabled: false })).autofacturaEnabled).toBe(false)
    expect((await agregar('A')).autofacturaEnabled).toBe(false)
  })
})
