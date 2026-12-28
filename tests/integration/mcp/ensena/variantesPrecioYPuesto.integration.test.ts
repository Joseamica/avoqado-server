/** hz:39ee10e9:D9 · Lo que se hereda sin pedirlo: el IVA y las existencias de unas variantes, las condiciones de un precio y si una persona checa. */
import type { WorkRelation } from '@prisma/client'
import { registerProcurementTools } from '@/mcp/tools/procurement'
import { registerProductVariantTools } from '@/mcp/tools/productVariants'
import { registerRhTools } from '@/mcp/tools/rh'
import prisma from '@/utils/prismaClient'
import { type Caso, comprobarQueSeDetiene, type Efecto, ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import { laFila, mundoDelAsistente } from './_mundo'

const limpiar = async () => {
  const { venueId } = mundo.m
  await prisma.staffAssignment.deleteMany({ where: { venueId } })
  await prisma.staffPosition.deleteMany({ where: { venueId } })
  await prisma.supplier.deleteMany({ where: { venueId } })
  await prisma.rawMaterial.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.productGroup.deleteMany({ where: { venueId } })
}
afterAll(async () => {
  if (mundo.m) await limpiar()
})
const mundo = mundoDelAsistente('altas', (s, scope) => {
  registerProductVariantTools(s, scope)
  registerProcurementTools(s, scope)
  registerRhTools(s, scope)
})
beforeEach(limpiar)
let n = 0

// ─── Producto con variantes ────────────────────────────────────────────────────────────────────────────────
const categoria = async (name: string) =>
  (await prisma.menuCategory.create({ data: { venueId: mundo.m.venueId, name, slug: `altas-${++n}-${Date.now()}` } })).id

const porVariante: Caso['interno'] = {
  'Product.sku': 'su clave, que se arma con el nombre y la talla',
  'Product.variantKey': 'con qué se reconoce su combinación',
  'ProductPriceHistory.validFrom': 'desde ese momento',
}

ensena(
  'create_product_with_variants',
  'dos tallas que cuentan existencias: empiezan en 0 y llevan IVA de 16 %',
  ['venueId', 'name', 'category', 'price', 'options[].name', 'options[].values', 'trackInventory=true'],
  async () => {
    const { venueId, owner } = mundo.m
    const categoryId = await categoria('Ropa de prueba')
    const variante = (talla: string, position: number): Efecto[] => [
      {
        ...{ tabla: 'Product', es: { name: `Playera · ${talla}` } },
        a: {
          price: 150,
          categoryId,
          active: true,
          trackInventory: true,
          inventoryMethod: 'QUANTITY',
          ivaTratamiento: 'IVA_16',
          ...{ taxRate: 0.16, displayOrder: position + 1, type: 'REGULAR' },
        },
      },
      { tabla: 'ProductGroupOptionValue', es: { value: talla }, a: { position } },
    ]
    return {
      c: mundo.c,
      pedir: {
        ...{ venueId, name: 'Playera', category: 'Ropa de prueba', price: 150, trackInventory: true },
        options: [{ name: 'Talla', values: ['M', 'L'] }],
      },
      mensaje: [
        {
          dice: 'Se crea «Playera» en «Ropa de prueba» con 2 variantes de Talla (M, L), a $150.00 cada una.',
          guarda: [
            { tabla: 'ProductGroup', es: { name: 'Playera' }, a: { categoryId } },
            { tabla: 'ProductGroupOption', es: { name: 'Talla' }, a: { position: 0 } },
            ...variante('M', 0),
            ...variante('L', 1),
            { tabla: 'ProductVariantValue', es: {}, a: {}, cuantas: 2 },
            { tabla: 'ProductPriceHistory', es: {}, a: { price: 150, creadoEnTx: expect.any(Number) }, cuantas: 2 },
          ],
        },
        {
          dice: 'Llevan IVA de 16 %.',
          guarda: { tabla: 'ProductGroup', es: { name: 'Playera' }, a: { ivaTratamiento: 'IVA_16' } },
        },
        {
          dice: 'Se cuentan sus existencias y empiezan en 0.',
          guarda: { tabla: 'Inventory', es: {}, a: { currentStock: 0 }, cuantas: 2 },
        },
        {
          dice: 'Quedan activas para vender desde ese momento.',
          guarda: { tabla: 'Product', es: { categoryId }, a: { active: true }, cuantas: 2 },
        },
      ],
      datos: {
        expectedSourceFingerprint: expect.any(String),
        preview: {
          ...{ product: 'Playera', category: 'Ropa de prueba', options: [{ name: 'Talla', values: ['M', 'L'] }] },
          ...{ trackInventory: true, initialStock: 0, iva: '16 %' },
          combinations: [
            { name: 'Playera · M', price: 150 },
            { name: 'Playera · L', price: 150 },
          ],
        },
      },
      conocidos: [venueId, categoryId],
      interno: { ...porVariante, 'Product.createdById': [owner, 'quien lo pide'] },
      contesta: guardado => ({
        ...{ ok: true, groupId: laFila(guardado, 'ProductGroup').id, product: 'Playera', variantCount: 2 },
        message:
          'Listo: «Playera» quedó en «Ropa de prueba» con 2 variantes de Talla (M, L), a $150.00 cada una. Llevan IVA de 16 %. Se cuentan sus existencias y empiezan en 0.',
      }),
    }
  },
)

ensena(
  'create_product_with_variants',
  'una sola variante, en la categoría que desempata, sin contar existencias',
  ['venueId', 'name', 'category', 'categoryId', 'price', 'options[].name', 'options[].values', 'trackInventory=false'],
  async () => {
    const { venueId, owner } = mundo.m
    await categoria('Bebidas')
    const categoryId = await categoria('Bebidas')
    return {
      c: mundo.c,
      pedir: {
        ...{ venueId, name: 'Kombucha', category: 'Bebidas', categoryId, price: 65.5, trackInventory: false },
        options: [{ name: 'Sabor', values: ['Jengibre'] }],
      },
      mensaje: [
        {
          dice: 'Se crea «Kombucha» en «Bebidas» con 1 variante de Sabor (Jengibre), a $65.50.',
          guarda: [
            { tabla: 'ProductGroup', es: { name: 'Kombucha' }, a: { categoryId } },
            { tabla: 'ProductGroupOption', es: { name: 'Sabor' }, a: { position: 0 } },
            { tabla: 'ProductGroupOptionValue', es: { value: 'Jengibre' }, a: { position: 0 } },
            { tabla: 'Product', es: { name: 'Kombucha · Jengibre' }, a: { price: 65.5, categoryId, displayOrder: 1, type: 'REGULAR' } },
            { tabla: 'ProductVariantValue', es: {}, a: {} },
            { tabla: 'ProductPriceHistory', es: {}, a: { price: 65.5, creadoEnTx: expect.any(Number) } },
          ],
        },
        { dice: 'Lleva IVA de 16 %.', guarda: { tabla: 'Product', es: { categoryId }, a: { ivaTratamiento: 'IVA_16', taxRate: 0.16 } } },
        {
          dice: 'No se cuentan sus existencias.',
          guarda: { tabla: 'Product', es: { categoryId }, a: { trackInventory: false, inventoryMethod: null } },
        },
        { dice: 'Queda activa para vender desde ese momento.', guarda: { tabla: 'Product', es: { categoryId }, a: { active: true } } },
      ],
      datos: {
        expectedSourceFingerprint: expect.any(String),
        preview: {
          ...{ product: 'Kombucha', category: 'Bebidas', options: [{ name: 'Sabor', values: ['Jengibre'] }], trackInventory: false },
          ...{ iva: '16 %', combinations: [{ name: 'Kombucha · Jengibre', price: 65.5 }] },
        },
      },
      conocidos: [venueId, categoryId],
      interno: { ...porVariante, 'Product.createdById': [owner, 'quien lo pide'] },
      contesta: guardado => ({
        ...{ ok: true, groupId: laFila(guardado, 'ProductGroup').id, product: 'Kombucha', variantCount: 1 },
        message:
          'Listo: «Kombucha» quedó en «Bebidas» con 1 variante de Sabor (Jengibre), a $65.50. Lleva IVA de 16 %. No se cuentan sus existencias.',
      }),
    }
  },
)

it('create_product_with_variants · si la categoría pasa a ser otra antes del «sí», no crea nada', async () => {
  const vieja = await categoria('Accesorios')
  await comprobarQueSeDetiene(mundo.c, 'create_product_with_variants', {
    pedir: { venueId: mundo.m.venueId, name: 'Gorra', category: 'Accesorios', price: 90, options: [{ name: 'Color', values: ['Negro'] }] },
    entretanto: async () => {
      await prisma.menuCategory.update({ where: { id: vieja }, data: { name: 'Accesorios viejos' } })
      await categoria('Accesorios')
    },
  })
})

// ─── Precio de un proveedor ────────────────────────────────────────────────────────────────────────────────
const compra = async (tarifas: Array<Record<string, any>>) => {
  const { venueId } = mundo.m
  const proveedor = await prisma.supplier.create({ data: { venueId, name: 'Molinos' } })
  const insumo = await prisma.rawMaterial.create({
    data: {
      ...{ venueId, name: 'Harina', sku: `H-${++n}`, category: 'OTHER', unit: 'KILOGRAM', unitType: 'WEIGHT' },
      ...{ currentStock: 10, minimumStock: 0, reorderPoint: 0, costPerUnit: 18, avgCostPerUnit: 18 },
    },
  })
  const guardadas = []
  for (const t of tarifas)
    guardadas.push(
      await prisma.supplierPricing.create({
        data: {
          supplierId: proveedor.id,
          rawMaterialId: insumo.id,
          unit: 'KILOGRAM',
          effectiveFrom: new Date('2026-01-01'),
          ...t,
        } as never,
      }),
    )
  return { proveedor, insumo, guardadas, ids: { venueId, supplierId: proveedor.id, rawMaterialId: insumo.id } }
}
const PROGRAMADA = new Date('2099-01-15T18:00:00Z')
const REORDEN: Caso['mensaje'][number] = {
  ...{ dice: 'Es el precio que usa el reorden automático; no cambia el costo del insumo.' },
  regla: 'tests/integration/inventory/reorden-pedido-minimo-y-tarifa-vigente.integration.test.ts',
}
const nueva = { 'SupplierPricing.effectiveFrom': 'desde ese momento', 'SupplierPricing.effectiveTo': 'hasta ese momento' }

ensena(
  'set_supplier_price',
  'sube de precio con descuento por volumen y otro precio ya programado',
  ['venueId', 'supplierId', 'rawMaterialId', 'pricePerUnit'],
  async () => {
    const x = await compra([
      { pricePerUnit: 18, minimumQuantity: 10, bulkDiscount: 0.05, effectiveTo: PROGRAMADA },
      { pricePerUnit: 22, effectiveFrom: PROGRAMADA },
    ])
    const [hoy, programada] = x.guardadas
    const change = { from: { pricePerUnit: 18, unit: 'KILOGRAM' }, to: { pricePerUnit: 20, unit: 'KILOGRAM' } }
    return {
      c: mundo.c,
      pedir: { ...x.ids, pricePerUnit: 20 },
      mensaje: [
        {
          dice: '«Molinos» pasa de cobrar $18.00 a $20.00 por kg de «Harina».',
          guarda: [
            { tabla: 'SupplierPricing', es: { id: hoy.id, pricePerUnit: 18 }, de: { active: true }, a: { active: false } },
            { tabla: 'SupplierPricing', es: { active: true, ...sinVenue(x.ids) }, a: { pricePerUnit: 20, unit: 'KILOGRAM' } },
          ],
        },
        {
          dice: 'Conserva su descuento de 5 % desde 10 kg: ahí sale en $19.00.',
          guarda: { tabla: 'SupplierPricing', es: { pricePerUnit: 20 }, a: { minimumQuantity: 10, bulkDiscount: 0.05 } },
        },
        {
          dice: 'Vale desde hoy hasta el 15 de enero de 2099, cuando empieza el precio de $22.00 por kg que ya estaba programado.',
          guarda: { tabla: 'SupplierPricing', es: { pricePerUnit: 20 }, a: { effectiveTo: '2099-01-15T18:00:00' } },
        },
        REORDEN,
      ],
      datos: { ...x.ids, expectedPricingId: hoy.id, change },
      conocidos: [x.ids.venueId, programada.id, '$19.00', '$22.00'],
      interno: nueva,
      contesta: {
        ...{ ok: true, ...x.ids, change },
        message:
          '«Molinos» pasó de cobrar $18.00 a $20.00 por kg de «Harina». Conserva su descuento de 5 % desde 10 kg: ahí sale en $19.00. Vale desde hoy hasta el 15 de enero de 2099, cuando empieza el precio de $22.00 por kg que ya estaba programado.',
      },
    }
  },
)

ensena('set_supplier_price', 'su primer precio', ['venueId', 'supplierId', 'rawMaterialId', 'pricePerUnit'], async () => {
  const x = await compra([])
  const change = { from: null, to: { pricePerUnit: 17.125, unit: 'KILOGRAM' } }
  return {
    c: mundo.c,
    pedir: { ...x.ids, pricePerUnit: 17.125 },
    mensaje: [
      {
        dice: '«Molinos» cobrará $17.125 por kg de «Harina»: hoy no tiene precio.',
        guarda: {
          tabla: 'SupplierPricing',
          es: { active: true, ...sinVenue(x.ids) },
          a: { pricePerUnit: 17.125, unit: 'KILOGRAM', bulkDiscount: null },
        },
      },
      {
        dice: 'Vale desde hoy, sin fecha de término.',
        guarda: { tabla: 'SupplierPricing', es: { active: true }, a: { effectiveTo: null } },
      },
      REORDEN,
    ],
    datos: { ...x.ids, expectedPricingId: 'sin-precio', change },
    conocidos: [x.ids.venueId, 1],
    interno: nueva,
    contesta: {
      ...{ ok: true, ...x.ids, change },
      message: '«Molinos» ya cobra $17.125 por kg de «Harina». Vale desde hoy, sin fecha de término.',
    },
  }
})

ensena(
  'set_supplier_price',
  'el precio estaba en otra unidad: pierde su descuento',
  ['venueId', 'supplierId', 'rawMaterialId', 'pricePerUnit'],
  async () => {
    const x = await compra([{ pricePerUnit: 400, unit: 'BAG', minimumQuantity: 4, bulkDiscount: 0.1 }])
    const [hoy] = x.guardadas
    const change = { from: { pricePerUnit: 400, unit: 'BAG' }, to: { pricePerUnit: 20, unit: 'KILOGRAM' } }
    return {
      c: mundo.c,
      pedir: { ...x.ids, pricePerUnit: 20 },
      mensaje: [
        {
          dice: '«Molinos» pasa de cobrar $400.00 por bolsa a $20.00 por kg de «Harina».',
          guarda: [
            { tabla: 'SupplierPricing', es: { id: hoy.id, pricePerUnit: 400, unit: 'BAG' }, de: { active: true }, a: { active: false } },
            { tabla: 'SupplierPricing', es: { active: true, ...sinVenue(x.ids) }, a: { pricePerUnit: 20, unit: 'KILOGRAM' } },
          ],
        },
        {
          dice: 'Ya no tendrá su descuento de 10 % desde 4 bolsas, porque era por bolsa.',
          guarda: { tabla: 'SupplierPricing', es: { pricePerUnit: 20 }, a: { minimumQuantity: 1, bulkDiscount: null } },
        },
        {
          dice: 'Vale desde hoy, sin fecha de término.',
          guarda: { tabla: 'SupplierPricing', es: { pricePerUnit: 20 }, a: { effectiveTo: null } },
        },
        REORDEN,
      ],
      datos: { ...x.ids, expectedPricingId: hoy.id, change },
      conocidos: [x.ids.venueId],
      interno: nueva,
      contesta: {
        ...{ ok: true, ...x.ids, change },
        message:
          '«Molinos» pasó de cobrar $400.00 por bolsa a $20.00 por kg de «Harina». Ya no tiene su descuento de 10 % desde 4 bolsas, porque era por bolsa. Vale desde hoy, sin fecha de término.',
      },
    }
  },
)

it('🔴 set_supplier_price · el precio se compara como se guarda: repetirlo con más decimales no abre otra tarifa', async () => {
  const x = await compra([{ pricePerUnit: 0.33333333 }])
  const contesto = await mundo.c.call('set_supplier_price', { ...x.ids, pricePerUnit: 1 / 3 })
  const precio = { pricePerUnit: 0.33333333, unit: 'KILOGRAM' }
  expect(contesto).toMatchObject({ ok: true, change: { from: precio, to: precio } })
  expect(contesto.requiresConfirmation).toBeUndefined()
  expect(await prisma.supplierPricing.count({ where: { supplierId: x.ids.supplierId } })).toBe(1)
})

it('set_supplier_price · si programan otro precio o le quitan el descuento antes del «sí», no lo cambia', async () => {
  const x = await compra([{ pricePerUnit: 18, minimumQuantity: 10, bulkDiscount: 0.05 }])
  const pedir = { ...x.ids, pricePerUnit: 20 }
  await comprobarQueSeDetiene(mundo.c, 'set_supplier_price', {
    pedir,
    entretanto: () => prisma.supplierPricing.update({ where: { id: x.guardadas[0].id }, data: { bulkDiscount: null } }),
  })
  await comprobarQueSeDetiene(mundo.c, 'set_supplier_price', {
    pedir,
    entretanto: () =>
      prisma.supplierPricing.create({ data: { ...sinVenue(x.ids), unit: 'KILOGRAM', pricePerUnit: 25, effectiveFrom: PROGRAMADA } }),
  })
})

// ─── Puesto de una persona ─────────────────────────────────────────────────────────────────────────────────
const HOY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(new Date())
const enPalabras = (fecha: string) =>
  new Intl.DateTimeFormat('es-MX', { timeZone: 'UTC', dateStyle: 'long' }).format(new Date(`${fecha}T12:00:00Z`))
const puesto = (name: string, tracksAttendanceDefault: boolean) =>
  prisma.staffPosition.create({ data: { venueId: mundo.m.venueId, name, suggestedRole: 'WAITER', tracksAttendanceDefault } })
const CHECA = 'Checa entrada y salida: sale en Turnos, Puntualidad y Nómina.'
const NO_CHECA = 'No checa entrada y salida: no sale en Turnos, Puntualidad ni Nómina, salvo que llegue a checar.'

/** Un puesto para Ana, con lo que se le dice y lo que queda guardado. */
const asigna = (
  p: { id: string; name: string },
  o: { relation: WorkRelation | null; comoSeDice: string; checa: boolean; dice?: string; fecha?: string; pedir?: object },
) => {
  const { venueId, ana, owner } = mundo.m
  const desde = o.fecha ?? HOY
  const dice = o.dice ?? (o.checa ? CHECA : NO_CHECA)
  const como = o.relation ? `con la relación «${o.comoSeDice}»` : 'sin relación de trabajo definida'
  const fila = { venueId, staffId: ana, positionId: p.id }
  return {
    c: mundo.c,
    pedir: { ...fila, ...(o.fecha ? { fecha: o.fecha } : {}), relation: o.relation, ...o.pedir },
    mensaje: [
      {
        dice: `ana QA tendrá el puesto «${p.name}» desde el ${enPalabras(desde)}, ${como}.`,
        guarda: {
          tabla: 'StaffAssignment',
          es: { staffId: ana, positionId: p.id },
          a: { relation: o.relation, effectiveFrom: desde, effectiveTo: null },
        },
      },
      { dice, guarda: { tabla: 'StaffAssignment', es: { positionId: p.id }, a: { tracksAttendance: o.checa } } },
      { dice: 'No cambia su rol ni sus permisos.', sigueIgual: { tabla: 'StaffVenue', es: { staffId: ana, role: 'WAITER' } } },
    ],
    datos: {
      fecha: desde,
      preview: { persona: 'ana QA', puesto: p.name, relacion: o.relation ?? 'Sin definir', fecha: desde, checaEntradaYSalida: o.checa },
    },
    conocidos: [venueId, ana, p.id],
    interno: { 'StaffAssignment.createdById': [owner, 'quien lo pide'] },
    contesta: guardado => ({
      ok: true,
      asignacion: {
        ...{ id: laFila(guardado, 'StaffAssignment').id, staffId: ana, positionId: p.id, positionName: p.name },
        ...{
          relation: o.relation ?? 'Sin definir',
          effectiveFrom: desde,
          effectiveTo: null,
          tracksAttendance: o.checa,
          supersedesId: null,
        },
      },
      message: `ana QA ya tiene el puesto «${p.name}» desde el ${enPalabras(desde)}, ${como}. ${dice}`,
    }),
  } satisfies { c: unknown } & Caso
}

ensena('assign_staff_position', 'el puesto checa', ['venueId', 'staffId', 'positionId', 'relation=EMPLEADO_NOMINA'], async () =>
  asigna(await puesto('Barbero', true), { relation: 'EMPLEADO_NOMINA', comoSeDice: 'Empleado de nómina', checa: true }),
)

ensena(
  'assign_staff_position',
  'el puesto no checa, y nadie lo pidió',
  ['venueId', 'staffId', 'positionId', 'relation=ASIMILADO'],
  async () => asigna(await puesto('Socia', false), { relation: 'ASIMILADO', comoSeDice: 'Asimilado a salarios', checa: false }),
)

ensena(
  'assign_staff_position',
  'desde otro día, y aunque el puesto checa se pide que no',
  ['venueId', 'staffId', 'positionId', 'relation=RENTA_SILLA', 'fecha', 'tracksAttendance=false'],
  async () =>
    asigna(await puesto('Estilista', true), {
      ...{ relation: 'RENTA_SILLA', comoSeDice: 'Renta de silla o cabina', checa: false, fecha: '2026-12-01' },
      pedir: { tracksAttendance: false },
    }),
)

ensena(
  'assign_staff_position',
  'el puesto no checa y se pide que sí',
  ['venueId', 'staffId', 'positionId', 'relation=INDEPENDIENTE_FACTURA', 'tracksAttendance=true'],
  async () =>
    asigna(await puesto('Coach', false), {
      ...{ relation: 'INDEPENDIENTE_FACTURA', comoSeDice: 'Independiente con factura', checa: true },
      pedir: { tracksAttendance: true },
    }),
)

ensena(
  'assign_staff_position',
  'no checa en éste, pero ya sale por otro puesto',
  ['venueId', 'staffId', 'positionId', 'relation=null'],
  async () => {
    const { venueId, ana } = mundo.m
    const otro = await puesto('Recepción', true)
    await prisma.staffAssignment.create({
      data: { venueId, staffId: ana, positionId: otro.id, effectiveFrom: new Date('2026-11-01'), tracksAttendance: true },
    })
    return asigna(await puesto('Embajadora', false), {
      ...{ relation: null, comoSeDice: 'Sin definir', checa: false },
      dice: 'En este puesto no checa entrada y salida, pero sigue saliendo en Turnos, Puntualidad y Nómina por otro puesto que tiene.',
    })
  },
)

it('assign_staff_position · si el puesto deja de checar, cambia de nombre o la persona se queda sin el otro antes del «sí», no lo asigna', async () => {
  const { venueId, ana } = mundo.m
  const p = await puesto('Coach', true)
  const pedir = { venueId, staffId: ana, positionId: p.id }
  await comprobarQueSeDetiene(mundo.c, 'assign_staff_position', {
    pedir,
    entretanto: () => prisma.staffPosition.update({ where: { id: p.id }, data: { tracksAttendanceDefault: false } }),
  })
  await comprobarQueSeDetiene(mundo.c, 'assign_staff_position', {
    pedir,
    entretanto: () => prisma.staffPosition.update({ where: { id: p.id }, data: { name: 'Coach titular' } }),
  })
  const otro = await puesto('Recepción', true)
  const suyo = await prisma.staffAssignment.create({
    data: { venueId, staffId: ana, positionId: otro.id, effectiveFrom: new Date('2026-11-01'), tracksAttendance: true },
  })
  await comprobarQueSeDetiene(mundo.c, 'assign_staff_position', {
    pedir,
    entretanto: () => prisma.staffAssignment.delete({ where: { id: suyo.id } }),
  })
})

/** El proveedor y el insumo, que es como los guarda la tarifa. */
function sinVenue({ supplierId, rawMaterialId }: { supplierId: string; rawMaterialId: string }) {
  return { supplierId, rawMaterialId }
}
