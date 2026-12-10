/**
 * 🔴 DINERO — Fase 2, Task 5h: UNA EDICIÓN DESDE EL DASHBOARD NO PUEDE DESHACER EL CIERRE.
 *
 * La Task 5 hizo que el esperado del turno saliera de la GAVETA (fondo + cada venta + cada
 * ingreso − cada retiro) en vez de `startingCash + ventas en efectivo`, que es ciega a los
 * retiros y al refondeo a media jornada. `updateShift` se quedó recalculando `cashDifference`
 * con la fórmula CIEGA, y lo hace en CADA edición — también cuando el dueño sólo corrige
 * `totalSales`, que es lo único que el dashboard manda hoy
 * (`avoqado-web-dashboard/src/pages/Shift/ShiftId.tsx:682`).
 *
 * ⇒ El turno que el cierre firmó en `0.00` volvía a firmarse en **−2,500.00**, y el dueño veía
 * un faltante de $2,500 que nadie tuvo, con su propia edición como autor.
 *
 * Dos mitades, las dos medidas contra la base local:
 *
 *  1. **El esperado.** Escenario del relevo de mostrador (el mismo sembrado en
 *     `shift.cierreUnificado.test.ts`): fondo 2,000 + cobros 1,800 ⇒ esperado viejo 3,800;
 *     la gaveta de la tarde dice 1,300 y el cajero contó 1,300. Ciega: −2,500. Buena: 0.00.
 *
 *  2. **El conteo.** `updateShift` tomaba `endingCash` como si fuera el conteo, y NO lo es: en
 *     un cierre legacy vale `startingCash + lo declarado`, así que el fondo se cuenta DOS veces
 *     y sale un sobrante fantasma del tamaño del fondo. Medido: dos turnos en la base local
 *     (`corte E2E desktop`, Restaurante El Atole y Chilanguita) con `cashDifference` NULL que
 *     al editarlos recibían **+500.00** — exactamente su fondo. El conteo es `cashDeclared`.
 */

import { prismaMock } from '../../../__helpers__/setup'
import { updateShift } from '@/services/dashboard/shift.dashboard.service'
import { logAction } from '@/services/dashboard/activity-log.service'

const VENUE = 'venue-1'
const TURNO = 'turno-1'
const CAJA = 'caja-1'
const AUTOR = 'staff-dueno'

const INICIO = new Date('2026-09-03T14:00:00.000Z')
const FIN = new Date('2026-09-04T02:00:00.000Z')
const CLAIMED_AT = new Date('2026-09-03T22:00:00.000Z')

/** El turno del relevo de mostrador, ya cerrado y firmado por el cierre con la gaveta. */
function turnoCerrado(over: Record<string, unknown> = {}) {
  return {
    id: TURNO,
    venueId: VENUE,
    staffId: 'staff-1',
    startTime: INICIO,
    endTime: FIN,
    updatedAt: FIN,
    status: 'CLOSED',
    startingCash: '2000.00',
    // Lo que el cierre firmó: contó 1,300 contra el esperado de la GAVETA (1,300) ⇒ cuadró.
    endingCash: '1300.00',
    cashDeclared: '1300.00',
    cashDifference: '0',
    totalCashPayments: '1800.00',
    totalCashTips: '0',
    totalSales: '1800.00',
    totalTips: '0',
    totalOrders: 10,
    ...over,
  }
}

/** La gaveta de la tarde: refondeada en $500 y con $800 de ventas ⇒ esperado 1,300. */
const GAVETA_DE_LA_TARDE = {
  id: CAJA,
  startingAmount: '500.00',
  events: [{ type: 'CASH_SALE', amount: '800.00' }],
}

// hz:de3ca3e4:D1 (plan v11 C): por default la gaveta está CERRADA SIN conteo (cierre automático): su esperado manda, pero no hay un
// corte firmado que proteger. La gaveta FIRMADA (cerrada con conteo) se prueba aparte, al final: ahí el editor no reescribe nada.
const DATOS_DE_SESION = {
  status: 'CLOSED',
  deviceName: null,
  openedByName: 'Cajero',
  closedByName: 'Cajero',
  openedAt: INICIO,
  closedAt: FIN,
  actualAmount: null as string | null,
  overShort: null as string | null,
}

/** Lo que `prisma.shift.update` acabó escribiendo, para poder afirmar sobre el dinero. */
let escrito: any

/** El dueño editando, con permiso para ver el esperado (MANAGER+ lo trae por default). */
const DUENO = { performedBy: AUTOR, puedeVerEsperado: true }

