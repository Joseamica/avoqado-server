import { prismaMock } from '@tests/__helpers__/setup'
import logger from '@/config/logger'
import { getContext } from '@/observability/executionContext'
import { __olvidarNegociosDemoParaPruebas, omitirPorDemo } from '@/services/demo/candadoDemo'
import { barrerLlegadasConSello, ESPERA_TRAS_FALLA_MS, type MotivoDeLlegada } from '@/services/wallet/selloDeLlegada.service'
import { aTiempo } from '@tests/__helpers__/candadosDePostgres'

/**
 * Tarjeta de sellos, fase 3 (hz:ca384958:D4), S7: el barrido de llegadas como cola. La fila vive en una tabla falsa que
 * responde la lectura por tandas (filtro, orden y el punto por los valores leídos) y la escritura que aparta una llegada que
 * falló; `sellar` es inyectado. Lo que sólo Postgres puede decir (candados, generación, SKIP LOCKED) está en la integración.
 * La generación de una llegada es su columna `stampGeneration` (código r3 #2): la suben los escritores de la llegada y no depende
 * del reloj. Aquí vale 2 (no el 0 del default) para que la prueba la distinga; la marca (`stampEligibleAt`) sólo ordena la fila.
 */
type Fila = {
  id: string
  venueId: string
  checkedInAt: Date | null
  stampEligibleAt: Date | null
  stampProcessedAt: Date | null
  stampGeneration: number
}

/** Antes del reloj simulado de las pruebas, que arranca en 0: la lectura sólo toma las que ya tocan (código r4 #1). */
const T0 = new Date('1969-12-31T00:00:00Z').getTime()

function tabla(filas: Fila[], o: { moverFalla?: boolean } = {}) {
  const lecturas: unknown[] = []
  // La lectura va en una tx corta de arreglo (con su `statement_timeout`); la que aparta una falla, en una de función.
  prismaMock.$transaction.mockImplementation((async (arg: any) => (Array.isArray(arg) ? Promise.all(arg) : arg(prismaMock))) as never)
  prismaMock.reservation.findMany.mockImplementation((async (args: any) => {
    lecturas.push(args)
    const hasta = (args.where?.stampEligibleAt as { lte?: Date } | undefined)?.lte // las apartadas aún no tocan
    const despues = args.where?.OR
    const ultima = despues ? { at: despues[0].stampEligibleAt.gt as Date, id: despues[1].id.gt as string } : null
    return filas
      .filter(f => f.stampEligibleAt && !f.stampProcessedAt && (!hasta || f.stampEligibleAt.getTime() <= hasta.getTime()))
      .filter(
        f =>
          !ultima ||
          f.stampEligibleAt!.getTime() > ultima.at.getTime() ||
          (f.stampEligibleAt!.getTime() === ultima.at.getTime() && f.id > ultima.id),
      )
      .sort((a, b) => a.stampEligibleAt!.getTime() - b.stampEligibleAt!.getTime() || (a.id < b.id ? -1 : 1))
      .slice(0, args.take)
      .map(f => Object.fromEntries(Object.keys(args.select).map(k => [k, f[k as keyof Fila]]))) // lo que pide el `select`
  }) as never)
  prismaMock.reservation.updateMany.mockImplementation((async (args: any) => {
    if (o.moverFalla) throw new Error('la base no contestó')
    const w = args.where
    // Como Prisma: un filtro que falta no filtra. Sin la generación movería otra llegada; sin exigir la marca, resucitaría una
    // deshecha (marca null, misma generación). Las pruebas de abajo lo verían.
    const f = filas.find(
      x =>
        x.id === w.id &&
        x.venueId === w.venueId &&
        !x.stampProcessedAt &&
        (w.stampGeneration === undefined || x.stampGeneration === w.stampGeneration) &&
        ((w.stampEligibleAt as { not?: null } | undefined)?.not !== null || x.stampEligibleAt !== null),
    )
    if (f) f.stampEligibleAt = args.data.stampEligibleAt
    return { count: f ? 1 : 0 }
  }) as never)
  return { lecturas }
}

const pendiente = (i: number, o: Partial<Fila> = {}): Fila => ({
  id: `r${String(i).padStart(4, '0')}`,
  venueId: 'venue-1',
  checkedInAt: new Date(T0 + i * 1000 - 3_600_000),
  stampEligibleAt: new Date(T0 + i * 1000),
  stampProcessedAt: null,
  stampGeneration: 2,
  ...o,
})

