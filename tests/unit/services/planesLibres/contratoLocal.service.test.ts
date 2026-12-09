/**
 * Planes libres, B3: el único escritor de los contratos locales y de sus concesiones, y «quién se queda» con el tope que se
 * acaba de releer. Una base de juguete en memoria (contratos, concesiones, equipo) detrás del `prismaMock` global; `planQueManda`
 * y `topeDeUsuarios` se fijan por prueba (son de B2 y del lector del tope, con sus propias pruebas).
 */
import { StaffRole } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  planQueManda: jest.fn(),
}))
jest.mock('@/services/access/seatCap.service', () => ({
  ...jest.requireActual('@/services/access/seatCap.service'),
  topeDeUsuarios: jest.fn(),
}))

import { planQueManda } from '@/services/planesLibres/planQueManda'
import { FREE_TIER_SEAT_CAP, topeDeUsuarios } from '@/services/access/seatCap.service'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import {
  ajustarEquipoEn,
  crearContratoLocal,
  errorDeSeleccion,
  finDeLasConcesiones,
  moverFinDelContratoLocal,
  restaurarLugares,
  sincronizarTierDelNegocio,
  terminarContratoLocal,
  type NuevoContratoLocal,
} from '@/services/planesLibres/contratoLocal.service'

const tx = prismaMock as never
const V = 'cvenue000000000000000000a'
const HORA = 3_600_000
const DIA = 24 * HORA
const D = (iso: string) => new Date(iso)
const DIC_1 = D('2026-12-01T06:00:00.000Z')
const DIC_15 = D('2026-12-15T06:00:00.000Z')
const DIC_31 = D('2026-12-31T06:00:00.000Z')

type Fila = Record<string, any>
let contratos: Fila[]
let concesiones: Fila[]
let equipo: Fila[]
let planTier: string | null
let n = 0

/** Lo que usan las escrituras de B3: igualdad, `in`/`notIn`/`not` y los comparadores de fecha. */
function cumple(fila: Fila, where: Fila = {}): boolean {
  return Object.entries(where).every(([k, c]) => {
    if (c && typeof c === 'object' && !(c instanceof Date)) {
      if ('in' in c && !c.in.includes(fila[k])) return false
      if ('notIn' in c && c.notIn.includes(fila[k])) return false
      if ('not' in c && fila[k] === c.not) return false
      if ('lt' in c && !(fila[k] < c.lt)) return false
      if ('lte' in c && !(fila[k] <= c.lte)) return false
      if ('gt' in c && !(fila[k] > c.gt)) return false
      if ('gte' in c && !(fila[k] >= c.gte)) return false
      return true
    }
    return fila[k] === c
  })
}
function aplicar(fila: Fila, data: Fila) {
  for (const [k, v] of Object.entries(data)) fila[k] = v && typeof v === 'object' && 'increment' in v ? fila[k] + v.increment : v
}

const seat = (id: string, role: StaffRole, lastLoginAt: string | null) => ({
  id,
  staffId: `staff_${id}`,
  venueId: V,
  role,
  active: true,
  deactivatedBySeatCap: false,
  endDate: null as Date | null,
  staff: { firstName: id, lastName: 'X', email: `${id}@x.mx`, lastLoginAt: lastLoginAt ? D(lastLoginAt) : null },
})

const ganador = (o: Fila) => (planQueManda as jest.Mock).mockResolvedValue({ contratoId: null, tipo: null, ...o })

