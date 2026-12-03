/**
 * hz:e9a77248:D5 (3-dic): el relleno de `Order.mergedIntoOrderId` para las cuentas que se unieron ANTES de que existiera la marca.
 * Hasta hoy la única huella de una unión era el texto `Fusionada en <número>` que `mergeOrdersInTransaction` deja en la cuenta de
 * origen (CANCELLED, $0). El relleno marca esa cuenta con la del MISMO negocio cuyo número es exactamente ese texto, y sólo cuando
 * hay UNA; en cualquier otro caso la deja sin marca (sigue contando como cancelada, como hoy: nunca se adivina).
 *
 * Corre el archivo REAL de la migración con `pg.Client` (protocolo simple, como `prisma migrate deploy`): `$executeRawUnsafe`
 * rechaza varias sentencias en un prepared statement (mismo patrón que `fiscal/productIvaTratamiento.backfill.test.ts`).
 */
import fs from 'fs'
import path from 'path'
import { Client } from 'pg'
import prisma from '@/utils/prismaClient'

const dirMigraciones = path.join(__dirname, '../../../prisma/migrations')
const carpeta = fs.readdirSync(dirMigraciones).find(d => d.endsWith('_order_merged_into_order_backfill'))
const sqlRelleno = carpeta ? fs.readFileSync(path.join(dirMigraciones, carpeta, 'migration.sql'), 'utf8') : ''

async function correrRelleno(): Promise<void> {
  const client = new Client({ connectionString: process.env.TEST_DATABASE_URL })
  await client.connect()
  try {
    await client.query(sqlRelleno)
  } finally {
    await client.end()
  }
}

const s = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
let orgId: string
let venueA: string
let venueB: string
const ids: Record<string, string> = {}

async function orden(clave: string, venueId: string, orderNumber: string, extra: Record<string, unknown> = {}) {
  ids[clave] = (
    await prisma.order.create({
      data: { venueId, orderNumber, status: 'COMPLETED', subtotal: 0, taxAmount: 0, total: 0, ...extra } as any,
      select: { id: true },
    })
  ).id
}
const unida = (texto: string, extra: Record<string, unknown> = {}) => ({ status: 'CANCELLED', specialRequests: texto, ...extra })
const marca = async (clave: string) =>
  (await prisma.order.findUnique({ where: { id: ids[clave] }, select: { mergedIntoOrderId: true } }))?.mergedIntoOrderId ?? null

beforeAll(async () => {
  expect(carpeta).toBeDefined()
  orgId = (
    await prisma.organization.create({
      data: { name: `Unidas ${s}`, email: `unidas-${s}@example.test`, phone: '0000000000' },
      select: { id: true },
    })
  ).id
  venueA = (
    await prisma.venue.create({ data: { organizationId: orgId, name: `unidas-a-${s}`, slug: `unidas-a-${s}` }, select: { id: true } })
  ).id
  venueB = (
    await prisma.venue.create({ data: { organizationId: orgId, name: `unidas-b-${s}`, slug: `unidas-b-${s}` }, select: { id: true } })
  ).id

  await orden('destino', venueA, `T1-${s}`)
  await orden('duplicadaA', venueA, `DUP-${s}`)
  await orden('duplicadaB', venueA, `DUP-${s}`)
  await orden('soloEnOtroNegocio', venueB, `B-${s}`)

  await orden('unida', venueA, `U1-${s}`, unida(`Fusionada en T1-${s}`))
  await orden('ambigua', venueA, `U2-${s}`, unida(`Fusionada en DUP-${s}`))
  await orden('destinoDeOtroNegocio', venueA, `U3-${s}`, unida(`Fusionada en B-${s}`))
  await orden('sinDestino', venueA, `U4-${s}`, unida(`Fusionada en NADIE-${s}`))
  await orden('textoDeMas', venueA, `U5-${s}`, unida(`Fusionada en T1-${s} · nota`))
  await orden('noCancelada', venueA, `U6-${s}`, { status: 'CONFIRMED', specialRequests: `Fusionada en T1-${s}` })
  await orden('canceladaDeVerdad', venueA, `U7-${s}`, unida('Cancelada: el cliente se fue'))
  await orden('yaMarcada', venueA, `U8-${s}`, unida(`Fusionada en DUP-${s}`, { mergedIntoOrderId: ids.destino }))
})

afterAll(async () => {
  await prisma.order.deleteMany({ where: { venueId: { in: [venueA, venueB] } } })
  await prisma.venue.deleteMany({ where: { id: { in: [venueA, venueB] } } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

describe('relleno de mergedIntoOrderId (hz:e9a77248:D5)', () => {
  it('marca la unida con la cuenta de SU negocio cuyo número es exactamente el del texto, sin mover su updatedAt', async () => {
    const antes = await prisma.order.findUnique({ where: { id: ids.unida }, select: { updatedAt: true } })
    await correrRelleno()
    expect(await marca('unida')).toBe(ids.destino)
    const despues = await prisma.order.findUnique({ where: { id: ids.unida }, select: { updatedAt: true } })
    expect(despues?.updatedAt).toEqual(antes?.updatedAt) // el listado ordena por updatedAt: el relleno no reordena nada
  })

  it.each([
    ['dos cuentas con ese número (ambigua)', 'ambigua'],
    ['el número sólo existe en otro negocio', 'destinoDeOtroNegocio'],
    ['el número no existe', 'sinDestino'],
    ['el texto trae algo de más', 'textoDeMas'],
    ['no está cancelada', 'noCancelada'],
    ['es una cancelación de verdad', 'canceladaDeVerdad'],
  ])('no adivina: %s ⇒ sin marca', async (_n, clave) => {
    await correrRelleno()
    expect(await marca(clave)).toBeNull()
  })

  it('no pisa una marca que ya existe, y correrlo otra vez no cambia nada (idempotente)', async () => {
    await correrRelleno()
    await correrRelleno()
    expect(await marca('yaMarcada')).toBe(ids.destino)
    expect(await marca('unida')).toBe(ids.destino)
    expect(await marca('ambigua')).toBeNull()
  })
})
