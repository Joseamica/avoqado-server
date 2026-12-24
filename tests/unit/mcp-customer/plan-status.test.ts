import type { McpScope } from '@/mcp/scope'
import { prismaMock } from '@tests/__helpers__/setup'
import { definicionV2DePrueba, punteroA } from '@tests/__helpers__/planOfferFixtures'

let mockListos = false
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
const getPlanState = jest.fn()
jest.mock('@/services/dashboard/planState.service', () => ({ getPlanState: (...a: unknown[]) => getPlanState(...a) }))
jest.mock('@/mcp/guard', () => ({
  createGuard: (scope: McpScope) => ({
    venueFilter: (id: string) => {
      if (!scope.allowedVenueIds.includes(id)) throw new Error('ScopeError: venue out of scope')
      return { venueId: { in: [id] } }
    },
    requirePermission: jest.fn(),
  }),
}))
import { registerPlanAdminTools } from '@/mcp/tools/planAdmin'

const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const tools = new Map<string, { desc: string; handler: (a: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }> }>()
registerPlanAdminTools({ tool: (...a: any[]) => tools.set(a[0], { desc: a[1], handler: a[a.length - 1] }) } as never, scope)
const call = (venueId: string) => tools.get('get_venue_plan_status')!.handler({ venueId })
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

beforeEach(() => jest.clearAllMocks())

describe('get_venue_plan_status', () => {
  it('rejects a venue outside the caller scope without reading the plan', async () => {
    await expect(call('foreign')).rejects.toThrow('out of scope')
    expect(getPlanState).not.toHaveBeenCalled()
  })

  it('a venue that pays Premium by contract answers with that origin, not «sin plan»', async () => {
    getPlanState.mockResolvedValue({
      hasPlan: false,
      state: 'none',
      planTier: null,
      trialEndsAt: null,
      grandfathered: false,
      origin: {
        kind: 'CONTRACT',
        tier: 'PREMIUM',
        price: { base: 1723.28, gross: 1999, currency: 'MXN' },
        interval: 'month',
        currentPeriodEnd: '2026-10-28T00:00:00.000Z',
        cancelAt: null,
        contractId: 'contract_1',
        contractRevision: 3,
        subscriptionId: 'sub_hybrid',
        paymentIssue: null,
      },
      pauseOfferEligible: false,
    })

    const result = parse(await call('v1'))

    expect(getPlanState).toHaveBeenCalledWith('v1', { degradar: true, conBotones: true })
    // Exactly these origin fields, money in pesos; the internal ones (revision, subscription, payment issue) stay out.
    expect(result.origin).toEqual({
      kind: 'CONTRACT',
      tier: 'PREMIUM',
      price: { base: 1723.28, gross: 1999, currency: 'MXN' },
      interval: 'month',
      currentPeriodEnd: '2026-10-28T00:00:00.000Z',
      cancelAt: null,
      contractId: 'contract_1',
      discount: null,
    })
    expect(result.pauseOfferEligible).toBe(false)
    expect(result).toMatchObject({ venueId: 'v1', planTier: null, state: 'none' })
  })

  // C9 (Codex b1b r1 #9): con un plan local que manda (prueba, prepago, cortesía o prórroga), el bloque del contrato, que gana a origin.
  it('con un plan local que manda trae su bloque (tipo, plan, fin y fin de la gracia) sin cambiar los demás campos', async () => {
    getPlanState.mockResolvedValue({
      hasPlan: false,
      state: 'none',
      planTier: 'GRATIS',
      trialEndsAt: null,
      grandfathered: false,
      origin: null,
      planId: 'BASICO_2',
      planName: 'Básico',
      pagadoHasta: '2027-01-07T00:00:00.000Z',
      // R7: la de toda la cadena llega más lejos; el bloque trae la de su contrato.
      finDeGracia: '2027-02-10T00:00:00.000Z',
      planLocal: {
        tipo: 'PRUEBA',
        planId: 'BASICO_2',
        planName: 'Básico',
        hasta: '2027-01-07T00:00:00.000Z',
        finDeGracia: '2027-01-10T00:00:00.000Z',
      },
    })
    const r = parse(await call('v1'))
    expect(r.contratoLocal).toEqual({
      tipo: 'PRUEBA',
      planId: 'BASICO_2',
      planName: 'Básico',
      hasta: '2027-01-07T00:00:00.000Z',
      finDeGracia: '2027-01-10T00:00:00.000Z',
    })
    expect(r).toMatchObject({ venueId: 'v1', planTier: 'GRATIS', state: 'none', origin: null, grandfathered: false })
  })

  it('sin plan local la respuesta no trae el bloque', async () => {
    getPlanState.mockResolvedValue({ hasPlan: false, state: 'none', planTier: null, trialEndsAt: null, grandfathered: false, origin: null })
    expect(parse(await call('v1'))).not.toHaveProperty('contratoLocal')
  })

  it('la descripción dice que el bloque del plan local gana a origin', () => {
    expect(tools.get('get_venue_plan_status')!.desc).toMatch(/contratoLocal[^.]*gana[^.]*origin/i)
  })

  it('tells the assistant the plan can come from a subscription, a contract or a courtesy', () => {
    const desc = tools.get('get_venue_plan_status')!.desc
    expect(desc).toMatch(/suscripci/i)
    expect(desc).toMatch(/contrato/i)
    expect(desc).toMatch(/cortes/i)
  })

  // D5 (5-nov-2026): con un cupón vigente, el asistente también sabe lo que de verdad paga y hasta cuándo.
  it('un negocio con cupón de 30 % recibe lo que paga con descuento y hasta cuándo, además del precio de lista', async () => {
    getPlanState.mockResolvedValue({
      hasPlan: true,
      state: 'active',
      planTier: 'PRO',
      trialEndsAt: null,
      grandfathered: false,
      origin: {
        kind: 'CLASSIC',
        tier: 'PRO',
        price: { base: 999, gross: 1158.84, currency: 'MXN' },
        interval: 'month',
        currentPeriodEnd: '2026-12-05T17:00:00.000Z',
        cancelAt: null,
        contractId: null,
        contractRevision: null,
        subscriptionId: 'sub_1',
        paymentIssue: null,
        discount: { gross: 811.19, percentOff: 30, duration: 'repeating', endsAt: '2027-02-05T17:00:00.000Z' },
      },
      pauseOfferEligible: false,
    })
    const result = parse(await call('v1'))
    expect(result.origin).toMatchObject({
      price: { gross: 1158.84 },
      discount: { gross: 811.19, percentOff: 30, duration: 'repeating', endsAt: '2027-02-05T17:00:00.000Z' },
    })
    expect(tools.get('get_venue_plan_status')!.desc).toMatch(/cup[oó]n/i)
  })
})