beforeEach(() => {
  contratos = []
  concesiones = []
  equipo = []
  planTier = null
  ;(planQueManda as jest.Mock).mockReset()
  ganador({ fuente: 'NINGUNO', baseTier: 'FREE', featureCodes: null, seatCap: null })
  ;(topeDeUsuarios as jest.Mock).mockReset()

  prismaMock.contratoLocal.create.mockImplementation((async ({ data }: Fila) => {
    const fila = { id: `clocal${++n}`, revision: 1, endedAt: null, prorrogaDe: null, clientKey: null, creadoPorId: null, ...data }
    contratos.push(fila)
    return { ...fila }
  }) as never)
  prismaMock.contratoLocal.findUnique.mockImplementation((async ({ where }: Fila) => {
    const fila = contratos.find(c => c.id === where.id)
    return fila ? { ...fila } : null
  }) as never)
  prismaMock.contratoLocal.updateMany.mockImplementation((async ({ where, data }: Fila) => {
    const filas = contratos.filter(c => cumple(c, where))
    filas.forEach(c => aplicar(c, data))
    return { count: filas.length }
  }) as never)
  prismaMock.capabilityGrant.createMany.mockImplementation((async ({ data }: Fila) => {
    for (const g of data) concesiones.push({ revokedAt: null, ...g })
    return { count: data.length }
  }) as never)
  prismaMock.capabilityGrant.updateMany.mockImplementation((async ({ where, data }: Fila) => {
    const filas = concesiones.filter(g => cumple(g, where))
    filas.forEach(g => aplicar(g, data))
    return { count: filas.length }
  }) as never)
  prismaMock.venue.update.mockImplementation((async ({ data }: Fila) => {
    if ('planTier' in data) planTier = data.planTier
    return {}
  }) as never)
  prismaMock.activityLog.create.mockResolvedValue({} as never)
  prismaMock.$queryRaw.mockResolvedValue([] as never)

  prismaMock.staffVenue.findMany.mockImplementation((async (a: Fila) => {
    const filas = equipo.filter(s => cumple(s, a.where))
    const orden = a.orderBy?.[0]?.endDate === 'desc' ? [...filas].sort((x, y) => y.endDate - x.endDate) : filas
    return orden.slice(0, a.take ?? Infinity)
  }) as never)
  prismaMock.staffVenue.count.mockImplementation((async (a: Fila) => equipo.filter(s => cumple(s, a.where)).length) as never)
  prismaMock.staffVenue.updateMany.mockImplementation((async ({ where, data }: Fila) => {
    const filas = equipo.filter(s => cumple(s, where))
    filas.forEach(s => aplicar(s, data))
    return { count: filas.length }
  }) as never)
  prismaMock.staffVenue.updateManyAndReturn.mockImplementation((async ({ where, data }: Fila) => {
    const filas = equipo.filter(s => cumple(s, where))
    filas.forEach(s => aplicar(s, data))
    return filas.map(s => ({ id: s.id }))
  }) as never)
  prismaMock.invitation.count.mockResolvedValue(0 as never)
  prismaMock.invitation.findMany.mockResolvedValue([] as never)
  prismaMock.invitation.updateMany.mockResolvedValue({ count: 0 } as never)
})

const nuevo = (o: Partial<NuevoContratoLocal> = {}): NuevoContratoLocal => ({
  venueId: V,
  tipo: 'PRUEBA',
  planId: 'BASICO_2',
  ofertaNumero: 2,
  featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS', 'ADVANCED_REPORTS', 'TABLE_SERVICE'],
  seatCap: 3,
  startsAt: DIC_1,
  endsAt: DIC_31,
  ...o,
})
const activos = () =>
  equipo
    .filter(s => s.active)
    .map(s => s.id)
    .sort()

