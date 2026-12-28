/**
 * Planes libres B4 (P5 T2): «Clientes» lee el plan nuevo de cada negocio de su `FotoDelPlan`, contra Postgres. Quince negocios con lo
 * esperado escrito a mano: el filtro, el total, la celda y la ficha dicen lo mismo. La foto se siembra directa: que diga lo que
 * dice el lector ya lo prueba `conciliadorDelTier.integration.test.ts`; aquí se prueba quién la lee.
 */
import { VenueStatus, type FotoDelPlan } from '@prisma/client'
import type { CrmAccess } from '@/services/crm/access.service'
import type { Condicion, Nivel } from '@/services/crm/clientCodes'
import { getClientLive, listClients, type ClientFilters } from '@/services/crm/clients.service'
import { ingresoDeOrganizacionSql } from '@/services/crm/clientsSql'
import { recorrerAudiencia } from '@/services/crm/email/audience.service'
import { esMensualidad, FOTO_ILEGIBLE, type Foto } from '@/services/planesLibres/fotoDelPlan'
import * as stripeService from '@/services/stripe.service'
import prisma from '@/utils/prismaClient'

const CLAVE = `foto${Date.now()}`
const NOW = new Date()
const MINUTO = 60_000
const DIA = 86_400_000
const hace = (ms: number) => new Date(NOW.getTime() - ms)
const dentroDe = (ms: number) => new Date(NOW.getTime() + ms)

const acceso = { staffId: 'cnadie0000000000000000001', isSuperadmin: true, ver: 'todos', configurar: true } as unknown as CrmAccess
const organizationIds: string[] = []
const venueIds: string[] = []
let planProId: string
let planPremiumId: string
let stripeCaido: jest.SpyInstance
let n = 0

async function org(nombre: string) {
  const { id } = await prisma.organization.create({
    data: { name: `Org ${CLAVE} ${nombre}`, email: `org-${CLAVE}-${++n}@test.mx`, phone: '5555555555' },
  })
  organizationIds.push(id)
  return id
}

async function sucursal(organizationId: string, over: { createdAt?: Date; city?: string } = {}) {
  const key = `${CLAVE}-${++n}`
  const { id } = await prisma.venue.create({
    data: { organizationId, name: `Negocio ${key}`, slug: `v-${key}`, status: VenueStatus.ACTIVE, ...over },
  })
  venueIds.push(id)
  return id
}

const marcar = (venueId: string) => prisma.venue.update({ where: { id: venueId }, data: { conContratosNuevos: true } })

/** Manda su plan clásico o nada: legible y vacía. */
const NADA: Foto = { ...FOTO_ILEGIBLE, legible: true }
const usa = (nivel: Foto['nivel'], nombre: string, condicion: Foto['condicion']) => ({ nivel, planId: nombre, nombre, condicion })
const cobro = (
  cobroNivel: Foto['cobroNivel'],
  cobroNombre: string,
  cobroCents: number,
  over: Partial<Pick<Foto, 'cobroTipo' | 'cobroEstado' | 'cobroIntervalo'>> = {},
): Partial<Foto> => ({
  cobroTipo: 'SUSCRIPCION',
  cobroEstado: 'AL_DIA',
  cobroPlanId: cobroNombre,
  cobroIntervalo: 'MONTHLY',
  cobroNivel,
  cobroNombre,
  cobroCents,
  ...over,
})

/** La marca y su fila, como las deja el conciliador. */
async function conFoto(venueId: string, foto: Partial<Foto>, leidaEn = hace(MINUTO)): Promise<FotoDelPlan> {
  await marcar(venueId)
  return prisma.fotoDelPlan.create({ data: { venueId, leidaEn, ...NADA, ...foto } })
}

const clasico = (venueId: string, tier: 'PRO' | 'PREMIUM', over: { endDate?: Date; stripeSubscriptionId?: string } = {}) =>
  prisma.venueFeature.create({
    data: {
      venueId,
      featureId: tier === 'PREMIUM' ? planPremiumId : planProId,
      monthlyPrice: 999,
      active: true,
      startDate: hace(30 * DIA),
      ...over,
    },
  })