function mundo(
  opciones: {
    turno?: Record<string, unknown>
    gaveta?: any | null
    gavetaTrasScans?: any | null
    porVentana?: any | null
    hidratacionPerdida?: boolean
    cajaLigadaParaGuarda?: boolean
  } = {},
) {
  const turno = turnoCerrado(opciones.turno)
  escrito = undefined
  // Máquina de efectivo (A5): el efectivo del turno agrupado por cómo entró. Por default ningún cobro: nada que restar.
  prismaMock.payment.groupBy.mockResolvedValue([])
  prismaMock.shift.findFirst.mockResolvedValue(turno)
  prismaMock.shift.updateMany.mockImplementation(async (args: any) => {
    escrito = args.data
    Object.assign(turno, args.data)
    return { count: 1 }
  })
  prismaMock.shift.update.mockImplementation(async (args: any) => {
    escrito = args.data
    return { ...turno, ...args.data, staff: null, venue: { id: VENUE, name: 'Testarudo Cafe' } }
  })
  // Dos caminos distintos: la gaveta LIGADA por `CashDrawerSession.shiftId` (columna de esta
  // fase, con `shiftId` en el `where`) y el respaldo por VENTANA de tiempo, que es el único
  // que corre hoy en producción porque allá ninguna gaveta está ligada todavía.
  const gavetaSolicitada = opciones.gaveta === undefined ? GAVETA_DE_LA_TARDE : opciones.gaveta
  const ligada = gavetaSolicitada == null ? null : { ...DATOS_DE_SESION, ...gavetaSolicitada }
  const ligadaTrasScans = opciones.gavetaTrasScans == null ? null : { ...DATOS_DE_SESION, ...opciones.gavetaTrasScans }
  let consultasExactas = 0
  const porVentana = opciones.porVentana ?? null
  prismaMock.cashDrawerSession.findFirst.mockImplementation(async (args: any) => {
    if (args?.where?.id !== undefined) {
      if (opciones.hidratacionPerdida) return null
      return args.where.id === porVentana?.id ? porVentana : null
    }
    // La guarda de «Corregir conteo» (sólo `select: { id }`) no es la resolución del esperado: estas pruebas modelan la gaveta
    // que se resuelve por liga/ventana, y la puerta cerrada se prueba aparte (más abajo).
    if (args?.select?.id === true && args?.where?.shiftId !== undefined) return opciones.cajaLigadaParaGuarda ? { id: CAJA } : null
    if (args?.where?.shiftId !== undefined) {
      consultasExactas += 1
      return consultasExactas === 1 ? ligada : (ligadaTrasScans ?? ligada)
    }
    return porVentana
  })
  prismaMock.cashDrawerSession.findMany.mockImplementation(async () => (porVentana ? [{ id: porVentana.id }] : []))
  return turno
}

/** Las consultas que se hicieron por VENTANA de tiempo (el respaldo), no por liga. */
function consultasPorVentana() {
  return prismaMock.cashDrawerSession.findMany.mock.calls.map((c: any[]) => c[0]?.where ?? {})
}

beforeEach(() => {
  mundo()
})

// ============================================================================
// EL ESPERADO
// ============================================================================

describe('el esperado de una edición sale de la GAVETA, igual que el del cierre', () => {
  it('🔴 corregir `totalSales` NO reescribe el 0.00 del cierre como −2,500.00', async () => {
    await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)

    // Con la fórmula ciega: 1300 − (2000 + 1800) = −2500.
    expect(escrito.cashDifference).toBe(0)
  })

  it('un faltante REAL sigue saliendo como faltante contra el esperado de la gaveta', async () => {
    mundo({ turno: { cashDeclared: '1250.00', endingCash: '1250.00', cashDifference: '-50' } })

    await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)

    expect(escrito.cashDifference).toBe(-50)
  })

  it('🔴 un esperado de CERO es un esperado, no la ausencia de uno', async () => {
    // La gaveta se vació entera (fondo 0, sin eventos). Con una comprobación por verdad/falsedad
    // en vez de `!= null`, el 0 se lee como "no hay gaveta" y vuelve a mandar la fórmula ciega:
    // saldría 1300 − 3800 = −2500 en vez del sobrante real de +1,300.
    mundo({ gaveta: { id: CAJA, startingAmount: '0.00', events: [] } })

    await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)

    expect(escrito.cashDifference).toBe(1300)
  })

  it('Rappi 2b: sin gaveta, lo cobrado por cuenta de Rappi en el turno entra al esperado (no aparece un sobrante falso)', async () => {
    mundo({ gaveta: null, turno: { cashDeclared: '3810.00', endingCash: '3810.00' } })
    const previa = prismaMock.payment.aggregate.getMockImplementation()
    prismaMock.payment.aggregate.mockImplementation(async (args: any) =>
      args?._sum?.thirdPartyCashAmount ? { _sum: { thirdPartyCashAmount: '10.00' } } : previa?.(args),
    )
    try {
      await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)
    } finally {
      prismaMock.payment.aggregate.mockImplementation(previa ?? (async () => undefined))
    }

    // 3810 − (2000 + 1800 + 10) = 0
    expect(escrito.cashDifference).toBe(0)
  })

  it('sin gaveta, la fórmula de siempre queda BYTE A BYTE (el venue sin módulo de caja)', async () => {
    mundo({ gaveta: null, turno: { cashDeclared: '3800.00', endingCash: '3800.00' } })

    await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)

    // 3800 − (2000 + 1800) = 0
    expect(escrito.cashDifference).toBe(0)
  })
})

