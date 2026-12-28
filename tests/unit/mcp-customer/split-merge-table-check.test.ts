/**
 * MCP tools closing the Plan B Task 6 gap: Task 4 mounted split-by-seat and
 * merge under /tpv (SPLIT_BY_SEAT / MERGE_ORDERS in the offline reducer) but
 * the customer MCP had no way to reach either — only the plain item-based
 * split (`split_table_check`) existed. `split_table_check_by_seat` and
 * `merge_table_check` close that gap.
 */
import { registerTableTools } from '../../../src/mcp/tools/tables'
import { TOOL_EFFECTS } from '../../../src/mcp/catalog'
import { DIRECTORY_TIERS } from '../../../src/mcp/directory/catalog'
import { DIRECTORY_DESCRIPTIONS } from '../../../src/mcp/directory/descriptions'
import { ConflictError } from '../../../src/errors/AppError'
import type { McpScope } from '../../../src/mcp/scope'

const mockTableFindFirst = jest.fn()
const mockOrderFindMany = jest.fn()
const mockAudit = jest.fn()
const mockSplitOrderBySeat = jest.fn()
const mockMergeOrders = jest.fn()
/** Permisos que los tools pidieron, en orden. Ver el mock de `requirePermission`. */
const requiredPermissions: string[] = []

jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v: string) => {
      if (v === 'foreign') throw new Error('ScopeError: venue out of scope')
      return { venueId: { in: [v] } }
    },
    // 🔴 Registra QUÉ permiso pidió cada tool. Antes se ignoraba el argumento,
    // así que revertir el guard a `orders:update` seguía pasando el test — el
    // candado del MCP no estaba protegido por nada.
    requirePermission: (perm: string, v: string) => {
      requiredPermissions.push(perm)
      if (v === 'no-perm') throw new Error(`Forbidden: missing ${perm}`)
    },
  }),
}))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...a: unknown[]) => mockAudit(...(a as [])) }))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    table: {
      findMany: jest.fn(),
      findFirst: (...a: unknown[]) => mockTableFindFirst(...(a as [])),
      update: jest.fn(),
    },
    area: { findMany: jest.fn() },
    order: { findMany: (...a: unknown[]) => mockOrderFindMany(...(a as [])) },
  },
}))
jest.mock('@/services/tpv/table.tpv.service', () => ({ moveOrderToTable: jest.fn(), assignOrderWaiter: jest.fn() }))
jest.mock('@/services/mobile/comp-item.mobile.service', () => ({ compWholeOrder: jest.fn() }))
jest.mock('@/services/mobile/order.mobile.service', () => ({
  updateOrderDetails: jest.fn(),
  splitOrderItems: jest.fn(),
  splitOrderBySeat: (...a: unknown[]) => mockSplitOrderBySeat(...(a as [])),
  mergeOrders: (...a: unknown[]) => mockMergeOrders(...(a as [])),
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const descriptions = new Map<string, string>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (tool: string, args: Record<string, unknown>) => handlers.get(tool)!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

beforeAll(() => {
  const tool = (...a: unknown[]) => {
    handlers.set(a[0] as string, a[a.length - 1] as never)
    descriptions.set(a[0] as string, a[1] as string)
  }
  registerTableTools({ tool } as never, scope)
})
beforeEach(() => {
  jest.clearAllMocks()
  requiredPermissions.length = 0
})

describe('split_table_check_by_seat', () => {
  it('rejects a venue outside the caller scope', async () => {
    await expect(call('split_table_check_by_seat', { venueId: 'foreign', number: '5' })).rejects.toThrow('out of scope')
    expect(mockSplitOrderBySeat).not.toHaveBeenCalled()
  })

  it('rejects when the caller lacks orders:update', async () => {
    await expect(call('split_table_check_by_seat', { venueId: 'no-perm', number: '5' })).rejects.toThrow('Forbidden')
    expect(mockSplitOrderBySeat).not.toHaveBeenCalled()
  })

  it('errors (no write) when the table has no open check', async () => {
    mockTableFindFirst.mockResolvedValueOnce({ id: 't1', currentOrderId: null })
    const out = parse(await call('split_table_check_by_seat', { venueId: 'v1', number: '8' }))
    expect(out.ok).toBe(false)
    expect(mockSplitOrderBySeat).not.toHaveBeenCalled()
  })

  it('splits by seat and audits on success', async () => {
    mockTableFindFirst.mockResolvedValueOnce({ id: 't1', currentOrderId: 'ord-1' })
    mockSplitOrderBySeat.mockResolvedValueOnce({
      source: { id: 'ord-1', orderNumber: 'ORD-1', total: 100, seat: 1 },
      created: [{ id: 'ord-2', orderNumber: 'ORD-2', seat: 2, total: 50 }],
    })

    const out = parse(await call('split_table_check_by_seat', { venueId: 'v1', number: '8' }))

    expect(mockSplitOrderBySeat).toHaveBeenCalledWith('v1', 'ord-1', 's1')
    expect(out.ok).toBe(true)
    expect(mockAudit.mock.calls[0][1]).toMatchObject({
      action: 'TABLE_CHECK_SPLIT_BY_SEAT',
      entity: 'Order',
      entityId: 'ord-1',
      venueId: 'v1',
      data: { table: '8', checksCreated: 1, seats: [2] },
    })
  })

  it('surfaces a business-rule rejection (e.g. discounts present) without auditing', async () => {
    mockTableFindFirst.mockResolvedValueOnce({ id: 't1', currentOrderId: 'ord-1' })
    mockSplitOrderBySeat.mockRejectedValueOnce(new Error('Quita los descuentos antes de dividir por puesto.'))

    const out = parse(await call('split_table_check_by_seat', { venueId: 'v1', number: '8' }))
    expect(out.ok).toBe(false)
    expect(mockAudit).not.toHaveBeenCalled()
  })
})

describe('merge_table_check', () => {
  it('rejects a venue outside the caller scope', async () => {
    await expect(call('merge_table_check', { venueId: 'foreign', targetNumber: '12', sourceNumber: '8' })).rejects.toThrow('out of scope')
    expect(mockMergeOrders).not.toHaveBeenCalled()
  })

  it('rejects when the caller lacks orders:merge', async () => {
    await expect(call('merge_table_check', { venueId: 'no-perm', targetNumber: '12', sourceNumber: '8' })).rejects.toThrow('Forbidden')
    expect(mockMergeOrders).not.toHaveBeenCalled()
    // 🔴 El permiso EXACTO, no uno cualquiera: fusionar tiene el suyo desde
    // 2026-08 y por las rutas HTTP ya se exige. Sin esta aserción, revertir el
    // guard a `orders:update` volvía a abrir el atajo por el MCP sin que ningún
    // test se quejara.
    expect(requiredPermissions).toContain('orders:merge')
    expect(requiredPermissions).not.toContain('orders:update')
  })

  it('errors (no write) when the target table has no open check', async () => {
    mockTableFindFirst.mockResolvedValueOnce({ id: 't-target', currentOrderId: null })
    const out = parse(await call('merge_table_check', { venueId: 'v1', targetNumber: '12', sourceNumber: '8' }))
    expect(out.ok).toBe(false)
    expect(mockMergeOrders).not.toHaveBeenCalled()
  })

  it('errors (no write) when the source table has no open check', async () => {
    mockTableFindFirst.mockResolvedValueOnce({ id: 't-target', currentOrderId: 'ord-target' })
    mockTableFindFirst.mockResolvedValueOnce({ id: 't-source', currentOrderId: null })
    const out = parse(await call('merge_table_check', { venueId: 'v1', targetNumber: '12', sourceNumber: '8' }))
    expect(out.ok).toBe(false)
    expect(mockMergeOrders).not.toHaveBeenCalled()
  })

  it('merges the source check into the target and audits on success', async () => {
    mockTableFindFirst.mockResolvedValueOnce({ id: 't-target', currentOrderId: 'ord-target' })
    mockTableFindFirst.mockResolvedValueOnce({ id: 't-source', currentOrderId: 'ord-source' })
    mockMergeOrders.mockResolvedValueOnce({
      target: { id: 'ord-target', orderNumber: 'ORD-TGT', total: 250, version: 2 },
      merged: { id: 'ord-source', orderNumber: 'ORD-SRC', items: 3 },
      tableFreed: true,
    })

    const out = parse(await call('merge_table_check', { venueId: 'v1', targetNumber: '12', sourceNumber: '8' }))

    expect(mockMergeOrders).toHaveBeenCalledWith('v1', 'ord-target', 'ord-source', 's1')
    expect(out.ok).toBe(true)
    expect(mockAudit.mock.calls[0][1]).toMatchObject({
      action: 'TABLE_CHECKS_MERGED',
      entity: 'Order',
      entityId: 'ord-target',
      venueId: 'v1',
      data: { target: '12', source: '8', items: 3 },
    })
  })

  it('surfaces a business-rule rejection (e.g. source already paid) without auditing', async () => {
    mockTableFindFirst.mockResolvedValueOnce({ id: 't-target', currentOrderId: 'ord-target' })
    mockTableFindFirst.mockResolvedValueOnce({ id: 't-source', currentOrderId: 'ord-source' })
    mockMergeOrders.mockRejectedValueOnce(new Error('La cuenta origen ya tiene pagos; no se puede fusionar'))

    const out = parse(await call('merge_table_check', { venueId: 'v1', targetNumber: '12', sourceNumber: '8' }))
    expect(out.ok).toBe(false)
    expect(mockAudit).not.toHaveBeenCalled()
  })

  // Diseño §C.6: con un cobro de terminal vivo sobre la cuenta ORIGEN el agente recibe el código y el cobro que bloquea
  // (aditivo), para no confundirlo con otro rechazo.
  it('un cobro de terminal vivo en el origen llega con code y details (requestId + orderId)', async () => {
    const { ConflictError } = jest.requireActual('@/errors/AppError')
    mockTableFindFirst.mockResolvedValueOnce({ id: 't-target', currentOrderId: 'ord-target' })
    mockTableFindFirst.mockResolvedValueOnce({ id: 't-source', currentOrderId: 'ord-source' })
    mockMergeOrders.mockRejectedValueOnce(
      new ConflictError('La cuenta origen tiene un cobro en curso', 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE', {
        requestId: 'REQ-1',
        orderId: 'ord-source',
      }),
    )

    const out = parse(await call('merge_table_check', { venueId: 'v1', targetNumber: '12', sourceNumber: '8' }))
    expect(out).toEqual({
      ok: false,
      error: 'La cuenta origen tiene un cobro en curso',
      code: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE',
      details: { requestId: 'REQ-1', orderId: 'ord-source' },
    })
    expect(mockAudit).not.toHaveBeenCalled()
  })
})

// hz:cf2c4372:D4 · «Deshacer separación». Mesa 4 ($247.50 con 10 % y servicio 10 %) ya separada en «Mesa 4» $118.80 y «Mesa 4 - 2» $128.70.
describe('undo_table_check_split', () => {
  const MESA_4 = 'ord-mesa-4'
  const MESA_4_2 = 'ord-mesa-4-2'
  const deshacer = (args: Record<string, unknown> = {}) =>
    call('undo_table_check_split', { venueId: 'v1', originalOrderId: MESA_4, splitOrderId: MESA_4_2, ...args })
  const juntas = {
    target: { id: MESA_4, orderNumber: 'ORD-M4', total: 247.5, version: 4 },
    merged: { id: MESA_4_2, orderNumber: 'ORD-M4-2', items: 2 },
    tableFreed: false,
  }
  const auditado = (action: string) => ({
    action,
    entity: 'Order',
    entityId: MESA_4,
    venueId: 'v1',
    data: { originalOrderId: MESA_4, splitOrderId: MESA_4_2, items: 2 },
  })
  /** Lo que se vio al decidir: si alguien mueve una cuenta mientras tanto, `mergeOrders` la rechaza bajo su candado. */
  const esperado = { destino: { tableId: 'mesa-4' }, origenes: [{ orderId: MESA_4_2, tableId: 'mesa-4' }] }
  const enMesas = (original: string | null, separada: string | null) =>
    mockOrderFindMany.mockResolvedValue([
      { id: MESA_4, tableId: original },
      { id: MESA_4_2, tableId: separada },
    ])
  beforeEach(() => enMesas('mesa-4', 'mesa-4'))

  it('undo_table_check_split deshace la pareja exacta de la Mesa 4 y lo audita', async () => {
    mockMergeOrders.mockResolvedValueOnce(juntas)

    const out = parse(await deshacer())

    // `toStrictEqual`: un `deshacerSeparacion: undefined` de más no pasaría por bueno.
    expect(mockMergeOrders.mock.calls).toStrictEqual([
      ['v1', MESA_4, MESA_4_2, 's1', { porCuenta: true, esperado, deshacerSeparacion: true }],
    ])
    expect(out).toEqual({ ok: true, merged: juntas })
    expect(mockAudit.mock.calls).toEqual([[scope, auditado('TABLE_CHECK_SPLIT_UNDONE')]])
    // Las dos cuentas se buscan sólo en la sucursal que se pidió.
    expect(mockOrderFindMany.mock.calls).toEqual([
      [{ where: { venueId: { in: ['v1'] }, id: { in: [MESA_4, MESA_4_2] } }, select: { id: true, tableId: true }, take: 2 }],
    ])
  })

  // Deshace quien puede separar; con `keepCurrentAmounts` es juntar y pide lo de juntar (founder, 22-dic-2026: hz:14c40593:D4).
  it.each([
    [undefined, 'orders:update'],
    [false, 'orders:update'],
    [true, 'orders:merge'],
  ])('undo_table_check_split con keepCurrentAmounts %s, sin %s se niega', async (keepCurrentAmounts, permiso) => {
    await expect(deshacer({ venueId: 'no-perm', keepCurrentAmounts })).rejects.toThrow('Forbidden')
    expect(requiredPermissions).toEqual([permiso])
    expect(mockMergeOrders).not.toHaveBeenCalled()
  })

  it('undo_table_check_split de otra sucursal se niega', async () => {
    await expect(deshacer({ venueId: 'foreign' })).rejects.toThrow('out of scope')
    expect(requiredPermissions).toEqual([]) // la sucursal va primero, como en merge_table_check
    expect(mockMergeOrders).not.toHaveBeenCalled()
  })

  it('undo_table_check_split: si la cuenta cambió, contesta SEPARACION_CAMBIO sin auditar', async () => {
    const mensaje = 'La cuenta cambió después de separar. Para unirlas usa «Fusionar cuentas»: se quedan los importes de ahora.'
    mockMergeOrders.mockRejectedValueOnce(new ConflictError(mensaje, 'SEPARACION_CAMBIO'))

    expect(parse(await deshacer())).toEqual({ ok: false, error: mensaje, code: 'SEPARACION_CAMBIO' })
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('undo_table_check_split con keepCurrentAmounts junta con los importes de ahora', async () => {
    mockMergeOrders.mockResolvedValueOnce(juntas)

    const out = parse(await deshacer({ keepCurrentAmounts: true }))

    expect(mockMergeOrders.mock.calls).toStrictEqual([['v1', MESA_4, MESA_4_2, 's1', { porCuenta: true, esperado }]])
    expect(out).toEqual({ ok: true, merged: juntas })
    expect(mockAudit.mock.calls).toEqual([[scope, auditado('TABLE_CHECKS_MERGED')]])
  })

  // Codex r2 #4: `porCuenta` junta cualquier pareja, y esta tool promete «on the SAME table».
  it.each([
    ['en otra mesa', 'mesa-4', 'mesa-9', undefined],
    ['en otra mesa, con keepCurrentAmounts', 'mesa-4', 'mesa-9', true],
    ['las dos sin mesa', null, null, true],
    ['una sin mesa', 'mesa-4', null, true],
  ] as const)(
    'undo_table_check_split: %s no junta nada y manda a merge_table_check',
    async (_caso, original, separada, keepCurrentAmounts) => {
      enMesas(original, separada)
      mockMergeOrders.mockResolvedValue(juntas)

      const out = parse(await deshacer({ keepCurrentAmounts }))

      expect(out).toEqual({ ok: false, error: expect.stringContaining('merge_table_check') })
      expect(mockMergeOrders).not.toHaveBeenCalled()
      expect(mockAudit).not.toHaveBeenCalled()
    },
  )

  it('undo_table_check_split: si falta una de las dos cuentas, contesta mergeOrders como siempre', async () => {
    mockOrderFindMany.mockResolvedValue([{ id: MESA_4, tableId: 'mesa-4' }])
    mockMergeOrders.mockRejectedValueOnce(new Error('No encontré la cuenta'))

    expect(parse(await deshacer())).toEqual({ ok: false, error: 'No encontré la cuenta' })
    expect(mockMergeOrders.mock.calls).toStrictEqual([['v1', MESA_4, MESA_4_2, 's1', { porCuenta: true, deshacerSeparacion: true }]])
  })

  it('nace sólo en el catálogo libre, como escritura', () => {
    expect(TOOL_EFFECTS.undo_table_check_split).toBe('write')
    for (const tanda of DIRECTORY_TIERS) expect(tanda.tools).not.toContain('undo_table_check_split')
  })
})

// Lo que «Separar cuenta» cambió, dicho igual en el catálogo libre y en el certificado (hz:cf2c4372:D4).
describe('las descripciones dicen qué pasa con los descuentos', () => {
  const SE_REPARTEN =
    'A percentage or fixed-amount discount on the whole check and the automatic service charge are divided between both checks with the items.'
  const NO_SE_SEPARA = (deAlgunos: string) =>
    `Refused when the check has a payment, a loyalty reward, a courtesy recorded as a discount, ${deAlgunos} discount on only some items, a service charge added by hand, or a promotion that would be split.`
  const SE_JUNTAN = 'The shares of a discount or service charge left by an earlier split move with their items.'
  const NO_SE_JUNTA = [
    'any other discount or a service charge added by hand',
    'those shares conflict with a discount or service charge of the target check',
  ]
  const certificado = (tool: string): string => DIRECTORY_DESCRIPTIONS[tool]

  it('split_table_check: el descuento de la cuenta y el servicio automático se reparten; lo demás se niega', () => {
    for (const texto of [descriptions.get('split_table_check'), certificado('split_table_check')]) expect(texto).toContain(SE_REPARTEN)
    expect(descriptions.get('split_table_check')).toContain(NO_SE_SEPARA('any other'))
    expect(certificado('split_table_check')).toContain(NO_SE_SEPARA('a')) // el certificado no se toca
  })

  it('el que la caja puso sola en un producto (hz:3d4be3d8:D3) se va con él en las tres', () => {
    for (const tool of ['split_table_check', 'split_table_check_by_seat', 'merge_table_check']) {
      expect(descriptions.get(tool)).toMatch(/discount that the register put on one item by itself(:.*)? moves with that item/)
    }
  })

  it('merge_table_check: las partes de una separación sí se juntan', () => {
    for (const texto of [descriptions.get('merge_table_check'), certificado('merge_table_check')]) {
      expect(texto).toContain(SE_JUNTAN)
      for (const razon of NO_SE_JUNTA) expect(texto).toContain(razon)
    }
    // Dos cuentas de la MISMA mesa no se alcanzan por número de mesa: el libre dice con cuál.
    expect(descriptions.get('merge_table_check')).toContain('undo_table_check_split')
  })

  it('split_table_check_by_seat: dividir por puesto sigue rechazando descuentos y cobros por servicio, y una cuenta que ya se separó con su servicio', () => {
    expect(descriptions.get('split_table_check_by_seat')).toContain(
      'Blocked if the check already has discounts or any service charge, automatic ones included',
    )
    expect(descriptions.get('split_table_check_by_seat')).toContain('or if it was already split with its automatic service charge')
    expect(certificado('split_table_check_by_seat')).toContain('is refused when the check has discounts or any service charge')
  })

  it('undo_table_check_split: si no son la pareja de una separación, también se juntan sólo con el sí del operador', () => {
    expect(descriptions.get('undo_table_check_split')).toMatch(
      /SEPARACION_CAMBIO .* or SEPARACION_NO_ES_ESTA_PAREJA .*: ask the operator .* ONLY if they say yes .* keepCurrentAmounts:true/,
    )
  })
})

// 🔴 R14-1 (founder, 17-oct): una cuenta con vales de mostrador no se separa ni se junta. Las tools llegan al guarda por el servicio
// compartido (su descripción y el catálogo certificado NO cambian); el aviso escrito para el operador llega tal cual al agente.
describe('🔴 R14-1: separar o juntar una cuenta con vales de mostrador', () => {
  const rechazoDeVales = () => {
    const { rechazarSiLaCuentaTieneVales } = jest.requireActual('@/services/shared/cuentaConVales')
    try {
      rechazarSiLaCuentaTieneVales({ areaTicketCheckoutSession: { id: 'sesion-vales' } })
    } catch (error) {
      return error
    }
    throw new Error('el guarda no rechazó la cuenta con vales')
  }
  const MENSAJE =
    'Esta cuenta tiene vales de mostrador: no se puede separar ni juntar. Para pagar entre varios, registra abonos en la misma cuenta.'
  const splitOrderItems = () => jest.requireMock('@/services/mobile/order.mobile.service').splitOrderItems as jest.Mock

  it.each([
    ['split_table_check', { venueId: 'v1', number: '8', itemIds: ['i1'] }, () => splitOrderItems()],
    ['split_table_check_by_seat', { venueId: 'v1', number: '8' }, () => mockSplitOrderBySeat],
  ] as const)('🔴 %s ⇒ ok:false con el aviso, sin auditar', async (tool, args, servicio) => {
    mockTableFindFirst.mockResolvedValueOnce({ id: 't1', currentOrderId: 'ord-1' })
    servicio().mockRejectedValueOnce(rechazoDeVales())

    const out = parse(await call(tool, args))

    expect(out).toEqual({ ok: false, error: MENSAJE })
    expect(mockAudit).not.toHaveBeenCalled()
    expect(servicio().mock.lastCall).toContain('s1') // el asiento del servicio dice quién (hz:00e03653:D9)
  })

  it('🔴 merge_table_check ⇒ ok:false con el aviso y su código, sin auditar', async () => {
    mockTableFindFirst.mockResolvedValueOnce({ id: 't-target', currentOrderId: 'ord-target' })
    mockTableFindFirst.mockResolvedValueOnce({ id: 't-source', currentOrderId: 'ord-source' })
    mockMergeOrders.mockRejectedValueOnce(rechazoDeVales())

    const out = parse(await call('merge_table_check', { venueId: 'v1', targetNumber: '12', sourceNumber: '8' }))

    expect(out).toEqual({ ok: false, error: MENSAJE, code: 'AREA_TICKET_ORDER_NOT_SPLITTABLE' })
    expect(mockAudit).not.toHaveBeenCalled()
  })
})
