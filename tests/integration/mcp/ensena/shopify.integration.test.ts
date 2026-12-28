/** hz:39ee10e9:D9 · Lo que toca la sincronización con Shopify: resolver una diferencia, elegir y aplicar la conexión, y pasar un producto a receta. */
import type { FiltroVistaPrevia } from '@/services/commerce-channels/shopify/shopify.connect.service'
import { registerRecipeTools } from '@/mcp/tools/recipes'
import { registerShopifyTools } from '@/mcp/tools/shopify'
import * as connectService from '@/services/commerce-channels/shopify/shopify.connect.service'
import { createTokenCipher } from '@/lib/token-encryption'
import prisma from '@/utils/prismaClient'
import { type Caso, comprobarQueSeDetiene, type Efecto, ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import { agregarProductoShopify, type EscenarioShopify, TOKEN_DE_PRUEBA } from '../../shopify/fixtures'
import { mundoDelAsistente } from './_mundo'

/** Lo que Shopify dice tener ahora. Nada sale a internet. */
const mockShopify = { available: 4, committed: 1 }
jest.mock('@/services/commerce-channels/shopify/shopify.mirror.service', () => {
  const real = jest.requireActual('@/services/commerce-channels/shopify/shopify.mirror.service')
  return {
    ...real,
    fetchLevels: async (_tienda: unknown, items: Array<{ inventoryItemId: string; shopifyLocationId: string }>) => ({
      ok: true,
      data: new Map(items.map(i => [real.levelKey(i.shopifyLocationId, i.inventoryItemId), { kind: 'OK', ...mockShopify }])),
    }),
  }
})

const limpiar = async () => {
  const venueId = mundo.m.venueId
  for (const tabla of [
    'shopifyStockOutbox',
    'shopifyReviewItem',
    'shopifyImportIssue',
    'shopifyVariantLink',
    'shopifyLocationLink',
  ] as const)
    await (prisma[tabla] as any).deleteMany({ where: { venueId } })
  await prisma.shopifyStore.deleteMany({ where: { organizationId: mundo.m.orgId } })
  await prisma.recipe.deleteMany({ where: { product: { venueId } } })
  await prisma.rawMaterial.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId, name: { startsWith: 'S-' } } })
}
afterAll(async () => {
  if (mundo.m) await limpiar()
})
const mundo = mundoDelAsistente('shopify', (s, scope) => {
  registerShopifyTools(s, scope)
  registerRecipeTools(s, scope)
})
beforeEach(limpiar)

let n = 0
/** La tienda de Shopify ligada a la sucursal, en esa fase. */
const tienda = async (status: 'ACTIVE' | 'REVIEWING') => {
  const { orgId, venueId, owner } = mundo.m
  const slug = `ensena-shopify-${++n}-${Date.now()}`
  const store = await prisma.shopifyStore.create({
    data: {
      ...{ organizationId: orgId, shopDomain: `${slug}.myshopify.com`, appKey: 'PILOTO', scopes: 'read_products' },
      accessTokenCiphertext: createTokenCipher('SHOPIFY_TOKEN_KEY').encrypt(TOKEN_DE_PRUEBA),
    },
  })
  const link = await prisma.shopifyLocationLink.create({
    data: { storeId: store.id, venueId, shopifyLocationId: 'gid://shopify/Location/1', locationName: 'Tienda Centro', status },
  })
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: slug, slug } })
  const { shopDomain } = store
  return {
    ...{ organizationId: orgId, venueId, staffId: owner, categoryId: categoria.id, storeId: store.id, locationLinkId: link.id, shopDomain },
    ...{ productId: '', inventoryId: '', variantLinkId: '', huella: `${shopDomain}|Tienda Centro|${link.id}|1|1` },
  }
}
type Tienda = EscenarioShopify & { huella: string }
/** Un producto ligado: lo que hay en Avoqado y lo que Shopify tenía al importar. */
const ligado = async (
  t: Tienda,
  name: string,
  stock: number,
  o: { shopify?: number; nuevo?: boolean; pareja?: object; iniciado?: boolean } = {},
) => {
  const p = await agregarProductoShopify(t, { stock, createdProduct: o.nuevo, initialized: !!o.iniciado })
  const { sku } = await prisma.product.update({ where: { id: p.productId }, data: { name: `S-${name}` } })
  const pareja = await prisma.shopifyVariantLink.update({
    where: { productId: p.productId },
    data: { importedAvailable: o.shopify ?? null, ...o.pareja },
  })
  return { ...p, id: p.productId, name: `S-${name}`, sku, variantLinkId: pareja.id, pareja }
}
const eligio = (choice: 'AVOQADO' | 'SHOPIFY', avoqado: number, shopify: number) => ({
  ...{ connectChoice: choice, connectChoiceGeneration: 1, connectChoiceTokenVersion: 1, connectChoiceById: mundo.m.owner },
  ...{ connectSeenAvoqadoQty: avoqado, connectSeenShopifyQty: shopify },
})
const envio = (t: Tienda, productId: string, status: 'PENDING' | 'DEAD_LETTER', delta = -1) =>
  prisma.shopifyStockOutbox.create({
    data: { venueId: t.venueId, locationLinkId: t.locationLinkId, generation: 1, productId, delta, status },
  })
