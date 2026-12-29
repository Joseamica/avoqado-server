/**
 * Unit tests (mock-first) for the posting engine (JournalEntry). El corazón: el invariante
 * de doble partida (Σdebe == Σhaber), validación de líneas, idempotencia y validación de cuentas.
 */
import { JournalEntrySource, Prisma } from '@prisma/client'

import { BadRequestError } from '../../../src/errors/AppError'

jest.mock('../../../src/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('../../../src/services/fiscal/accountingPeriodLock.service', () => ({ isPeriodLocked: jest.fn() }))
jest.mock('../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venue: { findUnique: jest.fn() },
    fiscalEmisor: { findFirst: jest.fn() },
    ledgerAccount: { findMany: jest.fn() },
    journalEntry: { findUnique: jest.fn(), findUniqueOrThrow: jest.fn(), findMany: jest.fn() },
    $transaction: jest.fn(),
  },
}))

import prisma from '../../../src/utils/prismaClient'
import { isPeriodLocked } from '../../../src/services/fiscal/accountingPeriodLock.service'
import { createManualEntry, listEntries, postJournalEntry } from '../../../src/services/fiscal/journalEntry.service'

const p = prisma as unknown as {
  venue: { findUnique: jest.Mock }
  fiscalEmisor: { findFirst: jest.Mock }
  ledgerAccount: { findMany: jest.Mock }
  journalEntry: { findUnique: jest.Mock; findUniqueOrThrow: jest.Mock; findMany: jest.Mock }
  $transaction: jest.Mock
}

const L = (id: string, d: number, c: number) => ({ ledgerAccountId: id, debitCents: d, creditCents: c })
const POSTABLE = [
  { id: 'caja', isPostable: true, isActive: true },
  { id: 'ventas', isPostable: true, isActive: true },
]
/** Entrada balanceada por default. */
const balanced = { date: '2026-06-15', concept: 'Venta', lines: [L('caja', 11600, 0), L('ventas', 0, 11600)] }

function txMock() {
  const create = jest.fn().mockResolvedValue({ id: 'je-1' })
  const aggregate = jest.fn().mockResolvedValue({ _max: { folio: 7 } })
  // Plan 4: la tx fija lock_timeout y lee la marca (Organization) y el negocio (Venue) con FOR SHARE.
  const $executeRaw = jest.fn().mockResolvedValue(0)
  const $queryRaw = jest.fn((sql: TemplateStringsArray) =>
    Promise.resolve(sql.join('?').includes('"Organization"') ? [{ ivaMixtoAlgunaVez: false }] : [{ organizationId: 'org1' }]),
  )
  return { tx: { journalEntry: { create, aggregate }, $executeRaw, $queryRaw }, create, aggregate }
}
const DTO = {
  id: 'je-1',
  date: new Date('2026-06-15T12:00:00Z'),
  period: '2026-06',
  folio: 8,
  type: 'DIARIO',
  source: 'MANUAL',
  status: 'POSTED',
  concept: 'Venta',
  totalDebitCents: 11600,
  totalCreditCents: 11600,
  lines: [
    {
      id: 'l1',
      ledgerAccountId: 'caja',
      debitCents: 11600,
      creditCents: 0,
      description: null,
      ledgerAccount: { code: '101.01', name: 'Caja' },
    },
    {
      id: 'l2',
      ledgerAccountId: 'ventas',
      debitCents: 0,
      creditCents: 11600,
      description: null,
      ledgerAccount: { code: '401.01', name: 'Ventas' },
    },
  ],
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(isPeriodLocked as jest.Mock).mockResolvedValue(false)
  p.venue.findUnique.mockResolvedValue({ organizationId: 'org1', rfc: 'TESC900101AAA', type: 'AUTO_SERVICE' })
  p.fiscalEmisor.findFirst.mockResolvedValue(null)
  p.ledgerAccount.findMany.mockResolvedValue(POSTABLE)
  p.journalEntry.findUnique.mockResolvedValue(null)
  p.journalEntry.findUniqueOrThrow.mockResolvedValue(DTO)
})

