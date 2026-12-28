// «Suscripciones» del SUPERADMIN contra Postgres de verdad (hz:627e2d60:D5): buscar, filtrar, ordenar y paginar en el servidor sin
// perder ni repetir sucursales al cruzar de las que tienen plan (en memoria: su estado sale de Stripe) a las que no (en la base).
// hz:126035cb:D11: el ingreso es lo que Stripe cobra: aquí, el importe (en pesos al mes) que trae el id de la suscripción.
jest.mock('stripe', () =>
  jest.fn(() => ({
    subscriptions: {
      retrieve: async (id: string) => {
        if (id === 'sub_sin_respuesta') throw new Error('Stripe no contestó')
        return {
          status: 'active',
          items: {
            data: [{ price: { unit_amount: Number(id.split('_').pop()) * 100, recurring: { interval: 'month', interval_count: 1 } } }],
          },
        }
      },
    },
  })),
)
import prisma from '@/utils/prismaClient'
import { getSubscriptionOverview, getSubscriptionsForSuperadmin } from '@/services/superadmin/subscription.service'
import { listSubscriptionsSchema } from '@/routes/superadmin/subscription.schemas'

const stamp = `d5${Date.now()}${process.pid}`
const DIA = 86_400_000
const ids = { org: '', venues: [] as string[], features: [] as string[] }
// Con otro prefijo, para no mover las cuentas de las demás pruebas.
const PREFIJO_RARO = `raro${Date.now()}`
const RAROS = ['100% A_B', 'Wow! C\\D', '1000 AxB']
const nombre = (n: string) => `${stamp} ${n}`

async function sucursal(n: string, plan?: { precio: number; fin?: Date; suspendida?: boolean; regalado?: boolean }, conMarca = false) {
  const v = await prisma.venue.create({
    data: { name: nombre(n), slug: `${stamp}-${n.toLowerCase()}`, organizationId: ids.org, conContratosNuevos: conMarca },
  })
  ids.venues.push(v.id)
  if (plan) {
    const f = await prisma.feature.findUniqueOrThrow({ where: { code: 'PLAN_PRO' } })
    await prisma.venueFeature.create({
      data: {
        venueId: v.id,
        featureId: f.id,
        active: true,
        monthlyPrice: plan.precio,
        stripeSubscriptionId: plan.regalado ? null : `sub_${stamp}_${plan.precio}`,
        endDate: plan.fin ?? null,
        suspendedAt: plan.suspendida ? new Date() : null,
      },
    })
  }
}

beforeAll(async () => {
  for (const code of ['PLAN_PRO', 'PLAN_PREMIUM']) {
    if (await prisma.feature.findUnique({ where: { code } })) continue
    const f = await prisma.feature.create({ data: { code, name: code, category: 'OPERATIONS', monthlyPrice: 999 } })
    ids.features.push(f.id)
  }
  ids.org = (await prisma.organization.create({ data: { name: stamp, email: `${stamp}@test.mx`, phone: '5500000000' } })).id
  await sucursal('PlanBarato', { precio: 100 })
  await sucursal('PlanCaro', { precio: 900 })
  await sucursal('Prueba', { precio: 500, fin: new Date(Date.now() + 3 * DIA), regalado: true })
  await sucursal('Regalada', { precio: 999, regalado: true })
  await sucursal('Suspendida', { precio: 700, suspendida: true })
  await sucursal('ConMarcaSinPlan', undefined, true)
  for (const [i, n] of RAROS.entries()) {
    const v = await prisma.venue.create({ data: { name: `${PREFIJO_RARO} ${n}`, slug: `${PREFIJO_RARO}-${i}`, organizationId: ids.org } })
    ids.venues.push(v.id)
  }
  for (const n of ['SinA', 'SinB', 'SinC', 'SinD', 'SinE']) await sucursal(n)
})

afterAll(async () => {
  if (ids.venues.length) {
    await prisma.venueFeature.deleteMany({ where: { venueId: { in: ids.venues } } })
    await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  }
  if (ids.org) await prisma.organization.deleteMany({ where: { id: ids.org } })
  if (ids.features.length) await prisma.feature.deleteMany({ where: { id: { in: ids.features } } })
  await prisma.$disconnect()
})

const corto = (r: { name: string }) => r.name.replace(`${stamp} `, '')

