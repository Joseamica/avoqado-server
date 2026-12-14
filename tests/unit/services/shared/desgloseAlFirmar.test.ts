/**
 * hz:de3ca3e4:D1 (plan v12 §6 + v12.1 B8): «Métodos de pago» = foto al firmar.
 *   - gaveta: sólo pagos con movimiento NORMAL (no «llegó después») en esta sesión, sin la máquina;
 *   - máquina: los del turno de la gaveta;
 *   - otros métodos: la ventana de la sesión, ya COMPLETED, sin efectivo ni máquina;
 *   - se escribe sólo si falta (la reparación de la pareja no la reescribe).
 */
import { Prisma } from '@prisma/client'
import {
  calcularFotoDelDesglose,
  desgloseDeLaFoto,
  guardarFotoDelDesglose,
  leerFotoConPorOrigen,
  leerFotoDelDesglose,
  type FotoDelDesglose,
} from '@/services/shared/desgloseAlFirmar'

const comoSql = (call: any[]) => Prisma.sql(call[0] as TemplateStringsArray, ...call.slice(1))
const d = (v: string) => new Prisma.Decimal(v)
const CIERRE = new Date('2026-12-08T22:00:00Z')

function db(sesion: Record<string, unknown> | null, corteQueCuadraEnabled = false) {
  const queryRaw = jest.fn(async (...call: any[]) => {
    const sql = comoSql(call).sql
    if (sql.includes('FROM "CashDrawerEvent" e')) return [{ method: 'CASH', monto: d('300'), tips: d('20') }]
    if (sql.includes('"cashMachineRef" IS NOT NULL')) return [{ method: 'CASH', monto: d('150'), tips: d('0') }]
    return [{ method: 'CARD', monto: d('500.50'), tips: d('50') }]
  })
  return {
    $queryRaw: queryRaw,
    $executeRaw: jest.fn().mockResolvedValue(1),
    // El switch llega en la MISMA lectura de la sesión (Codex r6 #5).
    cashDrawerSession: { findFirst: jest.fn().mockResolvedValue(sesion && { ...sesion, venue: { settings: { corteQueCuadraEnabled } } }) },
  } as any
}

const SESION = { id: 's1', cashRegisterId: null, openedAt: new Date('2026-12-08T14:00:00Z'), shiftId: 't1' }