describe('get_venue_plan_status · A7 (planes libres)', () => {
  const base = {
    hasPlan: true,
    state: 'active',
    planTier: 'PRO',
    planName: 'Plan Avoqado Pro',
    trialEndsAt: null,
    grandfathered: false,
    origin: null,
  }
  const pointer = prismaMock.planOfferPointer.findUnique as jest.Mock
  afterEach(() => pointer.mockReset())

  it('con una v2 vigente trae el plan por su id y con el nombre de la vigente', async () => {
    const d = definicionV2DePrueba()
    d.planes[2].displayName = 'Pro Plus'
    pointer.mockResolvedValue(punteroA('ver_v4', 4, d))
    getPlanState.mockResolvedValue(base)
    expect(parse(await call('v1'))).toMatchObject({ planTier: 'PRO', planId: 'PRO', planName: 'Pro Plus' })
  })

  it('con la v1 la respuesta no cambia: sin planId ni planName', async () => {
    pointer.mockResolvedValue(null)
    getPlanState.mockResolvedValue(base)
    const r = parse(await call('v1'))
    expect(r).not.toHaveProperty('planId')
    expect(r).not.toHaveProperty('planName')
  })
})

describe('get_venue_plan_status · E9 (la tarjeta guardada y «pagado hasta»)', () => {
  const FIN = '2027-01-05T05:59:00.000Z' // 4-ene a las 23:59 de Ciudad de México
  const base = { hasPlan: false, state: 'none', planTier: null, trialEndsAt: null, grandfathered: false, origin: null }
  beforeEach(() => {
    prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
    mockListos = true
  })
  afterEach(() => {
    mockListos = false
  })

  // Revisión de la ola r1, M3: con el interruptor apagado, la respuesta es la de develop (sin «pagado hasta»), aunque el negocio
  // tenga un contrato nuevo (uno que quedó de cuando estuvo prendido).
  it('M3: con el interruptor apagado no trae pagadoHasta, como develop', async () => {
    mockListos = false
    getPlanState.mockResolvedValue({ ...base, pagadoHasta: FIN })
    const r = parse(await call('v1'))
    expect(r).not.toHaveProperty('pagadoHasta')
    expect(r).not.toHaveProperty('cobroAlVencer')
    expect(prismaMock.venue.findUnique).not.toHaveBeenCalled()
  })

  it('la tool registrada responde cobroAlVencer, con el importe en pesos y las fechas en la hora del negocio', async () => {
    getPlanState.mockResolvedValue({
      ...base,
      pagadoHasta: FIN,
      cobroAlVencer: {
        estado: 'PENDIENTE',
        planName: 'Pro',
        intervalo: 'MONTHLY',
        marca: 'visa',
        ultimos4: '2761',
        seCobraEl: FIN,
        importeCents: 115884,
      },
    })
    const r = parse(await call('v1'))
    expect(r.cobroAlVencer).toEqual({
      estado: 'PENDIENTE',
      planName: 'Pro',
      intervalo: 'MONTHLY',
      marca: 'visa',
      ultimos4: '2761',
      seCobraEl: '2027-01-04 23:59',
      importe: 1158.84,
    })
    expect(r.pagadoHasta).toBe('2027-01-04 23:58')
    expect(prismaMock.venue.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'v1' } }))
  })

  it('sin tarjeta guardada viene null; sin contrato nuevo, ni la llave', async () => {
    getPlanState.mockResolvedValue({ ...base, pagadoHasta: FIN, cobroAlVencer: null })
    expect(parse(await call('v1'))).toMatchObject({ cobroAlVencer: null, pagadoHasta: '2027-01-04 23:58' })

    getPlanState.mockResolvedValue(base)
    const r = parse(await call('v1'))
    expect(r).not.toHaveProperty('cobroAlVencer')
    expect(r).not.toHaveProperty('pagadoHasta')
    expect(r).not.toHaveProperty('obligacion')
  })

  it('ola E r4: obligacion dice lo que autorizó pagar aparte del plan que usa hoy, con fechas en la hora del negocio', async () => {
    const HASTA = '2027-01-08T05:59:00.000Z'
    getPlanState.mockResolvedValue({
      ...base,
      pagadoHasta: FIN,
      cobroAlVencer: null,
      obligacion: {
        tipo: 'SUSCRIPCION',
        id: 'chibrido0000000000000001',
        revision: 4,
        planId: 'BASICO_2',
        planName: 'Básico',
        intervalo: 'MONTHLY',
        importeCents: 57884,
        estado: 'FALLO',
        seCobraEl: FIN,
        hasta: HASTA,
        sigueHasta: null,
      },
    })
    expect(parse(await call('v1')).obligacion).toEqual({
      tipo: 'SUSCRIPCION',
      // Codex b2-s2 r1 #8: la identidad y la revisión que el panel manda al quitar la tarjeta, también por el MCP.
      id: 'chibrido0000000000000001',
      revision: 4,
      planId: 'BASICO_2',
      planName: 'Básico',
      intervalo: 'MONTHLY',
      // Ola r5 (D): en pesos con IVA, como todo el MCP.
      importe: 578.84,
      estado: 'FALLO',
      seCobraEl: '2027-01-04 23:59',
      hasta: '2027-01-07 23:58',
      sigueHasta: null,
    })
    // B4 P6: hasta cuándo llega lo que ya pagó de ese plan, también en la hora del negocio.
    getPlanState.mockResolvedValue({ ...base, pagadoHasta: FIN, obligacion: { tipo: 'SUSCRIPCION', seCobraEl: FIN, sigueHasta: FIN } })
    expect(parse(await call('v1')).obligacion).toMatchObject({ sigueHasta: '2027-01-04 23:58' })
    getPlanState.mockResolvedValue({ ...base, pagadoHasta: FIN, obligacion: null })
    expect(parse(await call('v1'))).toMatchObject({ obligacion: null })
  })

  // El fin guardado es el primer instante SIN acceso: Claude repite la fecha tal cual, así que sale el último momento CON acceso.
  it.each([
    ['America/Mexico_City', '2027-01-23T06:00:00.000Z', '2027-01-26T06:00:00.000Z', '2027-01-22 23:59', '2027-01-25 23:59'],
    ['America/Mexico_City', '2027-01-22T21:00:00.000Z', '2027-01-25T21:00:00.000Z', '2027-01-22 14:59', '2027-01-25 14:59'],
    ['America/Tijuana', '2027-01-23T08:00:00.000Z', '2027-01-26T08:00:00.000Z', '2027-01-22 23:59', '2027-01-25 23:59'],
    ['America/Tijuana', '2027-01-22T23:00:00.000Z', '2027-01-25T23:00:00.000Z', '2027-01-22 14:59', '2027-01-25 14:59'],
  ])('en %s, un fin %s sale en la hora del negocio y con un milisegundo menos', async (timezone, fin, gracia, hasta, finDeGracia) => {
    prismaMock.venue.findUnique.mockResolvedValue({ timezone })
    const planLocal = { tipo: 'CORTESIA', planId: 'PREMIUM', planName: 'Premium', hasta: fin, finDeGracia: gracia }
    getPlanState.mockResolvedValue({ ...base, planLocal })
    expect(parse(await call('v1')).contratoLocal).toEqual({ ...planLocal, hasta, finDeGracia })
    getPlanState.mockResolvedValue({ ...base, pagadoHasta: fin })
    expect(parse(await call('v1')).pagadoHasta).toBe(hasta)
    getPlanState.mockResolvedValue({ ...base, obligacion: { tipo: 'APUNTE', seCobraEl: fin, hasta: gracia, sigueHasta: fin } })
    expect(parse(await call('v1')).obligacion).toMatchObject({ hasta: finDeGracia, sigueHasta: hasta })
  })

  it('con el interruptor apagado, contratoLocal sale como hoy (UTC, sin leer el negocio)', async () => {
    mockListos = false
    const planLocal = {
      tipo: 'CORTESIA',
      planId: 'PREMIUM',
      planName: 'Premium',
      hasta: '2027-01-23T06:00:00.000Z',
      finDeGracia: '2027-01-26T06:00:00.000Z',
    }
    getPlanState.mockResolvedValue({ ...base, planLocal })
    expect(parse(await call('v1')).contratoLocal).toEqual(planLocal)
    expect(prismaMock.venue.findUnique).not.toHaveBeenCalled()
  })

  it('Codex d3a r3 #2: pasaAGratisEl dice el día en que pasa a Gratis si nada lo renueva, en la hora del negocio', async () => {
    getPlanState.mockResolvedValue({ ...base, pagadoHasta: FIN, pasaAGratisEl: '2027-01-08T05:59:59.999Z' })
    expect(parse(await call('v1')).pasaAGratisEl).toBe('2027-01-07 23:59')
    getPlanState.mockResolvedValue({ ...base, pagadoHasta: FIN, pasaAGratisEl: null })
    expect(parse(await call('v1'))).toMatchObject({ pasaAGratisEl: null })
  })

  it('pasarAGratis dice si hoy puede quedarse sólo con algunas funciones y hasta cuándo, en la hora del negocio', async () => {
    const pasarAGratis = {
      como: 'ESPERAR',
      motivo: 'CUANDO_TERMINE',
      planName: 'Pro',
      subscriptionId: null,
      seRenueva: false,
      termina: '2027-01-05T06:00:00.000Z',
      eligeHasta: '2027-01-08T06:00:00.000Z',
      cambiaHasta: null,
    }
    getPlanState.mockResolvedValue({ ...base, pasarAGratis })
    expect(parse(await call('v1')).pasarAGratis).toEqual({
      como: 'ESPERAR',
      motivo: 'CUANDO_TERMINE',
      planName: 'Pro',
      seRenueva: false,
      termina: '2027-01-04 23:59',
      eligeHasta: '2027-01-07 23:59',
      cambiaHasta: null,
    })
    getPlanState.mockResolvedValue({ ...base, pasarAGratis: { ...pasarAGratis, cambiaHasta: '2027-01-04T18:00:00.000Z' } })
    expect(parse(await call('v1')).pasarAGratis.cambiaHasta).toBe('2027-01-04 11:59')
    getPlanState.mockResolvedValue({ ...base, pasarAGratis: null })
    expect(parse(await call('v1'))).toMatchObject({ pasarAGratis: null })
    getPlanState.mockResolvedValue({ ...base })
    expect(parse(await call('v1'))).not.toHaveProperty('pasarAGratis')
  })

  it('B2-S2: pagaDoce dice por dónde se pagan 12 meses, con el importe en pesos con IVA si ya se sabe', async () => {
    getPlanState.mockResolvedValue({
      ...base,
      pagadoHasta: FIN,
      pagaDoce: { via: 'APUNTE', planId: 'PRO', planName: 'Pro', importeCents: 1158840 },
    })
    expect(parse(await call('v1')).pagaDoce).toEqual({ via: 'APUNTE', planId: 'PRO', planName: 'Pro', importe: 11588.4 })
    getPlanState.mockResolvedValue({
      ...base,
      pagadoHasta: FIN,
      pagaDoce: { via: 'COMPRA', planId: 'PRO', planName: 'Pro', importeCents: null },
    })
    expect(parse(await call('v1')).pagaDoce).toEqual({ via: 'COMPRA', planId: 'PRO', planName: 'Pro', importe: null })
    getPlanState.mockResolvedValue({ ...base, pagadoHasta: FIN, pagaDoce: null })
    expect(parse(await call('v1'))).toMatchObject({ pagaDoce: null })
    getPlanState.mockResolvedValue({ ...base })
    expect(parse(await call('v1'))).not.toHaveProperty('pagaDoce')
  })

  it('B2-S2: modoDelPlan dice si «Tu plan» es el nuevo, el clásico o no se pudo leer; sin él, la llave no viene', async () => {
    for (const modo of ['LIBRES', 'CLASICO', 'DESCONOCIDO'] as const) {
      getPlanState.mockResolvedValue({ ...base, modoDelPlan: modo })
      expect(parse(await call('v1')).modoDelPlan).toBe(modo)
    }
    getPlanState.mockResolvedValue({ ...base })
    expect(parse(await call('v1'))).not.toHaveProperty('modoDelPlan')
  })

  it('ola E r4: con el interruptor apagado, ni la llave obligacion (como develop)', async () => {
    mockListos = false
    getPlanState.mockResolvedValue({
      ...base,
      obligacion: { tipo: 'APUNTE', planId: 'PRO', estado: 'AL_DIA', seCobraEl: FIN, hasta: null },
    })
    const r = parse(await call('v1'))
    expect(r).not.toHaveProperty('obligacion')
    expect(prismaMock.venue.findUnique).not.toHaveBeenCalled()
  })
})

