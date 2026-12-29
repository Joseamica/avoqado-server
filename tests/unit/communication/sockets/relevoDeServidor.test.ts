/**
 * Al publicar, el SERVIDOR viejo suelta a las terminales libres en cuanto ya contesta otro (hz:fefe1a4f:D5). Antes se quedaban unidas al
 * viejo ~90 s y la tablet decía «Sin terminal conectada». La que se usó hace menos de 5 min se queda, como antes: puede tener algo en pantalla.
 */
import { readFileSync } from 'node:fs'
import { prismaMock } from '@tests/__helpers__/setup'
import { INSTANCIA } from '@/utils/instancia'
import { terminalRegistry } from '@/communication/sockets/terminal-registry'
import socketManager from '@/communication/sockets/managers/socketManager'
import { terminalPaymentService } from '@/services/terminal-payment.service'
import { preguntarQuienAtiende, vigilarRelevo } from '@/communication/sockets/relevoDeServidor'

const URL_PUBLICA = 'https://servidor.test'
const OTRA_NUEVA = { id: 'otra', arranque: INSTANCIA.arranque + 60_000 }
const cerradas: string[] = []
let atiende: jest.SpyInstance

const contesta = (cuerpo: unknown, ok = true) => ({ ok, json: async () => cuerpo }) as Response
/** Las terminales que la base da por usadas hace poco. */
const enLaBase = (...ids: string[]) =>
  prismaMock.terminalPaymentRequest.groupBy.mockResolvedValue(ids.map(terminalId => ({ terminalId })) as never)
const registrar = (terminalId: string) => terminalRegistry.register(terminalId, `s-${terminalId}`, 'v1')

beforeEach(() => {
  cerradas.length = 0
  for (const t of ['libre', 'otra']) registrar(t)
  const sockets = { get: (id: string) => ({ conn: { close: () => cerradas.push(id) } }) }
  jest.spyOn(socketManager, 'getServer').mockReturnValue({ sockets: { sockets } } as never)
  atiende = jest.spyOn(global, 'fetch').mockResolvedValue(contesta(OTRA_NUEVA))
  enLaBase()
})
afterEach(() => {
  for (const t of ['libre', 'otra']) terminalRegistry.unregisterBySocketId(`s-${t}`)
  ;(terminalPaymentService as any).ultimoUso.clear()
  jest.restoreAllMocks()
  jest.useRealTimers()
  delete process.env.RENDER_EXTERNAL_URL
})

describe('¿quién atiende?', () => {
  it('ya contesta uno más nuevo: suelta a las terminales libres, por una conexión que no reusa', async () => {
    await preguntarQuienAtiende(URL_PUBLICA)
    expect(cerradas).toEqual(['s-libre', 's-otra'])
    expect(atiende).toHaveBeenCalledWith(`${URL_PUBLICA}/health/instancia`, expect.objectContaining({ headers: { connection: 'close' } }))
  })

  it.each([
    ['sigo atendiendo yo', contesta(INSTANCIA)],
    ['contesta el viejo mientras yo arranco', contesta({ id: 'otra', arranque: INSTANCIA.arranque - 1 })],
    ['una versión que no conoce la pregunta', contesta({ message: 'no existe' }, false)],
    ['una respuesta sin sentido', contesta({ hola: 1 })],
  ])('%s: no suelta a nadie', async (_, respuesta) => {
    atiende.mockResolvedValue(respuesta)
    await preguntarQuienAtiende(URL_PUBLICA)
    expect(cerradas).toEqual([])
  })

  it('si la pregunta falla, no suelta a nadie y no truena', async () => {
    atiende.mockRejectedValue(new Error('sin red'))
    await expect(preguntarQuienAtiende(URL_PUBLICA)).resolves.toBe(false)
    expect(cerradas).toEqual([])
  })

  it('el nuevo contestó una vez y dejó de contestar: el viejo deja de soltar', async () => {
    enLaBase('libre', 'otra')
    await preguntarQuienAtiende(URL_PUBLICA)
    enLaBase()
    atiende.mockRejectedValue(new Error('se cayó'))
    await preguntarQuienAtiende(URL_PUBLICA)
    expect(cerradas).toEqual([])
  })
})

