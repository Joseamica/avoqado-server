// hz:f8cb3d68:D3 — aprobar o rechazar una solicitud grande de SIM contra Postgres real, a la velocidad de producción. Con dos escrituras
// por SIM, la transacción vencía (5 s de fábrica en Prisma) y no se aprobaba nada.
import { PrismaClient, SimRegistrationItemStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { SimRegistrationService } from '@/services/serialized-inventory/simRegistration.service'

/** Lo que tarda cada consulta en producción (dic-2026: ~45 ms por SIM en asignaciones de ~6 consultas). */
const MS_POR_CONSULTA = 8
const SIMS = 700

const lento = new PrismaClient()
const servicio = new SimRegistrationService(
  lento.$extends({
    query: {
      $allOperations: async ({ args, query }) => {
        await new Promise(listo => setTimeout(listo, MS_POR_CONSULTA))
        return query(args)
      },
    },
  }) as unknown as PrismaClient,
)

const id = `simlote-${Date.now()}`
let orgId = ''
let staffId = ''
let categoryId = ''
let serie = 0

const series = (n: number) => Array.from({ length: n }, () => `89521400${String(++serie).padStart(11, '0')}`)

async function solicitud(serialNumbers: string[]) {
  const { id: requestId } = await prisma.simRegistrationRequest.create({
    data: {
      organizationId: orgId,
      requestedByStaffId: staffId,
      items: { create: serialNumbers.map(serialNumber => ({ serialNumber })) },
    },
  })
  return requestId
}
const enInventario = (serialNumbers: string[]) =>
  prisma.serializedItem.findMany({ where: { organizationId: orgId, serialNumber: { in: serialNumbers } } })
const renglones = (requestId: string) => prisma.simRegistrationRequestItem.findMany({ where: { requestId } })
const estados = (items: { status: SimRegistrationItemStatus }[]) =>
  items.reduce<Record<string, number>>((n, i) => ({ ...n, [i.status]: (n[i.status] ?? 0) + 1 }), {})
const estadoDe = async (requestId: string) => (await prisma.simRegistrationRequest.findUniqueOrThrow({ where: { id: requestId } })).status
const aprobar = (requestId: string, serialNumbers?: string[]) =>
  servicio.approve({ organizationId: orgId, requestId, reviewedByStaffId: staffId, categoryId, serialNumbers })
const rechazar = (requestId: string, serialNumbers?: string[]) =>
  servicio.reject({ organizationId: orgId, requestId, reviewedByStaffId: staffId, reason: 'No son nuestras', serialNumbers })

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: id, email: `${id}@test.mx`, phone: '5500000000' } })).id
  staffId = (await prisma.staff.create({ data: { email: `${id}@test.mx`, firstName: 'Ana', lastName: 'Prueba' } })).id
  categoryId = (await prisma.itemCategory.create({ data: { organizationId: orgId, name: 'SIM de prueba' } })).id
})