/** Un cobro real en efectivo: hace cliente a cualquiera, y no toca su plan ni su ingreso. */
async function vender(venueId: string) {
  const createdAt = hace(3 * DIA)
  const { id: orderId } = await prisma.order.create({
    data: {
      venueId,
      orderNumber: `ORD-${CLAVE}-${++n}`,
      paymentStatus: 'PAID',
      subtotal: '100.00',
      taxAmount: '0.00',
      total: '100.00',
      createdAt,
    },
  })
  await prisma.payment.create({
    data: {
      venueId,
      orderId,
      amount: '100.00',
      method: 'CASH',
      source: 'OTHER',
      status: 'COMPLETED',
      feePercentage: '0',
      feeAmount: '0',
      netAmount: '100.00',
      createdAt,
    },
  })
}

type Esperado = {
  nivel: Nivel
  condicion: Condicion | null
  nombre?: string
  mensualidad: 'PRO' | 'PREMIUM' | 'OTRO' | null
  mensualidadNombre?: string
  /** Nada se le cobra, pero no se sabe si acaba de contratar: tiene la marca y no hay foto vigente. */
  ingresoPorConfirmar?: true
  pagoVencido?: true
  /** Por su plan o por lo que ya vendió, sin las altas. */
  cliente: boolean
  /** A qué público de campañas entra una vez que es cliente. */
  publico: Array<'GRATIS' | 'PRO' | 'PREMIUM'>
}
type Caso = { nombre: string; sembrar: (venueId: string) => Promise<unknown>; esperado: Esperado; sinFila?: true }

const PRO_PAGADO = { ...usa('PRO', 'Pro', 'PAGADO'), yaPago: true, ...cobro('PRO', 'Pro', 69_484) }

