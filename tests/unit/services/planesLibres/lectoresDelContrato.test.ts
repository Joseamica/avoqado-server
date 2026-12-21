/**
 * Planes libres B4: el tope de usuarios, `/plan-tier` (`getVenuePlanInfo`) y «Tu plan» (`getPlanState`) leen el contrato que
 * manda. Aquí `contratosNuevosQueMandan` se simula (su decisión se prueba en planQueManda.test.ts y en la integración): sólo
 * importa qué hace cada lector con un ganador LOCAL o HIBRIDO, y que sin ganador contesta exactamente igual que antes.
 */
import { prismaMock } from '@tests/__helpers__/setup'

const mockNuevos = jest.fn()
jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  contratosNuevosQueMandan: (...a: unknown[]) => mockNuevos(...a),
}))
jest.mock('@/services/stripe.service')

import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import {
  assertCanAddSeatsBulk,
  FREE_TIER_SEAT_CAP,
  getVenueSeatCap,
  SEAT_CAP_REACHED_CODE,
  topeDeUsuarios,
} from '@/services/access/seatCap.service'
import { getVenuePlanInfo } from '@/services/access/basePlan.service'
import { getPlanState } from '@/services/dashboard/planState.service'
import { conElPlanDeLaV2 } from '@/services/billing/planOfferV2'
import { definicionV2DePrueba } from '@tests/__helpers__/planOfferFixtures'
import type { PlanQueManda } from '@/services/planesLibres/planQueManda'

const V = 'cvenue000000000000000000a'
const DIC_31 = new Date('2026-12-31T06:00:00.000Z')
const ENE_3 = new Date('2027-01-03T06:00:00.000Z')

const ganador = (o: Partial<PlanQueManda> = {}): PlanQueManda =>
  ({
    fuente: 'LOCAL',
    tipo: 'PRUEBA',
    contratoId: 'clocal00000000000000prueba',
    planId: 'BASICO_2',
    planName: 'Básico',
    rango: 1,
    baseTier: null,
    featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'],
    seatCap: 3,
    finDeCobertura: DIC_31,
    finDeGracia: ENE_3,
    ...o,
  }) as PlanQueManda
const noExento = { id: V, seatCapExempt: false, organization: { seatCapExempt: false }, status: 'ACTIVE' }
// D8 paradas 6 «A» y 10 (a): los lectores compartidos sólo piden el ganador si el negocio dice `conContratosNuevos`.
const conGanador = (p: PlanQueManda | null) => {
  mockNuevos.mockImplementation(async (ids: string[]) => new Map(p ? ids.filter(id => id === V).map(id => [id, p]) : []))
  prismaMock.venue.findUnique.mockResolvedValue({ ...noExento, conContratosNuevos: !!p } as never)
  prismaMock.venue.findMany.mockResolvedValue([{ ...noExento, conContratosNuevos: !!p }] as never)
}

beforeEach(() => {
  mockNuevos.mockReset()
  conGanador(null)
  prismaMock.venueFeature.findMany.mockResolvedValue([])
  prismaMock.hybridContract.findMany.mockResolvedValue([])
  prismaMock.staffVenue.groupBy.mockResolvedValue([] as never)
  prismaMock.invitation.groupBy.mockResolvedValue([] as never)
  prismaMock.invitation.count.mockReset().mockResolvedValue(0 as never)
  prismaMock.capabilityGrant.findFirst.mockReset().mockResolvedValue(null as never)
})

