/**
 * Ola E r6, seguimiento: los candados que decían «plan Pro» escrito a mano (tarjetas de regalo, pases, ligas por prenda, pantalla de
 * cocina, reportes avanzados, pago al personal) y, desde B4 P5, los que decían «PRO», «PREMIUM» o «Premium» (delivery, pantalla del
 * cliente, campañas, tiempos de servicio, corte de caja, comisiones). Con planes libres (el interruptor y una v2 vigente) nombran el
 * plan que la compra le vendería a ESE negocio; apagado o con la v1, el texto de develop byte por byte (las cadenas de abajo son las de
 * develop, copiadas).
 */
let mockListos = false
jest.mock('@/services/billing/planesLibresListos', () => ({
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
/** La oferta vigente: `null` es la v1; si truena, no se pudo leer. */
const mockV2 = jest.fn()
jest.mock('@/services/billing/planOffer', () => ({
  ...jest.requireActual('@/services/billing/planOffer'),
  versionQueCobra: () => mockV2(),
}))
const mockSirve = jest.fn()
jest.mock('@/services/planesLibres/planQueLeSirve', () => ({
  primerPlanQueLeSirve: (...a: unknown[]) => mockSirve(...a),
}))
// Para las salidas de verdad (al final): nadie tiene la función, y el enlace de Rappi es válido y se cae por el plan.
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: async () => false,
  organizationHasFeatureAccess: async () => false,
  venuesWithCommissionsAccess: async () => new Set(),
}))
jest.mock('@/services/delivery-channels/providers/rappi/rappi.connect', () => ({
  ...jest.requireActual('@/services/delivery-channels/providers/rappi/rappi.connect'),
  depsDesdeEnv: async () => ({}),
  leerFirma: () => 'intento',
  revalidarRappi: async () => 'PLAN_REQUIRED',
}))

import { prismaMock } from '@tests/__helpers__/setup'
import * as rappi from '@/controllers/delivery-channels/rappi.oauth.controller'
import * as uber from '@/controllers/delivery-channels/uber.oauth.controller'
import { mensajePlanDeTarjetas } from '@/middlewares/giftCardsPlan.middleware'
import { mensajeSinPlanDeTarjetas } from '@/services/giftCards/giftCardSettings.service'
import { mensajePlanDePases } from '@/routes/dashboard/passIntegrations.routes'
import { mensajeLigasPorPrenda } from '@/services/dashboard/paymentLink.service'
import { mensajePantallaSinPlan } from '@/services/dashboard/printStation.dashboard.service'
import { respuestaRangoFueraDelPlan } from '@/services/dashboard/salesSummaryPlanRange'
import { mensajeCompararSinPlan } from '@/services/dashboard/salesSummaryComparar'
import { comoSeConsigueElPlan } from '@/services/dashboard/staffPay/textos'
import * as intentosDeUber from '@/services/delivery-channels/core/deliveryConnectIntent.service'
import { authorizeAssetPlan } from '@/services/customer-display/customerDisplayAsset.service'
import {
  mensajePromosSinPlan,
  previewCustomerDisplay,
  saveCustomerDisplayDesign,
} from '@/services/customer-display/customerDisplayDesign.service'
import { enqueueCampaign, mensajeCampanasSinPlan } from '@/services/marketing/campaignEnqueue.service'
import {
  mensajeTiemposSinPlan,
  putOrganizationServiceCourses,
  putVenueServiceCourses,
  setKitchenRelease,
} from '@/services/service-courses/serviceCourse.service'
import { DEFAULT_SERVICE_COURSES } from '@/services/service-courses/serviceCourseContract'
import { mensajeCorteSinPlan, updateVenueSettings } from '@/services/dashboard/venueSettings.dashboard.service'
import { notaSinComisiones, registerCommissionTools } from '@/mcp/tools/commissions'
import { registerServiceCourseTools } from '@/mcp/tools/serviceCourses'