const QUINCE: Caso[] = [
  {
    nombre: '01 sin marca, Pro clásico pagado',
    sembrar: v => clasico(v, 'PRO', { stripeSubscriptionId: `sub_${v}` }),
    sinFila: true,
    esperado: { nivel: 'PRO', condicion: 'PAGADO', mensualidad: 'PRO', cliente: true, publico: ['PRO'] },
  },
  {
    nombre: '02 sin marca, Pro clásico en prueba',
    sembrar: v => clasico(v, 'PRO', { endDate: dentroDe(3 * DIA) }),
    sinFila: true,
    esperado: { nivel: 'PRO', condicion: 'PRUEBA_SIN_TARJETA', mensualidad: null, cliente: false, publico: ['PRO'] },
  },
  {
    nombre: '03 sin marca y sin plan, con una venta real',
    sembrar: vender,
    sinFila: true,
    esperado: { nivel: 'FREE', condicion: 'GRATIS', mensualidad: null, cliente: true, publico: ['GRATIS'] },
  },
  {
    nombre: '04 marcado y sin fila',
    sembrar: marcar,
    sinFila: true,
    esperado: { nivel: 'POR_CONFIRMAR', condicion: null, mensualidad: null, ingresoPorConfirmar: true, cliente: false, publico: [] },
  },
  {
    nombre: '05 marcado con fila ilegible',
    sembrar: v => conFoto(v, FOTO_ILEGIBLE),
    esperado: { nivel: 'POR_CONFIRMAR', condicion: null, mensualidad: null, ingresoPorConfirmar: true, cliente: false, publico: [] },
  },
  {
    // `yaPago` no caduca con la foto: quien pagó no deja de ser cliente porque la pasada se atrasó.
    nombre: '06 marcado, leída hace 15 minutos exactos',
    sembrar: v => conFoto(v, PRO_PAGADO, hace(15 * MINUTO)),
    esperado: { nivel: 'POR_CONFIRMAR', condicion: null, mensualidad: null, ingresoPorConfirmar: true, cliente: true, publico: [] },
  },
  {
    nombre: '06b la misma, a los 14:59',
    sembrar: v => conFoto(v, PRO_PAGADO, hace(15 * MINUTO - 1000)),
    esperado: {
      nivel: 'PRO',
      condicion: 'PAGADO',
      nombre: 'Pro',
      mensualidad: 'PRO',
      mensualidadNombre: 'Pro',
      cliente: true,
      publico: ['PRO'],
    },
  },
  {
    nombre: '07 Básico nuevo pagado',
    sembrar: v => conFoto(v, { ...usa('OTRO', 'Básico', 'PAGADO'), yaPago: true, ...cobro('OTRO', 'Básico', 57_884) }),
    esperado: {
      nivel: 'OTRO',
      condicion: 'PAGADO',
      nombre: 'Básico',
      mensualidad: 'OTRO',
      mensualidadNombre: 'Básico',
      cliente: true,
      publico: [],
    },
  },
  {
    nombre: '08 Pro nuevo pagado',
    sembrar: v => conFoto(v, PRO_PAGADO),
    esperado: {
      nivel: 'PRO',
      condicion: 'PAGADO',
      nombre: 'Pro',
      mensualidad: 'PRO',
      mensualidadNombre: 'Pro',
      cliente: true,
      publico: ['PRO'],
    },
  },
  {
    nombre: '09 cortesía Premium encima de un Pro pagado',
    sembrar: v => conFoto(v, { ...usa('PREMIUM', 'Premium', 'CORTESIA'), yaPago: true, ...cobro('PRO', 'Pro', 69_484) }),
    esperado: {
      nivel: 'PREMIUM',
      condicion: 'CORTESIA',
      nombre: 'Premium',
      mensualidad: 'PRO',
      mensualidadNombre: 'Pro',
      cliente: true,
      publico: ['PREMIUM'],
    },
  },
  {
    // Manda el plan nuevo: el Pro clásico (sin fin y sin Stripe) sigue activo debajo y no lo mete también al público de Pro.
    nombre: '09b cortesía Premium nueva sobre un Pro clásico sin Stripe',
    sembrar: async v => {
      await clasico(v, 'PRO')
      await conFoto(v, usa('PREMIUM', 'Premium', 'CORTESIA'))
    },
    esperado: { nivel: 'PREMIUM', condicion: 'CORTESIA', nombre: 'Premium', mensualidad: null, cliente: true, publico: ['PREMIUM'] },
  },
  {
    nombre: '10 prueba de Pro sin tarjeta',
    sembrar: v => conFoto(v, usa('PRO', 'Pro', 'PRUEBA_SIN_TARJETA')),
    esperado: { nivel: 'PRO', condicion: 'PRUEBA_SIN_TARJETA', nombre: 'Pro', mensualidad: null, cliente: false, publico: ['PRO'] },
  },
  {
    nombre: '11 prueba de Pro con la tarjeta guardada',
    sembrar: v => conFoto(v, { ...usa('PRO', 'Pro', 'PRUEBA_CON_TARJETA'), ...cobro('PRO', 'Pro', 69_484, { cobroTipo: 'APUNTE' }) }),
    esperado: { nivel: 'PRO', condicion: 'PRUEBA_CON_TARJETA', nombre: 'Pro', mensualidad: null, cliente: false, publico: ['PRO'] },
  },
  {
    nombre: '12 Pro en sus 3 días, renovación rechazada',
    sembrar: v => conFoto(v, { ...PRO_PAGADO, condicion: 'POR_RENOVAR', cobroEstado: 'FALLO' }),
    esperado: {
      nivel: 'PRO',
      condicion: 'POR_RENOVAR',
      nombre: 'Pro',
      mensualidad: null,
      pagoVencido: true,
      cliente: true,
      publico: ['PRO'],
    },
  },
  {
    nombre: '12b Pro pagado, con su cobro en revisión',
    sembrar: v => conFoto(v, { ...PRO_PAGADO, cobroEstado: 'REVISAR' }),
    esperado: {
      nivel: 'PRO',
      condicion: 'PAGADO',
      nombre: 'Pro',
      mensualidad: null,
      pagoVencido: true,
      cliente: true,
      publico: ['PRO'],
    },
  },
  {
    nombre: '13 cancelado con días pagados',
    sembrar: v => conFoto(v, { ...usa('PRO', 'Pro', 'PAGADO'), yaPago: true }),
    esperado: { nivel: 'PRO', condicion: 'PAGADO', nombre: 'Pro', mensualidad: null, cliente: true, publico: ['PRO'] },
  },
  {
    nombre: '14 no usa ninguno nuevo, pero se le sigue cobrando',
    sembrar: v => conFoto(v, { yaPago: true, ...cobro('OTRO', 'Básico', 57_884) }),
    esperado: {
      nivel: 'FREE',
      condicion: 'GRATIS',
      mensualidad: 'OTRO',
      mensualidadNombre: 'Básico',
      cliente: true,
      publico: [],
    },
  },
  {
    nombre: '15 marcado, y le manda su Premium clásico',
    sembrar: async v => {
      await clasico(v, 'PREMIUM', { stripeSubscriptionId: `sub_${v}` })
      await conFoto(v, NADA)
    },
    esperado: { nivel: 'PREMIUM', condicion: 'PAGADO', mensualidad: 'PREMIUM', cliente: true, publico: ['PREMIUM'] },
  },
  {
    nombre: '15a marcado, y le manda su Pro clásico en prueba',
    sembrar: async v => {
      await clasico(v, 'PRO', { endDate: dentroDe(3 * DIA) })
      await conFoto(v, NADA)
    },
    esperado: { nivel: 'PRO', condicion: 'PRUEBA_SIN_TARJETA', mensualidad: null, cliente: false, publico: ['PRO'] },
  },
  {
    // Su clásico se sigue cobrando, pero sin foto vigente no se sabe si manda: ni al público de Pro ni a ninguno.
    nombre: '15b marcado, con su Pro clásico y la foto vencida',
    sembrar: async v => {
      await clasico(v, 'PRO', { stripeSubscriptionId: `sub_${v}` })
      await conFoto(v, NADA, hace(16 * MINUTO))
    },
    esperado: { nivel: 'POR_CONFIRMAR', condicion: null, mensualidad: 'PRO', cliente: true, publico: [] },
  },
]

