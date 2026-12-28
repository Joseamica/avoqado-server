/**
 * Conector Shopify — función SHOPIFY_INTEGRATION (Premium por regla; Fase 1: piloto por invitación, no se vende).
 *
 * 8 tools, una por ruta del dashboard (C2), con su mismo permiso y candado: estado, «Por revisar», sin pareja y vista
 * previa de la conexión (read); resolver, cuadrar, aplicar y desconectar (WRITE). Las escrituras van en dos pasos con el
 * catálogo (`catalog.ts`): la primera llamada devuelve `requiresConfirmation` y el catálogo firma la operación; la de
 * resolver FIJA las cantidades que se vieron y el servicio responde 409 si ya cambiaron. Leer y desconectar no llevan
 * candado (la pausa se ve y siempre se puede salir); lo demás sí. Conectar no está aquí: el permiso de Shopify sólo se da
 * en el navegador. Nunca devuelven el token de la tienda ni los resultados internos del espejo (`RowOutcome` y compañía).
 *
 * El candado NO es `planGateMessage` (L2): ese texto manda al dueño a «subir de plan», y en la Fase 1 comprar un plan no da
 * Shopify. Se pregunta por la función y, si falta, se dice que es un piloto por invitación.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Prisma, ShopifyIssueReason } from '@prisma/client'
import { z } from 'zod'
import AppError from '@/errors/AppError'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { motivoAvoqadoNoSeManda, SHOPIFY_FEATURE } from '@/services/commerce-channels/shopify/shopify.constants'
import {
  getShopifyOverview,
  listShopifyIssues,
  listShopifyReviews,
  type ShopifyEstado,
} from '@/services/commerce-channels/shopify/shopify.overview.service'
import { resolveShopifyReview } from '@/services/commerce-channels/shopify/shopify.reconcile.service'
import {
  disconnectShopify,
  getConnectReview,
  type EleccionVista,
  type FilaElegida,
  type LoElegido,
  requestApplyShopifyConnect,
  saveConnectChoices,
} from '@/services/commerce-channels/shopify/shopify.connect.service'
import {
  getShopifyReviewPreview,
  requestShopifyResync,
  type ShopifyReviewPreview,
  exigirConexionActiva,
} from '@/services/commerce-channels/shopify/shopify.dashboard.service'
import { connectChoicesBodySchema, listaDeElecciones } from '@/schemas/dashboard/shopify.schema'
import { ensayar, type Revisar, soloSiEs } from '@/utils/ensayar'
import { auditMcpWrite } from '../audit'
import { createGuard } from '../guard'
import { cayoEnOtro, porQueNo, saleAparte, YA_CAMBIO } from '../loQueSeVio'
import { noSePuede, text } from '../respond'
import type { McpScope } from '../scope'
import { verbo } from './existencias'

/** L2: ni «plan» ni «Premium» (el conector no se vende en la Fase 1). Una prueba lo fija. */
const SOLO_PILOTO = 'El conector con Shopify está en piloto por invitación y este local no lo tiene activo; escríbenos para sumarte.'
const NO_ACTIVA =
  'La conexión con Shopify de este local no está activa (se está conectando, está en pausa o le falta un permiso), así que no hay nada que cuadrar todavía. El cuadre corre solo cuando vuelva a estar activa; revisa en qué va con shopify_status.'
const NO_CONECTADA = 'Este local no tiene una tienda Shopify conectada.'
/** Qué decir cuando la conexión no está en «por aplicar» (la única fase en que se puede aplicar). */
const NO_LISTA_PARA_APLICAR: Record<ShopifyEstado, string> = {
  IMPORTANDO: 'Todavía se está trayendo el catálogo de Shopify: espera a que termine y revisa el avance con shopify_status.',
  POR_APLICAR: '',
  APLICANDO: 'Ya se pidió aplicar: el stock de Shopify se está aplicando por partes. Revisa el avance con shopify_status.',
  ACTIVA: 'Esta conexión ya está activa: no hay nada que aplicar.',
  PAUSADA: 'La conexión está en pausa: reanúdala o reconéctala desde Integraciones › Shopify en el dashboard antes de aplicar.',
  REVOCADA: 'Shopify quitó el permiso de la app: reconéctala desde Integraciones › Shopify en el dashboard antes de aplicar.',
}
const OFFSET_MAX = 100_000
const FECHAS = 'Respuesta con fechas en UTC, ISO con Z.'

const venueIdField = () =>
  z.string({ required_error: 'Falta el local' }).min(1, 'Falta el local').describe('Local (debe estar en tu alcance)')
const paginaSola = {
  offset: z
    .number()
    .int('El desplazamiento debe ser entero')
    .min(0, 'El desplazamiento mínimo es 0')
    .max(OFFSET_MAX, `El desplazamiento máximo es ${OFFSET_MAX}`)
    .optional(),
  limit: z.number().int('El límite debe ser entero').min(1, 'El límite mínimo es 1').max(50, 'El límite máximo es 50').optional(),
}
const pagina = {
  ...paginaSola,
  q: z.string().max(80, 'La búsqueda es demasiado larga').optional().describe('Busca por nombre o SKU del producto'),
}
const confirmField = () =>
  z
    .boolean({ invalid_type_error: 'confirm va como true o false' })
    .optional()
    .describe('true para aplicar; sin esto sólo muestra el cambio')

