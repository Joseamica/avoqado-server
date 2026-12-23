/**
 * Planes libres (B1, Task A1): la oferta v2 (`schemaVersion: 2; planes: [...]`) y el lector tolerante.
 *
 * 🔴 Lo que no se negocia aquí: con la v1 publicada (hoy) nada cambia de resultado, y una v2 publicada nunca truena a un lector
 * que antes leía `definition.PRO`: todo lector pasa por `aV2` y `planDe`. Una v2 guardada rota es el mismo 503 de hoy.
 */
import {
  aPlanTierDeVenue,
  aV2,
  ID_DE_PLAN,
  baseTierDelPlan,
  planDe,
  planDePagoDe,
  planDeLaOferta,
  planDisponibleParaVender,
  vistaDelPlanV2,
  planOfferDefinitionV2,
  tierParaAppsViejas,
  type PlanOfferDefinitionV2,
} from '@/services/billing/planOfferV2'
import {
  ofertaDeRespaldo,
  ofertaVigente,
  ofertaVigenteDelEditor,
  precioDeLaOferta,
  repartoDeDefinicion,
  soloV1,
} from '@/services/billing/planOffer'
import { PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'
import { FREE_TIER_SEAT_CAP } from '@/services/access/seatCap.service'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { prismaMock } from '@tests/__helpers__/setup'
import { definicionDePrueba, definicionV2DePrueba, punteroA, versionUno } from '@tests/__helpers__/planOfferFixtures'

beforeEach(() => {
  prismaMock.planOfferPointer.findUnique.mockReset()
})

const conPlanes = (planes: unknown[]) => ({ schemaVersion: 2, planes })

describe('el interruptor', () => {
  // Sólo se prende (decisión 8): si un cambio lo regresa a `false` por error, truena aquí.
  it('está prendido y así se queda', () => {
    expect(PLANES_LIBRES_LISTOS).toBe(true)
  })
})

describe('aV2', () => {
  it('convierte la v1 en tres planes con rango, usuarios y estado', () => {
    const v2 = aV2(definicionDePrueba())
    expect(v2.schemaVersion).toBe(2)
    expect(v2.planes.map(p => [p.id, p.rango, p.usuarios])).toEqual([
      ['FREE', 0, 2],
      ['PRO', 1, null],
      ['PREMIUM', 2, null],
    ])
    expect(v2.planes[0].estado).toBe('EN_VENTA')
    expect(v2.planes[1].features).toEqual(REPARTO_V1.PRO) // sin `features` guardadas → REPARTO_V1
  })

  it('un plan pagado con onSale:false sale RETIRADO', () => {
    const def = definicionDePrueba()
    def.PRO.onSale = false
    expect(planDe(aV2(def), 'PRO')!.estado).toBe('RETIRADO')
    expect(planDe(aV2(def), 'PREMIUM')!.estado).toBe('EN_VENTA')
  })

  it('una v2 pasa por aV2 sin cambiar', () => {
    const v2 = definicionV2DePrueba()
    expect(aV2(v2)).toBe(v2)
  })

  it('de la v1 conserva nombre, precios, tarjeta, días, producto y las funciones guardadas', () => {
    const def = definicionDePrueba({
      ids: { 'PRO:monthly': 'price_x' },
      nombres: { PRO: 'Pro Plus' },
      productos: { PRO: 'Plan Avoqado Pro Plus' },
    })
    Object.assign(def.PREMIUM, { features: ['RESERVATIONS'] })
    const pro = planDe(aV2(def), 'PRO')!
    expect(pro).toMatchObject({ displayName: 'Pro Plus', requiresCard: true, trialDays: 30, stripeProductName: 'Plan Avoqado Pro Plus' })
    expect(pro.monthly).toEqual(def.PRO.monthly)
    expect(pro.annual).toEqual(def.PRO.annual)
    expect(planDe(aV2(def), 'PREMIUM')!.features).toEqual(['RESERVATIONS'])
    expect(planDe(aV2(def), 'FREE')!.features).toEqual(REPARTO_V1.FREE)
  })

  it('FREE de una v1 tiene el tope de usuarios del plan Gratis de hoy', () => {
    expect(planDe(aV2(definicionDePrueba()), 'FREE')!.usuarios).toBe(FREE_TIER_SEAT_CAP)
  })

  it('planDe de un id que no está → undefined', () => {
    expect(planDe(definicionV2DePrueba(), 'NO_EXISTE')).toBeUndefined()
    expect(planDe(definicionV2DePrueba(), 'BASICO_2')!.usuarios).toBe(3)
  })
})

describe('planDeLaOferta y planDePagoDe', () => {
  it('leen igual una v1 y una v2', () => {
    expect(planDeLaOferta(definicionDePrueba(), 'FREE').displayName).toBe('Gratis')
    expect(planDeLaOferta(definicionV2DePrueba(), 'BASICO_2').displayName).toBe('Básico')
    expect(planDePagoDe(definicionV2DePrueba(), 'BASICO_2').monthly).toEqual({
      netCents: 49900,
      grossCents: 57884,
      stripePriceId: 'price_v2_basico_2_m',
    })
    expect(planDePagoDe(versionUno(), 'PRO').monthly.stripePriceId).toBe('price_v1_pro_m')
  })

  it('un plan que no está, o uno sin precio, es un error nuestro (nunca un plan vacío)', () => {
    expect(() => planDeLaOferta(definicionV2DePrueba(), 'NO_EXISTE')).toThrow()
    expect(() => planDePagoDe(definicionV2DePrueba(), 'FREE')).toThrow()
  })
})

describe('el esquema v2', () => {
  it('acepta la definición de prueba', () => {
    expect(planOfferDefinitionV2.safeParse(definicionV2DePrueba()).success).toBe(true)
  })

  it('el esquema v2 rechaza un bruto que no es neto × 1.16', () => {
    const v2 = definicionV2DePrueba()
    v2.planes[1].monthly!.grossCents += 1
    expect(planOfferDefinitionV2.safeParse(v2).success).toBe(false)
  })

  it('r1 #11: el id de plan es la regla acordada (mayúscula al inicio, luego mayúsculas, dígitos o _, de 2 a 24; BASICO lo rechaza el esquema, abajo)', () => {
    for (const id of ['_PRO', 'P', 'A'.repeat(25), 'pro', 'Pro', '2X']) expect(ID_DE_PLAN.test(id)).toBe(false)
    for (const id of ['BASICO_2', 'PRO', 'GOLD_PLUS', 'A1', 'PRO__PLUS', 'PRO_', 'A'.repeat(24)]) expect(ID_DE_PLAN.test(id)).toBe(true)
  })

  it('rechaza un campo desconocido, un id inválido o BASICO', () => {
    const conCampo = definicionV2DePrueba() as PlanOfferDefinitionV2 & { otro?: number }
    conCampo.otro = 1
    expect(planOfferDefinitionV2.safeParse(conCampo).success).toBe(false)
    for (const id of ['basico_2', 'X', 'BASICO', '2X', 'A'.repeat(25)]) {
      const v2 = definicionV2DePrueba()
      v2.planes[1].id = id
      expect(planOfferDefinitionV2.safeParse(v2).success).toBe(false)
    }
  })

  it('rechaza un id repetido, rangos que no suben o un plan clásico que falta', () => {
    const repetido = definicionV2DePrueba()
    repetido.planes[1].id = 'PRO'
    expect(planOfferDefinitionV2.safeParse(repetido).success).toBe(false)

    const desordenado = definicionV2DePrueba()
    desordenado.planes[1].rango = 5
    expect(planOfferDefinitionV2.safeParse(desordenado).success).toBe(false)

    const sinPremium = definicionV2DePrueba()
    expect(planOfferDefinitionV2.safeParse(conPlanes(sinPremium.planes.slice(0, 3))).success).toBe(false)
  })

  it('un plan de pago sin su precio o sin sus términos no pasa; FREE no los necesita', () => {
    for (const campo of ['monthly', 'annual', 'requiresCard', 'trialDays'] as const) {
      const v2 = definicionV2DePrueba()
      delete (v2.planes[1] as unknown as Record<string, unknown>)[campo]
      expect(planOfferDefinitionV2.safeParse(v2).success).toBe(false)
    }
  })
})

describe('el lector con una v2', () => {
  it('precioDeLaOferta lee la v2 por planDe y deja la v1 como hoy', () => {
    const v2 = definicionV2DePrueba()
    expect(precioDeLaOferta(v2, 'PRO', 'annual')).toBe(planDe(v2, 'PRO')!.annual)
    const v1 = versionUno()
    expect(precioDeLaOferta(v1, 'PREMIUM', 'monthly')).toBe(v1.PREMIUM.monthly)
  })

  it('repartoDeDefinicion de una v2 da las funciones de FREE, PRO y PREMIUM; la v1, las de hoy', () => {
    const v2 = definicionV2DePrueba()
    v2.planes[2].features = ['RESERVATIONS']
    expect(repartoDeDefinicion(v2)).toEqual({ FREE: [], PRO: ['RESERVATIONS'], PREMIUM: REPARTO_V1.PREMIUM })
    expect(repartoDeDefinicion(versionUno())).toEqual(REPARTO_V1)
  })
})

describe('ofertaVigente con una v2 publicada', () => {
  it('lee la definición v2 tal cual; sus planes se leen por aV2', async () => {
    const d = definicionV2DePrueba()
    prismaMock.planOfferPointer.findUnique.mockResolvedValue(punteroA('cv2aaaaaaaaaaaaaaaaaaaaaa', 2, d) as never)
    const o = await ofertaVigente()
    expect(aV2(o.definition).planes.map(p => p.id)).toEqual(['FREE', 'BASICO_2', 'PRO', 'PREMIUM'])
    expect(o).toMatchObject({ number: 2, versionId: 'cv2aaaaaaaaaaaaaaaaaaaaaa', respaldo: false, definition: d })
  })

  // A4: una sola forma de leer la vigente (`planDeLaOferta`/`aV2` sobre `definition`); no hay un segundo campo `v2` que pueda discrepar.
  it('con la v1 o sin versiones, la definición es la v1 y no hay campo `v2` aparte', async () => {
    prismaMock.planOfferPointer.findUnique.mockResolvedValue(punteroA('cv1aaaaaaaaaaaaaaaaaaaaaa', 1, versionUno()) as never)
    const v1 = await ofertaVigente()
    expect(v1.definition).toEqual(versionUno())
    expect(v1).not.toHaveProperty('v2')

    prismaMock.planOfferPointer.findUnique.mockResolvedValue(null as never)
    const respaldo = await ofertaVigente()
    expect(respaldo.definition).toEqual(ofertaDeRespaldo())
    expect(respaldo).not.toHaveProperty('v2')
  })

  it('una v2 guardada rota es el 503 de hoy, nunca el respaldo', async () => {
    const d = definicionV2DePrueba()
    d.planes[2].annual!.grossCents += 1
    prismaMock.planOfferPointer.findUnique.mockResolvedValue(punteroA('cv2aaaaaaaaaaaaaaaaaaaaaa', 2, d) as never)
    await expect(ofertaVigente()).rejects.toMatchObject({ statusCode: 503, code: 'PLAN_NOT_CONFIGURED' })
  })
})

describe('el editor clásico sólo edita una v1', () => {
  it('soloV1 deja pasar la v1 tal cual y una v2 es 409 EDITOR_DESACTUALIZADO', () => {
    const v1 = versionUno()
    expect(soloV1(v1)).toBe(v1)
    expect(() => soloV1(definicionV2DePrueba())).toThrow(expect.objectContaining({ statusCode: 409, code: 'EDITOR_DESACTUALIZADO' }))
  })

  it('ofertaVigenteDelEditor: con la v1 la de siempre; con una v2, 409', async () => {
    prismaMock.planOfferPointer.findUnique.mockResolvedValue(punteroA('cv1aaaaaaaaaaaaaaaaaaaaaa', 1, versionUno()) as never)
    expect((await ofertaVigenteDelEditor()).definition).toEqual(versionUno())
    prismaMock.planOfferPointer.findUnique.mockResolvedValue(punteroA('cv2aaaaaaaaaaaaaaaaaaaaaa', 2, definicionV2DePrueba()) as never)
    await expect(ofertaVigenteDelEditor()).rejects.toMatchObject({ statusCode: 409, code: 'EDITOR_DESACTUALIZADO' })
  })
})

describe('tier para apps viejas', () => {
  it('el Básico entre Gratis y Pro tiene baseTier FREE', () => {
    const planes = definicionV2DePrueba().planes
    expect(baseTierDelPlan(planDe({ schemaVersion: 2, planes }, 'BASICO_2')!, planes)).toBe('FREE')
  })
  it('tierParaAppsViejas sólo da PRO si trae TODO REPARTO_V1.PRO', () => {
    expect(tierParaAppsViejas([...REPARTO_V1.PRO])).toBe('PRO')
    expect(tierParaAppsViejas(REPARTO_V1.PRO.slice(1))).toBe('FREE')
    expect(tierParaAppsViejas([...REPARTO_V1.PREMIUM])).toBe('PREMIUM')
  })
  it('FREE se escribe GRATIS en Venue.planTier', () => {
    expect(aPlanTierDeVenue('FREE')).toBe('GRATIS')
    expect(aPlanTierDeVenue('PRO')).toBe('PRO')
  })
})

describe('A7: planDisponibleParaVender (la vigente decide qué se vende)', () => {
  const vigente = (def: unknown) => ({ number: 4, versionId: 'ver_v4', definition: def as PlanOfferDefinitionV2, respaldo: false })
  const conPro = (cambio: Record<string, unknown>) => {
    const d = definicionV2DePrueba()
    Object.assign(d.planes[2], cambio)
    return vigente(d)
  }
  const fuera = { ok: false, codigo: 'PLAN_FUERA_DE_VENTA', mensaje: 'Este plan no está disponible por ahora. Escríbenos' }

  it('EN_VENTA pasa, con o sin liga', () => {
    expect(planDisponibleParaVender(vigente(definicionV2DePrueba()), 'BASICO_2')).toEqual({ ok: true })
    expect(planDisponibleParaVender(vigente(definicionV2DePrueba()), 'PRO', 'cualquiera')).toEqual({ ok: true })
  })

  it('OCULTO sólo pasa con SU liga; sin liga, con otra o con una rotada, no', () => {
    const v = conPro({ estado: 'OCULTO', ligaToken: 'liga_vigente_de_pro_aaaa' })
    expect(planDisponibleParaVender(v, 'PRO', 'liga_vigente_de_pro_aaaa')).toEqual({ ok: true })
    expect(planDisponibleParaVender(v, 'PRO')).toEqual(fuera)
    expect(planDisponibleParaVender(v, 'PRO', 'liga_vieja_ya_rotada_99')).toEqual(fuera)
    expect(planDisponibleParaVender(v, 'PRO', 'corta')).toEqual(fuera)
  })

  it('la liga de un plan no abre otro plan oculto', () => {
    const d = definicionV2DePrueba()
    Object.assign(d.planes[2], { estado: 'OCULTO', ligaToken: 'liga_de_pro_aaaaaaaaaa' })
    Object.assign(d.planes[3], { estado: 'OCULTO', ligaToken: 'liga_de_premium_bbbbbb' })
    expect(planDisponibleParaVender(vigente(d), 'PREMIUM', 'liga_de_pro_aaaaaaaaaa')).toEqual(fuera)
  })

  it('RETIRADO nunca pasa, ni con una liga', () => {
    const v = conPro({ estado: 'RETIRADO' })
    expect(planDisponibleParaVender(v, 'PRO')).toEqual(fuera)
    expect(planDisponibleParaVender(v, 'PRO', 'liga_vigente_de_pro_aaaa')).toEqual(fuera)
  })

  it('quien ya tiene una prueba vigente de ESE plan pasa aunque esté OCULTO o RETIRADO', () => {
    expect(planDisponibleParaVender(conPro({ estado: 'RETIRADO' }), 'PRO', undefined, { conPruebaVigente: true })).toEqual({ ok: true })
    expect(
      planDisponibleParaVender(conPro({ estado: 'OCULTO', ligaToken: 'x'.repeat(22) }), 'PRO', undefined, { conPruebaVigente: true }),
    ).toEqual({
      ok: true,
    })
  })

  it('un plan que la vigente no trae, no se vende', () => {
    expect(planDisponibleParaVender(vigente(definicionV2DePrueba()), 'NO_EXISTE')).toEqual(fuera)
  })

  it('con la v1 lee onSale por aV2 (fuera de venta = RETIRADO)', () => {
    const v1 = { number: 3, versionId: 'ver_v3', definition: definicionDePrueba({ planes: { PRO: { onSale: false } } }), respaldo: false }
    expect(planDisponibleParaVender(v1, 'PRO')).toEqual(fuera)
    expect(planDisponibleParaVender(v1, 'PREMIUM')).toEqual({ ok: true })
  })
})

describe('A7: vistaDelPlanV2 (planName, planLadder y planFeaturePlans de data.plan)', () => {
  const CODIGOS = ['LOYALTY_PROGRAM', 'RESERVATIONS', 'CFDI', 'NO_EXISTE_EN_NINGUNO']

  it('con la v1 (o una versión del editor en forma v1) → null: data.plan no cambia', () => {
    expect(vistaDelPlanV2(versionUno(), 'PRO', CODIGOS)).toBeNull()
    expect(vistaDelPlanV2(definicionDePrueba(), 'FREE', CODIGOS)).toBeNull()
  })

  it('Gratis con la v2: nombre de la vigente; la escalera son los planes a la venta por rango; cada función, el primer plan a la venta que la trae', () => {
    const d = definicionV2DePrueba()
    d.planes[3].estado = 'RETIRADO'
    expect(vistaDelPlanV2(d, 'FREE', CODIGOS)).toEqual({
      planId: 'FREE',
      planName: 'Gratis',
      planLadder: [
        { id: 'FREE', nombre: 'Gratis', rango: 0 },
        { id: 'BASICO_2', nombre: 'Básico', rango: 1 },
        { id: 'PRO', nombre: 'Pro', rango: 2 },
      ],
      planFeaturePlans: { LOYALTY_PROGRAM: 'BASICO_2', RESERVATIONS: 'BASICO_2', CFDI: 'NONE', NO_EXISTE_EN_NINGUNO: 'NONE' },
    })
  })

  it('un plan retirado que el negocio todavía tiene sale en su escalera (en su rango) con su nombre, pero no se ofrece para una función', () => {
    const d = definicionV2DePrueba()
    d.planes[2].estado = 'RETIRADO'
    d.planes[2].displayName = 'Pro Clásico'
    d.planes[1].estado = 'OCULTO'
    d.planes[1].ligaToken = 'liga_de_prueba_123456'
    const vista = vistaDelPlanV2(d, 'PRO', [...REPARTO_V1.PRO])!
    expect(vista.planName).toBe('Pro Clásico')
    expect(vista.planLadder.map(p => p.id)).toEqual(['FREE', 'PRO', 'PREMIUM'])
    expect(new Set(Object.values(vista.planFeaturePlans))).toEqual(new Set(['PREMIUM']))
    expect(JSON.stringify(vista)).not.toContain('liga_de_prueba')
  })

  it('(ola r5, coherencia r3 #4) con los planes como se le venden a ESTE negocio: su Básico de una versión que no trae la función no la recomienda', () => {
    const d = definicionV2DePrueba()
    d.planes.find(p => p.id === 'BASICO_2')!.features.push('CFDI')
    // Lo que la compra le vende: su Básico en la versión de su contrato (sin CFDI) y los demás de la vigente.
    const suBasico = { ...definicionV2DePrueba().planes.find(p => p.id === 'BASICO_2')! }
    const comoSeLeVenden = d.planes.filter(p => p.rango > 0).map(p => (p.id === 'BASICO_2' ? suBasico : p))
    expect(vistaDelPlanV2(d, 'BASICO_2', ['CFDI'])!.planFeaturePlans).toEqual({ CFDI: 'BASICO_2' })
    expect(vistaDelPlanV2(d, 'BASICO_2', ['CFDI', 'LOYALTY_PROGRAM'], comoSeLeVenden)!.planFeaturePlans).toEqual({
      CFDI: 'PREMIUM',
      LOYALTY_PROGRAM: 'BASICO_2',
    })
  })

  it('🔴 Codex D1 código r2 #4: un plan que se le vende a ESTE negocio aunque ya no esté a la venta (lo suyo por renovar) está en su escalera', () => {
    const d = definicionV2DePrueba()
    const premium = d.planes.find(p => p.id === 'PREMIUM')!
    premium.estado = 'RETIRADO'
    // Usa una cortesía de Básico y conserva su Premium de la versión de su contrato: la compra se lo vende, con el nombre de ESA versión.
    const suPremium = { ...premium, displayName: 'Premium 2026', estado: 'EN_VENTA' as const }
    const comoSeLeVenden = d.planes.filter(p => p.rango > 0 && p.estado === 'EN_VENTA').concat(suPremium)
    const vista = vistaDelPlanV2(d, 'BASICO_2', ['CFDI'], comoSeLeVenden)!
    expect(vista.planFeaturePlans).toEqual({ CFDI: 'PREMIUM' })
    expect(vista.planLadder).toContainEqual({ id: 'PREMIUM', nombre: 'Premium 2026', rango: premium.rango })
    // Lo que ya estaba (los planes a la venta y el suyo) no cambia ni se repite.
    expect(vista.planLadder.map(p => p.id)).toEqual(['FREE', 'BASICO_2', 'PRO', 'PREMIUM'])
  })

  it('Codex b3 r1 #4: si la vigente renombró un plan que se le vende con la versión de su contrato, la escalera dice el nombre de ESA versión', () => {
    const d = definicionV2DePrueba()
    const premium = d.planes.find(p => p.id === 'PREMIUM')!
    // La vigente lo llama distinto; la compra le vende el Premium de su contrato, con su nombre (el mismo plan que `planFeaturePlans`).
    const suPremium = { ...premium, displayName: 'Premium 2026' }
    premium.displayName = 'Premium Plus'
    const comoSeLeVenden = d.planes.filter(p => p.rango > 0 && p.id !== 'PREMIUM').concat(suPremium)
    const vista = vistaDelPlanV2(d, 'BASICO_2', ['CFDI'], comoSeLeVenden)!
    expect(vista.planLadder).toContainEqual({ id: 'PREMIUM', nombre: 'Premium 2026', rango: premium.rango })
    expect(vista.planLadder.map(p => p.id)).toEqual(['FREE', 'BASICO_2', 'PRO', 'PREMIUM'])
  })
})
