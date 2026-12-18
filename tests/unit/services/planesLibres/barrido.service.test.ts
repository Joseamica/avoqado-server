// D2: el barrido de los 3 días — candado ocupado, otro plan que sigue y el paso a Gratis (auditoría y aviso PENDIENTE dentro de la
// transacción; el correo NO lo manda el barrido: sale por el reintento del trabajo), que «qué manda ahora» se decide con el reloj de este
// momento (no con el `ahora` de la pasada), que un negocio que falla no tumba la pasada, y la paginación. Lo que escriben los contratos y
// qué plan manda se simulan (sus propias pruebas); contra Postgres: `tests/integration/planesLibres/barrido.integration.test.ts`.
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  planQueManda: jest.fn(),
  tomarCandadosDelPlan: jest.fn(),
}))
jest.mock('@/services/planesLibres/contratoLocal.service', () => ({
  finDeLasConcesiones: jest.requireActual('@/services/planesLibres/contratoLocal.service').finDeLasConcesiones,
  terminarContratoLocal: jest.fn(),
  sincronizarTierDelNegocio: jest.fn(),
}))
jest.mock('@/services/planesLibres/avisosDelPlan.service', () => ({
  diaLocal: jest.requireActual('@/services/planesLibres/avisosDelPlan.service').diaLocal,
  mandarAviso: jest.fn(),
}))
jest.mock('@/services/activityAudit.service', () => ({ writeLegacyActivityAuditTx: jest.fn() }))