describe('Suscripciones: buscar, filtrar, ordenar y paginar', () => {
  it('recorre todas las páginas sin perder ni repetir: primero las que tienen plan (mayor ingreso), luego las demás por nombre', async () => {
    const vistas: string[] = []
    for (let page = 1; page <= 5; page++) {
      const r = await getSubscriptionsForSuperadmin({ q: stamp, page, pageSize: 3 })
      expect(r.total).toBe(11)
      vistas.push(...r.items.map(corto))
    }
    const enCero = ['ConMarcaSinPlan', 'Prueba', 'Regalada', 'Suspendida']
    expect(vistas).toEqual(['PlanCaro', 'PlanBarato', ...enCero, 'SinA', 'SinB', 'SinC', 'SinD', 'SinE'])
  })

  it('la búsqueda llega a cualquier sucursal, tenga plan o no, y dice cuántas hay', async () => {
    const r = await getSubscriptionsForSuperadmin({ q: nombre('sine').toUpperCase(), page: 1, pageSize: 1 })
    expect(r).toMatchObject({ total: 1, items: [{ name: nombre('SinE'), state: 'none', mrr: 0 }] })
    expect((await getSubscriptionsForSuperadmin({ q: `${stamp}-plancaro`, page: 1, pageSize: 1 })).items.map(corto)).toEqual(['PlanCaro'])
  })

  it.each([
    ['100%', 1],
    ['100% A_B', 1],
    ['100% AxB', 0],
    ['Wow!', 1],
    ['Wow! C\\D', 1],
    ['100', 2],
  ])('busca «%s» al pie de la letra: «%%», «_», «!» y «\\» no son comodines', async (texto, cuantas) => {
    expect((await getSubscriptionsForSuperadmin({ q: `${PREFIJO_RARO} ${texto}`, page: 1, pageSize: 1 })).total).toBe(cuantas)
  })

  it('filtra por uno o varios estados; «Sin plan» junta a las que nunca tuvieron con la que trae la marca', async () => {
    const con = async (state: Parameters<typeof getSubscriptionsForSuperadmin>[0]['state']) => {
      const r = await getSubscriptionsForSuperadmin({ q: stamp, state, page: 1, pageSize: 50 })
      expect(r.total).toBe(r.items.length)
      return r.items.map(corto)
    }
    expect(await con(['trial', 'suspended'])).toEqual(['Prueba', 'Suspendida'])
    expect(await con(['none'])).toEqual(['ConMarcaSinPlan', 'SinA', 'SinB', 'SinC', 'SinD', 'SinE'])
    expect(await con(['past_due'])).toEqual([])
  })

  it('ordena por la columna pedida; quien no tiene fecha va al final en los dos sentidos', async () => {
    const por = async (sort: 'mrr' | 'renewal', dir: 'asc' | 'desc') =>
      (await getSubscriptionsForSuperadmin({ q: stamp, sort, dir, page: 1, pageSize: 6 })).items.map(corto)
    expect((await por('mrr', 'asc')).slice(-3)).toEqual(['Suspendida', 'PlanBarato', 'PlanCaro'])
    expect((await por('renewal', 'asc'))[0]).toBe('Prueba')
    expect((await por('renewal', 'desc'))[0]).toBe('Prueba')
  })

  it('una sucursal que estrena su plan entre las dos lecturas no desaparece de la lista ni del total', async () => {
    await sucursal('Estrena')
    const id = ids.venues[ids.venues.length - 1]
    const { id: featureId } = await prisma.feature.findUniqueOrThrow({ where: { code: 'PLAN_PRO' } })
    const contar = prisma.venue.count.bind(prisma.venue)
    const espia = jest.spyOn(prisma.venue, 'count').mockImplementationOnce((async (args: Parameters<typeof contar>[0]) => {
      await prisma.venueFeature.create({ data: { venueId: id, featureId, active: true, monthlyPrice: 1 } })
      return contar(args)
    }) as never)
    try {
      const r = await getSubscriptionsForSuperadmin({ q: stamp, page: 1, pageSize: 50 })
      expect(r.total).toBe(12)
      expect(r.items.find(i => corto(i) === 'Estrena')).toMatchObject({ state: 'none' })
    } finally {
      espia.mockRestore()
      await prisma.venueFeature.deleteMany({ where: { venueId: id } })
      await prisma.venue.delete({ where: { id } })
      ids.venues.pop()
    }
  })

  it('el resumen cuenta a todas, también a las que no tienen plan, sin leerlas; la que no se pudo leer, aparte', async () => {
    // Otras pruebas del mismo proceso dejan sucursales con un plan que aquí no se puede leer: sin sumarlas, ésta fallaba según el orden.
    await sucursal('Ilegible', { precio: 1 })
    await prisma.venueFeature.updateMany({ where: { venueId: ids.venues.at(-1) }, data: { stripeSubscriptionId: 'sub_sin_respuesta' } })
    const { counts, ilegibles } = await getSubscriptionOverview()
    expect(ilegibles).toBeGreaterThanOrEqual(1)
    expect(counts.total + ilegibles!).toBe(await prisma.venue.count())
    const { total, ...porEstado } = counts
    expect(Object.values(porEstado).reduce((a, b) => a + b, 0)).toBe(total)
  })
})

describe('listSubscriptionsSchema', () => {
  const leer = (query: object) => listSubscriptionsSchema.safeParse({ query })
  it('acepta un estado (como la app publicada) o varios separados por coma, y el orden', () => {
    expect(leer({ state: 'active' }).data?.query).toMatchObject({ state: ['active'], page: 1, pageSize: 25, sort: 'mrr', dir: 'desc' })
    expect(leer({ state: 'trial,none', sort: 'renewal', dir: 'asc' }).data?.query).toMatchObject({
      state: ['trial', 'none'],
      sort: 'renewal',
      dir: 'asc',
    })
  })
  it('rechaza estados u órdenes que no existen y una página de más de 200', () => {
    expect(leer({ state: 'active,otro' }).success).toBe(false)
    expect(leer({ sort: 'owner' }).success).toBe(false)
    expect(leer({ pageSize: '201' }).success).toBe(false)
  })
})