// ============================================================================
// MÁQUINA DE EFECTIVO (fase 1a, A5): VENTA EN EFECTIVO QUE NO ESTÁ EN EL CAJÓN
// ============================================================================

describe('máquina de efectivo: la edición del corte espera sólo lo que está en el cajón', () => {
  /** Grupo de `payment.groupBy` por cómo entró el efectivo, como lo devuelve Prisma. */
  const grupo = (amount: string, fundsFlow: string | null, tipAmount = '0', cashRoundingAmount: string | null = null) => ({
    method: 'CASH',
    fundsFlow,
    tenderCountsAsCash: null,
    _sum: { amount, tipAmount, cashRoundingAmount },
  })

  // 🔴 Redondeo de efectivo (Task 4): el turno firmó ventas en efectivo EXACTAS (39.92) y en el cajón hay 40.00.
  it('🔴 redondeo: corregir el corte espera fondo + 40.00 (venta 39.92 + ajuste 0.08), sin sobrante falso', async () => {
    mundo({ gaveta: null, turno: { totalCashPayments: '39.92', totalSales: '39.92', cashDeclared: '2040.00', endingCash: '2040.00' } })
    prismaMock.payment.groupBy.mockResolvedValue([grupo('39.92', null, '0', '0.08')])

    await updateShift(VENUE, TURNO, { totalSales: 39.92 }, DUENO)

    expect(escrito.cashDifference).toBe(0)
    expect((logAction as jest.Mock).mock.calls.at(-1)![0].data.expectedCash).toBe('2040.00')
    expect(prismaMock.payment.groupBy.mock.calls.at(-1)![0]._sum).toMatchObject({ cashRoundingAmount: true })
  })

  it('🔴 $100 en el cajón + $150 de la máquina: espera fondo + 100, no + 250 (sin faltante falso de $150)', async () => {
    // El cierre firmó ventas en efectivo 250 (la de la máquina es venta) y el cajero contó fondo + 100.
    mundo({ gaveta: null, turno: { totalCashPayments: '250.00', totalSales: '250.00', cashDeclared: '2100.00', endingCash: '2100.00' } })
    prismaMock.payment.groupBy.mockResolvedValue([grupo('100.00', null), grupo('150.00', 'EXTERNAL_RECORDED')])

    await updateShift(VENUE, TURNO, { totalSales: 250 }, DUENO)

    // Con la fórmula vieja: 2100 − (2000 + 250) = −150.
    expect(escrito.cashDifference).toBe(0)
    const registro = (logAction as jest.Mock).mock.calls.at(-1)![0]
    expect(registro.data.expectedCash).toBe('2100.00')
    // Acotado al negocio y al turno, sólo lo cobrado.
    expect(prismaMock.payment.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ venueId: VENUE, shiftId: TURNO, status: 'COMPLETED' }) }),
    )
  })

  it('la propina cobrada por la máquina tampoco está en el cajón', async () => {
    mundo({
      gaveta: null,
      turno: { totalCashPayments: '250.00', totalCashTips: '15.00', cashDeclared: '2110.00', endingCash: '2110.00' },
    })
    prismaMock.payment.groupBy.mockResolvedValue([grupo('100.00', null, '10.00'), grupo('150.00', 'EXTERNAL_RECORDED', '5.00')])

    await updateShift(VENUE, TURNO, { totalSales: 250 }, DUENO)

    // fondo 2000 + venta 100 + propina 10 del cajón = 2110.
    expect(escrito.cashDifference).toBe(0)
  })

  it('🔴 regresión: reabrir y editar un corte firmado con cobros sin fundsFlow NO mueve su esperado', async () => {
    // Aunque los cobros de hoy no sumen lo firmado (uno se movió después), sin dinero fuera del cajón no se resta nada:
    // manda lo firmado, igual que antes.
    mundo({ gaveta: null, turno: { cashDeclared: '3800.00', endingCash: '3800.00' } })
    prismaMock.payment.groupBy.mockResolvedValue([grupo('1500.00', null)])

    await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)
    await updateShift(VENUE, TURNO, { totalSales: 1950 }, DUENO)

    expect(escrito.cashDifference).toBe(0)
    expect((logAction as jest.Mock).mock.calls.at(-1)![0].data.expectedCash).toBe('3800.00')
  })

  it('con gaveta manda la gaveta: ni siquiera se consulta el efectivo por cobro', async () => {
    await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)

    expect(prismaMock.payment.groupBy).not.toHaveBeenCalled()
  })
})

