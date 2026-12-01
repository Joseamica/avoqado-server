/**
 * Planes editables F2, Task 8: los repartos publicados que lee el acceso (`repartosPublicados`).
 *
 * 🔴 Lo que no se negocia aquí:
 * - sin versiones, la v1 de siempre (`REPARTOS_V1`);
 * - una versión que no pasa el esquema hereda el reparto de la anterior SÓLO para el acceso, con `logger.error` y su número;
 * - para vender (`estricto`), una vigente dañada es el mismo 503 `PLAN_NOT_CONFIGURED` que el lector comercial, también con la
 *   caché llena de una lectura buena.
 */
import logger from '@/config/logger'
import { REPARTO_V1, REPARTOS_V1, repartoVigente, ultimaQueLoTrae } from '@/services/access/repartoDePlanes'
import { olvidarRepartos, repartosPublicados } from '@/services/access/repartosDeLaOferta'
import { prismaMock } from '@tests/__helpers__/setup'
import { definicionDePrueba } from '@tests/__helpers__/planOfferFixtures'

const SIN_PROMOCIONES = REPARTO_V1.PRO.filter(c => c !== 'PROMOTIONS')
const DANADA = { schemaVersion: 99 }

/** Una definición válida con listas: Pro sin PROMOTIONS. */
function conListas() {
  const d = definicionDePrueba()
  return {
    ...d,
    FREE: { ...d.FREE, features: [] },
    PRO: { ...d.PRO, features: SIN_PROMOCIONES },
    PREMIUM: { ...d.PREMIUM, features: [...REPARTO_V1.PREMIUM] },
  }
}

interface Fila {
  id: string
  number: number
  status: 'PUBLISHED' | 'SUPERSEDED'
  definition: unknown
}

/** La base: las versiones publicadas (en orden) y el puntero a la que rige. */
function base(filas: Fila[], vigenteId: string | null) {
  prismaMock.planOfferVersion.findMany.mockResolvedValue(filas.map(f => ({ ...f, publishedAt: new Date('2026-11-30T12:00:00Z') })))
  prismaMock.planOfferPointer.findUnique.mockResolvedValue(vigenteId === null ? null : { currentVersionId: vigenteId })
}

const v1 = (status: Fila['status'] = 'SUPERSEDED'): Fila => ({ id: 'v1', number: 1, status, definition: definicionDePrueba() })

beforeEach(() => {
  olvidarRepartos()
  prismaMock.planOfferVersion.findMany.mockReset()
  prismaMock.planOfferPointer.findUnique.mockReset()
})
let ahora: jest.SpyInstance | null = null
afterEach(() => ahora?.mockRestore())