describe('tope de usuarios', () => {
  it('PRUEBA del Básico (3 usuarios) → 3; topeDeUsuarios es el mismo lector', async () => {
    conGanador(ganador())
    expect(await getVenueSeatCap(V)).toBe(3)
    expect(await topeDeUsuarios(V, new Date())).toBe(3)
  })

  it('un contrato nuevo sin límite (seatCap null) → sin límite, sin leer lo clásico', async () => {
    conGanador(ganador({ seatCap: null, planId: 'PRO', planName: 'Pro' }))
    expect(await getVenueSeatCap(V)).toBeNull()
    expect(prismaMock.venueFeature.findMany).not.toHaveBeenCalled()
  })

  // D8 parada 10 (a) (Codex b1b r30 #1): hoy ningún negocio tiene la marca; una consulta de más antes de mirar la hora rechazaba a alguien.
  it('🔴 sin la marca, ni el tope de un negocio ni el de un lote preguntan por contratos nuevos (las consultas de develop)', async () => {
    await getVenueSeatCap(V)
    await assertCanAddSeatsBulk([V], { db: prismaMock })
    expect(mockNuevos.mock.calls.filter(([ids]) => (ids as string[]).length > 0)).toEqual([])
  })

  it('negocio exento con una prueba local: sigue sin límite y no pregunta por contratos nuevos', async () => {
    conGanador(ganador())
    prismaMock.venue.findUnique.mockResolvedValue({ ...noExento, seatCapExempt: true, conContratosNuevos: true } as never)
    expect(await getVenueSeatCap(V)).toBeNull()
    expect(mockNuevos).not.toHaveBeenCalled()
  })

  it('igual que antes: sin contrato nuevo, Gratis', async () => {
    expect(await getVenueSeatCap(V)).toBe(FREE_TIER_SEAT_CAP)
  })

  it('en lote: con 2 activos + 1 invitación pendiente el 4º no entra, y el aviso nombra el plan', async () => {
    conGanador(ganador())
    prismaMock.staffVenue.groupBy.mockResolvedValue([{ venueId: V, _count: { _all: 2 } }] as never)
    prismaMock.invitation.groupBy.mockResolvedValue([{ venueId: V, _count: { _all: 1 } }] as never)
    await expect(assertCanAddSeatsBulk([V], { db: prismaMock })).rejects.toMatchObject({
      code: SEAT_CAP_REACHED_CODE,
      message: expect.stringContaining('3 usuarios de tu plan Básico'),
    })
  })

  it('en lote: con 2 activos el 3º entra', async () => {
    conGanador(ganador())
    prismaMock.staffVenue.groupBy.mockResolvedValue([{ venueId: V, _count: { _all: 2 } }] as never)
    await expect(assertCanAddSeatsBulk([V], { db: prismaMock })).resolves.toBeUndefined()
  })

  it('reactivar una asignación inactiva en un negocio lleno con tope de contrato nuevo → SEAT_CAP_REACHED', async () => {
    conGanador(ganador())
    prismaMock.staffVenue.groupBy.mockResolvedValue([{ venueId: V, _count: { _all: 3 } }] as never)
    await expect(assertCanAddSeatsBulk([], { reactivaciones: [V], db: prismaMock })).rejects.toMatchObject({ code: SEAT_CAP_REACHED_CODE })
  })

  it('reactivar en la sucursal PRINCIPAL: su propia invitación no se cuenta (off-by-one), otra pendiente sí', async () => {
    conGanador(ganador())
    prismaMock.staffVenue.groupBy.mockResolvedValue([{ venueId: V, _count: { _all: 2 } }] as never)
    prismaMock.invitation.groupBy.mockResolvedValue([{ venueId: V, _count: { _all: 1 } }] as never) // la propia
    prismaMock.invitation.count.mockResolvedValue(0 as never)
    const opts = { primaryVenueId: V, excludeInvitationId: 'cinv-propia', reactivaciones: [V], db: prismaMock }
    await expect(assertCanAddSeatsBulk([], opts)).resolves.toBeUndefined()
    expect(prismaMock.invitation.count).toHaveBeenCalledWith({
      where: expect.objectContaining({ venueId: V, id: { not: 'cinv-propia' } }),
    })
    prismaMock.invitation.count.mockResolvedValue(1 as never) // además, la de otra persona
    await expect(assertCanAddSeatsBulk([], opts)).rejects.toMatchObject({ code: SEAT_CAP_REACHED_CODE })
  })

  // M-4, cerrada en develop (hz:6aeee04e:D1): un Pro híbrido CLÁSICO (contrato sin planId, con concesión viva), sin fila PLAN_PRO y sin
  // contratos nuevos, es sin límite en los dos lectores.
  it('como develop: Pro híbrido clásico sin fila PLAN_PRO → sin límite en el lector de un negocio y en el de lote', async () => {
    prismaMock.capabilityGrant.findFirst.mockResolvedValue({ contract: { planTier: 'PRO' } } as never)
    prismaMock.capabilityGrant.findMany.mockResolvedValueOnce([{ venueId: V }] as never)
    expect(await getVenueSeatCap(V)).toBeNull()
    prismaMock.staffVenue.groupBy.mockResolvedValue([{ venueId: V, _count: { _all: FREE_TIER_SEAT_CAP } }] as never)
    await expect(assertCanAddSeatsBulk([V], { db: prismaMock })).resolves.toBeUndefined()
  })

  it('igual que antes: reactivar en un negocio clásico (Gratis) lleno no se cuenta', async () => {
    prismaMock.staffVenue.groupBy.mockResolvedValue([{ venueId: V, _count: { _all: 5 } }] as never)
    await expect(assertCanAddSeatsBulk([], { reactivaciones: [V], db: prismaMock })).resolves.toBeUndefined()
    expect(prismaMock.staffVenue.groupBy).not.toHaveBeenCalled()
  })
})

