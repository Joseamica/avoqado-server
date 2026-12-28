/**
 * Varias cajas (hz:de3ca3e4:D1, D-M4): el pago guarda la caja en que se HIZO. Precedencia de `cajaDelCobro`, hora segura
 * `horaDelCobro`, el middleware que lee el cuerpo y la extensión que lo escribe en el `payment.create`.
 */
import type { TerminalType } from '@prisma/client'
import { runWithContext, getContext, type ExecutionContext } from '@/observability/executionContext'
import { VERSION_MINIMA_VARIAS_CAJAS } from '@/services/shared/cajaDelAparato'
import {
  cajaDelCobro,
  cajaDelCobroDelCuerpo,
  horaDelCobro,
  marcarCobroDeLaPeticion,
  prepararCajaDelCobro,
  VERSION_TPV_MARCA_SU_COLA,
} from '@/services/shared/cajaDelCobro'
import { conCobroPreparado } from '@/utils/aparatoDelPos'

const V = 'venue-1'
const OTRA = 'venue-2'
const BARRA = 'c-barra'
const ARCHIVADA = 'c-vieja'
const AJENA = 'c-ajena'

type Fila = Record<string, any>
// La base falsa sólo tiene `findFirst`; el tipo completo de Prisma no aporta nada aquí.
function dbFalsa(extra: { terminales?: Fila[] } = {}): any {
  const tabla = (filas: Fila[]) => ({
    findFirst: jest.fn(async ({ where }: { where: Fila }) => filas.find(f => Object.entries(where).every(([k, v]) => f[k] === v)) ?? null),
  })
  return {
    cashDrawerSession: tabla([
      { id: 's-barra', venueId: V, cashRegisterId: BARRA },
      { id: 's-principal', venueId: V, cashRegisterId: null },
      { id: 's-ajena', venueId: OTRA, cashRegisterId: AJENA },
    ]),
    shift: tabla([
      { id: 't-barra', venueId: V, cashRegisterId: BARRA },
      { id: 't-ajeno', venueId: OTRA, cashRegisterId: AJENA },
    ]),
    cashRegister: tabla([
      { id: BARRA, venueId: V, archivedAt: null },
      { id: ARCHIVADA, venueId: V, archivedAt: new Date('2026-12-01') },
      { id: AJENA, venueId: OTRA, archivedAt: null },
    ]),
    payment: tabla([
      { id: 'p-barra', venueId: V, cashRegisterId: BARRA, sinCaja: false },
      { id: 'p-ninguna', venueId: V, cashRegisterId: null, sinCaja: true },
      { id: 'p-ajeno', venueId: OTRA, cashRegisterId: AJENA, sinCaja: false },
    ]),
    terminal: tabla(extra.terminales ?? []),
  }
}

const ctx = (extra: Partial<ExecutionContext> = {}): ExecutionContext => ({
  correlationId: 'c1',
  source: 'http',
  entrypoint: 'POST /prueba',
  ...extra,
})

const MIN = 300
const conMinima = (tipo: TerminalType, n: number | null) => {
  const antes = VERSION_MINIMA_VARIAS_CAJAS[tipo]
  VERSION_MINIMA_VARIAS_CAJAS[tipo] = n
  return () => {
    VERSION_MINIMA_VARIAS_CAJAS[tipo] = antes
  }
}

/** Una tablet del POS cuya ficha dice `ficha` y que manda la versión `version`. */
const tablet = (ficha: { cashRegisterId?: string | null; sinCaja?: boolean }, tipo: TerminalType = 'POS_ANDROID') => ({
  terminales: [
    { venueId: V, deviceUid: 'pos-1', type: tipo, cashRegisterId: ficha.cashRegisterId ?? null, sinCaja: !!ficha.sinCaja, systemInfo: {} },
  ],
})
const enLaTablet = (version: number | null, extra: Partial<ExecutionContext> = {}) =>
  ctx({ aparatoDelPos: 'pos-1', cliente: version == null ? undefined : { versionCode: version }, ...extra })

const PRINCIPAL = { tipo: 'PRINCIPAL' }
const NINGUNA = { tipo: 'NINGUNA' }
const EXTRA = (id: string) => ({ tipo: 'EXTRA', id })

