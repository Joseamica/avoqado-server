// D8: la pasada del vigilante de planes libres — el lote, el cursor rotativo y que un negocio que falla no detiene a los demás.
// E7: también ve los cortes con tarjeta (un contrato v2 que el barrido terminó), con la misma espera de 24 h que los locales.
// Lo que hace en cada negocio se prueba contra Postgres en `tests/integration/planesLibres/vigilante.integration.test.ts`.
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/access/seatCap.service', () => ({
  topeDeUsuarios: jest.fn().mockResolvedValue(null),
  topeYContrato: jest.fn().mockResolvedValue({ cap: 2 }),
  getActiveSeatCount: jest.fn(),
  getPendingInvitationCount: jest.fn(),
  lockSeatCap: jest.fn(),
}))
jest.mock('@/services/dashboard/seatReconciliation.service', () => ({ executeSeatReconciliation: jest.fn() }))

import { getActiveSeatCount, getPendingInvitationCount, topeDeUsuarios, topeYContrato } from '@/services/access/seatCap.service'
import { executeSeatReconciliation } from '@/services/dashboard/seatReconciliation.service'
import logger from '@/config/logger'
import {
  LOTE_DEL_VIGILANTE,
  pasadaDelVigilante,
  marcarEquipoPorRevisar,
  recortarTrasPlanClasico,
  reiniciarCursorDelVigilante,
  revisarEquiposPendientes,
  vigilarNegocio,
} from '@/services/planesLibres/vigilante.service'

const negocios = (n: number, desde = 0) =>
  Array.from({ length: n }, (_, i) => ({ venueId: `cvenue${String(desde + i).padStart(19, '0')}` })) as never

beforeEach(() => {
  reiniciarCursorDelVigilante()
  prismaMock.contratoLocal.findMany.mockResolvedValue([])
  prismaMock.hybridContract.groupBy.mockResolvedValue([] as never)
  // Ola r12 (C): algún negocio con la marca (sin ella, la pasada no lee contratos v2).
  prismaMock.venue.findFirst.mockResolvedValue({ id: 'cmarca' } as never)
  prismaMock.hybridContract.findMany.mockResolvedValue([] as never)
  prismaMock.venue.findUnique.mockResolvedValue({ status: 'ACTIVE', pendingSeatReconciliation: null } as never)
})