import logger from '@/config/logger'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { mandarAviso } from '@/services/planesLibres/avisosDelPlan.service'
import { barrerNegocio, barrerVencidos } from '@/services/planesLibres/barrido.service'
import { sincronizarTierDelNegocio, terminarContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { planQueManda, tomarCandadosDelPlan } from '@/services/planesLibres/planQueManda'

const MIN = 60_000
const HORA = 60 * MIN
const DIA = 24 * HORA
const V = 'cvenue0000000000000000001'
// 22:00 del 17-dic en Ciudad de México (ya es 18-dic en UTC).
const AHORA = new Date('2026-12-18T04:00:00.000Z')
// Una prueba cuyo fin + 3 días fue a las 21:00 del 17-dic en CDMX (03:00Z del 18) y una prórroga que terminó a las 20:00 (sin gracia).
const PRUEBA = { id: 'cprueba00000000000000000a', tipo: 'PRUEBA', planId: 'PRO', endsAt: new Date('2026-12-15T03:00:00.000Z') }
const PRORROGA = { id: 'cprorroga0000000000000000', tipo: 'PRORROGA', planId: 'BASICO_2', endsAt: new Date('2026-12-18T02:00:00.000Z') }
const FIN_DE_LA_PRUEBA = new Date('2026-12-18T03:00:00.000Z')

const plan = (fuente: string) => ({ fuente }) as never
const negocios = (n: number, desde = 0) =>
  Array.from({ length: n }, (_, i) => ({ venueId: `cvenue${String(desde + i).padStart(19, '0')}` })) as never

let orden: string[]

beforeEach(() => {
  orden = []
  // El reloj de este momento = el de la pasada, salvo en las pruebas que lo adelantan.
  jest.spyOn(Date, 'now').mockReturnValue(AHORA.getTime())
  ;(tomarCandadosDelPlan as jest.Mock).mockResolvedValue(true)
  ;(planQueManda as jest.Mock).mockResolvedValue(plan('NINGUNO'))
  ;(terminarContratoLocal as jest.Mock).mockResolvedValue(undefined)
  ;(sincronizarTierDelNegocio as jest.Mock).mockResolvedValue(undefined)
  ;(writeLegacyActivityAuditTx as jest.Mock).mockImplementation(async () => void orden.push('auditoria'))
  ;(mandarAviso as jest.Mock).mockImplementation(async () => {
    orden.push('correo')
    return true
  })
  prismaMock.$transaction.mockImplementation(async (cb: any) => {
    const r = await cb(prismaMock)
    orden.push('commit')
    return r
  })
  prismaMock.contratoLocal.findMany.mockReset().mockResolvedValue([PRUEBA, PRORROGA] as never)
  prismaMock.contratoLocal.groupBy.mockReset().mockResolvedValue([] as never)
  prismaMock.venue.findUnique.mockReset().mockResolvedValue({ timezone: 'America/Mexico_City' } as never)
  prismaMock.avisoDelPlan.createMany.mockReset().mockImplementation((async () => {
    orden.push('aviso')
    return { count: 1 }
  }) as never)
})

describe('barrerNegocio', () => {
  it('candado ocupado → CANDADO sin escribir nada (ni contratos, ni tier, ni auditoría, ni correo)', async () => {
    ;(tomarCandadosDelPlan as jest.Mock).mockResolvedValue(false)
    expect(await barrerNegocio(V, AHORA)).toBe('CANDADO')
    expect(tomarCandadosDelPlan).toHaveBeenCalledWith(prismaMock, V, { esperar: false })
    expect(prismaMock.contratoLocal.findMany).not.toHaveBeenCalled()
    expect(terminarContratoLocal).not.toHaveBeenCalled()
    expect(sincronizarTierDelNegocio).not.toHaveBeenCalled()
    expect(writeLegacyActivityAuditTx).not.toHaveBeenCalled()
    expect(mandarAviso).not.toHaveBeenCalled()
  })

  it('bajo el candado vuelve a leer los vencidos de ESE negocio con el criterio de los candidatos', async () => {
    await barrerNegocio(V, AHORA)
    const where = (prismaMock.contratoLocal.findMany.mock.calls[0][0] as any).where
    expect(where).toEqual({
      venueId: V,
      endedAt: null,
      OR: [
        { tipo: 'PRORROGA', endsAt: { lte: AHORA } },
        { tipo: { not: 'PRORROGA' }, endsAt: { lte: new Date(AHORA.getTime() - 3 * DIA) } },
      ],
    })
    expect((prismaMock.contratoLocal.findMany.mock.calls[0][0] as any).take).toBeGreaterThan(0)
  })

  it('otro barrido ya los terminó → SIGUE sin preguntar el plan, sin auditoría ni correo', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([])
    expect(await barrerNegocio(V, AHORA)).toBe('SIGUE')
    expect(terminarContratoLocal).not.toHaveBeenCalled()
    expect(planQueManda).not.toHaveBeenCalled()
    expect(writeLegacyActivityAuditTx).not.toHaveBeenCalled()
    expect(mandarAviso).not.toHaveBeenCalled()
  })

  it.each(['CLASICO', 'LOCAL', 'HIBRIDO'])(
    'otro plan lo cubre (fuente %s) → termina lo vencido y SIGUE, sin auditoría de Gratis ni correo',
    async fuente => {
      ;(planQueManda as jest.Mock).mockResolvedValue(plan(fuente))
      expect(await barrerNegocio(V, AHORA)).toBe('SIGUE')
      expect(terminarContratoLocal).toHaveBeenCalledWith(prismaMock, PRUEBA.id, FIN_DE_LA_PRUEBA)
      expect(terminarContratoLocal).toHaveBeenCalledWith(prismaMock, PRORROGA.id, PRORROGA.endsAt)
      expect(planQueManda).toHaveBeenCalledWith(V, AHORA, prismaMock)
      expect(sincronizarTierDelNegocio).not.toHaveBeenCalled()
      expect(writeLegacyActivityAuditTx).not.toHaveBeenCalled()
      expect(prismaMock.avisoDelPlan.createMany).not.toHaveBeenCalled()
      expect(mandarAviso).not.toHaveBeenCalled()
    },
  )

  it('NINGUNO → A_GRATIS: termina cada uno en el fin de sus concesiones, deja el tier, audita y deja el aviso PENDIENTE, sin mandar el correo', async () => {
    expect(await barrerNegocio(V, AHORA)).toBe('A_GRATIS')
    // La prueba en su fin + 3 días; la prórroga en su `endsAt` exacto (sin gracia).
    expect(terminarContratoLocal).toHaveBeenCalledWith(prismaMock, PRUEBA.id, FIN_DE_LA_PRUEBA)
    expect(terminarContratoLocal).toHaveBeenCalledWith(prismaMock, PRORROGA.id, PRORROGA.endsAt)
    // Dos preguntas, en la transacción: ANTES de terminarlos, qué plan mandaba justo antes del corte (el del aviso; Codex b1d r3 #2), y
    // DESPUÉS, qué manda ahora, con el reloj de la pasada.
    const [antes, despues] = (planQueManda as jest.Mock).mock.invocationCallOrder
    const terminados = (terminarContratoLocal as jest.Mock).mock.invocationCallOrder
    expect(antes).toBeLessThan(Math.min(...terminados))
    expect(despues).toBeGreaterThan(Math.max(...terminados))
    expect((planQueManda as jest.Mock).mock.calls).toEqual([
      [V, new Date(FIN_DE_LA_PRUEBA.getTime() - 1), prismaMock],
      [V, AHORA, prismaMock],
    ])
    expect(sincronizarTierDelNegocio).toHaveBeenCalledWith(prismaMock, V, AHORA)
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledWith(prismaMock, {
      action: 'PLAN_PASO_A_GRATIS',
      entity: 'Venue',
      entityId: V,
      venueId: V,
      staffId: null,
      data: { contratos: [PRUEBA.id, PRORROGA.id], fin: FIN_DE_LA_PRUEBA.toISOString() },
    })
    // El día del corte en la zona del negocio (17-dic en CDMX, aunque en UTC ya sea 18), como medianoche UTC: el aviso nace PENDIENTE
    // en la misma transacción y lo manda el reintento del trabajo (Codex b1d r1 #2: un Resend lento no frena el corte de los demás).
    // Lleva el plan que terminó en ESE corte (Codex b1d r2 #2). Aquí la simulación dice que justo antes nadie mandaba (no debería pasar):
    // entonces, el del contrato que termina en `fin` (la prueba Pro, no la prórroga).
    const paraFecha = new Date('2026-12-17T00:00:00.000Z')
    expect(prismaMock.avisoDelPlan.createMany).toHaveBeenCalledWith({
      data: [{ venueId: V, tipo: 'PASO_A_GRATIS', paraFecha, planId: 'PRO' }],
      skipDuplicates: true,
    })
    expect(mandarAviso).not.toHaveBeenCalled()
    expect(orden).toEqual(['auditoria', 'aviso', 'commit'])
  })

  it('una zona rota en el negocio → el día del corte se cuenta en la zona por defecto (CDMX)', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'No/Existe' } as never)
    await barrerNegocio(V, AHORA)
    expect(prismaMock.avisoDelPlan.createMany).toHaveBeenCalledWith({
      data: [{ venueId: V, tipo: 'PASO_A_GRATIS', paraFecha: new Date('2026-12-17T00:00:00.000Z'), planId: 'PRO' }],
      skipDuplicates: true,
    })
  })

  it('si justo antes del corte no mandaba un plan local (no debería), el aviso guarda el del contrato que termina en `fin`; con varios, el último (Codex b1d r2 #2)', async () => {
    // Una prórroga que termina justo donde termina la gracia de la prueba: empatan en el fin; va después en el orden (endsAt, id).
    const PRORROGA_AL_FIN = { ...PRORROGA, endsAt: FIN_DE_LA_PRUEBA }
    prismaMock.contratoLocal.findMany.mockResolvedValue([PRUEBA, PRORROGA_AL_FIN] as never)
    jest.spyOn(Date, 'now').mockReturnValue(FIN_DE_LA_PRUEBA.getTime() + HORA)
    expect(await barrerNegocio(V, new Date(FIN_DE_LA_PRUEBA.getTime() + HORA))).toBe('A_GRATIS')
    expect((prismaMock.avisoDelPlan.createMany.mock.calls[0][0] as any).data[0].planId).toBe('BASICO_2')
  })

  it('el aviso guarda el plan que MANDABA justo antes del corte, con la regla de rango: Premium y Pro con el mismo fin → Premium, aunque el Pro vaya después en el orden (Codex b1d r3 #2)', async () => {
    const FIN = new Date('2026-12-18T03:00:00.000Z')
    const PREMIUM = { id: 'ccortesia0000000000000001', tipo: 'CORTESIA', planId: 'PREMIUM', endsAt: new Date(FIN.getTime() - 3 * DIA) }
    const PRO = { id: 'ccortesia0000000000000002', tipo: 'CORTESIA', planId: 'PRO', endsAt: PREMIUM.endsAt }
    prismaMock.contratoLocal.findMany.mockResolvedValue([PREMIUM, PRO] as never)
    ;(planQueManda as jest.Mock).mockImplementation(async (_v: string, t: Date) =>
      t.getTime() < FIN.getTime() ? { fuente: 'LOCAL', planId: 'PREMIUM' } : plan('NINGUNO'),
    )
    expect(await barrerNegocio(V, AHORA)).toBe('A_GRATIS')
    expect(planQueManda).toHaveBeenCalledWith(V, new Date(FIN.getTime() - 1), prismaMock)
    expect((prismaMock.avisoDelPlan.createMany.mock.calls[0][0] as any).data[0].planId).toBe('PREMIUM')
  })

  it('un solo reloj bajo el candado: un segundo contrato que vence entre el `ahora` de la pasada y este momento se cierra en la misma vuelta (Codex b1d r2 #4)', async () => {
    // Prueba Pro cuya gracia terminó a las 21:00 y prepago Básico pegado cuya gracia terminó a las 22:01: la pasada arrancó a las 22:00
    // y llega a este negocio a las 22:02. Con dos relojes cerraba sólo la prueba, decidía Gratis con «ahora» y la siguiente vuelta
    // volvía a auditar otro paso a Gratis por el prepago, con otro `fin`.
    const reloj = new Date(AHORA.getTime() + 2 * MIN)
    jest.spyOn(Date, 'now').mockReturnValue(reloj.getTime())
    const PREPAGO = {
      id: 'cprepago0000000000000000a',
      tipo: 'PREPAGO',
      planId: 'BASICO_2',
      endsAt: new Date(AHORA.getTime() + MIN - 3 * DIA),
    }
    prismaMock.contratoLocal.findMany.mockImplementation((async ({ where }: any) => {
      const tope = where.OR[1].endsAt.lte.getTime()
      return [PRUEBA, PREPAGO].filter(c => c.endsAt.getTime() <= tope)
    }) as never)
    expect(await barrerNegocio(V, AHORA)).toBe('A_GRATIS')
    expect((prismaMock.contratoLocal.findMany.mock.calls[0][0] as any).where.OR).toEqual([
      { tipo: 'PRORROGA', endsAt: { lte: reloj } },
      { tipo: { not: 'PRORROGA' }, endsAt: { lte: new Date(reloj.getTime() - 3 * DIA) } },
    ])
    expect(terminarContratoLocal).toHaveBeenCalledWith(prismaMock, PREPAGO.id, new Date(PREPAGO.endsAt.getTime() + 3 * DIA))
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledTimes(1)
    expect((writeLegacyActivityAuditTx as jest.Mock).mock.calls[0][1].data).toEqual({
      contratos: [PRUEBA.id, PREPAGO.id],
      fin: new Date(PREPAGO.endsAt.getTime() + 3 * DIA).toISOString(),
    })
    expect((prismaMock.avisoDelPlan.createMany.mock.calls[0][0] as any).data[0].planId).toBe('BASICO_2')
  })

  it('decide «qué manda ahora» con el reloj de este momento: un plan que empezó después de arrancar la pasada lo cubre (Codex b1d r1 #1)', async () => {
    // La pasada arrancó a las 22:00 y llega a este negocio a las 22:02; un plan nuevo empezó a las 22:01.
    const reloj = new Date(AHORA.getTime() + 2 * MIN)
    jest.spyOn(Date, 'now').mockReturnValue(reloj.getTime())
    ;(planQueManda as jest.Mock).mockImplementation(async (_v: string, t: Date) =>
      plan(t.getTime() >= AHORA.getTime() + MIN ? 'LOCAL' : 'NINGUNO'),
    )
    expect(await barrerNegocio(V, AHORA)).toBe('SIGUE')
    expect(planQueManda).toHaveBeenCalledWith(V, reloj, prismaMock)
    // Lo vencido también se elige con el reloj de este momento: un solo reloj (Codex b1d r2 #4).
    expect((prismaMock.contratoLocal.findMany.mock.calls[0][0] as any).where.OR[0]).toEqual({ tipo: 'PRORROGA', endsAt: { lte: reloj } })
    expect(sincronizarTierDelNegocio).not.toHaveBeenCalled()
    expect(writeLegacyActivityAuditTx).not.toHaveBeenCalled()
    expect(prismaMock.avisoDelPlan.createMany).not.toHaveBeenCalled()
  })

  it('el tier del paso a Gratis también se escribe con el reloj de este momento; un `ahora` adelantado al reloj se respeta', async () => {
    const reloj = new Date(AHORA.getTime() + 2 * MIN)
    jest.spyOn(Date, 'now').mockReturnValue(reloj.getTime())
    expect(await barrerNegocio(V, AHORA)).toBe('A_GRATIS')
    expect(sincronizarTierDelNegocio).toHaveBeenCalledWith(prismaMock, V, reloj)

    jest.clearAllMocks()
    jest.spyOn(Date, 'now').mockReturnValue(AHORA.getTime() - HORA)
    await barrerNegocio(V, AHORA)
    expect(planQueManda).toHaveBeenCalledWith(V, AHORA, prismaMock)
    expect(sincronizarTierDelNegocio).toHaveBeenCalledWith(prismaMock, V, AHORA)
  })

  it('la transacción falla → lanza y no manda correo', async () => {
    ;(terminarContratoLocal as jest.Mock).mockRejectedValue(new Error('choque'))
    await expect(barrerNegocio(V, AHORA)).rejects.toThrow('choque')
    expect(mandarAviso).not.toHaveBeenCalled()
  })
})

