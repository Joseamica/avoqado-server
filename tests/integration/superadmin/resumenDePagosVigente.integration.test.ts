/**
 * El resumen que llena el «Wizard de Pagos» trae el costo y los plazos que rigen HOY (na86e4ce). Antes mandaba el activo más
 * nuevo aunque empezara después, y los plazos sin fecha de fin (con un cambio programado, los de hoy no salían).
 *
 * Contra base real desechable: npx jest --selectProjects=integration --runInBand --ci --testPathPattern "resumenDePagosVigente"
 */
import { randomUUID } from 'crypto'
import type { Request, Response } from 'express'
import prisma from '@/utils/prismaClient'
import { getPaymentSetupSummary } from '@/controllers/superadmin/merchantAccount.controller'

const llave = `resumen-${randomUUID().slice(0, 8)}`
const DIA = 24 * 60 * 60 * 1000
const enDias = (n: number) => new Date(Date.now() + n * DIA)
let providerId: string
let cuentaId: string
let organizationId: string
let venueId: string

const tasas = (debitRate: number) => ({ debitRate, creditRate: 0.02, amexRate: 0.03, internationalRate: 0.03 })

beforeAll(async () => {
  providerId = (
    await prisma.paymentProvider.create({ data: { code: llave, name: 'Prueba', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] } })
  ).id
  cuentaId = (await prisma.merchantAccount.create({ data: { providerId, externalMerchantId: llave, credentialsEncrypted: {} } })).id
  organizationId = (await prisma.organization.create({ data: { name: llave, email: `${llave}@example.test`, phone: '5500000000' } })).id
  venueId = (await prisma.venue.create({ data: { organizationId, name: llave, slug: llave } })).id
  await prisma.organizationPaymentConfig.create({ data: { organizationId, primaryAccountId: cuentaId } })
  await prisma.venuePaymentConfig.create({ data: { venueId, primaryAccountId: cuentaId } })
  await prisma.providerCostStructure.createMany({
    data: [
      { providerId, merchantAccountId: cuentaId, ...tasas(0.01), effectiveFrom: enDias(-60), effectiveTo: enDias(-31) },
      { providerId, merchantAccountId: cuentaId, ...tasas(0.015), effectiveFrom: enDias(-30) },
      { providerId, merchantAccountId: cuentaId, ...tasas(0.09), effectiveFrom: enDias(30) },
    ],
  })
  const plazo = { merchantAccountId: cuentaId, settlementDayType: 'BUSINESS_DAYS' as const, cutoffTimezone: 'America/Mexico_City' }
  await prisma.settlementConfiguration.createMany({
    data: [
      { ...plazo, cardType: 'AMEX', settlementDays: 9, cutoffTime: '19:00', effectiveFrom: enDias(-60), effectiveTo: enDias(-31) },
      { ...plazo, cardType: 'AMEX', settlementDays: 3, cutoffTime: '20:00', effectiveFrom: enDias(-30), effectiveTo: enDias(29) },
      { ...plazo, cardType: 'AMEX', settlementDays: 5, cutoffTime: '21:00', effectiveFrom: enDias(30) },
    ],
  })
})

afterAll(async () => {
  if (!venueId) return
  await prisma.venuePaymentConfig.deleteMany({ where: { venueId } })
  await prisma.organizationPaymentConfig.deleteMany({ where: { organizationId } })
  await prisma.settlementConfiguration.deleteMany({ where: { merchantAccountId: cuentaId } })
  await prisma.providerCostStructure.deleteMany({ where: { merchantAccountId: cuentaId } })
  await prisma.merchantAccount.deleteMany({ where: { id: cuentaId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: organizationId } })
  await prisma.paymentProvider.deleteMany({ where: { id: providerId } })
})

it.each(['organization', 'venue'])('el resumen de %s trae el costo y los plazos que rigen hoy, no los programados', async targetType => {
  const json = jest.fn()
  const next = jest.fn()
  const targetId = targetType === 'venue' ? venueId : organizationId
  await getPaymentSetupSummary({ query: { targetType, targetId } } as unknown as Request, { json } as unknown as Response, next)
  expect(next).not.toHaveBeenCalled()
  const cuenta = json.mock.calls[0][0].data.config.primaryAccount
  expect(cuenta.costStructures.map((c: any) => Number(c.debitRate))).toEqual([0.015])
  expect(cuenta.settlementConfigs.map((c: any) => [c.cardType, c.settlementDays, c.cutoffTime])).toEqual([['AMEX', 3, '20:00']])
})
