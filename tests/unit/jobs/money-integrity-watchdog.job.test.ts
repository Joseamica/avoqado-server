/**
 * Money watchdog — lo que cambió el 2026-09-02 y por qué.
 *
 * El 31-ago-2026 se borraron A PROPÓSITO 1,092 `Payment` (limpieza de cuentas Blumon "Externo");
 * sus 1,091 órdenes siguen PAID sin ningún cobro. La regla «PROPINA NO CUADRA» comparaba
 * `Order.tipAmount` contra una suma que sin pagos vale 0, así que pasó de 2 a 200 alertas por
 * corrida — y el «200» era el `LIMIT 200`, no el total (había 672).
 *
 * Tres garantías, cada una con su prueba:
 *  1. la propina sólo se juzga cuando HAY cobros con qué compararla;
 *  2. una orden PAID sin cobro es otra invariante, acotada a lo creado DESPUÉS de la limpieza;
 *  3. el resumen reporta el total REAL por tipo, no el tope de la lista.
 */
import prisma from '@/utils/prismaClient'
import { cuentaDelSobrepagoSql, restaDeUnaDevolucionSql } from '@/services/moneyCases/casosDelVigilante'
import logger from '@/config/logger'
import {
  MoneyIntegrityWatchdogJob,
  TRIAGED_AWAITING_THIRD_PARTY,
  HUERFANAS_DESDE,
  DETAIL_LIMIT_POR_CHECK,
  VENTANA_DEL_BARRIDO_MIN,
  VALES_DESDE,
  VENTANA_DE_ALERTA_HORAS,
  corteDeAlerta,
  buildWatchdogSql,
} from '@/jobs/money-integrity-watchdog.job'
import {
  baseQueDebeCubrirseSql,
  pagadoQueCubreSql,
  criterioPagadaPeroAbiertaSql,
  instanteUtcSql,
  pedidoDePlataformaQueBDejaAbiertoSql,
} from '@/services/shared/pagadaPeroAbierta'
import { ordenDescuentaInventarioSql } from '@/services/inventory/inventoryPosting.service'

// Las tres lecturas van en UNA transacción (hz:38974bf4:D2): el doble pasa la misma base como `tx`.
jest.mock('@/utils/prismaClient', () => {
  const db: Record<string, unknown> = { $queryRawUnsafe: jest.fn() }
  db.$transaction = jest.fn((fn: (tx: unknown) => unknown) => fn(db))
  return { __esModule: true, default: db }
})
// Los casos de dinero tienen su propia prueba (money-watchdog-cases.test.ts); aquí sólo las alertas.
jest.mock('@/services/moneyCases/casosDelVigilante', () => ({
  ...jest.requireActual('@/services/moneyCases/casosDelVigilante'),
  abrirCasosPorDetectores: jest.fn().mockResolvedValue({}),
}))
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

const raw = prisma.$queryRawUnsafe as unknown as jest.Mock
const info = logger.info as jest.Mock
const warn = logger.warn as jest.Mock
const error = logger.error as jest.Mock

const NOW = new Date('2026-09-02T18:17:00Z')
const propina = (i: number) => ({ check: 'PROPINA NO CUADRA', venue: 'Doña Simona', order_id: `o${i}`, detalle: 'orden=95.10 cobros=0' })

/** El job lee primero los totales por tipo, después el detalle acotado (y al final los casos, que aquí no importan). */
function arm(counts: Array<{ check: string; n: number }>, rows: unknown[]) {
  raw.mockReset()
  raw.mockResolvedValueOnce(counts).mockResolvedValueOnce(rows)
}

beforeEach(() => {
  info.mockReset()
  warn.mockReset()
  error.mockReset()
})