describe('/plan-tier (getVenuePlanInfo): el tier de las apps viejas sale del contrato que manda', () => {
  it('PRUEBA del Básico (funciones de Gratis) → FREE, con su plan', async () => {
    conGanador(ganador())
    const info = await getVenuePlanInfo(V)
    expect(info.tier).toBe('FREE')
    expect(info).toMatchObject({ planId: 'BASICO_2', planName: 'Básico' })
  })

  it('PREPAGO con todas las funciones de Pro → PRO', async () => {
    conGanador(ganador({ tipo: 'PREPAGO', planId: 'PRO', planName: 'Pro', featureCodes: [...REPARTO_V1.PRO], seatCap: null }))
    expect((await getVenuePlanInfo(V)).tier).toBe('PRO')
  })

  it('CORTESIA del Pro a la que le falta una función de Pro → FREE (nunca el máximo con la fila de hoy)', async () => {
    conGanador(ganador({ tipo: 'CORTESIA', planId: 'PRO', planName: 'Pro', featureCodes: REPARTO_V1.PRO.slice(1) }))
    expect((await getVenuePlanInfo(V)).tier).toBe('FREE')
  })

  it('exento (demo) con una prueba local: el de hoy, sin leer contratos nuevos ni planId', async () => {
    conGanador(ganador())
    prismaMock.venue.findUnique.mockResolvedValue({ ...noExento, status: 'LIVE_DEMO', conContratosNuevos: true } as never)
    const info = await getVenuePlanInfo(V)
    expect(mockNuevos).not.toHaveBeenCalled()
    expect(info.tier).toBe('FREE')
    expect(info).not.toHaveProperty('planId')
  })

  it('igual que antes: sin contrato nuevo, FREE y sin planId (oferta v1)', async () => {
    const info = await getVenuePlanInfo(V)
    expect(info.tier).toBe('FREE')
    expect(info).not.toHaveProperty('planId')
  })
  it('sin la marca del negocio: la lectura de develop con una columna más, sin subconsultas ni el ganador (D8 parada 6)', async () => {
    await getVenuePlanInfo(V)
    const { select } = prismaMock.venue.findUnique.mock.calls[0][0] as { select: Record<string, unknown> }
    expect(select.conContratosNuevos).toBe(true)
    expect(select).not.toHaveProperty('contratosLocales')
    expect(select).not.toHaveProperty('hybridContracts')
    expect(mockNuevos).not.toHaveBeenCalled()
  })

  it('con la marca pero sin contrato vigente: pregunta y contesta lo de hoy', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ ...noExento, conContratosNuevos: true } as never)
    const info = await getVenuePlanInfo(V)
    // Ola 12: la puerta lee degradando (el lector es estricto por omisión).
    expect(mockNuevos).toHaveBeenCalledWith([V], expect.any(Date), expect.anything(), { degradar: true })
    expect(info.tier).toBe('FREE')
    expect(info).not.toHaveProperty('planId')
  })
})