describe('cajaDelCobro · precedencia (D-M4)', () => {
  let restaurar: () => void
  beforeEach(() => {
    restaurar = conMinima('POS_ANDROID', MIN)
  })
  afterEach(() => restaurar())

  it('la sesión capturada de «Barra» gana al cuerpo «PRINCIPAL»', async () => {
    const db = dbFalsa(tablet({}))
    const caja = await runWithContext(enLaTablet(MIN), () =>
      cajaDelCobro(db, V, { sesionCapturadaId: 's-barra', cajaDelCobro: 'PRINCIPAL', deLaCola: true }),
    )
    expect(caja).toEqual(EXTRA(BARRA))
  })

  it('sin sesión, el turno capturado de Barra gana aunque el aparato ya esté en la principal (vc-r1 #9)', async () => {
    const db = dbFalsa(tablet({}))
    const caja = await runWithContext(enLaTablet(MIN), () => cajaDelCobro(db, V, { turnoCapturadoId: 't-barra', deLaCola: true }))
    expect(caja).toEqual(EXTRA(BARRA))
  })

  it('sin sesión, el cuerpo «c-barra» gana aunque el aparato ya esté en la principal', async () => {
    const db = dbFalsa(tablet({}))
    const caja = await runWithContext(enLaTablet(MIN), () => cajaDelCobro(db, V, { cajaDelCobro: BARRA, deLaCola: true }))
    expect(caja).toEqual(EXTRA(BARRA))
  })

  it('un id de OTRA sucursal en el cuerpo → PRINCIPAL', async () => {
    const db = dbFalsa(tablet({}))
    expect(await runWithContext(enLaTablet(MIN), () => cajaDelCobro(db, V, { cajaDelCobro: AJENA, deLaCola: false }))).toEqual(PRINCIPAL)
  })

  it('un id de una caja ARCHIVADA de la sucursal se respeta (vc-r1 #7)', async () => {
    const db = dbFalsa(tablet({}))
    expect(await runWithContext(enLaTablet(MIN), () => cajaDelCobro(db, V, { cajaDelCobro: ARCHIVADA, deLaCola: true }))).toEqual(
      EXTRA(ARCHIVADA),
    )
  })

  it('cuerpo «NINGUNA» → NINGUNA', async () => {
    const db = dbFalsa(tablet({}))
    expect(await runWithContext(enLaTablet(MIN), () => cajaDelCobro(db, V, { cajaDelCobro: 'NINGUNA', deLaCola: false }))).toEqual(NINGUNA)
  })

  it('sin cuerpo, app vieja con ficha «Barra» → PRINCIPAL', async () => {
    const db = dbFalsa(tablet({ cashRegisterId: BARRA }))
    expect(await runWithContext(enLaTablet(MIN - 1), () => cajaDelCobro(db, V, { deLaCola: false }))).toEqual(PRINCIPAL)
  })

  it('sin cuerpo, app nueva en vivo con ficha «Barra» → la caja efectiva del aparato', async () => {
    const db = dbFalsa(tablet({ cashRegisterId: BARRA }))
    expect(await runWithContext(enLaTablet(MIN), () => cajaDelCobro(db, V, { deLaCola: false }))).toEqual(EXTRA(BARRA))
  })

  it('sin aparato (DASHBOARD), un pago manual → PRINCIPAL', async () => {
    const db = dbFalsa()
    expect(await runWithContext(ctx(), () => cajaDelCobro(db, V, { deLaCola: false }))).toEqual(PRINCIPAL)
    expect(await cajaDelCobro(db, V, { deLaCola: false })).toEqual(PRINCIPAL)
  })

  it('sin aparato, el reembolso de un pago de Barra → EXTRA Barra (vc-r1 #13); de uno en «Ninguna» → NINGUNA', async () => {
    const db = dbFalsa()
    expect(await runWithContext(ctx(), () => cajaDelCobro(db, V, { pagoOriginalId: 'p-barra', deLaCola: false }))).toEqual(EXTRA(BARRA))
    expect(await runWithContext(ctx(), () => cajaDelCobro(db, V, { pagoOriginalId: 'p-ninguna', deLaCola: false }))).toEqual(NINGUNA)
  })

  it('con aparato, el reembolso sale de la caja del aparato que reembolsa, no de la del pago original', async () => {
    const db = dbFalsa(tablet({}))
    expect(await runWithContext(enLaTablet(MIN), () => cajaDelCobro(db, V, { pagoOriginalId: 'p-barra', deLaCola: false }))).toEqual(
      PRINCIPAL,
    )
  })

  describe('cola vieja = principal (vc-r2 #6)', () => {
    it.each([
      ['«Ninguna»', { sinCaja: true }],
      ['«Barra»', { cashRegisterId: BARRA }],
    ])('de la cola SIN cajaDelCobro y sin sesión, app nueva con ficha %s → PRINCIPAL', async (_n, ficha) => {
      const db = dbFalsa(tablet(ficha))
      expect(await runWithContext(enLaTablet(MIN), () => cajaDelCobro(db, V, { deLaCola: true }))).toEqual(PRINCIPAL)
    })

    it('el mismo cobro EN VIVO → la caja efectiva del aparato', async () => {
      expect(await runWithContext(enLaTablet(MIN), () => cajaDelCobro(dbFalsa(tablet({ sinCaja: true })), V, { deLaCola: false }))).toEqual(
        NINGUNA,
      )
      expect(
        await runWithContext(enLaTablet(MIN), () => cajaDelCobro(dbFalsa(tablet({ cashRegisterId: BARRA })), V, { deLaCola: false })),
      ).toEqual(EXTRA(BARRA))
    })
  })

  describe('ningún pago guarda una caja de OTRA sucursal', () => {
    it('una sesión o un turno de otra sucursal no cuentan', async () => {
      const db = dbFalsa(tablet({}))
      await runWithContext(enLaTablet(MIN), async () => {
        expect(await cajaDelCobro(db, V, { sesionCapturadaId: 's-ajena', deLaCola: true })).toEqual(PRINCIPAL)
        expect(await cajaDelCobro(db, V, { turnoCapturadoId: 't-ajeno', deLaCola: true })).toEqual(PRINCIPAL)
      })
    })

    it('el reembolso de un pago de otra sucursal no copia su caja', async () => {
      expect(await runWithContext(ctx(), () => cajaDelCobro(dbFalsa(), V, { pagoOriginalId: 'p-ajeno', deLaCola: false }))).toEqual(
        PRINCIPAL,
      )
    })

    it('aunque la sesión, el turno, la ficha o el pago original de la sucursal apunten a una caja ajena (nada en la base lo impide)', async () => {
      const db = dbFalsa({
        terminales: [{ venueId: V, deviceUid: 'pos-1', type: 'POS_ANDROID', cashRegisterId: AJENA, sinCaja: false, systemInfo: {} }],
      })
      ;(db.cashDrawerSession.findFirst as jest.Mock).mockResolvedValueOnce({ cashRegisterId: AJENA })
      ;(db.shift.findFirst as jest.Mock).mockResolvedValueOnce({ cashRegisterId: AJENA })
      ;(db.payment.findFirst as jest.Mock).mockResolvedValueOnce({ cashRegisterId: AJENA, sinCaja: false })
      await runWithContext(enLaTablet(MIN), async () => {
        expect(await cajaDelCobro(db, V, { sesionCapturadaId: 's-x', deLaCola: true })).toEqual(PRINCIPAL)
        expect(await cajaDelCobro(db, V, { turnoCapturadoId: 't-x', deLaCola: true })).toEqual(PRINCIPAL)
        expect(await cajaDelCobro(db, V, { deLaCola: false })).toEqual(PRINCIPAL)
      })
      expect(await runWithContext(ctx(), () => cajaDelCobro(db, V, { pagoOriginalId: 'p-x', deLaCola: false }))).toEqual(PRINCIPAL)
    })
  })
})