/** Lo que dice el plan de la celda y de la ficha, como viaja (sin lo indefinido). */
const planDe = (e: Esperado, sucursales = 1) => ({
  nivel: e.nivel,
  condicion: e.condicion,
  ...(e.nombre ? { nombre: e.nombre } : {}),
  campana: null,
  campanaAceptada: null,
  pagoVencido: e.pagoVencido ?? false,
  variaPorSucursal: false,
  sucursalesLeidas: sucursales,
  sucursalesTotales: sucursales,
})
const viaja = <T>(valor: T): T => JSON.parse(JSON.stringify(valor))

const pagina = (filters: ClientFilters = {}) => listClients(acceso, { q: CLAVE, altas: true, limit: 100, ...filters }, NOW)

beforeAll(async () => {
  planProId = (
    await prisma.feature.upsert({
      where: { code: 'PLAN_PRO' },
      update: {},
      create: { code: 'PLAN_PRO', name: 'Plan Pro', category: 'OPERATIONS', monthlyPrice: 999 },
    })
  ).id
  planPremiumId = (
    await prisma.feature.upsert({
      where: { code: 'PLAN_PREMIUM' },
      update: {},
      create: { code: 'PLAN_PREMIUM', name: 'Plan Premium', category: 'OPERATIONS', monthlyPrice: 1699 },
    })
  ).id
  stripeCaido = jest.spyOn(stripeService, 'retrievePlanSubscription').mockRejectedValue(new Error('Stripe caído (prueba)'))
})

afterAll(async () => {
  stripeCaido.mockRestore()
  if (venueIds.length) {
    await prisma.payment.deleteMany({ where: { venueId: { in: venueIds } } })
    await prisma.order.deleteMany({ where: { venueId: { in: venueIds } } })
    await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
  }
  if (organizationIds.length) await prisma.organization.deleteMany({ where: { id: { in: organizationIds } } })
})