const diferencia = (productId: string, avoqadoQty: number, shopifyQty: number) =>
  prisma.shopifyReviewItem.create({
    data: { venueId: mundo.m.venueId, productId, reason: 'INCIERTO', avoqadoQty, shopifyQty, suggestion: 'SHOPIFY' },
  })

// ─── Resolver una diferencia ───────────────────────────────────────────────────────────────────────────────
const internoDeResolver = (): Caso['interno'] => ({
  'ShopifyReviewItem.resolvedById': [mundo.m.owner, 'quien lo pide'],
  'ShopifyReviewItem.resolvedAt': 'cuándo se resolvió',
  'ShopifyReviewItem.atorados': 'cuántos envíos se descartaron, que ya se dijo',
  'ShopifyReviewItem.resolutionOutboxId': 'el envío que ya se dijo',
  'ShopifyVariantLink.mirrorAvailable': 'lo que Shopify dice tener, que ya se dijo',
  'ShopifyVariantLink.mirrorCommitted': 'lo que Shopify ya tiene apartado en sus pedidos: así lo contestó',
  'ShopifyVariantLink.mirrorAt': 'cuándo se leyó de Shopify',
  'ShopifyVariantLink.committedAt': 'cuándo se leyó de Shopify',
  'ShopifyVariantLink.suspendedAt': 'desde cuándo estaba en pausa',
  'ShopifyStockOutbox.processedAt': 'cuándo se descartó',
  'ShopifyStockOutbox.lastError': 'por qué se descartó',
  'InventoryMovement.inventoryId': 'las existencias de las que ya se habló',
  'InventoryMovement.reason': 'de dónde salió el ajuste',
  'InventoryMovement.createdBy': 'quien lo pide',
})
const resuelta = (id: string, choice: string): Efecto => ({
  ...{ tabla: 'ShopifyReviewItem', es: { id }, de: { status: 'OPEN' }, a: { status: 'RESOLVED', choice } },
})

ensena(
  'shopify_review_resolve',
  'gana Shopify, con dos envíos atorados y la sincronización en pausa',
  ['venueId', 'reviewId', 'choice=SHOPIFY'],
  async () => {
    const t = await tienda('ACTIVE')
    const p = await ligado(t, 'Camisa', 5, { iniciado: true, pareja: { suspendedReason: 'NIVEL_INEXISTENTE', suspendedAt: new Date() } })
    await envio(t, p.id, 'DEAD_LETTER')
    await envio(t, p.id, 'DEAD_LETTER')
    const r = await diferencia(p.id, 5, 4)
    const mensaje: Caso['mensaje'] = [
      {
        dice: 'Las existencias de «S-Camisa» en Avoqado pasan de 5 a 4, como dice Shopify.',
        guarda: [
          { tabla: 'Inventory', es: { productId: p.id }, de: { currentStock: 5 }, a: { currentStock: 4 } },
          { tabla: 'InventoryMovement', es: { type: 'ADJUSTMENT' }, a: { quantity: -1, previousStock: 5, newStock: 4 } },
          resuelta(r.id, 'SHOPIFY'),
        ],
      },
      {
        dice: 'Se descartan 2 envíos a Shopify que estaban atorados.',
        guarda: {
          ...{ tabla: 'ShopifyStockOutbox', es: { productId: p.id }, cuantas: 2 },
          ...{ de: { status: 'DEAD_LETTER' }, a: { status: 'DISCARDED' } },
        },
      },
      {
        dice: 'Su sincronización con Shopify, que estaba en pausa, se reanuda.',
        guarda: {
          ...{ tabla: 'ShopifyVariantLink', es: { productId: p.id } },
          ...{ de: { suspendedReason: 'NIVEL_INEXISTENTE' }, a: { suspendedReason: null } },
        },
      },
    ]
    return {
      c: mundo.c,
      pedir: { venueId: t.venueId, reviewId: r.id, choice: 'SHOPIFY' },
      mensaje,
      datos: {
        ...{ venueId: t.venueId, reviewId: r.id, choice: 'SHOPIFY', producto: 'S-Camisa', sku: p.sku, avoqado: '5', shopify: 4 },
        ...{ sugerencia: 'SHOPIFY', quedara: '4', cambio: 'Avoqado 5 → 4', expectedAvoqadoQty: '5', expectedShopifyQty: 4 },
        ...{ enviosAtorados: 2, sincronizacionEnPausa: true, explicacion: mensaje.map(x => x.dice).join(' ') },
      },
      conocidos: [t.venueId, mundo.m.owner, p.inventoryId, mockShopify.committed],
      interno: internoDeResolver(),
      contesta: {
        ...{ ok: true, reviewId: r.id, eleccion: 'SHOPIFY', estado: 'RESUELTO' },
        mensaje:
          'Las existencias de «S-Camisa» en Avoqado pasaron de 5 a 4, como dice Shopify. Se descartaron 2 envíos que estaban atorados. Su sincronización con Shopify, que estaba en pausa, se reanudó.',
      },
    }
  },
)

