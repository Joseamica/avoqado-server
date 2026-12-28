/**
 * D4 — `undo_no_show`: «Sí llegó» por el MCP de clientes (sólo el modo libre `/mcp`).
 *
 * Dos pasos con el token de `src/mcp/confirmation.ts`: sin token sólo enseña lo que se va a revertir (no escribe);
 * con el token de ESTOS argumentos corrige. Estas pruebas dejan el servicio de la corrección y el aviso como dobles
 * (su lógica ya tiene pruebas propias) y usan el token REAL: lo que se prueba aquí es el cableado, el permiso, el
 * plan de la reserva, la atadura del token y que ningún camino rechazado escriba.
 */
import jwt from 'jsonwebtoken'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { registerReservationTools } from '../../../src/mcp/tools/reservations'
import { configureToolCatalog, TOOL_EFFECTS } from '../../../src/mcp/catalog'
import { DIRECTORY_TOOLS } from '../../../src/mcp/directory/catalog'
import { loVistoCambio } from '../../../src/services/shared/loVistoCambio'
import { operationHash } from '../../../src/utils/operationHash'
import { ConflictError } from '../../../src/errors/AppError'
import type { McpScope } from '../../../src/mcp/scope'

const mockFindFirst = jest.fn()
const mockTransaction = jest.fn()
const mockEnsayar = jest.fn()
const mockUndo = jest.fn()
const mockAfter = jest.fn()
const mockAudit = jest.fn()
const mockPlanGate = jest.fn()
const mockRequirePermission = jest.fn()
const TX = { tx: true }

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    reservation: { findFirst: (...a: unknown[]) => mockFindFirst(...(a as [])), findMany: jest.fn() },
    $transaction: (...a: unknown[]) => mockTransaction(...(a as [])),
  },
}))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: (...a: unknown[]) => mockPlanGate(...(a as [])) }))
jest.mock('@/services/wallet/stampLedger.service', () => ({
  getStampCardStatus: async () => ({ stampsEarned: 9, stampsRequired: 10, rewardLabel: 'Una clase gratis' }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ leLlegariaSuTarjeta: async () => true }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...a: unknown[]) => mockAudit(...(a as [])) }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v?: string) => {
      if (v && v !== 'v1') throw new Error('ScopeError: venue out of scope')
      return { venueId: { in: ['v1'] } }
    },
    requirePermission: (...a: unknown[]) => mockRequirePermission(...(a as [])),
  }),
}))
jest.mock('@/services/dashboard/reservation.dashboard.service', () => ({
  createReservation: jest.fn(),
  rescheduleAppointmentReservation: jest.fn(),
  cancelReservation: jest.fn(),
  confirmReservation: jest.fn(),
  completeReservation: jest.fn(),
  markNoShow: jest.fn(),
  updateReservation: jest.fn(),
}))
jest.mock('@/services/reservation/undoNoShow.service', () => ({
  ensayarSiLlego: (...a: unknown[]) => mockEnsayar(...(a as [])),
  undoNoShow: (...a: unknown[]) => mockUndo(...(a as [])),
}))
jest.mock('@/services/reservation/noShowNotices.service', () => ({
  afterNoShowCorrection: (...a: unknown[]) => mockAfter(...(a as [])),
  PENDING_TEXT: {
    CLASS_UNPAID: 'Esta clase no estaba pagada: cóbrala en caja',
    CREDIT_NOT_RECONSUMED: 'No había crédito que descontar: cóbralo o regálalo',
    FEE_CAPTURED: 'La multa ya se cobró a la tarjeta: si corresponde, reembólsala desde el pago',
  },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const descriptions = new Map<string, string>()
const scope = {
  staffId: 's1',
  activeOrg: 'o1',
  allowedVenueIds: ['v1'],
  perVenueAccess: new Map(),
  scopes: ['mcp:read', 'mcp:write'],
} as unknown as McpScope

const RESERVATION = {
  ...{ id: 'r1', venueId: 'v1', status: 'NO_SHOW', confirmationCode: 'RES-ABC', guestName: 'Ana Prueba', partySize: 2 },
  ...{ startsAt: new Date('2027-01-05T01:00:00.000Z'), productId: null, productIds: [], depositAmount: null },
  ...{ customer: null, classSession: null, venue: { timezone: 'America/Mexico_City' } },
}
const PLAN = {
  creditToReconsume: 1,
  clearFee: true,
  restoreDeposit: true,
  feeAmount: null as number | null,
  depositAmount: null as number | null,
  packName: null as string | null,
  pending: [] as string[],
}
/** El plan de la ventana: con montos y nombre del paquete, como lo arma el servicio. */
const PLAN_CON_MONTOS = { ...PLAN, feeAmount: 50, depositAmount: 100, packName: '5 clases de yoga' }
const NADA = { ...PLAN, creditToReconsume: 0, clearFee: false, restoreDeposit: false }
const ARGS = { venueId: 'v1', confirmationCode: 'RES-ABC' }
const call = (args: Record<string, unknown>) => handlers.get('undo_no_show')!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)
/** Lo que contesta el ensayo del servicio para ese plan. */
const ensayo = (plan: object, mas: { paquetes?: object[]; lugares?: object; despues?: object } = {}) => ({
  corregido: { plan, paquetes: mas.paquetes ?? [], lugares: mas.lugares ?? { tenia: 0, quitados: 0 } },
  despues: { cuenta: null, sello: false, ...mas.despues },
})
const SU_PAQUETE = {
  ...{ paquete: '5 clases de yoga', vuelven: 1, ilimitado: false, quedan: 3, seAcaba: false, vence: null, cambiaDeVigencia: false },
}
/** Una corrección hecha: `corregido` es lo que se vio en el ensayo. */
const corrigio = (plan: { pending: string[] }, mas: Parameters<typeof ensayo>[1] = {}) => ({
  ...{ outcome: 'UNDONE', reservation: { id: 'r1' }, plan, corregido: ensayo(plan, mas).corregido },
  correction: { id: 'c1', pending: plan.pending, resolvedAt: null },
})
/** El token que da la vista previa de esos argumentos. */
const token = async (args: Record<string, unknown> = ARGS) => parse(await call(args)).confirmationToken as string
const nothingWritten = () => {
  expect(mockTransaction).not.toHaveBeenCalled()
  expect(mockUndo).not.toHaveBeenCalled()
  expect(mockAfter).not.toHaveBeenCalled()
  expect(mockAudit).not.toHaveBeenCalled()
}

beforeAll(() => {
  registerReservationTools(
    {
      tool: (...a: unknown[]) => {
        handlers.set(a[0] as string, a[a.length - 1] as never)
        if (typeof a[1] === 'string') descriptions.set(a[0] as string, a[1])
      },
    } as never,
    scope,
  )
})

beforeEach(() => {
  jest.resetAllMocks()
  mockPlanGate.mockResolvedValue(null)
  mockFindFirst.mockResolvedValue(RESERVATION)
  mockTransaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(TX))
  mockEnsayar.mockResolvedValue(ensayo(PLAN))
  mockUndo.mockResolvedValue(corrigio(PLAN))
})

describe('undo_no_show — permiso, plan y reserva', () => {
  it('sin reservations:update se rechaza y no lee ni escribe nada', async () => {
    mockRequirePermission.mockImplementation((permission: string) => {
      if (permission === 'reservations:update') throw new Error('Missing permission reservations:update for venue v1')
    })
    await expect(call(ARGS)).rejects.toThrow('Missing permission reservations:update')
    expect(mockRequirePermission).toHaveBeenCalledWith('reservations:update', 'v1')
    expect(mockFindFirst).not.toHaveBeenCalled()
    expect(mockEnsayar).not.toHaveBeenCalled()
    nothingWritten()
  })

  it('un local fuera de tu alcance se rechaza antes de tocar la base', async () => {
    await expect(call({ venueId: 'foreign', confirmationCode: 'RES-ABC' })).rejects.toThrow('out of scope')
    expect(mockFindFirst).not.toHaveBeenCalled()
  })

  it('sin el plan de reservaciones (PRO) devuelve planRequired y no escribe', async () => {
    mockPlanGate.mockResolvedValue('Las reservaciones requieren el plan Pro')
    const out = parse(await call(ARGS))
    expect(out).toMatchObject({ ok: false, planRequired: true })
    expect(mockPlanGate).toHaveBeenCalledWith('v1', 'RESERVATIONS', 'Las reservaciones')
    expect(mockFindFirst).not.toHaveBeenCalled()
    nothingWritten()
  })

  it('un código que no existe en ese local dice que no lo encontró y no escribe', async () => {
    mockFindFirst.mockResolvedValue(null)
    const out = parse(await call(ARGS))
    expect(out.ok).toBe(false)
    expect(out.error).toContain('RES-ABC')
    expect(mockFindFirst.mock.calls[0][0].where).toMatchObject({ venueId: { in: ['v1'] }, confirmationCode: 'RES-ABC' })
    expect(mockEnsayar).not.toHaveBeenCalled()
    nothingWritten()
  })
})

describe('undo_no_show — primera llamada (vista previa, sin escribir)', () => {
  it('ensaya la corrección, devuelve un token y NO escribe', async () => {
    const out = parse(await call(ARGS))

    expect(mockEnsayar).toHaveBeenCalledWith(expect.objectContaining({ reservationId: 'r1', venueId: 'v1', source: 'MCP' }))
    expect(out.preview).toEqual(PLAN)
    expect(typeof out.confirmationToken).toBe('string')
    expect(out.expiresInSeconds).toBe(600)
    // todavía no se corrigió nada: ni ok:true (no se confunde con una escritura hecha) ni 'status' de éxito
    expect(out.ok).toBe(false)
    expect(out.requiresConfirmation).toBe(true)
    nothingWritten()
  })

  it('🔴 dice de quién es y EXACTAMENTE qué se revierte: paquete, multa y depósito, en pesos', async () => {
    mockEnsayar.mockResolvedValue(ensayo(PLAN_CON_MONTOS, { paquetes: [SU_PAQUETE] }))
    const out = parse(await call(ARGS))
    expect(out.message).toBe(
      [
        'Se corrige el «No se presentó» de la reserva RES-ABC de Ana Prueba para 2 personas, el lunes 4 de enero de 2027 a las 19:00.',
        'Queda como «Llegó», con la hora en que lo confirmes.',
        'Se le vuelve a descontar 1 crédito de su paquete «5 clases de yoga», el que le regresó al marcar «No se presentó»: le quedan 3.',
        'Se anula la multa de $50 por no presentarse (estaba anotada, no se había cobrado).',
        'Sus $100 de depósito retenido vuelven a ser parte de su visita (quedan como pagados).',
      ].join(' '),
    )
    expect(out.preview).toEqual(PLAN_CON_MONTOS)
    // para la persona, sin nombres de argumentos ni token
    expect(out.message).not.toMatch(/confirmationToken|venueId|undefined|null|NaN/)
    nothingWritten()
  })

  it('montos con centavos salen con dos decimales y miles con coma; los enteros, sin decimales', async () => {
    mockEnsayar.mockResolvedValue(ensayo({ ...PLAN_CON_MONTOS, feeAmount: 50.5, depositAmount: 1500 }))
    const out = parse(await call(ARGS))
    expect(out.message).toContain('la multa de $50.50')
    expect(out.message).toContain('Sus $1,500 de depósito')
  })

  it.each([
    [
      { vuelven: 2, quedan: 1 },
      'Se le vuelven a descontar 2 créditos de su paquete «5 clases de yoga», los que le regresaron al marcar «No se presentó»: le queda 1.',
    ],
    [{ quedan: 0 }, 'al marcar «No se presentó»: ya no le queda ninguno de ese servicio.'],
    [{ quedan: null }, 'al marcar «No se presentó».'],
    [{ quedan: 0, seAcaba: true }, 'al marcar «No se presentó»: con eso se acaba.'],
    [{ cambiaDeVigencia: true, vence: new Date('2020-01-02T05:59:59.999Z') }, 'le quedan 3, y venció el 1 de enero de 2020.'],
    [{ ilimitado: true, vuelven: 2 }, 'Su paquete ilimitado «5 clases de yoga» vuelve a contar esos 2 usos.'],
  ])('cómo queda su paquete: %j', async (paquete, dice) => {
    mockEnsayar.mockResolvedValue(ensayo({ ...NADA, creditToReconsume: 1 }, { paquetes: [{ ...SU_PAQUETE, ...paquete }] }))
    expect(parse(await call(ARGS)).message).toContain(dice)
  })

  it.each([
    [{ tenia: 1, quitados: 1 }, 'Su lugar ya lo tiene otra persona: queda sin lugar asignado.'],
    [{ tenia: 2, quitados: 2 }, 'Sus 2 lugares ya los tiene otra persona: queda sin lugar asignado.'],
    [{ tenia: 3, quitados: 2 }, '2 de sus 3 lugares ya los tiene otra persona: conserva 1.'],
  ])('🔴 si su lugar ya lo ocupa alguien más, lo dice: %j', async (lugares, dice) => {
    mockEnsayar.mockResolvedValue(ensayo(NADA, { lugares }))
    const { message } = parse(await call(ARGS))
    expect(message).toContain(dice)
    expect(message).not.toContain('sólo cambia el estado')
  })

  it('🔴 dice la cuenta que se abre después con lo que pagó en línea, y el sello que le toca', async () => {
    mockEnsayar.mockResolvedValue(ensayo(NADA, { despues: { cuenta: { total: 300, pagado: 300 }, sello: true } }))
    const { message } = parse(await call(ARGS))
    expect(message).toContain('Después se abre su cuenta con los $300 que ya pagó en línea: hoy es de $300 y ya queda pagada.')
    expect(message).toContain('le toca un sello en su tarjeta')
    expect(message).toContain('Con ese sello completa su tarjeta y gana «Una clase gratis».')
    expect(message).toContain('Es su primer sello: se le manda un correo con su tarjeta, y aquí no se confirma que le llegue.')
    expect(message).not.toContain('sólo cambia el estado')
  })

  it('con pendientes, los dice con los textos de la regla y a quién se le avisa', async () => {
    mockEnsayar.mockResolvedValue(ensayo({ ...NADA, pending: ['CLASS_UNPAID', 'CREDIT_NOT_RECONSUMED', 'FEE_CAPTURED'] }))
    const out = parse(await call(ARGS))
    expect(out.message).toContain('Esta clase no estaba pagada: cóbrala en caja')
    expect(out.message).toContain('No había crédito que descontar: cóbralo o regálalo')
    expect(out.message).toContain('La multa ya se cobró a la tarjeta: si corresponde, reembólsala desde el pago')
    expect(out.message).toContain('Después se les avisa a los encargados del negocio.')
    expect(out.message).not.toMatch(/vuelve a descontar/)
    nothingWritten()
  })

  it('sin clase, multa ni depósito que revertir lo dice y sólo cambia el estado', async () => {
    mockEnsayar.mockResolvedValue(ensayo(NADA))
    const out = parse(await call(ARGS))
    expect(out.message).toContain('No hay crédito, multa ni depósito que revertir: sólo cambia el estado')
    expect(out.message).not.toMatch(/Se vuelve a descontar|Se anula la multa|depósito retenido|encargados/)
  })

  it('si la reserva vino de un pase, devuelve el motivo con su código y no emite token', async () => {
    mockEnsayar.mockRejectedValue(
      new ConflictError('Esta reserva vino de un pase (TotalPass/Wellhub); corrígela desde su app', 'NO_SHOW_UNDO_PASS_BOOKING'),
    )
    const out = parse(await call(ARGS))
    expect(out).toMatchObject({ ok: false, code: 'NO_SHOW_UNDO_PASS_BOOKING' })
    expect(out.error).toContain('pase')
    expect(out.confirmationToken).toBeUndefined()
    nothingWritten()
  })

  it('🔴 si ya no está en «No se presentó», contesta el servicio y nunca se pide un «sí»', async () => {
    mockFindFirst.mockResolvedValue({ ...RESERVATION, status: 'CONFIRMED' })
    mockUndo.mockRejectedValue(new ConflictError('«Sí llegó» sólo corrige…', 'NO_SHOW_UNDO_NOT_APPLICABLE'))
    const out = parse(await call(ARGS))
    expect(out).toMatchObject({ ok: false, code: 'NO_SHOW_UNDO_NOT_APPLICABLE' })
    expect(mockEnsayar).not.toHaveBeenCalled()
    // si justo entonces se marcó «No se presentó», no la corrige: nadie la confirmó
    expect(mockUndo).toHaveBeenCalledWith(TX, expect.objectContaining({ visto: operationHash(null) }))
  })
})

describe('undo_no_show — segunda llamada (con el token)', () => {
  it('con el token de estos argumentos corrige, avisa una vez y deja rastro', async () => {
    const plan = { ...PLAN, pending: ['CLASS_UNPAID'] }
    mockEnsayar.mockResolvedValue(ensayo(plan))
    mockUndo.mockResolvedValue(corrigio(plan))
    const confirmationToken = await token()
    nothingWritten()
    const out = parse(await call({ ...ARGS, confirmationToken }))

    expect(mockTransaction).toHaveBeenCalledTimes(1)
    // transacción normal (READ COMMITTED), nunca serializable: va sin el segundo argumento de aislamiento
    expect(mockTransaction.mock.calls[0]).toHaveLength(1)
    expect(mockUndo).toHaveBeenCalledWith(TX, {
      reservationId: 'r1',
      venueId: 'v1',
      actor: { type: 'HUMAN', staffId: 's1' },
      source: 'MCP',
      now: expect.any(Date),
      reason: undefined,
      // el servicio lo compara con lo que va a guardar, con todo ya tomado
      visto: operationHash(ensayo(plan).corregido),
    })
    expect(mockAfter).toHaveBeenCalledTimes(1)
    expect(mockAfter).toHaveBeenCalledWith('c1')
    expect(mockAudit).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({
        action: 'RESERVATION_NO_SHOW_UNDONE',
        entity: 'Reservation',
        entityId: 'r1',
        venueId: 'v1',
        data: expect.objectContaining({ confirmationCode: 'RES-ABC', outcome: 'UNDONE', pending: ['CLASS_UNPAID'] }),
      }),
    )
    expect(out).toMatchObject({ ok: true, outcome: 'UNDONE', pending: ['CLASS_UNPAID'], plan })
    expect(out.message).toContain('Esta clase no estaba pagada: cóbrala en caja')
  })

  it('🔴 el «Listo:» después de corregir habla en pasado y con los montos y el paquete', async () => {
    const mas = { paquetes: [SU_PAQUETE] }
    mockEnsayar.mockResolvedValue(ensayo(PLAN_CON_MONTOS, mas))
    mockUndo.mockResolvedValue(corrigio(PLAN_CON_MONTOS, mas))
    const out = parse(await call({ ...ARGS, confirmationToken: await token() }))
    expect(out.message).toBe(
      [
        'Listo: la reserva RES-ABC de Ana Prueba quedó como «Llegó».',
        'Se le volvió a descontar 1 crédito de su paquete «5 clases de yoga», el que le regresó al marcar «No se presentó»: le quedan 3.',
        'Se anuló la multa de $50 por no presentarse (estaba anotada, no se había cobrado).',
        'Sus $100 de depósito retenido volvieron a ser parte de su visita (quedaron como pagados).',
      ].join(' '),
    )
    expect(out.plan).toEqual(PLAN_CON_MONTOS)
  })

  it('sin nada que revertir dice que sólo cambió el estado', async () => {
    mockEnsayar.mockResolvedValue(ensayo(NADA))
    mockUndo.mockResolvedValue(corrigio(NADA))
    const { message } = parse(await call({ ...ARGS, confirmationToken: await token() }))
    expect(message).toMatch(/sólo cambió el estado/)
    expect(message).not.toMatch(/sólo cambia el estado/)
  })

  it('el motivo se recorta y viaja a la corrección; el token de la vista previa con el motivo sin recortar sirve', async () => {
    const preview = parse(await call({ ...ARGS, reason: '  se marcó por error  ' }))
    expect(preview.message).toContain('Se anota: «se marcó por error».')
    const out = parse(await call({ ...ARGS, reason: 'se marcó por error', confirmationToken: preview.confirmationToken }))
    expect(out.ok).toBe(true)
    expect(mockUndo).toHaveBeenCalledWith(TX, expect.objectContaining({ reason: 'se marcó por error' }))
    expect(mockAudit.mock.calls[0][1].data.reason).toBe('se marcó por error')
  })

  it.each([
    ['otro código de reserva', { ...ARGS, confirmationCode: 'RES-OTRA' }],
    ['un motivo donde la vista previa no tenía', { ...ARGS, reason: 'nuevo' }],
  ])('el token de otros argumentos se rechaza y no escribe (%s)', async (_label, args) => {
    const out = parse(await call({ ...args, confirmationToken: await token() }))
    expect(out).toMatchObject({ ok: false, code: 'NO_SHOW_UNDO_CONFIRMATION_INVALID' })
    expect(out.error).toMatch(/vista previa nueva/)
    nothingWritten()
  })

  it('🔴 si lo que haría ya no es lo que se enseñó, el token no vale y no escribe', async () => {
    const confirmationToken = await token()
    mockEnsayar.mockResolvedValue(ensayo({ ...PLAN, creditToReconsume: 0, pending: ['CREDIT_NOT_RECONSUMED'] }))
    const out = parse(await call({ ...ARGS, confirmationToken }))
    expect(out).toMatchObject({ ok: false, code: 'NO_SHOW_UNDO_CONFIRMATION_INVALID' })
    nothingWritten()
  })

  it('🔴 y si cambia ya con todo tomado, pide otra vista previa', async () => {
    const confirmationToken = await token()
    mockUndo.mockRejectedValue(loVistoCambio())
    expect(parse(await call({ ...ARGS, confirmationToken }))).toMatchObject({ ok: false, stale: true })
    expect(mockAfter).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('el token de otra herramienta, de otra persona o basura se rechaza y no escribe', async () => {
    const { hash } = jwt.decode(await token(), { json: true })!
    const firmado = (mas: object) =>
      jwt.sign({ sub: 's1', org: 'o1', tool: 'undo_no_show', hash, ...mas }, process.env.ACCESS_TOKEN_SECRET as string, {
        ...{ algorithm: 'HS256' as const, audience: 'avoqado-mcp-confirmation', expiresIn: 600 },
      })
    for (const t of [firmado({ tool: 'log_waste' }), firmado({ sub: 'otro' }), 'basura']) {
      const out = parse(await call({ ...ARGS, confirmationToken: t }))
      expect(out).toMatchObject({ ok: false, code: 'NO_SHOW_UNDO_CONFIRMATION_INVALID' })
    }
    nothingWritten()
  })

  it('un token vacío cuenta como «sin token»: enseña la vista previa y no escribe', async () => {
    const out = parse(await call({ ...ARGS, confirmationToken: '  ' }))
    expect(out.requiresConfirmation).toBe(true)
    nothingWritten()
  })

  it('un token vencido se rechaza y no escribe', async () => {
    const vencido = jwt.sign(
      {
        sub: 's1',
        org: 'o1',
        tool: 'undo_no_show',
        hash: jwt.decode(await token(), { json: true })!.hash,
        exp: Math.floor(Date.now() / 1000) - 60,
      },
      process.env.ACCESS_TOKEN_SECRET as string,
      { algorithm: 'HS256', audience: 'avoqado-mcp-confirmation' },
    )
    const out = parse(await call({ ...ARGS, confirmationToken: vencido }))
    expect(out).toMatchObject({ ok: false, code: 'NO_SHOW_UNDO_CONFIRMATION_INVALID' })
    nothingWritten()
  })

  it('si la reserva ya estaba corregida (respuesta perdida) devuelve lo mismo sin avisar ni auditar otra vez', async () => {
    const confirmationToken = await token()
    mockFindFirst.mockResolvedValue({ ...RESERVATION, status: 'CHECKED_IN' })
    mockUndo.mockResolvedValue({ ...corrigio(PLAN), outcome: 'ALREADY_UNDONE', corregido: undefined })
    const out = parse(await call({ ...ARGS, confirmationToken }))
    expect(out).toMatchObject({ ok: true, outcome: 'ALREADY_UNDONE', pending: [] })
    expect(out.message).toBe('La reserva RES-ABC ya estaba corregida a «Llegó»: no se corrigió otra vez.')
    expect(mockAfter).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })
})

describe('undo_no_show — descripción y catálogo', () => {
  it('la descripción dice que ESCRIBE, los dos pasos, el permiso y que nunca devuelve dinero a la tarjeta', () => {
    const d = descriptions.get('undo_no_show')!
    expect(d).toContain('This WRITES')
    expect(d).toContain('reservations:update')
    expect(d).toMatch(/WITHOUT confirmationToken/)
    expect(d).toMatch(/confirmationToken/)
    expect(d).toMatch(/NEVER refunds money to a card/)
  })

  it('es una escritura del catálogo libre y NO está en el catálogo certificado (directorio)', () => {
    expect(TOOL_EFFECTS.undo_no_show).toBe('write')
    expect(DIRECTORY_TOOLS.has('undo_no_show')).toBe(false)
  })

  it('por el catálogo real: la vista previa sale como needs_input sin escribir y el token de ahí corrige una vez', async () => {
    const server = new McpServer({ name: 'undo-no-show', version: '1' })
    configureToolCatalog(server, scope)
    registerReservationTools(server, scope)
    const client = new Client({ name: 'test', version: '1' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(a), client.connect(b)])
    try {
      const listed = (await client.listTools()).tools.find(t => t.name === 'undo_no_show')
      expect(listed?.annotations).toMatchObject({ readOnlyHint: false })
      expect(Object.keys((listed!.inputSchema as { properties: object }).properties)).toEqual(
        expect.arrayContaining(['venueId', 'confirmationCode', 'reason', 'confirmationToken']),
      )

      const first = await client.callTool({ name: 'undo_no_show', arguments: ARGS })
      expect((first.structuredContent as { status: string }).status).toBe('needs_input')
      nothingWritten()

      const { confirmationToken } = JSON.parse((first.content as Array<{ text: string }>)[0].text)
      const second = await client.callTool({ name: 'undo_no_show', arguments: { ...ARGS, confirmationToken } })
      expect((second.structuredContent as { status: string }).status).toBe('success')
      expect(mockUndo).toHaveBeenCalledTimes(1)
      expect(mockAfter).toHaveBeenCalledTimes(1)
    } finally {
      await client.close()
      await server.close()
    }
  })
})
