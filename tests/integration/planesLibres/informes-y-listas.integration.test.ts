/**
 * Planes libres B4 (P5 T4): los informes y listas que decidían el plan de un negocio sólo con la regla clásica, contra Postgres. La
 * foto se siembra directa: que diga lo que dice el lector ya lo prueba `conciliadorDelTier.integration.test.ts`.
 */
import type { PlanTier } from '@prisma/client'
import { weeklyNewCustomersReportJob } from '@/jobs/weekly-new-customers-report.job'
import { FOTO_ILEGIBLE, type Foto } from '@/services/planesLibres/fotoDelPlan'
import prisma from '@/utils/prismaClient'

const CLAVE = `informes${Date.now()}`
const MINUTO = 60_000
const DIA = 86_400_000
const ids = { org: '', venues: [] as string[] }
let n = 0

beforeAll(async () => {
  ids.org = (await prisma.organization.create({ data: { name: `Org ${CLAVE}`, email: `org-${CLAVE}@test.mx`, phone: '5555555555' } })).id
})

afterAll(async () => {
  // Cada borrado va por ids de este archivo: un `where` con un valor indefinido vaciaría la tabla.
  if (ids.venues.length) await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  if (ids.org) await prisma.organization.deleteMany({ where: { id: ids.org } })
})

/** Legible y vacía: manda su plan clásico, o nada. */
const NADA: Foto = { ...FOTO_ILEGIBLE, legible: true }

/** Una sucursal con la marca y su foto (`null` = todavía sin fila); sin `foto`, una clásica. */
async function sucursal(
  o: { foto?: Partial<Foto> | null; hace?: number; planTier?: PlanTier | null; onboardingCompletedAt?: Date } = {},
): Promise<string> {
  const key = `${CLAVE}-${++n}`
  const { id } = await prisma.venue.create({
    data: {
      organizationId: ids.org,
      name: `Negocio ${key}`,
      slug: `v-${key}`,
      status: 'ACTIVE',
      planTier: o.planTier ?? 'GRATIS',
      conContratosNuevos: o.foto !== undefined,
      onboardingCompletedAt: o.onboardingCompletedAt,
    },
  })
  ids.venues.push(id)
  if (o.foto)
    await prisma.fotoDelPlan.create({ data: { venueId: id, leidaEn: new Date(Date.now() - (o.hace ?? MINUTO)), ...NADA, ...o.foto } })
  return id
}
const usa = (nivel: Foto['nivel'], nombre: string, condicion: Foto['condicion']) => ({ nivel, planId: nombre, nombre, condicion })

describe('correo semanal de altas', () => {
  it('trae las sucursales de paga y las que tienen la marca, cada una con SU plan aunque sean de la misma dueña', async () => {
    const onboardingCompletedAt = new Date(Date.now() - 7 * DIA) // hace una semana exacta: siempre cae en la semana cerrada
    const alta = (o: Parameters<typeof sucursal>[0]) => sucursal({ ...o, onboardingCompletedAt })
    const pro = await alta({ planTier: 'PRO' })
    const gratis = await alta({})
    const basico = await alta({ foto: usa('OTRO', 'Básico', 'PAGADO') })
    const prueba = await alta({ foto: usa('PRO', 'Pro', 'PRUEBA_SIN_TARJETA'), planTier: 'PRO' })
    const sinFila = await alta({ foto: null })
    const termino = await alta({ foto: {} })

    const { customers } = await weeklyNewCustomersReportJob.runNow({ previewOnly: true })

    const deEstos = new Map(customers.filter(c => ids.venues.includes(c.venueId)).map(c => [c.venueId, [c.plan, c.comoVa]]))
    expect(deEstos).toEqual(
      new Map([
        [pro, [undefined, undefined]],
        [basico, ['Básico', 'Pagado']],
        [prueba, ['Pro', 'En prueba, sin tarjeta']],
        [sinFila, [null, 'Plan por confirmar']],
        [termino, [null, 'Ya no tiene plan']],
      ]),
    )
    expect(deEstos.has(gratis)).toBe(false)
  })
})