describe('ajustarEquipoEn: «quién se queda» con el tope que le pasan', () => {
  it('tope 3 con 5 activos: la dueña y los 2 más recientes; nunca lee la selección pendiente de otro cambio', async () => {
    equipo = [
      seat('duena', StaffRole.OWNER, null),
      seat('a', StaffRole.MANAGER, '2026-12-01T12:00:00Z'),
      seat('b', StaffRole.WAITER, '2026-12-10T12:00:00Z'),
      seat('c', StaffRole.WAITER, null),
      seat('d', StaffRole.CASHIER, '2026-12-12T12:00:00Z'),
    ]
    // La baja de Pro de otro día guardó «se quedan la dueña y c»: no es la de este cambio.
    prismaMock.venue.findUnique.mockResolvedValue({ pendingSeatReconciliation: { keepStaffVenueIds: ['duena', 'c'] } } as never)

    expect(await ajustarEquipoEn(tx, V, { cap: 3 })).toBe(2)
    expect(activos()).toEqual(['b', 'd', 'duena'])
    expect(equipo.filter(s => s.deactivatedBySeatCap).map(s => s.id)).toEqual(['a', 'c'])
    expect(prismaMock.venue.findUnique).not.toHaveBeenCalled()
    expect(prismaMock.venue.update).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: 'SEAT_CAP_ENFORCED', data: expect.objectContaining({ cap: 3 }) }),
    })
  })

  it('una selección de 3 para un destino de 3 pasa aunque Gratis sea de 2', async () => {
    equipo = [
      seat('duena', StaffRole.OWNER, null),
      seat('a', StaffRole.MANAGER, null),
      seat('b', StaffRole.WAITER, '2026-12-10T12:00:00Z'),
      seat('c', StaffRole.WAITER, '2026-12-12T12:00:00Z'),
    ]
    const keep = ['duena', 'a', 'b']
    const validos = new Set(equipo.map(s => s.id))
    expect(FREE_TIER_SEAT_CAP).toBe(2)
    expect(errorDeSeleccion(keep, 3, validos, 'duena')).toBeNull()
    expect(errorDeSeleccion(keep, 2, validos, 'duena')).toMatch(/2 usuarios/)
    expect(errorDeSeleccion(['a', 'b'], 3, validos, 'duena')).toMatch(/propietario/)
    expect(errorDeSeleccion(['duena', 'otro'], 3, validos, 'duena')).toMatch(/no pertenece/)

    expect(await ajustarEquipoEn(tx, V, { cap: 3, keepStaffVenueIds: keep })).toBe(1)
    expect(activos()).toEqual(['a', 'b', 'duena'])
  })

  it('sin tope (null) no toca a nadie', async () => {
    equipo = [seat('duena', StaffRole.OWNER, null), seat('a', StaffRole.WAITER, null), seat('b', StaffRole.WAITER, null)]
    expect(await ajustarEquipoEn(tx, V, { cap: null })).toBe(0)
    expect(prismaMock.staffVenue.findMany).not.toHaveBeenCalled()
    expect(activos()).toHaveLength(3)
  })
})

describe('restaurarLugares: relee el tope bajo los candados', () => {
  const apagado = (id: string, fin: string) => ({
    ...seat(id, StaffRole.WAITER, null),
    active: false,
    deactivatedBySeatCap: true,
    endDate: D(fin),
  })

  it('ilimitado → regresa a todos los que apagó el tope (con auditoría)', async () => {
    equipo = [seat('duena', StaffRole.OWNER, null), apagado('a', '2026-12-01'), apagado('b', '2026-12-02'), apagado('c', '2026-12-03')]
    ;(topeDeUsuarios as jest.Mock).mockResolvedValue(null)
    expect(await restaurarLugares(V)).toBe(3)
    expect(activos()).toEqual(['a', 'b', 'c', 'duena'])
  })

  it('si otro cambio ya lo bajó a 3 antes de que corra → sólo hasta 3 (los apagados más recientes primero)', async () => {
    equipo = [seat('duena', StaffRole.OWNER, null), apagado('a', '2026-12-01'), apagado('b', '2026-12-02'), apagado('c', '2026-12-03')]
    // Quien la llamó creía «ilimitado»; el tope que manda ahora es 3: lo relee ella.
    ;(topeDeUsuarios as jest.Mock).mockResolvedValue(3)
    expect(await restaurarLugares(V)).toBe(2)
    expect(activos()).toEqual(['b', 'c', 'duena'])
  })

  it('con tope: invitaciones pendientes FOR UPDATE → lockSeatCap → releer el tope, todo en su transacción', async () => {
    ;(topeDeUsuarios as jest.Mock).mockResolvedValue(3)
    await restaurarLugares(V)
    const sql = prismaMock.$queryRaw.mock.calls.map((c: unknown[]) => (c[0] as unknown as string[]).join('?'))
    expect(sql[0]).toContain('"Invitation"')
    expect(sql[0]).toContain('FOR UPDATE')
    expect(sql[1]).toContain('pg_advisory_xact_lock')
    // Ola 3 F2: la primera lectura es sin candados (decide el camino); la que manda es la de después de los candados, con la tx.
    const tope = topeDeUsuarios as jest.Mock
    expect(prismaMock.$queryRaw.mock.invocationCallOrder[1]).toBeLessThan(tope.mock.invocationCallOrder[1])
    expect(tope.mock.calls[1][2]).toBe(prismaMock) // con la transacción, no con la conexión global
  })

  it('ola 3 F2: ilimitado leído sin candados → la sentencia de develop, sin transacción ni candados', async () => {
    equipo = [seat('duena', StaffRole.OWNER, null), apagado('a', '2026-12-01')]
    ;(topeDeUsuarios as jest.Mock).mockResolvedValue(null)
    expect(await restaurarLugares(V)).toBe(1)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
  })
})