/** Un `sellar` que cierra la llegada (como el de verdad) con el motivo dado, o la deja abierta si es SKIPPED. */
function sellarQue(filas: Fila[], decide: (id: string) => MotivoDeLlegada | Error) {
  return jest.fn(async (_venueId: string, id: string) => {
    const r = decide(id)
    if (r instanceof Error) throw r
    if (r !== 'SKIPPED') filas.find(f => f.id === id)!.stampProcessedAt = new Date()
    return { motivo: r }
  })
}

describe('barrerLlegadasConSello (S7)', () => {
  it('120 pendientes → una vuelta recorre las dos tandas (100 y 20) con el cursor de lo leído', async () => {
    const filas = Array.from({ length: 120 }, (_, i) => pendiente(i))
    const { lecturas } = tabla(filas)
    const sellar = sellarQue(filas, () => 'GRANTED')
    expect(await barrerLlegadasConSello({ sellar })).toEqual({ revisadas: 120, procesadas: 120, fallidas: 0, saltadas: 0 })
    expect(lecturas[0]).toMatchObject({
      where: { stampEligibleAt: { not: null }, stampProcessedAt: null },
      select: { id: true, venueId: true, stampEligibleAt: true, stampGeneration: true },
      orderBy: [{ stampEligibleAt: 'asc' }, { id: 'asc' }],
      take: 100,
    })
    expect(lecturas[1]).toMatchObject({
      where: {
        OR: [{ stampEligibleAt: { gt: filas[99].stampEligibleAt } }, { stampEligibleAt: filas[99].stampEligibleAt, id: { gt: 'r0099' } }],
      },
    })
    expect(sellar).toHaveBeenCalledWith('venue-1', 'r0000', 2, expect.any(Date)) // la generación es `stampGeneration`
  })

  it.each<MotivoDeLlegada>([
    'GRANTED',
    'ALREADY_STAMPED',
    'DAILY_LIMIT_REACHED',
    'NOT_PACKAGE',
    'NOT_QUALIFYING',
    'PASS_BOOKING',
    'NOT_ARRIVED',
    'STAMPS_DISABLED',
    'PROGRAM_INACTIVE',
    'NO_FEATURE',
    'NO_CUSTOMER',
  ])('%s cuenta como procesada y la llegada ya no vuelve a la fila', async motivo => {
    const filas = [pendiente(1)]
    tabla(filas)
    const sellar = sellarQue(filas, () => motivo)
    expect(await barrerLlegadasConSello({ sellar })).toEqual({ revisadas: 1, procesadas: 1, fallidas: 0, saltadas: 0 })
    expect(await barrerLlegadasConSello({ sellar })).toEqual({ revisadas: 0, procesadas: 0, fallidas: 0, saltadas: 0 })
  })

  it('inanición: 100 SKIPPED al frente (su cliente ocupado) + la 101 sana → la 101 se sella en la misma vuelta', async () => {
    const filas = Array.from({ length: 101 }, (_, i) => pendiente(i))
    tabla(filas)
    const sellar = sellarQue(filas, id => (id === 'r0100' ? 'GRANTED' : 'SKIPPED'))
    expect(await barrerLlegadasConSello({ sellar })).toEqual({ revisadas: 101, procesadas: 1, fallidas: 0, saltadas: 100 })
    expect(filas[100].stampProcessedAt).toBeInstanceOf(Date)
    expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled() // SKIPPED no escribe nada
  })

  it('inanición: 100 que fallan siempre + 5 nuevas → las 5 se sellan en la misma vuelta, con un aviso por cada fallida', async () => {
    const filas = Array.from({ length: 105 }, (_, i) => pendiente(i))
    tabla(filas)
    const sellar = sellarQue(filas, id => (Number(id.slice(1)) < 100 ? new Error('statement timeout') : 'GRANTED'))
    expect(await barrerLlegadasConSello({ sellar, reloj: () => 0 })).toEqual({ revisadas: 105, procesadas: 5, fallidas: 100, saltadas: 0 })
    expect(filas.slice(100).every(f => f.stampProcessedAt)).toBe(true)
    // Cada fallida, una vez en la vuelta, con su aviso, y apartada 10 min (código r4 #1).
    expect(sellar.mock.calls.filter(c => c[1] === 'r0000')).toHaveLength(1)
    expect(logger.error).toHaveBeenCalledTimes(100)
    expect(logger.error).toHaveBeenCalledWith('Sello de llegada falló', {
      reservationId: 'r0000',
      venueId: 'venue-1',
      error: expect.any(Error),
    })
    expect(filas[0].stampProcessedAt).toBeNull()
    expect(filas[0].stampEligibleAt!.getTime()).toBeGreaterThan(filas[104].stampEligibleAt!.getTime())
  })

  it('la escritura que la aparta también falla → sólo se registra, y la 101 se sella igual', async () => {
    const filas = Array.from({ length: 101 }, (_, i) => pendiente(i))
    tabla(filas, { moverFalla: true })
    const sellar = sellarQue(filas, id => (id === 'r0100' ? 'GRANTED' : new Error('lock timeout')))
    expect(await barrerLlegadasConSello({ sellar })).toEqual({ revisadas: 101, procesadas: 1, fallidas: 100, saltadas: 0 })
    expect(filas[100].stampProcessedAt).toBeInstanceOf(Date)
    expect(logger.error).toHaveBeenCalledWith('Sello de llegada: no se pudo apartar', expect.objectContaining({ reservationId: 'r0000' }))
  })

  it('r1 #1: las primeras fallan lento (20 s cada una) y tampoco se pueden apartar → la sana de atrás se sella en la MISMA vuelta', async () => {
    const filas = Array.from({ length: 4 }, (_, i) => pendiente(i))
    tabla(filas, { moverFalla: true })
    let ahora = 0
    const sellar = sellarQue(filas, id => {
      if (id === 'r0003') return 'GRANTED'
      ahora += 20_000
      return new Error('statement timeout')
    })
    expect(await barrerLlegadasConSello({ sellar, reloj: () => ahora })).toEqual({ revisadas: 4, procesadas: 1, fallidas: 3, saltadas: 0 })
    expect(filas[3].stampProcessedAt).toBeInstanceOf(Date)
  })

  it('código r5 #1: la llegada que se saltó una vez (su cliente ocupado) con 3 grupos de 5 fallas lentas de 14 s detrás → una vuelta intenta las 16 y la siguiente, 5 min después, la sella', async () => {
    const filas = Array.from({ length: 16 }, (_, i) => pendiente(i)) // r0000 es la sana; r0001–r0015 fallan lento
    tabla(filas)
    let ahora = 0
    let ocupada = true
    const sellar = sellarQue(filas, id => {
      if (id === 'r0000') {
        if (!ocupada) return 'GRANTED'
        ocupada = false
        return 'SKIPPED'
      }
      ahora += 14_000
      return new Error('statement timeout')
    })
    expect(await barrerLlegadasConSello({ sellar, reloj: () => ahora })).toEqual({
      revisadas: 16,
      procesadas: 0,
      fallidas: 15,
      saltadas: 1,
    })
    expect(sellar).toHaveBeenCalledTimes(16)
    expect(filas[0].stampProcessedAt).toBeNull()
    ahora = 5 * 60_000 // la vuelta siguiente, sin llegadas nuevas
    await barrerLlegadasConSello({ sellar, reloj: () => ahora })
    expect(filas[0].stampProcessedAt).toBeInstanceOf(Date)
    expect(sellar).toHaveBeenCalledTimes(17) // las 15 siguen apartadas: no vuelven antes de sus 10 min
  })

  it('la hora de la vuelta se fija al arrancar: la que se aparta y, por lo que tarda la vuelta, ya le tocaría otra vez, no se repite en la tanda 2', async () => {
    const filas = Array.from({ length: 101 }, (_, i) => pendiente(i))
    tabla(filas)
    let ahora = 0
    const sellar = sellarQue(filas, id => {
      if (id === 'r0000') return new Error('falla') // se aparta hasta los 10 min
      if (id === 'r0001') ahora += ESPERA_TRAS_FALLA_MS + 60_000 // una vuelta larguísima
      return 'GRANTED'
    })
    expect(await barrerLlegadasConSello({ sellar, reloj: () => ahora })).toEqual({
      revisadas: 101,
      procesadas: 100,
      fallidas: 1,
      saltadas: 0,
    })
    expect(sellar.mock.calls.filter(c => c[1] === 'r0000')).toHaveLength(1)
  })

  it('código r4 #1: una que falla siempre se aparta 10 min: no se reintenta antes y sí después, nunca se cierra; la escritura lleva su generación leída y exige la marca', async () => {
    const filas = [pendiente(1), pendiente(2)]
    tabla(filas)
    const sellar = sellarQue(filas, id => (id === 'r0001' ? new Error('siempre') : 'GRANTED'))
    const intentos = () => sellar.mock.calls.filter(c => c[1] === 'r0001').length
    let ahora = 0
    const vuelta = (t: number) => {
      ahora = t
      return barrerLlegadasConSello({ sellar, reloj: () => ahora })
    }
    await vuelta(0)
    expect(prismaMock.reservation.updateMany.mock.calls[0][0]).toEqual({
      where: { id: 'r0001', venueId: 'venue-1', stampProcessedAt: null, stampEligibleAt: { not: null }, stampGeneration: 2 },
      data: { stampEligibleAt: new Date(ESPERA_TRAS_FALLA_MS) },
    })
    await vuelta(ESPERA_TRAS_FALLA_MS - 1)
    expect(intentos()).toBe(1)
    await vuelta(ESPERA_TRAS_FALLA_MS)
    expect(intentos()).toBe(2)
    expect(filas[0].stampProcessedAt).toBeNull()
    expect(filas[0].stampEligibleAt).toEqual(new Date(2 * ESPERA_TRAS_FALLA_MS))
  })

  it('código r3 #1: la lectura de la tanda lleva su tope de 5 s y la tx que aparta la falla los tres de 1 s, también el de inactividad', async () => {
    const filas = [pendiente(1)]
    tabla(filas)
    await barrerLlegadasConSello({ sellar: sellarQue(filas, () => new Error('falla')) })
    const sentencias = prismaMock.$executeRaw.mock.calls.map((c: unknown[]) => (c[0] as string[]).join('?'))
    expect(sentencias).toEqual([
      "SET LOCAL statement_timeout = '5s'",
      "SET LOCAL lock_timeout = '1s'",
      "SET LOCAL statement_timeout = '1s'",
      "SET LOCAL idle_in_transaction_session_timeout = '1s'",
    ])
  })

  it('código r3 #2: deshacer y volver a marcar con la marca IDÉNTICA (el reloj repite el milisegundo) → la falla del intento viejo no mueve la llegada nueva', async () => {
    const filas = [pendiente(1)]
    tabla(filas)
    const marca = filas[0].stampEligibleAt!.getTime()
    let pasada: unknown
    const sellar = jest.fn(async (_v: string, _id: string, generacion: unknown) => {
      pasada = generacion
      // RECEPCIÓN deshace y la vuelve a marcar en el MISMO milisegundo: la marca queda igual y el escritor sube la generación.
      filas[0].stampGeneration += 1
      throw new Error('el intento viejo se cayó')
    })
    expect(await barrerLlegadasConSello({ sellar })).toMatchObject({ fallidas: 1 })
    expect(pasada).toBe(2) // el barrido pasa la generación que leyó
    expect(prismaMock.reservation.updateMany).toHaveBeenCalledTimes(1)
    expect(filas[0].stampEligibleAt!.getTime()).toBe(marca) // no se apartó
    expect(filas[0]).toMatchObject({ stampGeneration: 3, stampProcessedAt: null })
  })

  it('código r3 #2: deshecha a media vuelta (marca null, MISMA generación) y el intento falla → la escritura de la falla no la resucita', async () => {
    const filas = [pendiente(1)]
    tabla(filas)
    const sellar = jest.fn(async () => {
      filas[0].stampEligibleAt = null // deshacer borra la marca y no toca la generación
      throw new Error('el intento se cayó')
    })
    expect(await barrerLlegadasConSello({ sellar })).toMatchObject({ fallidas: 1 })
    expect(prismaMock.reservation.updateMany).toHaveBeenCalledTimes(1)
    expect(filas[0]).toMatchObject({ stampEligibleAt: null, stampGeneration: 2 })
  })

  it('código r2 #6: el aviso de la falla y la escritura que la aparta corren con SU negocio en el contexto', async () => {
    const filas = [pendiente(1, { venueId: 'venue-7' })]
    tabla(filas, { moverFalla: true })
    const negocios: Array<string | undefined> = []
    ;(logger.error as jest.Mock).mockImplementation(() => negocios.push(getContext()?.negocioFijado))
    const real = prismaMock.reservation.updateMany.getMockImplementation()!
    prismaMock.reservation.updateMany.mockImplementation(((args: unknown) => {
      negocios.push(getContext()?.negocioFijado)
      return real(args as never)
    }) as never)
    try {
      await barrerLlegadasConSello({ sellar: sellarQue(filas, () => new Error('falla')) })
    } finally {
      ;(logger.error as jest.Mock).mockImplementation(() => undefined)
    }
    // el aviso de la falla, la escritura que la aparta y el aviso de que esa escritura también falló
    expect(negocios).toEqual(['venue-7', 'venue-7', 'venue-7'])
  })

  it('una segunda llamada con la primera en curso no arranca otra', async () => {
    const filas = [pendiente(1)]
    tabla(filas)
    let soltar: () => void = () => undefined
    const lenta = jest.fn(
      () =>
        new Promise<{ motivo: MotivoDeLlegada }>(r => {
          soltar = () => r({ motivo: 'GRANTED' })
        }),
    )
    const primera = barrerLlegadasConSello({ sellar: lenta })
    await new Promise(r => setImmediate(r))
    expect(await barrerLlegadasConSello({ sellar: lenta })).toEqual({ revisadas: 0, procesadas: 0, fallidas: 0, saltadas: 0 })
    soltar()
    expect(await primera).toMatchObject({ procesadas: 1 })
    expect(lenta).toHaveBeenCalledTimes(1)
  })

  it('candado demo: cada llegada corre con SU negocio en el contexto (el correo de punta a punta: selloDeLlegada.demo.integration)', async () => {
    __olvidarNegociosDemoParaPruebas()
    prismaMock.venue.findUnique.mockResolvedValue({ status: 'LIVE_DEMO' } as never)
    const filas = [pendiente(1, { venueId: 'venue-demo' })]
    tabla(filas)
    let motivo: string | null | undefined
    const sellar = jest.fn(async () => {
      expect(getContext()?.negocioFijado).toBe('venue-demo')
      motivo = await omitirPorDemo('correo', 'ana.real@ejemplo.test')
      filas[0].stampProcessedAt = new Date()
      return { motivo: 'GRANTED' as const }
    })
    expect(await barrerLlegadasConSello({ sellar })).toMatchObject({ procesadas: 1 })
    expect(motivo).toBe('negocio demo')
    // Control: el mismo correo, fuera del negocio, sí saldría (el candado lo puso `conNegocio`).
    expect(await omitirPorDemo('correo', 'ana.real@ejemplo.test')).toBeNull()
    __olvidarNegociosDemoParaPruebas()
  })

  it('la lectura de entrada reintenta un tropiezo de conexión (regla cron-jobs.md)', async () => {
    const filas = [pendiente(1)]
    tabla(filas)
    const real = prismaMock.reservation.findMany.getMockImplementation()!
    prismaMock.reservation.findMany.mockImplementationOnce((() =>
      Promise.reject(Object.assign(new Error("Can't reach database server"), { code: 'P1001' }))) as never)
    prismaMock.reservation.findMany.mockImplementation(real)
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
    try {
      const vuelta = barrerLlegadasConSello({ sellar: sellarQue(filas, () => 'GRANTED') })
      await jest.advanceTimersByTimeAsync(5_000)
      expect(await vuelta).toMatchObject({ procesadas: 1 })
    } finally {
      jest.useRealTimers()
    }
  })

  /** Un `sellar` que se cuelga para siempre en `colgada` (cada intento deja con qué soltarlo) y cierra las demás con GRANTED. */
  function sellarConColgada(filas: Fila[], colgada: string) {
    const soltar: Array<() => void> = []
    const sellar = jest.fn((_v: string, id: string) => {
      if (id === colgada) return new Promise<{ motivo: MotivoDeLlegada }>(r => soltar.push(() => r({ motivo: 'SKIPPED' })))
      filas.find(f => f.id === id)!.stampProcessedAt = new Date()
      return Promise.resolve({ motivo: 'GRANTED' as MotivoDeLlegada })
    })
    return { sellar, soltar }
  }

  it('código r5 #2: un intento que nunca contesta → mientras siga colgado, otras dos llamadas regresan al instante sin leer la fila ni intentar nada', async () => {
    const filas = [pendiente(1), pendiente(2)]
    tabla(filas)
    const { sellar, soltar } = sellarConColgada(filas, 'r0001')
    let ahora = 0
    const primera = barrerLlegadasConSello({ sellar, reloj: () => ahora })
    try {
      await new Promise(r => setImmediate(r))
      expect(sellar).toHaveBeenCalledTimes(1)
      const lecturas = prismaMock.reservation.findMany.mock.calls.length
      // Pasado el viejo tope por llegada (15 s) y el viejo vigía de la vuelta (5 min): sigue siendo una vuelta a la vez.
      for (const t of [16_000, 6 * 60_000]) {
        ahora = t
        expect(await aTiempo(barrerLlegadasConSello({ sellar, reloj: () => ahora }), 500, 'la llamada esperó a la colgada')).toEqual({
          revisadas: 0,
          procesadas: 0,
          fallidas: 0,
          saltadas: 0,
        })
      }
      expect(prismaMock.reservation.findMany).toHaveBeenCalledTimes(lecturas)
      expect(sellar).toHaveBeenCalledTimes(1)
      expect(logger.error).not.toHaveBeenCalled()
    } finally {
      while (soltar.length) soltar.shift()!()
      await primera
    }
    expect(filas[1].stampProcessedAt).toBeInstanceOf(Date) // al contestar, la misma vuelta sigue con la de atrás
  })
})