describe('pasadaDelVigilante', () => {
  it('sin contratos locales (el interruptor apagado): una lectura, no toca nada', async () => {
    prismaMock.contratoLocal.groupBy.mockResolvedValue([] as never)
    expect(await pasadaDelVigilante()).toEqual({ revisados: 0, recortados: 0, fallidos: 0 })
    expect(prismaMock.contratoLocal.findMany).not.toHaveBeenCalled()
    expect(executeSeatReconciliation).not.toHaveBeenCalled()
  })

  it('🔴 ola r12 (C, Codex r10 #3): sin ningún negocio con la marca (apagado, como hoy), no lee los contratos v2', async () => {
    prismaMock.contratoLocal.groupBy.mockResolvedValue([] as never)
    prismaMock.venue.findFirst.mockResolvedValue(null)
    expect(await pasadaDelVigilante()).toEqual({ revisados: 0, recortados: 0, fallidos: 0 })
    expect(prismaMock.venue.findFirst).toHaveBeenCalledWith({ where: { conContratosNuevos: true }, select: { id: true } })
    expect(prismaMock.hybridContract.groupBy).not.toHaveBeenCalled()
  })

  it('un lote lleno deja el cursor en el último; la siguiente pasada sigue desde ahí y, al acabarse, vuelve a empezar', async () => {
    prismaMock.contratoLocal.groupBy.mockResolvedValueOnce(negocios(LOTE_DEL_VIGILANTE)).mockResolvedValueOnce(negocios(3, 100))
    await pasadaDelVigilante()
    expect((prismaMock.contratoLocal.groupBy.mock.calls[0][0] as any).take).toBe(LOTE_DEL_VIGILANTE)
    expect((prismaMock.contratoLocal.groupBy.mock.calls[0][0] as any).where.venueId).toBeUndefined()
    await pasadaDelVigilante()
    expect((prismaMock.contratoLocal.groupBy.mock.calls[1][0] as any).where.venueId).toEqual({
      gt: `cvenue${String(LOTE_DEL_VIGILANTE - 1).padStart(19, '0')}`,
    })
    prismaMock.contratoLocal.groupBy.mockResolvedValueOnce([] as never)
    await pasadaDelVigilante()
    expect((prismaMock.contratoLocal.groupBy.mock.calls[2][0] as any).where.venueId).toBeUndefined()
  })

  it('E7: también recorre los negocios cuyo contrato v2 terminó hace poco (el corte con tarjeta), en orden y sin repetir', async () => {
    const ahora = new Date('2026-12-18T04:00:00.000Z')
    const [a, b, c] = ['cvenue000000000000000000a', 'cvenue000000000000000000b', 'cvenue000000000000000000c']
    prismaMock.contratoLocal.groupBy.mockResolvedValue([{ venueId: a }, { venueId: c }] as never)
    prismaMock.hybridContract.groupBy.mockResolvedValue([{ venueId: b }, { venueId: c }] as never)
    expect(await pasadaDelVigilante(ahora)).toMatchObject({ revisados: 3, fallidos: 0 })
    expect(prismaMock.venue.findUnique.mock.calls.map(([q]: any) => q.where.id)).toEqual([a, b, c])
    const consulta = prismaMock.hybridContract.groupBy.mock.calls[0][0] as any
    expect(consulta.where).toEqual({ planId: { not: null }, endedAt: { gt: new Date(ahora.getTime() - 11 * 86_400_000) } })
    expect(consulta.take).toBe(LOTE_DEL_VIGILANTE)
  })

  it('E7: un lote lleno de cortes con tarjeta también deja el cursor, y la siguiente pasada lo usa en las dos lecturas', async () => {
    prismaMock.contratoLocal.groupBy.mockResolvedValue([] as never)
    prismaMock.hybridContract.groupBy.mockResolvedValueOnce(negocios(LOTE_DEL_VIGILANTE)).mockResolvedValueOnce([] as never)
    await pasadaDelVigilante()
    await pasadaDelVigilante()
    const ultimo = { gt: `cvenue${String(LOTE_DEL_VIGILANTE - 1).padStart(19, '0')}` }
    expect((prismaMock.contratoLocal.groupBy.mock.calls[1][0] as any).where.venueId).toEqual(ultimo)
    expect((prismaMock.hybridContract.groupBy.mock.calls[1][0] as any).where.venueId).toEqual(ultimo)
  })

  it('un negocio que falla cuenta como fallido y los demás siguen', async () => {
    prismaMock.contratoLocal.groupBy.mockResolvedValue(negocios(2))
    prismaMock.contratoLocal.findMany.mockRejectedValueOnce(new Error('se cayó')).mockResolvedValueOnce([])
    expect(await pasadaDelVigilante()).toMatchObject({ revisados: 2, fallidos: 1 })
    // El segundo negocio sí se revisó.
    expect(prismaMock.contratoLocal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ venueId: `cvenue${String(1).padStart(19, '0')}` }) }),
    )
  })
})

