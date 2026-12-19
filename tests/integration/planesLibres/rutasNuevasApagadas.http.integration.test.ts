/**
 * Planes libres, ola r12 (B, Codex r10 #2): con el interruptor apagado, las rutas NUEVAS del plan (comprar un plan con tarjeta, la tarjeta
 * para el vencimiento y «Pagar ahora») no escriben nada en un negocio clásico: contestan lo mismo que «Pagar con tarjeta» apagado. Por la
 * ruta real (app + token firmado), contra Postgres. Un negocio que ya tiene un contrato v2 (la marca) sigue atendido (decisión 8).
 *
 * Una fila por ruta. Si alguien agrega una ruta a estos routers, o monta otro bajo `/venues/:venueId/plan/`, la tabla falla hasta que
 * tenga su fila. Stripe no se toca: cualquier llamada falla la prueba.
 */
import type { Server } from 'http'
import fs from 'fs'
import path from 'path'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import type { Router } from 'express'

jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return false
  },
}))
jest.mock('@/services/stripe.service', () => ({
  ...jest.requireActual('@/services/stripe.service'),
  stripe: new Proxy(
    {},
    {
      get: () => {
        throw new Error('Stripe no se toca en esta prueba')
      },
    },
  ),
}))

jest.setTimeout(120_000)

import app from '@/app'
import prisma from '@/utils/prismaClient'
import compra from '@/routes/dashboard/compraDePlan.routes'
import tarjeta from '@/routes/dashboard/tarjetaDelPlan.routes'
import pagarAhora from '@/routes/dashboard/pagarAhora.routes'

const RUN = `${Date.now()}-${process.pid}`
let server: Server
const orgs: string[] = []
const venues: string[] = []
const staff: string[] = []

async function negocio(marca: boolean) {
  const orgId = (
    await prisma.organization.create({ data: { name: `r12 ${RUN}`, email: `r12-${RUN}-${orgs.length}@example.test`, phone: '5550000000' } })
  ).id
  const venueId = (
    await prisma.venue.create({
      data: {
        name: `r12 ${RUN}`,
        slug: `r12-${RUN}-${venues.length}`,
        organizationId: orgId,
        address: 'X',
        city: 'X',
        state: 'X',
        country: 'MX',
        zipCode: '00000',
        timezone: 'America/Mexico_City',
        conContratosNuevos: marca,
      },
    })
  ).id
  const dueno = await prisma.staff.create({
    data: {
      email: `r12-${RUN}-${staff.length}@example.test`,
      firstName: 'Dueña',
      lastName: 'r12',
      organizations: { create: { organizationId: orgId, role: 'OWNER', isPrimary: true, isActive: true } },
      venues: { create: { venueId, role: 'OWNER', active: true } },
    },
  })
  orgs.push(orgId)
  venues.push(venueId)
  staff.push(dueno.id)
  const sesion = `Bearer ${jwt.sign({ sub: dueno.id, orgId, venueId, role: 'OWNER' }, process.env.ACCESS_TOKEN_SECRET as string, {
    expiresIn: '15m',
  })}`
  return { venueId, sesion }
}

/** Lo que una ruta del plan podría escribir en el negocio. */
async function huella(venueId: string) {
  const [venue, actividad, apuntes, compras, contratos, locales, intentos] = await Promise.all([
    prisma.venue.findUniqueOrThrow({
      where: { id: venueId },
      select: { revisionDeTarjeta: true, conContratosNuevos: true, planTier: true },
    }),
    prisma.activityLog.count({ where: { venueId } }),
    prisma.cobroAlVencer.count({ where: { venueId } }),
    prisma.hybridPurchase.count({ where: { venueId } }),
    prisma.hybridContract.count({ where: { venueId } }),
    prisma.contratoLocal.count({ where: { venueId } }),
    prisma.intentoDePago.count({ where: { venueId } }),
  ])
  return { venue, actividad, apuntes, compras, contratos, locales, intentos }
}

/** Ruta → el cuerpo con la forma que pide (para que, sin el freno, llegue al servicio). */
const FILAS: Record<string, object> = {
  'POST /compra/cotizar': { planId: 'PRO', intervalo: 'MONTHLY' },
  'POST /compra/:id/aceptar': { quoteHash: 'a'.repeat(64), clientKey: 'r12-llave-aceptar' },
  'POST /tarjeta/preparar': { planId: 'PRO', intervalo: 'MONTHLY' },
  'POST /tarjeta/confirmar': { setupIntentId: 'seti_r12' },
  'POST /tarjeta/intervalo': { intervalo: 'YEARLY', apunteId: 'apunte-r12', revision: 0 },
  'DELETE /tarjeta/': {},
  'POST /pagar-ahora/': { clientKey: 'r12-llave-pagar' },
}