describe('horaDelCobro (vc-r2 #1-#2)', () => {
  const llegada = new Date('2026-12-04T15:00:00Z')
  const aparato = new Date('2026-12-04T14:00:00Z')

  it('POS en vivo → la llegada (ANDROID y WINDOWS, cualquier versión)', () => {
    expect(horaDelCobro({ deLaCola: false, clientCreatedAt: null, tipo: 'POS_ANDROID', versionCode: 1, llegada })).toEqual(llegada)
    expect(horaDelCobro({ deLaCola: false, clientCreatedAt: null, tipo: 'POS_DESKTOP', versionCode: null, llegada })).toEqual(llegada)
  })
  it('POS de la cola con la hora aceptada → clientCreatedAt', () => {
    expect(horaDelCobro({ deLaCola: true, clientCreatedAt: aparato, tipo: 'POS_ANDROID', versionCode: 1, llegada })).toEqual(aparato)
  })
  // hz:4c6cc82a:D11: atrasado se corrige; adelantado no, que la apertura que guardó sin internet trae ese adelanto. El POS nunca (hz:ddb06eb6:D2).
  it.each([
    ['TPV_ANDROID', -60, '14:00'],
    ['TPV_ANDROID', 60, '15:00'],
    ['POS_ANDROID', -60, '13:00'],
  ] as const)('de la cola, %s con el reloj corrido %s min: las %s', (tipo, corrido, esperada) => {
    const [suReloj, alLlegar] = [aparato.getTime() + corrido * 60_000, new Date('2026-12-04T16:00:00Z')]
    const cobro = { deLaCola: true, clientCreatedAt: new Date(suReloj), tipo, versionCode: 1, llegada: alLlegar }
    const peticion = ctx({ llegadaAt: alLlegar.getTime(), relojDelAparato: alLlegar.getTime() + corrido * 60_000 })
    expect(runWithContext(peticion, () => horaDelCobro(cobro))).toEqual(new Date(`2026-12-04T${esperada}:00Z`))
  })
  it('POS de la cola con la hora descartada (más de 24 h) → null', () => {
    expect(horaDelCobro({ deLaCola: true, clientCreatedAt: null, tipo: 'POS_ANDROID', versionCode: 1, llegada })).toBeNull()
  })
  it('TPV en vivo o reenviada sin isOfflineReplay, sin versión que marque su cola → null', () => {
    expect(VERSION_TPV_MARCA_SU_COLA).toBeNull()
    expect(horaDelCobro({ deLaCola: false, clientCreatedAt: null, tipo: 'TPV_ANDROID', versionCode: 2100, llegada })).toBeNull()
  })
  it('iOS no marca su cola → null', () => {
    expect(horaDelCobro({ deLaCola: false, clientCreatedAt: null, tipo: 'POS_IOS', versionCode: 999, llegada })).toBeNull()
  })
  it('sin aparato (pago manual del DASHBOARD, record_manual_payment) → null', () => {
    expect(horaDelCobro({ deLaCola: false, clientCreatedAt: null, tipo: null, versionCode: null, llegada })).toBeNull()
  })
})

