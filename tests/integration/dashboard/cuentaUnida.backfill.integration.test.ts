/**
 * hz:e9a77248:D5 (3-dic, ronda 2 tras Codex r1): la marca `Order.mergedIntoOrderId` de las cuentas unidas ANTES de que existiera.
 *
 * El relleno (migración `…_order_cuenta_unida_relleno`) y la conciliación del arranque (`marcarCuentasUnidasDesde`) leen la
 * bitácora `ORDERS_MERGED` de cada unión — destino en `entityId`, origen en `data.sourceOrderId` — con ids exactos. Nunca el texto
 * «Fusionada en …»: una NOTA con ese texto no es una unión (Codex r1 #2) y un folio corregido no la esconde (#3). La marca es una
 * columna simple: borrar la cuenta destino no la quita (#4).
 *
 * El relleno corre el archivo REAL de la migración con `pg.Client` (protocolo simple, como `prisma migrate deploy`), igual que
 * `fiscal/productIvaTratamiento.backfill.test.ts`.
 */
import fs from 'fs'
import path from 'path'
import { Client } from 'pg'
import cuid from 'cuid'
import prisma from '@/utils/prismaClient'
import { buildOrdersWhereClause } from '@/services/dashboard/order.dashboard.service'
import { marcarCuentasUnidasDesde } from '@/jobs/cuentas-unidas-conciliacion.job'

const dirMigraciones = path.join(__dirname, '../../../prisma/migrations')
const carpeta = fs.readdirSync(dirMigraciones).find(d => d.endsWith('_order_cuenta_unida_relleno'))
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
const HORA = 60 * 60_000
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
const cancelada = (extra: Record<string, unknown> = {}) => ({ status: 'CANCELLED', ...extra })
/** La fila que deja `publishMergedOrders` al unir (misma forma). */
const bitacora = (venueId: string, destinoId: string, origenId: string, createdAt?: Date) =>
  prisma.activityLog.create({
    data: {
      action: 'ORDERS_MERGED',
      entity: 'Order',
      entityId: destinoId,
      venueId,
      data: { sourceOrderId: origenId, sourceOrderNumber: 'x', items: 1 },
      ...(createdAt ? { createdAt } : {}),
    },
  })
const marca = async (clave: string) =>
  (await prisma.order.findUnique({ where: { id: ids[clave] }, select: { mergedIntoOrderId: true } }))?.mergedIntoOrderId ?? null
const enCancelados = async (clave: string) =>
  (await prisma.order.count({ where: { AND: [buildOrdersWhereClause(venueA, { statuses: ['CANCELLED'] }), { id: ids[clave] }] } })) === 1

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
})