describe('postJournalEntry — invariante de doble partida', () => {
  it('Σdebe ≠ Σhaber → rechaza (no toca la DB)', async () => {
    await expect(
      createManualEntry('v1', { date: '2026-06-15', concept: 'x', lines: [L('caja', 100, 0), L('ventas', 0, 200)] }, { staffId: 's' }),
    ).rejects.toThrow(BadRequestError)
    expect(p.$transaction).not.toHaveBeenCalled()
  })

  it('línea con cargo Y abono → rechaza', async () => {
    await expect(
      createManualEntry('v1', { date: '2026-06-15', concept: 'x', lines: [L('caja', 100, 100), L('ventas', 0, 0)] }, { staffId: 's' }),
    ).rejects.toThrow(/cargo O abono/i)
  })

  it('menos de 2 líneas → rechaza', async () => {
    await expect(
      createManualEntry('v1', { date: '2026-06-15', concept: 'x', lines: [L('caja', 100, 0)] }, { staffId: 's' }),
    ).rejects.toThrow(/dos líneas/i)
  })

  it('póliza por cero → rechaza', async () => {
    await expect(
      createManualEntry('v1', { date: '2026-06-15', concept: 'x', lines: [L('caja', 0, 0), L('ventas', 0, 0)] }, { staffId: 's' }),
    ).rejects.toThrow(BadRequestError)
  })

  it('fecha inválida → rechaza', async () => {
    await expect(createManualEntry('v1', { date: '2026-13-40', concept: 'x', lines: balanced.lines }, { staffId: 's' })).rejects.toThrow(
      /fecha/i,
    )
  })

  it('periodo CERRADO (candado) → rechaza el posteo, no toca la DB', async () => {
    ;(isPeriodLocked as jest.Mock).mockResolvedValue(true)
    await expect(createManualEntry('v1', balanced, { staffId: 's' })).rejects.toThrow(/cerrado/i)
    expect(p.$transaction).not.toHaveBeenCalled()
  })

  it('candado DENTRO de la tx: si el periodo se cierra ENTRE el check externo y la tx → igual rechaza (anti-TOCTOU)', async () => {
    ;(isPeriodLocked as jest.Mock).mockResolvedValueOnce(false).mockResolvedValueOnce(true) // abierto fuera, cerrado dentro
    const { tx } = txMock()
    p.$transaction.mockImplementation(async (cb: any) => cb(tx))
    await expect(createManualEntry('v1', balanced, { staffId: 's' })).rejects.toThrow(/cerrado/i)
    expect((isPeriodLocked as jest.Mock).mock.calls[1][3]).toBe(tx) // la 2ª llamada (la interna) usa el cliente de la tx
  })

  it('fecha imposible con día desbordado (31-feb) → rechaza, NO la normaliza a marzo', async () => {
    // new Date('2026-02-31T12:00:00Z') NO es NaN: V8 la corre a 2026-03-03. Un asiento quedaría en
    // periodo '2026-02' con fecha marzo → póliza fuera de su mes declarado (inconsistencia SAT).
    await expect(createManualEntry('v1', { date: '2026-02-31', concept: 'x', lines: balanced.lines }, { staffId: 's' })).rejects.toThrow(
      /fecha/i,
    )
    expect(p.$transaction).not.toHaveBeenCalled()
  })
})