// Coherencia B1 r1 #4: un plan v2 pagado con tarjeta llega como origin CONTRACT con su planId, su precio y su intervalo (lo pone
// getPlanState sólo con el interruptor prendido); la tool lo pasa tal cual y la descripción lo explica sólo prendido.
describe('get_venue_plan_status · coherencia #4 (plan v2 con tarjeta)', () => {
  it('trae origin CONTRACT con su planId, el precio en pesos y el intervalo anual', async () => {
    getPlanState.mockResolvedValue({
      hasPlan: false,
      state: 'none',
      planTier: null,
      trialEndsAt: null,
      grandfathered: false,
      planId: 'PLUS_2',
      planName: 'Plus',
      origin: {
        kind: 'CONTRACT',
        tier: null,
        price: { base: 9990, gross: 11588.4, currency: 'MXN' },
        interval: 'year',
        currentPeriodEnd: '2027-01-05T05:59:00.000Z',
        cancelAt: null,
        contractId: 'chibrido0000000000000044',
        contractRevision: 2,
        subscriptionId: 'sub_v2',
        paymentIssue: null,
        planId: 'PLUS_2',
      },
    })
    const r = parse(await call('v1'))
    expect(r.origin).toEqual({
      kind: 'CONTRACT',
      tier: null,
      price: { base: 9990, gross: 11588.4, currency: 'MXN' },
      interval: 'year',
      currentPeriodEnd: '2027-01-05T05:59:00.000Z',
      cancelAt: null,
      contractId: 'chibrido0000000000000044',
      discount: null,
      planId: 'PLUS_2',
    })
    expect(r).toMatchObject({ planId: 'PLUS_2', planName: 'Plus' })
  })

  it('un origen sin planId (todo lo de hoy) no trae la llave', async () => {
    getPlanState.mockResolvedValue({
      hasPlan: false,
      state: 'none',
      planTier: null,
      trialEndsAt: null,
      grandfathered: false,
      origin: { kind: 'NONE', tier: null },
    })
    expect(parse(await call('v1')).origin).not.toHaveProperty('planId')
  })

  it('la descripción lo explica sólo prendido', () => {
    const desc = () => {
      const m = new Map<string, { desc: string }>()
      registerPlanAdminTools({ tool: (...a: any[]) => m.set(a[0], { desc: a[1] }) } as never, scope)
      return m.get('get_venue_plan_status')!.desc
    }
    mockListos = true
    try {
      expect(desc()).toContain('Un plan pagado con tarjeta trae origin CONTRACT con su planId')
    } finally {
      mockListos = false
    }
    expect(desc()).not.toContain('Un plan pagado con tarjeta')
  })
})