describe('prepararCajaDelCobro + la extensión', () => {
  let restaurar: () => void
  beforeEach(() => {
    restaurar = conMinima('POS_ANDROID', MIN)
  })
  afterEach(() => restaurar())
  const llegadaAt = Date.parse('2026-12-04T15:00:00Z')

  it('el reembolso hecho desde un aparato lleva hora, igual que una venta', async () => {
    const db = dbFalsa(tablet({}))
    const pago = await runWithContext(enLaTablet(MIN, { llegadaAt }), async () => {
      await prepararCajaDelCobro(db, V, { pagoOriginalId: 'p-barra', clientCreatedAt: null })
      return conCobroPreparado({ venueId: V, type: 'REFUND' })
    })
    expect(pago).toEqual({ venueId: V, type: 'REFUND', cashRegisterId: null, sinCaja: false, horaDelCobro: new Date(llegadaAt) })
  })

  it('el pago del DASHBOARD queda en la caja del original y sin hora', async () => {
    const pago = await runWithContext(ctx({ llegadaAt }), async () => {
      await prepararCajaDelCobro(dbFalsa(), V, { pagoOriginalId: 'p-barra', clientCreatedAt: null })
      return conCobroPreparado({ venueId: V })
    })
    expect(pago).toEqual({ venueId: V, cashRegisterId: BARRA, sinCaja: false, horaDelCobro: null })
  })

  it('lo preparado se usa UNA vez, sólo en un create de la misma sucursal; un valor explícito gana', async () => {
    await runWithContext(enLaTablet(MIN, { llegadaAt, cajaDelCobroPedida: 'NINGUNA' }), async () => {
      await prepararCajaDelCobro(dbFalsa(tablet({})), V, { clientCreatedAt: null })
      expect(conCobroPreparado({ venueId: OTRA })).toEqual({ venueId: OTRA })
      expect(conCobroPreparado({ venueId: V, sinCaja: false })).toMatchObject({ sinCaja: false, cashRegisterId: null })
      expect(conCobroPreparado({ venueId: V })).toEqual({ venueId: V })
    })
  })

  it('sin preparar, el create queda igual que hoy (principal, sin hora); fuera de una petición, también', () => {
    expect(runWithContext(ctx(), () => conCobroPreparado({ venueId: V }))).toEqual({ venueId: V })
    expect(conCobroPreparado({ venueId: V })).toEqual({ venueId: V })
  })

  it('marcar un cobro nuevo (otro intento del lote) borra lo pedido y lo preparado del anterior', async () => {
    await runWithContext(enLaTablet(MIN, { llegadaAt }), async () => {
      marcarCobroDeLaPeticion({ cajaDelCobro: BARRA, deLaCola: true, createdAtLocal: undefined })
      await prepararCajaDelCobro(dbFalsa(tablet({})), V, { clientCreatedAt: null })
      marcarCobroDeLaPeticion({ cajaDelCobro: null, deLaCola: true, createdAtLocal: undefined })
      expect(getContext()).toMatchObject({ cajaDelCobroPedida: undefined, deLaCola: true, cobroPreparado: undefined })
    })
  })

  it('cada intento estrena su toque: el que llega sin hora no hereda la del anterior (hz:nube0000:na45839e)', () => {
    runWithContext(ctx({ llegadaAt }), () => {
      const toque = (createdAtLocal: unknown) => {
        marcarCobroDeLaPeticion({ cajaDelCobro: null, deLaCola: true, createdAtLocal })
        return getContext()?.toque
      }
      expect(toque(llegadaAt - 60_000)?.hora).toEqual(new Date(llegadaAt - 60_000))
      expect(toque(undefined)?.hora).toBeNull()
    })
  })
})

