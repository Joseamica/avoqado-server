const mockPrisma: any = {
  venue: { findUnique: jest.fn() },
  printer: { findMany: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() },
  printStation: {
    findMany: jest.fn(),
    findFirst: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    delete: jest.fn(),
  },
  printGateway: { findUnique: jest.fn(), upsert: jest.fn() },
  menuCategory: { findMany: jest.fn(), updateMany: jest.fn() },
  // findFirst: assignRouting pregunta si algún producto es variante (tarea 11); sin valor = ninguno lo es.
  product: { findMany: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() },
}
mockPrisma.$transaction = jest.fn((cb: any) => cb(mockPrisma))

jest.mock('../../../../src/utils/prismaClient', () => ({ __esModule: true, default: mockPrisma }))
jest.mock('../../../../src/services/dashboard/activity-log.service', () => ({ logAction: jest.fn().mockResolvedValue(undefined) }))
jest.mock('../../../../src/services/printing/printConfig.service', () => ({
  buildPrintConfig: jest.fn(),
  routingConfigFrom: jest.fn(),
}))

import * as svc from '../../../../src/services/dashboard/printStation.dashboard.service'
import { createPrinterSchema, updatePrinterSchema } from '../../../../src/schemas/dashboard/printStation.schema'
import { buildPrintConfig, routingConfigFrom } from '../../../../src/services/printing/printConfig.service'

const VENUE = 'venue_1'
const COCINA = 'st_cocina'
const BARRA = 'st_barra'

beforeEach(() => {
  jest.clearAllMocks()
  mockPrisma.venue.findUnique.mockResolvedValue({ id: VENUE })
})