ensena(
  'shopify_review_resolve',
  'gana Avoqado: se le manda la diferencia a Shopify',
  ['venueId', 'reviewId', 'choice=AVOQADO'],
  async () => {
    const t = await tienda('ACTIVE')
    const p = await ligado(t, 'Gorra', 7, { iniciado: true })
    const r = await diferencia(p.id, 7, 4)
    const dice = 'Se le manda a Shopify sumar 3 «S-Gorra», para que pase de 4 a 7 como dice Avoqado. Tarda unos segundos.'
    return {
      c: mundo.c,
      pedir: { venueId: t.venueId, reviewId: r.id, choice: 'AVOQADO' },
      mensaje: [
        {
          dice,
          guarda: [{ tabla: 'ShopifyStockOutbox', es: { productId: p.id }, a: { delta: 3, status: 'PENDING' } }, resuelta(r.id, 'AVOQADO')],
        },
      ],
      datos: {
        ...{ venueId: t.venueId, reviewId: r.id, choice: 'AVOQADO', producto: 'S-Gorra', sku: p.sku, avoqado: '7', shopify: 4 },
        ...{ sugerencia: 'SHOPIFY', quedara: '7', cambio: 'Shopify 4 → 7, se envía 3', expectedAvoqadoQty: '7', expectedShopifyQty: 4 },
        ...{ enviosAtorados: 0, sincronizacionEnPausa: false, explicacion: dice },
      },
      conocidos: [t.venueId, t.locationLinkId, p.variantLinkId, mundo.m.owner, mockShopify.committed, 1],
      interno: {
        ...internoDeResolver(),
        'ShopifyStockOutbox.generation': 'de qué conexión es',
        'ShopifyStockOutbox.scheduledAt': 'cuándo sale',
        'ShopifyStockOutbox.locationLinkId': 'la conexión de esa sucursal',
      },
      contesta: {
        ...{ ok: true, reviewId: r.id, eleccion: 'AVOQADO', estado: 'ENVIO_PENDIENTE' },
        mensaje: 'Quedó por mandarse a Shopify sumar 3 «S-Gorra», para que pase de 4 a 7 como dice Avoqado. Tarda unos segundos.',
      },
    }
  },
)

it('shopify_review_resolve · si se atora otro envío o cambian las existencias antes del «sí», no resuelve', async () => {
  const t = await tienda('ACTIVE')
  const p = await ligado(t, 'Camisa', 5, { iniciado: true })
  const r = await diferencia(p.id, 5, 4)
  const pedir = { venueId: t.venueId, reviewId: r.id, choice: 'SHOPIFY' }
  await comprobarQueSeDetiene(mundo.c, 'shopify_review_resolve', { pedir, entretanto: () => envio(t, p.id, 'DEAD_LETTER') })
  // Con otras existencias tampoco: el servicio pone al día los números de la diferencia, que es lo que se vuelve a enseñar.
  const vista = await mundo.c.call('shopify_review_resolve', pedir)
  await prisma.inventory.update({ where: { productId: p.id }, data: { currentStock: 3 } })
  await prisma.shopifyStockOutbox.deleteMany({ where: { productId: p.id, status: 'PENDING' } })
  const contesta = await mundo.c.call('shopify_review_resolve', {
    ...{ ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken },
  })
  expect(contesta).toMatchObject({ ok: false, stale: true })
  expect(await prisma.shopifyReviewItem.findUniqueOrThrow({ where: { id: r.id } })).toMatchObject({ status: 'OPEN', shopifyQty: 4 })
  expect((await mundo.c.call('shopify_review_resolve', pedir)).message).toContain('en Avoqado pasan de 3 a 4')
})

// ─── Elegir y aplicar la conexión ──────────────────────────────────────────────────────────────────────────
const APLICA =
  'La conexión se aplica en los próximos minutos, producto por producto: los nuevos toman el número que tenga Shopify en ese momento, con lo que haya entrado y salido en Avoqado mientras se conectaba.'
