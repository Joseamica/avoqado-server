import {
  MARGEN_DE_LECTURA_ANTES_MS,
  MARGEN_DE_LECTURA_MS,
  TOLERANCIA_RELOJ_ADELANTADO_MS,
  VENTANA_HORA_DEL_APARATO_MS,
  capturadaAntesDeLlegar,
  conHoraRealDelAparato,
  dondeHoraRealEntre,
  horaDeLaMarca,
  horaDelToque,
  horaPorEdad,
  horaRealDelAparato,
  sqlHoraReal,
  sqlRangoHoraReal,
} from '@/services/shared/horaRealDelAparato'
import { llegadaDeLaPeticion } from '@/services/shared/horaRealDelAparato'
import { runWithContext, type ExecutionContext } from '@/observability/executionContext'

const llegada = new Date('2026-11-12T06:10:00.000Z') // 00:10 del 12 en CDMX
const vendida = new Date('2026-11-12T05:50:00.000Z') // 23:50 del 11 en CDMX

describe('horaRealDelAparato — la hora del aparato que se guarda para los reportes (D93, «B»)', () => {
  it('de la cola, con su hora antes de la llegada: la guarda tal cual', () => {
    expect(horaRealDelAparato({ isOfflineReplay: true, createdAtLocal: vendida.getTime() }, llegada)).toEqual(vendida)
  })

  it('acepta epoch ms en texto de dígitos e ISO', () => {
    expect(horaRealDelAparato({ isOfflineReplay: true, createdAtLocal: String(vendida.getTime()) }, llegada)).toEqual(vendida)
    expect(horaRealDelAparato({ isOfflineReplay: true, createdAtLocal: vendida.toISOString() }, llegada)).toEqual(vendida)
  })

  it('en línea (sin isOfflineReplay) nunca la guarda, aunque mande la hora', () => {
    expect(horaRealDelAparato({ createdAtLocal: vendida.getTime() }, llegada)).toBeNull()
    expect(horaRealDelAparato({ isOfflineReplay: false, createdAtLocal: vendida.getTime() }, llegada)).toBeNull()
  })

  it('sin hora o ilegible: null (= llegada, como hoy)', () => {
    for (const v of [undefined, null, '', 'ayer', '12abc', Number.NaN, {}]) {
      expect(horaRealDelAparato({ isOfflineReplay: true, createdAtLocal: v }, llegada)).toBeNull()
    }
  })

  it('reloj adelantado (igual o después de la llegada): null, no se recorta a la llegada', () => {
    expect(horaRealDelAparato({ isOfflineReplay: true, createdAtLocal: llegada.getTime() }, llegada)).toBeNull()
    expect(horaRealDelAparato({ isOfflineReplay: true, createdAtLocal: llegada.getTime() + 60_000 }, llegada)).toBeNull()
  })

  it('más vieja que 24 h (o justo en la orilla): null, no se recorta a la orilla', () => {
    const orilla = llegada.getTime() - VENTANA_HORA_DEL_APARATO_MS
    expect(horaRealDelAparato({ isOfflineReplay: true, createdAtLocal: orilla }, llegada)).toBeNull()
    expect(horaRealDelAparato({ isOfflineReplay: true, createdAtLocal: orilla - 1 }, llegada)).toBeNull()
    expect(horaRealDelAparato({ isOfflineReplay: true, createdAtLocal: orilla + 1 }, llegada)).toEqual(new Date(orilla + 1))
  })

  it('el piso de clampSoldAt (sync) cae en la orilla y se descarta', () => {
    // clampSoldAt recorta a [ahora − 24 h, ahora] con un `ahora` anterior (o igual) a la llegada de payCashOrder.
    const ahoraDelSync = new Date(llegada.getTime() - 3)
    const recortada = ahoraDelSync.getTime() - VENTANA_HORA_DEL_APARATO_MS
    expect(horaRealDelAparato({ isOfflineReplay: true, createdAtLocal: recortada }, llegada)).toBeNull()
    expect(
      horaRealDelAparato({ isOfflineReplay: true, createdAtLocal: llegada.getTime() - VENTANA_HORA_DEL_APARATO_MS }, llegada),
    ).toBeNull()
  })

  it('conHoraRealDelAparato: {} cuando no hay hora (la escritura queda como hoy)', () => {
    expect(conHoraRealDelAparato({ isOfflineReplay: false, createdAtLocal: vendida.getTime() }, llegada)).toEqual({})
    expect(conHoraRealDelAparato({ isOfflineReplay: true, createdAtLocal: vendida.getTime() }, llegada)).toEqual({
      clientCreatedAt: vendida,
    })
  })
})

