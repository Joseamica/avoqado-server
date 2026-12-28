// D5: los toques a funciones cerradas (el doble clic cuenta uno) y «Sube a <plan>» que sale de ellos.
// La regla de qué plan manda es de `planQueManda`, y la de «¿ya la tiene?», del lector de acceso de la plataforma
// (`venueHasFeatureAccess`, el de `checkFeatureAccess`; para Comisiones, que también se da por módulo, `venueHasCommissionsAccess`);
// sus pruebas son suyas. Aquí se simula lo que contestan.
import { prismaMock } from '@tests/__helpers__/setup'
import { definicionV2DePrueba, punteroA } from '@tests/__helpers__/planOfferFixtures'

// Ola r6 (H): la sugerencia es la de `primerPlanQueLeSirve` (como la compra se lo vendería a ELLA). Sin estado común (null), la vigente.
const mockEstado = jest.fn(async (..._a: unknown[]): Promise<unknown> => null)
// Ronda 1 (M3): los periodos pagados por delante (la regla del 409 de la compra); por omisión, ninguno.
const mockPagados = jest.fn(async (..._a: unknown[]): Promise<unknown[]> => [])
jest.mock('@/services/planesLibres/planQueManda', () => ({
  planQueManda: jest.fn(),
  estadoDelPlan: (...a: unknown[]) => mockEstado(...a),
  pagadoPorAdelantado: (...a: unknown[]) => mockPagados(...a),
}))
const mockTitular = jest.fn(async (_planId: string): Promise<number | null> => null)
jest.mock('@/services/planesLibres/pagoManual/cotizacion', () => ({
  ofertaDeLaTitular: (_db: unknown, _venueId: string, planId: string) => mockTitular(planId),
}))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn(),
  venueHasCommissionsAccess: jest.fn(),
}))
let mockListos = true
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))