describe('vigilarNegocio', () => {
  const DIA = 86_400_000
  const V = 'cvenue0000000000000000001'
  // Una cortesía que perdió su cobertura hace 2 días: ya pasó su espera de 24 h. Sin plan local vigente.
  const vencida = () => ({
    tipo: 'CORTESIA',
    endsAt: new Date(Date.now() - 5 * DIA),
    endedAt: null,
    createdAt: new Date(Date.now() - 40 * DIA),
    updatedAt: new Date(Date.now() - 40 * DIA),
  })
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.contratoLocal.findMany.mockResolvedValue([vencida()] as never)
    ;(topeDeUsuarios as jest.Mock).mockResolvedValue(2)
    ;(getActiveSeatCount as jest.Mock).mockResolvedValue(4)
    ;(getPendingInvitationCount as jest.Mock).mockResolvedValue(0)
    prismaMock.capabilityGrant.findFirst.mockResolvedValue(null)
    prismaMock.hybridContract.findMany.mockResolvedValue([] as never)
    prismaMock.venue.findUnique.mockResolvedValue({ status: 'ACTIVE', pendingSeatReconciliation: null } as never)
    // El recorte de siempre: le pregunta al vigilante bajo los candados (con la tx y el reloj de después) y, si sí toca, apaga a 2.
    ;(executeSeatReconciliation as jest.Mock).mockImplementation(async (_v: string, o: any) =>
      (await o.noTodavia(prismaMock, new Date(), null)) ? 0 : 2,
    )
  })

  // Codex b1b r16 #3: una demo cuya conversión con prueba quedó a medias no se recorta (el reintento ajusta su equipo).
  it.each(['TRIAL', 'LIVE_DEMO'])('🔴 un negocio en demo (%s) no se recorta', async status => {
    prismaMock.venue.findUnique.mockResolvedValue({ status, pendingSeatReconciliation: null } as never)
    expect(await vigilarNegocio(V)).toBe(false)
    expect(executeSeatReconciliation).not.toHaveBeenCalled()
  })

  it('no cabe y nada se perdió en las últimas 24 h → el recorte de siempre, con la pregunta para bajo los candados', async () => {
    expect(await vigilarNegocio(V)).toBe(true)
    expect(executeSeatReconciliation).toHaveBeenCalledWith(V, { noTodavia: expect.any(Function) })
  })

  it('🔴 r6 #5 / r9 #4: la cobertura vence mientras espera los candados → bajo ellos no recorta', async () => {
    prismaMock.capabilityGrant.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'cgrant' } as never)
    expect(await vigilarNegocio(V)).toBe(false)
    expect(executeSeatReconciliation).toHaveBeenCalled()
  })

  it('🔴 r7 #5: con «Quién se queda» esperando el fin de su plan no recorta (lo hace ese fin, con la selección)', async () => {
    const scheduledFor = new Date(Date.now() + 3 * DIA).toISOString()
    prismaMock.venue.findUnique.mockResolvedValue({
      status: 'ACTIVE',
      pendingSeatReconciliation: { keepStaffVenueIds: ['a'], scheduledFor },
    } as never)
    expect(await vigilarNegocio(V)).toBe(false)
    expect(executeSeatReconciliation).not.toHaveBeenCalled()
  })

  it('Codex b2-s2 r6 #2: una elección de «Quitar tarjeta» (ligada) no espera su fecha: si el prepago se acortó, recorta al perder el plan', async () => {
    const scheduledFor = new Date(Date.now() + 120 * DIA).toISOString()
    prismaMock.venue.findUnique.mockResolvedValue({
      status: 'ACTIVE',
      pendingSeatReconciliation: { keepStaffVenueIds: ['a'], scheduledFor, ligadaA: { pagos: 1 } },
    } as never)
    expect(await vigilarNegocio(V)).toBe(true)
    expect(executeSeatReconciliation).toHaveBeenCalledWith(V, { noTodavia: expect.any(Function) })
  })

  it('🔴 r8 #4: una selección cuya fecha ya pasó sin aplicarse → el recorte de siempre (que la aplica y la borra)', async () => {
    const scheduledFor = new Date(Date.now() - 3 * DIA).toISOString()
    prismaMock.venue.findUnique.mockResolvedValue({
      status: 'ACTIVE',
      pendingSeatReconciliation: { keepStaffVenueIds: ['a'], scheduledFor },
    } as never)
    expect(await vigilarNegocio(V)).toBe(true)
    expect(executeSeatReconciliation).toHaveBeenCalledWith(V, { noTodavia: expect.any(Function) })
  })

  it('🔴 r5 #6: un Básico acabó hace menos de un día (su renovación aún no llega) → no recorta en esta vuelta', async () => {
    prismaMock.capabilityGrant.findFirst.mockResolvedValue({ id: 'cgrant' } as never)
    expect(await vigilarNegocio(V)).toBe(false)
    expect(executeSeatReconciliation).not.toHaveBeenCalled()
    const where = (prismaMock.capabilityGrant.findFirst.mock.calls[0][0] as any).where
    expect(where.contract).toEqual({ publication: { definition: { path: ['basicPlan'], equals: true } } })
  })

  describe('E7: el corte con tarjeta (decisión 3 de D: el vigilante es el único que recorta, 24 h después)', () => {
    const HORA = 3_600_000
    /** Un contrato v2 que el barrido cortó: `endedAt` = fin de su último periodo + 3 días. */
    const cortado = (finDeLaGracia: Date, endedAt: Date = finDeLaGracia) => {
      prismaMock.hybridContract.findMany.mockResolvedValue([{ stripeSubscriptionId: 'sub_1', endedAt }] as never)
      prismaMock.hybridPaymentPeriod.groupBy.mockResolvedValue([
        { stripeSubscriptionId: 'sub_1', _max: { endsAt: new Date(finDeLaGracia.getTime() - 3 * DIA) } },
      ] as never)
    }
    beforeEach(() => prismaMock.contratoLocal.findMany.mockResolvedValue([] as never))

    it('🔴 cortado hace 2 h → no recorta todavía (se pregunta por los v2 terminados hace poco)', async () => {
      cortado(new Date(Date.now() - 2 * HORA))
      expect(await vigilarNegocio(V)).toBe(false)
      expect(executeSeatReconciliation).not.toHaveBeenCalled()
      const where = (prismaMock.hybridContract.findMany.mock.calls[0][0] as any).where
      expect(where).toMatchObject({ venueId: V, planId: { not: null }, endedAt: { gt: expect.any(Date) } })
    })

    it('🔴 la dueña paga dentro de las 24 h → nunca se recorta', async () => {
      cortado(new Date(Date.now() - 2 * HORA))
      expect(await vigilarNegocio(V)).toBe(false)
      // Pagó: el plan nuevo le da su tope y el equipo cabe.
      ;(topeDeUsuarios as jest.Mock).mockResolvedValue(5)
      expect(await vigilarNegocio(V, new Date(Date.now() + 30 * HORA))).toBe(false)
      expect(executeSeatReconciliation).not.toHaveBeenCalled()
    })

    it('🔴 sigue en Gratis 24 h después del corte → el recorte de siempre, una sola vez', async () => {
      cortado(new Date(Date.now() - 25 * HORA))
      expect(await vigilarNegocio(V)).toBe(true)
      expect(executeSeatReconciliation).toHaveBeenCalledWith(V, { noTodavia: expect.any(Function) })
      ;(getActiveSeatCount as jest.Mock).mockResolvedValue(2)
      expect(await vigilarNegocio(V)).toBe(false)
      expect(executeSeatReconciliation).toHaveBeenCalledTimes(1)
    })

    it('terminado por otro camino días después de su gracia → cuenta desde el fin de su gracia, como un local (no desde `endedAt`)', async () => {
      cortado(new Date(Date.now() - 3 * DIA), new Date(Date.now() - HORA))
      expect(await vigilarNegocio(V)).toBe(true)
    })

    it('🔴 la prórroga que cubrió la espera del cobro terminó hace 2 h → no recorta, aunque la gracia del v2 acabó hace 30 h', async () => {
      cortado(new Date(Date.now() - 30 * HORA))
      prismaMock.contratoLocal.findMany.mockResolvedValue([
        { tipo: 'PRORROGA', endsAt: new Date(Date.now() + HORA), endedAt: new Date(Date.now() - 2 * HORA) },
      ] as never)
      expect(await vigilarNegocio(V)).toBe(false)
      expect(executeSeatReconciliation).not.toHaveBeenCalled()
    })
  })
})

