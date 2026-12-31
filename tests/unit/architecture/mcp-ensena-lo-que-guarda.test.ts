/**
 * hz:39ee10e9:D9 · Lo que el asistente enseña antes del «sí» se prueba contra la base, herramienta por herramienta y dato por dato.
 *
 * Una herramienta nueva que pide confirmar, o un dato (u opción) nuevo en una vieja, no entra sin su caso en `tests/integration/mcp/ensena`
 * (`ensena('<herramienta>', '<modalidad>', ['<dato>', '<dato>=<opción>'], …)`), que revisa el mensaje completo contra lo que se guardó.
 * `mcpDatosDeAntes.json` es la foto de lo que ya existía sin prueba: no se edita (su huella está aquí abajo), así que no se puede cambiar una
 * excepción por otra. De cada herramienta que ya tiene casos, `LES_FALTA` dice qué sigue sin prueba.
 */
import { createHash } from 'crypto'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { Unit } from '@prisma/client'
import ts from 'typescript'
import { z } from 'zod'

jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: new Proxy({}, { get: () => () => undefined }) }))
jest.mock('@/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }))

import { registerAllTools } from '../../../src/mcp/server'
import type { McpScope } from '../../../src/mcp/scope'
import { conFormaReal, CONFIRMAR, datosDelEsquema, datosDelPedido } from '../../__helpers__/datosDeLaHerramienta'
import deAntes from './mcpDatosDeAntes.json'

const HUELLA_DE_ANTES = '9b61ff0028ccd1627cdc5b9e800997719624a71a9a206a9c2d78373a808988ed'
/** Lo de antes que sigue sin prueba en las que ya tienen casos. SÓLO SE QUITA: agregar aquí un dato, o borrar un renglón, es haber perdido su prueba. */
const LES_FALTA: Record<string, string[]> = {
  cancel_reservation: [],
  change_store_credit_phone: [],
  // A estos dos no se puede pasar: la herramienta lo dice en vez de pedir el sí.
  change_venue_administrative_status: ['status=LIVE_DEMO', 'status=ONBOARDING'],
  confirm_catalog_import: [],
  confirm_catalog_publication: [],
  // hz:dfe25992:D22: su primer caso es el de un ajuste nuevo; lo que ya existía sigue sin prueba, completo.
  configure_reservations: (deAntes as Datos).configure_reservations.filter(dato => dato !== 'venueId'),
  // hz:37752219:D8: sus primeros casos son los de la moneda; lo demás que ya existía sigue sin prueba.
  create_customer_payment_link: (deAntes as Datos).create_customer_payment_link.filter(
    dato => !['amount', 'currency', 'customerId', 'title', 'venueId'].includes(dato),
  ),
  create_discount: ['automatic=false'],
  create_payment_link: (deAntes as Datos).create_payment_link.filter(dato => !['amount', 'currency', 'title', 'venueId'].includes(dato)),
  // Por qué se va: no cambia nada de lo que se guarda en la base; llega a Stripe y a la bitácora.
  downgrade_venue_to_free: ['UNUSED', 'MISSING_FEATURES', 'TOO_COMPLEX', 'SWITCHED_SERVICE', 'TEMPORARY', 'OTHER'].map(r => `reason=${r}`),
  edit_sale_verification: [],
  emit_global_invoice: [],
  // Lo pone la vista previa y se confirma en cada caso; `null` es no elegir otro medio.
  issue_refund: ['devolucionesVistas', 'refundMethod=null'],
  manage_promoter_phone: [],
  mark_serialized_item: [],
  // Lo que se vio lo pone la vista previa y se confirma en cada caso. El motivo sólo queda anotado: no cambia cuánto ni a dónde.
  online_order_card_refund: [
    'expectedLatestRefundId',
    'expectedClosesAsRefunded=true',
    'expectedClosesAsRefunded=false',
    ...['ACCIDENTAL_CHARGE', 'FRAUDULENT_CHARGE', 'OTHER'].map(r => `reason=${r}`),
  ],
  online_order_respond: [],
  payroll_run: [],
  preview_catalog_import: [],
  // Con algo sin decidir no se puede publicar: no hay «sí» que comparar, y su mensaje va aparte (`catalogoMaestro`).
  preview_catalog_publication: ['targets[].decisions[].decision=UNDECIDED'],
  record_manual_payment: [],
  record_serialized_sale: [],
  // Los pone la vista previa y se confirman en cada caso.
  redeem_credit: ['idempotencyKey', 'lastSeenTransactionId', 'resolvedBalanceId'],
  refund_card_on_terminal: [],
  // Lo pone la vista previa y se confirma en cada caso.
  refund_order_items: ['devolucionesVistas', 'parts[].paymentId', 'parts[].saleCents', 'parts[].tipCents'],
  // Igual, y el motivo sólo queda anotado.
  refund_payment_link_to_card: [
    'devolucionesVistas',
    'idempotencyKey',
    ...['accidental_charge', 'fraudulent_charge', 'other'].map(r => `reason=${r}`),
  ],
  release_terminal_payment: [],
  reopen_sale_verification: [],
  sell_credit_pack: [],
  set_launch_campaign_featured: [],
  undo_check_in: [],
  undo_no_show: [],
  attach_customer_to_sale: [],
  assign_customer_to_paid_sale: [],
  set_aggregator_capacity_rule: [],
  // Los pone la vista previa y se confirman en su caso.
  register_production: ['expectedLastProductions', 'idempotencyKey'],
  undo_production: [],
  // Las demás unidades se dicen igual (`cantidadLegible`).
  adjust_raw_material_stock: Object.keys(Unit)
    .filter(u => u !== 'KILOGRAM')
    .map(u => `unit=${u}`),
  quarantine_batch: [],
  dispatch_inter_venue_transfer: [],
  // Cambia sólo su «porque…», y lo dice `mcp-customer/inter-venue-transfers`.
  resolve_inter_venue_transfer_variance: ['LOST_IN_TRANSIT', 'QUANTITY_ERROR', 'OTHER'].map(r => `items[].reason=${r}`),
  // Los pone la vista previa y se confirman en cada caso.
  shopify_review_resolve: ['expectedAvoqadoQty', 'expectedShopifyQty'],
  shopify_connect_apply: [
    ...['choice=AVOQADO', 'choice=SHOPIFY', 'expectedAvoqadoQty', 'expectedShopifyQty', 'variantLinkId'].map(
      d => `expectedElecciones[].${d}`,
    ),
    'expectedSourceFingerprint',
  ],
  enable_recipe_inventory: ['expectedSourceFingerprint'],
  create_product_with_variants: ['expectedSourceFingerprint'],
  set_supplier_price: ['expectedPricingId'],
  assign_staff_position: [],
  // El folio lo pone la vista previa. Los demás motivos sólo quedan anotados; «Caducó» sí cambia de qué lote sale y va probado.
  log_waste: [
    'idempotencyKey',
    ...['CONTAMINATED', 'OVERPRODUCTION', 'PREP_ERROR', 'BURNT', 'UNDERCOOKED', 'CUSTOMER_RETURN', 'WRONG_ORDER', 'CUSTOMER_CHANGE'],
    ...['TESTING', 'STAFF_MEAL', 'PROMOTION', 'DONATION', 'THEFT', 'MISSING', 'PEST_DAMAGE'],
  ].map(r => (/^[A-Z]/.test(r) ? `reasonCode=${r}` : r)),
}

/** Sólo sirven para ver más de la lista: con ellos no hay «sí» que dar, y su prueba comprueba que así no se guarda nada (`shopify`, «más de 200»). */
const SOLO_PARA_VER: Record<string, string[]> = { shopify_connect_apply: ['desde'] }

const CASOS = join(__dirname, '../../integration/mcp/ensena')
type Datos = Record<string, string[]>

/** Qué falta para que cada dato tenga su caso, o esté en la lista de lo viejo. */
function loQueFalta(herramientas: Datos, casos: Datos, sinPrueba: Datos): string[] {
  const falla: string[] = []
  for (const [nombre, datos] of Object.entries(herramientas)) {
    if (!casos[nombre] && !sinPrueba[nombre]) falla.push(`${nombre}: escribe su caso en tests/integration/mcp/ensena`)
    for (const dato of datos) {
      const probado = casos[nombre]?.includes(dato)
      const viejo = sinPrueba[nombre]?.includes(dato)
      if (dato.endsWith('*')) {
        if (!viejo) falla.push(`${nombre} · ${dato}: escribe su forma con z.object; así, lo que se le agregue adentro no se ve`)
        continue
      }
      if (!probado && !viejo) falla.push(`${nombre} · ${dato}: escribe su caso en tests/integration/mcp/ensena`)
    }
  }
  for (const [nombre, datos] of Object.entries(casos))
    for (const dato of datos)
      if (!herramientas[nombre]?.some(d => d === dato || (d.endsWith('*') && dato.startsWith(d.slice(0, -1)))))
        falla.push(`${nombre} · ${dato}: está en un caso y la herramienta no lo tiene`)
  return falla
}
/** Lo de antes que cada herramienta con casos todavía no prueba. Con nombres y no con un número: así no se cambia una prueba por otra. */
const lesFalta = (herramientas: Datos, casos: Datos, sinPrueba: Datos): Datos =>
  Object.fromEntries(
    Object.keys(casos)
      .filter(nombre => sinPrueba[nombre])
      .map(nombre => [nombre, (herramientas[nombre] ?? []).filter(d => sinPrueba[nombre].includes(d) && !casos[nombre].includes(d))]),
  )

const herramientas: Datos = {}
for (const isSuperAdmin of [true, false]) {
  const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map(), isSuperAdmin } as unknown as McpScope
  const todas = new Map<string, z.ZodRawShape>()
  const tool = (nombre: string, _descripcion: string, esquema: z.ZodRawShape) => todas.set(nombre, esquema ?? {})
  registerAllTools({ tool } as never, scope, { serializedEnabled: true, whiteLabelEnabled: true, catalogEnabled: true })
  // La que prepara lo que otra confirma (`preview_x` → `confirm_x`) recibe los datos: también cuenta.
  for (const [nombre, esquema] of todas)
    if (CONFIRMAR.some(k => k in esquema) || (nombre.startsWith('preview_') && todas.has(nombre.replace('preview_', 'confirm_'))))
      // Lo de los dos perfiles junto: un dato que sólo ve Avoqado también se prueba.
      herramientas[nombre] = [...new Set([...(herramientas[nombre] ?? []), ...datosDelEsquema(conFormaReal(nombre, esquema))])].filter(
        d => !SOLO_PARA_VER[nombre]?.includes(d),
      )
}