import { venueHasCommissionsAccess, venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { planQueManda } from '@/services/planesLibres/planQueManda'
import { registrarToqueCerrado, sugerenciaDeSubida } from '@/services/planesLibres/toques.service'

const V = 'cvenue0000000000000000001'
const ahora = new Date('2026-12-15T12:00:00.000Z')
const SEG = 1000
const DIA = 86_400_000

/** Lo que contesta `planQueManda`: Gratis por default (sin contrato, `featureCodes` null). */
const manda = (o: Record<string, unknown> = {}) =>
  (planQueManda as jest.Mock).mockResolvedValue({
    fuente: 'NINGUNO',
    planId: 'FREE',
    planName: 'Gratis',
    rango: 0,
    featureCodes: null,
    ...o,
  })
/** Las funciones que el negocio YA tiene hoy por cualquier camino (plan, compra suelta, concesión, cliente viejo): ninguna por default. */
const yaTiene = (...codigos: string[]) =>
  (venueHasFeatureAccess as jest.Mock).mockImplementation(async (_v: string, code: string) => codigos.includes(code))
/** `groupBy` por función: `{ LOYALTY_PROGRAM: 3 }`. */
const toques = (porFuncion: Record<string, number>) =>
  prismaMock.toqueDeFuncionCerrada.groupBy.mockResolvedValue(
    Object.entries(porFuncion).map(([featureCode, n]) => ({ featureCode, _count: { _all: n } })) as never,
  )
const ofertaConPlan = (cambio: (planes: any[]) => any[]) => {
  const def = definicionV2DePrueba()
  prismaMock.planOfferPointer.findUnique.mockResolvedValue(punteroA('cv2', 2, { ...def, planes: cambio(def.planes as any[]) }) as never)
}
// Una función de prueba sólo del Premium (el Pro de hoy no la trae) y una sólo del Básico.
const SOLO_PREMIUM = 'SOLO_PREMIUM_X'
const SOLO_BASICO = 'LOYALTY_PROGRAM'

beforeEach(() => {
  jest.clearAllMocks()
  mockListos = true
  mockPagados.mockResolvedValue([])
  manda()
  yaTiene()
  ;(venueHasCommissionsAccess as jest.Mock).mockResolvedValue(false)
  toques({})
  // Los contratos locales vivos que lee la regla de la compra: ninguno.
  prismaMock.contratoLocal.findMany.mockResolvedValue([])
  prismaMock.planOfferPointer.findUnique.mockReset().mockResolvedValue(
    punteroA('cv2', 2, {
      ...definicionV2DePrueba(),
      planes: definicionV2DePrueba().planes.map(p => (p.id === 'PREMIUM' ? { ...p, features: [...p.features, SOLO_PREMIUM] } : p)),
    }) as never,
  )
})

describe('registrarToqueCerrado', () => {
  beforeEach(() => {
    prismaMock.toqueDeFuncionCerrada.findFirst.mockResolvedValue(null as never)
    prismaMock.toqueDeFuncionCerrada.create.mockResolvedValue({} as never)
  })

  it('un toque nuevo se guarda, con la persona y la función, bajo el candado de esa persona y función', async () => {
    await registrarToqueCerrado(V, 'cstaff', 'INVENTORY_TRACKING', ahora)
    expect(prismaMock.toqueDeFuncionCerrada.create).toHaveBeenCalledWith({
      data: { venueId: V, staffId: 'cstaff', featureCode: 'INVENTORY_TRACKING', createdAt: ahora },
    })
    // El candado va ANTES de mirar si ya hay uno reciente: así dos toques a la vez no pasan los dos.
    const sql = (prismaMock.$queryRaw.mock.calls[0][0] as string[]).join('?')
    expect(sql).toContain('pg_advisory_xact_lock')
    expect(prismaMock.$queryRaw.mock.calls[0][1]).toBe(`toque:${V}:cstaff:INVENTORY_TRACKING`)
    expect(prismaMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      prismaMock.toqueDeFuncionCerrada.findFirst.mock.invocationCallOrder[0],
    )
  })

  it('una función del catálogo sin fila en `Feature` se anota: el panel cierra varias así (Reservas, Mesas, Promociones…)', async () => {
    prismaMock.feature.findUnique.mockResolvedValue(null as never)
    await registrarToqueCerrado(V, 'cstaff', 'RESERVATIONS', ahora)
    expect(prismaMock.toqueDeFuncionCerrada.create).toHaveBeenCalledWith({
      data: { venueId: V, staffId: 'cstaff', featureCode: 'RESERVATIONS', createdAt: ahora },
    })
  })

  it('un toque de la misma persona y función hace 30 s: no guarda otro (doble clic)', async () => {
    prismaMock.toqueDeFuncionCerrada.findFirst.mockResolvedValue({ id: 'ctoque' } as never)
    await registrarToqueCerrado(V, 'cstaff', 'INVENTORY_TRACKING', ahora)
    expect(prismaMock.toqueDeFuncionCerrada.create).not.toHaveBeenCalled()
    // La búsqueda cubre sólo los últimos 60 s, de ESA persona y función, en ESTE negocio.
    const donde = (prismaMock.toqueDeFuncionCerrada.findFirst.mock.calls[0][0] as any).where
    expect(donde).toMatchObject({ venueId: V, staffId: 'cstaff', featureCode: 'INVENTORY_TRACKING' })
    expect(donde.createdAt.gt).toEqual(new Date(ahora.getTime() - 60 * SEG))
  })

  it('el último toque fue hace 61 s: ya no cuenta como doble clic, se guarda', async () => {
    // La base (simulada) contesta según el filtro: sólo hay un toque, de hace 61 s.
    const hace61 = new Date(ahora.getTime() - 61 * SEG)
    prismaMock.toqueDeFuncionCerrada.findFirst.mockImplementation((({ where }: any) =>
      Promise.resolve(hace61 > where.createdAt.gt ? { id: 'ctoque' } : null)) as never)
    await registrarToqueCerrado(V, 'cstaff', 'INVENTORY_TRACKING', ahora)
    expect(prismaMock.toqueDeFuncionCerrada.create).toHaveBeenCalledTimes(1)
  })

  it('el mismo toque a los 30 s sí lo encuentra el filtro (la prueba de arriba no es un espejo de la anterior)', async () => {
    const hace30 = new Date(ahora.getTime() - 30 * SEG)
    prismaMock.toqueDeFuncionCerrada.findFirst.mockImplementation((({ where }: any) =>
      Promise.resolve(hace30 > where.createdAt.gt ? { id: 'ctoque' } : null)) as never)
    await registrarToqueCerrado(V, 'cstaff', 'INVENTORY_TRACKING', ahora)
    expect(prismaMock.toqueDeFuncionCerrada.create).not.toHaveBeenCalled()
  })

  it('sin persona (staffId null) también cuenta, y busca «sin persona»', async () => {
    await registrarToqueCerrado(V, null, 'INVENTORY_TRACKING', ahora)
    expect((prismaMock.toqueDeFuncionCerrada.findFirst.mock.calls[0][0] as any).where.staffId).toBeNull()
    expect(prismaMock.toqueDeFuncionCerrada.create).toHaveBeenCalledTimes(1)
  })

  it('con planes libres apagado no guarda nada ni lee nada (el 204 de la ruta, sin escribir; Codex b1d r1 #6)', async () => {
    mockListos = false
    await expect(registrarToqueCerrado(V, 'cstaff', 'INVENTORY_TRACKING', ahora)).resolves.toBeUndefined()
    expect(venueHasFeatureAccess).not.toHaveBeenCalled()
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    expect(prismaMock.toqueDeFuncionCerrada.create).not.toHaveBeenCalled()
  })

  it('una función que el negocio ya tiene hoy no se anota: la pregunta es al lector de acceso de la plataforma (Codex b1d r1 #6)', async () => {
    manda({ fuente: 'LOCAL', planId: 'BASICO_2', planName: 'Básico', rango: 1, featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'] })
    yaTiene('LOYALTY_PROGRAM', 'RESERVATIONS')
    await registrarToqueCerrado(V, 'cstaff', 'LOYALTY_PROGRAM', ahora)
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    expect(prismaMock.toqueDeFuncionCerrada.create).not.toHaveBeenCalled()
    expect(venueHasFeatureAccess).toHaveBeenCalledWith(V, 'LOYALTY_PROGRAM')
    // Una que no tiene sí se anota.
    await registrarToqueCerrado(V, 'cstaff', 'INVENTORY_TRACKING', ahora)
    expect(prismaMock.toqueDeFuncionCerrada.create).toHaveBeenCalledTimes(1)
  })

  it('una función comprada aparte (su plan, Gratis, no la trae) tampoco se anota (Codex b1d r2 #3)', async () => {
    yaTiene('INVENTORY_TRACKING')
    await registrarToqueCerrado(V, 'cstaff', 'INVENTORY_TRACKING', ahora)
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    expect(prismaMock.toqueDeFuncionCerrada.create).not.toHaveBeenCalled()
  })

  it('Comisiones con el módulo prendido (su plan no la trae): no se anota; la pregunta es la de Comisiones, módulo O plan (Codex b1d r3 #1)', async () => {
    ;(venueHasCommissionsAccess as jest.Mock).mockResolvedValue(true)
    await registrarToqueCerrado(V, 'cstaff', 'COMMISSIONS', ahora)
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    expect(prismaMock.toqueDeFuncionCerrada.create).not.toHaveBeenCalled()
    expect(venueHasCommissionsAccess).toHaveBeenCalledWith(V)
  })

  it('una función que no existe: 400 FUNCION_DESCONOCIDA y no guarda nada', async () => {
    await expect(registrarToqueCerrado(V, 'cstaff', 'NO_EXISTE', ahora)).rejects.toMatchObject({
      statusCode: 400,
      code: 'FUNCION_DESCONOCIDA',
      message: 'Esa función no existe.',
    })
    expect(prismaMock.toqueDeFuncionCerrada.create).not.toHaveBeenCalled()
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
  })
})

describe('sugerenciaDeSubida', () => {
  it('3 toques a una función del Premium: «Premium»', async () => {
    toques({ [SOLO_PREMIUM]: 3 })
    expect(await sugerenciaDeSubida(V, ahora)).toEqual({ planId: 'PREMIUM', planName: 'Premium' })
  })

  it('el nombre sale de la oferta vigente (si el plan se llama distinto, se dice con ese nombre)', async () => {
    ofertaConPlan(planes =>
      planes.map(p => (p.id === 'PREMIUM' ? { ...p, displayName: 'Premium Plus', features: [...p.features, SOLO_PREMIUM] } : p)),
    )
    toques({ [SOLO_PREMIUM]: 4 })
    expect(await sugerenciaDeSubida(V, ahora)).toEqual({ planId: 'PREMIUM', planName: 'Premium Plus' })
  })

  it('ronda 1 (M3): con días pagados que la compra no reemplaza (su 409), no se ofrece; si los reemplaza, sí; apagado, ni los lee', async () => {
    toques({ [SOLO_PREMIUM]: 3 })
    mockPagados.mockResolvedValue([{ planId: 'BASICO_2', stripeSubscriptionId: 'sub_1', hasta: new Date(ahora.getTime() + 9 * DIA) }])
    expect(await sugerenciaDeSubida(V, ahora)).toBeNull()
    expect(mockPagados).toHaveBeenCalledWith(V, ahora, expect.anything())
    expect(await sugerenciaDeSubida(V, ahora, 'sub_1')).toEqual({ planId: 'PREMIUM', planName: 'Premium' })
    mockListos = false
    mockPagados.mockClear()
    try {
      expect(await sugerenciaDeSubida(V, ahora)).toEqual({ planId: 'PREMIUM', planName: 'Premium' })
      expect(mockPagados).not.toHaveBeenCalled()
    } finally {
      mockListos = true
    }
  })

  it.each([
    ['PREPAGO', false],
    ['PRUEBA', true],
    ['CORTESIA', true],
  ])('con un contrato %s de otro plan, vivo, contesta lo que la compra (sólo el prepago la rechaza): se ofrece %s', async (tipo, sale) => {
    toques({ [SOLO_PREMIUM]: 3 })
    prismaMock.contratoLocal.findMany.mockResolvedValue([{ tipo, planId: 'BASICO_2' }] as never)
    expect(await sugerenciaDeSubida(V, ahora)).toEqual(sale ? { planId: 'PREMIUM', planName: 'Premium' } : null)
  })

  it('2 toques no alcanzan', async () => {
    toques({ [SOLO_PREMIUM]: 2 })
    expect(await sugerenciaDeSubida(V, ahora)).toBeNull()
  })

  it('sin toques: null', async () => {
    expect(await sugerenciaDeSubida(V, ahora)).toBeNull()
  })

  it('cuenta los últimos 30 días de ESTE negocio, agrupados por función', async () => {
    toques({ [SOLO_PREMIUM]: 3 })
    await sugerenciaDeSubida(V, ahora)
    expect(prismaMock.toqueDeFuncionCerrada.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ by: ['featureCode'], where: { venueId: V, createdAt: { gte: new Date(ahora.getTime() - 30 * DIA) } } }),
    )
  })

  it('una función que ya tiene (la trae su plan) no empuja a subir', async () => {
    manda({ fuente: 'LOCAL', planId: 'BASICO_2', planName: 'Básico', rango: 1, featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'] })
    yaTiene('LOYALTY_PROGRAM', 'RESERVATIONS')
    toques({ LOYALTY_PROGRAM: 5 })
    expect(await sugerenciaDeSubida(V, ahora)).toBeNull()
  })

  it('una función comprada aparte, o que conserva como cliente de antes, no empuja a subir (Codex b1d r2 #3)', async () => {
    yaTiene(SOLO_PREMIUM)
    toques({ [SOLO_PREMIUM]: 3 })
    expect(await sugerenciaDeSubida(V, ahora)).toBeNull()
    expect(venueHasFeatureAccess).toHaveBeenCalledWith(V, SOLO_PREMIUM)
  })

  it('Comisiones con el módulo prendido (su plan no la trae): no empuja a «Sube a Premium» (Codex b1d r3 #1)', async () => {
    ;(venueHasCommissionsAccess as jest.Mock).mockResolvedValue(true)
    toques({ COMMISSIONS: 5 })
    expect(await sugerenciaDeSubida(V, ahora)).toBeNull()
    // Sin el módulo, la misma función sí empuja al Premium (la trae su reparto).
    ;(venueHasCommissionsAccess as jest.Mock).mockResolvedValue(false)
    expect(await sugerenciaDeSubida(V, ahora)).toEqual({ planId: 'PREMIUM', planName: 'Premium' })
  })

  it('sólo pregunta por las funciones con 3 toques o más (una lectura por función candidata, no por toque)', async () => {
    toques({ [SOLO_PREMIUM]: 3, [SOLO_BASICO]: 2, OTRA_X: 1 })
    expect(await sugerenciaDeSubida(V, ahora)).toEqual({ planId: 'PREMIUM', planName: 'Premium' })
    expect((venueHasFeatureAccess as jest.Mock).mock.calls).toEqual([[V, SOLO_PREMIUM]])
  })

  it('sin contrato (Gratis) y sin tenerla: una función del Básico sí empuja al Básico', async () => {
    toques({ [SOLO_BASICO]: 3 })
    expect(await sugerenciaDeSubida(V, ahora)).toEqual({ planId: 'BASICO_2', planName: 'Básico' })
  })

  it('de varios planes que la traen, el de menor rango por encima del suyo', async () => {
    // La función la traen Pro y Premium: gana Pro, no Premium.
    ofertaConPlan(planes =>
      planes.map(p => (p.id === 'PRO' || p.id === 'PREMIUM' ? { ...p, features: [...p.features, 'FUNCION_NUEVA_Y'] } : p)),
    )
    toques({ FUNCION_NUEVA_Y: 3 })
    expect(await sugerenciaDeSubida(V, ahora)).toEqual({ planId: 'PRO', planName: 'Pro' })
  })

  it('(ola r6, H) como la compra se lo vendería a ELLA: si su versión del Básico no trae la función, el siguiente que sí (Pro)', async () => {
    ofertaConPlan(planes =>
      planes.map(p => (p.id === 'BASICO_2' || p.id === 'PRO' ? { ...p, features: [...p.features, 'FUNCION_NUEVA_W'] } : p)),
    )
    toques({ FUNCION_NUEVA_W: 3 })
    expect(await sugerenciaDeSubida(V, ahora)).toEqual({ planId: 'BASICO_2', planName: 'Básico' })
    // Es titular de un Básico de la versión 1 (sin la función): «Sube a Básico» no se la daría.
    mockEstado.mockResolvedValue({ alFin: null, obligacion: null })
    mockTitular.mockImplementation(async planId => (planId === 'BASICO_2' ? 1 : null))
    prismaMock.planOfferVersion.findFirst.mockResolvedValue({
      id: 'cv1',
      number: 1,
      status: 'SUPERSEDED',
      definition: definicionV2DePrueba(),
    } as never)
    try {
      expect(await sugerenciaDeSubida(V, ahora)).toEqual({ planId: 'PRO', planName: 'Pro' })
    } finally {
      mockEstado.mockResolvedValue(null)
      mockTitular.mockResolvedValue(null)
    }
  })

  it('nunca sugiere un plan de rango igual o menor al suyo', async () => {
    // Una función que sólo trae el Básico (rango 1): quien está en el Pro (rango 2) no baja al Básico.
    ofertaConPlan(planes => planes.map(p => (p.id === 'BASICO_2' ? { ...p, features: [...p.features, 'SOLO_BASICO_Z'] } : p)))
    manda({ fuente: 'LOCAL', planId: 'PRO', planName: 'Pro', rango: 2, featureCodes: ['OTRA_COSA'] })
    toques({ SOLO_BASICO_Z: 3 })
    expect(await sugerenciaDeSubida(V, ahora)).toBeNull()
    // Una que sólo trae su propio plan (rango igual): tampoco.
    ofertaConPlan(planes => planes.map(p => (p.id === 'PRO' ? { ...p, features: [...p.features, 'SOLO_PRO_Z'] } : p)))
    toques({ SOLO_PRO_Z: 3 })
    expect(await sugerenciaDeSubida(V, ahora)).toBeNull()
    // Y con el Premium (el más alto) no hay a dónde subir.
    manda({ fuente: 'LOCAL', planId: 'PREMIUM', planName: 'Premium', rango: 3, featureCodes: ['OTRA_COSA'] })
    toques({ [SOLO_PREMIUM]: 3 })
    expect(await sugerenciaDeSubida(V, ahora)).toBeNull()
  })

  it('los planes OCULTO y RETIRADO se saltan: se sugiere el siguiente en venta', async () => {
    for (const estado of ['OCULTO', 'RETIRADO']) {
      ofertaConPlan(planes =>
        planes.map(p =>
          p.id === 'PRO'
            ? { ...p, estado, features: [...p.features, 'FUNCION_NUEVA_Y'] }
            : p.id === 'PREMIUM'
              ? { ...p, features: [...p.features, 'FUNCION_NUEVA_Y'] }
              : p,
        ),
      )
      toques({ FUNCION_NUEVA_Y: 3 })
      expect(await sugerenciaDeSubida(V, ahora)).toEqual({ planId: 'PREMIUM', planName: 'Premium' })
    }
  })

  it('si el único plan que la trae no está en venta: null', async () => {
    ofertaConPlan(planes => planes.map(p => (p.id === 'PREMIUM' ? { ...p, estado: 'OCULTO', features: [...p.features, SOLO_PREMIUM] } : p)))
    toques({ [SOLO_PREMIUM]: 3 })
    expect(await sugerenciaDeSubida(V, ahora)).toBeNull()
  })
})