const SI_CAMBIA =
  'En los que ya tenías, si antes de llegar a uno cambian sus números y hace falta elegir otra vez, ahí se detiene: lo ya aplicado se queda así.'
const DESDE_AHI = 'Desde ahí, cada venta o devolución se refleja en los dos lados.'
const REGLA = 'lo hace después el trabajador de Shopify: tests/integration/shopify/{conexion,eleccion}.integration.test.ts'
const alAplicar = (t: Tienda): Caso['mensaje'] => [
  {
    dice: APLICA,
    guarda: {
      ...{ tabla: 'ShopifyLocationLink', es: { venueId: t.venueId, status: 'REVIEWING' } },
      ...{ de: { applyRequestedAt: null }, a: { applyRequestedAt: expect.any(String), applyRequestedById: mundo.m.owner } },
    },
  },
  { dice: SI_CAMBIA, regla: REGLA },
  { dice: DESDE_AHI, regla: REGLA },
]
const elegido = (p: { id: string }, choice: string, avoqado: number, shopify: number): Efecto => ({
  ...{ tabla: 'ShopifyVariantLink', es: { productId: p.id }, de: { connectChoice: null } },
  a: { connectChoice: choice, connectSeenAvoqadoQty: avoqado, connectSeenShopifyQty: shopify },
})
const internoDeElegir = (): Caso['interno'] => ({
  'ShopifyVariantLink.connectChoiceById': [mundo.m.owner, 'quien lo pide'],
  'ShopifyVariantLink.connectChoiceGeneration': 'de qué conexión es la elección',
  'ShopifyVariantLink.connectChoiceTokenVersion': 'de qué conexión es la elección',
})
const resumenDe = async (t: Tienda, filtro: FiltroVistaPrevia = 'TODOS') =>
  (await connectService.getConnectReview({ venueId: t.venueId, offset: 0, limit: 1, filtro })).resumen
const cambio = (p: { name: string; sku: string }, eleccion: string, avoqado: string, shopify: number, texto: string) => ({
  ...{ producto: p.name, sku: p.sku, eleccion, avoqado, shopify, cambio: texto },
})
const dicho = (m: Caso['mensaje']) => ({ explicacion: m.map(x => x.dice).join(' ') })

ensena(
  'shopify_connect_apply',
  'dos productos elegidos uno por uno, y con eso se aplica',
  ['venueId', 'elecciones[].variantLinkId', 'elecciones[].choice=AVOQADO', 'elecciones[].choice=SHOPIFY'],
  async () => {
    const t = await tienda('REVIEWING')
    const a = await ligado(t, 'Camisa', 5, { shopify: 6 })
    const b = await ligado(t, 'Gorra', 9, { shopify: 4 })
    await envio(t, b.id, 'PENDING', -1)
    await ligado(t, 'Nueva', 3, { shopify: 3, nuevo: true })
    const mensaje: Caso['mensaje'] = [
      { dice: '«S-Camisa»: Shopify pasa de 6 a 5, como dice Avoqado.', guarda: elegido(a, 'AVOQADO', 5, 6) },
      {
        dice: '«S-Gorra»: Avoqado pasa de 9 a 3, lo de Shopify con lo que entró y salió en Avoqado mientras se conectaba.',
        guarda: elegido(b, 'SHOPIFY', 9, 4),
      },
      ...alAplicar(t),
    ]
    const elecciones = [
      { variantLinkId: a.variantLinkId, choice: 'AVOQADO' },
      { variantLinkId: b.variantLinkId, choice: 'SHOPIFY' },
    ]
    return {
      c: mundo.c,
      pedir: { venueId: t.venueId, elecciones },
      mensaje,
      datos: {
        ...{ venueId: t.venueId, expectedSourceFingerprint: t.huella, resumen: await resumenDe(t), faltanPorDecidir: 0 },
        cambios: [cambio(a, 'AVOQADO', '5', 6, 'Shopify 6 → 5 (Avoqado se queda en 5)'), cambio(b, 'SHOPIFY', '9', 4, 'Avoqado 9 → 3')],
        expectedElecciones: [
          { ...elecciones[0], expectedAvoqadoQty: '5', expectedShopifyQty: 6 },
          { ...elecciones[1], expectedAvoqadoQty: '9', expectedShopifyQty: 4 },
        ],
        ...dicho(mensaje),
      },
      conocidos: [t.venueId, mundo.m.owner, 1],
      interno: internoDeElegir(),
      contesta: {
        ...{ ok: true, venueId: t.venueId, solicitado: true },
        mensaje:
          'Se guardaron 2 elecciones y ya se está aplicando la conexión: las existencias se ponen por partes en los próximos minutos.',
      },
    }
  },
)