// ============================================================================
// LA DECISIÓN: QUÉ GANA CUANDO EL DUEÑO TECLEA
// ============================================================================

describe('qué gana cuando el número tecleado contradice a la gaveta', () => {
  it('🔴 un `startingCash` tecleado NO desplaza al esperado de la gaveta', async () => {
    // El esperado de la gaveta es un LIBRO (fondo + cada movimiento, cada uno con autor y hora);
    // `startingCash` es un escalar que no puede describir el día. Un escalar tecleado después no
    // manda sobre el libro: eso es exactamente el defecto que la Task 5 mató.
    await updateShift(VENUE, TURNO, { startingCash: 9999 }, DUENO)

    expect(escrito.startingCash).toBe(9999) // la columna SÍ se guarda…
    expect(escrito.cashDifference).toBe(0) // …pero no reescribe el descuadre
  })

  it('un `endingCash` tecleado persiste el mismo conteo y su descuadre', async () => {
    await updateShift(VENUE, TURNO, { endingCash: 1350 }, DUENO)

    expect(escrito).toMatchObject({ endingCash: 1350, cashDeclared: 1350, cashDifference: 50 })
  })

  it('una edición posterior deriva del conteo corregido que quedó persistido', async () => {
    const turno = mundo()

    await updateShift(VENUE, TURNO, { endingCash: 1350 }, DUENO)
    Object.assign(turno, escrito)

    await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)

    expect(escrito).toMatchObject({ totalSales: 1900, cashDifference: 50 })
  })

  it('un `endingCash` puesto en null borra el conteo y el descuadre anterior', async () => {
    await updateShift(VENUE, TURNO, { endingCash: null }, DUENO)

    expect(escrito).toMatchObject({ endingCash: null, cashDeclared: null, cashDifference: null })
  })

  it('un conteo explícito de cero se persiste y se calcula como un conteo real', async () => {
    await updateShift(VENUE, TURNO, { endingCash: 0 }, DUENO)

    expect(escrito).toMatchObject({ endingCash: 0, cashDeclared: 0, cashDifference: -1300 })
  })

  it('una edición sin `endingCash` no reescribe el conteo persistido', async () => {
    await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)

    expect(escrito).not.toHaveProperty('cashDeclared')
  })
})

// ============================================================================
// EL CONTEO
// ============================================================================

describe('el conteo es `cashDeclared`, nunca `endingCash`', () => {
  it('🔴 el corte legacy de Desktop deja de inventar un sobrante del tamaño del fondo', async () => {
    // Fila real de la base local: fondo 500, declarado 649, `endingCash` = 500 + 649 = 1149,
    // ventas en efectivo 149, y el cierre dejó `cashDifference` en NULL a propósito.
    // Tomando `endingCash` como conteo: 1149 − (500 + 149) = +500 — el fondo, contado dos veces.
    mundo({
      gaveta: null,
      turno: {
        startingCash: '500.00',
        endingCash: '1149.00',
        cashDeclared: '649.00',
        cashDifference: null,
        totalCashPayments: '149.00',
        totalCashTips: '0',
      },
    })

    await updateShift(VENUE, TURNO, { totalSales: 149 }, DUENO)

    // 649 − (500 + 149) = 0. Cuadró, que es la verdad.
    expect(escrito.cashDifference).toBe(0)
  })

  it('🔴 sin conteo NO se inventa un descuadre: el campo ni se toca', async () => {
    mundo({ gaveta: null, turno: { cashDeclared: null, endingCash: '1800.00', cashDifference: null } })

    await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)

    expect(escrito).not.toHaveProperty('cashDifference')
    expect(escrito.totalSales).toBe(1900)
  })
})

