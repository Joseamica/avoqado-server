/** hz:3d4be3d8:D3: el asistente prende y apaga «se pone solo en la caja» con su propia herramienta, y `list_discounts` dice las dos marcas. */
import { Prisma } from '@prisma/client'
import { prismaMock } from '../../__helpers__/setup'
import { TOOL_EFFECTS } from '../../../src/mcp/catalog'
import { DIRECTORY_TIERS, directoryToolsForTier } from '../../../src/mcp/directory/catalog'
import { conVista } from '../../../src/mcp/loQueSeVio'
import { planGateMessage } from '../../../src/mcp/planGate'
import { registerDiscountTools } from '../../../src/mcp/tools/discounts'
import type { McpScope } from '../../../src/mcp/scope'
import { BadRequestError } from '../../../src/errors/AppError'
import { TEXTO_NO_ENTRA_SOLO } from '../../../src/services/shared/descuentoSoloEnLaCaja'

const mockUpdate = jest.fn()
const mockAudit = jest.fn()
const mockPermiso = jest.fn()
jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn() }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v: string) => {
      if (v !== 'v1') throw new Error('ScopeError: venue out of scope')
      return { venueId: v }
    },
    requirePermission: (...a: unknown[]) => mockPermiso(...a),
  }),
}))
jest.mock('@/services/dashboard/discount.dashboard.service', () => ({
  createDiscount: jest.fn(),
  updateDiscount: (...a: unknown[]) => mockUpdate(...a),
}))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...a: unknown[]) => mockAudit(...a) }))
const mockAparatos = jest.fn()
jest.mock('@/services/dashboard/descuentoEnLaCaja/aparatos.service', () => ({
  aparatosQuePonenSoloElDescuento: (...a: unknown[]) => mockAparatos(...a),
}))

const tools = new Map<string, { descripcion: string; correr: (a: object, e: object) => Promise<{ content: Array<{ text: string }> }> }>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as unknown as McpScope
registerDiscountTools(
  { tool: (n: string, descripcion: string, _e: unknown, correr: never) => tools.set(n, { descripcion, correr }) } as never,
  scope,
)
const TOOL = 'set_discount_auto_apply_in_pos'
const call = async (nombre: string, args: object) =>
  JSON.parse((await tools.get(nombre)!.correr({ venueId: 'v1', ...args }, {})).content[0].text)
const prender = (args: object = {}) => call(TOOL, { discount: 'martes', enabled: true, ...args })

const fila = (o: Record<string, unknown> = {}) =>
  ({
    id: 'd1',
    name: 'Martes',
    type: 'PERCENTAGE',
    value: new Prisma.Decimal(20),
    scope: 'ITEM',
    targetItemIds: [],
    targetCategoryIds: [],
    venue: { timezone: 'America/Mexico_City' },
    active: true,
    autoApplyInPos: false,
    daysOfWeek: [],
    timeFrom: null,
    timeUntil: null,
    validFrom: null,
    validUntil: null,
    minPurchaseAmount: null,
    maxDiscountAmount: null,
    maxTotalUses: null,
    maxUsesPerCustomer: null,
    minQuantity: null,
    customerGroupId: null,
    customerGroup: null,
    requiresApproval: false,
    source: null,
    couponCodes: [],
    customerDiscounts: [],
    ...o,
  }) as any
const hay = (...filas: any[]) => {
  prismaMock.discount.findMany.mockResolvedValue(filas)
  prismaMock.discount.findUnique.mockResolvedValue(filas[0])
}
const EN_ENERO = { validFrom: new Date('2099-01-01T06:00:00.000Z') } // la medianoche del negocio
const ENTRA = 'Entra en todos tus productos.' // sin lista
const TODAS = 'Desde ese momento la caja lo pone sola en todas las ventas de los productos que participan.'
const CAJAS = 'Tus 2 cajas ya tienen la versión que lo pone sola.'
const EN_CITAS = 'En las citas entra al marcar la llegada, según la hora de la cita, sin importar la versión de tu caja.'
const NINGUNA = 'Ninguna de tus cajas tiene todavía la versión que lo pone sola: actualízalas primero.'
const EN_EL_IPAD = 'En el iPad todavía no se pone solo: ahí tu equipo lo escoge al cobrar.'
const DONDE_YA_ESTA = 'Desde ese momento se pone solo en las ventas de los productos que participan, en cada caja que ya tenga la versión.'
const vieja = (platform: string) => ({ name: platform, platform, brand: null, appVersion: '2.0.0' })

