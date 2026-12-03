// tests/unit/services/auth/sessionCache.test.ts
//
// `sessionCache.ts` dejó de usar Redis (`.claude/rules/una-sola-instancia.md`: este server
// corre UNA sola instancia a propósito) — ahora es un `Map` en memoria del proceso. Las
// pruebas ya no mockean un cliente Redis; sólo mockean la base (`session.service`).
//
// hz:5e806e4b:D7 (B′): la caché guarda `{viva, motivo}`, no sólo viva/revocada. El motivo es lo que
// deja al SERVIDOR decir «fue un relevo» (`SESSION_SWITCHED_USER`) sin una consulta más.
import {
  estadoDeSesionCached,
  isSessionAliveCached,
  invalidateSession,
  _limpiarCacheDeSesiones,
  _tamanoCacheDeSesiones,
} from '@/services/auth/sessionCache'
import * as sessionService from '@/services/auth/session.service'

jest.mock('@/services/auth/session.service')

const base = sessionService.estadoDeSesion as jest.Mock
const VIVA = { viva: true, motivo: null }
const CERRADA = { viva: false, motivo: 'logout' }

describe('sessionCache', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.useRealTimers()
    _limpiarCacheDeSesiones()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('con la caché en frío consulta la base y devuelve lo que diga', async () => {
    base.mockResolvedValue(CERRADA)
    await expect(isSessionAliveCached('s1')).resolves.toBe(false)
    expect(base).toHaveBeenCalledWith('s1')
  })

  it('si la base falla, la petición falla — nunca se acepta por defecto', async () => {
    base.mockRejectedValue(new Error('db down'))
    await expect(isSessionAliveCached('s1')).rejects.toThrow('db down')
    await expect(estadoDeSesionCached('s1')).rejects.toThrow('db down')
  })

  it('con un tombstone ya en caché, ni siquiera se pregunta a la base', async () => {
    await invalidateSession('s1', 'logout')
    // Si SÍ se preguntara, la base mentiría "viva" — la prueba lo cazaría.
    base.mockResolvedValue(VIVA)

    await expect(isSessionAliveCached('s1')).resolves.toBe(false)
    expect(base).not.toHaveBeenCalled()
  })

  it('un "alive" tardío NUNCA pisa un tombstone escrito mientras la base respondía (race)', async () => {
    // Simula el entrelazado que describe la tarea: una lectura arranca, se queda esperando
    // a la base (el `await` es el único punto donde otra operación puede colarse en medio),
    // y MIENTRAS espera, la sesión se revoca. Cuando por fin la base contesta con el dato
    // viejo ("seguía viva"), ese cache-fill no puede pisar el tombstone que ya se escribió.
    let resolverBase!: (v: typeof VIVA) => void
    const promesaBase = new Promise<typeof VIVA>(resolve => {
      resolverBase = resolve
    })
    base.mockReturnValue(promesaBase)

    const lecturaEnVuelo = isSessionAliveCached('s1') // arranca; se queda esperando a la base

    await invalidateSession('s1', 'switch_user') // se revoca DURANTE la espera de la lectura de arriba

    resolverBase(VIVA) // la base contesta tarde, con un dato ya obsoleto: "seguía viva"
    await expect(lecturaEnVuelo).resolves.toBe(true) // esa lectura puntual sí ve lo que leyó

    // Pero el cache-fill de esa lectura no pudo pisar el tombstone: la siguiente lectura
    // sigue viendo la sesión revocada (con su motivo), sin volver a tocar la base.
    base.mockClear()
    await expect(estadoDeSesionCached('s1')).resolves.toEqual({ viva: false, motivo: 'switch_user' })
    expect(base).not.toHaveBeenCalled()
  })

  it('una entrada cacheada caduca a los 60s y se vuelve a consultar la base', async () => {
    jest.useFakeTimers().setSystemTime(0)
    base.mockResolvedValue(VIVA)

    await expect(isSessionAliveCached('s1')).resolves.toBe(true)
    expect(base).toHaveBeenCalledTimes(1)

    // Dentro del TTL: no vuelve a tocar la base.
    jest.setSystemTime(59_000)
    await expect(isSessionAliveCached('s1')).resolves.toBe(true)
    expect(base).toHaveBeenCalledTimes(1)

    // Pasado el TTL de 60s: la entrada caducó, se vuelve a consultar.
    jest.setSystemTime(60_001)
    base.mockResolvedValue(CERRADA)
    await expect(isSessionAliveCached('s1')).resolves.toBe(false)
    expect(base).toHaveBeenCalledTimes(2)
  })

  it('purga las entradas ya vencidas cuando la caché supera el umbral, sin tocar las vigentes', async () => {
    jest.useFakeTimers().setSystemTime(0)
    base.mockResolvedValue(VIVA)

    for (let i = 0; i < 5001; i++) {
      await isSessionAliveCached(`vieja-${i}`)
    }
    expect(_tamanoCacheDeSesiones()).toBe(5001)

    // Pasa el TTL: esas 5001 entradas ya vencieron, pero nadie las ha vuelto a leer.
    jest.setSystemTime(61_000)

    // Una entrada nueva vuelve a cruzar el umbral y dispara el barrido.
    await isSessionAliveCached('nueva')

    expect(_tamanoCacheDeSesiones()).toBe(1)
  })

  // ──────────────────────────────────────────────────────────────────
  // hz:5e806e4b:D7 · el motivo viaja con el estado
  // ──────────────────────────────────────────────────────────────────
  describe('el motivo del cierre', () => {
    it('la lápida guarda el motivo de quien cerró, sin preguntar a la base', async () => {
      await invalidateSession('s1', 'switch_user')

      await expect(estadoDeSesionCached('s1')).resolves.toEqual({ viva: false, motivo: 'switch_user' })
      expect(base).not.toHaveBeenCalled()
    })

    it('el relleno desde la base trae el motivo en la MISMA consulta que dice viva/cerrada', async () => {
      base.mockResolvedValue({ viva: false, motivo: 'switch_user' })

      await expect(estadoDeSesionCached('s1')).resolves.toEqual({ viva: false, motivo: 'switch_user' })
      // Una sola consulta, y la segunda lectura sale de la caché con el mismo motivo.
      await expect(estadoDeSesionCached('s1')).resolves.toEqual({ viva: false, motivo: 'switch_user' })
      expect(base).toHaveBeenCalledTimes(1)
    })

    it('una sesión viva no trae motivo', async () => {
      base.mockResolvedValue(VIVA)

      await expect(estadoDeSesionCached('s1')).resolves.toEqual({ viva: true, motivo: null })
    })

    it('isSessionAliveCached sigue contestando sólo sí/no para sus otros lectores (sockets, panel, campo)', async () => {
      await invalidateSession('s1', 'switch_user')

      await expect(isSessionAliveCached('s1')).resolves.toBe(false)
    })
  })
})