describe('crearContratoLocal', () => {
  it('PRUEBA con 4 funciones: 4 concesiones locales que duran su periodo + 3 días; BASICO_2 → Venue.planTier GRATIS', async () => {
    ganador({ fuente: 'LOCAL', baseTier: 'FREE', featureCodes: nuevo().featureCodes, seatCap: 3 })
    const c = await crearContratoLocal(tx, nuevo())

    expect(concesiones).toHaveLength(4)
    for (const g of concesiones) {
      expect(g).toMatchObject({ venueId: V, sourceId: `local:${c.id}`, localContractId: c.id, startsAt: DIC_1 })
      expect(g.endsAt.toISOString()).toBe('2027-01-03T06:00:00.000Z')
      expect(g.contractId).toBeUndefined()
      expect(g.paymentPeriodId).toBeUndefined()
    }
    expect(finDeLasConcesiones(c).toISOString()).toBe('2027-01-03T06:00:00.000Z')
    expect(planTier).toBe('GRATIS')
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ venueId: V, action: 'PLAN_LOCAL_CREADO', entity: 'ContratoLocal', entityId: c.id }),
    })
  })

  it('una PRORROGA de 2 h: sus concesiones terminan a las 2 h exactas (sin gracia)', async () => {
    const fin = new Date(DIC_15.getTime() + 2 * HORA)
    const c = await crearContratoLocal(
      tx,
      nuevo({ tipo: 'PRORROGA', prorrogaDe: 'chybrid000000000000000001', startsAt: DIC_15, endsAt: fin }),
    )
    expect(concesiones.every(g => g.endsAt.getTime() === fin.getTime())).toBe(true)
    expect(finDeLasConcesiones(c).getTime()).toBe(fin.getTime())
  })

  it('PRORROGA sin prorrogaDe → error; otro tipo con prorrogaDe → error; nada se escribe', async () => {
    await expect(crearContratoLocal(tx, nuevo({ tipo: 'PRORROGA' }))).rejects.toMatchObject({ statusCode: 400 })
    await expect(crearContratoLocal(tx, nuevo({ tipo: 'PREPAGO', prorrogaDe: 'x' }))).rejects.toMatchObject({ statusCode: 400 })
    expect(contratos).toHaveLength(0)
    expect(concesiones).toHaveLength(0)
  })
})