const soloPiloto = () => text({ ok: false, planRequired: true, error: SOLO_PILOTO })
const CONEXION_CAMBIO = 'La conexión con Shopify de este local cambió desde la vista previa; pide la vista previa otra vez'
/**
 * P2-4: lo que la confirmación ata. Tienda y ubicación no bastan: desconectar y reconectar la MISMA tienda y ubicación da la
 * misma huella, y un confirm viejo actuaba sobre la conexión nueva (aplicar B sin haber visto su vista previa). El enlace y su
 * generación cambian con cada conexión; el servicio los vuelve a comparar dentro de su escritura.
 */
// D1: también la credencial; reautorizar no cambia la generación y una elección vista con la credencial vieja no debe guardarse.
const huellaDe = (c: { shopDomain: string; locationName: string; linkId: string; generation: number; tokenVersion: number }) =>
  `${c.shopDomain}|${c.locationName}|${c.linkId}|${c.generation}|${c.tokenVersion}`
const huellaField = () =>
  // 1024: la huella lleva el nombre de la ubicación, que no tiene tope en Shopify (con 300 una sucursal con nombre largo no
  // se podía confirmar por MCP).
  z.string().max(1024).optional().describe('La llena la vista previa; no la cambies')

/**
 * D1: los campos de las elecciones salen del MISMO cuerpo que la ruta del dashboard (`connectChoicesBodySchema`, una sola
 * fuente de la forma y de sus mensajes): `todos` tal cual; `expectedElecciones` es su lista con las cantidades vistas (la
 * llena la vista previa); `elecciones`, la misma lista con el renglón recortado al producto y la opción (la pone el modelo).
 * Antes de guardar, el cuerpo completo pasa por `safeParse`: es lo que mantiene «exactamente una de las dos» en un solo lugar.
 */
const CUERPO_ELECCIONES = connectChoicesBodySchema.innerType().shape
const eleccionesField = () =>
  listaDeElecciones(CUERPO_ELECCIONES.elecciones.unwrap().element.pick({ variantLinkId: true, choice: true }))
    .optional()
    .describe('Qué número se queda en cada producto que pide elegir (requiereDecision en shopify_connect_preview), por variantLinkId')
const firmaDe = (xs: Array<{ variantLinkId: string; choice: string }>) =>
  xs
    .map(x => `${x.variantLinkId}:${x.choice}`)
    .sort()
    .join(',')
type Eleccion = 'AVOQADO' | 'SHOPIFY'
/** «actual → nuevo» de un producto con una elección (L18). */
const cambioDe = (f: { avoqadoQty: string; shopifyQty: number | null; quedara: string | null }, choice: Eleccion) =>
  choice === 'AVOQADO'
    ? `Shopify ${f.shopifyQty} → ${f.avoqadoQty} (Avoqado se queda en ${f.avoqadoQty})`
    : `Avoqado ${f.avoqadoQty} → ${f.quedara}`
/** Lo mismo, para decirlo. Lo de Shopify trae ya lo que se movió en Avoqado mientras se conectaba (`quedara`): ventas, entradas o ajustes. */
const quedaAsi = (f: { name: string; avoqadoQty: string; shopifyQty: number | null; quedara: string | null }, choice: Eleccion) =>
  choice === 'AVOQADO'
    ? `«${f.name}»: Shopify pasa de ${f.shopifyQty} a ${f.avoqadoQty}, como dice Avoqado.`
    : `«${f.name}»: Avoqado pasa de ${f.avoqadoQty} a ${f.quedara}, ${
        f.quedara === String(f.shopifyQty) ? 'como dice Shopify' : 'lo de Shopify con lo que entró y salió en Avoqado mientras se conectaba'
      }.`
/** Hasta cuántos productos se dicen uno por uno; con más, la cuenta en el mensaje y todos en la lista. */
const UNO_POR_UNO = 5
const productos = (n: number) => `${n} ${verbo(n, 'producto', 'productos')}`
const cuantasElecciones = (n: number) => `${n} ${verbo(n, 'elección', 'elecciones')}`

/** Qué se mueve al resolver una diferencia y qué se lleva de paso, antes (`ya` = false) y después de guardarlo. */
function alResolver(v: Omit<ShopifyReviewPreview, 'reviewId' | 'suggestion' | 'sku'>, choice: Eleccion, ya: boolean): string {
  const envio = new Prisma.Decimal(v.avoqadoQty).minus(v.shopifyQty)
  const suma = `${envio.lessThan(0) ? 'restar' : 'sumar'} ${envio.abs()}`
  const enNegativo = v.shopifyQty < 0 || (choice === 'AVOQADO' && Number(v.avoqadoQty) < 0)
  const n = v.atorados
  return [
    envio.isZero()
      ? `Avoqado y Shopify ya ${ya ? 'coincidían' : 'coinciden'} en ${v.avoqadoQty} «${v.producto}»: sólo ${ya ? 'se cerró' : 'se cierra'} la diferencia.`
      : choice === 'SHOPIFY'
        ? `Las existencias de «${v.producto}» en Avoqado ${ya ? 'pasaron' : 'pasan'} de ${v.avoqadoQty} a ${v.shopifyQty}, como dice Shopify.`
        : `${ya ? 'Quedó por mandarse a Shopify' : 'Se le manda a Shopify'} ${suma} «${v.producto}», para que pase de ${v.shopifyQty} a ${v.avoqadoQty} como dice Avoqado. Tarda unos segundos.`,
    ...(n
      ? [
          ya
            ? `Se ${verbo(n, 'descartó', 'descartaron')} ${n} ${verbo(n, 'envío que estaba atorado', 'envíos que estaban atorados')}.`
            : `Se ${verbo(n, 'descarta', 'descartan')} ${n} ${verbo(n, 'envío a Shopify que estaba atorado', 'envíos a Shopify que estaban atorados')}.`,
        ]
      : []),
    ...(v.enPausa ? [`Su sincronización con Shopify, que estaba en pausa, ${ya ? 'se reanudó' : 'se reanuda'}.`] : []),
    ...(enNegativo && !ya
      ? [
          'Quedan existencias en negativo: después se les avisa a dueños y administradores que se vendió dos veces la misma pieza, una vez al día.',
        ]
      : []),
    ...(enNegativo && ya ? [saleAparte('El aviso de existencias en negativo para dueños y administradores')] : []),
  ].join(' ')
}
const VUELVE_A_VER = 'Algún producto ya no pide elegir o sus números cambiaron: pide shopify_connect_preview otra vez'

