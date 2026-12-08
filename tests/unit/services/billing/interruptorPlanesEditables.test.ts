import { prismaMock } from '@tests/__helpers__/setup'
import { definicionDePrueba, definicionV2DePrueba, idsDeLaVersion } from '@tests/__helpers__/planOfferFixtures'

const listos = { SERVIDOR_LISTO_PARA_PLANES_EDITABLES: false, cuponExcluido: () => true }
jest.mock('@/services/billing/planesEditablesListos', () => ({
  __esModule: true,
  get SERVIDOR_LISTO_PARA_PLANES_EDITABLES() {
    return listos.SERVIDOR_LISTO_PARA_PLANES_EDITABLES
  },
  cuponDeIntroduccionExcluidoConVersion: () => listos.cuponExcluido(),
}))

import {
  __resetInterruptorPlanesParaPruebas,
  invalidarCacheDelInterruptor,
  apagarPlanesEditables,
  CLAVE_PLANES_EDITABLES,
  estadoDelInterruptor,
  planesEditablesPrendidos,
  prenderPlanesEditables,
  requisitosFaltantes,
} from '@/services/billing/interruptorPlanesEditables'

const fila = () => prismaMock.interruptorDePlataforma
const raw = () => prismaMock.$queryRaw as unknown as jest.Mock
const exec = () => prismaMock.$executeRaw as unknown as jest.Mock
const textoDe = (llamada: unknown[]) => (llamada[0] as string[]).join('?')

const conVigente = (def: unknown) =>
  (prismaMock.planOfferPointer.findUnique as jest.Mock).mockResolvedValue({
    currentVersion: { id: 'v1', number: 1, status: 'PUBLISHED', definition: def },
  })

beforeEach(() => {
  __resetInterruptorPlanesParaPruebas()
  listos.SERVIDOR_LISTO_PARA_PLANES_EDITABLES = false
  listos.cuponExcluido = () => true
  ;(prismaMock.launchCampaign.count as jest.Mock).mockResolvedValue(0)
  ;(prismaMock.planOfferPointer.findUnique as jest.Mock).mockResolvedValue(null)
})

describe('lectura', () => {
  it('sin renglón está apagado; con desde no nulo, prendido', async () => {
    fila().findUnique.mockResolvedValue(null)
    await expect(planesEditablesPrendidos({ sinCache: true })).resolves.toBe(false)
    fila().findUnique.mockResolvedValue({ desde: new Date() } as any)
    await expect(planesEditablesPrendidos({ sinCache: true })).resolves.toBe(true)
    expect(fila().findUnique).toHaveBeenCalledWith({ where: { clave: CLAVE_PLANES_EDITABLES }, select: { desde: true } })
  })

  it('lee con caché de 5 s y sinCache va a la base', async () => {
    fila().findUnique.mockResolvedValue(null)
    await planesEditablesPrendidos()
    await planesEditablesPrendidos()
    expect(fila().findUnique).toHaveBeenCalledTimes(1)
    await planesEditablesPrendidos({ sinCache: true })
    await planesEditablesPrendidos({ sinCache: true })
    expect(fila().findUnique).toHaveBeenCalledTimes(3)
  })
})

