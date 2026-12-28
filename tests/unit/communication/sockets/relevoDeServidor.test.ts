/**
 * Al publicar, el SERVIDOR viejo suelta a las terminales libres en cuanto ya contesta otro (hz:fefe1a4f:D5). Antes se quedaban unidas al
 * viejo ~90 s y la tablet decía «Sin terminal conectada». Nunca suelta a la que tiene algo abierto: una Nexgo sin socket cobra sin
 * preguntarle al SERVIDOR si la caja ya canceló.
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
/** Una solicitud como la lee el filtro: por default, un cobro entregado que sigue en vuelo. */
const solicitud = (terminalId: string, cambios: Record<string, unknown> = {}) => ({
  terminalId,
  status: 'SENT',
  deliveryAttempts: 1,
  executionClosedAt: null,
  paymentId: null,
  failureCode: null,
  cancelDisposition: null,
  resultJson: null,
  noResponseAt: null,
  ...cambios,
})
const enLaBase = (...filas: unknown[]) => prismaMock.terminalPaymentRequest.findMany.mockResolvedValue(filas as never)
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
    await expect(preguntarQuienAtiende(URL_PUBLICA)).resolves.toBeUndefined()
    expect(cerradas).toEqual([])
  })

  it('el nuevo contestó una vez y dejó de contestar: el viejo deja de soltar', async () => {
    enLaBase(solicitud('libre'), solicitud('otra'))
    await preguntarQuienAtiende(URL_PUBLICA)
    enLaBase()
    atiende.mockRejectedValue(new Error('se cayó'))
    await preguntarQuienAtiende(URL_PUBLICA)
    expect(cerradas).toEqual([])
  })
})

describe('sólo suelta a la que no tiene nada abierto', () => {
  it.each<[string, Record<string, unknown>]>([
    ['un cobro en vuelo', {}],
    ['un cobro que se está entregando', { status: 'PENDING', deliveryAttempts: 0 }],
    ['un cancel sin respuesta', { status: 'CANCEL_REQUESTED' }],
    ['un cobro en sus 10 s sin respuesta', { status: 'UNKNOWN' }],
    // 🔴 Codex r1 #1: la base ya dice «no cobrado», pero nadie sabe si el CLIENTE sigue con la tarjeta en la mano.
    ['un «no cobrado» por silencio', { status: 'FAILED', failureCode: 'NO_EVIDENCE_AFTER_WINDOW' }],
    ['un rechazo que contó el banco, no la terminal', { status: 'FAILED', failureCode: 'BANK_DECLINED' }],
    ['un cancel que la terminal no aceptó', { status: 'CANCELLED', cancelDisposition: 'ACTIVE' }],
  ])('%s: la deja', async (_, cambios) => {
    enLaBase(solicitud('libre', cambios))
    await preguntarQuienAtiende(URL_PUBLICA)
    expect(cerradas).toEqual(['s-otra'])
  })

  it.each<[string, Record<string, unknown>]>([
    ['cobrado', { status: 'COMPLETED', paymentId: 'p1' }],
    [
      'la terminal dijo que el banco lo rechazó',
      { status: 'FAILED', failureCode: 'TPV_CONFIRMED_NO_CHARGE', resultJson: { outcomeEvidence: 'PROCESSOR_DECLINED' } },
    ],
    ['la terminal aceptó el cancel', { status: 'CANCELLED', cancelDisposition: 'ACCEPTED' }],
    [
      'la terminal certificó que ya no lo ejecuta',
      { status: 'FAILED', failureCode: 'NO_EVIDENCE_AFTER_WINDOW', executionClosedAt: new Date() },
    ],
    ['nunca salió hacia la terminal', { status: 'FAILED', failureCode: 'REJECTED_ORDER_BUSY', deliveryAttempts: 0 }],
  ])('%s: la suelta', async (_, cambios) => {
    enLaBase(solicitud('libre', cambios))
    await preguntarQuienAtiende(URL_PUBLICA)
    expect(cerradas).toEqual(['s-libre', 's-otra'])
  })

  it('mira la última hora de esas terminales, con tope; si el tope se llena, no suelta a nadie', async () => {
    await preguntarQuienAtiende(URL_PUBLICA)
    const { where, take } = prismaMock.terminalPaymentRequest.findMany.mock.calls[0][0] as any
    expect(where.terminalId.in).toEqual(['libre', 'otra'])
    expect(Date.now() - where.createdAt.gte.getTime()).toBeGreaterThanOrEqual(3_600_000)
    cerradas.length = 0
    enLaBase(...Array.from({ length: take }, () => solicitud('ajena', { status: 'COMPLETED', paymentId: 'p' })))
    await preguntarQuienAtiende(URL_PUBLICA)
    expect(cerradas).toEqual([])
  })

  it('si la base no contesta, no suelta a nadie', async () => {
    prismaMock.terminalPaymentRequest.findMany.mockRejectedValue(new Error('P2024'))
    await expect(preguntarQuienAtiende(URL_PUBLICA)).resolves.toBeUndefined()
    expect(cerradas).toEqual([])
  })

  // 🔴 Codex r1 #2: entre que la tablet pide el cobro y la fila queda guardada, la base todavía no lo sabe.
  it.each<[string, () => Promise<unknown>]>([
    [
      'un cobro',
      () => terminalPaymentService.sendPaymentToTerminal({ terminalId: 'AVQD-LIBRE', venueId: 'v1', amountCents: 100 } as never),
    ],
    [
      'una devolución',
      () => terminalPaymentService.requestRefundOnTerminal({ terminalId: 'AVQD-LIBRE', venueId: 'v1', paymentId: 'p1' } as never),
    ],
    [
      'una devolución con número',
      () =>
        terminalPaymentService.requestRefundOnTerminal({
          terminalId: 'AVQD-LIBRE',
          venueId: 'v1',
          paymentId: 'p1',
          requestId: 'r1',
        } as never),
    ],
  ])('%s que empezó mientras se consultaba la base: la deja, y al terminar la suelta', async (_, pedir) => {
    let soltarLaBase: (e: Error) => void = () => undefined
    const lenta = new Promise<never>((_ok, mal) => (soltarLaBase = mal))
    prismaMock.$transaction.mockReturnValue(lenta as never)
    prismaMock.payment.findUnique.mockReturnValue(lenta as never)
    let pedida: Promise<unknown> = Promise.resolve()
    prismaMock.terminalPaymentRequest.findMany.mockImplementationOnce((async () => {
      pedida = pedir().catch(() => undefined)
      return []
    }) as never)
    await preguntarQuienAtiende(URL_PUBLICA)
    expect(cerradas).toEqual(['s-otra'])
    soltarLaBase(new Error('fin'))
    await pedida
    await preguntarQuienAtiende(URL_PUBLICA)
    expect(cerradas).toContain('s-libre')
  })

  it('una impresión pedida por la tablet: la deja hasta que la terminal contesta', async () => {
    const io = socketManager.getServer() as any
    jest.spyOn(socketManager, 'getServer').mockReturnValue({ ...io, to: () => ({ emit: jest.fn() }) } as never)
    const impresa = terminalPaymentService.printReceiptOnTerminal({ terminalId: 'libre', venueId: 'v1', requestId: 'imp-1' } as never)
    await preguntarQuienAtiende(URL_PUBLICA)
    expect(cerradas).toEqual(['s-otra'])
    terminalPaymentService.handleReceiptPrintResult({ requestId: 'imp-1', status: 'success' } as never)
    await impresa
    await preguntarQuienAtiende(URL_PUBLICA)
    expect(cerradas).toContain('s-libre')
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
})