describe('los quince negocios', () => {
  type Sembrado = Caso & { organizationId: string; venueId: string }
  const sembrados: Sembrado[] = []
  const nombresDe = (rows: Array<{ id: string }>) =>
    rows.flatMap(row => sembrados.find(s => s.organizationId === row.id)?.nombre ?? []).sort()
  const los = (cual: (s: Sembrado) => boolean) =>
    sembrados
      .filter(cual)
      .map(s => s.nombre)
      .sort()
  /** Tiene la marca, con su foto o todavía sin ella (04). */
  const marcado = (s: Sembrado) => !s.sinFila || s.nombre.startsWith('04')

  beforeAll(async () => {
    for (const caso of QUINCE) {
      const organizationId = await org(`q${caso.nombre}`)
      const venueId = await sucursal(organizationId, { city: `Ciudad ${CLAVE}` })
      await caso.sembrar(venueId)
      sembrados.push({ ...caso, organizationId, venueId })
    }
  })

  it('¿es cliente?: la regla de hoy o su foto; con las altas sale además quien tiene la marca, aunque le falte su foto, y nunca como Gratis', async () => {
    const sinAltas = await pagina({ q: `${CLAVE} q`, altas: undefined })
    expect(nombresDe(sinAltas.rows)).toEqual(los(s => s.esperado.cliente))
    expect(sinAltas.total).toBe(sinAltas.rows.length)

    const conAltas = await pagina({ q: `${CLAVE} q` })
    expect(nombresDe(conAltas.rows)).toEqual(los(s => s.esperado.cliente || marcado(s)))
    expect(conAltas.total).toBe(conAltas.rows.length)
    const sinFoto = sembrados.find(s => s.nombre.startsWith('04'))!
    expect(conAltas.rows.find(row => row.id === sinFoto.organizationId)?.plan.nivel).toBe('POR_CONFIRMAR')
  })

  describe('una vez que todos son clientes (ya vendieron)', () => {
    beforeAll(async () => {
      for (const s of sembrados) await vender(s.venueId)
    })

    it('la celda: nivel, condición, nombre, pago vencido e ingreso', async () => {
      const { rows } = await pagina({ q: `${CLAVE} q` })
      const porId = new Map(rows.map(row => [row.id, row]))
      for (const { nombre, organizationId, esperado } of sembrados) {
        const row = porId.get(organizationId)!
        expect({ nombre, plan: viaja(row.plan) }).toEqual({ nombre, plan: planDe(esperado) })
        expect({ nombre, ingreso: viaja(row.ingreso) }).toEqual({
          nombre,
          ingreso: {
            codigo: esperado.mensualidad ? 'MENSUALIDAD' : 'NINGUNO',
            mensualidad: esperado.mensualidad,
            ...(esperado.mensualidadNombre ? { mensualidadNombre: esperado.mensualidadNombre } : {}),
            ...(esperado.ingresoPorConfirmar ? { porConfirmar: true } : {}),
            transacciones30d: null,
            otraMoneda: null,
            pista: 'SOLO_EFECTIVO',
          },
        })
      }
    })

    it('🔴 el filtro y su total: cada nivel trae a los suyos, y «Sin ingreso» sólo a quien se sabe que no deja nada', async () => {
      for (const nivel of ['FREE', 'PRO', 'PREMIUM', 'OTRO', 'POR_CONFIRMAR'] as const) {
        const { rows, total } = await pagina({ q: `${CLAVE} q`, nivel })
        expect({ nivel, rows: nombresDe(rows) }).toEqual({ nivel, rows: los(s => s.esperado.nivel === nivel) })
        expect({ nivel, total }).toEqual({ nivel, total: rows.length })
      }
      const porIngreso = {
        MENSUALIDAD: los(s => s.esperado.mensualidad !== null),
        NINGUNO: los(s => s.esperado.mensualidad === null && !s.esperado.ingresoPorConfirmar),
        SOLO_EFECTIVO: los(() => true), // todos vendieron en efectivo: la oportunidad no mira el plan
      }
      for (const ingreso of ['MENSUALIDAD', 'NINGUNO', 'SOLO_EFECTIVO'] as const) {
        const { rows, total } = await pagina({ q: `${CLAVE} q`, ingreso })
        expect({ ingreso, rows: nombresDe(rows) }).toEqual({ ingreso, rows: porIngreso[ingreso] })
        expect({ ingreso, total }).toEqual({ ingreso, total: rows.length })
      }
    })

    it('🔴 las campañas: cada uno entra sólo al público de su plan, y a Gratis nunca quien usa, pagó o se le cobra uno nuevo', async () => {
      // El público lee el reloj: con el de la siembra, la foto de 14:59 está vigente y la de 15:00 no. Sólo se simula `Date`.
      jest.useFakeTimers({
        now: NOW,
        doNotFake: [
          'hrtime',
          'nextTick',
          'performance',
          'queueMicrotask',
          'setImmediate',
          'clearImmediate',
          'setInterval',
          'clearInterval',
          'setTimeout',
          'clearTimeout',
        ],
      })
      try {
        const negocios = await prisma.venue.findMany({
          where: { id: { in: sembrados.map(s => s.venueId) } },
          select: { id: true, name: true },
        })
        const casoDe = new Map(negocios.map(v => [v.name, sembrados.find(s => s.venueId === v.id)!.nombre]))
        const publicoDe = async (planes: Array<'GRATIS' | 'PRO' | 'PREMIUM'>) => {
          const nombres: Array<string | undefined> = []
          await recorrerAudiencia({ segmentos: [{ tipo: 'CLIENTES', ciudades: [`Ciudad ${CLAVE}`], planes }] }, async lote => {
            nombres.push(...lote.map(d => casoDe.get(d.vars.negocio!)))
          })
          return nombres.sort()
        }
        for (const plan of ['GRATIS', 'PRO', 'PREMIUM'] as const)
          expect({ plan, negocios: await publicoDe([plan]) }).toEqual({ plan, negocios: los(s => s.esperado.publico.includes(plan)) })
        expect(await publicoDe(['GRATIS', 'PREMIUM'])).toEqual(
          los(s => s.esperado.publico.includes('GRATIS') || s.esperado.publico.includes('PREMIUM')),
        )
      } finally {
        jest.useRealTimers()
      }
    })

    it('🔴 la ficha dice lo mismo que la celda; sin contratos nuevos, es la de hoy (sin campos de más)', async () => {
      const { rows } = await pagina({ q: `${CLAVE} q` })
      for (const s of sembrados) {
        const { nombre, organizationId, venueId, esperado } = s
        const ficha = viaja(await getClientLive(acceso, organizationId, NOW))
        const celda = viaja(rows.find(row => row.id === organizationId)!)
        expect({ nombre, plan: ficha.plan }).toEqual({ nombre, plan: marcado(s) ? celda.plan : undefined })
        expect({ nombre, ingreso: ficha.ingreso }).toEqual({ nombre, ingreso: celda.ingreso })
        // Cada sucursal: lo de siempre, y con contratos nuevos también lo suyo.
        const [suya] = ficha.venues
        expect(suya.id).toBe(venueId)
        expect({ nombre, llaves: Object.keys(suya.plan).sort() }).toEqual({
          nombre,
          llaves: [
            'tier',
            'origen',
            'estado',
            ...(marcado(s) ? ['nivel', 'condicion', ...(esperado.nombre ? ['nombre'] : [])] : []),
          ].sort(),
        })
        if (marcado(s)) expect(suya.plan).toMatchObject({ nivel: esperado.nivel, condicion: esperado.condicion })
      }
    })
  })
})