describe('requisitos y prender', () => {
  it('🔴 con el código de B1 no se puede prender: 409 PLAN_EDIT_PREREQUISITE con SERVIDOR_LISTO y no escribe', async () => {
    conVigente(definicionDePrueba({ ids: idsDeLaVersion('a') }))
    await expect(prenderPlanesEditables('s1')).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLAN_EDIT_PREREQUISITE',
      details: { faltan: ['SERVIDOR_LISTO'] },
    })
    expect(raw()).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })

  it('🔴 el módulo REAL: desde B5 (la LANDING ya lee la oferta en producción) SERVIDOR_LISTO es true', () => {
    const real = jest.requireActual('@/services/billing/planesEditablesListos')
    expect(real.SERVIDOR_LISTO_PARA_PLANES_EDITABLES).toBe(true)
    // B4: con una versión del editor el cupón nunca se aplica (B2 §12.2), así que el requisito se cumple por eso.
    expect(real.cuponDeIntroduccionExcluidoConVersion()).toBe(true)
  })

  it('un vigente roto (503 PLAN_NOT_CONFIGURED) cuenta como VERSION_1; un error de la base se propaga', async () => {
    conVigente({ schemaVersion: 1 })
    await expect(requisitosFaltantes()).resolves.toContain('VERSION_1')
    ;(prismaMock.planOfferPointer.findUnique as jest.Mock).mockRejectedValue(new Error('conexión perdida'))
    await expect(requisitosFaltantes()).rejects.toThrow('conexión perdida')
    await expect(estadoDelInterruptor()).rejects.toThrow('conexión perdida')
  })

  it('prender y apagar corren en priceTransaction: P2028 → 409 HYBRID_PRICE_BUSY', async () => {
    const t = prismaMock.$transaction as unknown as jest.Mock
    t.mockRejectedValueOnce({ code: 'P2028' })
    await expect(prenderPlanesEditables('s1')).rejects.toMatchObject({ statusCode: 409, code: 'HYBRID_PRICE_BUSY' })
    t.mockRejectedValueOnce({ code: 'P2028' })
    await expect(apagarPlanesEditables('s1')).rejects.toMatchObject({ statusCode: 409, code: 'HYBRID_PRICE_BUSY' })
  })

  it('prender con el interruptor ya prendido no hace nada: mismo desde, sin segunda bitácora', async () => {
    const antes = new Date('2026-11-01T00:00:00Z')
    fila().findUnique.mockResolvedValue({ desde: antes } as any)
    await expect(prenderPlanesEditables('s2')).resolves.toEqual({ desde: antes })
    expect(raw()).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })

  it('apagar con el interruptor ya apagado (o sin renglón) no hace nada: sin escritura ni bitácora', async () => {
    fila().findUnique.mockResolvedValue(null)
    await apagarPlanesEditables('s1')
    fila().findUnique.mockResolvedValue({ desde: null } as any)
    await apagarPlanesEditables('s1')
    expect(exec().mock.calls.filter(c => textoDe(c).includes('INSERT INTO'))).toHaveLength(0)
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })

  it('invalidarCacheDelInterruptor fuerza la siguiente lectura a la base', async () => {
    fila().findUnique.mockResolvedValue(null)
    await planesEditablesPrendidos()
    invalidarCacheDelInterruptor()
    await planesEditablesPrendidos()
    expect(fila().findUnique).toHaveBeenCalledTimes(2)
  })

  it('faltan VERSION_1 sin vigente o con una ranura sin priceId; el cupón ya no es requisito', async () => {
    await expect(requisitosFaltantes()).resolves.toEqual(['VERSION_1', 'SERVIDOR_LISTO'])
    conVigente(definicionDePrueba({ ids: { ...idsDeLaVersion('a'), 'PRO:annual': null } }))
    await expect(requisitosFaltantes()).resolves.toContain('VERSION_1')
    conVigente(definicionDePrueba({ ids: idsDeLaVersion('a') }))
    await expect(requisitosFaltantes()).resolves.toEqual(['SERVIDOR_LISTO'])
    // Planes libres: una v2 vigente se lee por aV2 (sus cuatro ranuras clásicas traen priceId).
    conVigente(definicionV2DePrueba())
    await expect(requisitosFaltantes()).resolves.toEqual(['SERVIDOR_LISTO'])
  })

  it('CAMPANAS_ACTIVAS: una campaña ACTIVE de Pro o Premium lo exige; pausada ya no; usa el db recibido', async () => {
    conVigente(definicionDePrueba({ ids: idsDeLaVersion('a') }))
    const count = prismaMock.launchCampaign.count as jest.Mock
    count.mockResolvedValue(1)
    await expect(requisitosFaltantes()).resolves.toEqual(['CAMPANAS_ACTIVAS', 'SERVIDOR_LISTO'])
    expect(count).toHaveBeenCalledWith({ where: { status: 'ACTIVE', planTier: { in: ['PRO', 'PREMIUM'] } } })
    count.mockResolvedValue(0)
    await expect(requisitosFaltantes()).resolves.toEqual(['SERVIDOR_LISTO'])
    const tx = { launchCampaign: { count: jest.fn().mockResolvedValue(2) }, planOfferPointer: prismaMock.planOfferPointer }
    await expect(requisitosFaltantes(tx as never)).resolves.toContain('CAMPANAS_ACTIVAS')
    expect(tx.launchCampaign.count).toHaveBeenCalledTimes(1)
  })

  it('prender con una campaña ACTIVE → 409 PLAN_EDIT_PREREQUISITE con CAMPANAS_ACTIVAS', async () => {
    conVigente(definicionDePrueba({ ids: idsDeLaVersion('a') }))
    listos.SERVIDOR_LISTO_PARA_PLANES_EDITABLES = true
    ;(prismaMock.launchCampaign.count as jest.Mock).mockResolvedValue(1)
    fila().findUnique.mockResolvedValue(null)
    await expect(prenderPlanesEditables('s1')).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLAN_EDIT_PREREQUISITE',
      details: { faltan: ['CAMPANAS_ACTIVAS'] },
    })
    expect(raw()).not.toHaveBeenCalled()
  })

  it('con todo listo escribe desde con clock_timestamp después de tomar plan-offer-publish y deja bitácora PLAN_OFFER_SWITCH_ON', async () => {
    conVigente(definicionDePrueba({ ids: idsDeLaVersion('a') }))
    listos.SERVIDOR_LISTO_PARA_PLANES_EDITABLES = true
    fila().findUnique.mockResolvedValue(null)
    const desde = new Date('2026-11-25T12:00:00Z')
    raw().mockResolvedValue([{ desde }])
    await expect(prenderPlanesEditables('s1')).resolves.toEqual({ desde })
    expect(textoDe(exec().mock.calls[0])).toContain('pg_advisory_xact_lock')
    expect(exec().mock.calls[0].slice(1)).toEqual(['plan-offer-publish'])
    expect(exec().mock.invocationCallOrder[0]).toBeLessThan(raw().mock.invocationCallOrder[0])
    expect(textoDe(raw().mock.calls[0])).toContain('clock_timestamp()')
    expect(raw().mock.calls[0].slice(1)).toEqual(expect.arrayContaining([CLAVE_PLANES_EDITABLES, 's1']))
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ action: 'PLAN_OFFER_SWITCH_ON', staffId: 's1' }) }),
    )
  })

  it('apagar toma plan-offer-publish, pone desde en NULL, deja bitácora y no toca versiones ni puntero', async () => {
    fila().findUnique.mockResolvedValue({ desde: new Date() } as any)
    await apagarPlanesEditables('s1')
    const llamadas = exec().mock.calls
    expect(textoDe(llamadas[0])).toContain('pg_advisory_xact_lock')
    expect(llamadas[0].slice(1)).toEqual(['plan-offer-publish'])
    expect(textoDe(llamadas[1])).toContain('"desde" = NULL')
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ action: 'PLAN_OFFER_SWITCH_OFF' }) }),
    )
    expect(prismaMock.planOfferVersion.create).not.toHaveBeenCalled()
    expect(prismaMock.planOfferPointer.upsert).not.toHaveBeenCalled()
    expect(prismaMock.planOfferPointer.update).not.toHaveBeenCalled()
  })

  it('estadoDelInterruptor junta fila y faltantes', async () => {
    fila().findUnique.mockResolvedValue({ desde: null, actualizadoPor: 's9' } as any)
    await expect(estadoDelInterruptor()).resolves.toMatchObject({ prendido: false, desde: null, actualizadoPor: 's9' })
  })
})
