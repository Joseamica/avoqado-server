/**
 * hz:fcd47470:D2, contra Postgres REAL: quien cuenta el tope de usuarios con el candado tomado lo hace por SU conexión. Con el
 * cliente global, cada alta que espera el candado retiene una conexión y la que lo tiene pide otra: con el pool lleno, ninguna
 * avanza y todas fallan por tiempo.
 */
import prisma from '@/utils/prismaClient'
import { assertCanAddSeatsBulk, canAddSeat, lockSeatCap } from '@/services/access/seatCap.service'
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
  await borrarMundoComisiones(mundo)
})

const apagar = (staffId: string) => prisma.staffVenue.updateMany({ where: { venueId: m.venueId, staffId }, data: { active: false } })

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