it('Gratis exige las tres cosas en su fila: ni usa uno nuevo, ni lo ha pagado, ni se le va a cobrar', async () => {
  const city = `Tres ${CLAVE}`
  const con = async (foto: Partial<Foto>) => {
    const venueId = await sucursal(await org('tres'), { city })
    await conFoto(venueId, foto)
    await vender(venueId)
    return venueId
  }
  const libre = await con({})
  await con(usa('OTRO', 'Básico', 'CORTESIA'))
  await con({ yaPago: true })
  await con(cobro('OTRO', 'Básico', 57_884, { cobroTipo: 'APUNTE' }))

  const negocios: unknown[] = []
  await recorrerAudiencia({ segmentos: [{ tipo: 'CLIENTES', ciudades: [city], planes: ['GRATIS'] }] }, async lote => {
    negocios.push(...lote.map(d => d.vars.negocio))
  })
  expect(negocios).toEqual([(await prisma.venue.findUniqueOrThrow({ where: { id: libre }, select: { name: true } })).name])
})

describe('más de 20 sucursales', () => {
  /** 21 sucursales de una organización, de la más vieja a la más nueva. */
  async function veintiuna(nombre: string, foto: (i: number) => Partial<Foto>) {
    const organizationId = await org(nombre)
    const ids: string[] = []
    for (let i = 0; i < 21; i++) {
      const id = await sucursal(organizationId, { createdAt: hace(DIA - i * MINUTO) })
      await conFoto(id, foto(i))
      ids.push(id)
    }
    return { organizationId, ultima: ids[20] }
  }
  const celdaDe = async (organizationId: string, filters: ClientFilters = {}) => {
    const { rows } = await pagina(filters)
    return viaja(rows.find(row => row.id === organizationId))
  }

  it('🔴 veinte con el contrato terminado y sólo la última en Premium: filtro, fila y ficha dicen Premium con su condición', async () => {
    const { organizationId, ultima } = await veintiuna('terminados', i => (i === 20 ? usa('PREMIUM', 'Premium', 'CORTESIA') : NADA))
    const celda = await celdaDe(organizationId, { nivel: 'PREMIUM' })
    expect(celda!.plan).toEqual({
      nivel: 'PREMIUM',
      condicion: 'CORTESIA',
      nombre: 'Premium',
      campana: null,
      campanaAceptada: null,
      pagoVencido: false,
      variaPorSucursal: true,
      sucursalesLeidas: 20,
      sucursalesTotales: 21,
    })
    const ficha = viaja(await getClientLive(acceso, organizationId, NOW))
    expect(ficha.plan).toEqual(celda!.plan)
    // Y la sucursal que lo decide es una de las veinte que enseña.
    expect(ficha.venues).toHaveLength(20)
    expect(ficha.venues.find((v: { id: string }) => v.id === ultima)?.plan).toMatchObject({ nivel: 'PREMIUM', condicion: 'CORTESIA' })
    expect(ficha.sucursales).toBe(21)
  })

  it('manda el nivel, aunque las otras veinte paguen', async () => {
    const { organizationId } = await veintiuna('nivel', i => (i === 20 ? usa('PREMIUM', 'Premium', 'CORTESIA') : PRO_PAGADO))
    expect((await celdaDe(organizationId))!.plan).toMatchObject({ nivel: 'PREMIUM', condicion: 'CORTESIA' })
  })

  it('mismo nivel: decide la que paga; luego, la condición de la fila', async () => {
    const paga = await veintiuna('paga', i => usa('PRO', 'Pro', i === 20 ? 'PAGADO' : 'CORTESIA'))
    expect((await celdaDe(paga.organizationId))!.plan).toMatchObject({ nivel: 'PRO', condicion: 'PAGADO' })
    const prueba = await veintiuna('prueba', i => usa('PRO', 'Pro', i === 20 ? 'PRUEBA_CON_TARJETA' : 'CORTESIA'))
    expect((await celdaDe(prueba.organizationId))!.plan).toMatchObject({ nivel: 'PRO', condicion: 'PRUEBA_CON_TARJETA' })
    // La que paga puede ser clásica: su fila no trae condición, y aun así va antes que las cortesías.
    const clasica = await veintiuna('clasica', i => (i === 20 ? NADA : usa('PRO', 'Pro', 'CORTESIA')))
    await clasico(clasica.ultima, 'PRO', { stripeSubscriptionId: `sub_${clasica.ultima}` })
    expect((await celdaDe(clasica.organizationId))!.plan).toMatchObject({ nivel: 'PRO', condicion: 'PAGADO' })
  })

  it('el pago vencido y la mensualidad se preguntan sobre TODAS, también la que no se leyó', async () => {
    const { organizationId } = await veintiuna('vencida', i =>
      i === 20
        ? { ...usa('OTRO', 'Básico', 'POR_RENOVAR'), yaPago: true, ...cobro('OTRO', 'Básico', 57_884, { cobroEstado: 'FALLO' }) }
        : PRO_PAGADO,
    )
    expect((await celdaDe(organizationId))!.plan).toMatchObject({ nivel: 'PRO', condicion: 'PAGADO', pagoVencido: true })
    const cobrada = await veintiuna('cobrada', i =>
      i === 20 ? { yaPago: true, ...cobro('OTRO', 'Básico', 57_884) } : usa('PRO', 'Pro', 'CORTESIA'),
    )
    expect((await celdaDe(cobrada.organizationId))!.ingreso).toMatchObject({ mensualidad: 'OTRO', mensualidadNombre: 'Básico' })
  })
})