afterAll(async () => {
  await lento.$disconnect()
  if (!orgId) return
  await prisma.simRegistrationRequest.deleteMany({ where: { organizationId: orgId } })
  await prisma.serializedItem.deleteMany({ where: { organizationId: orgId } })
  await prisma.itemCategory.deleteMany({ where: { organizationId: orgId } })
  await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

it(`aprueba ${SIMS} SIM de golpe: cada una entra al almacén ligada a su renglón, y las 3 que ya existían quedan como repetidas`, async () => {
  const todas = series(SIMS)
  const yaEstaban = todas.slice(0, 3)
  await prisma.serializedItem.createMany({
    data: yaEstaban.map(serialNumber => ({ organizationId: orgId, categoryId, serialNumber, createdBy: 'otra-persona' })),
  })
  const requestId = await solicitud(todas)

  expect(await aprobar(requestId)).toEqual({ approved: SIMS - 3, duplicates: 3, requestStatus: 'PARTIAL' })

  const items = await enInventario(todas)
  expect(items).toHaveLength(SIMS)
  const nuevas = items.filter(i => i.createdBy === staffId)
  expect(nuevas).toHaveLength(SIMS - 3)
  expect(nuevas.every(i => i.custodyState === 'ADMIN_HELD' && i.status === 'AVAILABLE' && i.categoryId === categoryId)).toBe(true)

  const idPorSerie = new Map(nuevas.map(i => [i.serialNumber, i.id]))
  const filas = await renglones(requestId)
  expect(estados(filas)).toEqual({ APPROVED: SIMS - 3, DUPLICATE: 3 })
  expect(filas.every(f => f.createdSerializedItemId === (idPorSerie.get(f.serialNumber) ?? null))).toBe(true)
})

it(`rechaza ${SIMS} SIM de golpe, con su motivo y sin crear ninguna`, async () => {
  const todas = series(SIMS)
  const requestId = await solicitud(todas)

  expect(await rechazar(requestId)).toEqual({ rejected: SIMS, requestStatus: 'REJECTED' })

  expect((await renglones(requestId)).every(f => f.status === 'REJECTED' && f.rejectionReason === 'No son nuestras')).toBe(true)
  expect(await enInventario(todas)).toHaveLength(0)
})

it('aprobar o rechazar sólo las marcadas deja las demás pendientes, y repetirlo no cambia nada', async () => {
  const [a, b, c] = series(3)
  const requestId = await solicitud([a, b, c])

  expect(await aprobar(requestId, [a])).toEqual({ approved: 1, duplicates: 0, requestStatus: 'PENDING' })
  expect(await aprobar(requestId, [a])).toEqual({ approved: 0, duplicates: 0, requestStatus: 'PENDING' })
  expect(await rechazar(requestId, [a, b])).toEqual({ rejected: 1, requestStatus: 'PENDING' })
  expect(estados(await renglones(requestId))).toEqual({ APPROVED: 1, REJECTED: 1, PENDING: 1 })
  expect((await enInventario([a, b, c])).map(i => i.serialNumber)).toEqual([a])
})

it('dos personas aprueban la misma solicitud a la vez: se aprueba una sola vez y nadie ve un error', async () => {
  const todas = series(5)
  const requestId = await solicitud(todas)

  const [uno, dos] = await Promise.all([aprobar(requestId), aprobar(requestId)])

  expect(uno.approved + dos.approved).toBe(5)
  expect(uno.duplicates + dos.duplicates).toBe(0)
  expect(estados(await renglones(requestId))).toEqual({ APPROVED: 5 })
  expect(await estadoDe(requestId)).toBe('APPROVED')
})

it('una aprueba y otra rechaza a la vez: nunca queda una SIM rechazada en el almacén', async () => {
  const todas = series(5)
  const requestId = await solicitud(todas)

  await Promise.all([aprobar(requestId), rechazar(requestId)])

  const aprobadas = (await renglones(requestId)).filter(f => f.status === 'APPROVED').map(f => f.serialNumber)
  expect((await enInventario(todas)).map(i => i.serialNumber).sort()).toEqual(aprobadas.sort())
  expect(await estadoDe(requestId)).toBe(aprobadas.length ? 'APPROVED' : 'REJECTED')
})

it('la misma SIM en dos solicitudes aprobadas a la vez entra una sola vez, y en la otra queda como repetida', async () => {
  const [repetida, a, b] = series(3)
  const ids = [await solicitud([repetida, a]), await solicitud([repetida, b])]

  const [uno, dos] = await Promise.all(ids.map(requestId => aprobar(requestId)))

  expect([uno.approved, dos.approved].sort()).toEqual([1, 2])
  expect(uno.duplicates + dos.duplicates).toBe(1)
  expect(await enInventario([repetida, a, b])).toHaveLength(3)
  expect(estados((await Promise.all(ids.map(renglones))).flat())).toEqual({ APPROVED: 3, DUPLICATE: 1 })
})

it('dos solicitudes con las mismas SIM en orden contrario, aprobadas a la vez, no se traban', async () => {
  const todas = series(300)
  const ids = [await solicitud(todas), await solicitud([...todas].reverse())]

  const [uno, dos] = await Promise.all(ids.map(requestId => aprobar(requestId)))

  expect(uno.approved + dos.approved).toBe(300)
  expect(uno.duplicates + dos.duplicates).toBe(300)
  expect(await enInventario(todas)).toHaveLength(300)
})

it('dos personas aprueban a la vez SIM distintas de la misma solicitud: queda cerrada, no «Pendiente» sin nada que aprobar', async () => {
  const todas = series(20)
  const requestId = await solicitud(todas)

  await Promise.all([aprobar(requestId, todas.slice(0, 10)), aprobar(requestId, todas.slice(10))])

  expect(await estadoDe(requestId)).toBe('APPROVED')
  expect(await enInventario(todas)).toHaveLength(20)
})

it('una solicitud de otra organización no se toca', async () => {
  const [a] = series(1)
  const requestId = await solicitud([a])
  await expect(servicio.approve({ organizationId: 'otra', requestId, reviewedByStaffId: staffId, categoryId })).rejects.toThrow(
    'REQUEST_NOT_FOUND',
  )
  await expect(servicio.reject({ organizationId: 'otra', requestId, reviewedByStaffId: staffId, reason: 'x' })).rejects.toThrow(
    'REQUEST_NOT_FOUND',
  )
  expect(await estadoDe(requestId)).toBe('PENDING')
})