afterAll(async () => {
  await prisma.activityLog.deleteMany({ where: { venueId: { in: [venueA, venueB] } } })
  await prisma.order.deleteMany({ where: { venueId: { in: [venueA, venueB] } } })
  await prisma.venue.deleteMany({ where: { id: { in: [venueA, venueB] } } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

describe('relleno de mergedIntoOrderId desde la bitácora ORDERS_MERGED (migración)', () => {
  beforeAll(async () => {
    await orden('destino', venueA, `T1-${s}`)
    await orden('destinoRenombrado', venueA, `T2-NUEVO-${s}`)
    await orden('otroDestino', venueA, `T3-${s}`)

    // Unión normal.
    await orden('unida', venueA, `U1-${s}`, cancelada({ specialRequests: `Fusionada en T1-${s}` }))
    await bitacora(venueA, ids.destino, ids.unida)
    // Codex r1 #3: el folio del destino cambió después de la unión; el texto ya no lo encuentra, la bitácora sí.
    await orden('folioCambiado', venueA, `U2-${s}`, cancelada({ specialRequests: `Fusionada en T2-VIEJO-${s}` }))
    await bitacora(venueA, ids.destinoRenombrado, ids.folioCambiado)
    // Codex r1 #2: una cancelación de verdad cuya NOTA dice «Fusionada en <folio que existe>»; no hay bitácora de unión.
    await orden('notaFusionada', venueA, `U3-${s}`, cancelada({ specialRequests: `Fusionada en T1-${s}` }))
    // La cuenta destino ya no existe (no hay llave foránea): la unión sigue acreditada por la bitácora.
    await orden('destinoBorradoAntes', venueA, `U4-${s}`, cancelada())
    await bitacora(venueA, cuid(), ids.destinoBorradoAntes)
    // Bitácora de OTRO negocio que nombra a esta cuenta: no cuenta.
    await orden('bitacoraDeOtroNegocio', venueA, `U5-${s}`, cancelada())
    await bitacora(venueB, ids.destino, ids.bitacoraDeOtroNegocio)
    // No está cancelada (p. ej. revivió con dinero tardío): no se marca.
    await orden('noCancelada', venueA, `U6-${s}`, { status: 'CONFIRMED' })
    await bitacora(venueA, ids.destino, ids.noCancelada)
    // Dos bitácoras que nombran destinos distintos: no se adivina.
    await orden('dosDestinos', venueA, `U7-${s}`, cancelada())
    await bitacora(venueA, ids.destino, ids.dosDestinos)
    await bitacora(venueA, ids.otroDestino, ids.dosDestinos)
    // Ya marcada (por el escritor): no se pisa.
    await orden('yaMarcada', venueA, `U8-${s}`, cancelada({ mergedIntoOrderId: ids.otroDestino }))
    await bitacora(venueA, ids.destino, ids.yaMarcada)
  })

  it('marca la unida con su destino, sin mover su updatedAt, y sale de «Cancelados»', async () => {
    const antes = await prisma.order.findUnique({ where: { id: ids.unida }, select: { updatedAt: true } })
    expect(await enCancelados('unida')).toBe(true)
    await correrRelleno()
    expect(await marca('unida')).toBe(ids.destino)
    expect((await prisma.order.findUnique({ where: { id: ids.unida }, select: { updatedAt: true } }))?.updatedAt).toEqual(antes?.updatedAt)
    expect(await enCancelados('unida')).toBe(false)
  })

  it('una unión cuyo destino cambió de folio se marca por ids (Codex r1 #3)', async () => {
    await correrRelleno()
    expect(await marca('folioCambiado')).toBe(ids.destinoRenombrado)
  })

  it('una cancelación con la nota «Fusionada en <folio existente>» sigue visible en «Cancelados» (Codex r1 #2)', async () => {
    await correrRelleno()
    expect(await marca('notaFusionada')).toBeNull()
    expect(await enCancelados('notaFusionada')).toBe(true)
  })

  it('una unión cuyo destino ya no existe se marca igual', async () => {
    await correrRelleno()
    expect(await marca('destinoBorradoAntes')).not.toBeNull()
  })

  it.each([
    ['la bitácora es de otro negocio', 'bitacoraDeOtroNegocio'],
    ['la cuenta no está cancelada', 'noCancelada'],
    ['dos bitácoras nombran destinos distintos', 'dosDestinos'],
  ])('no adivina: %s ⇒ sin marca', async (_n, clave) => {
    await correrRelleno()
    expect(await marca(clave)).toBeNull()
  })

  it('no pisa una marca que ya existe, y correrlo otra vez no cambia nada (idempotente)', async () => {
    await correrRelleno()
    await correrRelleno()
    expect(await marca('yaMarcada')).toBe(ids.otroDestino)
    expect(await marca('unida')).toBe(ids.destino)
    expect(await marca('dosDestinos')).toBeNull()
  })

  it('borrar la cuenta destino NO quita la marca: la unida sigue fuera de «Cancelados» (Codex r1 #4)', async () => {
    await correrRelleno()
    await prisma.order.delete({ where: { id: ids.destino } })
    expect(await marca('unida')).toBe(ids.destino)
    expect(await enCancelados('unida')).toBe(false)
  })
})

describe('conciliación del arranque: marcarCuentasUnidasDesde (Codex r1 #1)', () => {
  beforeAll(async () => {
    await orden('destinoReciente', venueA, `R0-${s}`)
    // Una unión que el SERVIDOR viejo aplicó durante el despliegue: su bitácora es de hace una hora y quedó sin marca.
    await orden('recienteSinMarca', venueA, `R1-${s}`, cancelada())
    await bitacora(venueA, ids.destinoReciente, ids.recienteSinMarca, new Date(Date.now() - HORA))
    // Una unión de hace dos días: fuera de la ventana de la conciliación (eso lo cubrió el relleno de la migración).
    await orden('viejaSinMarca', venueA, `R2-${s}`, cancelada())
    await bitacora(venueA, ids.destinoReciente, ids.viejaSinMarca, new Date(Date.now() - 48 * HORA))
    // Una nota «Fusionada en …» reciente, sin bitácora: sigue siendo cancelación.
    await orden('notaReciente', venueA, `R3-${s}`, cancelada({ specialRequests: `Fusionada en R0-${s}` }))
  })

  it('marca sólo las uniones con bitácora dentro de la ventana, y la segunda pasada no marca nada', async () => {
    const marcadas = await marcarCuentasUnidasDesde(new Date(Date.now() - 24 * HORA))
    expect(marcadas).toBeGreaterThanOrEqual(1)
    expect(await marca('recienteSinMarca')).toBe(ids.destinoReciente)
    expect(await marca('viejaSinMarca')).toBeNull()
    expect(await marca('notaReciente')).toBeNull()
    expect(await enCancelados('recienteSinMarca')).toBe(false)
    expect(await enCancelados('notaReciente')).toBe(true)
    expect(await marcarCuentasUnidasDesde(new Date(Date.now() - 24 * HORA))).toBe(0)
  })
})
