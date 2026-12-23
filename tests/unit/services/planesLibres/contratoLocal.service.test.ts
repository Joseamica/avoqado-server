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
jest.mock('@/services/depositos/depositos.service', () => ({
  ...jest.requireActual('@/services/depositos/depositos.service'),
  bajarLoAplicado: jest.fn(),
}))
// Ola 6 (Codex b1d r6 #3): el aviso del día tiene sus propias pruebas; aquí sólo importa que cada escritor lo registre en SU transacción.
jest.mock('@/services/planesLibres/avisosDelPlan.service', () => ({ registrarAvisoDelDia: jest.fn() }))

import { planQueManda } from '@/services/planesLibres/planQueManda'
import { FREE_TIER_SEAT_CAP, topeDeUsuarios } from '@/services/access/seatCap.service'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { ConflictError } from '@/errors/AppError'
import { bajarLoAplicado } from '@/services/depositos/depositos.service'
import { registrarAvisoDelDia } from '@/services/planesLibres/avisosDelPlan.service'
import {
  ajustarEquipoEn,
  crearContratoLocal,
  errorDeSeleccion,
  exigirQueNingunPrepagoLaTraiga,
  finDeLasConcesiones,
  marcarSeleccionUsada,
  moverFinDelContratoLocal,
  seleccionPorAplicar,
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
/** El aviso confirmado de cada PREPAGO (por `contratoId`), con su depósito: C6-2 (r11 #5, r12 #4). */
let avisos: Record<string, Fila>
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
  avisos = {}
  ;(prismaMock as Fila).intentoDePago = {
    findUnique: jest.fn(async ({ where }: Fila) => avisos[where.contratoId] ?? null),
  }
  ;(planQueManda as jest.Mock).mockReset()
  ganador({ fuente: 'NINGUNO', baseTier: 'FREE', featureCodes: null, seatCap: null })
  ;(topeDeUsuarios as jest.Mock).mockReset()

  prismaMock.contratoLocal.create.mockImplementation((async ({ data }: Fila) => {
    const fila = {
      id: `clocal${++n}`,
      revision: 1,
      endedAt: null,
      prorrogaDe: null,
      clientKey: null,
      creadoPorId: null,
      keepStaffVenueIds: [],
      seleccionUsadaEn: null,
      ...data,
    }
    contratos.push(fila)
    return { ...fila }
  }) as never)
  prismaMock.contratoLocal.findUnique.mockImplementation((async ({ where }: Fila) => {
    const fila = contratos.find(c => c.id === where.id)
    return fila ? { ...fila } : null
  }) as never)
  prismaMock.contratoLocal.findFirst.mockImplementation((async ({ where }: Fila) => {
    const { id, ...resto } = where
    const fila = contratos.find(c => cumple(c, resto) && (!id || (id.not ? c.id !== id.not : c.id === id)))
    return fila ? { ...fila } : null
  }) as never)
  prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as never)
  prismaMock.feature.findUnique.mockImplementation(
    (async ({ where }: Fila) => ({ INVENTORY_TRACKING: { name: 'Inventario' } })[where.code as string] ?? null) as never,
  )
  prismaMock.capabilityGrant.findFirst.mockImplementation((async ({ where, orderBy }: Fila) => {
    const { localContract, ...resto } = where
    const filas = concesiones
      .filter(g => cumple(g, resto))
      .map((g): Fila => ({ ...g, localContract: contratos.find(c => c.id === g.localContractId) }))
      .filter(g => g.localContract && cumple(g.localContract, localContract))
      .sort((a, b) => (orderBy?.startsAt === 'asc' ? a.startsAt - b.startsAt : 0))
    return filas[0] ?? null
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
    expect(await errorDeSeleccion(keep, 3, validos, 'duena')).toBeNull()
    expect(await errorDeSeleccion(keep, 2, validos, 'duena')).toMatch(/2 usuarios/)
    expect(await errorDeSeleccion(['a', 'b'], 3, validos, 'duena')).toMatch(/propietario/)
    expect(await errorDeSeleccion(['duena', 'otro'], 3, validos, 'duena')).toMatch(/no pertenece/)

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

  it('marca al negocio con conContratosNuevos en la MISMA escritura de su tier; terminarlo no la quita (D8 parada 6)', async () => {
    const c = await crearContratoLocal(tx, nuevo())
    expect(prismaMock.venue.update).toHaveBeenCalledTimes(1)
    expect(prismaMock.venue.update.mock.calls[0][0]).toMatchObject({ where: { id: V }, data: { conContratosNuevos: true } })
    prismaMock.venue.update.mockClear()
    await terminarContratoLocal(tx, c.id, DIC_1)
    for (const [a] of prismaMock.venue.update.mock.calls) expect(a.data).not.toHaveProperty('conContratosNuevos')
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

  it('el inicio: uno que ya empezó nace procesado (se sincroniza al crearlo); uno futuro queda pendiente para el barrido (Codex b1d r4 #3)', async () => {
    const antes = Date.now()
    await crearContratoLocal(tx, nuevo())
    expect(contratos[0].inicioProcesadoEn.getTime()).toBeGreaterThanOrEqual(antes)
    expect(contratos[0].inicioProcesadoEn.getTime()).toBeLessThanOrEqual(Date.now())
    const manana = new Date(Date.now() + DIA)
    await crearContratoLocal(tx, nuevo({ tipo: 'PREPAGO', startsAt: manana, endsAt: new Date(manana.getTime() + 30 * DIA) }))
    expect(contratos[1].inicioProcesadoEn).toBeNull()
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

  it('con `sinTier` (el barrido, que sincroniza una vez por negocio) no escribe el tier; sin él, sí', async () => {
    const ahora = new Date()
    const a = await crearContratoLocal(tx, nuevo({ startsAt: new Date(ahora.getTime() - DIA), endsAt: new Date(ahora.getTime() + DIA) }))
    const b = await crearContratoLocal(
      tx,
      nuevo({ startsAt: new Date(ahora.getTime() + 2 * DIA), endsAt: new Date(ahora.getTime() + 9 * DIA) }),
    )
    prismaMock.venue.update.mockClear()
    await terminarContratoLocal(tx, a.id, ahora, null, { sinTier: true })
    expect(contratos[0].endedAt).toEqual(ahora)
    expect(prismaMock.venue.update).not.toHaveBeenCalled()
    await terminarContratoLocal(tx, b.id, ahora)
    expect(prismaMock.venue.update).toHaveBeenCalledTimes(1)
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

  const conciliado = (intento: Date) => ({
    conciliadoEn: D('2027-01-01T06:00:00.000Z'),
    conciliacionCursor: 'x|cus/in',
    conciliacionIntentadaEn: intento,
  })

  it('(Codex C r6) acortar un PREPAGO ya conciliado lo regresa a la conciliación: conciliadoEn y cursor en blanco en la misma escritura del CAS; la hora del último intento se queda', async () => {
    const intento = D('2027-01-02T06:00:00.000Z')
    const c = await crearContratoLocal(tx, nuevo({ tipo: 'PREPAGO', planId: 'PRO_2' }))
    Object.assign(contratos[0], conciliado(intento))
    prismaMock.contratoLocal.updateMany.mockClear()
    await moverFinDelContratoLocal(tx, c.id, DIC_15, 1)
    expect(contratos[0]).toMatchObject({
      endsAt: DIC_15,
      conciliadoEn: null,
      conciliacionCursor: null,
      conciliacionIntentadaEn: intento,
      revision: 2,
    })
    expect(prismaMock.contratoLocal.updateMany).toHaveBeenCalledTimes(1)
  })

  it('(Codex C r7 #3) el mismo fin no escribe nada: ni revisión, ni conciliación, ni concesiones, ni bitácora; devuelve el contrato tal cual', async () => {
    const intento = D('2027-01-02T06:00:00.000Z')
    const c = await crearContratoLocal(tx, nuevo({ tipo: 'PREPAGO', planId: 'PRO_2' }))
    Object.assign(contratos[0], conciliado(intento))
    const concesionesAntes = concesiones.map(g => ({ ...g }))
    prismaMock.contratoLocal.updateMany.mockClear()
    prismaMock.capabilityGrant.updateMany.mockClear()
    prismaMock.activityLog.create.mockClear()
    const r = await moverFinDelContratoLocal(tx, c.id, new Date(DIC_31.getTime()), 1, 'staff_admin')
    expect(r).toMatchObject({ revision: 1, endsAt: DIC_31, ...conciliado(intento) })
    expect(contratos[0]).toMatchObject({ revision: 1, endsAt: DIC_31, ...conciliado(intento) })
    expect(concesiones).toEqual(concesionesAntes)
    expect(prismaMock.contratoLocal.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.capabilityGrant.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })

  it('(Codex C r7 #3, regresión) con el mismo fin, una revisión vieja sigue dando 409 CONTRATO_CAMBIO y uno terminado 409 CONTRATO_TERMINADO', async () => {
    const c = await crearContratoLocal(tx, nuevo())
    await expect(moverFinDelContratoLocal(tx, c.id, DIC_31, 0)).rejects.toMatchObject({ statusCode: 409, code: 'CONTRATO_CAMBIO' })
    contratos[0].endedAt = new Date()
    await expect(moverFinDelContratoLocal(tx, c.id, DIC_31, 1)).rejects.toMatchObject({ statusCode: 409, code: 'CONTRATO_TERMINADO' })
  })

  it('(Codex C r6) acortarlo en o antes de su inicio (lo termina) también lo regresa a la conciliación', async () => {
    const intento = D('2027-01-02T06:00:00.000Z')
    const futuro = new Date(Date.now() + 10 * DIA)
    const c = await crearContratoLocal(
      tx,
      nuevo({ tipo: 'PREPAGO', planId: 'PRO_2', startsAt: futuro, endsAt: new Date(futuro.getTime() + 30 * DIA) }),
    )
    Object.assign(contratos[0], conciliado(intento))
    const r = await moverFinDelContratoLocal(tx, c.id, futuro, 1)
    expect(r.endedAt).toBeInstanceOf(Date)
    expect(contratos[0]).toMatchObject({ conciliadoEn: null, conciliacionCursor: null, conciliacionIntentadaEn: intento, revision: 2 })
  })

  it('(Codex C r6) una PRUEBA o una CORTESIA conservan sus campos de conciliación al acortarse o alargarse', async () => {
    for (const tipo of ['PRUEBA', 'CORTESIA'] as const) {
      for (const fin of [DIC_15, new Date(DIC_31.getTime() + 7 * DIA)]) {
        contratos.length = 0
        const c = await crearContratoLocal(tx, nuevo({ tipo }))
        const marcas = conciliado(D('2027-01-02T06:00:00.000Z'))
        Object.assign(contratos[0], marcas)
        await moverFinDelContratoLocal(tx, c.id, fin, 1)
        expect(contratos[0]).toMatchObject({ ...marcas, endsAt: fin, revision: 2 })
      }
    }
  })
})

describe('ola 6 (Codex b1d r6 #3): cada escritor del contrato registra el aviso del día en SU transacción, con el reloj de su tier', () => {
  const aviso = registrarAvisoDelDia as jest.Mock
  /** El reloj con que el escritor recalculó el plan (el `ahora` que le pasó a `planQueManda`). */
  const relojDelTier = () => (planQueManda as jest.Mock).mock.calls.at(-1)[1]
  const despuesDelTier = () =>
    expect(aviso.mock.invocationCallOrder.at(-1)).toBeGreaterThan(prismaMock.venue.update.mock.invocationCallOrder.at(-1) as number)

  it('crear: después de escribir el tier, con el mismo reloj y la misma transacción', async () => {
    await crearContratoLocal(tx, nuevo())
    expect(aviso).toHaveBeenCalledTimes(1)
    expect(aviso).toHaveBeenCalledWith(V, relojDelTier(), tx)
    despuesDelTier()
  })

  it('terminar: igual; con `sinTier` (el barrido, que registra lo suyo) no', async () => {
    const ahora = new Date()
    const a = await crearContratoLocal(tx, nuevo({ startsAt: new Date(ahora.getTime() - DIA), endsAt: new Date(ahora.getTime() + DIA) }))
    const b = await crearContratoLocal(
      tx,
      nuevo({ tipo: 'CORTESIA', startsAt: new Date(ahora.getTime() - DIA), endsAt: new Date(ahora.getTime() + DIA) }),
    )
    aviso.mockClear()
    await terminarContratoLocal(tx, a.id, ahora, null, { sinTier: true })
    expect(aviso).not.toHaveBeenCalled()
    await terminarContratoLocal(tx, b.id, ahora)
    expect(aviso).toHaveBeenCalledTimes(1)
    expect(aviso).toHaveBeenCalledWith(V, relojDelTier(), tx)
    despuesDelTier()
  })

  it('mover el fin: igual; el mismo fin no escribe ni registra; en o antes del inicio, una vez (al terminarlo)', async () => {
    const c = await crearContratoLocal(tx, nuevo())
    aviso.mockClear()
    await moverFinDelContratoLocal(tx, c.id, new Date(DIC_31.getTime() + DIA), 1)
    expect(aviso).toHaveBeenCalledTimes(1)
    expect(aviso).toHaveBeenCalledWith(V, relojDelTier(), tx)
    despuesDelTier()

    aviso.mockClear()
    await moverFinDelContratoLocal(tx, c.id, new Date(DIC_31.getTime() + DIA), 2)
    expect(aviso).not.toHaveBeenCalled()

    await moverFinDelContratoLocal(tx, c.id, DIC_1, 2)
    expect(contratos[0].endedAt).toBeInstanceOf(Date)
    expect(aviso).toHaveBeenCalledTimes(1)
    expect(aviso).toHaveBeenCalledWith(V, relojDelTier(), tx)
  })

  it('si el registro falla, el escritor falla (la transacción de quien llama no se confirma)', async () => {
    aviso.mockRejectedValueOnce(new Error('sin aviso'))
    await expect(crearContratoLocal(tx, nuevo())).rejects.toThrow('sin aviso')
  })
})

describe('sincronizarTierDelNegocio: el tier del ganador, nunca el máximo', () => {
  it('cuando el ganador es LOCAL y su reparto no trae una función de REPARTO_V1.PRO → GRATIS', async () => {
    const sinUna = REPARTO_V1.PRO.slice(1)
    ganador({ fuente: 'LOCAL', baseTier: 'PRO', featureCodes: sinUna, seatCap: null })
    await sincronizarTierDelNegocio(tx, V, DIC_15)
    expect(planTier).toBe('GRATIS')
    // Ola 12: estricto por omisión (sin opciones; nunca `degradar`).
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

describe('C1: los días vendidos no se pisan (r10 #4, exigirDiasLibres en el escritor)', () => {
  const ABR_1 = D('2027-04-01T06:00:00.000Z')
  const MAY_1 = D('2027-05-01T06:00:00.000Z')
  const JUN_1 = D('2027-06-01T06:00:00.000Z')

  it('alargar la prueba de abril sobre un mayo vendido: 409 DIAS_YA_VENDIDOS «Ya hay un periodo pagado desde el 1-may», sin tocar nada; hasta el 1-may exacto, pasa', async () => {
    await crearContratoLocal(tx, nuevo({ tipo: 'PREPAGO', planId: 'PRO_2', startsAt: MAY_1, endsAt: JUN_1 }))
    const prueba = await crearContratoLocal(tx, nuevo({ startsAt: D('2027-03-15T06:00:00.000Z'), endsAt: ABR_1 }))
    const antes = JSON.stringify([contratos, concesiones])
    await expect(moverFinDelContratoLocal(tx, prueba.id, D('2027-05-03T06:00:00.000Z'), 1)).rejects.toMatchObject({
      statusCode: 409,
      code: 'DIAS_YA_VENDIDOS',
      message: 'Ya hay un periodo pagado desde el 1-may',
    })
    expect(JSON.stringify([contratos, concesiones])).toBe(antes)
    await expect(moverFinDelContratoLocal(tx, prueba.id, MAY_1, 1)).resolves.toMatchObject({ endsAt: MAY_1, revision: 2 })
  })

  it('(revisión C1 a) alargar sobre un mayo vendido con una revisión vieja: 409 CONTRATO_CAMBIO (recarga), no DIAS_YA_VENDIDOS; ya terminado: CONTRATO_TERMINADO; sin tocar nada', async () => {
    await crearContratoLocal(tx, nuevo({ tipo: 'PREPAGO', planId: 'PRO_2', startsAt: MAY_1, endsAt: JUN_1 }))
    const prueba = await crearContratoLocal(tx, nuevo({ startsAt: D('2027-03-15T06:00:00.000Z'), endsAt: D('2027-03-20T06:00:00.000Z') }))
    await moverFinDelContratoLocal(tx, prueba.id, ABR_1, 1)
    const antes = JSON.stringify([contratos, concesiones])
    await expect(moverFinDelContratoLocal(tx, prueba.id, D('2027-05-03T06:00:00.000Z'), 1)).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONTRATO_CAMBIO',
    })
    expect(JSON.stringify([contratos, concesiones])).toBe(antes)
    contratos.find(c => c.id === prueba.id)!.endedAt = D('2027-03-25T06:00:00.000Z')
    await expect(moverFinDelContratoLocal(tx, prueba.id, D('2027-05-03T06:00:00.000Z'), 2)).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONTRATO_TERMINADO',
    })
    // Al día y vivo, los días vendidos siguen frenando.
    contratos.find(c => c.id === prueba.id)!.endedAt = null
    await expect(moverFinDelContratoLocal(tx, prueba.id, D('2027-05-03T06:00:00.000Z'), 2)).rejects.toMatchObject({
      code: 'DIAS_YA_VENDIDOS',
    })
  })

  it('crear un PREPAGO que se encima con otro: 409; tocarse en el límite pasa; una CORTESIA o una PRORROGA encima, sí (no se revisan)', async () => {
    await crearContratoLocal(tx, nuevo({ tipo: 'PREPAGO', planId: 'PRO_2', startsAt: MAY_1, endsAt: JUN_1 }))
    await expect(
      crearContratoLocal(
        tx,
        nuevo({ tipo: 'PREPAGO', planId: 'PRO_2', startsAt: D('2027-05-20T06:00:00.000Z'), endsAt: D('2027-06-20T06:00:00.000Z') }),
      ),
    ).rejects.toMatchObject({ code: 'DIAS_YA_VENDIDOS' })
    expect(contratos).toHaveLength(1)
    await crearContratoLocal(tx, nuevo({ tipo: 'PREPAGO', planId: 'PRO_2', startsAt: JUN_1, endsAt: D('2027-07-01T06:00:00.000Z') }))
    await crearContratoLocal(tx, nuevo({ tipo: 'CORTESIA', startsAt: MAY_1, endsAt: JUN_1 }))
    await crearContratoLocal(
      tx,
      nuevo({ tipo: 'PRORROGA', prorrogaDe: 'chybrid000000000000000001', startsAt: MAY_1, endsAt: D('2027-05-02T06:00:00.000Z') }),
    )
    expect(contratos).toHaveLength(4)
  })

  it('(Codex C r5) un PREPAGO no se alarga (409 PREPAGO_NO_SE_ALARGA, sin revisar días ni escribir); acortar nunca revisa; uno terminado no cuenta', async () => {
    const p = await crearContratoLocal(tx, nuevo({ tipo: 'PREPAGO', planId: 'PRO_2', startsAt: MAY_1, endsAt: JUN_1 }))
    const antes = JSON.stringify([contratos, concesiones])
    prismaMock.contratoLocal.findFirst.mockClear()
    prismaMock.contratoLocal.updateMany.mockClear()
    await expect(moverFinDelContratoLocal(tx, p.id, D('2027-06-10T06:00:00.000Z'), 1)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PREPAGO_NO_SE_ALARGA',
      message: 'Un plan pagado no se alarga: para dar días de más, da una cortesía.',
    })
    expect(JSON.stringify([contratos, concesiones])).toBe(antes)
    expect(prismaMock.contratoLocal.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.contratoLocal.updateMany).not.toHaveBeenCalled()
    await moverFinDelContratoLocal(tx, p.id, D('2027-05-25T06:00:00.000Z'), 1)
    expect(prismaMock.contratoLocal.findFirst).not.toHaveBeenCalled()
    contratos[0].endedAt = new Date()
    await expect(crearContratoLocal(tx, nuevo({ tipo: 'PREPAGO', planId: 'PRO_2', startsAt: MAY_1, endsAt: JUN_1 }))).resolves.toBeDefined()
  })

  it('regresión: sin prepagos, crear y mover dan lo mismo que en B', async () => {
    const c = await crearContratoLocal(tx, nuevo())
    await expect(moverFinDelContratoLocal(tx, c.id, new Date(DIC_31.getTime() + 7 * DIA), 1)).resolves.toMatchObject({ revision: 2 })
    expect(prismaMock.contratoLocal.create.mock.calls[0][0].data).not.toHaveProperty('keepStaffVenueIds')
  })
})

describe('C1: exigirQueNingunPrepagoLaTraiga (r14 #1, Astra 3)', () => {
  const AHORA = D('2027-04-20T18:00:00.000Z')
  const MAY_1 = D('2027-05-01T06:00:00.000Z')
  const JUN_1 = D('2027-06-01T06:00:00.000Z')
  const pro = (o: Partial<NuevoContratoLocal> = {}) =>
    nuevo({ tipo: 'PREPAGO', planId: 'PRO_2', featureCodes: ['INVENTORY_TRACKING', 'RESERVATIONS'], startsAt: MAY_1, endsAt: JUN_1, ...o })

  it('un prepago que empieza el 1-may y trae Inventario: 409 PLAN_ABSORBE_SUELTA «Ya pagaste un plan que empieza el 1-may y trae Inventario»', async () => {
    await crearContratoLocal(tx, pro())
    await expect(exigirQueNingunPrepagoLaTraiga(tx, V, ['INVENTORY_TRACKING'], AHORA)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLAN_ABSORBE_SUELTA',
      message: 'Ya pagaste un plan que empieza el 1-may y trae Inventario',
    })
  })

  it('uno que ya empezó: «Ya pagaste un plan que trae Inventario hasta el 1-jun»', async () => {
    await crearContratoLocal(tx, pro({ startsAt: D('2027-04-01T06:00:00.000Z') }))
    await expect(exigirQueNingunPrepagoLaTraiga(tx, V, ['INVENTORY_TRACKING'], AHORA)).rejects.toMatchObject({
      message: 'Ya pagaste un plan que trae Inventario hasta el 1-jun',
    })
  })

  it('uno que termina a más de seis meses dice su año: «hasta el 1-jun-2036»', async () => {
    await crearContratoLocal(tx, pro({ startsAt: D('2027-04-01T06:00:00.000Z'), endsAt: D('2036-06-01T06:00:00.000Z') }))
    await expect(exigirQueNingunPrepagoLaTraiga(tx, V, ['INVENTORY_TRACKING'], AHORA)).rejects.toMatchObject({
      message: 'Ya pagaste un plan que trae Inventario hasta el 1-jun-2036',
    })
  })

  it('pasa: una función que el prepago no trae, una cortesía futura, un prepago terminado o ya vencido, una concesión revocada, ninguna función', async () => {
    await crearContratoLocal(tx, nuevo({ tipo: 'CORTESIA', featureCodes: ['INVENTORY_TRACKING'], startsAt: MAY_1, endsAt: JUN_1 }))
    const terminado = await crearContratoLocal(tx, pro())
    contratos.find(c => c.id === terminado.id)!.endedAt = AHORA
    await crearContratoLocal(tx, pro({ startsAt: D('2027-03-01T06:00:00.000Z'), endsAt: D('2027-04-01T06:00:00.000Z') }))
    const revocado = await crearContratoLocal(tx, pro({ startsAt: D('2027-07-01T06:00:00.000Z'), endsAt: D('2027-08-01T06:00:00.000Z') }))
    concesiones.filter(g => g.localContractId === revocado.id).forEach(g => (g.revokedAt = AHORA))
    await expect(exigirQueNingunPrepagoLaTraiga(tx, V, ['PROMOTIONS'], AHORA)).resolves.toBeUndefined()
    await expect(exigirQueNingunPrepagoLaTraiga(tx, V, ['INVENTORY_TRACKING'], AHORA)).resolves.toBeUndefined()
    prismaMock.capabilityGrant.findFirst.mockClear()
    await expect(exigirQueNingunPrepagoLaTraiga(tx, V, [], AHORA)).resolves.toBeUndefined()
    expect(prismaMock.capabilityGrant.findFirst).not.toHaveBeenCalled()
  })
})

describe('C1: la selección del contrato que manda se aplica una vez (r7 #10, r9 #6)', () => {
  const manda = (o: Fila = {}) => ({ fuente: 'LOCAL', contratoId: null, ...o }) as never

  it('LOCAL con selección sin usar → la devuelve; usada, vacía, de otra fuente o sin contrato → null, sin leer planQueManda', async () => {
    const c = await crearContratoLocal(tx, nuevo({ tipo: 'PREPAGO', keepStaffVenueIds: ['sv_cajera'] }))
    expect(prismaMock.contratoLocal.create.mock.calls[0][0].data.keepStaffVenueIds).toEqual(['sv_cajera'])
    const sinSeleccion = await crearContratoLocal(tx, nuevo({ tipo: 'CORTESIA' }))
    ;(planQueManda as jest.Mock).mockClear()
    expect(await seleccionPorAplicar(tx, V, manda({ contratoId: c.id }))).toEqual({
      fuente: 'LOCAL',
      contratoId: c.id,
      keep: ['sv_cajera'],
    })
    expect(await seleccionPorAplicar(tx, V, manda({ fuente: 'HIBRIDO', contratoId: c.id }))).toBeNull()
    expect(await seleccionPorAplicar(tx, V, undefined)).toBeNull()
    expect(await seleccionPorAplicar(tx, V, manda())).toBeNull()
    await marcarSeleccionUsada(tx, { fuente: 'LOCAL', contratoId: c.id, keep: ['sv_cajera'] }, DIC_15)
    expect(contratos[0].seleccionUsadaEn).toEqual(DIC_15)
    expect(await seleccionPorAplicar(tx, V, manda({ contratoId: c.id }))).toBeNull()
    // Marcarla otra vez no mueve la primera fecha.
    await marcarSeleccionUsada(tx, { fuente: 'LOCAL', contratoId: c.id, keep: ['sv_cajera'] }, DIC_31)
    expect(contratos[0].seleccionUsadaEn).toEqual(DIC_15)
    expect(contratos.find(x => x.id === sinSeleccion.id)!.keepStaffVenueIds).toEqual([])
    expect(await seleccionPorAplicar(tx, V, manda({ contratoId: sinSeleccion.id }))).toBeNull()
    expect(planQueManda).not.toHaveBeenCalled()
  })

  it('(ola r10, D) sólo un contrato del negocio: el de otro negocio no da selección, LOCAL ni HÍBRIDO', async () => {
    const OTRO = 'cvenue000000000000000000b'
    const c = await crearContratoLocal(tx, nuevo({ tipo: 'PREPAGO', keepStaffVenueIds: ['sv_cajera'] }))
    expect(await seleccionPorAplicar(tx, OTRO, manda({ contratoId: c.id }))).toBeNull()
    expect(await seleccionPorAplicar(tx, V, manda({ contratoId: c.id }))).toEqual({
      fuente: 'LOCAL',
      contratoId: c.id,
      keep: ['sv_cajera'],
    })

    const compra = { purchaseId: 'ccompra', purchase: { quote: { input: { keepStaffVenueIds: ['sv_ana'] } } } }
    prismaMock.hybridContract.findFirst.mockImplementation((async ({ where }: Fila) =>
      where.id === 'chibrido' && where.venueId === V ? compra : null) as never)
    prismaMock.hybridBillingOperation.findUnique.mockResolvedValue(null)
    const hibrido = manda({ fuente: 'HIBRIDO', contratoId: 'chibrido' })
    expect(await seleccionPorAplicar(tx, OTRO, hibrido)).toBeNull()
    expect(await seleccionPorAplicar(tx, V, hibrido)).toEqual({ fuente: 'HIBRIDO', purchaseId: 'ccompra', keep: ['sv_ana'] })
  })
})

describe('C6-2: acortar un PREPAGO pagado regresa a pendiente lo de los días que quita (r11 #5, r12 #4, Fallo #3)', () => {
  const MAY_1 = D('2027-05-01T06:00:00.000Z')
  const MAY_15 = D('2027-05-15T06:00:00.000Z')
  const JUN_1 = D('2027-06-01T06:00:00.000Z')
  const deposito = (o: Fila = {}) => ({ id: 'cdeposito0000000000000001', destino: 'PLAN', aplicadoCents: 50000, ...o })
  async function mayoPagado(aviso: Fila = {}) {
    const p = await crearContratoLocal(tx, nuevo({ tipo: 'PREPAGO', planId: 'PRO_2', startsAt: MAY_1, endsAt: JUN_1 }))
    avisos[p.id] = { motivo: 'NUEVO', cotizacion: { cambio: null }, deposito: deposito(), ...aviso }
    return p
  }
  beforeEach(() => (bajarLoAplicado as jest.Mock).mockReset().mockResolvedValue({}))

  it('mayo ($500) al 15 de mayo: baja 27,419 centavos (17 de 31 días, hacia abajo) después del CAS del contrato, con quién y cuándo', async () => {
    const p = await mayoPagado()
    await expect(moverFinDelContratoLocal(tx, p.id, MAY_15, 1, 'staff_admin')).resolves.toMatchObject({ endsAt: MAY_15, revision: 2 })
    expect(bajarLoAplicado).toHaveBeenCalledWith(tx, 'cdeposito0000000000000001', {
      bajaCents: 27419,
      staffId: 'staff_admin',
      instante: expect.any(Date),
    })
    expect((bajarLoAplicado as jest.Mock).mock.invocationCallOrder[0]).toBeGreaterThan(
      prismaMock.contratoLocal.updateMany.mock.invocationCallOrder.at(-1)!,
    )
  })

  it('un fin en o antes del inicio lo baja todo; lo ya acortado se reparte sobre lo que queda', async () => {
    const p = await mayoPagado()
    await moverFinDelContratoLocal(tx, p.id, MAY_1, 1, 'staff_admin')
    expect((bajarLoAplicado as jest.Mock).mock.calls[0][2]).toMatchObject({ bajaCents: 50000 })

    const q = await crearContratoLocal(tx, nuevo({ tipo: 'PREPAGO', planId: 'PRO_2', startsAt: MAY_1, endsAt: MAY_15 }))
    avisos[q.id] = { motivo: 'NUEVO', cotizacion: { cambio: null }, deposito: deposito({ aplicadoCents: 22581 }) }
    await moverFinDelContratoLocal(tx, q.id, D('2027-05-10T06:00:00.000Z'), 1, 'staff_admin')
    expect((bajarLoAplicado as jest.Mock).mock.calls[1][2]).toMatchObject({ bajaCents: 8064 }) // 22,581 × 5 / 14
  })

  it('(r12 #4) un PREPAGO nacido de un CAMBIO con crédito: 409 PREPAGO_CON_CREDITO sin tocar el contrato ni el depósito', async () => {
    const p = await mayoPagado({ motivo: 'CAMBIO', cotizacion: { cambio: { creditoCents: 40000 } } })
    const antes = JSON.stringify(contratos)
    await expect(moverFinDelContratoLocal(tx, p.id, MAY_15, 1, 'staff_admin')).rejects.toMatchObject({
      statusCode: 409,
      code: 'PREPAGO_CON_CREDITO',
      message: 'Este periodo se pagó en parte con el crédito de otro plan: no se puede acortar',
    })
    expect(JSON.stringify(contratos)).toBe(antes)
    expect(bajarLoAplicado).not.toHaveBeenCalled()
  })

  it('un CAMBIO sin crédito sí se acorta', async () => {
    const p = await mayoPagado({ motivo: 'CAMBIO', cotizacion: { cambio: { creditoCents: 0 } } })
    await moverFinDelContratoLocal(tx, p.id, MAY_15, 1, 'staff_admin')
    expect(bajarLoAplicado).toHaveBeenCalledTimes(1)
  })

  it('el 409 de bajarLoAplicado (sobrante tomado o resuelto) sale tal cual: la transacción no cambia el contrato', async () => {
    const p = await mayoPagado()
    ;(bajarLoAplicado as jest.Mock).mockRejectedValueOnce(
      new ConflictError(
        'El sobrante de este pago ya se está devolviendo o ya se resolvió: no se puede acortar',
        'PAGO_CON_SOBRANTE_EN_CURSO',
      ),
    )
    await expect(moverFinDelContratoLocal(tx, p.id, MAY_15, 1, 'staff_admin')).rejects.toMatchObject({ code: 'PAGO_CON_SOBRANTE_EN_CURSO' })
  })

  it('sin depósito PLAN (una prueba, una cortesía, un PREPAGO sin aviso o con su depósito en otro destino): como hoy; alargar un PREPAGO pagado se niega antes de leer su depósito', async () => {
    const prueba = await crearContratoLocal(tx, nuevo({ startsAt: MAY_1, endsAt: JUN_1 }))
    await moverFinDelContratoLocal(tx, prueba.id, MAY_15, 1)
    const cortesia = await crearContratoLocal(tx, nuevo({ tipo: 'CORTESIA', startsAt: MAY_1, endsAt: JUN_1 }))
    await moverFinDelContratoLocal(tx, cortesia.id, MAY_15, 1)
    expect((prismaMock as Fila).intentoDePago.findUnique).not.toHaveBeenCalled()

    const sinAviso = await crearContratoLocal(
      tx,
      nuevo({ tipo: 'PREPAGO', planId: 'PRO_2', startsAt: JUN_1, endsAt: D('2027-07-01T06:00:00.000Z') }),
    )
    await moverFinDelContratoLocal(tx, sinAviso.id, D('2027-06-20T06:00:00.000Z'), 1)
    const otro = await crearContratoLocal(
      tx,
      nuevo({ tipo: 'PREPAGO', planId: 'PRO_2', startsAt: D('2027-08-01T06:00:00.000Z'), endsAt: D('2027-09-01T06:00:00.000Z') }),
    )
    avisos[otro.id] = { motivo: 'NUEVO', cotizacion: { cambio: null }, deposito: deposito({ destino: 'DEVOLUCION' }) }
    await moverFinDelContratoLocal(tx, otro.id, D('2027-08-15T06:00:00.000Z'), 1)
    expect(bajarLoAplicado).not.toHaveBeenCalled()

    avisos[otro.id].deposito = deposito()
    ;(prismaMock as Fila).intentoDePago.findUnique.mockClear()
    await expect(moverFinDelContratoLocal(tx, otro.id, D('2027-08-20T06:00:00.000Z'), 2)).rejects.toMatchObject({
      code: 'PREPAGO_NO_SE_ALARGA',
    })
    expect((prismaMock as Fila).intentoDePago.findUnique).not.toHaveBeenCalled()
    expect(bajarLoAplicado).not.toHaveBeenCalled()
  })
})
