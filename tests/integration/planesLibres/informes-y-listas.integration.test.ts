/**
 * Planes libres B4 (P5 T4): los informes y listas que decidían el plan de un negocio sólo con la regla clásica, contra Postgres. La
 * foto se siembra directa: que diga lo que dice el lector ya lo prueba `conciliadorDelTier.integration.test.ts`.
 */
import type { PlanTier } from '@prisma/client'
import { weeklyNewCustomersReportJob } from '@/jobs/weekly-new-customers-report.job'
import { entradaDesdeDefinicion, ofertaVigente } from '@/services/billing/planOffer'
import { precioDeLaRanura, vistaPreviaDeLaOferta } from '@/services/billing/planOfferPreview'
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

describe('«Conservan su precio» al publicar otra versión', () => {
  const vistaPrevia = async () => {
    const { definition } = await ofertaVigente()
    if (definition.schemaVersion !== 1) throw new Error('la base de pruebas trae otra oferta')
    return vistaPreviaDeLaOferta(entradaDesdeDefinicion(definition))
  }

  it('suma a quien se le cobra un plan nuevo del mismo plan, periodo e importe con IVA; y dice cuántos no pudo confirmar', async () => {
    const { definition } = await ofertaVigente()
    const mensual = precioDeLaRanura(definition, { planId: 'PRO', periodo: 'monthly' }).grossCents
    const anual = precioDeLaRanura(definition, { planId: 'PRO', periodo: 'annual' }).grossCents
    const cobro = (over: Partial<Foto> = {}): Partial<Foto> => ({
      cobroTipo: 'SUSCRIPCION',
      cobroEstado: 'AL_DIA',
      cobroPlanId: 'PRO',
      cobroNombre: 'Pro',
      cobroNivel: 'PRO',
      cobroIntervalo: 'MONTHLY',
      cobroCents: mensual,
      ...over,
    })
    const antes = await vistaPrevia()

    // Cuentan: al corriente, con el último cobro rechazado, y la tarjeta guardada en una prueba (también a ese precio).
    await sucursal({ foto: cobro() })
    await sucursal({ foto: cobro({ cobroEstado: 'FALLO' }) })
    await sucursal({ foto: { ...usa('PRO', 'Pro', 'PRUEBA_CON_TARJETA'), ...cobro({ cobroTipo: 'APUNTE' }) } })
    await sucursal({ foto: cobro({ cobroIntervalo: 'YEARLY', cobroCents: anual }) })
    // No cuentan: otro importe, otro plan, otro periodo con ese importe, y la prueba sin tarjeta.
    await sucursal({ foto: cobro({ cobroCents: mensual - 1 }) })
    await sucursal({ foto: cobro({ cobroPlanId: 'BASICO_2' }) })
    await sucursal({ foto: cobro({ cobroIntervalo: 'YEARLY' }) })
    await sucursal({ foto: usa('PRO', 'Pro', 'PRUEBA_SIN_TARJETA') })
    const enMedio = await vistaPrevia()
    // Por confirmar: su cobro de ayer no se afirma, y se dice que falta. A los 15 minutos exactos ya no vale.
    await sucursal({ foto: null })
    await sucursal({ foto: FOTO_ILEGIBLE })
    await sucursal({ foto: cobro(), hace: 15 * MINUTO })
    // Y un cobro del que no se supo el importe: pudo ser éste.
    await sucursal({ foto: cobro({ cobroCents: null }) })
    const despues = await vistaPrevia()

    const masQue = (a: Record<string, number>, b: Record<string, number>) => Object.fromEntries(Object.keys(a).map(k => [k, a[k] - b[k]]))
    const CUATRO = { 'PRO:monthly': 3, 'PRO:annual': 1, 'PREMIUM:monthly': 0, 'PREMIUM:annual': 0 }
    expect(masQue(enMedio.conservanSuPrecio, antes.conservanSuPrecio)).toEqual(CUATRO)
    expect(enMedio.negociosPorConfirmar ?? 0).toBe(antes.negociosPorConfirmar ?? 0)
    expect(masQue(despues.conservanSuPrecio, antes.conservanSuPrecio)).toEqual(CUATRO)
    expect((despues.negociosPorConfirmar ?? 0) - (antes.negociosPorConfirmar ?? 0)).toBe(4)
  })
})