describe('sólo suelta a la que nadie ha usado en 5 minutos', () => {
  it('la base dice que se usó hace poco: la deja', async () => {
    enLaBase('libre')
    await preguntarQuienAtiende(URL_PUBLICA)
    expect(cerradas).toEqual(['s-otra'])
  })

  it('si la base no contesta, no suelta a nadie', async () => {
    prismaMock.terminalPaymentRequest.groupBy.mockRejectedValue(new Error('P2024') as never)
    await expect(preguntarQuienAtiende(URL_PUBLICA)).resolves.toBe(false)
    expect(cerradas).toEqual([])
  })

  // 🔴 Codex: entre que la tablet lo pide y la fila queda guardada, la base no lo sabe; una impresión o una devolución no dejan fila nunca.
  it.each<[string, () => Promise<unknown>]>([
    [
      'un cobro',
      () => terminalPaymentService.sendPaymentToTerminal({ terminalId: 'AVQD-LIBRE', venueId: 'v1', amountCents: 100 } as never),
    ],
    [
      'una impresión',
      () => terminalPaymentService.printReceiptOnTerminal({ terminalId: 'AVQD-LIBRE', venueId: 'v1', requestId: 'i1' } as never),
    ],
    [
      'una devolución',
      () => terminalPaymentService.requestRefundOnTerminal({ terminalId: 'AVQD-LIBRE', venueId: 'v1', paymentId: 'p1' } as never),
    ],
  ])('%s que empezó mientras se consultaba la base: la deja 5 minutos', async (_, pedir) => {
    prismaMock.$transaction.mockRejectedValue(new Error('fin') as never)
    prismaMock.payment.findUnique.mockRejectedValue(new Error('fin') as never)
    prismaMock.terminalPaymentRequest.groupBy.mockImplementationOnce((async () => {
      void pedir().catch(() => undefined)
      return []
    }) as never)
    await preguntarQuienAtiende(URL_PUBLICA)
    expect(cerradas).toEqual(['s-otra'])
    const ahora = Date.now()
    const reloj = jest.spyOn(Date, 'now').mockReturnValue(ahora + 4 * 60_000)
    await preguntarQuienAtiende(URL_PUBLICA)
    expect(cerradas).toEqual(['s-otra'])
    reloj.mockReturnValue(ahora + 5 * 60_000 + 1)
    await preguntarQuienAtiende(URL_PUBLICA)
    expect(cerradas).toEqual(['s-otra', 's-libre'])
  })

  // 🔴 N86 real, 28-dic: con sólo `conn.close()` tardó 36 s en volver. Ese «cierro» no lo oye la app de la terminal; el corte sí.
  it('le corta el cable, no sólo se despide; a la que va por polling, sin cable propio, la cierra', async () => {
    const cortadas: string[] = []
    const cable = { terminate: () => cortadas.push('s-libre') }
    const conn = (id: string) => ({ close: () => cerradas.push(id), transport: id === 's-libre' ? { socket: cable } : {} })
    ;(socketManager.getServer as jest.Mock).mockReturnValue({ sockets: { sockets: { get: (id: string) => ({ conn: conn(id) }) } } })
    await preguntarQuienAtiende(URL_PUBLICA)
    expect(cortadas).toEqual(['s-libre'])
    expect(cerradas).toEqual(['s-libre', 's-otra'])
  })

  // 🔴 Codex: 10 s después de una desconexión se revisa «¿la terminal se fue?», y eso podía cancelar el cobro que el nuevo apenas preparaba.
  it('la que suelta sale del registro ANTES de cerrarle: nadie la da por ida', async () => {
    const conocida: unknown[] = []
    const sockets = { get: (id: string) => ({ conn: { close: () => conocida.push(terminalRegistry.getTerminalBySocketId(id)) } }) }
    ;(socketManager.getServer as jest.Mock).mockReturnValue({ sockets: { sockets } })
    await preguntarQuienAtiende(URL_PUBLICA)
    expect(conocida).toEqual([null, null])
  })
})