// ============================================================================
// LA GAVETA: CÓMO SE RESUELVE
// ============================================================================

describe('la gaveta se resuelve como la resuelve el cierre', () => {
  it('la ligada por `shiftId` manda, y se acota al venue', async () => {
    await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)

    expect(prismaMock.cashDrawerSession.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ shiftId: TURNO, venueId: VENUE }) }),
    )
  })

  it('🔴 la ventana con la que se busca es la GUARDADA, no la que se está editando', async () => {
    // Qué gaveta operó es un hecho histórico. Si la búsqueda usara el `endTime` del cuerpo,
    // corregir la hora de cierre podría cambiar la gaveta y con ella el descuadre firmado.
    //
    // 🔴 Sin gaveta ligada A PROPÓSITO: es el único camino que resuelve por FECHA, o sea el
    // único donde la fecha del cuerpo podría colarse. Con la ligada, esta prueba pasaría sin
    // ejercitar nada — y antes del arreglo pasaba justo así, porque no se consultaba ninguna
    // gaveta y comparar sobre cero llamadas siempre da verde.
    //
    // ⚠️ Desde el 4-sep-2026 (P1.1) esta prueba ya NO puede mandar `endTime` en el cuerpo: el
    // servicio lo rechaza antes de leer nada. La afirmación se conserva porque sigue siendo cierta
    // y sigue midiendo algo — que la ventana sale de la fila GUARDADA— y la imposibilidad de que
    // la fecha del cuerpo se cuele la fija la prueba de abajo, que es más fuerte que ésta.
    mundo({ gaveta: null })

    await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)

    const ventanas = consultasPorVentana()
    expect(ventanas.length).toBeGreaterThan(0)
    const texto = ventanas.map((w: any) => JSON.stringify(w)).join(' ')
    expect(texto).toContain('2026-09-04') // el `endTime` GUARDADO
  })

  it('🔴 y la fecha del cuerpo ya no puede colarse: `endTime` se rechaza antes de leer la gaveta', async () => {
    // El candado estructural del P1.1. No es la misma afirmación que la de arriba: aquélla dice
    // «se usa la guardada», ésta dice «la otra no existe».
    mundo({ gaveta: null })

    await expect(updateShift(VENUE, TURNO, { endTime: new Date('2026-09-10T02:00:00.000Z') } as any, DUENO)).rejects.toMatchObject({
      statusCode: 400,
    })

    expect(consultasPorVentana()).toHaveLength(0)
    expect(prismaMock.shift.updateMany).not.toHaveBeenCalled()
  })

  it('🔴 el respaldo por VENTANA también se acota al turno: no le arranca la gaveta a otro', async () => {
    // El espejo de `gavetaCerrable` (`turnoDeCaja.ts`), cuyo comentario lo dice con todas sus
    // letras. Y NO es un caso de borde: hoy en producción ninguna gaveta está ligada, así que
    // este respaldo es el ÚNICO camino que corre. Turno A 07:00–15:00 con su gaveta cerrando a
    // las 15:00 y la de relevo B abriendo 14:55: las dos caen dentro de la ventana, y
    // `openedAt desc` elige B — el descuadre de A se firmaría contra el libro de B.
    mundo({ gaveta: null })

    await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)

    const ventanas = consultasPorVentana()
    expect(ventanas.length).toBeGreaterThan(0)
    for (const donde of ventanas) {
      // Sólo una gaveta sin ligar entra a la heurística temporal. La ligada ya tuvo prioridad
      // absoluta en la consulta anterior.
      expect(donde).toEqual(expect.objectContaining({ venueId: VENUE, shiftId: null }))
    }
  })

  it('dos gavetas legacy plausibles dejan la autoridad DESCONOCIDA y la edición no toca cashDifference', async () => {
    mundo({
      gaveta: null,
      porVentana: {
        id: 'caja-a',
        status: 'CLOSED',
        startingAmount: '500.00',
        events: [{ type: 'CASH_SALE', amount: '800.00', createdAt: FIN }],
        actualAmount: '1300.00',
        overShort: '0.00',
        deviceName: null,
        openedByName: 'Cajero A',
        closedByName: 'Cajero A',
        openedAt: INICIO,
        closedAt: FIN,
      },
    })
    prismaMock.cashDrawerSession.findMany.mockResolvedValue([{ id: 'caja-a' }, { id: 'caja-b' }] as any)

    await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)

    expect(escrito).not.toHaveProperty('cashDifference')
    const registro = (logAction as jest.Mock).mock.calls.at(-1)![0]
    expect(registro.data.expectedSource).toBe('DESCONOCIDO')
    expect(registro.data).not.toHaveProperty('cashDrawerSessionId')
  })

  it('si la candidata cambia de liga entre selección e hidratación, no reescribe con la fórmula ciega', async () => {
    mundo({
      gaveta: null,
      hidratacionPerdida: true,
      porVentana: {
        id: 'caja-movida',
        status: 'CLOSED',
        startingAmount: '500.00',
        events: [{ type: 'CASH_SALE', amount: '800.00', createdAt: FIN }],
        actualAmount: '1300.00',
        overShort: '0.00',
        deviceName: null,
        openedByName: 'Cajero',
        closedByName: 'Cajero',
        openedAt: INICIO,
        closedAt: FIN,
      },
    })

    await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)

    expect(escrito).not.toHaveProperty('cashDifference')
    const registro = (logAction as jest.Mock).mock.calls.at(-1)![0]
    expect(registro.data.expectedSource).toBe('DESCONOCIDO')
  })

  it('si una legacy queda ligada al turno durante los scans, la revalidación exacta evita la fórmula ciega', async () => {
    mundo({
      gaveta: null,
      gavetaTrasScans: { ...GAVETA_DE_LA_TARDE, shiftId: TURNO },
    })

    await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)

    expect(escrito.cashDifference).toBe(0)
    const registro = (logAction as jest.Mock).mock.calls.at(-1)![0]
    expect(registro.data).toMatchObject({ expectedSource: 'CAJON', cashDrawerSessionId: CAJA })
  })

  it('🔴 si la gaveta no se puede leer, el descuadre NO se toca — pero la edición sí se guarda', async () => {
    mundo()
    prismaMock.cashDrawerSession.findFirst.mockRejectedValue(new Error('db down'))

    await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)

    expect(escrito).not.toHaveProperty('cashDifference')
    expect(escrito.totalSales).toBe(1900)
  })

  it('🔴 sin conteo ni siquiera se consulta la gaveta: no hay descuadre que calcular', async () => {
    // La mayoría de los turnos cerrados no tienen conteo. Resolver la gaveta ahí son hasta 3
    // consultas con una carga de eventos sin tope, sólo para llenar una línea de bitácora.
    mundo({ turno: { cashDeclared: null, endingCash: '1800.00', cashDifference: null } })

    await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)

    expect(prismaMock.cashDrawerSession.findFirst).not.toHaveBeenCalled()
    expect(escrito).not.toHaveProperty('cashDifference')
  })
})

