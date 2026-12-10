/**
 * S3 (hz:ca384958:D3): `aprobacionPorRegistrarDeLaOrdenEnTx`, la comprobación de Cobro simple antes de cancelar una venta con combo.
 * No escribe nada ni espera candados: por página fija los ids, toma filas y candados SIN esperar (SKIP LOCKED + pg_try_…), relee los
 * vínculos, consulta el veto bancario una vez y los demás vetos en SQL, y devuelve la primera solicitud que no es «no se cobró».
 * Aquí la forma (una consulta por página, nunca por solicitud) y cada veto; el Postgres real, en la integración de la limpieza.
 */
import prisma from '@/utils/prismaClient'
import { Prisma } from '@prisma/client'
import { aprobacionPorRegistrarDeLaOrdenEnTx } from '@/services/terminal-payment.service'

jest.mock('@/communication/sockets/managers/socketManager', () => ({
  __esModule: true,
  default: { getServer: jest.fn() },
  socketManager: { getServer: jest.fn() },
}))
jest.mock('@/communication/sockets/terminal-registry', () => ({
  normalizeTerminalId: (id: string) => id.replace(/^AVQD-/i, '').toLowerCase(),
  terminalRegistry: { getTerminal: jest.fn(), getAllTerminalIds: jest.fn(() => []) },
}))
jest.mock('@/services/tpv/avisosNoGuardados', () => ({
  ...jest.requireActual('@/services/tpv/avisosNoGuardados'),
  puertaDelDinero: jest.fn(() => false),
}))

const db = prisma as any
const logger = require('@/config/logger').default
const { puertaDelDinero } = require('@/services/tpv/avisosNoGuardados')
const input = { venueId: 'v1', orderId: 'o1' }

type Fila = {
  id: string
  requestId: string
  status?: string
  failureCode?: string | null
  cancelDisposition?: string | null
  paymentId?: string | null
  resultJson?: unknown
  noResponseAt?: Date | null
  intentos?: string[]
  vetoDeDinero?: boolean
}

const noCobrada = (n: number, extra: Partial<Fila> = {}): Fila => ({
  id: `row-${String(n).padStart(4, '0')}`,
  requestId: `req-${n}`,
  status: 'FAILED',
  failureCode: 'TPV_NEVER_RECEIVED',
  ...extra,
})

/** Un Postgres de mentira: contesta cada consulta por su forma y guarda el texto para contar. */
function base(filas: Fila[], o: { ocupadas?: string[]; aprobadas?: string[]; total?: number } = {}) {
  const consultas: string[] = []
  db.$queryRaw.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = Prisma.sql(strings, ...values)
    const vals = sql.values
    consultas.push(sql.text)
    if (sql.text.includes('count(*)')) return [{ n: o.total ?? filas.length }]
    if (sql.text.includes('SKIP LOCKED')) {
      return filas.filter(f => vals.includes(f.id) && !(o.ocupadas ?? []).includes(f.id)).map(f => ({ id: f.id, tomada: true }))
    }
    if (sql.text.includes('row_number()')) {
      return filas
        .filter(f => vals.includes(f.requestId))
        .flatMap(f => (f.intentos ?? []).map(attemptId => ({ requestId: f.requestId, attemptId, tomado: true })))
    }
    if (sql.text.includes('"ProviderEventLog"') && sql.text.includes('send_transaction') && !sql.text.includes('vetoDeDinero')) {
      const aprobado = (o.aprobadas ?? []).find(a => vals.includes(a))
      return aprobado ? [{ id: `ev-${aprobado}` }] : []
    }
    if (sql.text.includes('"vetoDeDinero"')) {
      return filas
        .filter(f => vals.includes(f.id))
        .map(f => ({
          requestId: f.requestId,
          status: f.status ?? 'FAILED',
          failureCode: f.failureCode ?? null,
          cancelDisposition: f.cancelDisposition ?? null,
          paymentId: f.paymentId ?? null,
          resultJson: f.resultJson ?? null,
          noResponseAt: f.noResponseAt ?? null,
          vetoDeDinero: f.vetoDeDinero ?? false,
        }))
    }
    // La página: ids en orden estable, a partir del cursor.
    const desde = vals.find(v => typeof v === 'string' && v.startsWith('row-')) as string | undefined
    const resto = desde ? filas.filter(f => f.id > desde) : filas
    return resto
      .slice(0, 50)
      .map(f => ({ id: f.id, requestId: f.requestId, terminalId: 't1', createdAt: new Date('2026-12-08T10:00:00Z') }))
  })
  return consultas
}

beforeEach(() => {
  jest.clearAllMocks()
  puertaDelDinero.mockImplementation(() => false)
})

