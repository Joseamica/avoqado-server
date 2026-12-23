/**
 * S-motor-1: lo que la terminal reporta de un reverso del motor (`POST …/attempts/:folio/reverso/resultado`).
 *
 * Cubre el clasificador (igual a `ResultadoDelReverso.deLaFila` de la TPV), la tabla de decisión bajo candado, el servicio con el
 * cliente de Prisma simulado y la FORMA de cada respuesta pasada por el analizador de la terminal (`acuseDeLaTerminal`, copia del
 * de `ReversoDelServidorHttp`). La carrera real y la ruta con su token viven en la prueba de integración.
 */
import { prismaMock } from '../../../__helpers__/setup'
import { acuseDeLaTerminal } from '../../../__helpers__/acuseDelReversoDeLaTerminal'
import {
  clasificarResultadoDelReverso,
  decidirResultadoDelReverso,
  guardarResultadoDelReverso,
} from '../../../../src/services/tpv/reversoDelMotor.service'
import { reportarResultadoDelReversoSchema } from '../../../../src/schemas/tpv.schema'
import { logAction } from '../../../../src/services/dashboard/activity-log.service'

const FOLIO = '0123456789abcdef0123456789abcdef'
const VENUE = 'venue-1'
const TERMINAL = 'cm1terminal0001'
const SERIAL = 'AVQD-1234567890'

const entrada = (cuerpo: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  venueId: VENUE,
  folio: FOLIO,
  jwtVenueId: VENUE,
  terminalSerial: SERIAL,
  staffId: 'staff-1',
  cuerpo: { reversadoEn: '2026-12-03T10:00:00-06:00', ...cuerpo },
  ...extra,
})

const REVERSADA = { descripcion: 'REVERSADA' }
const SIN_RESPUESTA = { codigo: 'SIN_RESPUESTA' }

const guardado = (estado: string, extra: Record<string, unknown> = {}) => ({
  id: 'cm1reporte00001',
  venueId: VENUE,
  terminalId: TERMINAL,
  payload: { codigo: null, descripcion: null, estado },
  ...extra,
})

beforeEach(() => {
  ;(prismaMock as any).$transaction = jest.fn().mockImplementation(async (fn: any) => fn(prismaMock))
  prismaMock.terminal.findFirst.mockResolvedValue({ id: TERMINAL })
  prismaMock.providerEventLog.findUnique.mockResolvedValue(null)
  prismaMock.providerEventLog.create.mockResolvedValue({ id: 'cm1reporte00001' })
  prismaMock.providerEventLog.update.mockResolvedValue({ id: 'cm1reporte00001' })
})

describe('clasificarResultadoDelReverso — igual a deLaFila de la terminal', () => {
  it('«REVERSADA» ⇒ reversed', () => expect(clasificarResultadoDelReverso({ descripcion: 'REVERSADA' })).toBe('reversed'))
  it('«SIN_RESPUESTA» ⇒ reverse_unconfirmed', () =>
    expect(clasificarResultadoDelReverso({ codigo: 'SIN_RESPUESTA' })).toBe('reverse_unconfirmed'))
  it('otro código (TX_013) ⇒ reverse_failed', () => expect(clasificarResultadoDelReverso({ codigo: 'TX_013' })).toBe('reverse_failed'))
  it('REVERSADA manda aunque venga un código', () =>
    expect(clasificarResultadoDelReverso({ descripcion: 'REVERSADA', codigo: 'TX_013' })).toBe('reversed'))
  it('ninguno de los dos ⇒ null (400)', () => {
    expect(clasificarResultadoDelReverso({})).toBeNull()
    expect(clasificarResultadoDelReverso({ descripcion: null, codigo: null })).toBeNull()
    expect(clasificarResultadoDelReverso({ descripcion: 'RECHAZADA' })).toBeNull()
    expect(clasificarResultadoDelReverso({ codigo: '   ' })).toBeNull()
  })
})

describe('decidirResultadoDelReverso — la tabla bajo candado', () => {
  const nuevo = (estado: 'reversed' | 'reverse_unconfirmed' | 'reverse_failed') => ({ venueId: VENUE, terminalId: TERMINAL, estado })
  const previo = (estado: string, extra: Record<string, unknown> = {}) => ({ venueId: VENUE, terminalId: TERMINAL, estado, ...extra })

  it('sin reporte guardado ⇒ CREAR', () => expect(decidirResultadoDelReverso(null, nuevo('reversed'))).toBe('CREAR'))
  it('el mismo estado ⇒ IGUAL', () => expect(decidirResultadoDelReverso(previo('reverse_failed'), nuevo('reverse_failed'))).toBe('IGUAL'))
  it('reversed sobre reverse_unconfirmed ⇒ SUBIR', () =>
    expect(decidirResultadoDelReverso(previo('reverse_unconfirmed'), nuevo('reversed'))).toBe('SUBIR'))
  it('reverse_unconfirmed sobre reversed ⇒ CONFLICTO', () =>
    expect(decidirResultadoDelReverso(previo('reversed'), nuevo('reverse_unconfirmed'))).toBe('CONFLICTO'))
  it('reversed sobre reverse_failed ⇒ CONFLICTO (sólo el «sin confirmar» se puede subir)', () =>
    expect(decidirResultadoDelReverso(previo('reverse_failed'), nuevo('reversed'))).toBe('CONFLICTO'))
  it('otra sucursal u otra terminal ⇒ AJENO, aunque el estado sea el mismo', () => {
    expect(decidirResultadoDelReverso(previo('reversed', { venueId: 'venue-2' }), nuevo('reversed'))).toBe('AJENO')
    expect(decidirResultadoDelReverso(previo('reversed', { terminalId: 'otra' }), nuevo('reversed'))).toBe('AJENO')
  })
})

