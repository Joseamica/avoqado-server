/**
 * hz:fcd47470:D2, contra Postgres REAL.
 * 1) Quien cuenta el tope de usuarios con el candado tomado lo hace por SU conexión. Con el cliente global, cada alta que espera
 *    el candado retiene una conexión y la que lo tiene pide otra: con el pool lleno, ninguna avanza y todas fallan por tiempo.
 * 2) Una invitación «a todas» a quien ya está activo en la sucursal no le ocupa un segundo lugar.
 */
import prisma from '@/utils/prismaClient'
import { assertCanAddSeatsBulk, canAddSeat, lockSeatCap } from '@/services/access/seatCap.service'
import { executeSeatReconciliation } from '@/services/dashboard/seatReconciliation.service'
import { aTiempo } from '@tests/__helpers__/candadosDePostgres'
import { asegurarBaseDePrueba, borrarMundoComisiones, crearMundoComisiones, MundoComisiones } from '../commission/_mundoComisiones'

let m: MundoComisiones
beforeAll(asegurarBaseDePrueba)
beforeEach(async () => {
  m = await crearMundoComisiones('tope-conexion') // Gratis (tope 2) con la dueña, Ana y Bea prendidas
})
afterEach(async () => {
  const mundo = m
  m = undefined as unknown as MundoComisiones
  await prisma.invitation.deleteMany({ where: { venueId: mundo.venueId } })
  await borrarMundoComisiones(mundo)
})

const apagar = (staffId: string) => prisma.staffVenue.updateMany({ where: { venueId: m.venueId, staffId }, data: { active: false } })
const ATODAS = { inviteToAllVenues: true }
const invitar = (email: string) =>
  prisma.invitation.create({
    data: {
      email,
      role: 'ADMIN',
      type: 'VENUE_STAFF',
      organizationId: m.orgId,
      venueId: m.venueId,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000), // 1 h: un desfase de zona horaria en la consulta la daría por vencida
      invitedById: m.owner,
      permissions: ATODAS,
    },
  })
const correoDe = async (id: string) => (await prisma.staff.findUniqueOrThrow({ where: { id }, select: { email: true } })).email

it('🔴 con TODAS las conexiones ocupadas por altas que esperan el candado, quien lo tiene cuenta y termina', async () => {
  await apagar(m.ana)
  await apagar(m.bea)
  const esperan: Promise<unknown>[] = []
  let global: Promise<unknown> | undefined
  await prisma.$transaction(
    async tx => {
      await lockSeatCap(tx, [m.venueId])
      // Más altas que conexiones: cada una toma la suya y se queda esperando el candado.
      for (let i = 0; i < 150; i++) {
        esperan.push(prisma.$transaction(t => lockSeatCap(t, [m.venueId]), { maxWait: 50_000, timeout: 50_000 }))
      }
      // Comprobación de que de verdad no queda ninguna conexión: una lectura por el cliente global no regresa.
      await new Promise(r => setTimeout(r, 1_500))
      global = prisma.venue.count({ where: { id: m.venueId } }).catch(() => undefined)
      const libre = await Promise.race([global.then(() => true), new Promise<boolean>(r => setTimeout(() => r(false), 1_000))])
      expect(libre).toBe(false)

      expect(await aTiempo(canAddSeat(m.venueId, { db: tx }), 3_000, 'canAddSeat')).toMatchObject({ allowed: true, cap: 2, current: 1 })
      await aTiempo(assertCanAddSeatsBulk([m.venueId], { db: tx }), 3_000, 'assertCanAddSeatsBulk')
    },
    { timeout: 30_000 },
  )
  await Promise.all(esperan)
  await global
}, 90_000)

it('una invitación «a todas» a quien ya está activo aquí no ocupa un segundo lugar; si lo apagan, vuelve a contar', async () => {
  await apagar(m.ana)
  await apagar(m.bea)
  const suya = await invitar((await correoDe(m.owner)).toUpperCase())
  expect(await canAddSeat(m.venueId)).toMatchObject({ active: 1, pending: 0, current: 1, allowed: true })
  await expect(assertCanAddSeatsBulk([m.venueId], { db: prisma })).resolves.toBeUndefined()

  // La de alguien que no está activo sí reserva su lugar: la sucursal queda llena.
  const deAna = await invitar(await correoDe(m.ana))
  expect(await canAddSeat(m.venueId)).toMatchObject({ active: 1, pending: 1, current: 2, allowed: false })
  await expect(assertCanAddSeatsBulk([m.venueId], { db: prisma })).rejects.toMatchObject({ code: 'SEAT_CAP_REACHED' })
  // Aceptar la de Ana descuenta sólo la suya, no también la de la dueña.
  await expect(
    assertCanAddSeatsBulk([m.venueId], { primaryVenueId: m.venueId, excludeInvitationId: deAna.id, db: prisma }),
  ).resolves.toBeUndefined()
  expect(await canAddSeat(m.venueId, { excludeInvitationId: suya.id })).toMatchObject({ active: 1, pending: 1 })

  // Apagada la persona, su invitación la puede traer de vuelta: el total no baja y no se regala un lugar.
  await apagar(m.owner)
  expect(await canAddSeat(m.venueId)).toMatchObject({ active: 0, pending: 2, current: 2, allowed: false })
})

it('al quedar en Gratis, la invitación de quien ya está activo ni ocupa el lugar ni se revoca: la de Bea cabe (Codex r1b #3)', async () => {
  await apagar(m.ana)
  await apagar(m.bea)
  const suya = await invitar(await correoDe(m.owner)) // más vieja
  const deBea = await invitar(await correoDe(m.bea))
  const deAna = await invitar(await correoDe(m.ana)) // ya no cabe
  expect(await executeSeatReconciliation(m.venueId)).toBe(0)
  const estado = async (id: string) => (await prisma.invitation.findUniqueOrThrow({ where: { id }, select: { status: true } })).status
  expect([await estado(suya.id), await estado(deBea.id), await estado(deAna.id)]).toEqual(['PENDING', 'PENDING', 'REVOKED'])
})