describe('terminarContratoLocal', () => {
  // `cuando` nunca es futuro (M-b): es el ahora de quien llama, así que estas pruebas fechan el contrato alrededor de hoy.
  it('a mitad: recorta sus concesiones a `cuando` (queda el historial), el contrato queda con endedAt y la auditoría lleva quién', async () => {
    const ahora = new Date()
    const c = await crearContratoLocal(
      tx,
      nuevo({ startsAt: new Date(ahora.getTime() - 7 * DIA), endsAt: new Date(ahora.getTime() + 20 * DIA) }),
    )
    await terminarContratoLocal(tx, c.id, ahora, 'staff_admin')
    expect(contratos[0].endedAt).toEqual(ahora)
    expect(concesiones.every(g => g.endsAt.getTime() === ahora.getTime() && g.revokedAt === null)).toBe(true)
    expect(prismaMock.activityLog.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({ action: 'PLAN_LOCAL_TERMINADO', entityId: c.id, staffId: 'staff_admin' }),
    })
  })

  it('sin `porId`, la auditoría queda sin actor', async () => {
    const ahora = new Date()
    const c = await crearContratoLocal(tx, nuevo({ startsAt: new Date(ahora.getTime() - DIA), endsAt: new Date(ahora.getTime() + DIA) }))
    await terminarContratoLocal(tx, c.id, ahora)
    expect(prismaMock.activityLog.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({ action: 'PLAN_LOCAL_TERMINADO', staffId: null }),
    })
  })

  it.each([
    ['antes de que empiece', DIA],
    ['justo en su startsAt', 0],
  ])('un prepago que aún no empieza, terminado %s: revoca sus concesiones (no las recorta)', async (_, falta) => {
    const ahora = new Date()
    const inicio = new Date(ahora.getTime() + falta)
    const c = await crearContratoLocal(tx, nuevo({ tipo: 'PREPAGO', startsAt: inicio, endsAt: new Date(inicio.getTime() + 30 * DIA) }))
    await terminarContratoLocal(tx, c.id, ahora)
    expect(contratos[0].endedAt).toEqual(ahora)
    for (const g of concesiones) {
      expect(g.revokedAt).toEqual(ahora)
      expect(g.endsAt.getTime()).toBeGreaterThan(g.startsAt.getTime()) // el CHECK endsAt > startsAt sigue en pie
    }
  })
})

describe('moverFinDelContratoLocal', () => {
  it('mueve el fin con CAS: sube la revisión y las concesiones siguen al fin + 3 días', async () => {
    const c = await crearContratoLocal(tx, nuevo())
    const nuevoFin = new Date(DIC_31.getTime() + 7 * DIA)
    const movido = await moverFinDelContratoLocal(tx, c.id, nuevoFin, 1)
    expect(movido).toMatchObject({ revision: 2, endsAt: nuevoFin })
    expect(concesiones.every(g => g.endsAt.toISOString() === '2027-01-10T06:00:00.000Z')).toBe(true)
    expect(prismaMock.activityLog.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({ action: 'PLAN_LOCAL_FIN_MOVIDO', staffId: null }),
    })
  })

  it('con `porId`, la auditoría de mover lleva quién lo movió', async () => {
    const c = await crearContratoLocal(tx, nuevo())
    await moverFinDelContratoLocal(tx, c.id, new Date(DIC_31.getTime() + DIA), 1, 'staff_admin')
    expect(prismaMock.activityLog.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({ action: 'PLAN_LOCAL_FIN_MOVIDO', staffId: 'staff_admin' }),
    })
  })

  it('con una revisión vieja → 409 CONTRATO_CAMBIO y no toca nada', async () => {
    const c = await crearContratoLocal(tx, nuevo())
    await moverFinDelContratoLocal(tx, c.id, new Date(DIC_31.getTime() + DIA), 1)
    await expect(moverFinDelContratoLocal(tx, c.id, new Date(DIC_31.getTime() + 9 * DIA), 1)).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONTRATO_CAMBIO',
    })
    expect(contratos[0].endsAt).toEqual(new Date(DIC_31.getTime() + DIA))
  })

  it('un contrato terminado es terminal: 409 CONTRATO_TERMINADO y sus concesiones siguen recortadas', async () => {
    const ahora = new Date()
    const c = await crearContratoLocal(
      tx,
      nuevo({ startsAt: new Date(ahora.getTime() - 7 * DIA), endsAt: new Date(ahora.getTime() + 20 * DIA) }),
    )
    await terminarContratoLocal(tx, c.id, ahora)
    await expect(moverFinDelContratoLocal(tx, c.id, new Date(DIC_31.getTime() + 30 * DIA), 1)).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONTRATO_TERMINADO',
    })
    expect(concesiones.every(g => g.endsAt.getTime() === ahora.getTime())).toBe(true)
  })

  it('mover el fin en o antes del inicio lo termina en vez de moverlo', async () => {
    const futuro = new Date(Date.now() + 10 * DIA)
    const c = await crearContratoLocal(tx, nuevo({ tipo: 'PREPAGO', startsAt: futuro, endsAt: new Date(futuro.getTime() + 30 * DIA) }))
    const r = await moverFinDelContratoLocal(tx, c.id, futuro, 1, 'staff_admin')
    expect(r.endedAt).toBeInstanceOf(Date)
    // El cierre interno también lleva quién (M-a).
    expect(prismaMock.activityLog.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({ action: 'PLAN_LOCAL_TERMINADO', staffId: 'staff_admin' }),
    })
    expect(r.endsAt).toEqual(new Date(futuro.getTime() + 30 * DIA)) // no se movió: el CHECK endsAt > startsAt lo rechazaría
    expect(concesiones.every(g => g.revokedAt instanceof Date)).toBe(true) // aún no empezaba: se revocan
  })
})