ensena(
  'shopify_connect_apply',
  '«todos» con Shopify: seis que faltan y uno que ya estaba elegido',
  ['venueId', 'todos=SHOPIFY'],
  async () => {
    const t = await tienda('REVIEWING')
    const faltan = []
    for (let i = 1; i <= 6; i++) faltan.push(await ligado(t, `Falta ${i}`, i, { shopify: i + 10 }))
    const ya = await ligado(t, 'Ya elegido', 2, { shopify: 8, pareja: eligio('AVOQADO', 2, 8) })
    const mensaje: Caso['mensaje'] = [
      {
        dice: 'En los 6 productos que faltan por elegir se queda el número de Shopify.',
        guarda: faltan.map((p, i) => elegido(p, 'SHOPIFY', i + 1, i + 11)),
      },
      {
        dice: 'También se aplica lo que ya estaba elegido en 1 producto: «S-Ya elegido»: Shopify pasa de 8 a 2, como dice Avoqado.',
        sigueIgual: { tabla: 'ShopifyVariantLink', es: { connectChoice: 'AVOQADO', connectSeenAvoqadoQty: 2, connectSeenShopifyQty: 8 } },
      },
      ...alAplicar(t),
    ]
    return {
      c: mundo.c,
      pedir: { venueId: t.venueId, todos: 'SHOPIFY' },
      mensaje,
      datos: {
        ...{ venueId: t.venueId, expectedSourceFingerprint: t.huella, todos: 'SHOPIFY', resumen: await resumenDe(t), faltanPorDecidir: 6 },
        cambios: [
          ...faltan.map((p, i) => cambio(p, 'SHOPIFY', String(i + 1), i + 11, `Avoqado ${i + 1} → ${i + 11}`)),
          { ...cambio(ya, 'AVOQADO', '2', 8, 'Shopify 8 → 2 (Avoqado se queda en 2)'), yaElegida: true },
        ],
        ...dicho(mensaje),
      },
      conocidos: [t.venueId, mundo.m.owner, 1],
      interno: internoDeElegir(),
      contesta: {
        ...{ ok: true, venueId: t.venueId, solicitado: true },
        mensaje:
          'Se guardaron 6 elecciones y ya se está aplicando la conexión: las existencias se ponen por partes en los próximos minutos.',
      },
    }
  },
)

ensena(
  'shopify_connect_apply',
  '«todos» con Avoqado y uno con decimales: se guarda lo que se puede y no se aplica',
  ['venueId', 'todos=AVOQADO'],
  async () => {
    const t = await tienda('REVIEWING')
    const a = await ligado(t, 'Camisa', 5, { shopify: 6 })
    await ligado(t, 'Queso', 2.5, { shopify: 6 })
    const mensaje: Caso['mensaje'] = [
      { dice: '«S-Camisa»: Shopify pasa de 6 a 5, como dice Avoqado.', guarda: elegido(a, 'AVOQADO', 5, 6) },
      {
        dice: '1 producto se queda por elegir, porque en Avoqado tiene decimales y Shopify sólo cuenta piezas enteras: por ahora sólo se guarda y no se aplica nada.',
        sigueIgual: { tabla: 'ShopifyLocationLink', es: { venueId: t.venueId, applyRequestedAt: null } },
      },
    ]
    return {
      c: mundo.c,
      pedir: { venueId: t.venueId, todos: 'AVOQADO' },
      mensaje,
      datos: {
        ...{ venueId: t.venueId, expectedSourceFingerprint: t.huella, todos: 'AVOQADO', resumen: await resumenDe(t), faltanPorDecidir: 2 },
        cambios: [cambio(a, 'AVOQADO', '5', 6, 'Shopify 6 → 5 (Avoqado se queda en 5)')],
        ...dicho(mensaje),
      },
      conocidos: [t.venueId, mundo.m.owner, 1],
      interno: internoDeElegir(),
      contesta: {
        ...{ ok: true, venueId: t.venueId, guardadas: 1, aplicado: false, faltanPorDecidir: 1 },
        mensaje: 'Se guardó 1 elección. Todavía falta 1 producto por elegir, así que no se aplicó nada.',
      },
    }
  },
)

