/**
 * hz:d8f737a3:D4: la migración que quita el nombre de la clienta del NOMBRE de los premios de referidos ya emitidos, contra Postgres
 * real. El nombre pasa a la descripción; un premio que el dueño renombró y un descuento que no es de referidos no se tocan.
 * Todo corre en una transacción que se deshace. Correr (base desechable, nunca av-db-25): por avq-verify, con el comando de integración del CI.
 */
import '../../__helpers__/integration-setup'
import fs from 'fs'
import path from 'path'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'

jest.setTimeout(60_000)

const MIGRACIONES = path.join(__dirname, '../../../prisma/migrations')
const carpeta = fs.readdirSync(MIGRACIONES).find(n => n.endsWith('_premio_de_referidos_sin_nombre'))
if (!carpeta) throw new Error('Falta la migración …_premio_de_referidos_sin_nombre')
const SENTENCIAS = fs
  .readFileSync(path.join(MIGRACIONES, carpeta, 'migration.sql'), 'utf8')
  .replace(/--.*$/gm, '')
  .split(';')
  .map(s => s.trim())
  .filter(Boolean)

class Deshacer extends Error {}

it('renombra sólo los premios con el texto viejo, guarda de quién es en la descripción y es idempotente', async () => {
  const sello = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
  let comprobado = false
  await prisma
    .$transaction(async (tx: Prisma.TransactionClient) => {
      const org = await tx.organization.create({
        data: { name: `ITEST Premio ${sello}`, email: `itest-premio-${sello}@test.com`, phone: '5550000000' },
      })
      const venue = await tx.venue.create({
        data: { name: `itest-premio-${sello}`, slug: `itest-premio-${sello}`, organizationId: org.id },
      })
      const crear = (name: string, value: number, source: string | null) =>
        tx.discount.create({ data: { venueId: venue.id, name, type: 'PERCENTAGE', value, scope: 'ORDER', source } })

      const cupon = await crear('Referral TIER_1 reward — Ana López', 15, 'REFERRAL_TIER')
      const permanente = await crear('Referral TIER_3 permanent discount — María José Pérez — Ruiz', 7.5, 'REFERRAL_TIER')
      const renombrado = await crear('Gracias por recomendarnos', 10, 'REFERRAL_TIER')
      const ajeno = await crear('Referral TIER_1 reward — texto de un descuento manual', 10, null)

      // Descripción escrita por el dueño y un premio que cambió a monto fijo.
      const conNota = await crear('Referral TIER_2 reward — Beto Díaz', 10, 'REFERRAL_TIER')
      await tx.discount.update({ where: { id: conNota.id }, data: { description: 'Campaña de diciembre' } })
      const fijo = await tx.discount.create({
        data: {
          venueId: venue.id,
          name: 'Referral TIER_1 reward — customer',
          type: 'FIXED_AMOUNT',
          value: 50,
          scope: 'ORDER',
          source: 'REFERRAL_TIER',
        },
      })

      for (const s of SENTENCIAS) await tx.$executeRawUnsafe(s)
      for (const s of SENTENCIAS) expect(await tx.$executeRawUnsafe(s)).toBe(0) // segunda corrida: nada

      const leer = (id: string) => tx.discount.findUniqueOrThrow({ where: { id }, select: { name: true, description: true } })
      expect(await leer(cupon.id)).toEqual({ name: 'Premio de referidos 15 %', description: 'De Ana López · premio de nivel 1' })
      expect(await leer(permanente.id)).toEqual({
        name: 'Descuento permanente por referidos 7.5 %',
        description: 'De María José Pérez — Ruiz · premio de nivel 3',
      })
      expect(await leer(conNota.id)).toEqual({
        name: 'Premio de referidos 10 %',
        description: 'De Beto Díaz · premio de nivel 2 · Campaña de diciembre',
      })
      expect(await leer(fijo.id)).toEqual({ name: 'Premio de referidos', description: null })
      expect(await leer(renombrado.id)).toEqual({ name: 'Gracias por recomendarnos', description: null })
      expect(await leer(ajeno.id)).toEqual({ name: 'Referral TIER_1 reward — texto de un descuento manual', description: null })
      comprobado = true
      throw new Deshacer()
    })
    .catch(e => {
      if (!(e instanceof Deshacer)) throw e
    })
  expect(comprobado).toBe(true)
})