describe('cajaDelCobroDelCuerpo (middleware de /pay, /fast, «Cambio» y tarjetas de regalo)', () => {
  const correr = (body: unknown, extra: Partial<ExecutionContext> = {}) =>
    runWithContext(ctx(extra), () => {
      const next = jest.fn()
      cajaDelCobroDelCuerpo({ body } as any, {} as any, next)
      return { next, c: getContext() }
    })

  it('un id que no es cuid → 400 en español', () => {
    const { next } = correr({ cajaDelCobro: 'barra 1' })
    expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 400 })
    expect(next.mock.calls[0][0].message).toMatch(/cajaDelCobro/)
  })

  it.each(['PRINCIPAL', 'NINGUNA', 'ckq8z1x9a0000abcd1234efgh'])('acepta %s y lo deja en el contexto', v => {
    const { next, c } = correr({ cajaDelCobro: v, isOfflineReplay: true })
    expect(next).toHaveBeenCalledWith()
    expect(c).toMatchObject({ cajaDelCobroPedida: v, deLaCola: true })
  })

  it('sin campo: en vivo y sin caja pedida (sólo el `true` literal es de la cola)', () => {
    const { next, c } = correr({ isOfflineReplay: 'true' })
    expect(next).toHaveBeenCalledWith()
    expect(c).toMatchObject({ cajaDelCobroPedida: undefined, deLaCola: false })
  })

  it('deja la hora en que se cobró en el aparato (hz:nube0000:na45839e)', () => {
    const cobrada = Date.now() - 60_000
    expect(correr({ createdAtLocal: cobrada }).c?.toque?.hora).toEqual(new Date(cobrada))
  })

  it('una tarjeta que la terminal registra tarde no manda esa hora: es la llegada menos su edad. Si vienen las dos, gana la hora', () => {
    const llegadaAt = Date.parse('2026-12-22T15:00:00Z')
    const hora = (cuerpo: object) => correr({ edadDelIntentoMs: 40 * 60_000, ...cuerpo }, { llegadaAt }).c?.toque?.hora
    expect(hora({})).toEqual(new Date('2026-12-22T14:20:00Z'))
    expect(hora({ createdAtLocal: Date.parse('2026-12-22T14:55:00Z') })).toEqual(new Date('2026-12-22T14:55:00Z'))
    expect(hora({ createdAtLocal: 'ayer' })).toEqual(new Date('2026-12-22T14:20:00Z'))
    expect(hora({ edadDelIntentoMs: 'cuarenta' })).toBeNull()
  })
})