/** Lo que declara cada `ensena(…)`, leído del código: si no se puede leer tal cual, no cuenta. */
const casos: Datos = {}
const ilegibles: string[] = []
for (const archivo of readdirSync(CASOS).filter(f => f.endsWith('.test.ts'))) {
  const fuente = ts.createSourceFile(archivo, readFileSync(join(CASOS, archivo), 'utf8'), ts.ScriptTarget.Latest, true)
  const donde = (n: ts.Node) => `${archivo}:${fuente.getLineAndCharacterOfPosition(n.getStart()).line + 1}`
  const ver = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && /^(xit|xdescribe|xtest|fit|fdescribe)$/.test(n.text)) ilegibles.push(`${donde(n)}: apagado`)
    // Sólo si es de una prueba: `pagination.skip` no apaga nada.
    if (ts.isPropertyAccessExpression(n) && /^(it|test|describe)\b.*\.(skip|only|todo|failing)$/.test(n.getText()))
      ilegibles.push(`${donde(n)}: apagado`)
    if (ts.isCallExpression(n) && n.expression.getText() === 'ensena') {
      const [nombre, , datos] = n.arguments
      if (n.parent.parent !== fuente) ilegibles.push(`${donde(n)}: va suelto en el archivo, no adentro de otra cosa`)
      else if (!ts.isStringLiteral(nombre) || !datos || !ts.isArrayLiteralExpression(datos) || !datos.elements.every(ts.isStringLiteral))
        ilegibles.push(`${donde(n)}: escribe la herramienta y sus datos con todas sus letras`)
      else casos[nombre.text] = [...new Set([...(casos[nombre.text] ?? []), ...datos.elements.map(e => (e as ts.StringLiteral).text)])]
    }
    ts.forEachChild(n, ver)
  }
  ver(fuente)
}