describe('printStation.dashboard.service', () => {
  // ── NEW FEATURE: printer creation ──────────────────────────────────
  describe('createPrinter', () => {
    it('rejects USB_SPOOLER (BadRequest, Spanish — gateway Android no puede servir USB)', async () => {
      await expect(svc.createPrinter(VENUE, { name: 'USB', connectionType: 'USB_SPOOLER' } as any)).rejects.toThrow(
        /POS de escritorio \(Windows\)/,
      )
      expect(mockPrisma.printer.create).not.toHaveBeenCalled()
    })

    it('rejects TERMINAL_INTERNAL (BadRequest, Spanish — exclusiva del PAX)', async () => {
      await expect(svc.createPrinter(VENUE, { name: 'PAX', connectionType: 'TERMINAL_INTERNAL' } as any)).rejects.toThrow(/app del PAX/)
      expect(mockPrisma.printer.create).not.toHaveBeenCalled()
    })

    it('creates a NETWORK printer with defaults (80mm, CP858)', async () => {
      mockPrisma.printer.create.mockResolvedValue({ id: 'pr_1', name: 'Cocina', connectionType: 'NETWORK', address: '192.168.1.50:9100' })
      await svc.createPrinter(VENUE, { name: 'Cocina', address: '192.168.1.50:9100' } as any, 'staff_1')
      const arg = mockPrisma.printer.create.mock.calls[0][0].data
      expect(arg).toMatchObject({ venueId: VENUE, connectionType: 'NETWORK', paperWidthMm: 80, charset: 'CP858' })
    })

    it('creates a BLUETOOTH printer with a valid MAC address', async () => {
      mockPrisma.printer.create.mockResolvedValue({
        id: 'pr_2',
        name: 'Impresora BT',
        connectionType: 'BLUETOOTH',
        address: 'AA:BB:CC:DD:EE:FF',
      })
      await svc.createPrinter(VENUE, { name: 'Impresora BT', connectionType: 'BLUETOOTH', address: 'AA:BB:CC:DD:EE:FF' } as any, 'staff_1')
      const arg = mockPrisma.printer.create.mock.calls[0][0].data
      expect(arg).toMatchObject({ venueId: VENUE, connectionType: 'BLUETOOTH', address: 'AA:BB:CC:DD:EE:FF' })
    })

    it('rejects a NETWORK printer whose address looks like a MAC', async () => {
      await expect(
        svc.createPrinter(VENUE, { name: 'Cocina', connectionType: 'NETWORK', address: 'AA:BB:CC:DD:EE:FF' } as any),
      ).rejects.toThrow(/dirección de red/)
      expect(mockPrisma.printer.create).not.toHaveBeenCalled()
    })

    it('rejects a BLUETOOTH printer whose address looks like an IP', async () => {
      await expect(
        svc.createPrinter(VENUE, { name: 'Impresora BT', connectionType: 'BLUETOOTH', address: '192.168.1.50:9100' } as any),
      ).rejects.toThrow(/dirección Bluetooth/)
      expect(mockPrisma.printer.create).not.toHaveBeenCalled()
    })

    it('throws NotFound when the venue does not exist', async () => {
      mockPrisma.venue.findUnique.mockResolvedValue(null)
      await expect(svc.createPrinter(VENUE, { name: 'X' } as any)).rejects.toThrow(/Venue no encontrado/)
    })
  })

  // ── NEW FEATURE: POS_INTERNAL — la impresora integrada del POS ─────
  // Caso real que lo motiva (Testarudo, 2026-08-31): sin este tipo, la estación
  // Barra acabó apuntando a una impresora NETWORK con la IP del PROPIO Sunmi
  // (nadie escucha en 9100) y las comandas de barra morían en silencio.
  describe('POS_INTERNAL (la impresora integrada del POS)', () => {
    const params = { venueId: VENUE }

    it('schema: accepts POS_INTERNAL without address', () => {
      const r = createPrinterSchema.safeParse({ body: { name: 'Integrada del punto', connectionType: 'POS_INTERNAL' }, params })
      expect(r.success).toBe(true)
    })

    it('schema: rejects POS_INTERNAL WITH an address (es el error que originó el bug)', () => {
      const r = createPrinterSchema.safeParse({
        body: { name: 'Integrada', connectionType: 'POS_INTERNAL', address: '192.168.1.72' },
        params,
      })
      expect(r.success).toBe(false)
      // El mensaje explica el porqué — no un "enum inválido" genérico.
      expect(JSON.stringify(!r.success ? r.error.issues : [])).toMatch(/no lleva dirección/)
    })

    it('creates a POS_INTERNAL printer with address null (prints on the device that charged)', async () => {
      mockPrisma.printer.create.mockResolvedValue({ id: 'pr_3', name: 'Integrada', connectionType: 'POS_INTERNAL', address: null })
      await svc.createPrinter(VENUE, { name: 'Integrada', connectionType: 'POS_INTERNAL' } as any, 'staff_1')
      const arg = mockPrisma.printer.create.mock.calls[0][0].data
      expect(arg).toMatchObject({ venueId: VENUE, connectionType: 'POS_INTERNAL', address: null })
    })

    it('service: rejects a POS_INTERNAL printer WITH an address on create', async () => {
      await expect(
        svc.createPrinter(VENUE, { name: 'Integrada', connectionType: 'POS_INTERNAL', address: '192.168.1.72' } as any),
      ).rejects.toThrow(/no lleva dirección/)
      expect(mockPrisma.printer.create).not.toHaveBeenCalled()
    })

    it('service: rejects giving an address to an existing POS_INTERNAL printer on update', async () => {
      mockPrisma.printer.findFirst.mockResolvedValue({
        id: 'pr_3',
        venueId: VENUE,
        name: 'Integrada',
        connectionType: 'POS_INTERNAL',
        address: null,
      })
      await expect(svc.updatePrinter(VENUE, 'pr_3', { address: '192.168.1.72' } as any)).rejects.toThrow(/no lleva dirección/)
      expect(mockPrisma.printer.update).not.toHaveBeenCalled()
    })

    // REGRESSION: abrir POS_INTERNAL no destapa los tipos que siguen sin ser servibles.
    it('still rejects TERMINAL_INTERNAL (exclusiva del PAX) after allowing POS_INTERNAL', async () => {
      await expect(svc.createPrinter(VENUE, { name: 'PAX', connectionType: 'TERMINAL_INTERNAL' } as any)).rejects.toThrow(/app del PAX/)
    })
  })

  // La Galeterie (5-oct): sus Bixolon de cocina y bebidas son de 80 mm pero imprimen 42 columnas (512 puntos),
  // no 48. Con «80» la comanda salía encimada; con «58» cabe pero angosta. El POS ya entiende 72 = «80mm (42 col.)».
  describe('ancho de papel de 42 columnas (72)', () => {
    const params = { venueId: VENUE }
    const crear = (paperWidthMm: number) =>
      createPrinterSchema.safeParse({ body: { name: 'Cocina', address: '192.168.100.124:9100', paperWidthMm }, params })
    const editar = (paperWidthMm: number) =>
      updatePrinterSchema.safeParse({ body: { paperWidthMm }, params: { venueId: VENUE, printerId: 'pr_1' } })

    it('acepta 72 al crear y al editar', () => {
      expect(crear(72).success).toBe(true)
      expect(editar(72).success).toBe(true)
    })

    // REGRESSION: los anchos de siempre siguen igual y un valor raro se sigue rechazando.
    it('58 y 80 siguen; 60 no', () => {
      expect(crear(58).success).toBe(true)
      expect(crear(80).success).toBe(true)
      expect(crear(60).success).toBe(false)
      expect(editar(60).success).toBe(false)
    })
  })

  // ── NEW FEATURE: single-default enforcement (I9) ───────────────────
  describe('createStation (I9 default enforcement)', () => {
    it('clears the previous default in the same transaction when creating a new default', async () => {
      mockPrisma.printStation.create.mockResolvedValue({ id: COCINA, name: 'Cocina', printerId: null, isDefault: true })
      await svc.createStation(VENUE, { name: 'Cocina', isDefault: true } as any, 'staff_1')
      expect(mockPrisma.$transaction).toHaveBeenCalled()
      expect(mockPrisma.printStation.updateMany).toHaveBeenCalledWith({
        where: { venueId: VENUE, isDefault: true },
        data: { isDefault: false },
      })
    })

    it('does NOT clear defaults when the new station is not default', async () => {
      mockPrisma.printStation.create.mockResolvedValue({ id: BARRA, name: 'Barra', printerId: null, isDefault: false })
      await svc.createStation(VENUE, { name: 'Barra' } as any)
      expect(mockPrisma.printStation.updateMany).not.toHaveBeenCalled()
    })

    it('validates the printer belongs to the venue', async () => {
      mockPrisma.printer.findFirst.mockResolvedValue(null) // printer not in venue
      await expect(svc.createStation(VENUE, { name: 'Cocina', printerId: 'pr_foreign' } as any)).rejects.toThrow(
        /no pertenece a esta sucursal/,
      )
    })
  })

  // ── NEW FEATURE: routing assignment tenant safety ──────────────────
  describe('assignRouting', () => {
    it('rejects a target station that does not belong to the venue', async () => {
      mockPrisma.printStation.findMany.mockResolvedValue([]) // no matching stations in venue
      await expect(svc.assignRouting(VENUE, { categories: [{ id: 'cat_1', printStationId: 'st_foreign' }] } as any)).rejects.toThrow(
        /no pertenecen a esta sucursal/,
      )
    })

    it('updates categories/products scoped by venueId and returns counts', async () => {
      mockPrisma.printStation.findMany.mockResolvedValue([{ id: COCINA }])
      mockPrisma.menuCategory.updateMany.mockResolvedValue({ count: 1 })
      mockPrisma.product.updateMany.mockResolvedValue({ count: 1 })
      const res = await svc.assignRouting(
        VENUE,
        { categories: [{ id: 'cat_1', printStationId: COCINA }], products: [{ id: 'p_1', printStationId: null }] } as any,
        'staff_1',
      )
      expect(res).toEqual({ categoriesUpdated: 1, productsUpdated: 1 })
      // tenant isolation: every updateMany carries venueId
      // (y una categoría eliminada no se rutea: encargo bc1dcc)
      expect(mockPrisma.menuCategory.updateMany).toHaveBeenCalledWith({
        where: { id: 'cat_1', venueId: VENUE, deletedAt: null },
        data: { printStationId: COCINA },
      })
    })
  })

  // ── NEW FEATURE: preview delegates to the real engine ──────────────
  describe('previewRouting', () => {
    it('resolves products through the routing engine and labels stations (barra vs cocina)', async () => {
      ;(buildPrintConfig as jest.Mock).mockResolvedValue({
        stations: [
          { id: COCINA, name: 'Cocina' },
          { id: BARRA, name: 'Barra' },
        ],
      })
      ;(routingConfigFrom as jest.Mock).mockReturnValue({ defaultStationId: null, activeStationIds: new Set([COCINA, BARRA]) })
      mockPrisma.product.findMany.mockResolvedValue([
        { id: 'p_taco', name: 'Taco', printStationId: null, category: { printStationId: COCINA } },
        { id: 'p_cerveza', name: 'Cerveza', printStationId: BARRA, category: { printStationId: null } },
      ])

      const res = await svc.previewRouting(VENUE, {
        items: [
          { productId: 'p_taco', quantity: 2 },
          { productId: 'p_cerveza', quantity: 1 },
        ],
      })

      const cocina = res.plans.find(p => p.stationId === COCINA)!
      const barra = res.plans.find(p => p.stationId === BARRA)!
      expect(cocina.stationName).toBe('Cocina')
      expect(cocina.lines).toEqual([{ productName: 'Taco', quantity: 2 }])
      expect(barra.stationName).toBe('Barra')
      expect(barra.lines).toEqual([{ productName: 'Cerveza', quantity: 1 }])
      expect(res.unrouted).toBe(false)
    })

    it('preview_dice_no_lleva_comanda: el plan de una estación «No lleva comanda» lo dice; los demás y «Sin estación» no', async () => {
      const TIENDA = 'st_tienda'
      ;(buildPrintConfig as jest.Mock).mockResolvedValue({
        stations: [
          { id: COCINA, name: 'Cocina', sendsComanda: true },
          { id: TIENDA, name: 'Tienda', sendsComanda: false },
        ],
      })
      ;(routingConfigFrom as jest.Mock).mockReturnValue({ defaultStationId: null, activeStationIds: new Set([COCINA, TIENDA]) })
      mockPrisma.product.findMany.mockResolvedValue([
        { id: 'p_cafe', name: 'Café', printStationId: null, category: { printStationId: COCINA } },
        { id: 'p_takis', name: 'Takis', printStationId: null, category: { printStationId: TIENDA } },
        { id: 'p_suelto', name: 'Suelto', printStationId: null, category: { printStationId: null } },
      ])

      const res = await svc.previewRouting(VENUE, {
        items: [
          { productId: 'p_cafe', quantity: 1 },
          { productId: 'p_takis', quantity: 2 },
          { productId: 'p_suelto', quantity: 1 },
        ],
      })

      const deEstacion = (id: string | null) => res.plans.find(p => p.stationId === id)!
      expect(deEstacion(TIENDA)).toEqual(expect.objectContaining({ stationName: 'Tienda', sendsComanda: false }))
      expect(deEstacion(TIENDA).lines).toEqual([{ productName: 'Takis', quantity: 2 }])
      expect(deEstacion(COCINA).sendsComanda).toBe(true)
      expect(deEstacion(null)).toEqual(expect.objectContaining({ unrouted: true, sendsComanda: true }))
    })

    it('rejects a product that does not belong to the venue', async () => {
      ;(buildPrintConfig as jest.Mock).mockResolvedValue({ stations: [] })
      ;(routingConfigFrom as jest.Mock).mockReturnValue({ defaultStationId: null, activeStationIds: new Set() })
      mockPrisma.product.findMany.mockResolvedValue([]) // product not found in venue
      await expect(svc.previewRouting(VENUE, { items: [{ productId: 'p_foreign', quantity: 1 }] })).rejects.toThrow(
        /no pertenecen a esta sucursal/,
      )
    })
  })
})