describe('barrerVencidos', () => {
  it('sin contratos locales (el interruptor apagado): una lectura vacía y no abre ninguna transacción', async () => {
    expect(await barrerVencidos(AHORA)).toEqual({ revisados: 0, aGratis: [], pospuestos: [] })
    expect(prismaMock.contratoLocal.groupBy).toHaveBeenCalledTimes(1)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  it('los candidatos: sin endedAt y con el fin de sus concesiones ya pasado, agrupados por negocio, de 100 en 100', async () => {
    await barrerVencidos(AHORA)
    expect(prismaMock.contratoLocal.groupBy).toHaveBeenCalledWith({
      by: ['venueId'],
      where: {
        endedAt: null,
        OR: [
          { tipo: 'PRORROGA', endsAt: { lte: AHORA } },
          { tipo: { not: 'PRORROGA' }, endsAt: { lte: new Date(AHORA.getTime() - 3 * DIA) } },
        ],
      },
      orderBy: { venueId: 'asc' },
      take: 100,
    })
  })

  it('la primera lectura reintenta un tropiezo de conexión', async () => {
    prismaMock.contratoLocal.groupBy
      .mockRejectedValueOnce(Object.assign(new Error("Can't reach database server"), { code: 'P1001' }))
      .mockResolvedValueOnce(negocios(1) as never)
    const r = await barrerVencidos(AHORA)
    expect(r.revisados).toBe(1)
    expect(prismaMock.contratoLocal.groupBy).toHaveBeenCalledTimes(2)
  }, 15_000)

  it('cuenta los que pasan a Gratis y pospone los del candado ocupado', async () => {
    prismaMock.contratoLocal.groupBy.mockResolvedValueOnce(negocios(3) as never)
    ;(tomarCandadosDelPlan as jest.Mock).mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const [a, b] = (negocios(3) as { venueId: string }[]).map(g => g.venueId)
    // Antes del corte mandaba su plan local (el del aviso, r3 #2); ahora, el primero queda sin plan y el tercero tiene un clásico.
    ;(planQueManda as jest.Mock).mockImplementation(async (v: string, t: Date) =>
      plan(t.getTime() < AHORA.getTime() ? 'LOCAL' : v === a ? 'NINGUNO' : 'CLASICO'),
    )
    expect(await barrerVencidos(AHORA)).toEqual({ revisados: 3, aGratis: [a], pospuestos: [{ venueId: b, motivo: 'CANDADO' }] })
  })

  it('un negocio que lanza no detiene a los demás (se registra con su venueId)', async () => {
    prismaMock.contratoLocal.groupBy.mockResolvedValueOnce(negocios(3) as never)
    ;(terminarContratoLocal as jest.Mock).mockRejectedValueOnce(new Error('choque'))
    const [a, b, c] = (negocios(3) as { venueId: string }[]).map(g => g.venueId)
    const r = await barrerVencidos(AHORA)
    expect(r).toEqual({ revisados: 3, aGratis: [b, c], pospuestos: [] })
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ venueId: a }))
  })

  it('pagina por venueId: una página llena pide la siguiente después del último; una incompleta termina la pasada', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([])
    prismaMock.contratoLocal.groupBy.mockResolvedValueOnce(negocios(100) as never).mockResolvedValueOnce(negocios(2, 100) as never)
    const r = await barrerVencidos(AHORA)
    expect(r.revisados).toBe(102)
    expect(prismaMock.contratoLocal.groupBy).toHaveBeenCalledTimes(2)
    expect((prismaMock.contratoLocal.groupBy.mock.calls[0][0] as any).where.venueId).toBeUndefined()
    expect((prismaMock.contratoLocal.groupBy.mock.calls[1][0] as any).where.venueId).toEqual({
      gt: `cvenue${String(99).padStart(19, '0')}`,
    })
  })

  it('con 20 páginas llenas para y lo avisa en el log (lo demás lo toma la siguiente pasada)', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([])
    let pagina = 0
    prismaMock.contratoLocal.groupBy.mockImplementation((async () => negocios(100, 100 * pagina++)) as never)
    const r = await barrerVencidos(AHORA)
    expect(prismaMock.contratoLocal.groupBy).toHaveBeenCalledTimes(20)
    expect(r.revisados).toBe(2000)
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('20'), expect.anything())
  })
})