/** Candado de las escrituras: la función (no el plan). null = adelante. */
async function sinConector(venueId: string) {
  return (await venueHasFeatureAccess(venueId, SHOPIFY_FEATURE)) ? null : soloPiloto()
}

/**
 * Un rechazo de negocio de Shopify (código `SHOPIFY_*`) vuelve como `ok:false` con su texto en español, para que el modelo lo
 * lea y decida en vez de reintentar a ciegas; cualquier otro error se lanza igual que siempre (L18).
 */
function rechazo(err: unknown) {
  const no = porQueNo(err)
  if (no === YA_CAMBIO) return text(no)
  if (!(err instanceof AppError) || !err.code?.startsWith('SHOPIFY_')) throw err
  if (err.code === 'SHOPIFY_REVISION_CAMBIO') {
    return text({ ok: false, stale: true, needsInput: true, question: 'Las cantidades cambiaron; pide la vista previa otra vez' })
  }
  // L2: el MCP dice su propio texto de piloto (el servicio ya no habla de «plan» ni de «actívalo» desde M2, y aun así el
  // código manda: un mensaje de servicio nunca sale tal cual con este código).
  if (err.code === 'SHOPIFY_SIN_PLAN') return soloPiloto()
  if (err.code === 'SHOPIFY_CONEXION_CAMBIO') return text({ ok: false, needsInput: true, question: CONEXION_CAMBIO })
  return text({ ok: false, codigo: err.code, error: err.code === 'SHOPIFY_NO_ACTIVA' ? NO_ACTIVA : err.message })
}