// Codex b1e r1 #5 (garantía 5): con el interruptor apagado, la descripción es la de develop byte por byte (el catálogo lo lee todo
// cliente conectado). Las frases de planes libres sólo salen prendido.
describe('get_venue_plan_status · la descripción con el interruptor', () => {
  const DE_DEVELOP =
    'Estado del plan de un negocio al que tienes acceso. El plan puede venir de una suscripción clásica, de un contrato de campaña o de una cortesía (prueba o plan regalado): origin dice cuál (kind CLASSIC, CONTRACT, COMP o NONE si no hay plan), con su nivel (tier PRO o PREMIUM), su precio en pesos con IVA (gross) y sin IVA (base) por cada periodo, el periodo (interval: month = al mes, year = al año), hasta cuándo está pagado (currentPeriodEnd), cuándo deja de renovarse si ya se programó (cancelAt) y el contrato (contractId) cuando viene de uno. Si paga con un cupón, discount trae lo que de verdad paga en pesos con IVA (gross), el porcentaje (percentOff), si es de una vez, por meses o sin fin (duration) y hasta cuándo dura (endsAt); price sigue siendo el precio sin descuento. Lee origin primero: planTier y state no cuentan los contratos, así que un negocio que paga Premium por contrato trae planTier null y state none, pero origin CONTRACT con tier PREMIUM. También dice si el negocio es GRANDFATHERED (exento del tope de usuarios de Gratis y de todos los muros de pago), cuándo termina una prueba (trialEndsAt) y, con más planes que Gratis, Pro y Premium, el plan por su id y su nombre (planId, planName). Si un plan local manda (una prueba gratis sin tarjeta, un prepago, una cortesía o una prórroga), contratoLocal trae su tipo (PRUEBA, PREPAGO, CORTESIA o PRORROGA), el plan (planId, planName), hasta cuándo dura (hasta) y hasta cuándo sigue con acceso por la gracia de 3 días (finDeGracia); cuando viene, contratoLocal gana a origin y a planTier: ése es el plan que el negocio usa hoy. Responde «¿en qué plan está este negocio? ¿cuánto paga y hasta cuándo? ¿está grandfathered? ¿cuándo termina su prueba?». Pasa venueId. Sólo lectura: no cambia el plan, la exención ni la prueba.'
  const registrar = () => {
    const m = new Map<string, { desc: string }>()
    registerPlanAdminTools({ tool: (...a: any[]) => m.set(a[0], { desc: a[1] }) } as never, scope)
    return m.get('get_venue_plan_status')!.desc
  }
  afterEach(() => {
    mockListos = false
  })

  it('apagado: idéntica a la de develop', () => {
    mockListos = false
    expect(registrar()).toBe(DE_DEVELOP)
  })

  it('prendido: agrega pagadoHasta y cobroAlVencer', () => {
    mockListos = true
    const desc = registrar()
    expect(desc).toContain('Con planes libres, pagadoHasta dice hasta cuándo está cubierto')
    expect(desc).toContain(
      'pagadoHasta, contratoLocal.hasta, contratoLocal.finDeGracia, obligacion.hasta y obligacion.sigueHasta dicen el último momento de cada tramo (lo cubierto, el contrato y su gracia)',
    )
    // La descripción explica la tarjeta guardada (sólo prendido: apagado es la de develop).
    expect(desc).toMatch(/cobroAlVencer[^.]*tarjeta/i)
    expect(desc).toMatch(/pasarAGratis dice si el negocio puede pasar a Gratis y conservar sólo algunas funciones/)
    expect(desc).toMatch(/obligacion dice lo que el negocio autorizó pagar/)
    expect(desc).toMatch(/lo que ya pagó \(o su prueba\) de ese plan \(sigueHasta;/)
    // B4 P6 (founder, 22-dic): suspendida no se cobra, y esa fecha viene null.
    expect(desc).toMatch(/seCobraEl es null [^;]*sucursal está suspendida/)
    expect(desc.endsWith('Sólo lectura: no cambia el plan, la exención ni la prueba.')).toBe(true)
  })
})