beforeEach(() => {
  ;(planGateMessage as jest.Mock).mockResolvedValue(null)
  prismaMock.discount.count.mockResolvedValue(0)
  mockUpdate.mockResolvedValue({ id: 'd1', name: 'Martes', autoApplyInPos: true })
  mockAparatos.mockResolvedValue({ supporting: 2, notSupporting: [] })
})

describe('antes del «sí»', () => {
  it('enseña qué cambia y no escribe', async () => {
    hay(fila())
    expect(await prender()).toEqual({
      ok: false,
      requiresConfirmation: true,
      change: { discount: 'Martes', label: 'Se pone solo en la caja', from: 'no', to: 'sí' },
      message: `«Martes» (20 %): se pone solo en la caja: no → sí. ${ENTRA} ${TODAS} ${CAJAS}`,
    })
    expect(mockAparatos).toHaveBeenCalledWith('v1')
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('dice sus días y sus horas', async () => {
    hay(fila({ daysOfWeek: [2, 4], timeFrom: '09:00', timeUntil: '17:00' }))
    expect((await prender()).message).toBe(
      `«Martes» (20 %): se pone solo en la caja: no → sí. ${ENTRA} Sólo martes, jueves, de 09:00 a 17:00. ${TODAS} ${CAJAS}`,
    )
  })

  it.each([
    ['apagado', { active: false }, 'Está apagado: la caja no lo pondrá hasta que lo actives.'],
    ['vencido', { validUntil: new Date(0) }, 'Su vigencia ya terminó: la caja no lo pondrá hasta que le cambies las fechas.'],
    [
      'que todavía no empieza',
      EN_ENERO,
      'Su vigencia empieza el 1 de enero de 2099: desde ese día la caja lo pone sola en todas las ventas de los productos que participan.',
    ],
  ])('de uno %s no promete que entra desde ese momento', async (_c, tiene, dice) => {
    hay(fila(tiene))
    expect((await prender()).message).toBe(`«Martes» (20 %): se pone solo en la caja: no → sí. ${ENTRA} ${dice} ${CAJAS}`)
  })

  it.each([
    [1, [], `${TODAS} Tu caja ya tiene la versión que lo pone sola.`],
    // Terminales y iPad todavía no tienen una versión que lo haga: no cuentan como cajas que actualizar, pero ahí no se pone solo.
    [2, [vieja('POS_IOS')], `Desde ese momento la caja lo pone sola en las ventas de los productos que participan. ${CAJAS} ${EN_EL_IPAD}`],
    [
      1,
      [vieja('POS_ANDROID'), vieja('TPV_ANDROID'), vieja('POS_IOS')], // hz:2eb4740a:D13: la terminal cuenta como caja
      `${DONDE_YA_ESTA} 1 de tus 3 cajas ya tiene la versión que lo pone sola: en las demás tu equipo lo escoge al cobrar. ${EN_EL_IPAD}`,
    ],
    // Con unas cajas sí y otras no, no es «en todas las ventas».
    [
      1,
      [vieja('POS_ANDROID')],
      `${DONDE_YA_ESTA} 1 de tus 2 cajas ya tiene la versión que lo pone sola: en las demás tu equipo lo escoge al cobrar.`,
    ],
    [
      2,
      [vieja('POS_ANDROID')],
      `${DONDE_YA_ESTA} 2 de tus 3 cajas ya tienen la versión que lo pone sola: en las demás tu equipo lo escoge al cobrar.`,
    ],
    [0, [vieja('TPV_ANDROID'), vieja('POS_IOS')], NINGUNA],
    [0, [vieja('POS_IOS')], EN_EL_IPAD],
    [0, [], 'Todavía no vemos ninguna caja de este negocio.'],
  ])('dice dónde entra y cuántas cajas ya lo hacen (%i listas y %j)', async (supporting, notSupporting, dice) => {
    hay(fila())
    mockAparatos.mockResolvedValue({ supporting, notSupporting })
    expect((await prender()).message).toBe(`«Martes» (20 %): se pone solo en la caja: no → sí. ${ENTRA} ${dice}`)
  })

  it('de uno que todavía no empieza, con unas cajas sí y otras no, tampoco dice «en todas»', async () => {
    hay(fila(EN_ENERO))
    mockAparatos.mockResolvedValue({ supporting: 1, notSupporting: [vieja('POS_ANDROID')] })
    expect((await prender()).message).toBe(
      `«Martes» (20 %): se pone solo en la caja: no → sí. ${ENTRA} Su vigencia empieza el 1 de enero de 2099: desde ese día se pone solo en las ventas de los productos que participan, en cada caja que ya tenga la versión. 1 de tus 2 cajas ya tiene la versión que lo pone sola: en las demás tu equipo lo escoge al cobrar.`,
    )
  })

  it.each([
    ['prendido', {}, ''],
    ['que todavía no empieza', EN_ENERO, 'Su vigencia empieza el 1 de enero de 2099. '],
    ['apagado', { active: false }, 'Está apagado: la caja no lo pondrá hasta que lo actives. '],
  ])('🔴 sin ninguna caja con la versión, no promete que entra (%s)', async (_c, tiene, antes) => {
    hay(fila(tiene))
    mockAparatos.mockResolvedValue({ supporting: 0, notSupporting: [vieja('POS_ANDROID')] })
    expect((await prender()).message).toBe(`«Martes» (20 %): se pone solo en la caja: no → sí. ${ENTRA} ${antes}${NINGUNA}`)
  })

  it.each([
    ['todos sus productos', {}, {}],
    ['una lista', { targetItemIds: ['corte'] }, { id: { in: ['corte'] } }],
    ['una categoría', { scope: 'CATEGORY', targetCategoryIds: ['cabello'] }, { categoryId: { in: ['cabello'] } }],
  ])('a quien da servicios le dice cómo entra en las citas (%s) (hz:2eb4740a:D15)', async (_caso, cambio, busca) => {
    prismaMock.discount.findMany.mockResolvedValue([fila(cambio)])
    prismaMock.product.findFirst.mockResolvedValueOnce({ id: 'corte' } as any)
    prismaMock.product.findMany.mockResolvedValue([{ name: 'Corte' }] as any)
    prismaMock.menuCategory.findMany.mockResolvedValue([{ name: 'Cabello' }] as any)
    expect((await prender()).message).toContain(`. ${EN_CITAS} `)
    expect(prismaMock.product.findFirst.mock.calls[0][0]?.where).toEqual({
      venueId: 'v1',
      active: true,
      type: { in: ['APPOINTMENTS_SERVICE', 'CLASS'] },
      ...busca,
    })
  })

  it.each([[false], [true]])(
    '🔴 vencido, a quien da servicios le avisa que la cita de antes todavía lo lleva (ya marcado: %s)',
    async autoApplyInPos => {
      hay(fila({ autoApplyInPos, validUntil: new Date(0) }))
      prismaMock.product.findFirst.mockResolvedValueOnce({ id: 'corte' } as any)
      expect((await prender()).message).toContain(
        ` ${EN_CITAS} Su vigencia ya terminó: la caja no lo pondrá hasta que le cambies las fechas. Una cita de cuando seguía vigente todavía lo lleva. `,
      )
    },
  )

  it('al apagarlo no habla de cajas', async () => {
    hay(fila({ autoApplyInPos: true }))
    expect((await prender({ enabled: false })).message).toBe(
      '«Martes» (20 %): se pone solo en la caja: sí → no. La caja deja de ponerlo sola: tu equipo lo escoge al cobrar.',
    )
    expect(mockAparatos).not.toHaveBeenCalled()
  })

  it.each([
    ['una condición', { minPurchaseAmount: new Prisma.Decimal(100) }, 0, TEXTO_NO_ENTRA_SOLO.COMPRA_MINIMA],
    ['clientes asignados', { customerDiscounts: [{ id: 'a1' }] }, 0, TEXTO_NO_ENTRA_SOLO.CLIENTES],
    // hz:2eb4740a:D14: la puerta de los montos y la de los grupos siguen cerradas, con el texto de siempre.
    [
      'ser de un grupo de clientes',
      { customerGroupId: 'g1', customerGroup: { active: true } },
      0,
      'Para un grupo de clientes todavía no se pone solo en la caja: tu equipo lo escoge al cobrar.',
    ],
    [
      'ser de monto',
      { type: 'FIXED_AMOUNT', value: new Prisma.Decimal(10) },
      0,
      'Por ahora sólo un descuento en porcentaje se pone solo en la caja: éste lo escoge tu equipo al cobrar.',
    ],
    ['200 prendidos', {}, 200, 'Ya tienes 200 descuentos que se ponen solos: apaga uno.'],
  ])('🔴 si no puede ir solo por %s, dice el motivo en vez de pedir el «sí»', async (_c, tiene, otros, error) => {
    hay(fila(tiene))
    prismaMock.discount.count.mockResolvedValue(otros)
    expect(await prender()).toEqual({ ok: false, error })
  })

  it.each([
    [{ supporting: 2, notSupporting: [] }, CAJAS],
    [{ supporting: 0, notSupporting: [vieja('POS_ANDROID')] }, NINGUNA],
    [{ supporting: 0, notSupporting: [] }, 'Todavía no vemos ninguna caja de este negocio.'],
  ])('si ya estaba marcado, lo dice con las cajas que lo hacen (%j) y no pide nada', async (cajas, dice) => {
    hay(fila({ autoApplyInPos: true }))
    mockAparatos.mockResolvedValue(cajas)
    expect(await prender()).toEqual({
      ok: true,
      unchanged: true,
      message: `«Martes» ya está marcado para ponerse solo en la caja. ${dice}`,
    })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it.each([
    ['apagado', { active: false }, 'Está apagado: la caja no lo pondrá hasta que lo actives.'],
    ['vencido', { validUntil: new Date(0) }, 'Su vigencia ya terminó: la caja no lo pondrá hasta que le cambies las fechas.'],
    ['que todavía no empieza', { validFrom: new Date(Date.now() + 86_400_000) }, 'Su vigencia todavía no empieza.'],
  ])('si ya estaba marcado pero está %s, también lo dice', async (_c, tiene, dice) => {
    hay(fila({ autoApplyInPos: true, ...tiene }))
    expect((await prender()).message).toBe(`«Martes» ya está marcado para ponerse solo en la caja. ${dice} ${CAJAS}`)
  })

  it('si ya estaba apagado, lo dice y no pregunta por las cajas', async () => {
    hay(fila())
    expect(await prender({ enabled: false })).toEqual({ ok: true, unchanged: true, message: '«Martes» ya no se pone solo en la caja.' })
    expect(mockAparatos).not.toHaveBeenCalled()
  })
})

describe('de cuál habla', () => {
  it('🔴 con varios que se parecen contesta los candidatos con su id, y con el id escoge ése', async () => {
    hay(fila(), fila({ id: 'd2', name: 'Martes de vino', value: new Prisma.Decimal(10) }))
    expect(await prender({ confirm: true })).toMatchObject({
      ok: false,
      ambiguous: true,
      matches: [
        { id: 'd1', name: 'Martes' },
        { id: 'd2', name: 'Martes de vino' },
      ],
    })
    expect(mockUpdate).not.toHaveBeenCalled()
    expect((await prender({ discount: 'd2' })).change.discount).toBe('Martes de vino')
  })

  it('no encuentra ninguno → lo dice', async () => {
    hay()
    expect(await prender()).toEqual({ ok: false, error: 'No encontré un descuento que coincida con "martes".' })
  })

  it('🔴 si al confirmar ya no es lo que se vio, no escribe', async () => {
    hay(fila())
    const r = await conVista({ visto: 'otra vista previa' }, () => prender({ confirm: true }))
    expect(r).toMatchObject({ ok: false, stale: true })
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})

describe('con el «sí»', () => {
  it.each([true, false])('enabled %s → lo guarda por el servicio del panel y queda en la bitácora', async enabled => {
    const visto = {
      type: 'PERCENTAGE',
      scope: 'ITEM',
      targetItemIds: ['p1'],
      targetCategoryIds: [],
      daysOfWeek: [2],
      timeFrom: '17:00',
      timeUntil: '19:00',
      validFrom: null,
      validUntil: new Date('2099-01-01T05:59:59.999Z'),
    }
    hay(fila({ autoApplyInPos: !enabled, ...visto }))
    mockUpdate.mockResolvedValue({ id: 'd1', name: 'Martes', autoApplyInPos: enabled })
    expect(await prender({ enabled, confirm: true })).toEqual({ ok: true, discount: { id: 'd1', name: 'Martes', enabled } })
    // 🔴 Al prenderlo manda todo lo que se vio, como el panel: si alguien lo cambia después de compararlo, no se prende otra cosa.
    expect(mockUpdate).toHaveBeenCalledWith('v1', 'd1', { autoApplyInPos: enabled, ...(enabled && { ...visto, value: 20 }) })
    expect(mockAudit).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({
        action: 'DISCOUNT_UPDATED',
        entityId: 'd1',
        venueId: 'v1',
        data: { name: 'Martes', autoApplyInPos: enabled },
      }),
    )
  })

  it('si el servicio lo rechaza en ese momento, contesta su motivo y no anota nada', async () => {
    hay(fila())
    mockUpdate.mockRejectedValue(new BadRequestError(TEXTO_NO_ENTRA_SOLO.CUPON, 'AUTO_POS_NO_APLICA'))
    expect(await prender({ confirm: true })).toEqual({ ok: false, error: TEXTO_NO_ENTRA_SOLO.CUPON })
    expect(mockAudit).not.toHaveBeenCalled()
  })
})

describe('quién puede y dónde está', () => {
  it('pide el mismo permiso y el mismo plan que editarlo en el panel', async () => {
    hay(fila())
    await prender()
    expect(mockPermiso).toHaveBeenCalledWith('discounts:update', 'v1')
    expect(planGateMessage).toHaveBeenCalledWith('v1', 'PROMOTIONS', 'Las promociones')
    ;(planGateMessage as jest.Mock).mockResolvedValue('Necesitas Pro')
    expect(await prender({ confirm: true })).toEqual({ ok: false, planRequired: true, error: 'Necesitas Pro' })
    await expect(prender({ venueId: 'ajena' })).rejects.toThrow('out of scope')
    mockPermiso.mockImplementationOnce(() => {
      throw new Error('Forbidden')
    })
    await expect(prender({ confirm: true })).rejects.toThrow('Forbidden')
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('sólo sale en el catálogo libre, y `create_discount` manda al panel en vez de crear uno que no se puede prender', () => {
    expect(TOOL_EFFECTS[TOOL]).toBe('write')
    expect(directoryToolsForTier(DIRECTORY_TIERS.length).has(TOOL)).toBe(false)
    const { descripcion } = tools.get('create_discount')!
    expect(descripcion).not.toContain(TOOL)
    expect(descripcion).toContain('the owner creates it in the dashboard (Promociones › Descuentos) by product or category')
  })

  it('`list_discounts` dice las dos marcas: tienda en línea y caja', async () => {
    prismaMock.discount.findMany.mockResolvedValue([
      { ...fila({ autoApplyInPos: true }), isAutomatic: false, _count: { couponCodes: 0 } },
      { ...fila({ name: 'Web' }), isAutomatic: true, _count: { couponCodes: 0 } },
    ])
    expect((await call('list_discounts', {})).discounts).toEqual([
      expect.objectContaining({ name: 'Martes', automatic: false, autoApplyInPos: true }),
      expect.objectContaining({ name: 'Web', automatic: true, autoApplyInPos: false }),
    ])
  })
})