const rutasDe = (prefijo: string, router: Router) =>
  (router.stack as Array<{ route?: { path: string; methods: Record<string, boolean> } }>)
    .filter(l => l.route)
    .flatMap(l => Object.keys(l.route!.methods).map(m => `${m.toUpperCase()} /${prefijo}${l.route!.path}`))

let clasico: { venueId: string; sesion: string }

beforeAll(async () => {
  clasico = await negocio(false)
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})

afterAll(async () => {
  if (server) await new Promise<void>(listo => server.close(() => listo()))
  await prisma.$transaction(async tx => {
    await tx.activityLog.deleteMany({ where: { venueId: { in: venues } } })
    await tx.cobroAlVencer.deleteMany({ where: { venueId: { in: venues } } })
    await tx.hybridContract.deleteMany({ where: { venueId: { in: venues } } })
    await tx.hybridPurchase.deleteMany({ where: { venueId: { in: venues } } })
    await tx.capabilityGrant.deleteMany({ where: { venueId: { in: venues } } })
    await tx.contratoLocal.deleteMany({ where: { venueId: { in: venues } } })
    await tx.intentoDePago.deleteMany({ where: { venueId: { in: venues } } })
    await tx.staffVenue.deleteMany({ where: { venueId: { in: venues } } })
    await tx.staffOrganization.deleteMany({ where: { organizationId: { in: orgs } } })
  })
  await prisma.venue.deleteMany({ where: { id: { in: venues } } })
  await prisma.staff.deleteMany({ where: { id: { in: staff } } })
  await prisma.organization.deleteMany({ where: { id: { in: orgs } } })
})

describe('🔴 ola r12 (B): las rutas nuevas del plan, apagadas, no escriben en un negocio clásico', () => {
  it('cada ruta nueva del plan tiene su fila (y no se montó otra bajo /venues/:venueId/plan/)', () => {
    const rutas = [...rutasDe('compra', compra), ...rutasDe('tarjeta', tarjeta), ...rutasDe('pagar-ahora', pagarAhora)]
    expect(rutas.sort()).toEqual(Object.keys(FILAS).sort())
    // Las de develop (el plan clásico, `transferencia` de C4 y `toque-cerrado` de D5) deciden en su servicio; las nuevas, aquí arriba.
    const montajes = fs
      .readFileSync(path.resolve(__dirname, '../../../src/routes/dashboard.routes.ts'), 'utf8')
      .match(/'\/venues\/:venueId\/plan\/[^']*'/g)
    const DE_DEVELOP = ['cancel', 'checkout', 'downgrade', 'downgrade-preview', 'reactivate', 'retention-offer', 'seat-status']
    const NUEVAS = ['compra', 'pagar-ahora', 'tarjeta']
    DE_DEVELOP.push('toque-cerrado', 'transferencia')
    expect([...new Set(montajes)].sort()).toEqual([...DE_DEVELOP, ...NUEVAS].map(r => `'/venues/:venueId/plan/${r}'`).sort())
  })

  it.each(Object.entries(FILAS))('%s: «todavía no está disponible» y el negocio no cambia', async (ruta, cuerpo) => {
    const [metodo, sub] = ruta.split(' ')
    const url = `/api/v1/dashboard/venues/${clasico.venueId}/plan${sub.replace(':id', 'cr12inexistente0000000000').replace(/\/$/, '')}`
    const antes = await huella(clasico.venueId)
    const r = await (metodo === 'DELETE' ? request(server).delete(url) : request(server).post(url))
      .set('Authorization', clasico.sesion)
      .send(cuerpo)
    expect({ status: r.status, code: r.body?.code ?? r.body?.error }).toEqual({ status: 409, code: 'PLANES_LIBRES_APAGADO' })
    expect(r.body.message).toBe('Comprar un plan con tarjeta todavía no está disponible. Escríbenos.')
    expect(await huella(clasico.venueId)).toEqual(antes)
  })

  it('decisión 8: un negocio que ya tiene un contrato v2 sigue atendido («Quitar tarjeta» sí corre)', async () => {
    const v2 = await negocio(true)
    const r = await request(server).delete(`/api/v1/dashboard/venues/${v2.venueId}/plan/tarjeta`).set('Authorization', v2.sesion)
    expect(r.status).toBe(200)
    expect(r.body.data.mensaje).toMatch(/^Listo\./)
  })
})