it('🔴 una tienda en cortesía Pro y otra por confirmar: su nivel es Pro y aun así no se afirma «Sin ingreso»', async () => {
  const organizationId = await org('cortesia')
  await clasico(await sucursal(organizationId), 'PRO')
  const otra = await sucursal(organizationId)
  await marcar(otra)
  /** Lo que dice la lista, que la ficha dice igual, y si sale al filtrar por «Sin ingreso». */
  const ver = async () => {
    const { plan, ingreso } = viaja((await pagina()).rows.find(r => r.id === organizationId)!)
    expect(viaja(await getClientLive(acceso, organizationId, NOW)).ingreso).toEqual(ingreso)
    const { rows, total } = await pagina({ q: `${CLAVE} cortesia`, ingreso: 'NINGUNO' })
    expect(total).toBe(rows.length)
    return { nivel: plan.nivel, ingreso, enSinIngreso: total === 1 }
  }
  const NINGUNO = { codigo: 'NINGUNO', mensualidad: null, transacciones30d: null, otraMoneda: null, pista: null }

  expect(await ver()).toEqual({ nivel: 'PRO', ingreso: { ...NINGUNO, porConfirmar: true }, enSinIngreso: false })
  // En cuanto se lee y no hay nada que cobrarle, sí se afirma. Una demo no cuenta, aunque tenga la marca.
  await conFoto(otra, NADA)
  await prisma.venue.update({
    where: { id: await sucursal(organizationId) },
    data: { conContratosNuevos: true, demoExpiresAt: dentroDe(DIA) },
  })
  expect(await ver()).toEqual({ nivel: 'PRO', ingreso: NINGUNO, enSinIngreso: true })
  // Y si ya deja algo, se dice eso, aunque su foto vuelva a vencer.
  await prisma.fotoDelPlan.update({ where: { venueId: otra }, data: { leidaEn: hace(16 * MINUTO) } })
  await vender(otra)
  await prisma.payment.updateMany({ where: { venueId: otra }, data: { method: 'CREDIT_CARD', source: 'TPV' } })
  expect(await ver()).toEqual({ nivel: 'PRO', ingreso: { ...NINGUNO, codigo: 'TRANSACCIONES' }, enSinIngreso: false })
})