describe('money-integrity-watchdog · la forma de las consultas', () => {
  const { counts, details } = buildWatchdogSql()
  const regla = (nombre: string) => {
    const desde = details.indexOf(`'${nombre}'`)
    const hasta = details.indexOf('UNION ALL', desde)
    return details.slice(desde, hasta === -1 ? undefined : hasta)
  }

  it('🔴 los negocios demo (estado LIVE_DEMO) no entran a NINGUNA regla, se llamen como se llamen (1-nov)', () => {
    // Los 6 demos de prospectos («cafe-tostado», «lunaria-boutique»…) no traen «demo» en el nombre ni en el enlace, y
    // se recrean cada noche: «PROPINA NO CUADRA» sonaba ~12 veces al día por ellos. Se excluyen por su estado.
    for (const sql of [counts, details]) {
      const porNombre = sql.split("v.name NOT LIKE 'Live Demo%'").length - 1
      expect(porNombre).toBeGreaterThan(0)
      expect(sql.split(`v.status::text <> 'LIVE_DEMO'`).length - 1).toBe(porNombre)
    }
  })

  it('🔴 la propina sólo se juzga cuando la orden tiene al menos un cobro', () => {
    const propinaSql = regla('PROPINA NO CUADRA')
    // Un JOIN (no LEFT JOIN) contra el agregado de pagos: sin filas de Payment, la orden no entra.
    expect(propinaSql).toMatch(/\n\s*JOIN \(\s*SELECT "orderId", COUNT\(\*\) AS n/)
    expect(propinaSql).not.toMatch(/LEFT JOIN \(\s*SELECT "orderId"/)
  })

  it('🔴 «sobrepago» compara contra la BASE CANÓNICA: max(0, subtotal − descuento) + cargo + IVA sólo si va separado', () => {
    // La fórmula a mano (subtotal − descuento + IVA + cargo, sin clamp) alertaba una cortesía total
    // como SOBREPAGO de $300 con $0 cobrados. El arreglo del 5-sep la cambió por la base canónica
    // SIN IVA («en México el precio ya lo trae») y se llevó por delante la OTRA convención de
    // `taxAmount` (> 0 ⇒ el IVA va separado y suma, como nacen las órdenes de SoftRestaurant):
    // el 7-sep el vigilante pasó de 41 a 31,283 alarmas, 31,241 de Testarudo con el «exceso»
    // igual al IVA al centavo. La base vuelve a incluirlo, CLAMPADO, y sólo vía el helper
    // compartido — nunca escrito a mano aquí.
    const r = regla('SOBREPAGO')
    expect(r).toContain(baseQueDebeCubrirseSql('o'))
    expect(baseQueDebeCubrirseSql('o')).toContain('GREATEST(0, COALESCE(o."taxAmount", 0))')
    expect(r).not.toMatch(/\+ o\."taxAmount"/)
    expect(r).not.toMatch(/o\.subtotal - o\."discountAmount"/)
  })

  // hz:80ad6cb1:D2 (founder 14-dic «A»): un solo dueño del «Cobro de más». Ya no deja fuera las cuentas con devolución: resta lo
  // que una devolución de abono volvió a deber (`reopenedAmount`, D19), igual que `summarizeRefunds` del SERVIDOR.
  it('🔴 «sobrepago» mira también las cuentas con devolución y les resta lo reabierto', () => {
    const r = regla('SOBREPAGO')
    expect(r).not.toContain(`NOT EXISTS (SELECT 1 FROM "Payment" r WHERE r."orderId" = o.id AND r.type = 'REFUND')`)
    expect(r).toContain(cuentaDelSobrepagoSql('o'))
    expect(cuentaDelSobrepagoSql('o')).toContain(`SUM(${restaDeUnaDevolucionSql('p')}) FILTER (WHERE p.type = 'REFUND')`)
    // Y el ajuste de una app de reparto (bajó el total de la cuenta) resta completo (Codex c-r12 #1).
    expect(restaDeUnaDevolucionSql('p')).toContain(`p."processorData"->>'provenance' = 'PROVIDER_ADJUSTMENT' THEN ABS(p.amount)`)
    expect(r).toContain(`SUM(p.amount) FILTER (WHERE p.type <> 'REFUND')`)
    // PROPINA NO CUADRA sigue dejándolas fuera: la propina de un reembolso descuadra por diseño.
    expect(regla('PROPINA NO CUADRA')).toContain(`NOT EXISTS (SELECT 1 FROM "Payment" r WHERE r."orderId" = o.id AND r.type = 'REFUND')`)
  })

  it('🔴 «orden pagada sin cobro» existe, exige dinero y sólo mira lo creado después de la limpieza', () => {
    const huerfanas = regla('ORDEN PAGADA SIN COBRO')
    expect(huerfanas).toContain(`o."createdAt" >= '${HUERFANAS_DESDE}'`)
    expect(huerfanas).toContain('o."paidAmount" > 0')
    expect(huerfanas).toContain(`o."paymentStatus" = 'PAID'`)
    expect(huerfanas).toMatch(/NOT EXISTS \(SELECT 1 FROM "Payment" p WHERE p\."orderId" = o\.id\)/)
    expect(HUERFANAS_DESDE).toBe('2026-08-31')
  })

  it('🔴 «pagada pero abierta»: criterio del barrido, su ventana, y el `pagado` que reporta es el que la eligió', () => {
    for (const sql of [counts, details]) expect(sql).toContain("'PAGADA PERO ABIERTA'")

    const pagadaAbierta = regla('PAGADA PERO ABIERTA')
    // Por HUELLA, no por forma: una copia inline del criterio de hoy pasaría los regex y luego
    // se quedaría atrás en cuanto el módulo compartido cambiara — justo lo que esto impide.
    expect(pagadaAbierta).toContain(criterioPagadaPeroAbiertaSql('o'))
    // La gracia va con el reloj de pared UTC: un `NOW()` pelón acertaría en Render (sesión UTC) y
    // abriría un hueco de 6 h en la Mac (sesión America/Mexico_City) — ver sqlDates.ts.
    expect(pagadaAbierta).toContain(`o."updatedAt" < (NOW() AT TIME ZONE 'UTC') - INTERVAL '${VENTANA_DEL_BARRIDO_MIN} minutes'`)
    expect(VENTANA_DEL_BARRIDO_MIN).toBe(15) // gracia del barrido (5) + un ciclo suyo (10)
    // Y el número del detalle sale de la MISMA regla de dinero (REFUND fuera), no de una copia:
    // si sumara distinto, explicaría la alerta con una cifra que no fue la que la disparó.
    // D19: la misma suma que el criterio (cobros menos lo reabierto por un abono devuelto).
    expect(pagadaAbierta).toContain(`' pagado=' || ${pagadoQueCubreSql('o')}`)
    // 🔴 Y el OTRO lado de la comparación, por el mismo motivo: `base=` se re-derivaba a mano
    // (`GREATEST(0, subtotal − descuento)`, sin el cargo por servicio) mientras el criterio que
    // eligió la orden sí lo cuenta desde el arreglo del 2-sep-2026. La alerta explicaría la
    // orden con una cifra que no fue la que la disparó.
    expect(pagadaAbierta).toContain(`' base=' || ${baseQueDebeCubrirseSql('o')}`)
    expect(baseQueDebeCubrirseSql('o')).toContain('COALESCE(o."serviceChargeAmount", 0)')
    expect(pagadaAbierta).toContain('Grupo Avoqado Prime')
  })

  /**
   * Decisión B del founder (22-oct-2026): un pedido de plataforma pagado y aceptado sigue ABIERTO mientras la cocina lo prepara,
   * hasta que la cocina lo termina o se acaba el día del negocio. Es un estado sano, no «pagada pero abierta»: sin esta excepción
   * el vigilante gritaría por cada pedido de Rappi o de Uber a los 15 min. La excepción sale de la MISMA función que decide el
   * barrido, con el MISMO reloj de la corrida: lo que ya toca cerrar y sigue abierto, sí grita.
   */
  it('🔴 «pagada pero abierta» no grita por un pedido de plataforma que la decisión B todavía deja abierto', () => {
    const T = new Date('2026-10-22T18:17:00Z')
    const { details, counts } = buildWatchdogSql(T)
    const desde = details.indexOf(`'PAGADA PERO ABIERTA'`)
    const regla6 = details.slice(desde, details.indexOf('UNION ALL', desde))

    const excepcion = `AND NOT (${pedidoDePlataformaQueBDejaAbiertoSql('o', instanteUtcSql(T))})`
    expect(regla6).toContain(excepcion)
    expect(counts).toContain(excepcion)
    // Sigue mirando el criterio compartido completo: la excepción sólo RESTA lo que B deja abierto a propósito.
    expect(regla6).toContain(criterioPagadaPeroAbiertaSql('o'))
  })

  it('🔴 «orden sin vale de inventario»: cerrada, con mercancía que descuenta, y sin vale que lo respalde', () => {
    for (const sql of [counts, details]) expect(sql).toContain("'ORDEN SIN VALE DE INVENTARIO'")

    const sinVale = regla('ORDEN SIN VALE DE INVENTARIO')
    // Sólo órdenes YA cerradas: mientras la orden sigue abierta el vale todavía puede nacer.
    expect(sinVale).toContain(`o.status = 'COMPLETED'`)
    // La ausencia del vale se mide sobre el vale de VENTA — una reversa no cuenta como deducción.
    expect(sinVale).toMatch(/NOT EXISTS \(\s*SELECT 1 FROM "InventoryPosting" ip[\s\S]*?ip\."effectKind" = 'SALE'/)
    // Por HUELLA, no por forma: la condición «esta venta descuenta» es un espejo de
    // `createSalePostingInTx`. Una copia inline pasaría los regex y se quedaría atrás.
    expect(sinVale).toContain(ordenDescuentaInventarioSql('o'))
    // Misma gracia que el check #6: una orden que el barrido acaba de cerrar todavía puede
    // estar recibiendo su vale.
    expect(sinVale).toContain(`o."updatedAt" < (NOW() AT TIME ZONE 'UTC') - INTERVAL '${VENTANA_DEL_BARRIDO_MIN} minutes'`)
    // Piso: antes de que el outbox existiera NINGUNA orden tuvo vale — sin este tope el
    // vigilante gritaría por toda la historia de cada venue con recetas.
    expect(sinVale).toContain(`o."createdAt" >= '${VALES_DESDE}'`)
    expect(VALES_DESDE).toBe('2026-08-14')
    // 🔴 El origen va en el detalle: sin él, quien recibe la alerta en Better Stack no puede
    // separar la pérdida puntual del TPV del defecto sistémico de b4bit/pos-sync sin abrir
    // Postgres — y son dos acciones distintas.
    expect(sinVale).toContain(`' via=' || o.source`)
    expect(sinVale).toContain('Grupo Avoqado Prime')
  })

  it('🔴 «descuenta inventario» dice lo MISMO que el camino del cobro, renglón por renglón', () => {
    const ORDEN_DESCUENTA_INVENTARIO = ordenDescuentaInventarioSql('o')
    // Vive en `inventoryPosting.service.ts`, junto al bucle que espeja: quien toque uno ve el otro.
    // Y toma alias como `baseQueDebeCubrirseSql`, en vez de traer 'o' cableado.
    expect(ordenDescuentaInventarioSql('x')).toContain('oi."orderId" = x.id')
    expect(ordenDescuentaInventarioSql('x')).toContain('pr."venueId" = x."venueId"')
    // Espejo de `createSalePostingInTx`: sin `productId` no hay línea NI POR MODIFICADOR
    // (el bucle hace `if (!item.productId) continue` antes de mirar los modificadores).
    expect(ORDEN_DESCUENTA_INVENTARIO).toContain('oi."productId" IS NOT NULL')
    // Producto deducible = `getProductInventoryMethods`: del MISMO venue, con trackInventory,
    // y con método explícito o receta (el fallback legacy).
    expect(ORDEN_DESCUENTA_INVENTARIO).toContain('pr."venueId" = o."venueId"')
    expect(ORDEN_DESCUENTA_INVENTARIO).toContain('pr."trackInventory"')
    expect(ORDEN_DESCUENTA_INVENTARIO).toContain('pr."inventoryMethod" IS NOT NULL')
    expect(ORDEN_DESCUENTA_INVENTARIO).toMatch(/EXISTS \(\s*SELECT 1 FROM "Recipe" rc WHERE rc\."productId" = pr\.id\)/)
    // Y la otra mitad: un modificador con materia prima descuenta aunque el producto no lleve
    // inventario (`itemHasInventoryModifiers` exige LOS DOS campos).
    expect(ORDEN_DESCUENTA_INVENTARIO).toContain('m."rawMaterialId" IS NOT NULL')
    expect(ORDEN_DESCUENTA_INVENTARIO).toContain('m."quantityPerUnit" IS NOT NULL')
  })

  it('🔴 el tope del detalle es POR CHECK: un chorro de una invariante no puede enterrar a otra', () => {
    expect(counts).not.toMatch(/LIMIT/i)
    expect(counts).toMatch(/GROUP BY "check"/)
    // Con un `LIMIT` GLOBAL, 300 filas de 'ORDEN SIN VALE DE INVENTARIO' (que ordena antes que
    // SOBREPAGO y TOTAL NEGATIVO) dejaban un sobrepago real sin un solo orderId que investigar:
    // los totales sobrevivían en `counts`, lo accionable no.
    expect(details).toMatch(/ROW_NUMBER\(\) OVER \(PARTITION BY "check" ORDER BY venue, order_id\)/)
    expect(details).toContain(`WHERE rn <= ${DETAIL_LIMIT_POR_CHECK}`)
    expect(details).not.toMatch(/LIMIT \d+/)
  })

  it('🔴 B2c F2: «descuento excede el consumo» sólo nombra la cabecera que sus FILAS no explican (sin filas, o Σ filas ≠ cabecera)', () => {
    // Desde B2/B2c la cabecera es Σ filas sin tope: una cortesía sobre un fijo deja 160 sobre un subtotal de 150 y el total
    // en 0 — legítimo. El daño viejo (ORD-1779465117373: subtotal 0, descuento 300) no tiene filas que lo expliquen.
    const r = regla('DESCUENTO EXCEDE EL CONSUMO')
    expect(r).toMatch(/SUM\(od\.amount\)[^]*FROM "OrderDiscount" od WHERE od\."orderId" = o\.id/)
    expect(r).toMatch(/IS DISTINCT FROM o\."discountAmount"/)
    expect(r).toMatch(/o\."discountAmount" > o\.subtotal/)
  })

  it('regresión: las 8 invariantes siguen ahí y con el filtro de venues reales', () => {
    for (const nombre of [
      'TOTAL NEGATIVO',
      'DESCUENTO EXCEDE EL CONSUMO',
      'DESCUENTO MAL REPARTIDO',
      'PROPINA NO CUADRA',
      'SOBREPAGO',
      'ORDEN PAGADA SIN COBRO',
      'PAGADA PERO ABIERTA',
      'ORDEN SIN VALE DE INVENTARIO',
    ]) {
      expect(regla(nombre)).toContain('Grupo Avoqado Prime')
    }
  })
})

describe('money-integrity-watchdog · lo que reporta', () => {
  it('groups historical stock notices without hiding an overpayment on the same order', async () => {
    const historical = 'VALE HISTÓRICO AUSENTE CON MOVIMIENTOS'
    arm(
      [
        { check: historical, n: 300 },
        { check: 'SOBREPAGO', n: 1 },
      ],
      [
        ...Array.from({ length: DETAIL_LIMIT_POR_CHECK }, (_, i) => ({
          check: historical,
          venue: 'Mindform',
          order_id: `legacy-${i}`,
          detalle: 'movimiento antiguo; cobertura pendiente de revisión',
        })),
        { check: 'SOBREPAGO', venue: 'Mindform', order_id: 'legacy-0', detalle: 'cobrado=200 cuenta=100' },
      ],
    )

    const result = await new MoneyIntegrityWatchdogJob().runNow(NOW)

    expect(result).toMatchObject({ total: 1, mostrados: 1, porTipo: { SOBREPAGO: 1 }, historicalInventory: { total: 300, mostrados: 30 } })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][1]).toMatchObject({ total: 300, mostrados: 30, topePorCheck: 30 })
    expect(warn.mock.calls[0][1].casos).toHaveLength(30)
    expect(warn.mock.calls[0][1].casos[0]).toMatchObject({ venueName: 'Mindform', orderId: 'legacy-0' })
    expect(error).toHaveBeenCalledWith(expect.stringContaining('SOBREPAGO'), expect.objectContaining({ orderId: 'legacy-0' }))
    expect(error.mock.calls.some(([message]) => String(message).includes(historical))).toBe(false)
  })

  it('does not claim everything reconciles when only historical inventory reviews remain', async () => {
    arm(
      [{ check: 'VALE HISTÓRICO AUSENTE CON MOVIMIENTOS', n: 1 }],
      [{ check: 'VALE HISTÓRICO AUSENTE CON MOVIMIENTOS', venue: 'Mindform', order_id: 'legacy', detalle: 'venta histórica' }],
    )

    const result = await new MoneyIntegrityWatchdogJob().runNow(NOW)

    expect(result).toMatchObject({ total: 0, mostrados: 0, porTipo: {}, historicalInventory: { total: 1, mostrados: 1 } })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(error).not.toHaveBeenCalled()
    expect(info.mock.calls.some(([message]) => String(message).includes('Todo cuadra'))).toBe(false)
  })

  it('keeps a historical review counted even when its bounded detail is empty', async () => {
    arm([{ check: 'VALE HISTÓRICO AUSENTE CON MOVIMIENTOS', n: 2 }], [])
    const result = await new MoneyIntegrityWatchdogJob().runNow(NOW)
    expect(result).toMatchObject({ total: 0, historicalInventory: { total: 2, mostrados: 0 } })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(info.mock.calls.some(([message]) => String(message).includes('Todo cuadra'))).toBe(false)
  })

  it('🔴 el resumen dice el total REAL aunque el detalle esté acotado', async () => {
    arm(
      [{ check: 'PROPINA NO CUADRA', n: 672 }],
      Array.from({ length: DETAIL_LIMIT_POR_CHECK }, (_, i) => propina(i)),
    )

    const r = await new MoneyIntegrityWatchdogJob().runNow(NOW)

    expect(r).toEqual({ total: 672, mostrados: DETAIL_LIMIT_POR_CHECK, porTipo: { 'PROPINA NO CUADRA': 672 } })
    const resumen = error.mock.calls.find(([msg]) => String(msg).includes('problema(s) de dinero'))
    expect(resumen?.[0]).toContain('672 problema(s)')
    expect(resumen?.[1]).toMatchObject({ porTipo: { 'PROPINA NO CUADRA': 672 }, mostrados: DETAIL_LIMIT_POR_CHECK })
    // Una línea por violación mostrada, con el nombre del venue en el campo que filtra Better Stack.
    expect(error.mock.calls.filter(([msg]) => String(msg).includes('PROPINA NO CUADRA'))).toHaveLength(DETAIL_LIMIT_POR_CHECK)
    expect(error.mock.calls[0][1]).toMatchObject({ venueName: 'Doña Simona', orderId: 'o0' })
  })

  it('los casos ya triados se restan del total y no gritan', async () => {
    const [triado] = Object.keys(TRIAGED_AWAITING_THIRD_PARTY)
    arm([{ check: 'SOBREPAGO', n: 1 }], [{ check: 'SOBREPAGO', venue: 'Mindform', order_id: triado, detalle: 'cobrado=734 cuenta=380' }])

    const r = await new MoneyIntegrityWatchdogJob().runNow(NOW)

    expect(r).toEqual({ total: 0, mostrados: 0, porTipo: {} })
    expect(error).not.toHaveBeenCalled()
    expect(info.mock.calls.some(([msg]) => String(msg).includes('ya triado'))).toBe(true)
    expect(info.mock.calls.some(([msg]) => String(msg).includes('Todo cuadra'))).toBe(true)
  })

  it('regresión: todo en verde calla, y no grita por nada', async () => {
    arm([], [])

    const r = await new MoneyIntegrityWatchdogJob().runNow(NOW)

    expect(r).toEqual({ total: 0, mostrados: 0, porTipo: {} })
    expect(error).not.toHaveBeenCalled()
  })

  it('es permanente: después del 31-dic-2026 sigue revisando (hz:38974bf4:D1)', async () => {
    arm([], [])

    const r = await new MoneyIntegrityWatchdogJob().runNow(new Date('2027-01-01T12:00:00Z'))

    expect(r).toEqual({ total: 0, mostrados: 0, porTipo: {} })
    expect(raw).toHaveBeenCalled()
  })

  it('regresión: un fallo de la base se reporta y no tumba el cron', async () => {
    raw.mockReset()
    raw.mockRejectedValue(new Error('connection lost'))

    await expect(new MoneyIntegrityWatchdogJob().runNow(NOW)).resolves.toEqual({ total: 0, mostrados: 0, porTipo: {} })
    expect(error.mock.calls.some(([msg]) => String(msg).includes('La revisión falló'))).toBe(true)
  })
})

/**
 * Ventana de alerta de 24 h — decisión del founder (19-sep, reiterada el 28-sep): «quítalos,
 * cállalos y de hoy en adelante hazle caso a los recientes». Las mismas 10 órdenes (16-may a
 * 18-sep) gritaban cada 6 h desde hacía semanas: una alarma que repite lo viejo entrena a
 * ignorarla. Lo viejo se sigue CONTANDO (una línea info), deja de GRITAR.
 */
describe('money-integrity-watchdog · ventana de alerta de 24 h', () => {
  const T = new Date('2026-09-28T12:17:00Z')

  it('🔴 el corte es RODANTE de 24 h (no el día civil) y en UTC', () => {
    expect(VENTANA_DE_ALERTA_HORAS).toBe(24)
    expect(corteDeAlerta(T)).toBe('2026-09-27 12:17:00.000')
  })

  it('🔴 el corte va INLINE como TIMESTAMP, nunca como bind de fecha', () => {
    const { counts, details } = buildWatchdogSql(T)
    for (const sql of [counts, details]) {
      expect(sql).toContain(`TIMESTAMP '2026-09-27 12:17:00.000'`)
      // Ni un bind de fecha junto al corte (los `$0`/`$74.75` de los comentarios son precios).
      expect(sql).not.toMatch(/>=\s*\$\d/)
    }
  })

  it('🔴 «reciente» mira la orden Y su último cobro: un cobro NUEVO sobre una cuenta vieja sí grita', () => {
    const { details } = buildWatchdogSql(T)
    expect(details).toMatch(/GREATEST\(o\."createdAt",\s*\(SELECT MAX\(p\."createdAt"\) FROM "Payment" p WHERE p\."orderId" = o\.id\)\)/)
  })

  it('🔴 fail-open: una violación que no se puede fechar cuenta como reciente y grita', () => {
    const { details } = buildWatchdogSql(T)
    expect(details).toMatch(/LEFT JOIN "Order" o ON o\.id = v\.order_id/)
    expect(details).toMatch(/COALESCE\([\s\S]*,\s*TRUE\) AS reciente/)
  })

  it('🔴 el detalle sólo trae lo reciente (y el aviso histórico de inventario, que va aparte)', () => {
    const { details, counts } = buildWatchdogSql(T)
    expect(details).toMatch(/WHERE reciente OR "check" = 'VALE HISTÓRICO AUSENTE CON MOVIMIENTOS'/)
    expect(counts).toMatch(/GROUP BY "check", reciente/)
  })

  it('🔴 lo de días anteriores NO grita: se cuenta en UNA línea info', async () => {
    arm([{ check: 'SOBREPAGO', n: 10, reciente: false } as never], [])

    const r = await new MoneyIntegrityWatchdogJob().runNow(T)

    expect(r).toEqual({ total: 0, mostrados: 0, porTipo: {}, backlog: { total: 10, porTipo: { SOBREPAGO: 10 } } })
    expect(error).not.toHaveBeenCalled()
    const linea = info.mock.calls.find(([m]) => String(m).includes('días anteriores'))
    expect(linea?.[0]).toContain('10 problema(s)')
    expect(linea?.[1]).toMatchObject({ porTipo: { SOBREPAGO: 10 } })
    expect(info.mock.calls.some(([m]) => String(m).includes('Todo cuadra'))).toBe(false)
  })

  it('🔴 lo reciente SÍ grita, aunque convivan casos viejos', async () => {
    arm(
      [{ check: 'SOBREPAGO', n: 10, reciente: false } as never, { check: 'SOBREPAGO', n: 1, reciente: true } as never],
      [{ check: 'SOBREPAGO', venue: 'Testarudo Cafe', order_id: 'hoy', detalle: 'cobrado=270 cuenta=135' }],
    )

    const r = await new MoneyIntegrityWatchdogJob().runNow(T)

    expect(r).toMatchObject({ total: 1, mostrados: 1, porTipo: { SOBREPAGO: 1 }, backlog: { total: 10 } })
    expect(error).toHaveBeenCalledWith('🚨 [Money watchdog] SOBREPAGO', expect.objectContaining({ orderId: 'hoy' }))
    expect(error.mock.calls.find(([m]) => String(m).includes('problema(s) de dinero'))?.[0]).toContain('1 problema(s)')
  })
})