describe('«Tu plan» (getPlanState + conElPlanDeLaV2)', () => {
  it('PRUEBA local del Básico → planId BASICO_2, su nombre, pagado hasta, gracia y planLocal', async () => {
    conGanador(ganador())
    prismaMock.contratoLocal.findUnique.mockResolvedValue({ endsAt: DIC_31 } as never)
    const estado = await getPlanState(V, { skipPauseOffer: true })
    expect(estado).toMatchObject({
      planId: 'BASICO_2',
      planName: 'Básico',
      pagadoHasta: DIC_31.toISOString(),
      finDeGracia: ENE_3.toISOString(),
      planLocal: {
        tipo: 'PRUEBA',
        planId: 'BASICO_2',
        planName: 'Básico',
        hasta: DIC_31.toISOString(),
        finDeGracia: ENE_3.toISOString(),
      },
    })
    // El controlador y el MCP pasan por conElPlanDeLaV2 con la v2 vigente: respeta el plan del contrato.
    expect(conElPlanDeLaV2(estado, { definition: definicionV2DePrueba() })).toMatchObject({ planId: 'BASICO_2', planName: 'Básico' })
  })

  // R7 (Codex b1b r2 #9): la gracia del bloque es la de ESE contrato, no la de toda la cadena (que sigue en finDeGracia).
  it('la cadena llega más lejos que el contrato que manda: planLocal.finDeGracia es la del contrato; la de arriba, la de la cadena', async () => {
    const FEB_10 = new Date('2027-02-10T06:00:00.000Z')
    conGanador(
      ganador({
        tipo: 'CORTESIA',
        planId: 'PRO',
        planName: 'Pro',
        finDeCobertura: new Date('2027-02-07T06:00:00.000Z'),
        finDeGracia: FEB_10,
      }),
    )
    prismaMock.contratoLocal.findUnique.mockResolvedValue({ endsAt: DIC_31 } as never)
    const estado = await getPlanState(V, { skipPauseOffer: true })
    expect(estado.finDeGracia).toBe(FEB_10.toISOString())
    expect(estado.planLocal).toMatchObject({ tipo: 'CORTESIA', hasta: DIC_31.toISOString(), finDeGracia: ENE_3.toISOString() })
  })

  it('una PRORROGA no tiene gracia: planLocal.finDeGracia = su fin', async () => {
    conGanador(ganador({ tipo: 'PRORROGA' }))
    prismaMock.contratoLocal.findUnique.mockResolvedValue({ endsAt: DIC_31 } as never)
    const estado = await getPlanState(V, { skipPauseOffer: true })
    expect(estado.planLocal).toMatchObject({ tipo: 'PRORROGA', finDeGracia: DIC_31.toISOString() })
  })

  it('un contrato HÍBRIDO que manda → su plan, planLocal null', async () => {
    conGanador(ganador({ fuente: 'HIBRIDO', tipo: null, contratoId: 'chybrid0000000000000000001' }))
    const estado = await getPlanState(V, { skipPauseOffer: true })
    expect(estado).toMatchObject({ planId: 'BASICO_2', planLocal: null })
    expect(prismaMock.contratoLocal.findUnique).not.toHaveBeenCalled()
  })

  it('igual que antes: sin contrato nuevo el estado no trae la llave planId', async () => {
    const estado = await getPlanState(V, { skipPauseOffer: true })
    for (const k of ['planId', 'pagadoHasta', 'finDeGracia', 'planLocal']) expect(estado).not.toHaveProperty(k)
  })

  // Codex b1b r31 #1: la consulta de más, aunque fuera la última, podía tumbar la pantalla con el plan clásico ya calculado.
  it('🔴 sin la marca, ni se pregunta: aunque la consulta de contratos fallara, «Tu plan» carga', async () => {
    mockNuevos.mockRejectedValue(new Error('P2024'))
    await expect(getPlanState(V, { skipPauseOffer: true })).resolves.not.toHaveProperty('planId')
    expect(mockNuevos).not.toHaveBeenCalled()
  })

  it('grandfathered: el de hoy, sin leer contratos nuevos', async () => {
    conGanador(ganador())
    prismaMock.venue.findUnique.mockResolvedValue({ ...noExento, seatCapExempt: true, conContratosNuevos: true } as never)
    const estado = await getPlanState(V, { skipPauseOffer: true })
    expect(mockNuevos).not.toHaveBeenCalled()
    expect(estado).not.toHaveProperty('planId')
  })
})