/**
 * Tarjeta de sellos, Codex código r2 · R3 (hz:ca384958:D2): la guarda del premio sólo se salta con una venta de la cola que dice
 * CUÁNDO se capturó, y antes de llegar. Todas las colas que crean venta con `isOfflineReplay` mandan esa hora.
 */
describe('capturadaAntesDeLlegar — la cola dice cuándo se capturó la venta, antes de llegar', () => {
  it('de la cola con su hora (número, dígitos o ISO) antes de la llegada: sí', () => {
    for (const v of [vendida.getTime(), String(vendida.getTime()), vendida.toISOString()]) {
      expect(capturadaAntesDeLlegar({ isOfflineReplay: true, createdAtLocal: v }, llegada)).toBe(true)
    }
  })

  it('sin la ventana de 24 h: una cola que tardó un fin de semana también ya ocurrió', () => {
    const haceTresDias = llegada.getTime() - 3 * VENTANA_HORA_DEL_APARATO_MS
    expect(capturadaAntesDeLlegar({ isOfflineReplay: true, createdAtLocal: haceTresDias }, llegada)).toBe(true)
  })

  it('🔴 la marca sola no basta: sin hora o ilegible, no', () => {
    for (const v of [undefined, null, '', 'ayer', '12abc', Number.NaN, {}]) {
      expect(capturadaAntesDeLlegar({ isOfflineReplay: true, createdAtLocal: v }, llegada)).toBe(false)
    }
  })

  it('🔴 R3b (Codex r3): un reloj adelantado hasta 5 min todavía es la cola (la reserva del efectivo sube al instante)', () => {
    expect(TOLERANCIA_RELOJ_ADELANTADO_MS).toBe(5 * 60_000)
    for (const adelanto of [0, 60_000, TOLERANCIA_RELOJ_ADELANTADO_MS - 1]) {
      expect(capturadaAntesDeLlegar({ isOfflineReplay: true, createdAtLocal: llegada.getTime() + adelanto }, llegada)).toBe(true)
    }
  })

  it('🔴 más adelantada que la tolerancia: no (no pudo venderse antes de llegar)', () => {
    for (const adelanto of [TOLERANCIA_RELOJ_ADELANTADO_MS, TOLERANCIA_RELOJ_ADELANTADO_MS + 1, 60 * 60_000]) {
      expect(capturadaAntesDeLlegar({ isOfflineReplay: true, createdAtLocal: llegada.getTime() + adelanto }, llegada)).toBe(false)
    }
  })

  it('la tolerancia es sólo de esta decisión: la hora que se guarda para los reportes sigue descartando un reloj adelantado', () => {
    expect(horaRealDelAparato({ isOfflineReplay: true, createdAtLocal: llegada.getTime() + 60_000 }, llegada)).toBeNull()
  })

  it('sin la marca, aunque mande la hora: no', () => {
    expect(capturadaAntesDeLlegar({ createdAtLocal: vendida.getTime() }, llegada)).toBe(false)
    expect(capturadaAntesDeLlegar({ isOfflineReplay: false, createdAtLocal: vendida.getTime() }, llegada)).toBe(false)
  })
})