describe('sincronizarTierDelNegocio: el tier del ganador, nunca el máximo', () => {
  it('cuando el ganador es LOCAL y su reparto no trae una función de REPARTO_V1.PRO → GRATIS', async () => {
    const sinUna = REPARTO_V1.PRO.slice(1)
    ganador({ fuente: 'LOCAL', baseTier: 'PRO', featureCodes: sinUna, seatCap: null })
    await sincronizarTierDelNegocio(tx, V, DIC_15)
    expect(planTier).toBe('GRATIS')
    expect(planQueManda).toHaveBeenCalledWith(V, DIC_15, prismaMock)
  })

  // El caso real (revisión de B3): con una fila clásica PLAN_PRO vigente gana el clásico (planQueManda, B2), así que la
  // cortesía PRO no la baja: PRO.
  it('fila clásica PLAN_PRO vigente + cortesía local PRO → gana el clásico → PRO', async () => {
    ganador({ fuente: 'CLASICO', baseTier: 'PRO', featureCodes: null, seatCap: null })
    await crearContratoLocal(tx, nuevo({ tipo: 'CORTESIA', planId: 'PRO', featureCodes: [...REPARTO_V1.PRO], seatCap: null }))
    expect(planTier).toBe('PRO')
  })

  it('un híbrido v2 con todo Premium → PREMIUM', async () => {
    ganador({ fuente: 'HIBRIDO', baseTier: 'PREMIUM', featureCodes: [...REPARTO_V1.PREMIUM], seatCap: null })
    await sincronizarTierDelNegocio(tx, V, DIC_15)
    expect(planTier).toBe('PREMIUM')
  })

  it.each([
    ['CLASICO', 'PRO', 'PRO'],
    ['CLASICO', 'PREMIUM', 'PREMIUM'],
    ['NINGUNO', 'FREE', 'GRATIS'],
  ])('con %s (%s) escribe el tier clásico de hoy, nunca lee las funciones (son null)', async (fuente, baseTier, esperado) => {
    ganador({ fuente, baseTier, featureCodes: null, seatCap: null })
    await sincronizarTierDelNegocio(tx, V, DIC_15)
    expect(planTier).toBe(esperado)
  })
})