// ============================================================================
// EL CONTEO CIEGO Y LOS DATOS SIN VALIDAR
// ============================================================================

describe('lo que entra por una ruta sin Zod ni permiso de ver el esperado', () => {
  it('🔴 sin `cash-drawer:view-expected` y la gaveta ABIERTA, el descuadre NO se toca', async () => {
    // Caer a la fórmula ciega aquí sería reintroducir el defecto justo para quien no puede ver
    // el número; escribirlo sería servir el esperado de una caja abierta por la puerta de atrás
    // (`PUT {"endingCash":0}` devuelve `cashDifference = −esperado`). No se toca, y punto.
    mundo({ gaveta: { ...GAVETA_DE_LA_TARDE, status: 'OPEN' } })

    await updateShift(VENUE, TURNO, { endingCash: 0 }, { performedBy: AUTOR, puedeVerEsperado: false })

    expect(escrito).not.toHaveProperty('cashDifference')
  })

  it('🔴 lo mismo por el camino de la VENTANA, que es el único que corre hoy en producción', async () => {
    // Aquí el esperado no lo esconde `updateShift` sino `resolveShiftCashDrawer`, que omite el
    // campo con la caja ABIERTA y sin permiso. Saber que HAY gaveta ya basta para no usar la
    // fórmula del turno: sería firmar con la autoridad equivocada.
    mundo({
      gaveta: null,
      porVentana: {
        id: 'caja-por-ventana',
        status: 'OPEN',
        startingAmount: '500.00',
        events: [{ type: 'CASH_SALE', amount: '800.00', createdAt: FIN }],
        actualAmount: null,
        overShort: null,
        deviceName: null,
        openedByName: 'Cajero',
        closedByName: null,
        openedAt: INICIO,
        closedAt: null,
      },
    })

    await updateShift(VENUE, TURNO, { endingCash: 0 }, { performedBy: AUTOR, puedeVerEsperado: false })

    expect(escrito).not.toHaveProperty('cashDifference')
    const registro = (logAction as jest.Mock).mock.calls.at(-1)![0]
    expect(registro.data.expectedSource).toBe('DESCONOCIDO')
  })

  it('con la gaveta ya CERRADA el resultado está firmado y se revela igual, sin permiso', async () => {
    mundo({ gaveta: { ...GAVETA_DE_LA_TARDE, status: 'CLOSED' } })

    await updateShift(VENUE, TURNO, { totalSales: 1900 }, { performedBy: AUTOR, puedeVerEsperado: false })

    expect(escrito.cashDifference).toBe(0)
  })

  it('🔴 un `startingCash` que llega como TEXTO no puede tumbar la bitácora DESPUÉS de guardar', async () => {
    // La ruta no lleva `validateRequest`: Prisma acepta el string y lo vuelve Decimal, pero en JS
    // `"500" + 1800` es `"5001800"` y un `.toFixed` sobre eso revienta — con el `update` YA
    // commiteado y sin fila de auditoría. El cliente vería un 500 por una edición que sí se guardó.
    mundo({ gaveta: null, turno: { cashDeclared: '2300.00', endingCash: '2300.00' } })

    await updateShift(VENUE, TURNO, { startingCash: '500' as any }, DUENO)

    // 2300 − (500 + 1800) = 0
    expect(escrito.cashDifference).toBe(0)
    const registro = (logAction as jest.Mock).mock.calls.at(-1)![0]
    expect(registro.data.expectedCash).toBe('2300.00')
  })
})