// La que confirma lo que otra preparó se prueba en el mismo caso, con todo lo que pide (`loConfirma`).
for (const nombre of Object.keys(casos)) {
  const otra = nombre.replace(/^preview_/, 'confirm_')
  if (otra !== nombre && herramientas[otra]) casos[otra] = herramientas[otra]
}

it('cada dato de una herramienta que pide confirmar tiene su caso contra la base', () => {
  expect(Object.keys(herramientas).length).toBeGreaterThan(100)
  expect(loQueFalta(herramientas, casos, deAntes as Datos)).toEqual([])
})

it('los casos se leen y ninguno está apagado', () => {
  expect(ilegibles).toEqual([])
})

it('lo de antes sin prueba sólo baja, y su lista no se toca', () => {
  expect(createHash('sha256').update(JSON.stringify(deAntes)).digest('hex')).toBe(HUELLA_DE_ANTES)
  expect(enOrden(lesFalta(herramientas, casos, deAntes as Datos))).toEqual(enOrden(LES_FALTA))
})
/** Reordenar las opciones de un dato no es perder su prueba. */
const enOrden = (datos: Record<string, string[]>) => Object.fromEntries(Object.entries(datos).map(([h, d]) => [h, [...d].sort()]))

describe('la guardia misma', () => {
  const esquema = {
    venueId: z.string(),
    accion: z.enum(['poner', 'quitar']).optional(),
    avisar: z.boolean().default(false),
    confirm: z.boolean(),
  }
  const deHoy = { x: datosDelEsquema(esquema) }

  it('cuenta aparte cada opción y cada sí/no', () => {
    expect(deHoy.x).toEqual(['venueId', 'accion=poner', 'accion=quitar', 'avisar=true', 'avisar=false'])
  })
  it('cuenta también lo de adentro de listas, mapas y uniones, y el pedido lo llama igual', () => {
    const comun = { id: z.string(), tipo: z.enum(['a', 'b']).optional() }
    const formas = {
      renglones: z.array(z.object(comun)).min(1),
      ids: z.array(z.string()),
      roles: z.array(z.enum(['X', 'Y'])),
      ultimas: z.record(z.string(), z.string().nullable()),
      porTienda: z.record(z.string(), z.object({ precio: z.number() })),
      oferta: z.union([z.object({ precio: z.number() }).strict(), z.object({ version: z.literal(2), planes: z.array(z.object(comun)) })]),
      monto: z.union([z.number(), z.string()]),
      nivel: z.union([z.literal(1), z.literal(2)]),
    }
    expect(datosDelEsquema(formas)).toEqual([
      ...['renglones[].id', 'renglones[].tipo=a', 'renglones[].tipo=b', 'ids', 'roles[]=X', 'roles[]=Y', 'ultimas', 'porTienda{}.precio'],
      ...['oferta.precio', 'oferta.version=2', 'oferta.planes[].id', 'oferta.planes[].tipo=a', 'oferta.planes[].tipo=b'],
      ...['monto', 'nivel=1', 'nivel=2'],
    ])
    const pedido = {
      renglones: [{ id: 'r1' }, { id: 'r2', tipo: 'b' }],
      ids: ['x', 'y'],
      roles: ['Y'],
      ultimas: { cmy1: 'p1', cmy2: null },
      porTienda: { cmy3: { precio: 5 } },
      oferta: { version: 2, planes: [{ id: 'PRO', tipo: 'a' }] },
      monto: '5',
      nivel: 2,
      confirm: true,
    }
    const trae = datosDelPedido(formas, pedido)
    expect(trae).toEqual([
      ...['renglones[].id', 'renglones[].tipo=b', 'ids', 'roles[]=Y', 'ultimas', 'porTienda{}.precio'],
      ...['oferta.version=2', 'oferta.planes[].id', 'oferta.planes[].tipo=a', 'monto', 'nivel=2'],
    ])
    expect(datosDelEsquema(formas)).toEqual(expect.arrayContaining(trae))
  })
  it('quitar algo es otro dato, y se llama igual en los dos', () => {
    const conNull = { menu: z.object({ a: z.string() }).nullable(), modo: z.enum(['x']).nullable().optional(), nota: z.string().nullable() }
    expect(datosDelEsquema(conNull)).toEqual(['menu.a', 'menu=null', 'modo=x', 'modo=null', 'nota'])
    expect(datosDelPedido(conNull, { menu: null, modo: null, nota: null })).toEqual(['menu=null', 'modo=null', 'nota'])
  })
  it('lo que una herramienta anuncia abierto se llama igual en la guardia y en el caso', () => {
    const blocks = { blocks: z.array(z.unknown()) }
    const real = conFormaReal('configure_receipt_layout', blocks)
    const trae = datosDelPedido(real, { blocks: [{ type: 'items', showModifiers: true }] })
    expect(trae).toEqual(['blocks[].type=items', 'blocks[].showModifiers=true'])
    expect(herramientas.configure_receipt_layout).toEqual(expect.arrayContaining(trae))
    const cursos = conFormaReal('configure_service_courses', { courses: z.unknown() })
    expect(herramientas.configure_service_courses).toEqual(expect.arrayContaining(datosDelPedido(cursos, { courses: null })))
    // Un destino del catálogo con un dato nuevo ya no se esconde detrás de «acepta lo que sea».
    expect(herramientas.preview_catalog_publication.filter(d => d.endsWith('*'))).toEqual([])
  })
  it('lo que no sabe leer truena: no pasa callado', () => {
    expect(() => datosDelEsquema({ raro: z.tuple([z.string(), z.number()]) })).toThrow('no sé leer ZodTuple')
  })
  it('contenido abierto: en una nueva hay que escribir su forma; en una de antes, lo que se pruebe de adentro cuenta', () => {
    const abierta = { x: datosDelEsquema({ destinos: z.array(z.record(z.string(), z.unknown())), nota: z.unknown().optional() }) }
    expect(abierta.x).toEqual(['destinos[]{}.*', 'nota.*'])
    const caso = { x: ['destinos[]{}.campo'] }
    expect(loQueFalta(abierta, caso, {})).toEqual([
      'x · destinos[]{}.*: escribe su forma con z.object; así, lo que se le agregue adentro no se ve',
      'x · nota.*: escribe su forma con z.object; así, lo que se le agregue adentro no se ve',
    ])
    expect(loQueFalta(abierta, caso, { x: ['destinos[]{}.*', 'nota.*'] })).toEqual([])
    const conMas = { destino: z.object({ id: z.string() }).passthrough() }
    expect(datosDelEsquema(conMas)).toEqual(['destino.id', 'destino.*'])
    expect(datosDelPedido(conMas, { destino: { id: 'a', otro: 1 } })).toEqual(['destino.id', 'destino.otro'])
  })
  it('una herramienta nueva sin caso no pasa, aunque no pida ningún dato', () => {
    expect(loQueFalta(deHoy, {}, {})).toHaveLength(6)
    expect(loQueFalta({ z: [] }, {}, {})).toHaveLength(1)
  })
  it('una opción nueva en una vieja no pasa', () => {
    const probada = { x: deHoy.x.filter(d => d !== 'accion=quitar') }
    expect(loQueFalta(deHoy, probada, {})).toEqual(['x · accion=quitar: escribe su caso en tests/integration/mcp/ensena'])
    expect(loQueFalta(deHoy, probada, { x: ['accion=quitar'] })).toEqual([])
  })
  it('lo que ya tiene caso deja de estar pendiente; un caso de algo que ya no existe se quita', () => {
    const lista = { x: ['venueId', 'avisar=true'], yaNoExiste: ['venueId'] }
    expect(lesFalta(deHoy, {}, lista)).toEqual({})
    expect(lesFalta(deHoy, { x: ['venueId'] }, lista)).toEqual({ x: ['avisar=true'] })
    expect(enOrden({ x: ['b', 'a'] })).toEqual(enOrden({ x: ['a', 'b'] }))
    // La misma cantidad de pruebas, cambiada una por otra, no es lo mismo.
    expect(lesFalta(deHoy, { x: ['avisar=true'] }, lista)).toEqual({ x: ['venueId'] })
    expect(loQueFalta(deHoy, { ...deHoy, z: ['nada'] }, {})).toEqual(['z · nada: está en un caso y la herramienta no lo tiene'])
  })
})