ensena('shopify_connect_apply', 'sin nada por elegir: aplica lo que ya se había elegido', ['venueId'], async () => {
  const t = await tienda('REVIEWING')
  const a = await ligado(t, 'Camisa', 5, { shopify: 6, pareja: eligio('SHOPIFY', 5, 6) })
  const mensaje: Caso['mensaje'] = [
    {
      dice: 'Se aplica lo que ya estaba elegido en 1 producto: «S-Camisa»: Avoqado pasa de 5 a 6, como dice Shopify.',
      sigueIgual: {
        tabla: 'ShopifyVariantLink',
        es: { productId: a.id, connectChoice: 'SHOPIFY', connectSeenAvoqadoQty: 5, connectSeenShopifyQty: 6 },
      },
    },
    ...alAplicar(t),
  ]
  return {
    c: mundo.c,
    pedir: { venueId: t.venueId },
    mensaje,
    datos: {
      ...{ venueId: t.venueId, expectedSourceFingerprint: t.huella, resumen: await resumenDe(t) },
      cambios: [cambio(a, 'SHOPIFY', '5', 6, 'Avoqado 5 → 6')],
      ...dicho(mensaje),
    },
    conocidos: [t.venueId, mundo.m.owner],
    contesta: {
      ...{ ok: true, venueId: t.venueId, solicitado: true },
      mensaje: 'Ya se está aplicando la conexión: las existencias se ponen por partes en los próximos minutos.',
    },
  }
})

it('🔴 shopify_connect_apply · más de 200: dice cuántos se quedan con cada número, y que faltan de ver', async () => {
  const t = await tienda('REVIEWING')
  for (let i = 1; i <= 202; i++)
    await ligado(t, `Ya ${String(i).padStart(3, '0')}`, i, { shopify: i + 1, pareja: eligio(i <= 2 ? 'AVOQADO' : 'SHOPIFY', i, i + 1) })
  const a = await ligado(t, 'Zapato', 5, { shopify: 6 })
  const vista = await mundo.c.call('shopify_connect_apply', { venueId: t.venueId, todos: 'AVOQADO' })
  expect(vista.message).toContain(
    '«S-Zapato»: Shopify pasa de 6 a 5, como dice Avoqado. También se aplica lo que ya estaba elegido en 202 productos: en 200 se queda el número de Shopify y en 2 el de Avoqado. Aquí van 200 uno por uno: antes de decir que sí, pide ver los otros 3.',
  )
  expect(vista.cambios).toHaveLength(200)
  expect(vista).toMatchObject({ siguiente: 200, verLosDemas: expect.stringContaining('los otros 3 antes de pedir el «sí»') })
  // Lo de ahora va primero, aunque por su nombre iría al final.
  expect(vista.cambios[0]).toEqual(cambio(a, 'AVOQADO', '5', 6, 'Shopify 6 → 5 (Avoqado se queda en 5)'))
  expect(vista.cambios[1]).toMatchObject({ producto: 'S-Ya 001', yaElegida: true })
  // Los que faltan siguen justo donde se quedó: ninguno se salta ni se repite (Codex dinero r3 #3).
  const resto = await mundo.c.call('shopify_connect_apply', { venueId: t.venueId, todos: 'AVOQADO', desde: 200 })
  expect(resto).toMatchObject({
    ok: true,
    siguiente: null,
    mensaje: 'Del 201 al 203 de 203. Son los últimos. Aquí no se guarda ni se aplica nada.',
  })
  expect(resto.requiresConfirmation).toBeUndefined()
  expect(resto.cambios.map((x: { producto: string }) => x.producto)).toEqual(['S-Ya 200', 'S-Ya 201', 'S-Ya 202'])
  expect(new Set([...vista.cambios, ...resto.cambios].map((x: { producto: string }) => x.producto)).size).toBe(203)
  const pasado = await mundo.c.call('shopify_connect_apply', { venueId: t.venueId, todos: 'AVOQADO', desde: 203 })
  expect(pasado).toMatchObject({ cambios: [], siguiente: null, mensaje: expect.stringContaining('Ya no hay más: son 203.') })
  expect(await prisma.shopifyVariantLink.count({ where: { product: { venueId: t.venueId }, connectChoice: null } })).toBe(1)
  // Con `desde` no hay nada que confirmar; el «sí» es el de la primera vista previa.
  const conDesde = { ...vista.confirmationArguments, desde: 200, confirm: true, confirmationToken: vista.confirmationToken }
  expect(await mundo.c.call('shopify_connect_apply', conDesde)).toMatchObject({ ok: false, needsInput: true })
  expect(await prisma.shopifyVariantLink.count({ where: { product: { venueId: t.venueId }, connectChoice: null } })).toBe(1)
  const si = (v: any) =>
    mundo.c.call('shopify_connect_apply', { ...v.confirmationArguments, confirm: true, confirmationToken: v.confirmationToken })
  // Con otro nombre un producto cambia de lugar en la lista y pudo quedarse sin ver: se pide verla otra vez (Codex dinero r4 B1).
  await prisma.product.update({ where: { id: a.id }, data: { name: 'S-Abrigo' } })
  expect(await si(vista)).toMatchObject({ ok: false, needsInput: true })
  expect(await prisma.shopifyVariantLink.count({ where: { product: { venueId: t.venueId }, connectChoice: null } })).toBe(1)
  expect(await si(await mundo.c.call('shopify_connect_apply', { venueId: t.venueId, todos: 'AVOQADO' }))).toMatchObject({
    ...{ ok: true, solicitado: true },
  })
})