// ============================================================================
// LA BITÁCORA
// ============================================================================

describe('la bitácora dice de dónde salió el número', () => {
  it('registra autor, importes en PESOS y la autoridad del esperado', async () => {
    await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)

    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        venueId: VENUE,
        action: 'SHIFT_UPDATED',
        entity: 'Shift',
        entityId: TURNO,
        staffId: AUTOR,
        data: expect.objectContaining({
          expectedSource: 'CAJON',
          cashDrawerSessionId: CAJA,
          expectedCash: '1300.00',
          countedCash: '1300.00',
          cashDifference: '0.00',
        }),
      }),
    )
  })

  it('sin gaveta la bitácora lo dice, en vez de dejar creer que el número vino del cajón', async () => {
    mundo({ gaveta: null, turno: { cashDeclared: '3800.00', endingCash: '3800.00' } })

    await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)

    const registro = (logAction as jest.Mock).mock.calls.at(-1)![0]
    expect(registro.data.expectedSource).toBe('TURNO')
    expect(registro.data.expectedCash).toBe('3800.00')
    expect(registro.data).not.toHaveProperty('cashDrawerSessionId')
  })
})

describe('un claim CLOSING es inmutable para el editor', () => {
  it('serializa en DB por venue antes del CAS que puede cambiar OPEN/CLOSED', async () => {
    // ⚠️ Se edita `totalSales` y no `status`: desde el P1.1 (4-sep-2026) el ciclo de vida NO se
    // puede tocar desde aquí, y la versión anterior de esta prueba **llamaba a la reapertura y
    // miraba hacia otro lado** — ejercitaba el camino peligroso para afirmar sólo el orden del
    // advisory lock. El orden es el mismo con cualquier campo; que reabrir esté PROHIBIDO lo
    // fija `shift.updateShift.cicloDeVida.test.ts`.
    await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)

    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1)
    expect(prismaMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.shift.updateMany.mock.invocationCallOrder[0])
    expect(prismaMock.$queryRaw.mock.calls[0][0].values).toEqual(expect.arrayContaining([expect.stringContaining(VENUE)]))
  })

  it('rechaza antes de consultar gaveta, actualizar Shift o escribir auditoría', async () => {
    const closing = mundo({ turno: { status: 'CLOSING', endTime: null, updatedAt: CLAIMED_AT } })

    await expect(updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)).rejects.toMatchObject({
      statusCode: 409,
      code: 'SHIFT_CLOSE_IN_PROGRESS',
    })

    expect(prismaMock.cashDrawerSession.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.cashDrawerSession.findMany).not.toHaveBeenCalled()
    expect(prismaMock.shift.update).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
    expect(closing.updatedAt).toBe(CLAIMED_AT)
  })

  it('si leyó OPEN pero el cierre gana antes de escribir, pierde el CAS sin mover cutoff ni auditar', async () => {
    const observado = new Date('2026-09-03T21:59:00.000Z')
    const turno = mundo({ turno: { status: 'OPEN', endTime: null, updatedAt: observado } })
    prismaMock.shift.updateMany.mockImplementationOnce(async () => {
      turno.status = 'CLOSING'
      turno.updatedAt = CLAIMED_AT
      return { count: 0 }
    })

    await expect(updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)).rejects.toMatchObject({
      statusCode: 409,
    })

    expect(prismaMock.shift.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: TURNO, venueId: VENUE, status: 'OPEN', endTime: null, updatedAt: observado },
      }),
    )
    expect(prismaMock.shift.findFirst).toHaveBeenCalledTimes(1)
    expect(prismaMock.shift.update).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
    expect(turno).toMatchObject({ status: 'CLOSING', endTime: null, updatedAt: CLAIMED_AT })
  })
})