describe('dondeHoraRealEntre — el rango por la hora real envuelve al where de quien llama', () => {
  const desde = new Date('2026-11-11T06:00:00.000Z')
  const hasta = new Date('2026-11-12T05:59:59.999Z')

  it('envuelve en AND sin mezclar las llaves OR/AND del where original', () => {
    const where = { venueId: 'v1', AND: [{ OR: [{ cardBrand: null }] }] }
    const r = dondeHoraRealEntre(where, desde, hasta)
    expect(r.AND[0]).toBe(where)
    expect(r.AND[1]).toEqual({
      createdAt: { gte: new Date(desde.getTime() - MARGEN_DE_LECTURA_ANTES_MS), lte: new Date(hasta.getTime() + MARGEN_DE_LECTURA_MS) },
      OR: [{ clientCreatedAt: { gte: desde, lte: hasta } }, { clientCreatedAt: null, createdAt: { gte: desde, lte: hasta } }],
    })
  })

  /** Evalúa el filtro en memoria como lo haría Postgres, para probar la lógica con filas de ejemplo. */
  const entra = (fila: { createdAt: Date; clientCreatedAt: Date | null }) => {
    const c = dondeHoraRealEntre({}, desde, hasta).AND[1] as any
    const enRango = (d: Date, r: { gte: Date; lte: Date }) => d >= r.gte && d <= r.lte
    if (!enRango(fila.createdAt, c.createdAt)) return false
    return fila.clientCreatedAt ? enRango(fila.clientCreatedAt, c.OR[0].clientCreatedAt) : enRango(fila.createdAt, c.OR[1].createdAt)
  }

  it('la venta de las 23:50 del 11 que llegó a las 00:10 del 12 cuenta el 11', () => {
    expect(entra({ createdAt: llegada, clientCreatedAt: vendida })).toBe(true)
  })

  it('una venta en línea del 12 no cuenta el 11; una del 11 sí', () => {
    expect(entra({ createdAt: llegada, clientCreatedAt: null })).toBe(false)
    expect(entra({ createdAt: vendida, clientCreatedAt: null })).toBe(true)
  })

  it('una venta del 10 que llegó el 11 no cuenta el 11', () => {
    expect(entra({ createdAt: new Date('2026-11-11T07:00:00.000Z'), clientCreatedAt: new Date('2026-11-11T05:00:00.000Z') })).toBe(false)
  })

  it('un reloj apenas adelantado (hora real unos ms después de createdAt) no se pierde en la orilla del día', () => {
    expect(entra({ createdAt: new Date(desde.getTime() - 5), clientCreatedAt: desde })).toBe(true)
  })

  it('la orilla de 24 h + margen: una venta del 11 que llegó casi 24 h después todavía cuenta', () => {
    const tarde = new Date(hasta.getTime() + VENTANA_HORA_DEL_APARATO_MS - 1)
    expect(entra({ createdAt: tarde, clientCreatedAt: hasta })).toBe(true)
  })
})

describe('SQL de la hora real', () => {
  it('COALESCE con y sin alias', () => {
    expect(sqlHoraReal()).toBe('COALESCE("clientCreatedAt", "createdAt")')
    expect(sqlHoraReal('p')).toBe('COALESCE(p."clientCreatedAt", p."createdAt")')
  })

  it('el rango ensancha createdAt 25 h y filtra exacto por la hora real', () => {
    expect(sqlRangoHoraReal('o', '$2', '$3')).toBe(
      `o."createdAt" >= ($2) - INTERVAL '1 hours' AND o."createdAt" <= ($3) + INTERVAL '25 hours'` +
        ` AND COALESCE(o."clientCreatedAt", o."createdAt") >= $2 AND COALESCE(o."clientCreatedAt", o."createdAt") <= $3`,
    )
  })
})

describe('llegadaDeLaPeticion — la llegada es cuando ENTRÓ la petición (Codex D93 r2 #2 y r3)', () => {
  const ctx = (llegadaAt?: number) => ({ correlationId: 'c', source: 'http' as const, entrypoint: 'POST /x', llegadaAt })

  it('dentro de una petición, la hora que estampó el logger (aunque quien llama traiga otra más tarde)', () => {
    const entro = new Date('2026-11-12T06:10:00.000Z')
    const r = runWithContext(ctx(entro.getTime()), () => llegadaDeLaPeticion(new Date(entro.getTime() + 5_000)))
    expect(r).toEqual(entro)
  })

  it('una hora de 23 h 59 min 59.95 s al ENTRAR se guarda aunque el proceso tarde (la cota no se mide al escribir)', () => {
    const entro = new Date('2026-11-12T06:10:00.000Z')
    const casiUnDia = entro.getTime() - VENTANA_HORA_DEL_APARATO_MS + 50
    const r = runWithContext(ctx(entro.getTime()), () =>
      horaRealDelAparato({ isOfflineReplay: true, createdAtLocal: casiUnDia }, llegadaDeLaPeticion()),
    )
    expect(r).toEqual(new Date(casiUnDia))
  })

  it('fuera de una petición (job, prueba): la de quien llama, o ahora', () => {
    const otra = new Date('2026-01-01T00:00:00.000Z')
    expect(llegadaDeLaPeticion(otra)).toEqual(otra)
    expect(Math.abs(llegadaDeLaPeticion().getTime() - Date.now())).toBeLessThan(1000)
    expect(runWithContext(ctx(undefined), () => llegadaDeLaPeticion(otra))).toEqual(otra)
  })
})