it('🔴 shopify_connect_apply · lo que se acaba de elegir ya no vale (se vendió una pieza en medio): pide verlo otra vez', async () => {
  const t = await tienda('REVIEWING')
  await ligado(t, 'Camisa', 10, { shopify: 6 })
  const guardar = jest.spyOn(connectService, 'saveConnectChoices').mockImplementationOnce(async i => {
    const nada = { elegidas: 0, deAvoqado: 0, nuevas: 0, nuevasDeAvoqado: 0, huella: '', filas: [] }
    i.revisar!({ ...nada, guardadas: 1, porDecidir: 1 })
    throw new Error('el ensayo no se detuvo')
  })
  const vista = await mundo.c.call('shopify_connect_apply', { venueId: t.venueId, todos: 'SHOPIFY' })
  guardar.mockRestore()
  expect(vista).toMatchObject({ ok: false, needsInput: true, question: expect.stringContaining('sus números cambiaron') })
})

it('🔴 shopify_connect_apply · se vende una pieza mientras se arma la vista previa: enseña lo que protege', async () => {
  const t = await tienda('REVIEWING')
  const a = await ligado(t, 'Camisa', 10, { shopify: 6 })
  const real = connectService.saveConnectChoices
  const guardar = jest.spyOn(connectService, 'saveConnectChoices').mockImplementationOnce(async (...x) => {
    await prisma.inventory.update({ where: { productId: a.id }, data: { currentStock: 9 } })
    return real(...x)
  })
  const vista = await mundo.c.call('shopify_connect_apply', { venueId: t.venueId, todos: 'AVOQADO' })
  guardar.mockRestore()
  expect(vista.message).toContain('«S-Camisa»: Shopify pasa de 6 a 9, como dice Avoqado.')
  expect(vista.cambios).toMatchObject([{ avoqado: '9', shopify: 6 }])
})

it('shopify_connect_apply · si se vende algo o alguien elige otra cosa antes del «sí», no guarda ni aplica', async () => {
  const t = await tienda('REVIEWING')
  const a = await ligado(t, 'Camisa', 5, { shopify: 6 })
  const vende = () => prisma.inventory.update({ where: { productId: a.id }, data: { currentStock: { decrement: 1 } } })
  await comprobarQueSeDetiene(mundo.c, 'shopify_connect_apply', {
    pedir: { venueId: t.venueId, todos: 'SHOPIFY' },
    entretanto: async () => {
      await vende()
      // La venta también deja su envío a Shopify: lo que quedaría es otro número.
      await prisma.shopifyStockOutbox.deleteMany({ where: { productId: a.id } })
    },
  })
  await prisma.shopifyVariantLink.update({ where: { productId: a.id }, data: eligio('SHOPIFY', 4, 6) })
  await comprobarQueSeDetiene(mundo.c, 'shopify_connect_apply', {
    pedir: { venueId: t.venueId },
    entretanto: () => prisma.shopifyVariantLink.update({ where: { productId: a.id }, data: eligio('AVOQADO', 4, 6) }),
  })
})

// ─── Pasar un producto a receta ────────────────────────────────────────────────────────────────────────────
const conReceta = async (productId: string, ingredientes: number) => {
  const { venueId } = mundo.m
  const ids: string[] = []
  for (let i = 0; i < ingredientes; i++) {
    const { id } = await prisma.rawMaterial.create({
      data: {
        ...{ venueId, name: `Insumo ${++n}`, sku: `I-${n}`, category: 'OTHER', unit: 'GRAM', unitType: 'WEIGHT' },
        ...{ currentStock: 100, minimumStock: 0, reorderPoint: 0, costPerUnit: 1, avgCostPerUnit: 1 },
      },
    })
    ids.push(id)
  }
  await prisma.recipe.create({
    data: {
      ...{ productId, portionYield: 1, totalCost: 1 },
      lines: { create: ids.map((rawMaterialId, displayOrder) => ({ rawMaterialId, quantity: 1, unit: 'GRAM', displayOrder })) },
    },
  })
}