describe('🔴 la puerta vieja: un corte con caja ligada ya no cambia su conteo por aquí', () => {
  it('endingCash (incluido null) con caja ligada ⇒ 409 CASH_COUNT_USE_CORRECTION y no escribe', async () => {
    for (const endingCash of [1350, null]) {
      mundo({ cajaLigadaParaGuarda: true })
      await expect(updateShift(VENUE, TURNO, { endingCash }, DUENO)).rejects.toMatchObject({
        statusCode: 409,
        code: 'CASH_COUNT_USE_CORRECTION',
      })
      expect(escrito).toBeUndefined()
    }
  })

  it('sólo totalSales con caja ligada sigue funcionando', async () => {
    mundo({ cajaLigadaParaGuarda: true })
    await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)
    expect(escrito).toMatchObject({ totalSales: 1900 })
  })

  // hz:de3ca3e4:D1 (Codex v12 r1, ajeno → plan v12 §1): el fondo de un corte firmado tampoco se cambia por el editor general.
  it('🔴 startingCash distinto con la caja ligada FIRMADA ⇒ 409 CORTE_FIRMADO y no escribe; el mismo valor pasa', async () => {
    const turno = mundo({ cajaLigadaParaGuarda: true })
    await expect(updateShift(VENUE, TURNO, { startingCash: Number(turno.startingCash) + 100 }, DUENO)).rejects.toMatchObject({
      statusCode: 409,
      code: 'CORTE_FIRMADO',
    })
    expect(escrito).toBeUndefined()
    const guarda = prismaMock.cashDrawerSession.findFirst.mock.calls.find((c: any[]) => c[0]?.where?.actualAmount)![0] as any
    expect(guarda.where).toMatchObject({ venueId: VENUE, shiftId: TURNO, status: 'CLOSED', actualAmount: { not: null } })
    mundo({ cajaLigadaParaGuarda: true })
    await updateShift(VENUE, TURNO, { startingCash: Number(turno.startingCash), totalSales: 1900 }, DUENO)
    expect(escrito).toMatchObject({ totalSales: 1900 })
  })

  it('startingCash sin caja firmada se sigue corrigiendo', async () => {
    const turno = mundo()
    await updateShift(VENUE, TURNO, { startingCash: Number(turno.startingCash) + 100 }, DUENO)
    expect(escrito).toMatchObject({ startingCash: Number(turno.startingCash) })
  })
})

/**
 * hz:de3ca3e4:D1 (plan v11 C): el corte firmado no se mueve. Si la gaveta del turno está CERRADA CON CONTEO, el editor general de Turnos
 * no reescribe `cashDifference`: lo que llegó después (venta tardía) ya no entra al esperado, y recalcular aquí movería el corte por la
 * puerta de atrás.
 */
describe('🔴 C · gaveta firmada: el editor no reescribe la diferencia del turno', () => {
  const FIRMADA = { ...GAVETA_DE_LA_TARDE, status: 'CLOSED', actualAmount: '1300.00', overShort: '0.00' }

  it('🔴 corregir `totalSales` con la gaveta firmada deja `cashDifference` como se firmó (no lo escribe)', async () => {
    mundo({ gaveta: FIRMADA, turno: { cashDeclared: '1250.00', endingCash: '1250.00', cashDifference: '-50' } })

    await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)

    expect(escrito).toMatchObject({ totalSales: 1900 })
    expect(escrito).not.toHaveProperty('cashDifference')
  })

  it('regresión: la gaveta cerrada SIN conteo sigue mandando el esperado (cierre automático)', async () => {
    mundo({ turno: { cashDeclared: '1250.00', endingCash: '1250.00', cashDifference: '-50' } })

    await updateShift(VENUE, TURNO, { totalSales: 1900 }, DUENO)

    expect(escrito.cashDifference).toBe(-50)
  })
})