describe('desgloseAlFirmar', () => {
  it('🔴 B8: separa gaveta, máquina y otros; el efectivo «llegó después» y la máquina no entran a la gaveta', async () => {
    const x = db(SESION)
    const foto = await calcularFotoDelDesglose(x, 'v1', 's1', CIERRE)
    expect(foto).toEqual({
      version: 1,
      firmadoEn: CIERRE.toISOString(),
      metodos: [
        { method: 'CASH', destino: 'GAVETA', total: 320, tips: 20 },
        { method: 'CASH', destino: 'MAQUINA', total: 150, tips: 0 },
        { method: 'CARD', destino: 'OTRO', total: 550.5, tips: 50 },
      ],
    })
    const sqls = x.$queryRaw.mock.calls.map((c: any[]) => comoSql(c))
    const gaveta = sqls.find((q: any) => q.sql.includes('FROM "CashDrawerEvent" e'))!
    expect(gaveta.sql).toContain('"posteriorAlCierre" = false')
    expect(gaveta.sql).toContain('"cashMachineRef" IS NULL')
    const maquina = sqls.find((q: any) => q.sql.includes('"cashMachineRef" IS NOT NULL'))!
    expect(maquina.values).toContain('t1')
    const otros = sqls.find((q: any) => !q.sql.includes('CashDrawerEvent') && !q.sql.includes('IS NOT NULL'))!
    // tenderCountsAsCash es nullable: `NOT (…)` daría NULL y dejaría fuera las tarjetas.
    expect(otros.sql).toContain(') IS NOT TRUE')
    expect(otros.sql).not.toMatch(/AND NOT \(/)
    expect(otros.sql).toContain(`p.status = 'COMPLETED'`)
  })

  it('sin turno ligado, la máquina se toma de la ventana y la caja de la sesión', async () => {
    const x = db({ ...SESION, shiftId: null })
    await calcularFotoDelDesglose(x, 'v1', 's1', CIERRE)
    const maquina = x.$queryRaw.mock.calls.map((c: any[]) => comoSql(c)).find((q: any) => q.sql.includes('IS NOT NULL'))!
    expect(maquina.sql).toContain('"cashRegisterId" IS NULL')
    expect(maquina.sql).toContain('"createdAt" >=')
  })

  it('🔴 sólo se escribe si falta: la reparación de la pareja no reescribe la foto de quien firmó', async () => {
    const x = db(SESION)
    await guardarFotoDelDesglose(x, 'v1', 's1', CIERRE)
    const update = comoSql(x.$executeRaw.mock.calls[0])
    expect(update.sql).toContain('"desgloseAlFirmar" IS NULL')
    expect(update.values).toEqual(expect.arrayContaining(['s1', 'v1']))
  })

  it('sesión que no existe en ese negocio: no escribe nada', async () => {
    const x = db(null)
    await guardarFotoDelDesglose(x, 'v1', 'otra', CIERRE)
    expect(x.$executeRaw).not.toHaveBeenCalled()
  })

  it('se lee en la forma de siempre (método, total, propina) sumando destinos; sin foto o con otra forma → null (consulta de hoy)', () => {
    const foto: FotoDelDesglose = {
      version: 1,
      firmadoEn: CIERRE.toISOString(),
      metodos: [
        { method: 'CASH', destino: 'GAVETA', total: 320, tips: 20 },
        { method: 'CASH', destino: 'MAQUINA', total: 150, tips: 0 },
        { method: 'CARD', destino: 'OTRO', total: 550.5, tips: 50 },
      ],
    }
    expect(desgloseDeLaFoto(foto)).toEqual([
      { method: 'CARD', total: 550.5, tips: 50 },
      { method: 'CASH', total: 470, tips: 20 },
    ])
    expect(leerFotoDelDesglose(foto as any)).toEqual(foto)
    expect(leerFotoDelDesglose(null)).toBeNull()
    expect(leerFotoDelDesglose({ algo: 1 } as any)).toBeNull()
  })

  describe('hz:80ad6cb1:D1 · corte que cuadra con el banco', () => {
    it('apagado al firmar: la foto queda IGUAL que antes (sin porOrigen)', async () => {
      const x = db(SESION, false)
      await guardarFotoDelDesglose(x, 'v1', 's1', CIERRE)
      const update = comoSql(x.$executeRaw.mock.calls[0])
      const guardada = JSON.parse(update.values.find((v: unknown) => typeof v === 'string' && v.startsWith('{')) as string)
      expect(guardada.porOrigen).toBeUndefined()
      expect(x.cashDrawerSession.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({ venue: { select: { settings: { select: { corteQueCuadraEnabled: true } } } } }),
        }),
      )
      // 🔴 r6 #5: apagado, la consulta es la de antes de D1 tal cual: por método, sin uniones ni columnas de más.
      for (const call of x.$queryRaw.mock.calls) {
        const sql = comoSql(call).sql
        expect(sql).toContain('GROUP BY p.method')
        expect(sql).not.toContain('LEFT JOIN')
        expect(sql).not.toContain('"merchantAccountId"')
      }
    })

    it('prendido al firmar: la foto guarda porOrigen de las MISMAS filas que metodos', async () => {
      const x = db(SESION, true)
      x.$queryRaw.mockImplementation(async () => [
        { destino: 'GAVETA', method: 'CASH', type: 'REGULAR', fundsFlow: 'CASH_DRAWER', monto: d('300'), tips: d('20') },
        { destino: 'MAQUINA', method: 'CASH', fundsFlow: 'EXTERNAL_RECORDED', monto: d('150'), tips: d('0') },
        {
          destino: 'OTRO',
          method: 'CREDIT_CARD',
          type: 'FAST',
          fundsFlow: null,
          merchantAccountId: 'm1',
          monto: d('457'),
          tips: d('45.70'),
        },
        { destino: 'OTRO', method: 'CREDIT_CARD', type: 'REGULAR', fundsFlow: 'EXTERNAL_RECORDED', monto: d('457'), tips: d('0') },
        {
          destino: 'OTRO',
          method: 'OTHER',
          type: 'REGULAR',
          fundsFlow: 'EXTERNAL_RECORDED',
          tenderTypeName: 'Uber Eats',
          monto: d('253'),
          tips: d('0'),
        },
      ])
      await guardarFotoDelDesglose(x, 'v1', 's1', CIERRE)
      const update = comoSql(x.$executeRaw.mock.calls[0])
      const guardada = JSON.parse(update.values.find((v: unknown) => typeof v === 'string' && v.startsWith('{')) as string)
      expect(guardada.metodos).toEqual([
        { method: 'CASH', destino: 'GAVETA', total: 320, tips: 20 },
        { method: 'CASH', destino: 'MAQUINA', total: 150, tips: 0 },
        { method: 'CREDIT_CARD', destino: 'OTRO', total: 959.7, tips: 45.7 },
        { method: 'OTHER', destino: 'OTRO', total: 253, tips: 0 },
      ])
      expect(guardada.porOrigen).toEqual([
        { seccion: 'EFECTIVO', etiqueta: 'Efectivo', method: 'CASH', total: 470, tips: 20 },
        { seccion: 'AVOQADO', etiqueta: 'Tarjeta de crédito', method: 'CREDIT_CARD', total: 502.7, tips: 45.7 },
        { seccion: 'OTRAS', etiqueta: 'Tarjeta de crédito', method: 'CREDIT_CARD', total: 457, tips: 0 },
        { seccion: 'OTRAS', etiqueta: 'Uber Eats', method: 'OTHER', total: 253, tips: 0 },
      ])
      // 🔴 r8 #4: las tres partes en UNA sentencia (una sola foto: un tipo renombrado al firmar sale con un solo nombre).
      expect(x.$queryRaw).toHaveBeenCalledTimes(1)
      const sql = comoSql(x.$queryRaw.mock.calls[0]).sql
      expect(sql).toContain('UNION ALL')
      expect(sql.match(/'(GAVETA|MAQUINA|OTRO)'::text AS destino/g)).toHaveLength(3)
      // Las uniones (tipo de pago y cobro original de la devolución) son por llave y con la misma sucursal.
      expect(sql).toContain(`o.id = p."processorData" ->> 'originalPaymentId' AND o."venueId" = p."venueId"`)
      expect(sql).toContain(`tt.id = p."tenderTypeId" AND tt."venueId" = p."venueId"`)
    })

    it('🔴 r6 #2 y #8: la devolución toma del original la evidencia en línea y si era de prueba', async () => {
      const x = db(SESION, true)
      x.$queryRaw.mockImplementation(async () =>
        [
          { method: 'CREDIT_CARD', type: 'REGULAR', ecommerceMerchantId: 'e1', monto: d('100'), tips: d('0') },
          {
            method: 'CREDIT_CARD',
            type: 'REFUND',
            oMethod: 'CREDIT_CARD',
            oType: 'REGULAR',
            oEcommerceMerchantId: 'e1',
            monto: d('-40'),
            tips: d('0'),
          },
          { method: 'CREDIT_CARD', type: 'TEST', monto: d('50'), tips: d('0') },
          { method: 'CREDIT_CARD', type: 'REFUND', oMethod: 'CREDIT_CARD', oType: 'TEST', monto: d('-50'), tips: d('0') },
        ].map(f => ({ ...f, destino: 'OTRO' })),
      )
      const foto = await calcularFotoDelDesglose(x, 'v1', 's1', CIERRE)
      expect(foto?.porOrigen).toEqual([
        { seccion: 'AVOQADO', etiqueta: 'Tarjeta de crédito', method: 'CREDIT_CARD', total: 60, tips: 0 },
        { seccion: 'OTRAS', etiqueta: 'Pago de prueba', method: 'CREDIT_CARD', total: 0, tips: 0 },
      ])
      const sql = comoSql(x.$queryRaw.mock.calls[0]).sql
      expect(sql).toContain('o.type::text AS "oType"')
      expect(sql).toContain('o."ecommerceMerchantId" AS "oEcommerceMerchantId"')
    })

    it('P1 r7 #7 y r8 #1: el tope es de las TRES partes juntas, como en vivo: 1 de efectivo + 200 de otras = la foto sale como hoy', async () => {
      const x = db(SESION, true)
      x.$queryRaw.mockImplementation(async (...call: any[]) => {
        const sql = comoSql(call).sql
        if (sql.includes('UNION ALL'))
          return [
            { destino: 'GAVETA', method: 'CASH', monto: d('100'), tips: d('10') },
            ...Array.from({ length: 200 }, (_, i) => ({
              destino: 'OTRO',
              method: 'OTHER',
              fundsFlow: 'EXTERNAL_RECORDED',
              externalSource: `P${i}`,
              monto: d('1'),
              tips: d('0'),
            })),
          ]
        if (sql.includes('FROM "CashDrawerEvent" e')) return [{ method: 'CASH', monto: d('100'), tips: d('10') }]
        if (sql.includes('"cashMachineRef" IS NOT NULL')) return []
        return [{ method: 'OTHER', monto: d('200'), tips: d('0') }]
      })
      const foto = await calcularFotoDelDesglose(x, 'v1', 's1', CIERRE)
      expect(foto?.porOrigen).toBeUndefined()
      expect(foto?.metodos).toEqual([
        { method: 'CASH', destino: 'GAVETA', total: 110, tips: 10 },
        { method: 'OTHER', destino: 'OTRO', total: 200, tips: 0 },
      ])
      const detalle = comoSql(x.$queryRaw.mock.calls[0])
      expect(detalle.sql).toMatch(/\) partes LIMIT \?\s*$/)
      expect(detalle.values).toContain(201)
    })

    it('el panel y el MCP leen la foto SIN porOrigen; el POS la lee con él', () => {
      const porOrigen = [{ seccion: 'AVOQADO', etiqueta: 'Tarjeta de crédito', method: 'CREDIT_CARD', total: 10, tips: 0 }]
      const guardada = { version: 1, firmadoEn: CIERRE.toISOString(), metodos: [], porOrigen }
      expect(leerFotoDelDesglose(guardada as any)).toEqual({ version: 1, firmadoEn: CIERRE.toISOString(), metodos: [] })
      expect(leerFotoConPorOrigen(guardada as any)?.porOrigen).toEqual(porOrigen)
    })

    it('un porOrigen ilegible se ignora: la foto se sigue leyendo como antes', () => {
      const guardada = { version: 1, firmadoEn: CIERRE.toISOString(), metodos: [], porOrigen: [{ seccion: 'AVOQADO', total: 'x' }] }
      expect(leerFotoConPorOrigen(guardada as any)).toEqual({ version: 1, firmadoEn: CIERRE.toISOString(), metodos: [] })
    })
  })
})