/** Historial de cocina (hz:nube0000:na45839e): a qué hora se TOCÓ algo en el aparato, corregida con el reloj que él mismo manda. */
describe('la hora del toque', () => {
  const a = (hora: string) => new Date(`2026-12-22T${hora}Z`)
  const en = <T>(ctx: Partial<ExecutionContext>, fn: () => T) =>
    runWithContext({ correlationId: 'c', source: 'http', entrypoint: 'prueba', ...ctx }, fn)

  describe('horaDelToque', () => {
    const tocar = (createdAtLocal: unknown, reloj?: Date) =>
      en({ llegadaAt: a('15:00:00').getTime(), relojDelAparato: reloj?.getTime() }, () => horaDelToque(createdAtLocal))

    it.each([
      ['sin el reloj del aparato, la hora que él dice', a('14:20:00'), undefined],
      ['tablet una hora atrasada', a('13:20:00'), a('14:00:00')],
      ['tablet diez minutos adelantada', a('14:30:00'), a('15:10:00')],
    ])('%s ⇒ 14:20', (_caso, tocada, reloj) => {
      expect(tocar(tocada.getTime(), reloj)).toEqual(a('14:20:00'))
      expect(tocar(tocada.toISOString(), reloj)).toEqual(a('14:20:00'))
    })

    it('lo que no se puede creer no se guarda: después de la llegada, hace 24 h exactas o ilegible', () => {
      expect(tocar(a('15:00:01').getTime())).toBeNull()
      expect(tocar(a('15:00:00').getTime() - VENTANA_HORA_DEL_APARATO_MS)).toBeNull()
      expect(tocar(a('15:00:00').getTime() - VENTANA_HORA_DEL_APARATO_MS + 1)).not.toBeNull()
      for (const v of ['ayer', '', undefined, null, {}]) expect(tocar(v)).toBeNull()
    })

    it('cerraron el sábado sin internet y la tablet sube el lunes: con su reloj se cree hasta 7 días; sin él, 24 horas', () => {
      const [sabado, lunes] = [new Date('2026-12-20T04:10:00Z'), new Date('2026-12-21T19:00:00Z')] // 22:10 y 13:00 en CDMX
      const subir = (tocada: Date, reloj?: Date) =>
        en({ llegadaAt: lunes.getTime(), relojDelAparato: reloj?.getTime() }, () => horaDelToque(tocada.getTime()))
      expect(subir(sabado, lunes)).toEqual(sabado)
      expect(subir(sabado)).toBeNull()

      const haceSieteDias = lunes.getTime() - 7 * 24 * 60 * 60 * 1000
      expect(subir(new Date(haceSieteDias + 1), lunes)).toEqual(new Date(haceSieteDias + 1))
      expect(subir(new Date(haceSieteDias), lunes)).toBeNull()
    })
  })

  describe('horaPorEdad: el aparato no dice a qué hora fue, sino hace cuánto', () => {
    const SEMANA = 7 * 24 * 60 * 60 * 1000
    const de = (edad: unknown) => en({ llegadaAt: a('15:00:00').getTime() }, () => horaPorEdad(edad))

    it('la llegada menos la edad, hasta 7 días', () => {
      expect(de(40 * 60_000)).toEqual(a('14:20:00'))
      expect(de(0)).toEqual(a('15:00:00'))
      expect(de(SEMANA - 1)).toEqual(new Date(a('15:00:00').getTime() - SEMANA + 1))
    })

    it.each([SEMANA, -1, 1.5, NaN, Infinity, '2400000', '', null, undefined, {}, [5]])('%p no es una edad: no se sabe', edad => {
      expect(de(edad)).toBeNull()
    })
  })

  describe('horaDeLaMarca de una comanda que entró a las 14:00, llegando a las 14:55', () => {
    const marcar = (toque?: { hora: Date | null }) => en({ llegadaAt: a('14:55:00').getTime(), toque }, () => horaDeLaMarca(a('14:00:00')))

    it.each([
      ['la del toque', '14:09:00', '14:09:00'],
      ['un toque unos segundos antes de entrar se recorta a la entrada', '13:59:30', '14:00:00'],
      ['hasta un minuto antes', '13:59:00', '14:00:00'],
      ['más de un minuto antes de entrar no es creíble: la llegada', '13:50:00', '14:55:00'],
    ])('%s', (_caso, hora, esperada) => {
      expect(marcar({ hora: a(hora) })).toEqual(a(esperada))
    })

    it('sin toque, o sin hora en el toque: la llegada', () => {
      expect(marcar()).toEqual(a('14:55:00'))
      expect(marcar({ hora: null })).toEqual(a('14:55:00'))
    })
  })
})
