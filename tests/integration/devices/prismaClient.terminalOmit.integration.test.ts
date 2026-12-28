// tests/integration/devices/prismaClient.terminalOmit.integration.test.ts
import prisma from '@/utils/prismaClient'

/**
 * El reporte de dibujo del POS (hz:a5fa2439:D1) vive en Terminal, pero la omisión global del cliente (`serverOnlyOmit`)
 * lo saca de toda lectura: ninguna respuesta vieja que devuelve la fila (o la anida) lo filtra. Sólo quien lo pide por
 * nombre lo recibe. La omisión es del motor de Prisma, por eso se prueba contra la base.
 * Igual el código de activación y el resumen de la llave de órdenes (hz:7d798c6d:D1): con serie + código cualquiera activa la terminal.
 */
const suffix = `omit-${Date.now()}`
const DIAGNOSTICS = { renderer: 'software', probe: 1 }
const SECRETOS = { activationCode: `T${Date.now().toString(36).slice(-5)}`.toUpperCase(), commandTokenHash: 'resumen-de-prueba' }
let orgId: string
let venueId: string
let terminalId: string

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `Org ${suffix}`, email: `${suffix}@example.test`, phone: '0000000000' },
      select: { id: true },
    })
  ).id
  venueId = (
    await prisma.venue.create({
      data: { organizationId: orgId, name: `Venue ${suffix}`, slug: `venue-${suffix}`, timezone: 'America/Mexico_City' },
      select: { id: true },
    })
  ).id
  terminalId = (
    await prisma.terminal.create({
      data: { venueId, name: 'PC', type: 'POS_DESKTOP', deviceDiagnostics: DIAGNOSTICS, ...SECRETOS },
      select: { id: true },
    })
  ).id
})

afterAll(async () => {
  // Cada borrado con su propia guarda: un id undefined vaciaría tablas enteras (8-oct), y lo que sí se creó se limpia.
  if (venueId) {
    await prisma.terminal.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

it('una lectura normal de Terminal, directa o anidada, no trae el reporte de dibujo, el código de activación ni el resumen de la llave', async () => {
  const [direct, nested] = await Promise.all([
    prisma.terminal.findUniqueOrThrow({ where: { id: terminalId } }),
    prisma.venue.findUniqueOrThrow({ where: { id: venueId }, include: { terminals: true } }),
  ])

  expect(direct).toHaveProperty('id', terminalId)
  expect(nested.terminals).toHaveLength(1)
  for (const fila of [direct, nested.terminals[0]])
    for (const campo of ['deviceDiagnostics', 'activationCode', 'commandTokenHash']) expect(fila).not.toHaveProperty(campo)
})

it('con omit: { deviceDiagnostics: false } o con select: { deviceDiagnostics: true } sí lo trae', async () => {
  const [row, selected] = await Promise.all([
    prisma.terminal.findUniqueOrThrow({ where: { id: terminalId }, omit: { deviceDiagnostics: false } }),
    prisma.terminal.findUniqueOrThrow({ where: { id: terminalId }, select: { deviceDiagnostics: true } }),
  ])

  expect(row).toHaveProperty('deviceDiagnostics', DIAGNOSTICS)
  expect(selected).toEqual({ deviceDiagnostics: DIAGNOSTICS })
})