describe('guardarResultadoDelReverso — con el cliente simulado', () => {
  it('el primer reporte se guarda bajo el candado del folio: PROCESSED, con la terminal del token y el estado', async () => {
    const r = await guardarResultadoDelReverso(entrada(REVERSADA))

    expect(r).toEqual({ http: 200, body: { estado: 'reversed', eventLogId: 'cm1reporte00001', attemptId: FOLIO } })
    // La terminal se busca DENTRO de la sucursal de la ruta, con el serial del token.
    expect(prismaMock.terminal.findFirst.mock.calls[0][0].where.venueId).toBe(VENUE)
    // Candado primero, con la llave del folio; después la lectura y la escritura.
    const [plantilla, llave] = prismaMock.$executeRaw.mock.calls[0]
    expect(plantilla.join('?')).toContain('pg_advisory_xact_lock(hashtext(')
    expect(llave).toBe(`motor-reverso:${FOLIO}`)
    expect(prismaMock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      prismaMock.providerEventLog.findUnique.mock.invocationCallOrder[0],
    )
    expect(prismaMock.providerEventLog.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { provider_eventId: { provider: 'PAYMENT_PROCESSOR', eventId: `motor-reverso-${FOLIO}` } } }),
    )
    const { data } = prismaMock.providerEventLog.create.mock.calls[0][0]
    expect(data).toMatchObject({
      provider: 'PAYMENT_PROCESSOR',
      eventId: `motor-reverso-${FOLIO}`,
      type: 'REVERSO_TERMINAL',
      attemptId: FOLIO,
      venueId: VENUE,
      terminalId: TERMINAL,
      status: 'PROCESSED',
      payload: {
        descripcion: 'REVERSADA',
        codigo: null,
        operationNumber: null,
        reversadoEn: '2026-12-03T10:00:00-06:00',
        estado: 'reversed',
      },
    })
    expect(data.processedAt).toBeInstanceOf(Date)
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'MOTOR_REVERSAL_REPORTED', venueId: VENUE }))
  })

  it('el mismo reporte otra vez ⇒ 200 con el MISMO eventLogId, sin escribir nada', async () => {
    prismaMock.providerEventLog.findUnique.mockResolvedValue(guardado('reverse_unconfirmed'))
    const r = await guardarResultadoDelReverso(entrada(SIN_RESPUESTA))
    expect(r).toEqual({ http: 200, body: { estado: 'reverse_unconfirmed', eventLogId: 'cm1reporte00001', attemptId: FOLIO } })
    expect(prismaMock.providerEventLog.create).not.toHaveBeenCalled()
    expect(prismaMock.providerEventLog.update).not.toHaveBeenCalled()
  })

  it('SIN_RESPUESTA y después REVERSADA ⇒ se sube a reversed y conserva el reporte anterior', async () => {
    prismaMock.providerEventLog.findUnique.mockResolvedValue(guardado('reverse_unconfirmed'))
    const r = await guardarResultadoDelReverso(entrada(REVERSADA))
    expect(r).toEqual({ http: 200, body: { estado: 'reversed', eventLogId: 'cm1reporte00001', attemptId: FOLIO } })
    const { where, data } = prismaMock.providerEventLog.update.mock.calls[0][0]
    expect(where).toEqual({ id: 'cm1reporte00001' })
    expect(data.payload).toMatchObject({ descripcion: 'REVERSADA', estado: 'reversed', previo: { estado: 'reverse_unconfirmed' } })
  })

  it('REVERSADA y después SIN_RESPUESTA ⇒ 409 REVERSAL_RESULT_CONFLICT con el guardado', async () => {
    prismaMock.providerEventLog.findUnique.mockResolvedValue(guardado('reversed'))
    const r = await guardarResultadoDelReverso(entrada(SIN_RESPUESTA))
    expect(r).toEqual({ http: 409, body: { code: 'REVERSAL_RESULT_CONFLICT', estado: 'reversed' } })
    expect(prismaMock.providerEventLog.update).not.toHaveBeenCalled()
  })

  it('un código TX_013 ⇒ reverse_failed', async () => {
    const r = await guardarResultadoDelReverso(entrada({ codigo: 'TX_013' }))
    expect(r.body).toMatchObject({ estado: 'reverse_failed' })
  })

  it('un reporte guardado de otra sucursal o de otra terminal ⇒ 404, nunca 403', async () => {
    prismaMock.providerEventLog.findUnique.mockResolvedValue(guardado('reversed', { terminalId: 'otra-terminal' }))
    expect((await guardarResultadoDelReverso(entrada(REVERSADA))).http).toBe(404)
    prismaMock.providerEventLog.findUnique.mockResolvedValue(guardado('reversed', { venueId: 'venue-2' }))
    expect((await guardarResultadoDelReverso(entrada(REVERSADA))).http).toBe(404)
  })

  it('el token es de otra sucursal, no trae serial, o el serial no es de esta sucursal ⇒ 404 sin tocar el reporte', async () => {
    expect((await guardarResultadoDelReverso(entrada(REVERSADA, { jwtVenueId: 'venue-2' }))).http).toBe(404)
    expect((await guardarResultadoDelReverso(entrada(REVERSADA, { terminalSerial: undefined }))).http).toBe(404)
    prismaMock.terminal.findFirst.mockResolvedValue(null)
    expect((await guardarResultadoDelReverso(entrada(REVERSADA))).http).toBe(404)
    expect(prismaMock.providerEventLog.findUnique).not.toHaveBeenCalled()
    expect(prismaMock.providerEventLog.create).not.toHaveBeenCalled()
  })

  it('sin descripcion ni codigo ⇒ 400 sin tocar la base', async () => {
    const r = await guardarResultadoDelReverso(entrada({}))
    expect(r.http).toBe(400)
    expect(prismaMock.terminal.findFirst).not.toHaveBeenCalled()
  })
})

