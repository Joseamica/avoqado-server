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
import { definicionDePrueba, definicionV2DePrueba } from '@tests/__helpers__/planOfferFixtures'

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

/** El puntero de la base (`PlanOfferPointer.currentVersionId`). */
let puntero: string | null = null
/** Lo que devuelve la lectura de UNA sentencia: cada versión publicada, con el puntero de la MISMA foto. */
const comoLeidas = (filas: Fila[]) => filas.map(f => ({ ...f, publishedAt: new Date('2026-11-30T12:00:00Z'), currentVersionId: puntero }))

/** La base: las versiones publicadas (en orden) y el puntero a la que rige. */
function base(filas: Fila[], vigenteId: string | null) {
  puntero = vigenteId
  prismaMock.$queryRaw.mockResolvedValue(comoLeidas(filas))
}

const v1 = (status: Fila['status'] = 'SUPERSEDED'): Fila => ({ id: 'v1', number: 1, status, definition: definicionDePrueba() })

beforeEach(() => {
  olvidarRepartos()
  puntero = null
  prismaMock.$queryRaw.mockReset()
})
let ahora: jest.SpyInstance | null = null
afterEach(() => ahora?.mockRestore())

describe('repartosPublicados', () => {
  it('sin versiones → la v1 de siempre', async () => {
    base([], null)
    await expect(repartosPublicados()).resolves.toBe(REPARTOS_V1)
  })

  it('lee sólo las publicadas con número, en orden, con el puntero, y con tope', async () => {
    base([v1('PUBLISHED')], 'v1')
    await repartosPublicados()
    // Plantilla etiquetada (b23 #10): las cadenas y, aparte, los valores.
    const [cadenas, ...valores] = prismaMock.$queryRaw.mock.calls[0] as [string[], ...unknown[]]
    expect(Array.isArray(cadenas)).toBe(true)
    const texto = cadenas.join('$1').replace(/\s+/g, ' ')
    expect(texto).toContain(`(SELECT p."currentVersionId" FROM "PlanOfferPointer" p WHERE p."id" = 'vigente') AS "currentVersionId"`)
    expect(texto).toContain(`FROM "PlanOfferVersion" v WHERE v."number" IS NOT NULL AND v."status" IN ('PUBLISHED', 'SUPERSEDED')`)
    expect(texto).toContain('ORDER BY v."number" ASC LIMIT $1')
    expect(valores).toEqual([1001])
  })

  // Task 10, fallo C de la guardia S5b: leer ya no abre otra transacción. La garantía de Task 8 («una publicación a media
  // lectura no deja el puntero en una versión que la lista no trae») sale de que es UNA sola sentencia: en Postgres, una
  // sentencia y sus subconsultas ven una sola foto.
  it('el puntero y las versiones salen de UNA sola sentencia: sin $transaction ni lecturas aparte', async () => {
    base([v1('PUBLISHED')], 'v1')
    await expect(repartosPublicados({ sinCache: true })).resolves.toMatchObject({ vigente: 1 })
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(prismaMock.planOfferVersion.findMany).not.toHaveBeenCalled()
    expect(prismaMock.planOfferPointer.findUnique).not.toHaveBeenCalled()
  })

  it('más de 1000 versiones publicadas → falla cerrado (no se trunca en silencio)', async () => {
    base(
      Array.from({ length: 1001 }, (_, i) => ({
        id: `v${i + 1}`,
        number: i + 1,
        status: 'SUPERSEDED' as const,
        definition: definicionDePrueba(),
      })),
      'v1',
    )
    await expect(repartosPublicados({ sinCache: true })).rejects.toThrow('más de 1000 versiones publicadas')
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
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1)
      ahora!.mockReturnValue(1_000_000 + 30_000)
      await repartosPublicados()
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2)
    })

    it('`sinCache` la salta y la refresca', async () => {
      base([v1('PUBLISHED')], 'v1')
      await repartosPublicados()
      base([v1(), { id: 'v3', number: 3, status: 'PUBLISHED', definition: conListas() }], 'v3')
      expect((await repartosPublicados({ sinCache: true })).vigente).toBe(3)
      expect((await repartosPublicados()).vigente).toBe(3)
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2)
    })

    it('`olvidarRepartos` obliga a releer', async () => {
      base([v1('PUBLISHED')], 'v1')
      await repartosPublicados()
      base([v1(), { id: 'v3', number: 3, status: 'PUBLISHED', definition: conListas() }], 'v3')
      olvidarRepartos()
      expect((await repartosPublicados()).vigente).toBe(3)
    })
  })

  // Task 10 pone `repartosPublicados` en cada petición (vía `planDelNegocio`): estas dos fallas de la caché ya importan.
  describe('lecturas a la vez y lecturas viejas', () => {
    /** La siguiente lectura de versiones se queda esperando hasta `soltar(filas)`. */
    function lecturaDetenida() {
      let soltar!: (filas: Fila[]) => void
      const filas = new Promise<Fila[]>(r => (soltar = r))
      prismaMock.$queryRaw.mockImplementationOnce(async () => comoLeidas(await filas))
      return soltar
    }
    const conV3 = () => base([v1(), { id: 'v3', number: 3, status: 'PUBLISHED', definition: conListas() }], 'v3')

    it('una lectura que empezó ANTES de olvidarRepartos no pisa la caché nueva al terminar después', async () => {
      conV3()
      const soltarVieja = lecturaDetenida()
      const vieja = repartosPublicados() // empieza con la foto de antes de publicar
      olvidarRepartos() // se publicó la v3
      expect((await repartosPublicados()).vigente).toBe(3) // la lectura nueva ya la ve
      soltarVieja([v1('PUBLISHED')])
      expect((await vieja).vigente).toBe(1) // quien la pidió recibe lo que leyó…
      expect((await repartosPublicados()).vigente).toBe(3) // …pero la caché sigue con la nueva
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2)
    })

    it('con la caché vacía, tres lecturas a la vez van UNA sola vez a la base', async () => {
      conV3()
      const soltar = lecturaDetenida()
      const tres = [repartosPublicados(), repartosPublicados(), repartosPublicados()]
      soltar([v1(), { id: 'v3', number: 3, status: 'PUBLISHED', definition: conListas() }])
      const [a, b, c] = await Promise.all(tres)
      expect(a.vigente).toBe(3)
      expect(b).toBe(a)
      expect(c).toBe(a)
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1)
    })

    it('al vencer los 30 s, las lecturas a la vez también van UNA sola vez', async () => {
      ahora = jest.spyOn(Date, 'now').mockReturnValue(1_000_000)
      conV3()
      await repartosPublicados()
      ahora!.mockReturnValue(1_000_000 + 30_000)
      const soltar = lecturaDetenida()
      const dos = [repartosPublicados(), repartosPublicados()]
      soltar([v1(), { id: 'v3', number: 3, status: 'PUBLISHED', definition: conListas() }])
      await Promise.all(dos)
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2)
    })

    it('quien llega DESPUÉS de olvidarRepartos no se cuelga de la lectura que iba en camino', async () => {
      conV3()
      const soltarVieja = lecturaDetenida()
      const vieja = repartosPublicados()
      olvidarRepartos()
      const nueva = repartosPublicados()
      soltarVieja([v1('PUBLISHED')])
      expect((await nueva).vigente).toBe(3)
      expect((await vieja).vigente).toBe(1)
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2)
    })

    it('`sinCache` no se cuelga de la lectura compartida: va a la base por su cuenta', async () => {
      conV3()
      const soltar = lecturaDetenida()
      const compartida = repartosPublicados()
      expect((await repartosPublicados({ sinCache: true })).vigente).toBe(3)
      soltar([v1('PUBLISHED')])
      await compartida
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2)
    })

    it('una lectura que falla no se queda pegada: la siguiente vuelve a la base', async () => {
      conV3()
      prismaMock.$queryRaw.mockRejectedValueOnce(new Error('se cayó la base'))
      await expect(repartosPublicados()).rejects.toThrow('se cayó la base')
      expect((await repartosPublicados()).vigente).toBe(3)
    })

    it('`estricto` decide con lo que leyó, aunque esa lectura ya no llene la caché (vieja tras olvidarRepartos)', async () => {
      const soltar = lecturaDetenida()
      puntero = 'v3'
      const estricta = repartosPublicados({ sinCache: true, estricto: true })
      olvidarRepartos()
      soltar([v1(), { id: 'v3', number: 3, status: 'PUBLISHED', definition: DANADA }])
      await expect(estricta).rejects.toMatchObject({ statusCode: 503, code: 'PLAN_NOT_CONFIGURED' })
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

    it('un puntero a una versión que NO está en la lista es una vigente dañada: 503 al vender, la última publicada al acceso', async () => {
      base([v1(), { id: 'v2', number: 2, status: 'PUBLISHED', definition: conListas() }], 'v9')
      await expect(repartosPublicados({ sinCache: true, estricto: true })).rejects.toMatchObject({ statusCode: 503 })
      const r = await repartosPublicados()
      expect(r.vigente).toBe(2)
      expect(logger.error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ versionId: 'v9' }))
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

// Planes libres (A4): una versión v2 (lista de planes) se lee por `aV2`: `porPlan` trae TODOS sus planes por id y `reparto` (Gratis,
// Pro y Premium) sale de ahí. Antes, el esquema v1 la daba por dañada: 503 al vender y el reparto de la anterior al acceso.
describe('una v2 publicada', () => {
  it('da `porPlan.BASICO_2` y `reparto.PRO` igual a su plan PRO; con `estricto` no es 503', async () => {
    const d = definicionV2DePrueba()
    base([v1(), { id: 'v2', number: 2, status: 'PUBLISHED', definition: d }], 'v2')
    const r = await repartosPublicados({ sinCache: true, estricto: true })
    expect(r.vigente).toBe(2)
    const [uno, dos] = r.versiones
    expect(Object.keys(dos.porPlan)).toEqual(['FREE', 'BASICO_2', 'PRO', 'PREMIUM'])
    expect(dos.porPlan.BASICO_2).toEqual(['LOYALTY_PROGRAM', 'RESERVATIONS'])
    expect(dos.reparto.PRO).toEqual(d.planes.find(p => p.id === 'PRO')!.features)
    expect(dos.reparto).toEqual({ FREE: [], PRO: [...REPARTO_V1.PRO], PREMIUM: [...REPARTO_V1.PREMIUM] })
    expect(dos.reparto.PRO).toBe(dos.porPlan.PRO) // una sola lista: el reparto sale de `porPlan`
    expect(Object.isFrozen(dos.porPlan)).toBe(true)
    expect(Object.isFrozen(dos.porPlan.BASICO_2)).toBe(true)
    // La v1 histórica: sus tres planes, igual que su reparto.
    expect(uno.porPlan).toEqual(REPARTO_V1)
  })

  it('una v2 vigente dañada: hereda `porPlan` de la anterior para el acceso y es 503 al vender', async () => {
    const d = definicionV2DePrueba()
    const rota = { ...d, planes: d.planes.filter(p => p.id !== 'PRO') } // le falta un plan clásico
    base(
      [
        { id: 'v2', number: 2, status: 'SUPERSEDED', definition: d },
        { id: 'v3', number: 3, status: 'PUBLISHED', definition: rota },
      ],
      'v3',
    )
    const r = await repartosPublicados({ sinCache: true })
    expect(r.versiones[1].porPlan).toBe(r.versiones[0].porPlan)
    expect(r.versiones[1].porPlan.BASICO_2).toEqual(['LOYALTY_PROGRAM', 'RESERVATIONS'])
    await expect(repartosPublicados({ sinCache: true, estricto: true })).rejects.toMatchObject({
      statusCode: 503,
      code: 'PLAN_NOT_CONFIGURED',
    })
  })

  it('sin versiones, la v1 de siempre también trae `porPlan` (sus tres planes)', () => {
    expect(REPARTOS_V1.versiones[0].porPlan).toEqual(REPARTO_V1)
  })
})

// Task 12a: la aceptación híbrida lee la vigente con la conexión de SU transacción (ya tiene el candado de la oferta): la misma
// sentencia, sin pedir otra conexión del pool y sin tocar la caché.
describe('repartosPublicados con `db`', () => {
  it('usa la conexión que recibe, es estricta y no llena la caché', async () => {
    const tx = {
      $queryRaw: jest
        .fn()
        .mockResolvedValue(comoLeidasCon('v2', [v1(), { id: 'v2', number: 2, status: 'PUBLISHED', definition: conListas() }])),
    }
    const r = await repartosPublicados({ estricto: true, db: tx as never })
    expect(r.vigente).toBe(2)
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1)
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    // La caché no se llenó con esa lectura: la siguiente sin `db` va a la base global.
    base([], null)
    expect((await repartosPublicados()).vigente).toBe(1)
    const rota = {
      $queryRaw: jest.fn().mockResolvedValue(comoLeidasCon('v2', [v1(), { id: 'v2', number: 2, status: 'PUBLISHED', definition: DANADA }])),
    }
    await expect(repartosPublicados({ estricto: true, db: rota as never })).rejects.toMatchObject({
      statusCode: 503,
      code: 'PLAN_NOT_CONFIGURED',
    })
  })
})

function comoLeidasCon(punteroId: string, filas: Fila[]) {
  return filas.map(f => ({ ...f, publishedAt: new Date('2026-11-30T12:00:00Z'), currentVersionId: punteroId }))
}