describe('aprobacionPorRegistrarDeLaOrdenEnTx', () => {
  it('sin solicitudes (o sólo lápidas, que la consulta excluye): null', async () => {
    const consultas = base([])
    await expect(aprobacionPorRegistrarDeLaOrdenEnTx(db, input)).resolves.toBeNull()
    // Las lápidas de admisión no se cuentan ni se toman: el prefijo va en la condición de la cuenta y de la página.
    expect(consultas[0]).toMatch(/"failureCode"/)
    expect(consultas[1]).toMatch(/"failureCode"/)
  })

  it('51 solicitudes acreditadas «nunca se entregó»: null, con una consulta por página y ninguna por solicitud', async () => {
    const filas = Array.from({ length: 51 }, (_, i) => noCobrada(i, { intentos: [`att-${i}`] }))
    const consultas = base(filas)
    await expect(aprobacionPorRegistrarDeLaOrdenEnTx(db, input)).resolves.toBeNull()
    // cuenta + 2 páginas × (ids, candados, vínculos, banco, estado) = 11, sin importar cuántas solicitudes traiga cada página.
    expect(consultas).toHaveLength(11)
  })

  it('1000 solicitudes limpias: 20 páginas, 102 consultas', async () => {
    const filas = Array.from({ length: 1000 }, (_, i) => noCobrada(i, { intentos: [`att-${i}`] }))
    const consultas = base(filas)
    await expect(aprobacionPorRegistrarDeLaOrdenEnTx(db, input)).resolves.toBeNull()
    expect(consultas).toHaveLength(1 + 20 * 5 + 1)
  })

  it('1001 solicitudes: 409 con la venta y logger.warn, sin leer más', async () => {
    const consultas = base([], { total: 1001 })
    await expect(aprobacionPorRegistrarDeLaOrdenEnTx(db, input)).rejects.toMatchObject({
      statusCode: 409,
      code: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE',
      details: expect.objectContaining({ orderId: 'o1' }),
    })
    expect(logger.warn).toHaveBeenCalled()
    expect(consultas).toHaveLength(1)
  })

  it('una aprobación bancaria conocida en la segunda página: su requestId', async () => {
    const filas = Array.from({ length: 51 }, (_, i) => noCobrada(i, { intentos: [`att-${i}`] }))
    base(filas, { aprobadas: ['att-50'] })
    await expect(aprobacionPorRegistrarDeLaOrdenEnTx(db, input)).resolves.toEqual({ requestId: 'req-50', ocupada: false })
  })

  it('1000 solicitudes con una aprobación bancaria conocida en la última: su requestId', async () => {
    const filas = Array.from({ length: 1000 }, (_, i) => noCobrada(i, { intentos: [`att-${i}`] }))
    base(filas, { aprobadas: ['att-999'] })
    await expect(aprobacionPorRegistrarDeLaOrdenEnTx(db, input)).resolves.toEqual({ requestId: 'req-999', ocupada: false })
  })

  it('una aprobación firmada que sólo vive en memoria (puertaDelDinero) en un intento de la página: la veta', async () => {
    puertaDelDinero.mockImplementation((a: string) => a === 'att-1')
    base([noCobrada(0, { intentos: ['att-0'] }), noCobrada(1, { intentos: ['att-1'] })])
    await expect(aprobacionPorRegistrarDeLaOrdenEnTx(db, input)).resolves.toEqual({ requestId: 'req-1', ocupada: false })
  })

  it('una página con una fila ocupada y otra libre detrás: la ocupada sale con ocupada: true', async () => {
    const consultas = base([noCobrada(0), noCobrada(1)], { ocupadas: ['row-0000'] })
    await expect(aprobacionPorRegistrarDeLaOrdenEnTx(db, input)).resolves.toEqual({ requestId: 'req-0', ocupada: true })
    // Los ids se fijan ANTES de tomar (sin SKIP LOCKED en la página): la libre no ocupa el lugar de la ocupada.
    expect(consultas[1]).not.toMatch(/SKIP LOCKED/)
    expect(consultas[2]).toMatch(/FOR UPDATE SKIP LOCKED/)
    expect(consultas[2]).toMatch(/pg_try_advisory_xact_lock/)
    expect(consultas.join('\n')).not.toMatch(/pg_advisory_xact_lock\(/)
  })

  it('volvió a quedar sin desenlace (UNKNOWN, TIMED_OUT, COMPLETED sin pago): la veta', async () => {
    for (const fila of [
      noCobrada(0, { status: 'UNKNOWN', failureCode: null }),
      noCobrada(0, { status: 'TIMED_OUT', failureCode: null }),
      noCobrada(0, { status: 'COMPLETED', failureCode: null, paymentId: null }),
    ]) {
      base([noCobrada(1), fila].sort((a, b) => (a.id < b.id ? -1 : 1)))
      await expect(aprobacionPorRegistrarDeLaOrdenEnTx(db, input)).resolves.toEqual({ requestId: 'req-0', ocupada: false })
    }
  })

  it('con afirmación de la terminal en el sobre, o con un veto de dinero del juego único: la veta', async () => {
    base([noCobrada(0, { resultJson: { claimedSuccess: { authCode: '123' } } })])
    await expect(aprobacionPorRegistrarDeLaOrdenEnTx(db, input)).resolves.toEqual({ requestId: 'req-0', ocupada: false })
    base([noCobrada(0, { vetoDeDinero: true })])
    await expect(aprobacionPorRegistrarDeLaOrdenEnTx(db, input)).resolves.toEqual({ requestId: 'req-0', ocupada: false })
  })

  it('rechazada por el banco, cancelación aceptada o cerrada «sin respuesta»: acreditadas «no se cobró», null', async () => {
    base([
      noCobrada(0, { failureCode: 'BANK_DECLINED' }),
      noCobrada(1, { status: 'CANCELLED', failureCode: null, cancelDisposition: 'ACCEPTED' }),
      noCobrada(2, { failureCode: 'NO_EVIDENCE_AFTER_WINDOW' }),
    ])
    await expect(aprobacionPorRegistrarDeLaOrdenEnTx(db, input)).resolves.toBeNull()
  })
})