describe('la vuelta de cada 3 s', () => {
  it('el arranque la prende, con los sockets ya arriba', () => {
    expect(readFileSync('src/server.ts', 'utf8')).toMatch(/initializeSocketServer\(httpServer\)[^}]*\n\s+vigilarRelevo\(\)/)
  })

  it('sin dirección pública (local, pruebas) no pregunta nunca', () => {
    jest.useFakeTimers()
    vigilarRelevo()
    jest.advanceTimersByTime(60_000)
    expect(atiende).not.toHaveBeenCalled()
  })

  it('pregunta cada 3 s y nunca encima de una pregunta que no ha terminado', async () => {
    jest.useFakeTimers()
    process.env.RENDER_EXTERNAL_URL = URL_PUBLICA
    let contestar: (r: Response) => void = () => undefined
    atiende.mockReturnValue(new Promise<Response>(ok => (contestar = ok)))
    const reloj = vigilarRelevo()
    await jest.advanceTimersByTimeAsync(9_000)
    expect(atiende).toHaveBeenCalledTimes(1)
    contestar(contesta(INSTANCIA))
    await jest.advanceTimersByTimeAsync(3_000)
    expect(atiende).toHaveBeenCalledTimes(2)
    clearInterval(reloj)
  })

  // 🔴 Codex r2: un cobro que llegó al viejo justo antes del cambio todavía valida al empleado, y nadie sabe de él hasta que lo admite.
  it('suelta hasta la SEGUNDA vuelta seguida en que contesta otro: lo que ya había llegado alcanza a contarse', async () => {
    jest.useFakeTimers()
    process.env.RENDER_EXTERNAL_URL = URL_PUBLICA
    atiende.mockResolvedValueOnce(contesta(OTRA_NUEVA)).mockResolvedValueOnce(contesta(INSTANCIA))
    const reloj = vigilarRelevo()
    await jest.advanceTimersByTimeAsync(3_000 * 3) // el nuevo, otra vez el viejo, el nuevo
    expect(cerradas).toEqual([])
    void terminalPaymentService
      .printReceiptOnTerminal({ terminalId: 'AVQD-LIBRE', venueId: 'v1', requestId: 'i2' } as never)
      .catch(() => undefined) // la que apenas terminó de validarse
    await jest.advanceTimersByTimeAsync(3_000)
    expect(cerradas).toEqual(['s-otra'])
    clearInterval(reloj)
  })

  it('si a los 5 min de ver a otro sigue vivo, deja de preguntar: nunca un estira y afloja sin fin', async () => {
    jest.useFakeTimers()
    process.env.RENDER_EXTERNAL_URL = URL_PUBLICA
    const reloj = vigilarRelevo()
    await jest.advanceTimersByTimeAsync(4 * 60_000)
    expect(atiende).toHaveBeenCalledTimes(80)
    await jest.advanceTimersByTimeAsync(60 * 60_000)
    expect(atiende.mock.calls.length).toBeLessThanOrEqual(102)
    clearInterval(reloj)
  })
})

// 🔴 Codex r2: se cayó, volvió al viejo y luego el viejo la suelta. La revisión de la PRIMERA caída no debe encontrarla «ida».
it('la que se cae y vuelve ya no tiene pendiente la revisión de los 10 s', async () => {
  jest.useFakeTimers()
  terminalPaymentService.alDesconectarseLaTerminal('AVQD-LIBRE', 'v1')
  terminalPaymentService.alConectarseLaTerminal('AVQD-LIBRE')
  terminalRegistry.unregisterBySocketId('s-libre')
  await jest.advanceTimersByTimeAsync(60_000)
  expect(prismaMock.terminalPaymentRequest.findMany).not.toHaveBeenCalled()
})