ensena(
  'enable_recipe_inventory',
  'contaba piezas y se sincronizaba con Shopify: deja de hacerlo, y lo que faltaba mandar se descarta',
  ['venueId', 'productId'],
  async () => {
    const t = await tienda('ACTIVE')
    const p = await ligado(t, 'Café en grano', 10, { iniciado: true })
    await envio(t, p.id, 'PENDING')
    await conReceta(p.id, 2)
    return {
      c: mundo.c,
      pedir: { venueId: t.venueId, productId: p.id },
      mensaje: [
        {
          dice: 'Desde ahora, cada venta pagada de «S-Café en grano» descuenta los 2 ingredientes de su receta.',
          guarda: { tabla: 'Product', es: { id: p.id }, de: { inventoryMethod: 'QUANTITY' }, a: { inventoryMethod: 'RECIPE' } },
        },
        {
          dice: 'Deja de descontar sus propias existencias: quedan en 10, sin moverse.',
          sigueIgual: { tabla: 'Inventory', es: { productId: p.id, currentStock: 10 } },
        },
        {
          dice: 'Deja de sincronizar sus existencias con Shopify: lo que todavía no se le manda ya no se manda, y un envío que iba en camino puede llegar.',
          guarda: [
            {
              ...{ tabla: 'ShopifyVariantLink', es: { productId: p.id } },
              ...{ de: { suspendedReason: null }, a: { suspendedReason: 'SIN_INVENTARIO' } },
            },
            { tabla: 'ShopifyStockOutbox', es: { productId: p.id }, de: { status: 'PENDING' }, a: { status: 'DISCARDED' } },
          ],
        },
        { dice: 'No cambia las ventas anteriores ni las existencias de hoy.', regla: 'la foto de la base completa: nada más cambió' },
      ],
      datos: {
        expectedSourceFingerprint: expect.any(String),
        change: {
          ...{ productId: p.id, product: p.name },
          from: { trackInventory: true, inventoryMethod: 'QUANTITY' },
          to: { trackInventory: true, inventoryMethod: 'RECIPE' },
        },
      },
      conocidos: [t.venueId, p.name, p.pareja.shopifyProductId, p.pareja.shopifyVariantId],
      interno: {
        'ShopifyVariantLink.suspendedAt': 'desde cuándo está en pausa',
        'ShopifyStockOutbox.processedAt': 'cuándo se descartó',
        'ShopifyStockOutbox.lastError': 'por qué se descartó',
        ShopifyImportIssue: 'lo deja en la lista de productos que no se sincronizan, con su motivo',
      },
      contesta: {
        ...{ ok: true, venueId: t.venueId, productId: p.id, inventoryMethod: 'RECIPE', recipeDeductionEnabled: true, changed: true },
        message:
          'Listo: cada venta pagada de «S-Café en grano» ya descuenta su receta. Sus existencias dejaron de sincronizarse con Shopify.',
      },
    }
  },
)

ensena('enable_recipe_inventory', 'no descontaba nada y su receta trae un ingrediente', ['venueId', 'productId'], async () => {
  const { venueId } = mundo.m
  const slug = `ensena-receta-${++n}-${Date.now()}`
  const { id: categoryId } = await prisma.menuCategory.create({ data: { venueId, name: slug, slug } })
  const p = await prisma.product.create({ data: { venueId, categoryId, name: 'S-Espresso', sku: slug, price: 40 } })
  await conReceta(p.id, 1)
  return {
    c: mundo.c,
    pedir: { venueId, productId: p.id },
    mensaje: [
      {
        dice: 'Desde ahora, cada venta pagada de «S-Espresso» descuenta el ingrediente de su receta.',
        guarda: {
          ...{ tabla: 'Product', es: { id: p.id } },
          ...{ de: { trackInventory: false, inventoryMethod: null }, a: { trackInventory: true, inventoryMethod: 'RECIPE' } },
        },
      },
      { dice: 'Hoy no descuenta nada al venderse.', regla: 'es lo de antes: `trackInventory: false` en `change.from`' },
      { dice: 'No cambia las ventas anteriores ni las existencias de hoy.', regla: 'la foto de la base completa: nada más cambió' },
    ],
    datos: {
      expectedSourceFingerprint: expect.any(String),
      change: {
        ...{ productId: p.id, product: p.name },
        from: { trackInventory: false, inventoryMethod: null },
        to: { trackInventory: true, inventoryMethod: 'RECIPE' },
      },
    },
    conocidos: [venueId],
    contesta: {
      ...{ ok: true, venueId, productId: p.id, inventoryMethod: 'RECIPE', recipeDeductionEnabled: true, changed: true },
      message: 'Listo: cada venta pagada de «S-Espresso» ya descuenta su receta.',
    },
  }
})

it('enable_recipe_inventory · si el producto se liga a Shopify antes del «sí», no lo cambia sin decirlo', async () => {
  const t = await tienda('ACTIVE')
  const p = await ligado(t, 'Café', 10, { iniciado: true, pareja: { suspendedReason: 'NO_RASTREADO', suspendedAt: new Date() } })
  await conReceta(p.id, 1)
  await comprobarQueSeDetiene(mundo.c, 'enable_recipe_inventory', {
    pedir: { venueId: t.venueId, productId: p.id },
    entretanto: () => prisma.shopifyVariantLink.update({ where: { productId: p.id }, data: { suspendedReason: null, suspendedAt: null } }),
  })
})