describe('hz:e0fc2249:D3 · la marca «falta revisar el equipo» y su recorte', () => {
  const venueId = 'cvenue0000000000000000d3x'
  const AHORA = new Date('2026-12-20T08:00:00.000Z')
  const HORA = 3_600_000
  const MARCA = new Date('2026-12-19T08:00:00.000Z')
  const txBase = () => ({
    contratoLocal: { findMany: jest.fn().mockResolvedValue([]) },
    hybridContract: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
    hybridPaymentPeriod: { groupBy: jest.fn().mockResolvedValue([]) },
    capabilityGrant: { findFirst: jest.fn().mockResolvedValue(null) },
    hybridPurchase: { findFirst: jest.fn().mockResolvedValue(null) },
    venue: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  })
  beforeEach(() => (topeYContrato as jest.Mock).mockReset().mockResolvedValue({ cap: 2 }))
  /** Corre el recorte con el recortador real de mentira: pregunta `noTodavia` bajo «candados» y apaga 2 si no espera. */
  async function correrCon(cambios: Record<string, unknown> = {}) {
    const tx = { ...txBase(), ...cambios } as any
    prismaMock.venue.findUnique.mockResolvedValue({ status: 'ACTIVE', revisarEquipoDesde: MARCA } as never)
    ;(executeSeatReconciliation as jest.Mock).mockImplementation(async (_v, o) =>
      (await o.noTodavia(tx, AHORA, null, { tope: 2, contratoId: null })) ? 0 : 2,
    )
    return { resultado: await recortarTrasPlanClasico(venueId), tx }
  }
  const borroLaMarca = (db: { venue: { updateMany: jest.Mock } }) =>
    expect(db.venue.updateMany).toHaveBeenCalledWith({
      where: { id: venueId, revisarEquipoDesde: MARCA },
      data: { revisarEquipoDesde: null },
    })
  beforeEach(() => (executeSeatReconciliation as jest.Mock).mockReset())

  it('los dos caminos que apagan el plan escriben la marca con su reloj', async () => {
    const tx = { venue: { update: jest.fn() } } as any
    await marcarEquipoPorRevisar(tx, venueId, AHORA)
    expect(tx.venue.update).toHaveBeenCalledWith({ where: { id: venueId }, data: { revisarEquipoDesde: AHORA } })
  })

  it('sin nada pendiente, recorta y borra la marca en la MISMA transacción (sólo si es la que leyó)', async () => {
    const { resultado, tx } = await correrCon()
    expect(resultado).toEqual({ apagados: 2, espera: null })
    borroLaMarca(tx)
    expect(prismaMock.venue.updateMany).not.toHaveBeenCalled()
  })

  it('🔴 una demo no se recorta y su marca se borra (Codex D3 r1 #1)', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ status: 'LIVE_DEMO', revisarEquipoDesde: MARCA } as never)
    expect(await recortarTrasPlanClasico(venueId)).toEqual({ apagados: 0, espera: null })
    expect(executeSeatReconciliation).not.toHaveBeenCalled()
    borroLaMarca(prismaMock as any)
  })

  it('🔴 un Básico que terminó hace menos de un día espera su renovación y la marca se queda (Codex D3 r1 #2)', async () => {
    const { resultado, tx } = await correrCon({ capabilityGrant: { findFirst: jest.fn().mockResolvedValue({ id: 'cgrant' }) } })
    expect(resultado).toEqual({ apagados: 0, espera: 'COBERTURA_RECIENTE' })
    expect(tx.venue.updateMany).not.toHaveBeenCalled()
  })

  it('🔴 una compra híbrida en curso, de cualquier edad, decide al entregarse o cancelarse (Codex D3 r3, r5 #2 y #3)', async () => {
    const hybridPurchase = { findFirst: jest.fn().mockResolvedValueOnce({ id: 'cpurchase' }) }
    const { resultado, tx } = await correrCon({ hybridPurchase })
    expect(resultado.espera).toBe('COMPRA_EN_CURSO')
    expect(hybridPurchase.findFirst.mock.calls[0][0].where).toEqual({
      venueId,
      status: { notIn: ['QUOTED', 'COMPLETED', 'EXPIRED', 'CANCELLED'] },
    })
    expect(tx.venue.updateMany).not.toHaveBeenCalled()
  })

  it('🔴 una compra completada hace menos de 8 días sin ajustar su equipo: su «Quién se queda» no se pisa (Codex D3 r4 #2, r5 #4)', async () => {
    const hybridPurchase = { findFirst: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'cpurchase' }) }
    const { resultado } = await correrCon({ hybridPurchase })
    expect(resultado.espera).toBe('COMPRA_SIN_EQUIPO_AJUSTADO')
    expect(hybridPurchase.findFirst.mock.calls[1][0].where).toEqual({
      venueId,
      status: 'COMPLETED',
      updatedAt: { gt: new Date(AHORA.getTime() - 8 * 24 * HORA) },
      operations: { none: { step: 'SEATS' } },
    })
  })

  it('🔴 un contrato v2 que su barrido aún no cierra: espera sólo el día tras perder su cobertura (Codex D3 r2 #2, r4 #4)', async () => {
    const conPeriodo = (fin: Date) => ({
      hybridContract: {
        findMany: jest.fn().mockResolvedValue([{ stripeSubscriptionId: 'sub_1', endedAt: null }]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      hybridPaymentPeriod: { groupBy: jest.fn().mockResolvedValue([{ stripeSubscriptionId: 'sub_1', _max: { endsAt: fin } }]) },
    })
    // Su gracia (3 días tras el último periodo) terminó hace 2 h: todavía no.
    const reciente = conPeriodo(new Date(AHORA.getTime() - 3 * 24 * HORA - 2 * HORA))
    expect((await correrCon(reciente)).resultado.espera).toBe('COBERTURA_RECIENTE')
    expect((reciente.hybridContract.findMany.mock.calls[0][0] as any).where.OR).toContainEqual({ planId: { not: null }, endedAt: null })
    // Perdió su cobertura hace 10 días y su barrido sigue sin cerrarlo: su renovación puede entregarse todavía, sigue esperando (r8 #1;
    // desde el día 3 la revisión lo avisa como error).
    expect((await correrCon(conPeriodo(new Date(AHORA.getTime() - 13 * 24 * HORA)))).resultado.espera).toBe('CONTRATO_POR_CERRAR')
  })

  it('🔴 una entrega que confirmó mientras se leía cambió el tope: no recorta con el de antes y la marca se queda (Codex D3 r6 #2)', async () => {
    ;(topeYContrato as jest.Mock).mockResolvedValue({ cap: null })
    const { resultado, tx } = await correrCon()
    expect(resultado).toEqual({ apagados: 0, espera: 'OTRO_PLAN_CONFIRMANDO' })
    expect(topeYContrato).toHaveBeenCalledWith(venueId, tx, AHORA)
    expect(tx.venue.updateMany).not.toHaveBeenCalled()
  })

  it('🔴 un contrato v2 sin cerrar, que no manda y ya perdió su cobertura, espera a su barrido; uno sano no frena (Codex D3 r6 #3, r7 #3, r8 #1)', async () => {
    const v2 = (fin: Date | null) => ({
      hybridContract: {
        findMany: jest
          .fn()
          // La primera lectura es la de «cobertura perdida hace < 1 día» (sin nada); la segunda, la de los v2 sin cerrar.
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([{ stripeSubscriptionId: 'sub_v2' }]),
      },
      hybridPaymentPeriod: {
        groupBy: jest.fn().mockResolvedValue(fin ? [{ stripeSubscriptionId: 'sub_v2', _max: { endsAt: fin } }] : []),
      },
    })
    // Su último periodo + 3 días de gracia ya pasó (hace 5 días): renovación por entregar → espera.
    const vencido = v2(new Date(AHORA.getTime() - 8 * 24 * HORA))
    expect((await correrCon(vencido)).resultado.espera).toBe('CONTRATO_POR_CERRAR')
    expect(vencido.hybridContract.findMany.mock.calls[1][0].where).toEqual({ venueId, planId: { not: null }, endedAt: null })
    // Sano: su periodo cubre hoy (bajo una cortesía local que manda) → no frena.
    ;(topeYContrato as jest.Mock).mockResolvedValue({ cap: 2, nuevo: { fuente: 'LOCAL', contratoId: 'clocal' } })
    const sano = v2(new Date(AHORA.getTime() + 20 * 24 * HORA))
    const tx = { ...txBase(), ...sano } as any
    ;(executeSeatReconciliation as jest.Mock).mockImplementation(async (_v, o) =>
      (await o.noTodavia(tx, AHORA, null, { tope: 2, contratoId: 'clocal' })) ? 0 : 2,
    )
    expect(await recortarTrasPlanClasico(venueId)).toEqual({ apagados: 2, espera: null })
    // Manda el propio v2: se excluye a sí mismo de la búsqueda.
    ;(topeYContrato as jest.Mock).mockResolvedValue({ cap: 2, nuevo: { fuente: 'HIBRIDO', contratoId: 'cv2' } })
    const elQueManda = { findMany: jest.fn().mockResolvedValue([]) }
    const tx2 = { ...txBase(), hybridContract: elQueManda } as any
    ;(executeSeatReconciliation as jest.Mock).mockImplementation(async (_v, o) =>
      (await o.noTodavia(tx2, AHORA, null, { tope: 2, contratoId: 'cv2' })) ? 0 : 2,
    )
    expect(await recortarTrasPlanClasico(venueId)).toEqual({ apagados: 2, espera: null })
    expect(elQueManda.findMany.mock.calls[1][0].where).toEqual({ venueId, planId: { not: null }, endedAt: null })
  })

  it('🔴 el mismo número de tope pero de OTRO contrato: no recorta con la elección de antes (Codex D3 r7 #2)', async () => {
    ;(topeYContrato as jest.Mock).mockResolvedValue({ cap: 2, nuevo: { fuente: 'HIBRIDO', contratoId: 'cv2-renovado' } })
    const { resultado, tx } = await correrCon()
    expect(resultado.espera).toBe('OTRO_PLAN_CONFIRMANDO')
    expect(tx.venue.updateMany).not.toHaveBeenCalled()
  })

  it('🔴 el tope se coteja al ÚLTIMO, después de leer los periodos: una renovación que confirma en medio se ve (Codex D3 r9 #1)', async () => {
    const orden: string[] = []
    ;(topeYContrato as jest.Mock).mockImplementation(async () => (orden.push('tope'), { cap: 2 }))
    await correrCon({
      hybridContract: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([])
          .mockImplementationOnce(async () => (orden.push('contratos'), [{ stripeSubscriptionId: 'sub_v2' }])),
      },
      hybridPaymentPeriod: {
        groupBy: jest.fn().mockImplementation(async () => {
          orden.push('periodos')
          return [{ stripeSubscriptionId: 'sub_v2', _max: { endsAt: new Date(AHORA.getTime() + 20 * 24 * HORA) } }]
        }),
      },
    })
    expect(orden).toEqual(['contratos', 'periodos', 'tope'])
  })

  it('🔴 sin marca no hay nada que revisar: no recorta (Codex D3 r7 #1, «Desactivar» sobre una fila ya apagada)', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ status: 'ACTIVE', revisarEquipoDesde: null } as never)
    expect(await recortarTrasPlanClasico(venueId)).toEqual({ apagados: 0, espera: null })
    expect(executeSeatReconciliation).not.toHaveBeenCalled()
  })

  it('sin llegar a la pregunta: sin tope ya está resuelto (borra); con tope el plan cambió en medio (la marca se queda)', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ status: 'ACTIVE', revisarEquipoDesde: MARCA } as never)
    ;(executeSeatReconciliation as jest.Mock).mockResolvedValue(0)
    ;(topeDeUsuarios as jest.Mock).mockResolvedValueOnce(null)
    expect(await recortarTrasPlanClasico(venueId)).toEqual({ apagados: 0, espera: null })
    borroLaMarca(prismaMock as any)
    prismaMock.venue.updateMany.mockClear()
    ;(topeDeUsuarios as jest.Mock).mockResolvedValueOnce(2)
    expect(await recortarTrasPlanClasico(venueId)).toEqual({ apagados: 0, espera: 'OTRO_PLAN_CONFIRMANDO' })
    expect(prismaMock.venue.updateMany).not.toHaveBeenCalled()
  })

  it('🔴 la revisión de las 2:00 recorre TODAS las marcas, sigue si uno falla y avisa la espera de más de 3 días (r3, r5 #5)', async () => {
    const pagina = Array.from({ length: 200 }, (_, k) => ({ id: `cv${String(k).padStart(3, '0')}`, revisarEquipoDesde: MARCA }))
    const viejaFecha = new Date(AHORA.getTime() - 4 * 24 * HORA)
    prismaMock.venue.findMany.mockResolvedValueOnce(pagina as never).mockResolvedValueOnce([
      { id: 'cvfalla', revisarEquipoDesde: MARCA },
      { id: 'cvespera', revisarEquipoDesde: viejaFecha },
    ] as never)
    prismaMock.venue.findUnique.mockResolvedValue({ status: 'ACTIVE', revisarEquipoDesde: MARCA } as never)
    ;(executeSeatReconciliation as jest.Mock).mockImplementation(async (v, o) => {
      if (v === 'cvfalla') throw new Error('se cayó la base')
      const tx = txBase() as any
      if (v === 'cvespera') tx.hybridPurchase.findFirst.mockResolvedValueOnce({ id: 'cpurchase' })
      return (await o.noTodavia(tx, AHORA, null, { tope: 2, contratoId: null })) ? 0 : 1
    })
    const totales = await revisarEquiposPendientes(AHORA)
    expect(totales).toEqual({ revisados: 202, resueltos: 200, esperando: 1, fallidos: 1 })
    expect(prismaMock.venue.findMany.mock.calls[0][0]).toEqual(
      expect.objectContaining({ where: { revisarEquipoDesde: { not: null } }, orderBy: { id: 'asc' }, take: 200 }),
    )
    expect((prismaMock.venue.findMany.mock.calls[1][0] as any).where).toEqual({ revisarEquipoDesde: { not: null }, id: { gt: 'cv199' } })
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('más de 3 días'), expect.objectContaining({ venueId: 'cvespera' }))
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('falló'), expect.objectContaining({ venueId: 'cvfalla' }))
  })

  it('el vigilante sigue mirando sólo los contratos v2 ya cerrados', async () => {
    prismaMock.contratoLocal.groupBy.mockResolvedValue([] as never)
    prismaMock.hybridContract.groupBy.mockResolvedValue([{ venueId }] as never)
    prismaMock.hybridContract.findMany.mockResolvedValue([] as never)
    prismaMock.capabilityGrant.findFirst.mockResolvedValue(null)
    ;(topeDeUsuarios as jest.Mock).mockResolvedValueOnce(null)
    await pasadaDelVigilante(AHORA)
    const consulta = prismaMock.hybridContract.findMany.mock.calls.at(-1)?.[0] as any
    expect(consulta.where.OR).toBeUndefined()
    expect(consulta.where.endedAt).toEqual({ gt: expect.any(Date) })
  })
})