describe('postJournalEntry — validación de cuentas', () => {
  it('cuenta no afectable → rechaza', async () => {
    p.ledgerAccount.findMany.mockResolvedValue([
      { id: 'caja', isPostable: false, isActive: true },
      { id: 'ventas', isPostable: true, isActive: true },
    ])
    await expect(createManualEntry('v1', balanced, { staffId: 's' })).rejects.toThrow(/afectable/i)
  })

  it('cuenta de otro contribuyente (no encontrada) → rechaza', async () => {
    p.ledgerAccount.findMany.mockResolvedValue([{ id: 'ventas', isPostable: true, isActive: true }]) // falta 'caja'
    await expect(createManualEntry('v1', balanced, { staffId: 's' })).rejects.toThrow(/no pertenece/i)
  })

  it('dos cuentas inactivas: las dice las dos (hz:5c5a6715:D3, Codex r2 #3)', async () => {
    p.ledgerAccount.findMany.mockResolvedValue([
      { id: 'caja', code: '101.01', name: 'Caja', isPostable: true, isActive: false },
      { id: 'ventas', code: '401.01', name: 'Ventas', isPostable: true, isActive: false },
    ])
    await expect(createManualEntry('v1', balanced, { staffId: 's' })).rejects.toThrow(
      'No puedes postear a una cuenta inactiva: 101.01 Caja, 401.01 Ventas.',
    )
  })
})

// hz:5c5a6715:D3, Codex r2 #1
describe('postJournalEntry — lo más que cabe en una póliza', () => {
  const enorme = { ...balanced, lines: [L('caja', 2_147_483_648, 0), L('ventas', 0, 2_147_483_648)] }

  it('una nueva que no cabe se rechaza en llano', async () => {
    p.$transaction.mockImplementation(async (cb: any) => cb(txMock().tx))
    await expect(createManualEntry('v1', enorme, { staffId: 's' })).rejects.toThrow('La póliza pasa de $21,474,836.47')
  })

  it('una llave ya usada devuelve la póliza que hay, aunque lo de ahora ya no quepa: el costo de ventas registra sólo el ajuste', async () => {
    p.journalEntry.findUnique.mockResolvedValue({ id: 'je-existing' })
    const e = await postJournalEntry('v1', { ...enorme, source: JournalEntrySource.COGS, idempotencyKey: 'k1' }, { staffId: 's' })
    expect(e.id).toBe('je-1')
  })

  it('con el mes cerrado, primero lo dice', async () => {
    ;(isPeriodLocked as jest.Mock).mockResolvedValue(true)
    await expect(createManualEntry('v1', enorme, { staffId: 's' })).rejects.toThrow(/está cerrado/)
  })
})

// hz:5c5a6715:D3, Codex r2 #2
describe('postJournalEntry — la bitácora de lo que va junto', () => {
  const conJunto = (junto: () => Promise<void>) =>
    postJournalEntry('v1', { ...balanced, source: JournalEntrySource.EXPENSE }, { staffId: 's' }, undefined, async () => junto)

  it('se anota en cuanto quedó guardado, aunque después falle leer la póliza', async () => {
    p.$transaction.mockImplementation(async (cb: any) => cb(txMock().tx))
    p.journalEntry.findUniqueOrThrow.mockRejectedValue(new Error('sin conexión'))
    const junto = jest.fn().mockResolvedValue(undefined)
    await expect(conJunto(junto)).rejects.toThrow('sin conexión')
    expect(junto).toHaveBeenCalledTimes(1)
  })

  it('un intento que la base deshizo no se anota', async () => {
    const choque = new Prisma.PrismaClientKnownRequestError('x', { code: 'P2002', clientVersion: 'x', meta: { target: ['folio'] } } as any)
    const [deshecho, bueno] = [jest.fn(), jest.fn()]
    p.$transaction
      .mockImplementationOnce(async (cb: any) => {
        await cb(txMock().tx)
        throw choque
      })
      .mockImplementation(async (cb: any) => cb(txMock().tx))
    const juntos = [deshecho, bueno]
    await postJournalEntry(
      'v1',
      { ...balanced, source: JournalEntrySource.EXPENSE },
      { staffId: 's' },
      undefined,
      async () => juntos.shift()!,
    )
    expect([deshecho.mock.calls.length, bueno.mock.calls.length]).toEqual([0, 1])
  })
})