const CODIGOS = [
  'GIFT_CARDS',
  'AGGREGATOR_PASSES',
  'PRODUCT_VARIANTS',
  'KITCHEN_DISPLAY',
  'ADVANCED_REPORTS',
  'SERVICE_PAY',
  'DELIVERY_CHANNELS',
  'CUSTOMER_DISPLAY_PROMOS',
  'CUSTOMER_CAMPAIGNS',
  'TABLE_SERVICE',
  'CASH_RECONCILIATION',
  'COMMISSIONS',
]
const v2 = (features: string[], delGratis: string[] = []) => ({
  number: 3,
  versionId: 'cv2',
  respaldo: false,
  definition: {
    schemaVersion: 2,
    planes: [
      { id: 'FREE', displayName: 'Inicial', rango: 0, estado: 'EN_VENTA', features: delGratis, usuarios: 2 },
      { id: 'PLUS', displayName: 'Plus', rango: 1, estado: 'EN_VENTA', features, usuarios: 3 },
    ],
  },
})
const V = 'cvenue00000000000000000001'

const CASOS: Array<[string, () => Promise<string>, string, RegExp, RegExp, RegExp]> = [
  [
    'tarjetas de regalo (vender)',
    () => mensajePlanDeTarjetas(V),
    'Las tarjetas de regalo vienen en el plan Pro, o se pueden contratar como función suelta. Pídele al dueño del negocio que las active desde el dashboard (Configuración → Plan).',
    /vienen en el plan Plus, o se pueden contratar/,
    /no vienen en tu plan\. Escríbenos/,
    /ya no se incluyen en los planes/,
  ],
  [
    'tarjetas de regalo (prender)',
    () => mensajeSinPlanDeTarjetas(V),
    'Las tarjetas de regalo vienen en el plan Pro o como función suelta. Revísalo en tu panel: Ajustes › Plan.',
    /vienen en el plan Plus o como función suelta/,
    /no vienen en tu plan\. Escríbenos/,
    /ya no se incluyen en los planes/,
  ],
  [
    'pases',
    () => mensajePlanDePases(V),
    'Los pases de TotalPass y Wellhub vienen en el plan Pro, o como función suelta a $199 MXN al mes. Pídele al dueño del negocio que los active desde el dashboard (Configuración → Plan).',
    /vienen en el plan Plus, o como función suelta/,
    /no vienen en tu plan\. Escríbenos/,
    /ya no se incluyen en los planes/,
  ],
  [
    'ligas por prenda',
    () => mensajeLigasPorPrenda(V),
    'Las ligas por prenda son del plan Pro',
    /^Las ligas por prenda son del plan Plus$/,
    /no vienen en tu plan\. Escríbenos/,
    /ya no se incluyen en los planes/,
  ],
  [
    'pantalla de cocina',
    () => mensajePantallaSinPlan(V),
    'La pantalla de cocina es del plan Pro. Mejora tu plan para prenderla.',
    /es del plan Plus\. Mejora tu plan/,
    /no viene en tu plan\. Escríbenos/,
    /ya no se incluye en los planes/,
  ],
  [
    'histórico de ventas',
    async () => (await respuestaRangoFueraDelPlan(V)).message,
    'El histórico de ventas requiere el plan Pro. El plan Gratis incluye el resumen de ventas de hoy.',
    /requiere el plan Plus\. El plan Inicial incluye/,
    /no viene en tu plan\. Escríbenos.*El plan Inicial incluye/,
    /ya no se incluye en los planes\. El plan Inicial incluye/,
  ],
  [
    'comparar periodos',
    () => mensajeCompararSinPlan(V),
    'Comparar con otro periodo requiere el plan Pro.',
    /requiere el plan Plus\.$/,
    /no viene en tu plan\. Escríbenos/,
    /ya no se incluye en los planes/,
  ],
  [
    'pago al personal',
    () => comoSeConsigueElPlan(V),
    'viene en el plan Pro o se contrata suelto por sucursal',
    /^viene en el plan Plus o se contrata suelto/,
    /escríbenos/,
    /ya no se incluye en los planes/,
  ],
  [
    'delivery (las páginas de Uber y de Rappi)',
    () => intentosDeUber.mensajeDeliverySinPlan(V),
    'El envío a domicilio requiere el plan PREMIUM. Actívalo en el dashboard (Configuración → Plan) y genera un enlace nuevo.',
    /requiere el plan Plus\. Actívalo en el dashboard/,
    /no está en tu plan\. Escríbenos/,
    /ya no se incluye en los planes/,
  ],
  [
    'promociones de la pantalla del cliente',
    () => mensajePromosSinPlan(V),
    'Las promociones en reposo son del plan PRO.',
    /^Las promociones en reposo son del plan Plus\.$/,
    /no vienen en tu plan\. Escríbenos/,
    /ya no se incluyen en los planes/,
  ],
  [
    'campañas de correo',
    () => mensajeCampanasSinPlan(V),
    'Las campañas de correo requieren el plan PRO. Actualiza el plan del negocio para poder mandar campañas.',
    /requieren el plan Plus\. Actualiza el plan/,
    /no vienen en tu plan\. Escríbenos/,
    /ya no se incluyen en los planes/,
  ],
  [
    'tiempos de servicio',
    () => mensajeTiemposSinPlan(V),
    'Los tiempos de servicio requieren Pro o acceso a Mesas',
    /^Los tiempos de servicio requieren Plus o acceso a Mesas$/,
    /no vienen en tu plan\. Escríbenos/,
    /ya no se incluyen en los planes/,
  ],
  [
    'conteo de efectivo en el corte',
    () => mensajeCorteSinPlan(V),
    'Cash reconciliation requires an eligible PRO plan or explicit grant.',
    /^El conteo de efectivo en cada corte es del plan Plus\. Mejora tu plan/,
    /no viene en tu plan\. Escríbenos/,
    /ya no se incluye en los planes/,
  ],
  [
    'comisiones (asistente)',
    () => notaSinComisiones(V),
    'Ningún venue en tu alcance tiene commissions:read Y el plan/módulo de comisiones (requiere Premium o el módulo COMMISSIONS).',
    /plan\/módulo de comisiones \(requiere Plus o el módulo COMMISSIONS\)\.$/,
    /plan\/módulo de comisiones \(las comisiones no vienen en tu plan: escríbenos para agregarlas\)\.$/,
    /plan\/módulo de comisiones \(las comisiones ya no se incluyen en los planes/,
  ],
]

beforeEach(() => {
  mockListos = false
  mockV2.mockReset().mockResolvedValue(v2(CODIGOS))
  mockSirve.mockReset().mockResolvedValue({ id: 'PLUS', displayName: 'Plus' })
})

describe('candados con «plan Pro»: el plan que la compra le vendería a ese negocio (ola r6, seguimiento)', () => {
  it.each(CASOS)('%s · apagado (aun con una v2): el texto de develop, byte por byte, sin leer la oferta', async (_n, f, develop) => {
    await expect(f()).resolves.toBe(develop)
    expect(mockV2).not.toHaveBeenCalled()
    expect(mockSirve).not.toHaveBeenCalled()
  })

  it.each(CASOS)('%s · prendido con la v1: el texto de develop', async (_n, f, develop) => {
    mockListos = true
    mockV2.mockResolvedValue(null)
    await expect(f()).resolves.toBe(develop)
  })

  it.each(CASOS)('%s · prendido con una v2: el plan que la compra le vendería a ese negocio', async (_n, f, _d, conPlan) => {
    mockListos = true
    await expect(f()).resolves.toMatch(conPlan)
    expect(mockSirve).toHaveBeenCalledWith(expect.anything(), V, expect.any(Function))
  })

  it.each(CASOS)('%s · prendido con una v2 que no le vende ninguno: «Escríbenos»', async (_n, f, _d, _c, escribenos) => {
    mockListos = true
    mockSirve.mockResolvedValue(null)
    await expect(f()).resolves.toMatch(escribenos)
  })

  it.each(CASOS)('%s · prendido con una v2 donde ningún plan en venta la trae: ya no se incluye', async (_n, f, _d, _c, _e, retirada) => {
    mockListos = true
    mockV2.mockResolvedValue(v2([]))
    await expect(f()).resolves.toMatch(retirada)
  })

  // Su texto de develop está en inglés: con planes libres, no tener un plan que nombrar también se dice en español.
  it.each<[string, () => unknown]>([
    ['la trae el plan gratis', () => mockV2.mockResolvedValue(v2([], ['CASH_RECONCILIATION']))],
    ['la oferta no se puede leer', () => mockV2.mockRejectedValue(new Error('sin base'))],
  ])('conteo de efectivo en el corte · prendido y %s: «Escríbenos», no el inglés', async (_n, preparar) => {
    mockListos = true
    preparar()
    await expect(mensajeCorteSinPlan(V)).resolves.toBe(
      'El conteo de efectivo en cada corte no viene en tu plan. Escríbenos para agregarlo.',
    )
  })

  it('pago al personal sin una sede (la organización): con planes libres no nombra un plan; apagado, el de develop', async () => {
    await expect(comoSeConsigueElPlan()).resolves.toBe('viene en el plan Pro o se contrata suelto por sucursal')
    mockListos = true
    await expect(comoSeConsigueElPlan()).resolves.toBe('viene en los planes de pago o se contrata suelto por sucursal')
    mockV2.mockResolvedValue(null)
    await expect(comoSeConsigueElPlan()).resolves.toBe('viene en el plan Pro o se contrata suelto por sucursal')
  })

  it.each([
    [
      'los tiempos de servicio de una organización',
      () => mensajeTiemposSinPlan(),
      'Los tiempos de servicio requieren Pro o acceso a Mesas',
      'Los tiempos de servicio vienen en los planes de pago o con acceso a Mesas',
    ],
    [
      'las comisiones de varias sucursales',
      () => notaSinComisiones(undefined),
      'Ningún venue en tu alcance tiene commissions:read Y el plan/módulo de comisiones (requiere Premium o el módulo COMMISSIONS).',
      'Ningún venue en tu alcance tiene commissions:read Y el plan/módulo de comisiones (las comisiones vienen en los planes de pago o con el módulo COMMISSIONS).',
    ],
  ])('%s: con planes libres no nombra un plan; apagado o con la v1, el de develop', async (_n, f, develop, sinNombre) => {
    await expect(f()).resolves.toBe(develop)
    mockListos = true
    await expect(f()).resolves.toBe(sinNombre)
    mockV2.mockResolvedValue(null)
    await expect(f()).resolves.toBe(develop)
    expect(mockSirve).not.toHaveBeenCalled()
  })
})

/** Lo que dice de verdad cada candado de B4 P5: el 403, la página o la herramienta, y con SU negocio (no sólo la frase suelta). */
describe('B4 P5: la frase sale por cada candado, con el plan de SU negocio', () => {
  const delivery = (plan: string) =>
    `El envío a domicilio requiere el plan ${plan}. Actívalo en el dashboard (Configuración → Plan) y genera un enlace nuevo.`
  const promos = (plan: string) => `Las promociones en reposo son del plan ${plan}.`
  const tiempos = (plan: string) => `Los tiempos de servicio requieren ${plan} o acceso a Mesas`
  const comisiones = (que: string) => `Ningún venue en tu alcance tiene commissions:read Y el plan/módulo de comisiones (${que}).`
  const CORTE_DEVELOP = 'Cash reconciliation requires an eligible PRO plan or explicit grant.'

  /** El renglón rojo de la página que recibe el comerciante. */
  const pagina = async (paso: (req: never, res: never) => Promise<void>) => {
    const res: Record<string, jest.Mock> = {}
    for (const k of ['status', 'send', 'redirect', 'getHeader']) res[k] = jest.fn(() => res)
    await paso({ query: {}, body: {} } as never, res as never)
    return /<p class="bad">(.*?)<\/p>/.exec(String(res.send.mock.calls.at(-1)?.[0]))?.[1] ?? ''
  }
  const rechazo = (p: Promise<unknown>) =>
    p.then(
      () => 'no se rechazó',
      (e: Error) => e.message,
    )
  const V2 = 'cvenue00000000000000000002'
  const herramienta = (registrar: typeof registerCommissionTools, nombre: string, allowedVenueIds = [V]) => {
    const manejadores: Record<string, (input: object) => Promise<{ content: { text: string }[] }>> = {}
    const permisos = { role: 'OWNER', corePermissions: ['settings:read', 'settings:manage', 'commissions:read'] }
    registrar(
      { tool: (n: string, _d: string, _e: unknown, f: never) => (manejadores[n] = f) } as never,
      {
        staffId: 'staff',
        activeOrg: 'org-a',
        allowedVenueIds,
        scopes: ['mcp:read', 'mcp:write'],
        perVenueAccess: new Map(allowedVenueIds.map(id => [id, permisos])),
      } as never,
    )
    return manejadores[nombre]
  }
  const nota = async (nombre: string, input: object, alcance?: string[]) =>
    JSON.parse((await herramienta(registerCommissionTools, nombre, alcance)(input)).content[0].text).note
  const borrador = { expectedRevision: 'o:1:v:0', courses: null }
  const intento = (over: object = {}) => ({ id: 'intento', provider: 'RAPPI', venueId: V, state: 'CREATED', selectionJson: null, ...over })

  beforeEach(() => {
    mockListos = false
    mockV2.mockReset().mockResolvedValue(v2(CODIGOS))
    mockSirve.mockReset().mockImplementation(async (_v2, venueId) => ({ id: 'PLUS', displayName: venueId === V ? 'Plus' : 'DE OTRO' }))
    prismaMock.venue.findUnique.mockResolvedValue({
      id: V,
      name: 'Un negocio',
      organizationId: 'org-a',
      organization: { id: 'org-a', name: 'Una organización', serviceCourses: null, serviceCoursesRevision: 1 },
      settings: null,
    } as never)
    prismaMock.organization.findUnique.mockResolvedValue({ id: 'org-a', serviceCourses: null, serviceCoursesRevision: 1 } as never)
    prismaMock.terminal.findFirst.mockResolvedValue({
      id: 't',
      venueId: V,
      name: 'Caja',
      type: 'POS_ANDROID',
      venue: { logo: null, updatedAt: new Date() },
      customerDisplayDesign: null,
    } as never)
    prismaMock.$queryRaw.mockResolvedValue([{ id: 't', venueId: V }] as never) // el candado de la terminal
    prismaMock.customerDisplayDesign.findUnique.mockResolvedValue(null)
    prismaMock.deliveryConnectIntent.findUnique.mockResolvedValue(intento() as never)
    jest.spyOn(intentosDeUber, 'leerFirma').mockReturnValue('intento')
    jest.spyOn(intentosDeUber, 'revalidar').mockResolvedValue('PLAN_REQUIRED')
    jest.spyOn(intentosDeUber, 'activar').mockResolvedValue({ estado: 'FAILED', motivo: 'PLAN_REQUIRED' })
  })
  afterEach(() => jest.restoreAllMocks())

  it.each<[string, () => Promise<string>, string, string]>([
    ['Uber · abrir el enlace', () => pagina(uber.startUberOAuth), delivery('PREMIUM'), delivery('Plus')],
    [
      'Uber · volver de autorizar',
      () => pagina((_req, res) => uber.uberOAuthCallback({ query: { code: 'c' } } as never, res)),
      delivery('PREMIUM'),
      delivery('Plus'),
    ],
    [
      'Uber · activar las tiendas',
      () => {
        prismaMock.deliveryConnectIntent.findUnique.mockResolvedValue(intento({ state: 'ACTIVATING' }) as never)
        return pagina((_req, res) => uber.activarUberOAuth({ body: {} } as never, res))
      },
      delivery('PREMIUM'),
      delivery('Plus'),
    ],
    ['Rappi · abrir el enlace', () => pagina(rappi.startRappiOAuth), delivery('PREMIUM'), delivery('Plus')],
    [
      'Rappi · el resultado sin tiendas elegidas',
      () => {
        prismaMock.deliveryConnectIntent.findUnique.mockResolvedValue(intento({ state: 'FAILED', failureReason: 'PLAN_REQUIRED' }) as never)
        return pagina(rappi.resultadoRappiOAuth)
      },
      delivery('PREMIUM'),
      delivery('Plus'),
    ],
    [
      'Rappi · el pie del resultado',
      () => {
        prismaMock.deliveryConnectIntent.findUnique.mockResolvedValue(
          intento({ state: 'FAILED', failureReason: 'PLAN_REQUIRED', selectionJson: ['10'] }) as never,
        )
        return pagina(rappi.resultadoRappiOAuth)
      },
      delivery('PREMIUM'),
      delivery('Plus'),
    ],
    [
      'pantalla del cliente · subir una imagen',
      () => rechazo(authorizeAssetPlan({ venueId: V, kind: 'SLIDE' })),
      promos('PRO'),
      promos('Plus'),
    ],
    [
      'pantalla del cliente · guardar con una imagen nueva',
      () =>
        rechazo(
          saveCustomerDisplayDesign({
            venueId: V,
            terminalId: 't',
            draft: { slides: [{ assetId: 'nueva' }] },
            expectedEditToken: 'factory',
            staffId: 's',
          }),
        ),
      `${promos('PRO')} Puedes quitar imágenes, pero no agregarlas.`,
      `${promos('Plus')} Puedes quitar imágenes, pero no agregarlas.`,
    ],
    [
      'pantalla del cliente · ver el borrador con las promociones prendidas',
      () => rechazo(previewCustomerDisplay(V, 't', { showPromotions: true }, 1)),
      promos('PRO'),
      promos('Plus'),
    ],
    [
      'campañas · publicar',
      () => rechazo(enqueueCampaign({ venueId: V, campaignId: 'c', ahora: new Date() })),
      'Las campañas de correo requieren el plan PRO. Actualiza el plan del negocio para poder mandar campañas.',
      'Las campañas de correo requieren el plan Plus. Actualiza el plan del negocio para poder mandar campañas.',
    ],
    [
      'tiempos de servicio · la cocina puede liberar',
      () => rechazo(setKitchenRelease(V, true, { staffId: 's' })),
      `${tiempos('Pro')}.`,
      `${tiempos('Plus')}.`,
    ],
    [
      'tiempos de servicio · guardar los de una sucursal',
      () => rechazo(putVenueServiceCourses(V, borrador, { staffId: 's' })),
      `${tiempos('Pro')}.`,
      `${tiempos('Plus')}.`,
    ],
    [
      'tiempos de servicio · guardar los de la organización',
      () =>
        rechazo(putOrganizationServiceCourses('org-a', { expectedRevision: 'o:1', courses: DEFAULT_SERVICE_COURSES }, { staffId: 's' })),
      `${tiempos('Pro')}.`,
      'Los tiempos de servicio vienen en los planes de pago o con acceso a Mesas.',
    ],
    [
      'tiempos de servicio · asistente, la cocina puede liberar',
      () => rechazo(herramienta(registerServiceCourseTools, 'configure_kitchen_release')({ venueId: V, enabled: true })),
      tiempos('Pro'),
      tiempos('Plus'),
    ],
    [
      'tiempos de servicio · asistente, guardar',
      () => rechazo(herramienta(registerServiceCourseTools, 'configure_service_courses')({ venueId: V, ...borrador })),
      tiempos('Pro'),
      tiempos('Plus'),
    ],
    [
      'corte de caja · prender el conteo',
      () => rechazo(updateVenueSettings(V, { cashReconciliationEnabled: true }, 'staff')),
      CORTE_DEVELOP,
      'El conteo de efectivo en cada corte es del plan Plus. Mejora tu plan para prenderlo.',
    ],
    [
      'comisiones · esquemas de su única sucursal',
      () => nota('list_commission_schemes', {}),
      comisiones('requiere Premium o el módulo COMMISSIONS'),
      comisiones('requiere Plus o el módulo COMMISSIONS'),
    ],
    [
      'comisiones · metas de una sucursal pedida, con varias al alcance',
      () => nota('list_commission_goals', { venueId: V }, [V2, V]),
      comisiones('requiere Premium o el módulo COMMISSIONS'),
      comisiones('requiere Plus o el módulo COMMISSIONS'),
    ],
    [
      'comisiones · lo que ganó cada quien',
      () => nota('staff_commission', { venueId: V }, [V2, V]),
      comisiones('requiere Premium o el módulo COMMISSIONS'),
      comisiones('requiere Plus o el módulo COMMISSIONS'),
    ],
    [
      'comisiones · varias sucursales sin decir cuál',
      () => nota('list_commission_schemes', {}, [V2, V]),
      comisiones('requiere Premium o el módulo COMMISSIONS'),
      comisiones('las comisiones vienen en los planes de pago o con el módulo COMMISSIONS'),
    ],
  ])('%s', async (_n, salida, develop, conPlanesLibres) => {
    await expect(salida()).resolves.toBe(develop)
    mockListos = true
    await expect(salida()).resolves.toBe(conPlanesLibres)
  })

  it.each<[string, (draft: object) => Promise<unknown>]>([
    ['ver el borrador', draft => previewCustomerDisplay(V, 't', draft, 1)],
    [
      'guardar',
      draft => {
        prismaMock.customerDisplayDesign.create.mockResolvedValueOnce({ id: 'd', revision: 1 } as never)
        return saveCustomerDisplayDesign({ venueId: V, terminalId: 't', draft, expectedEditToken: 'factory', staffId: 's' })
      },
    ],
  ])('pantalla del cliente · %s sin promociones, cambiando sólo el color: pasa y no lee la oferta', async (_n, paso) => {
    mockListos = true
    await expect(paso({ accentColor: '#3FB950' })).resolves.toMatchObject({ ficha: expect.anything() })
    expect(mockV2).not.toHaveBeenCalled()
  })

  it('pantalla del cliente · un cuerpo vacío sigue siendo «no válido», también sin promociones', async () => {
    mockListos = true
    await expect(previewCustomerDisplay(V, 't', null as never, 1)).rejects.toMatchObject({ code: 'INVALID_DRAFT' })
  })
})
