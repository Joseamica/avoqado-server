/** hz:39ee10e9:D9 · Catálogo maestro: publicarlo e importarlo dice qué artículo cambia, en qué sucursal y de cuánto a cuánto. */
import type { Prisma } from '@prisma/client'
import * as XLSX from 'xlsx'
import { otrosQueImporta } from '@/mcp/loQueCambiaEnElCatalogo'
import { registerMasterCatalogTools } from '@/mcp/tools/masterCatalog'
import { confirmCatalogOverrideRequest, previewCatalogOverrideRequest } from '@/services/master-catalog/catalogOverride.service'
import prisma from '@/utils/prismaClient'
import { HEADERS } from '../../../unit/workers/masterCatalogXlsx.fixture'
import { type Caso, ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import { laFila, mundoDelAsistente, porDentro } from './_mundo'

const MODULO = 'MASTER_CATALOG'
let moduloNuevo: string | undefined
afterAll(async () => {
  if (!mundo.m) return
  // Un renglón ya publicado no se puede borrar suelto: se van con su sucursal y su organización.
  const { orgId, venueId, key } = mundo.m
  await prisma.activityLog.deleteMany({ where: { organizationId: orgId } })
  await prisma.commissionConfig.deleteMany({ where: { venueId } })
  await prisma.venue.delete({ where: { id: venueId } })
  await prisma.organization.delete({ where: { id: orgId } })
  await prisma.staff.deleteMany({ where: { email: { startsWith: key } } })
  if (moduloNuevo) await prisma.module.deleteMany({ where: { id: moduloNuevo, organizationModules: { none: {} } } })
  delete (mundo as { m?: unknown }).m
})
const mundo = mundoDelAsistente('catalogo', registerMasterCatalogTools)
let marca = ''
let fabricante = ''
let familia = ''
let raiz = ''
let categoria = ''
beforeAll(async () => {
  const { orgId: organizationId, owner, venueId, key } = mundo.m
  const deQuien = { organizationId, status: 'ACTIVE' as const, createdById: owner, updatedById: owner }
  const config = {
    schemaVersion: 1,
    catalogCoreEnabled: true,
    identifiersEnabled: false,
    regionalPricingEnabled: false,
    governanceMode: 'ADVISORY',
  }
  const modulo =
    (await prisma.module.findUnique({ where: { code: MODULO } })) ??
    (await prisma.module
      .create({
        data: {
          code: MODULO,
          name: 'Catálogo maestro',
          scope: 'ORGANIZATION_ONLY',
          defaultConfig: { ...config, catalogCoreEnabled: false },
        },
      })
      .then(m => ((moduloNuevo = m.id), m)))
  await prisma.organizationModule.create({ data: { organizationId, moduleId: modulo!.id, enabled: true, enabledBy: owner, config } })
  await prisma.organizationEntitlement.create({
    data: {
      ...{ organizationId, featureCode: MODULO, status: 'ACTIVE', source: 'CONTRACT', grantedById: owner, reason: 'prueba' },
      startsAt: new Date(Date.now() - 60_000),
    },
  })
  await prisma.catalogVenueRollout.create({
    data: { organizationId, venueId, governanceState: 'READY_TO_ENFORCE', createdById: owner, updatedById: owner },
  })
  await prisma.venue.update({ where: { id: venueId }, data: { name: 'Centro', type: 'RETAIL_STORE' } })
  categoria = (await prisma.menuCategory.create({ data: { venueId, name: 'Velas', slug: `velas-${key}` } })).id
  marca = (await prisma.catalogBrand.create({ data: { ...deQuien, name: 'Luz', normalizedName: 'LUZ' } })).id
  fabricante = (await prisma.catalogManufacturer.create({ data: { ...deQuien, name: 'Cera MX', normalizedName: 'CERA MX' } })).id
  raiz = (await prisma.catalogFamily.create({ data: { ...deQuien, name: 'Hogar', normalizedName: 'HOGAR' } })).id
  familia = (await prisma.catalogFamily.create({ data: { ...deQuien, parentId: raiz, name: 'Velas', normalizedName: 'VELAS' } })).id
})

const COMUN = {
  description: 'Vela de cera',
  imageUrl: 'https://cdn.example.test/vela.jpg',
  unit: 'PIECE' as const,
  satProductKey: '39112600',
  satUnitKey: 'H87',
}
let n = 0
/** Un artículo del catálogo a $90 de costo y $150 de venta, y su producto en «Centro», que cuesta $80 y se vende en $140. */
async function articulo(
  name: string,
  deLaSucursal: Partial<Prisma.ProductUncheckedCreateInput> = {},
  delCatalogo: Partial<Prisma.CatalogItemUncheckedCreateInput> = {},
) {
  const { orgId: organizationId, owner, venueId } = mundo.m
  const sku = `VELA-${++n}`
  const deQuien = { createdById: owner, updatedById: owner }
  const item = await prisma.catalogItem.create({
    data: {
      ...{ organizationId, sku, normalizedSku: sku, kind: 'RETAIL_PRODUCT', name, ...COMUN, presentationLabel: 'Pieza', status: 'ACTIVE' },
      ...{ brandId: marca, manufacturerId: fabricante, familyId: familia, taxRate: '0.16', objetoImp: '02', productType: 'REGULAR' },
      ...{ iepsMode: 'NONE', ...deQuien, ...delCatalogo },
      businessTypes: { create: { businessType: 'RETAIL_STORE' } },
      identifiers: { create: { code: sku, normalizedCode: sku, type: 'CORPORATE_SKU', status: 'ACTIVE', createdById: owner } },
      prices: {
        create: [
          { kind: 'SALE_PRICE', amount: '150', currency: 'MXN', active: true, ...deQuien },
          { kind: 'PURCHASE_COST', amount: '90', currency: 'MXN', active: true, ...deQuien },
        ],
      },
    },
  })
  const producto = await prisma.product.create({
    data: {
      ...{
        venueId,
        categoryId: categoria,
        sku,
        name,
        ...COMUN,
        type: 'REGULAR',
        price: '140',
        cost: '80',
        taxRate: '0.16',
        objetoImp: '02',
      },
      ...{ active: true, createdById: owner, ...deLaSucursal },
    },
  })
  const liga = await prisma.catalogVenueBinding.create({
    data: { organizationId, catalogItemId: item.id, venueId, productId: producto.id, status: 'LINKED', ...deQuien },
  })
  return { item, producto, liga, destino: { catalogItemId: item.id, venueId, productId: producto.id } }
}

const PUBLICA: Caso['loConfirma'] = {
  herramienta: 'confirm_catalog_publication',
  con: v => ({ publicationBatchId: v.publicationBatchId, previewToken: v.previewToken, idempotencyKey: llave }),
  borrador: ['CatalogPublicationBatch', 'CatalogPublicationLine', 'CatalogPublicationFieldDecision', 'CatalogIdempotencyRecord'],
}
/** Lo que se guarda al publicar además del producto: la copia de lo publicado, en su liga, y el aviso que sale después a las cajas. */
async function alPublicar({ liga, conocidos = [] as unknown[] }: { liga: { id: string }; conocidos?: unknown[] }) {
  const { orgId, venueId } = mundo.m
  const { revision } = await prisma.catalogVenueBinding.findUniqueOrThrow({ where: { id: liga.id } })
  const fila = await prisma.catalogVenueEventSequence.findFirst({ where: { venueId } })
  const aviso = Number(fila?.lastIssuedSequence ?? 0) + 1
  const interno: NonNullable<Caso['interno']> = {
    ...porDentro(
      'CatalogVenueBinding',
      ['managedFieldMask', 'lastPublishedManagedHash', 'productUpdatedAtObserved', 'lastPublishedManagedSnapshot'],
      'la copia de lo que se publicó, para saber después qué cambió la sucursal',
    ),
    'CatalogVenueBinding.revision': [revision + 1, 'cuántas veces ha cambiado la liga'],
    'CatalogVenueBinding.managedHashVersion': [1, 'cómo se hizo esa copia'],
    'CatalogVenueBinding.lastPublishedCatalogRevision': [1, 'qué versión del artículo se publicó'],
    'CatalogVenueOverride.decidedAt': 'cuándo se aprobó',
    CatalogPublicationOutbox: 'el aviso que sale después a las cajas: el mensaje dice que todavía no se confirma',
    'CatalogPublicationOutbox.venueSequence': [aviso, 'su turno'],
    CatalogVenueEventSequence: 'la cuenta de avisos de la sucursal',
    'CatalogVenueEventSequence.lastIssuedSequence': [aviso, 'el turno del aviso'],
  }
  return { interno, conocidos: [orgId, ...(fila ? [fila.id] : []), ...conocidos] }
}
const A_LAS_CAJAS = 'A las cajas les llega aparte: aquí todavía no se confirma.'
let llave = ''
const nuevaLlave = () => (llave = `publicar-${++n}`)
const deLaVista = (operation: string) => ({
  ...{ publicationBatchId: expect.any(String), operation, previewToken: expect.any(String), targetHash: expect.any(String) },
  ...{ expiresAt: expect.any(String), canConfirm: true },
})
/** Lo que contesta al terminar: el renglón de cada producto, en el orden en que quedaron. */
const quedo =
  (operation: string, message: string): Extract<Caso['contesta'], (...args: never[]) => unknown> =>
  guardado => ({
    ...{ publicationBatchId: laFila(guardado, 'CatalogPublicationBatch').id, operation, state: 'APPLIED', message },
    lines: guardado
      .filter(x => x.tabla === 'CatalogPublicationLine')
      .map(({ fila: { id: lineId, catalogItemId, venueId, productId } }) => ({
        lineId,
        catalogItemId,
        venueId,
        productId,
        status: 'APPLIED',
      }))
      .sort((a, b) => (String(a.lineId) < String(b.lineId) ? -1 : 1)),
  })
const NO_CAMBIA = { dice: 'Los precios de venta no cambian.', regla: 'el producto conserva su precio: lo revisa la frase de arriba' }

ensena(
  'preview_catalog_publication',
  'publicar el costo',
  ['operation=CATALOG_FIELDS_PUBLISH', 'idempotencyKey', 'targets[].catalogItemId', 'targets[].venueId', 'targets[].productId'],
  async () => {
    const { producto, liga, destino } = await articulo('Vela de vainilla')
    const pedir = { operation: 'CATALOG_FIELDS_PUBLISH', idempotencyKey: nuevaLlave(), targets: [destino] }
    return {
      c: mundo.c,
      pedir,
      mensaje: [
        {
          dice: '«Vela de vainilla» en Centro: el costo pasa de $80.00 a $90.00.',
          guarda: { tabla: 'Product', es: { id: producto.id, name: 'Vela de vainilla', price: 140 }, de: { cost: 80 }, a: { cost: 90 } },
        },
        NO_CAMBIA,
      ],
      datos: {
        ...deLaVista('CATALOG_FIELDS_PUBLISH'),
        lines: [expect.objectContaining({ ...destino, status: 'READY' })],
        changes: [{ product: 'Vela de vainilla', venue: 'Centro', values: [{ field: 'costo', from: '$80.00', to: '$90.00' }] }],
        totalChanges: 1,
      },
      contesta: quedo('CATALOG_FIELDS_PUBLISH', `Quedó publicado «Vela de vainilla» en Centro. ${A_LAS_CAJAS}`),
      ...(await alPublicar({ liga })),
      loConfirma: PUBLICA,
    }
  },
)

/** Publica todo lo del catálogo, para empezar de ahí. Devuelve el renglón que quedó. */
async function publicado(destino: { catalogItemId: string; venueId: string; productId: string }) {
  const idempotencyKey = nuevaLlave()
  const v = await mundo.c.call('preview_catalog_publication', { operation: 'CATALOG_FIELDS_PUBLISH', idempotencyKey, targets: [destino] })
  const { publicationBatchId, previewToken } = v
  const r = await mundo.c.call('confirm_catalog_publication', { publicationBatchId, previewToken, idempotencyKey, confirm: true })
  return r.lines[0].lineId as string
}

/** Publicar todo lo del catálogo menos el costo, que se queda como lo tiene la sucursal. */
const menosSuCosto = (overrideId: string) =>
  ['cost', 'description', 'imageUrl', 'name', 'satProductKey', 'satUnitKey', 'type', 'unit'].map(field =>
    field === 'cost' ? { field, decision: 'APPROVE_LOCAL_OVERRIDE', overrideId } : { field, decision: 'PUBLISH_CORPORATE' },
  )

/** Que la sucursal conserve su costo. Lo pide otra persona: quien lo pide no lo puede aprobar. */
async function pideLoSuyo(bindingId: string) {
  const { orgId: organizationId, ana, venueId } = mundo.m
  await prisma.staffVenue.updateMany({ where: { staffId: ana, venueId }, data: { role: 'MANAGER' } })
  const deAna = { organizationId, venueId, orgRole: null, actor: { type: 'HUMAN', staffId: ana, impersonating: false } } as never
  const idempotencyKey = nuevaLlave()
  const pedida = await previewCatalogOverrideRequest(deAna, {
    ...{ bindingId, idempotencyKey, requests: [{ field: 'cost', reason: 'Otro proveedor' }] },
  } as never)
  const { requestBatchId, previewToken } = pedida as { requestBatchId: string; previewToken: string }
  await confirmCatalogOverrideRequest(deAna, { requestBatchId, previewToken, idempotencyKey, confirm: true } as never)
  return (await prisma.catalogVenueOverride.findFirstOrThrow({ where: { bindingId } })).id
}

ensena(
  'preview_catalog_publication',
  'publicar varios datos y dejar uno como lo tiene la sucursal',
  [
    'operation=CATALOG_FIELDS_PUBLISH',
    'idempotencyKey',
    'targets[].catalogItemId',
    'targets[].venueId',
    'targets[].productId',
    'targets[].decisions[].field',
    'targets[].decisions[].decision=PUBLISH_CORPORATE',
    'targets[].decisions[].decision=APPROVE_LOCAL_OVERRIDE',
    'targets[].decisions[].overrideId',
  ],
  async () => {
    const { owner } = mundo.m
    const { producto, liga, destino } = await articulo('Vela de canela')
    await publicado(destino)
    await prisma.product.update({
      where: { id: producto.id },
      data: { name: 'Vela canela', description: 'Vela', unit: 'UNIT', cost: '80' },
    })
    const excepcion = await prisma.catalogVenueOverride.findUniqueOrThrow({ where: { id: await pideLoSuyo(liga.id) } })
    const decisions = menosSuCosto(excepcion.id)
    return {
      c: mundo.c,
      pedir: { operation: 'CATALOG_FIELDS_PUBLISH', idempotencyKey: nuevaLlave(), targets: [{ ...destino, decisions }] },
      mensaje: [
        {
          dice: '«Vela canela» en Centro: el nombre pasa de «Vela canela» a «Vela de canela»; también cambian la descripción y la unidad;',
          guarda: {
            tabla: 'Product',
            es: { id: producto.id, cost: 80, price: 140 },
            de: { name: 'Vela canela', description: 'Vela', unit: 'UNIT' },
            a: { name: 'Vela de canela', description: 'Vela de cera', unit: 'PIECE' },
          },
        },
        {
          dice: 'la sucursal conserva su costo de $80.00.',
          guarda: {
            tabla: 'CatalogVenueOverride',
            es: { id: excepcion.id, field: 'cost', localValue: '80.00' },
            de: { status: 'REQUESTED' },
            a: { status: 'APPROVED', decidedById: owner },
          },
        },
        NO_CAMBIA,
      ],
      datos: {
        ...deLaVista('CATALOG_FIELDS_PUBLISH'),
        lines: [expect.objectContaining(destino)],
        changes: [
          {
            ...{ product: 'Vela canela', venue: 'Centro' },
            values: [
              { field: 'descripción', from: 'Vela', to: 'Vela de cera' },
              { field: 'nombre', from: 'Vela canela', to: 'Vela de canela' },
              { field: 'unidad', from: 'unidades', to: 'piezas' },
            ],
            keptFromVenue: [{ field: 'costo', value: '$80.00' }],
          },
        ],
        totalChanges: 1,
      },
      contesta: quedo(
        'CATALOG_FIELDS_PUBLISH',
        `Quedó publicado «Vela de canela» en Centro. «Vela de canela» en Centro conserva su costo de $80.00: quedó aprobado. ${A_LAS_CAJAS}`,
      ),
      ...(await alPublicar({ liga, conocidos: ['$80.00'] })),
      loConfirma: PUBLICA,
    }
  },
)

ensena(
  'preview_catalog_publication',
  'activar un producto',
  ['operation=CATALOG_PRODUCT_ACTIVATION', 'idempotencyKey', 'targets[].catalogItemId', 'targets[].venueId', 'targets[].productId'],
  async () => {
    const { producto, liga, destino } = await articulo('Vela de lavanda', { active: false })
    await publicado(destino)
    return {
      c: mundo.c,
      pedir: { operation: 'CATALOG_PRODUCT_ACTIVATION', idempotencyKey: nuevaLlave(), targets: [destino] },
      mensaje: [
        {
          dice: 'Se activa «Vela de lavanda» en Centro; su precio hoy es $140.00.',
          guarda: {
            tabla: 'Product',
            es: { id: producto.id, name: 'Vela de lavanda', price: 140 },
            de: { active: false },
            a: { active: true },
          },
        },
      ],
      datos: {
        ...deLaVista('CATALOG_PRODUCT_ACTIVATION'),
        lines: [expect.objectContaining(destino)],
        changes: [{ product: 'Vela de lavanda', venue: 'Centro', active: { from: false, to: true }, priceToday: '$140.00' }],
        totalChanges: 1,
      },
      contesta: guardado => ({
        ...quedo(
          'CATALOG_PRODUCT_ACTIVATION',
          `Quedó activo «Vela de lavanda» en Centro; su precio hoy es $140.00. ${A_LAS_CAJAS}`,
        )(guardado),
        activated: [{ product: 'Vela de lavanda', venue: 'Centro', priceToday: '$140.00' }],
      }),
      ...(await alPublicar({ liga })),
      loConfirma: PUBLICA,
    }
  },
)

ensena(
  'preview_catalog_publication',
  'regresar lo que se publicó',
  [
    'operation=CATALOG_FIELDS_REVERSION',
    'idempotencyKey',
    'targets[].catalogItemId',
    'targets[].venueId',
    'targets[].productId',
    'targets[].sourceLineId',
  ],
  async () => {
    const { producto, liga, destino } = await articulo('Vela de rosas')
    const sourceLineId = await publicado(destino)
    return {
      c: mundo.c,
      pedir: { operation: 'CATALOG_FIELDS_REVERSION', idempotencyKey: nuevaLlave(), targets: [{ ...destino, sourceLineId }] },
      mensaje: [
        {
          dice: '«Vela de rosas» en Centro: el costo pasa de $90.00 a $80.00.',
          guarda: { tabla: 'Product', es: { id: producto.id, name: 'Vela de rosas', price: 140 }, de: { cost: 90 }, a: { cost: 80 } },
        },
        NO_CAMBIA,
      ],
      datos: {
        ...deLaVista('CATALOG_FIELDS_REVERSION'),
        lines: [expect.objectContaining(destino)],
        changes: [{ product: 'Vela de rosas', venue: 'Centro', values: [{ field: 'costo', from: '$90.00', to: '$80.00' }] }],
        totalChanges: 1,
      },
      contesta: quedo('CATALOG_FIELDS_REVERSION', `Quedó publicado «Vela de rosas» en Centro. ${A_LAS_CAJAS}`),
      ...(await alPublicar({ liga })),
      loConfirma: PUBLICA,
    }
  },
)

ensena(
  'preview_catalog_publication',
  'veinticinco de una vez: los trae todos con su nombre',
  ['operation=CATALOG_FIELDS_PUBLISH', 'idempotencyKey', 'targets[].catalogItemId', 'targets[].venueId', 'targets[].productId'],
  async () => {
    const todos = []
    for (let i = 1; i <= 25; i++) todos.push(await articulo(`Vela número ${i}`))
    return {
      c: mundo.c,
      pedir: { operation: 'CATALOG_FIELDS_PUBLISH', idempotencyKey: nuevaLlave(), targets: todos.map(t => t.destino) },
      mensaje: [
        {
          dice: 'Cambian 25 productos en 1 sucursal. Están en la lista.',
          guarda: todos.map(({ producto }) => ({
            tabla: 'Product',
            es: { id: producto.id, price: 140 },
            de: { cost: 80 },
            a: { cost: 90 },
          })),
        },
        NO_CAMBIA,
      ],
      datos: {
        ...deLaVista('CATALOG_FIELDS_PUBLISH'),
        lines: todos.map(t => expect.objectContaining(t.destino)),
        changes: todos.map(({ producto }) => ({
          ...{ product: producto.name, venue: 'Centro' },
          values: [{ field: 'costo', from: '$80.00', to: '$90.00' }],
        })),
        totalChanges: 25,
      },
      contesta: quedo('CATALOG_FIELDS_PUBLISH', `Quedaron publicados 25 productos en 1 sucursal. ${A_LAS_CAJAS}`),
      ...(await alPublicar(todos[0])),
      loConfirma: PUBLICA,
    }
  },
)

it('con algo que la sucursal cambió y nadie ha decidido, dice qué falta y no se puede publicar', async () => {
  const { producto, destino } = await articulo('Vela de pino')
  await publicado(destino)
  await prisma.product.update({ where: { id: producto.id }, data: { cost: '85', name: 'Vela pino' } })
  const vista = await mundo.c.call('preview_catalog_publication', {
    ...{ operation: 'CATALOG_FIELDS_PUBLISH', idempotencyKey: nuevaLlave(), targets: [destino] },
  })
  const falta =
    'el costo (la sucursal tiene $85.00 y el catálogo $90.00) y el nombre (la sucursal tiene «Vela pino» y el catálogo «Vela de pino»)'
  expect(vista).toMatchObject({
    canConfirm: false,
    message: `Todavía no se puede publicar. «Vela pino» en Centro: falta decidir ${falta}.`,
    changes: [{ product: 'Vela pino', venue: 'Centro', values: [], pending: falta }],
    totalChanges: 1,
  })
})

it('lo que ya está como en el catálogo no se anuncia como cambio, ni antes ni al terminar', async () => {
  const { destino } = await articulo('Vela de menta')
  await publicado(destino)
  const pedido = { operation: 'CATALOG_FIELDS_PUBLISH', idempotencyKey: nuevaLlave(), targets: [destino] }
  const vista = await mundo.c.call('preview_catalog_publication', pedido)
  expect(vista).toMatchObject({ canConfirm: true, changes: [], totalChanges: 0 })
  expect(vista.message).toBe('Nada cambia: esos productos ya están como en el catálogo.')
  const quedo = await mundo.c.call('confirm_catalog_publication', { ...PUBLICA!.con(vista), confirm: true })
  expect(quedo.message).toBe('No cambió nada: esos productos ya estaban como en el catálogo.')
})

it('🔴 el gerente le cambia el precio antes del «sí»: se activa con el suyo, y al terminar dice cuál', async () => {
  const { producto, destino } = await articulo('Vela de jazmín', { active: false })
  await publicado(destino)
  const vista = await mundo.c.call('preview_catalog_publication', {
    ...{ operation: 'CATALOG_PRODUCT_ACTIVATION', idempotencyKey: nuevaLlave(), targets: [destino] },
  })
  expect(vista.message).toBe('Se activa «Vela de jazmín» en Centro; su precio hoy es $140.00.')
  await prisma.product.update({ where: { id: producto.id }, data: { price: '120' } })
  const quedo = await mundo.c.call('confirm_catalog_publication', { ...PUBLICA!.con(vista), confirm: true })
  expect(quedo.message).toBe(`Quedó activo «Vela de jazmín» en Centro; su precio hoy es $120.00. ${A_LAS_CAJAS}`)
  expect(await prisma.product.findUniqueOrThrow({ where: { id: producto.id } })).toMatchObject({ active: true })
  // Repetirla después de otro cambio de precio: dice el de hoy, no que se haya activado con ése.
  await prisma.product.update({ where: { id: producto.id }, data: { price: '165' } })
  const otraVez = await mundo.c.call('confirm_catalog_publication', { ...PUBLICA!.con(vista), confirm: true })
  expect(otraVez.message).toContain('su precio hoy es $165.00.')
})

it('🔴 sólo se aprueba que la sucursal conserve su costo: al terminar no dice que nada cambió', async () => {
  const { producto, liga, destino } = await articulo('Vela de sándalo')
  await publicado(destino)
  await prisma.product.update({ where: { id: producto.id }, data: { cost: '80' } })
  const overrideId = await pideLoSuyo(liga.id)
  const decisions = menosSuCosto(overrideId)
  const vista = await mundo.c.call('preview_catalog_publication', {
    ...{ operation: 'CATALOG_FIELDS_PUBLISH', idempotencyKey: nuevaLlave(), targets: [{ ...destino, decisions }] },
  })
  expect(vista.message).toBe('«Vela de sándalo» en Centro: la sucursal conserva su costo de $80.00. Los precios de venta no cambian.')
  const quedo = await mundo.c.call('confirm_catalog_publication', { ...PUBLICA!.con(vista), confirm: true })
  expect(quedo.lines).toMatchObject([{ status: 'NO_CHANGE' }])
  expect(quedo.message).toBe('«Vela de sándalo» en Centro conserva su costo de $80.00: quedó aprobado.')
  expect(await prisma.catalogVenueOverride.findUniqueOrThrow({ where: { id: overrideId } })).toMatchObject({ status: 'APPROVED' })
})

it('🔴 de varios, cuenta aparte los que cambian y los que conservan lo de su sucursal', async () => {
  const targets: Array<Record<string, unknown>> = []
  for (let i = 1; i <= 4; i++) {
    const { producto, liga, destino } = await articulo(`Vela propia ${i}`)
    await publicado(destino)
    await prisma.product.update({ where: { id: producto.id }, data: { cost: '80' } })
    targets.push({ ...destino, decisions: menosSuCosto(await pideLoSuyo(liga.id)) })
  }
  const veParaTodos = async (mas: Array<Record<string, unknown>>) =>
    (
      await mundo.c.call('preview_catalog_publication', {
        ...{ operation: 'CATALOG_FIELDS_PUBLISH', idempotencyKey: nuevaLlave(), targets: [...targets, ...mas] },
      })
    ).message
  expect(await veParaTodos([])).toBe(
    'Ningún producto cambia: 4 productos en 1 sucursal conservan algo suyo. Están en la lista. Los precios de venta no cambian.',
  )
  expect(await veParaTodos([(await articulo('Vela que sí cambia')).destino])).toBe(
    'Cambia 1 producto en 1 sucursal. Además, 4 productos en 1 sucursal conservan algo suyo. Están en la lista. Los precios de venta no cambian.',
  )
})

// ── Importar por Excel ───────────────────────────────────────────────────────

const IMPORTA: Caso['loConfirma'] = {
  herramienta: 'confirm_catalog_import',
  con: v => ({ importBatchId: v.importBatchId, previewToken: v.previewToken, idempotencyKey: llave }),
  borrador: ['CatalogImportBatch', 'CatalogImportLine', 'CatalogIdempotencyRecord'],
}
type Renglon = Partial<Record<(typeof HEADERS)['Items'][number], string | number>> & {
  corporate_sku: string
  precio?: number
  costo?: number
  giro?: string
  revisiones?: { precio: number; costo: number }
}
/** El Excel como lo sube el dueño: un renglón por artículo, con su precio, su costo y su giro. */
function archivo(renglones: Renglon[], ligas: unknown[][] = []) {
  const comun = {
    ...{ operation: 'CREATE', item_kind: 'RETAIL_PRODUCT', description: COMUN.description, image_url: COMUN.imageUrl },
    ...{ brand: 'Luz', manufacturer: 'Cera MX', family: 'Hogar', subfamily: 'Velas', presentation: 'Pieza', unit: 'PIECE' },
    ...{ product_type: 'REGULAR', iva_rate: 0.16, sat_product_key: '39112600', sat_unit_key: 'H87', objeto_imp: '02', ieps_mode: 'NONE' },
  }
  const conDatos = renglones.filter(r => r.operation !== 'RETIRE')
  const hojas: Record<keyof typeof HEADERS, unknown[][]> = {
    Metadata: [
      ['documentType', 'catalog-master-import'],
      ['schemaVersion', '1'],
      ['organizationId', mundo.m.orgId],
      ['timezone', 'America/Mexico_City'],
    ],
    Items: renglones.map(r => HEADERS.Items.map(c => (r.operation === 'RETIRE' ? r[c] : { ...comun, ...r }[c]) ?? '')),
    OrganizationValues: conDatos.flatMap(r => [
      [r.corporate_sku, 'SALE_PRICE', r.precio ?? 150, 'MXN', r.revisiones?.precio ?? ''],
      [r.corporate_sku, 'PURCHASE_COST', r.costo ?? 90, 'MXN', r.revisiones?.costo ?? ''],
    ]),
    BusinessTypes: conDatos.map(r => [r.corporate_sku, r.giro ?? 'RETAIL_STORE']),
    VenueBindingRequests: ligas,
  }
  const libro = XLSX.utils.book_new()
  for (const hoja of Object.keys(HEADERS) as Array<keyof typeof HEADERS>)
    XLSX.utils.book_append_sheet(libro, XLSX.utils.aoa_to_sheet([[...HEADERS[hoja]], ...hojas[hoja]]), hoja)
  nuevaLlave()
  return {
    fileBase64: (XLSX.write(libro, { type: 'buffer', bookType: 'xlsx', compression: true, bookSST: true }) as Buffer).toString('base64'),
    originalFilename: 'catalogo.xlsx',
  }
}
const NO_SUCURSALES = {
  dice: 'Las sucursales no cambian hasta que lo publiques.',
  regla: 'importar no toca ningún producto: si lo tocara, sobraría un cambio de Product',
}
const delArchivo = {
  ...{ importBatchId: expect.any(String), canConfirm: true, previewToken: expect.any(String), targetHash: expect.any(String) },
  ...{ expiresAt: expect.any(String), errors: [], errorCount: 0, errorsTruncated: false, capacity: expect.anything(), blockingReasons: [] },
  ivaNote: expect.any(String),
}

/** Lo que trae un artículo nuevo, dato por dato, y las filas que nacen con él. */
const nuevo = (sku: string, name: string, { venta = 150, costo = 90, marca: suMarca = 'Luz', familia: suFamilia = 'Velas' } = {}) => ({
  enLaLista: {
    ...{ item: name, sku, action: 'create' },
    values: expect.arrayContaining(
      [
        ...[
          ['nombre', name],
          ['descripción', COMUN.description],
          ['foto', COMUN.imageUrl],
          ['SKU', sku],
          ['marca', suMarca],
        ],
        ...[
          ['fabricante', 'Cera MX'],
          ['familia', suFamilia],
          ['presentación', 'Pieza'],
          ['unidad', 'piezas'],
          ['tipo', 'Artículo'],
        ],
        ...[
          ['clase de artículo', 'Producto'],
          ['giros', 'RETAIL_STORE'],
          ['IEPS', 'Sin IEPS'],
          ['clave de producto del SAT', '39112600'],
        ],
        ...[
          ['clave de unidad del SAT', 'H87'],
          ['IVA histórico', '16 %'],
          ['objeto de impuesto histórico', '02'],
        ],
        ...[
          ['precio de venta', enPesos(venta)],
          ['costo', enPesos(costo)],
        ],
      ].map(([field, to]) => ({ field, from: null, to })),
    ),
  },
  guarda: [
    {
      tabla: 'CatalogItem',
      es: {
        sku,
        name,
        kind: 'RETAIL_PRODUCT',
        productType: 'REGULAR',
        unit: 'PIECE',
        taxRate: 0.16,
        iepsMode: 'NONE',
        status: 'ACTIVE',
        ...DE_LA_DUENA(),
      },
      a: {},
    },
    { tabla: 'CatalogItemPrice', es: { kind: 'SALE_PRICE', amount: venta, currency: 'MXN', active: true, ...DE_LA_DUENA() }, a: {} },
    { tabla: 'CatalogItemPrice', es: { kind: 'PURCHASE_COST', amount: costo, currency: 'MXN', active: true, ...DE_LA_DUENA() }, a: {} },
  ],
})
const DE_LA_DUENA = () => ({ createdById: mundo.m.owner, updatedById: mundo.m.owner })
const enPesos = (n: number) => `$${n.toFixed(2)}`
const delArticulo = (): Caso['interno'] => ({
  ...porDentro('CatalogItem', ['normalizedSku', 'description', 'imageUrl', 'presentationLabel'], 'lo que trae el archivo; va en `changes`'),
  ...porDentro('CatalogItem', ['satProductKey', 'satUnitKey', 'objetoImp'], 'lo que trae el archivo; va en `changes`'),
  'CatalogItem.invariantVersion': [3, 'la cuenta de cambios de sus partes'],
  CatalogIdentifier: 'su SKU, como código',
  'CatalogIdentifier.status': ['ACTIVE', 'su SKU, vigente'],
  'CatalogIdentifier.createdById': [mundo.m.owner, 'quien lo importa'],
  CatalogItemBusinessType: 'su giro; va en `changes`',
})
const importado =
  (message: string): Extract<Caso['contesta'], (...args: never[]) => unknown> =>
  guardado => ({
    ...{ importBatchId: laFila(guardado, 'CatalogImportBatch').id, state: 'APPLIED', message },
    appliedItemIds: guardado
      .filter(x => x.tabla === 'CatalogImportLine' && x.fila.sourceSheet === 'Items')
      .sort((a, b) => Number(a.fila.sourceRow) - Number(b.fila.sourceRow))
      .map(x => x.fila.catalogItemId),
  })

ensena('preview_catalog_import', 'un artículo nuevo con su marca y familia nuevas', ['fileBase64', 'originalFilename'], async () => {
  const jabon = nuevo('JABON-1', 'Jabón de avena', { venta: 60, costo: 25, marca: 'Espuma', familia: 'Jabones' })
  return {
    c: mundo.c,
    pedir: archivo([{ corporate_sku: 'JABON-1', name: 'Jabón de avena', precio: 60, costo: 25, brand: 'Espuma', subfamily: 'Jabones' }]),
    mensaje: [
      { dice: 'Se agrega «Jabón de avena» (JABON-1), con precio de venta de $60.00 y costo de $25.00.', guarda: jabon.guarda },
      {
        dice: 'También se crean la marca «Espuma» y la familia «Jabones».',
        guarda: [
          { tabla: 'CatalogBrand', es: { name: 'Espuma', status: 'ACTIVE', ...DE_LA_DUENA() }, a: {} },
          { tabla: 'CatalogFamily', es: { name: 'Jabones', status: 'ACTIVE', ...DE_LA_DUENA() }, a: {} },
        ],
      },
      NO_SUCURSALES,
    ],
    datos: { ...delArchivo, changes: [jabon.enLaLista], totalChanges: 1, newReferences: ['marca Espuma', 'familia Jabones'] },
    contesta: importado('Quedó importado en el catálogo: 1 artículo nuevo. Las sucursales no cambian hasta que lo publiques.'),
    interno: {
      ...delArticulo(),
      ...porDentro('CatalogBrand', ['normalizedName'], 'su nombre, para buscarla'),
      ...porDentro('CatalogFamily', ['normalizedName'], 'su nombre, para buscarla'),
    },
    conocidos: [mundo.m.owner, mundo.m.orgId, fabricante, raiz],
    loConfirma: IMPORTA,
  }
})

ensena(
  'preview_catalog_import',
  'cambiar un artículo que ya está, y ligarlo a una sucursal',
  ['fileBase64', 'originalFilename'],
  async () => {
    const { item, producto } = await articulo('Vela de miel')
    return {
      c: mundo.c,
      pedir: archivo(
        [
          {
            ...{ operation: 'UPDATE', catalog_item_id: item.id, expected_revision: 1, corporate_sku: item.sku },
            ...{
              name: 'Vela de miel y canela',
              description: 'Vela grande',
              giro: 'JEWELRY',
              precio: 160,
              costo: 95,
              revisiones: { precio: 1, costo: 1 },
            },
          },
        ],
        [[item.sku, mundo.m.venueId, 'LINK', producto.id, '', '', '', '']],
      ),
      mensaje: [
        {
          dice: `«Vela de miel» (${item.sku}): el nombre pasa de «Vela de miel» a «Vela de miel y canela», el precio de venta pasa de $150.00 a $160.00 y el costo pasa de $90.00 a $95.00; también cambian la descripción y los giros.`,
          guarda: [
            {
              tabla: 'CatalogItem',
              es: { id: item.id, status: 'ACTIVE' },
              de: { name: 'Vela de miel', description: 'Vela de cera' },
              a: { name: 'Vela de miel y canela', description: 'Vela grande' },
            },
            ...(
              [
                ['SALE_PRICE', 150, 160],
                ['PURCHASE_COST', 90, 95],
              ] as const
            ).map(([kind, antes, ahora]) => ({
              tabla: 'CatalogItemPrice',
              es: { catalogItemId: item.id, kind, currency: 'MXN', active: true },
              de: { amount: antes },
              a: { amount: ahora },
            })),
            { tabla: 'CatalogItemBusinessType', es: { catalogItemId: item.id, businessType: 'RETAIL_STORE' }, a: null },
            { tabla: 'CatalogItemBusinessType', es: { catalogItemId: item.id, businessType: 'JEWELRY' }, a: {} },
          ],
        },
        { dice: 'El archivo pide ligar 1 producto de sucursal: eso no se hace aquí.', regla: 'no cambia ninguna liga: sobraría un cambio' },
        NO_SUCURSALES,
      ],
      datos: {
        ...delArchivo,
        changes: [
          {
            ...{ item: 'Vela de miel', sku: item.sku, action: 'update' },
            values: [
              { field: 'nombre', from: 'Vela de miel', to: 'Vela de miel y canela' },
              { field: 'descripción', from: 'Vela de cera', to: 'Vela grande' },
              { field: 'giros', from: 'RETAIL_STORE', to: 'JEWELRY' },
              { field: 'precio de venta', from: '$150.00', to: '$160.00' },
              { field: 'costo', from: '$90.00', to: '$95.00' },
            ],
          },
        ],
        totalChanges: 1,
      },
      contesta: importado('Quedó importado en el catálogo: 1 actualizado. Las sucursales no cambian hasta que lo publiques.'),
      interno: {
        'CatalogItem.invariantVersion': [8, 'la cuenta de cambios de sus partes'],
        CatalogIdentifier: 'su SKU, que no cambia',
      },
      conocidos: [
        mundo.m.owner,
        mundo.m.orgId,
        (await prisma.catalogIdentifier.findFirstOrThrow({ where: { catalogItemId: item.id } })).id,
      ],
      loConfirma: IMPORTA,
    }
  },
)

ensena('preview_catalog_import', 'retirar un artículo', ['fileBase64', 'originalFilename'], async () => {
  const { item, liga } = await articulo('Vela de coco')
  await prisma.catalogVenueBinding.delete({ where: { id: liga.id } })
  return {
    c: mundo.c,
    pedir: archivo([{ operation: 'RETIRE', catalog_item_id: item.id, expected_revision: 1, corporate_sku: item.sku }]),
    mensaje: [
      {
        dice: `Se retira «Vela de coco» (${item.sku}) del catálogo, y ya no se puede regresar.`,
        guarda: { tabla: 'CatalogItem', es: { id: item.id, name: 'Vela de coco' }, de: { status: 'ACTIVE' }, a: { status: 'RETIRED' } },
      },
      NO_SUCURSALES,
    ],
    datos: { ...delArchivo, changes: [{ item: 'Vela de coco', sku: item.sku, action: 'retire', values: [] }], totalChanges: 1 },
    contesta: importado('Quedó importado en el catálogo: 1 retirado. Las sucursales no cambian hasta que lo publiques.'),
    interno: {
      'CatalogItem.revision': [2, 'la cuenta de sus cambios'],
      'CatalogItem.invariantVersion': [4, 'la cuenta de cambios de sus partes'],
      'CatalogIdentifier.status': ['RETIRED', 'su SKU, retirado con él'],
    },
    conocidos: [mundo.m.owner, (await prisma.catalogIdentifier.findFirstOrThrow({ where: { catalogItemId: item.id } })).id],
    loConfirma: IMPORTA,
  }
})

ensena(
  'preview_catalog_import',
  'cincuenta y dos de una vez: dice cuántos faltan y se pueden pedir',
  ['fileBase64', 'originalFilename'],
  async () => {
    const todos = Array.from({ length: 52 }, (_, i) => ({ sku: `CAJA-${i + 10}`, name: `Caja ${i + 10}`, venta: 200 + i, costo: 100 + i }))
    return {
      c: mundo.c,
      pedir: archivo(todos.map(t => ({ corporate_sku: t.sku, name: t.name, precio: t.venta, costo: t.costo }))),
      mensaje: [
        {
          dice: 'El archivo trae 52 artículos: 52 nuevos. La lista enseña los primeros 50; faltan 2, que se pueden pedir antes de confirmar.',
          guarda: todos.flatMap(t => nuevo(t.sku, t.name, t).guarda),
        },
        NO_SUCURSALES,
      ],
      datos: { ...delArchivo, changes: todos.slice(0, 50).map(t => nuevo(t.sku, t.name, t).enLaLista), totalChanges: 52, totalPages: 2 },
      contesta: importado('Quedó importado en el catálogo: 52 artículos nuevos. Las sucursales no cambian hasta que lo publiques.'),
      interno: delArticulo(),
      conocidos: [mundo.m.owner, mundo.m.orgId, marca, fabricante, familia],
      loConfirma: IMPORTA,
    }
  },
)

it('🔴 los que no cupieron se piden antes de confirmar, con lo que cambia de cada uno', async () => {
  const todos = Array.from({ length: 51 }, (_, i) => ({ sku: `FRASCO-${i + 10}`, name: `Frasco ${i + 10}`, venta: 80 + i, costo: 40 + i }))
  const vista = await mundo.c.call(
    'preview_catalog_import',
    archivo(todos.map(t => ({ corporate_sku: t.sku, name: t.name, precio: t.venta, costo: t.costo }))),
  )
  const pagina = (page: number, importBatchId = vista.importBatchId) => mundo.c.call('get_catalog_import_changes', { importBatchId, page })
  expect((await pagina(1)).changes).toEqual(vista.changes)
  const ultimo = todos[50]
  expect(await pagina(2)).toEqual({
    ...{ ok: true, page: 2, totalPages: 2, totalChanges: 51 },
    changes: [nuevo(ultimo.sku, ultimo.name, ultimo).enLaLista],
  })
  const NO_ESTA = { ok: false, error: 'No encontramos esa vista previa: sube el archivo otra vez.' }
  expect(await pagina(1, 'no-existe')).toEqual(NO_ESTA)
  // 🔴 Lo que propone un archivo sólo lo ve quien lo subió, en su organización: igual que en el panel.
  const loVe = (organizationId: string, staffId: string) =>
    otrosQueImporta({ organizationId, actor: { type: 'HUMAN', staffId, impersonating: false } }, vista.importBatchId, 1)
  expect(await loVe(mundo.m.orgId, mundo.m.owner)).toMatchObject({ ok: true, totalChanges: 51 })
  expect(await loVe(mundo.m.orgId, mundo.m.ana)).toEqual(NO_ESTA)
  expect(await loVe('otra-organizacion', mundo.m.owner)).toEqual(NO_ESTA)
  expect((await mundo.c.call('confirm_catalog_import', { ...IMPORTA!.con(vista), confirm: true })).state).toBe('APPLIED')
  expect(await pagina(2)).toMatchObject({ ok: false, error: 'Ese archivo ya se importó.' })
})

it('🔴 dos descripciones largas que sólo cambian al final: no dice que queda igual, y enseña dónde cambian', async () => {
  const igual = 'Vela de cera de soya hecha a mano, con mecha de algodón y aroma suave para la sala. '.repeat(3)
  const { item } = await articulo('Vela larga', {}, { description: `${igual}Dura 20 horas.` })
  const vista = await mundo.c.call(
    'preview_catalog_import',
    archivo([
      {
        ...{ operation: 'UPDATE', catalog_item_id: item.id, expected_revision: 1, corporate_sku: item.sku, name: item.name },
        ...{ description: `${igual}Dura 45 horas.`, revisiones: { precio: 1, costo: 1 } },
      },
    ]),
  )
  expect(vista.message).toContain(`«Vela larga» (${item.sku}): cambia la descripción.`)
  expect(vista.changes[0].values).toEqual([
    {
      field: 'descripción',
      from: expect.stringMatching(/^….{1,120}Dura 20 horas\.$/),
      to: expect.stringMatching(/^….{1,120}Dura 45 horas\.$/),
    },
  ])
})

it('un archivo con errores dice cuántos y no se puede importar', async () => {
  const vista = await mundo.c.call('preview_catalog_import', archivo([{ corporate_sku: 'MAL-1', name: '', unit: 'PIEZAS' }]))
  expect(vista).toMatchObject({ canConfirm: false, changes: [], totalChanges: 0 })
  expect(vista.message).toBe(`El archivo tiene ${vista.errorCount} errores y no se puede importar. Corrígelo y súbelo otra vez.`)
  expect(vista.errorCount).toBeGreaterThan(1)
})