it('dos planes del mismo nivel: varía entre sucursales y la mensualidad es la de mayor importe', async () => {
  const organizationId = await org('dos')
  await conFoto(await sucursal(organizationId, { createdAt: hace(2 * DIA) }), PRO_PAGADO)
  const grande = { ...usa('PRO', 'Pro Plus', 'PAGADO'), yaPago: true, ...cobro('PRO', 'Pro Plus', 104_284) }
  await conFoto(await sucursal(organizationId, { createdAt: hace(DIA) }), grande)
  const row = viaja((await pagina()).rows.find(r => r.id === organizationId)!)
  expect(row.plan).toMatchObject({ nivel: 'PRO', condicion: 'PAGADO', nombre: 'Pro', variaPorSucursal: true })
  expect(row.ingreso).toMatchObject({ codigo: 'MENSUALIDAD', mensualidad: 'PRO', mensualidadNombre: 'Pro Plus' })
})

it('el mayor importe se compara por mes: un anual cuenta entre 12', async () => {
  const organizationId = await org('anual')
  await conFoto(await sucursal(organizationId), { ...usa('PRO', 'Pro Plus', 'PAGADO'), yaPago: true, ...cobro('PRO', 'Pro Plus', 104_284) })
  const { venueId } = await conFoto(await sucursal(organizationId), {
    ...usa('PRO', 'Pro', 'PAGADO'),
    yaPago: true,
    ...cobro('PRO', 'Pro', 694_840, { cobroIntervalo: 'YEARLY' }),
  })
  const nombre = async () => (await pagina()).rows.find(r => r.id === organizationId)!.ingreso.mensualidadNombre
  expect(await nombre()).toBe('Pro Plus')
  // Y un anual que al mes sí es mayor, gana.
  await prisma.fotoDelPlan.update({ where: { venueId }, data: { cobroCents: 12 * 104_285 } })
  expect(await nombre()).toBe('Pro')
})

it('el nombre de la mensualidad es el del nivel que se dice: un Básico nuevo no bautiza un Premium clásico', async () => {
  const organizationId = await org('mezcla')
  await clasico(await sucursal(organizationId), 'PREMIUM', { stripeSubscriptionId: `sub_${CLAVE}_mezcla` })
  await conFoto(await sucursal(organizationId), { ...usa('OTRO', 'Básico', 'PAGADO'), yaPago: true, ...cobro('OTRO', 'Básico', 57_884) })
  const row = viaja((await pagina()).rows.find(r => r.id === organizationId)!)
  expect(row.plan).toMatchObject({ nivel: 'PREMIUM', condicion: 'PAGADO', variaPorSucursal: true })
  expect(row.ingreso.mensualidad).toBe('PREMIUM')
  expect(row.ingreso).not.toHaveProperty('mensualidadNombre')
})

it('🔴 la mensualidad de SQL es `esMensualidad`, con cada tipo y estado de cobro', async () => {
  const organizationId = await org('paridad')
  const { venueId } = await conFoto(await sucursal(organizationId), PRO_PAGADO)
  const vistos: boolean[] = []
  for (const cobroTipo of ['SUSCRIPCION', 'APUNTE'] as const) {
    for (const cobroEstado of ['AL_DIA', 'COBRANDO', 'FALLO', 'REVISAR'] as const) {
      await prisma.fotoDelPlan.update({ where: { venueId }, data: { cobroTipo, cobroEstado } })
      const [row] = await prisma.$queryRaw<Array<{ mensualidad: string | null }>>(ingresoDeOrganizacionSql(organizationId, NOW, false))
      const esperada = esMensualidad({ tipo: cobroTipo, estado: cobroEstado })
      expect({ cobroTipo, cobroEstado, mensualidad: row.mensualidad }).toEqual({
        cobroTipo,
        cobroEstado,
        mensualidad: esperada ? 'PRO' : null,
      })
      vistos.push(esperada)
    }
  }
  expect(new Set(vistos)).toEqual(new Set([true, false]))
})