describe('la forma de cada respuesta, leída con el analizador de la terminal', () => {
  const lee = (r: { http: number; body: unknown }) => acuseDeLaTerminal(r.http, JSON.stringify(r.body), FOLIO)

  it('200 ⇒ Guardado con su estado y su eventLogId', async () => {
    expect(lee(await guardarResultadoDelReverso(entrada(REVERSADA)))).toEqual({
      tipo: 'Guardado',
      estado: 'REVERSED',
      eventLogId: 'cm1reporte00001',
      paymentId: null,
    })
    prismaMock.providerEventLog.findUnique.mockResolvedValue(guardado('reverse_failed'))
    expect(lee(await guardarResultadoDelReverso(entrada({ codigo: 'TX_013' })))).toMatchObject({
      tipo: 'Guardado',
      estado: 'REVERSE_FAILED',
    })
  })

  it('409 ⇒ Conflicto con el estado guardado', async () => {
    prismaMock.providerEventLog.findUnique.mockResolvedValue(guardado('reversed'))
    expect(lee(await guardarResultadoDelReverso(entrada(SIN_RESPUESTA)))).toEqual({ tipo: 'Conflicto', estadoGuardado: 'REVERSED' })
  })

  it('404 ⇒ NoEncontrado (la terminal lo deja pendiente) y 400 ⇒ Final', async () => {
    expect(lee(await guardarResultadoDelReverso(entrada(REVERSADA, { jwtVenueId: 'venue-2' })))).toEqual({ tipo: 'NoEncontrado' })
    expect(lee(await guardarResultadoDelReverso(entrada({})))).toMatchObject({ tipo: 'Final', http: 400 })
  })
})

describe('reportarResultadoDelReversoSchema — sólo la forma', () => {
  const valido = { params: { venueId: VENUE, folio: FOLIO }, body: { descripcion: 'REVERSADA', reversadoEn: '2026-12-03T10:00:00-06:00' } }

  it('acepta lo que manda la terminal (los opcionales pueden faltar o venir en null)', () => {
    expect(reportarResultadoDelReversoSchema.safeParse(valido).success).toBe(true)
    const conNulos = { ...valido, body: { descripcion: null, codigo: 'SIN_RESPUESTA', operationNumber: null, reversadoEn: 'x' } }
    expect(reportarResultadoDelReversoSchema.safeParse(conNulos).success).toBe(true)
  })

  it('rechaza un folio que no son 32 hexadecimales en minúsculas (un UUID del SDK, mayúsculas, corto)', () => {
    for (const folio of ['0123456789ABCDEF0123456789ABCDEF', '01234567-89ab-cdef-0123-456789abcdef', 'abc']) {
      expect(reportarResultadoDelReversoSchema.safeParse({ ...valido, params: { venueId: VENUE, folio } }).success).toBe(false)
    }
  })

  it('rechaza un cuerpo sin hora o con tipos equivocados', () => {
    expect(reportarResultadoDelReversoSchema.safeParse({ ...valido, body: { descripcion: 'REVERSADA' } }).success).toBe(false)
    expect(reportarResultadoDelReversoSchema.safeParse({ ...valido, body: { codigo: 5, reversadoEn: 'x' } }).success).toBe(false)
  })
})