describe('repartosPublicados', () => {
  it('sin versiones → la v1 de siempre', async () => {
    base([], null)
    await expect(repartosPublicados()).resolves.toBe(REPARTOS_V1)
  })

  it('lee sólo las publicadas con número, en orden, con el puntero', async () => {
    base([v1('PUBLISHED')], 'v1')
    await repartosPublicados()
    expect(prismaMock.planOfferVersion.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { number: { not: null }, status: { in: ['PUBLISHED', 'SUPERSEDED'] } },
        orderBy: { number: 'asc' },
      }),
    )
  })

  it('v1 sin listas y v3 con Pro sin PROMOTIONS → la última que trae PROMOTIONS en Pro es la 1', async () => {
    base([v1(), { id: 'v3', number: 3, status: 'PUBLISHED', definition: conListas() }], 'v3')
    const r = await repartosPublicados()
    expect(r.vigente).toBe(3)
    expect(r.versiones.map(v => v.numero)).toEqual([1, 3])
    expect(ultimaQueLoTrae(r, 'PRO', 'PROMOTIONS')).toBe(1)
    expect(repartoVigente(r).PRO).toEqual(SIN_PROMOCIONES)
    expect(r.versiones[0].reparto).toEqual(REPARTO_V1)
    expect(Object.isFrozen(r.versiones)).toBe(true)
    expect(Object.isFrozen(r.versiones[1].reparto.PRO)).toBe(true)
  })

  describe('caché de 30 s', () => {
    it('dentro de 30 s no vuelve a la base; después sí', async () => {
      ahora = jest.spyOn(Date, 'now').mockReturnValue(1_000_000)
      base([v1('PUBLISHED')], 'v1')
      const primera = await repartosPublicados()
      ahora!.mockReturnValue(1_000_000 + 29_999)
      await expect(repartosPublicados()).resolves.toBe(primera)
      expect(prismaMock.planOfferVersion.findMany).toHaveBeenCalledTimes(1)
      ahora!.mockReturnValue(1_000_000 + 30_000)
      await repartosPublicados()
      expect(prismaMock.planOfferVersion.findMany).toHaveBeenCalledTimes(2)
    })

    it('`sinCache` la salta y la refresca', async () => {
      base([v1('PUBLISHED')], 'v1')
      await repartosPublicados()
      base([v1(), { id: 'v3', number: 3, status: 'PUBLISHED', definition: conListas() }], 'v3')
      expect((await repartosPublicados({ sinCache: true })).vigente).toBe(3)
      expect((await repartosPublicados()).vigente).toBe(3)
      expect(prismaMock.planOfferVersion.findMany).toHaveBeenCalledTimes(2)
    })

    it('`olvidarRepartos` obliga a releer', async () => {
      base([v1('PUBLISHED')], 'v1')
      await repartosPublicados()
      base([v1(), { id: 'v3', number: 3, status: 'PUBLISHED', definition: conListas() }], 'v3')
      olvidarRepartos()
      expect((await repartosPublicados()).vigente).toBe(3)
    })
  })

  describe('vigente dañada', () => {
    const conVigenteDanada = () =>
      base(
        [
          v1(),
          { id: 'v2', number: 2, status: 'PUBLISHED', definition: conListas() },
          { id: 'v3', number: 3, status: 'PUBLISHED', definition: DANADA },
        ],
        'v3',
      )

    it('con `estricto` → 503 PLAN_NOT_CONFIGURED', async () => {
      conVigenteDanada()
      await expect(repartosPublicados({ sinCache: true, estricto: true })).rejects.toMatchObject({
        statusCode: 503,
        code: 'PLAN_NOT_CONFIGURED',
      })
    })

    it('sin `estricto` → hereda el reparto de la anterior (sólo acceso) y lo dice con su número', async () => {
      conVigenteDanada()
      const r = await repartosPublicados()
      expect(r.vigente).toBe(3)
      expect(repartoVigente(r).PRO).toEqual(SIN_PROMOCIONES)
      expect(logger.error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ number: 3 }))
    })

    it('una versión PASADA dañada no frena la venta: hereda y avisa', async () => {
      base(
        [
          v1(),
          { id: 'v2', number: 2, status: 'SUPERSEDED', definition: DANADA },
          { id: 'v3', number: 3, status: 'PUBLISHED', definition: conListas() },
        ],
        'v3',
      )
      const r = await repartosPublicados({ sinCache: true, estricto: true })
      expect(r.versiones[1].reparto).toEqual(REPARTO_V1)
      expect(logger.error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ number: 2 }))
    })

    it('un puntero a una versión que no rige (SUPERSEDED) con `estricto` → 503', async () => {
      base([v1(), { id: 'v2', number: 2, status: 'PUBLISHED', definition: conListas() }], 'v1')
      await expect(repartosPublicados({ sinCache: true, estricto: true })).rejects.toMatchObject({ statusCode: 503 })
    })

    // El cotizador y la aceptación (también de una función suelta) leen con `{ sinCache: true, estricto: true }` (Task 12 los
    // conecta). Aquí se fija el contrato en que se apoyan: ni una lectura buena guardada en la caché esconde el daño.
    it('cotizar una función suelta con la vigente dañada → 503 aunque la caché tenga una lectura buena', async () => {
      base([v1('PUBLISHED')], 'v1')
      await repartosPublicados()
      conVigenteDanada()
      await expect(repartosPublicados({ sinCache: true, estricto: true })).rejects.toMatchObject({ statusCode: 503 })
    })

    it('aceptar una cotización válida después de dañar la vigente → 503', async () => {
      base([v1(), { id: 'v2', number: 2, status: 'PUBLISHED', definition: conListas() }], 'v2')
      await expect(repartosPublicados({ sinCache: true, estricto: true })).resolves.toMatchObject({ vigente: 2 })
      base([v1(), { id: 'v2', number: 2, status: 'PUBLISHED', definition: DANADA }], 'v2')
      await expect(repartosPublicados({ sinCache: true, estricto: true })).rejects.toMatchObject({
        statusCode: 503,
        code: 'PLAN_NOT_CONFIGURED',
      })
    })

    it('`estricto` sin `sinCache` tampoco se esconde detrás de la caché del acceso', async () => {
      conVigenteDanada()
      await repartosPublicados() // el acceso llena la caché heredando
      await expect(repartosPublicados({ estricto: true })).rejects.toMatchObject({ statusCode: 503 })
    })
  })
})