describe('postJournalEntry — idempotencia + happy', () => {
  it('idempotencyKey existente → devuelve la póliza, NO crea otra', async () => {
    p.journalEntry.findUnique.mockResolvedValue({ id: 'je-existing' })
    const { tx } = txMock()
    p.$transaction.mockImplementation(async (cb: any) => cb(tx))
    await postJournalEntry('v1', { ...balanced, source: JournalEntrySource.PAYMENT, idempotencyKey: 'k1' }, { staffId: 's' })
    expect(p.$transaction).not.toHaveBeenCalled() // no se postea de nuevo
  })

  it('póliza balanceada → crea, folio = max+1, devuelve DTO', async () => {
    const { tx, create, aggregate } = txMock()
    p.$transaction.mockImplementation(async (cb: any) => cb(tx))
    const e = await createManualEntry('v1', balanced, { staffId: 's' })
    expect(aggregate).toHaveBeenCalled()
    expect(create).toHaveBeenCalled()
    expect(create.mock.calls[0][0].data.folio).toBe(8) // 7 + 1
    expect(create.mock.calls[0][0].data.totalDebitCents).toBe(11600)
    expect(create.mock.calls[0][0].data.totalCreditCents).toBe(11600)
    expect(e.lines).toHaveLength(2)
    expect(e.totalDebitCents).toBe(e.totalCreditCents)
  })
})

describe('postJournalEntry — concurrencia (fix del review adversario)', () => {
  const p2002 = (target: string[]) =>
    new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'x', meta: { target } } as any)

  it('carrera de idempotencia: la tx lanza P2002(idempotencyKey) → devuelve la existente, NO 500', async () => {
    p.journalEntry.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'je-race' }) // pre-check null, re-read tras P2002 = existente
    p.$transaction.mockRejectedValue(p2002(['organizationId', 'rfc', 'idempotencyKey']))
    const e = await postJournalEntry('v1', { ...balanced, source: JournalEntrySource.PAYMENT, idempotencyKey: 'k' }, { staffId: 's' })
    expect(e.id).toBe('je-1') // loadEntryDTO(je-race) → DTO mock
  })

  it('colisión de folio: P2002(folio) → reintenta y al 2º intento crea', async () => {
    const { tx } = txMock()
    p.$transaction.mockRejectedValueOnce(p2002(['organizationId', 'rfc', 'folio'])).mockImplementationOnce(async (cb: any) => cb(tx))
    const e = await createManualEntry('v1', balanced, { staffId: 's' })
    expect(p.$transaction).toHaveBeenCalledTimes(2) // 1 colisión + 1 éxito
    expect(e.totalDebitCents).toBe(e.totalCreditCents)
  })

  it('usa Serializable con los tiempos del Ruling R11 (15 s de transacción, 5 s para conseguir conexión)', async () => {
    const { tx } = txMock()
    p.$transaction.mockImplementation(async (cb: any) => cb(tx))
    await createManualEntry('v1', balanced, { staffId: 's' })
    expect(p.$transaction.mock.calls[0][1]).toEqual({
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: 15_000,
      maxWait: 5_000,
    })
  })
})

describe('listEntries', () => {
  it('sin RFC → needsFiscalSetup', async () => {
    p.venue.findUnique.mockResolvedValue({ organizationId: 'org1', rfc: null, type: 'AUTO_SERVICE' })
    const r = await listEntries('v1', {})
    expect(r.needsFiscalSetup).toBe(true)
  })

  it('devuelve las pólizas con líneas', async () => {
    p.journalEntry.findMany.mockResolvedValue([DTO])
    const r = await listEntries('v1', { period: '2026-06' })
    expect(r.entries).toHaveLength(1)
    expect(r.entries[0].lines[0].accountCode).toBe('101.01')
    expect(r.entries[0].totalDebitCents).toBe(r.entries[0].totalCreditCents)
  })
})