export function registerShopifyTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'shopify_status',
    `Estado del conector con Shopify del local: tienda y ubicación ligadas, en qué va (trayendo catálogo, lista para revisar, aplicando, activa, pausada o sin permiso de Shopify), productos emparejados, cambios en camino, atorados o sin confirmar, retraso, el cuadre (si hay uno en curso y cuándo fue el último) y con qué app se conectó (metodo: PILOTO, la app del piloto de Avoqado, o APP_DEL_COMERCIO, la app que creó la propia tienda). Un local que perdió el acceso ve la pausa. ${FECHAS}`,
    { venueId: venueIdField() },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:read', venueId)
      const { planActive, connection } = await getShopifyOverview(venueId)
      // 5a (spec §7): el método sí; nada de las llaves de la app pasa por la IA, ni la terminación del Client ID.
      return text({ ok: true, venueId, planActive, connection: connection && { ...connection, clientIdTerminacion: undefined } })
    },
  )

  server.tool(
    'shopify_review_list',
    `Productos cuyo stock no cuadra entre Avoqado y Shopify y que el cuadre no pudo explicar («Por revisar»): las dos cantidades, el motivo y cuál se sugiere usar (primeraVez: el producto ya existía en Avoqado y acaba de aparecer en Shopify con el mismo SKU, no que se volvió a emparejar); también las elecciones ya hechas cuyo envío a Shopify sigue en camino, se atoró o acaba de llegar. Paginado (máximo 50) y con búsqueda por nombre o SKU. ${FECHAS}`,
    { venueId: venueIdField(), ...pagina },
    async ({ venueId, offset, limit, q }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:read', venueId)
      return text({ ok: true, venueId, ...(await listShopifyReviews(venueId, { offset: offset ?? 0, limit: limit ?? 20, q })) })
    },
  )

  server.tool(
    'shopify_unmatched_list',
    `Variantes de Shopify que no se pudieron ligar a un producto del local («Productos sin pareja») y parejas suspendidas, cada una con su motivo (sin SKU, SKU repetido, se mide en otra unidad, sin precio en pesos, sin stock en la ubicación…). Paginado (máximo 50), con búsqueda y filtro por motivo. ${FECHAS}`,
    {
      venueId: venueIdField(),
      ...pagina,
      reason: z.nativeEnum(ShopifyIssueReason, { errorMap: () => ({ message: 'Motivo no reconocido' }) }).optional(),
    },
    async ({ venueId, offset, limit, q, reason }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:read', venueId)
      return text({ ok: true, venueId, ...(await listShopifyIssues(venueId, { offset: offset ?? 0, limit: limit ?? 20, q, reason })) })
    },
  )

  server.tool(
    'shopify_connect_preview',
    'Vista previa de una conexión con Shopify que ya trajo su catálogo y espera aplicarse («así quedará tu stock»): por producto, lo que tiene Avoqado hoy, lo que tenía Shopify al importar, cómo quedará si se usa el número de Shopify (quedara: lo de Shopify al importar con lo que la caja cambió mientras se conectaba), si hay que elegir (requiereDecision: el producto ya existía en Avoqado y su número no coincide) y la elección guardada (eleccion, AVOQADO o SHOPIFY; vacía si falta), y el resumen (emparejados, cambian, nuevos, sin pareja y porDecidir: cuántos faltan por elegir en todas las páginas). Paginado (máximo 50), con filtro CAMBIAN, NUEVOS o TODOS; los que piden elegir están en CAMBIAN. Sólo lee.',
    {
      venueId: venueIdField(),
      ...paginaSola,
      filtro: z
        .enum(['CAMBIAN', 'NUEVOS', 'TODOS'], { errorMap: () => ({ message: 'El filtro debe ser CAMBIAN, NUEVOS o TODOS' }) })
        .optional(),
    },
    async ({ venueId, offset, limit, filtro }) => {
      guard.venueFilter(venueId)
      // Mismo permiso que la ruta (settings:manage), como LECTURA: no exige el scope de escritura.
      guard.requirePermission('settings:manage', venueId, 'read')
      return text({
        ok: true,
        venueId,
        ...(await getConnectReview({ venueId, offset: offset ?? 0, limit: limit ?? 20, filtro: filtro ?? 'CAMBIAN' })),
      })
    },
  )

  server.tool(
    'shopify_review_resolve',
    'Resuelve una diferencia de «Por revisar» eligiendo el número de Avoqado o el de Shopify. Primero muestra las dos cantidades y en qué quedará (si elige AVOQADO y la diferencia no es de piezas enteras, lo dice y no se puede aplicar); se aplica al llamar de nuevo con confirm:true y los argumentos de la vista previa. Si las cantidades cambiaron mientras tanto, no aplica y pide revisar otra vez. Requiere ajustar inventario y acceso al conector con Shopify.',
    {
      venueId: venueIdField(),
      reviewId: z
        .string({ required_error: 'Falta la diferencia' })
        .min(1, 'Falta la diferencia')
        .describe('Diferencia (de shopify_review_list)'),
      choice: z.enum(['AVOQADO', 'SHOPIFY'], { errorMap: () => ({ message: 'Elige AVOQADO o SHOPIFY' }) }),
      expectedAvoqadoQty: z
        .string()
        .regex(/^-?\d{1,9}(\.\d{1,3})?$/, 'Cantidad de Avoqado no válida')
        .optional()
        .describe('La llena la vista previa; no la cambies'),
      expectedShopifyQty: z.number().int('Cantidad de Shopify no válida').optional().describe('La llena la vista previa; no la cambies'),
      confirm: confirmField(),
    },
    async ({ venueId, reviewId, choice, expectedAvoqadoQty, expectedShopifyQty, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:adjust', venueId)
      const sin = await sinConector(venueId)
      if (sin) return sin
      try {
        const v = await getShopifyReviewPreview(venueId, reviewId)
        // Las cantidades las fijan sus dos argumentos y el servicio las vuelve a comparar; aquí, lo que se lleva de paso.
        const dePaso = { atorados: v.atorados, reactivada: v.enPausa }
        const otro = cayoEnOtro([v.producto, dePaso])
        if (otro) return otro
        if (confirm !== true || expectedAvoqadoQty === undefined || expectedShopifyQty === undefined) {
          const quedara = choice === 'SHOPIFY' ? String(v.shopifyQty) : v.avoqadoQty
          const diferencia = new Prisma.Decimal(v.avoqadoQty).minus(v.shopifyQty)
          // Lo mismo que el 422 del servicio al confirmar, dicho de entrada y sin token: a Shopify sólo viajan piezas enteras.
          if (choice === 'AVOQADO' && !diferencia.isInteger()) {
            return text({
              ok: false,
              codigo: 'SHOPIFY_DIFERENCIA_NO_ENTERA',
              error: `La diferencia (Avoqado ${v.avoqadoQty} − Shopify ${v.shopifyQty} = ${diferencia}) no es de piezas enteras y no se puede enviar a Shopify. Corrige el stock de Avoqado a piezas enteras y pide la vista previa otra vez, o elige SHOPIFY.`,
            })
          }
          return text({
            ok: false,
            requiresConfirmation: true,
            venueId,
            reviewId,
            choice,
            producto: v.producto,
            sku: v.sku,
            avoqado: v.avoqadoQty,
            shopify: v.shopifyQty,
            sugerencia: v.suggestion,
            quedara,
            // L18: qué número se mueve y cuánto, con las cantidades reales de la vista previa.
            cambio:
              choice === 'SHOPIFY'
                ? `Avoqado ${v.avoqadoQty} → ${v.shopifyQty}`
                : `Shopify ${v.shopifyQty} → ${v.avoqadoQty}, se envía ${diferencia}`,
            // El catálogo fija estos dos en la confirmación (catalog.ts): si alguien los cambia, el token deja de servir.
            expectedAvoqadoQty: v.avoqadoQty,
            expectedShopifyQty: v.shopifyQty,
            enviosAtorados: v.atorados,
            sincronizacionEnPausa: v.enPausa,
            message: alResolver(v, choice, false),
            explicacion: alResolver(v, choice, false),
          })
        }
        const r = await resolveShopifyReview({
          ...{ venueId, reviewId, choice, expectedAvoqadoQty, expectedShopifyQty, staffId: scope.staffId },
          revisar: soloSiEs(dePaso, x => x),
        })
        await auditMcpWrite(scope, {
          action: 'MCP_SHOPIFY_REVIEW_RESOLVED',
          entity: 'ShopifyReviewItem',
          entityId: reviewId,
          venueId,
          data: { choice, expectedAvoqadoQty, expectedShopifyQty, estado: r.estado },
        })
        return text({
          ok: true,
          reviewId,
          eleccion: choice,
          estado: r.estado,
          mensaje: alResolver({ ...v, avoqadoQty: expectedAvoqadoQty, shopifyQty: expectedShopifyQty }, choice, true),
        })
      } catch (e) {
        return rechazo(e)
      }
    },
  )

  server.tool(
    'shopify_resync',
    'Pide un cuadre de stock con Shopify para el local. El pedido queda guardado y el cuadre corre cuando la conexión es elegible (acceso al conector activo, tienda activa y sin un error terminal como falta de permiso o catálogo maestro); entonces se comparan los dos lados, lo que cambió en Shopify se aplica en Avoqado y lo que nadie explica queda en «Por revisar». No borra nada. Primero explica qué hará; se pide al llamar de nuevo con confirm:true. Requiere administrar la configuración y acceso al conector con Shopify.',
    { venueId: venueIdField(), confirm: confirmField() },
    async ({ venueId, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('settings:manage', venueId)
      const sin = await sinConector(venueId)
      if (sin) return sin
      if (confirm !== true) {
        const no = await noSePuede(() => exigirConexionActiva(venueId))
        if (no) return no
        return text({
          ok: false,
          requiresConfirmation: true,
          venueId,
          explicacion:
            'El pedido de cuadre queda guardado y corre cuando la conexión es elegible (acceso al conector activo, tienda activa y sin un error terminal como falta de permiso o catálogo maestro): no necesariamente en el siguiente minuto. Entonces se comparará el stock de cada producto ligado con Shopify; lo que cambió en Shopify se aplica en Avoqado y lo que no se pueda explicar queda en «Por revisar». No borra nada.',
        })
      }
      try {
        const r = await requestShopifyResync({ venueId, staffId: scope.staffId })
        await auditMcpWrite(scope, { action: 'MCP_SHOPIFY_RESYNC', entity: 'Venue', entityId: venueId, venueId, data: {} })
        return text({ ok: true, venueId, ...r })
      } catch (e) {
        return rechazo(e)
      }
    },
  )

  server.tool(
    'shopify_connect_apply',
    'Aplica una conexión con Shopify que ya está lista para revisar y empieza a sincronizar. Los productos nuevos toman el número que tenga Shopify al aplicarse, con lo que haya entrado y salido en Avoqado mientras se conectaba, y los que ya coinciden se quedan como están; si antes de llegar a uno cambian sus números y hace falta elegir, ahí se detiene. En los que ya existían en Avoqado con otro número hay que elegir, sin preselección: en elecciones, por producto, AVOQADO (se queda el número de Avoqado y se manda a Shopify la diferencia) o SHOPIFY (Avoqado toma el de Shopify con lo que entró y salió en Avoqado mientras se conectaba), máximo 50 por llamada; o en todos, la misma opción para todos los que faltan en todas las páginas. No se aplica mientras falte alguno (porDecidir en shopify_connect_preview). Primero muestra los cambios (actual → nuevo) y cuántos faltan; se guarda y se aplica al llamar de nuevo con confirm:true y los argumentos de la vista previa. Si un número cambió mientras tanto, pide revisar otra vez. Requiere administrar la configuración y acceso al conector con Shopify.',
    {
      venueId: venueIdField(),
      elecciones: eleccionesField(),
      todos: CUERPO_ELECCIONES.todos.describe('La misma opción para TODOS los productos que faltan por elegir, en todas las páginas'),
      expectedElecciones: CUERPO_ELECCIONES.elecciones.describe('La llena la vista previa; no la cambies'),
      expectedSourceFingerprint: huellaField(),
      desde: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          'Sólo para ver: con más de 200 productos, desde cuál seguir la lista (el «siguiente» que se te dio). No se manda al confirmar',
        ),
      confirm: confirmField(),
    },
    async ({ venueId, elecciones, todos, expectedElecciones, expectedSourceFingerprint, desde, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('settings:manage', venueId)
      const sin = await sinConector(venueId)
      if (sin) return sin
      const pedidas = elecciones ?? []
      if (pedidas.length > 0 && todos) {
        return text({
          ok: false,
          needsInput: true,
          question: 'Usa elecciones (por producto) o todos (una opción para los que faltan), no los dos.',
        })
      }
      if (new Set(pedidas.map(x => x.variantLinkId)).size !== pedidas.length) {
        return text({ ok: false, needsInput: true, question: 'Un producto viene dos veces en elecciones: manda cada uno una sola vez.' })
      }
      try {
        const { connection } = await getShopifyOverview(venueId)
        if (!connection) return text({ ok: false, error: NO_CONECTADA })
        const vista = { linkId: connection.linkId, generation: connection.generation, tokenVersion: connection.tokenVersion }
        const quien = { venueId, staffId: scope.staffId }
        type Queda = LoElegido & { guardadas?: number }
        type Cuerpo = { elecciones?: EleccionVista[]; todos?: Eleccion }
        const aplicar = (revisar: Revisar<LoElegido>) =>
          requestApplyShopifyConnect({ ...quien, expected: { linkId: vista.linkId, generation: vista.generation }, revisar, desde })
        // Corre completo y se deshace: qué queda elegido, en TODAS las páginas, y si con eso ya se aplica.
        const ensayo = (cuerpo: Cuerpo | null) =>
          ensayar<Queda>(revisar => (cuerpo ? saveConnectChoices({ ...quien, vista, ...cuerpo, revisar, desde }) : aplicar(revisar)))
        const exacto = (q: Queda) => [q.huella, q.guardadas ?? 0, q.porDecidir > 0]

        if (confirm !== true || expectedSourceFingerprint === undefined || (pedidas.length > 0 && expectedElecciones === undefined)) {
          if (connection.estado !== 'POR_APLICAR')
            return text({ ok: false, estado: connection.estado, error: NO_LISTA_PARA_APLICAR[connection.estado] })
          let cuerpo: Cuerpo | null = null
          let resumen: Awaited<ReturnType<typeof getConnectReview>>['resumen']
          if (pedidas.length > 0) {
            const v = await getConnectReview({ venueId, offset: 0, limit: 50, filtro: 'TODOS', ids: pedidas.map(x => x.variantLinkId) })
            resumen = v.resumen
            const filas = pedidas.map(x => ({ choice: x.choice, f: v.items.find(i => i.variantLinkId === x.variantLinkId) }))
            if (filas.some(({ f }) => !f?.requiereDecision || f.shopifyQty === null || f.quedara === null)) {
              return text({ ok: false, needsInput: true, question: VUELVE_A_VER })
            }
            const elegidos = filas.map(({ f, choice }) => ({ f: f!, choice }))
            // P2-a: «Avoqado» exige Avoqado entero Y la diferencia entera (el mismo predicado que el servicio al guardar y aplicar).
            const noEntera = elegidos
              .map(({ f, choice }) => ({ f, motivo: choice === 'AVOQADO' ? motivoAvoqadoNoSeManda(f.avoqadoQty, f.quedara!) : null }))
              .find(r => r.motivo !== null)
            if (noEntera) {
              return text({
                ok: false,
                codigo: 'SHOPIFY_DIFERENCIA_NO_ENTERA',
                error:
                  noEntera.motivo === 'AVOQADO_CON_DECIMALES'
                    ? `${noEntera.f.name}: el stock de Avoqado (${noEntera.f.avoqadoQty}) tiene decimales y Shopify sólo cuenta piezas enteras, así que no podría quedar igual que Avoqado. Corrige su stock a piezas enteras o elige SHOPIFY.`
                    : `${noEntera.f.name}: la diferencia con Shopify no es de piezas enteras (Avoqado ${noEntera.f.avoqadoQty}), así que no se puede enviar a Shopify. Corrige su stock a piezas enteras o elige SHOPIFY.`,
              })
            }
            cuerpo = {
              elecciones: elegidos.map(({ f, choice }) => ({
                ...{ variantLinkId: f.variantLinkId, choice },
                ...{ expectedAvoqadoQty: f.avoqadoQty, expectedShopifyQty: f.shopifyQty! },
              })),
            }
          } else {
            resumen = (await getConnectReview({ venueId, offset: 0, limit: 1, filtro: 'TODOS' })).resumen
            if (!todos && resumen.porDecidir > 0) {
              return text({
                ok: false,
                needsInput: true,
                faltanPorDecidir: resumen.porDecidir,
                question: `Faltan ${resumen.porDecidir} productos por decidir (requiereDecision en shopify_connect_preview, filtro CAMBIAN). Pregúntale al usuario, uno por uno o para todos, si se queda el número de Avoqado o el de Shopify, y pásalo en elecciones o en todos.`,
              })
            }
            cuerpo = todos ? { todos } : null
          }
          const va = await ensayo(cuerpo)
          if (!va) return text({ ok: false, estado: 'APLICANDO', error: NO_LISTA_PARA_APLICAR.APLICANDO })
          cayoEnOtro(exacto(va))
          const guardadas = va.guardadas ?? 0
          const faltan = va.porDecidir
          if (todos && faltan > 0 && guardadas === 0) {
            return text({
              ok: false,
              codigo: 'SHOPIFY_DIFERENCIA_NO_ENTERA',
              error: `En ${productos(faltan)} que ${verbo(faltan, 'falta', 'faltan')} por elegir no se puede usar el número de Avoqado: tiene decimales y Shopify sólo cuenta piezas enteras. Corrige su stock a piezas enteras o elige SHOPIFY.`,
            })
          }
          // Se movió un número mientras se armaba: lo que se acaba de elegir ya no vale (Codex existencias r2 B2).
          if (va.nuevas !== guardadas || (!cuerpo && faltan)) return text({ ok: false, needsInput: true, question: VUELVE_A_VER })
          // Lo que se enseña sale de la MISMA lectura que se protege. Si todavía no se aplica, sólo lo que se guarda ahora (Codex existencias r1 H1 y H2).
          const [nuevas, yaElegidas] = [va.filas.filter(f => f.nueva), va.filas.filter(f => !f.nueva)]
          const lista = faltan ? nuevas : va.filas
          const ya = va.elegidas - va.nuevas
          const total = faltan ? va.nuevas : va.elegidas
          const vistos = (desde ?? 0) + lista.length
          const sinEnsenar = total - vistos
          const cambios = lista.map(f => ({
            ...{ producto: f.name, sku: f.sku, eleccion: f.choice, avoqado: f.avoqadoQty, shopify: f.shopifyQty },
            ...(cuerpo && !f.nueva ? { yaElegida: true } : {}),
            cambio: cambioDe(f, f.choice),
          }))
          // Lo que no cupo, en el mismo orden y sin otro «sí»: el de la primera vista previa ya las protege a todas (Codex dinero r3 #3).
          if (desde) {
            return text({
              ...{ ok: true, venueId, cambios, siguiente: sinEnsenar > 0 ? vistos : null },
              mensaje: lista.length
                ? `Del ${desde + 1} al ${vistos} de ${total}. ${sinEnsenar > 0 ? `Faltan de ver ${sinEnsenar}.` : 'Son los últimos.'} Aquí no se guarda ni se aplica nada.`
                : `Ya no hay más: son ${total}. Aquí no se guarda ni se aplica nada.`,
            })
          }
          const unoPorUno = (filas: FilaElegida[]) => filas.map(f => quedaAsi(f, f.choice))
          const porNumero = (total: number, deAvoqado: number) =>
            `en ${total - deAvoqado} se queda el número de Shopify y en ${deAvoqado} el de Avoqado.`
          const lasYaElegidas =
            ya <= UNO_POR_UNO && yaElegidas.length === ya ? unoPorUno(yaElegidas) : [porNumero(ya, va.deAvoqado - va.nuevasDeAvoqado)]
          const mensaje = [
            ...(todos && !guardadas ? ['No falta ningún producto por elegir.'] : []),
            ...(guardadas > UNO_POR_UNO
              ? [
                  todos
                    ? `En los ${productos(guardadas)} que faltan por elegir se queda el número de ${todos === 'AVOQADO' ? 'Avoqado' : 'Shopify'}.`
                    : `De los ${productos(guardadas)}, ${porNumero(guardadas, va.nuevasDeAvoqado)}`,
                ]
              : unoPorUno(nuevas)),
            ...(ya && !faltan
              ? [
                  `${cuerpo ? 'También se' : 'Se'} ${verbo(ya, 'aplica lo que ya estaba elegido en 1 producto', `aplica lo que ya estaba elegido en ${ya} productos`)}:`,
                  ...lasYaElegidas,
                ]
              : []),
            ...(sinEnsenar ? [`Aquí van ${lista.length} uno por uno: antes de decir que sí, pide ver los otros ${sinEnsenar}.`] : []),
            ...(faltan
              ? [
                  todos
                    ? `${productos(faltan)} ${verbo(faltan, 'se queda', 'se quedan')} por elegir, porque en Avoqado ${verbo(faltan, 'tiene', 'tienen')} decimales y Shopify sólo cuenta piezas enteras: por ahora sólo se guarda y no se aplica nada.`
                    : `Todavía ${verbo(faltan, 'falta', 'faltan')} ${productos(faltan)} por elegir: por ahora sólo se guarda y no se aplica nada.`,
                ]
              : [
                  'La conexión se aplica en los próximos minutos, producto por producto: los nuevos toman el número que tenga Shopify en ese momento, con lo que haya entrado y salido en Avoqado mientras se conectaba.',
                  // Así lo hace el trabajador (`decisionBajoCandado`): al primero que vuelve a pedir elección regresa a la vista previa, también si
                  // antes coincidía; si con el cambio ya coinciden, sigue (Codex existencias r1 H3 y r2 B3).
                  'En los que ya tenías, si antes de llegar a uno cambian sus números y hace falta elegir otra vez, ahí se detiene: lo ya aplicado se queda así.',
                  'Desde ahí, cada venta o devolución se refleja en los dos lados.',
                ]),
          ].join(' ')
          return text({
            ok: false,
            requiresConfirmation: true,
            venueId,
            // P2-4 + D1: el catálogo fija esta huella (con la credencial): si la conexión cambia, el confirm no guarda ni aplica.
            expectedSourceFingerprint: huellaDe(connection),
            ...(todos ? { todos } : {}),
            resumen,
            ...(lista.length ? { cambios } : {}),
            ...(cuerpo?.elecciones ? { faltanPorDecidir: faltan } : guardadas ? { faltanPorDecidir: resumen.porDecidir } : {}),
            // El catálogo fija estas cantidades en la confirmación (catalog.ts): si cambian, el token deja de servir.
            ...(cuerpo?.elecciones ? { expectedElecciones: cuerpo.elecciones } : {}),
            ...(sinEnsenar
              ? {
                  siguiente: vistos,
                  verLosDemas: `Enséñale los otros ${sinEnsenar} antes de pedir el «sí»: repite esta misma llamada con desde: ${vistos}, y luego con cada «siguiente» que te dé. Confirma con el confirmationToken de ésta, sin desde.`,
                }
              : {}),
            message: mensaje,
            explicacion: mensaje,
          })
        }
        if (huellaDe(connection) !== expectedSourceFingerprint) return text({ ok: false, needsInput: true, question: CONEXION_CAMBIO })
        let cuerpo: Cuerpo | null = null
        if (pedidas.length > 0 || todos) {
          if (pedidas.length > 0 && firmaDe(pedidas) !== firmaDe(expectedElecciones ?? [])) {
            return text({ ok: false, needsInput: true, question: VUELVE_A_VER })
          }
          // La forma (y «exactamente una de las dos») es la del cuerpo de la ruta: nunca se guarda sin pasar por ella.
          const forma = connectChoicesBodySchema.safeParse(todos ? { vista, todos } : { vista, elecciones: expectedElecciones })
          if (!forma.success) {
            return text({ ok: false, needsInput: true, question: forma.error.issues[0]?.message ?? VUELVE_A_VER })
          }
          cuerpo = { elecciones: forma.data.elecciones, todos: forma.data.todos }
        }
        const va = await ensayo(cuerpo)
        const otro = va && cayoEnOtro(exacto(va))
        if (otro) return otro
        let guardadas = 0
        if (cuerpo && va) {
          const g = await saveConnectChoices({ ...quien, vista, ...cuerpo, revisar: soloSiEs(exacto(va), exacto) })
          guardadas = g.guardadas
          // Como el servicio: un «en todos» que no encontró a nadie no cambió nada, y un no-op no se audita.
          if (g.guardadas > 0) {
            await auditMcpWrite(scope, {
              action: 'MCP_SHOPIFY_CONNECT_CHOICES_SAVED',
              entity: 'Venue',
              entityId: venueId,
              venueId,
              data: { guardadas: g.guardadas, porDecidir: g.porDecidir, ...(todos ? { todos } : {}) },
            })
          }
          if (g.porDecidir > 0) {
            return text({
              ok: true,
              venueId,
              guardadas: g.guardadas,
              aplicado: false,
              faltanPorDecidir: g.porDecidir,
              mensaje: `Se ${verbo(g.guardadas, 'guardó', 'guardaron')} ${cuantasElecciones(g.guardadas)}. Todavía ${verbo(g.porDecidir, 'falta', 'faltan')} ${productos(g.porDecidir)} por elegir, así que no se aplicó nada.`,
            })
          }
        }
        try {
          await aplicar(va ? soloSiEs(va.huella, h => h.huella) : () => {})
        } catch (e) {
          // Las elecciones ya quedaron guardadas: decir sólo que falló haría creer que no.
          if (!guardadas || !(e instanceof AppError)) throw e
          return text({
            ...{ ok: true, venueId, guardadas, aplicado: false },
            mensaje: `Se ${verbo(guardadas, 'guardó', 'guardaron')} ${cuantasElecciones(guardadas)}, pero la conexión no se aplicó: ${e.message}`,
          })
        }
        await auditMcpWrite(scope, { action: 'MCP_SHOPIFY_CONNECT_APPLIED', entity: 'Venue', entityId: venueId, venueId, data: {} })
        return text({
          ...{ ok: true, venueId, solicitado: true },
          mensaje: `${guardadas ? `Se ${verbo(guardadas, 'guardó', 'guardaron')} ${cuantasElecciones(guardadas)} y ya` : 'Ya'} se está aplicando la conexión: las existencias se ponen por partes en los próximos minutos.`,
        })
      } catch (e) {
        return rechazo(e)
      }
    },
  )

  server.tool(
    'shopify_disconnect',
    'Desconecta la tienda Shopify del local: Avoqado sigue vendiendo normal, pero el stock deja de actualizarse en los dos lados; los cambios que no alcanzaron a salir se descartan (un envío que ya iba en camino termina solo) y las diferencias abiertas de «Por revisar» se cierran. No requiere acceso al conector: quien lo perdió siempre puede salir. Primero muestra qué se desconecta; se aplica al llamar de nuevo con confirm:true. Requiere administrar la configuración.',
    { venueId: venueIdField(), expectedSourceFingerprint: huellaField(), confirm: confirmField() },
    async ({ venueId, expectedSourceFingerprint, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('settings:manage', venueId)
      try {
        const { connection } = await getShopifyOverview(venueId)
        if (!connection) return text({ ok: false, error: NO_CONECTADA })
        // La confirmación queda atada a la tienda, la ubicación, el enlace y la generación que se VIERON (P2-4: el catálogo
        // fija esta huella en el token, y el servicio vuelve a comparar enlace y generación bajo el candado de la sucursal).
        const huella = huellaDe(connection)
        if (confirm !== true || expectedSourceFingerprint === undefined) {
          return text({
            ok: false,
            requiresConfirmation: true,
            venueId,
            tienda: connection.shopDomain,
            ubicacion: connection.locationName,
            cambiosEnCamino: connection.conteos.pendientes,
            porRevisar: connection.conteos.porRevisar,
            expectedSourceFingerprint: huella,
            explicacion:
              'Avoqado seguirá vendiendo normal; el stock deja de sincronizarse con Shopify. Los cambios que no alcanzaron a salir se descartan, y las diferencias que sigan abiertas en «Por revisar» se cierran sin cambiar el stock de ningún producto.',
          })
        }
        if (huella !== expectedSourceFingerprint) return text({ ok: false, needsInput: true, question: CONEXION_CAMBIO })
        const r = await disconnectShopify({
          venueId,
          staffId: scope.staffId,
          expected: { linkId: connection.linkId, generation: connection.generation },
        })
        // Si otra persona se adelantó no hubo cambio: no se audita un hecho que no ocurrió.
        if (r.desconectada) {
          await auditMcpWrite(scope, { action: 'MCP_SHOPIFY_DISCONNECTED', entity: 'Venue', entityId: venueId, venueId, data: {} })
        }
        return text({ ok: true, venueId, desconectada: r.desconectada })
      } catch (e) {
        return rechazo(e)
      }
    },
  )
}
