/**
 * Etapa 3 del KDS — las estaciones del negocio vistas desde la pantalla de cocina.
 * Vive aparte de `kds.mobile.service` porque también lo consultan los cobros y las rondas.
 */
import { fraseDelCandado } from '@/mcp/planGate'
import type { Prisma } from '@prisma/client'
import logger from '../../config/logger'
import prisma from '../../utils/prismaClient'
import { resolveStationId, type RoutingConfig } from '../printing/printRouting.engine'
import { esCuentaDeUnaLlegada } from '../reservation/reservationPrepaymentPredicates'
import type { ScreenStation } from './kitchenTicketPlanning'
import { venueHasFeatureAccess } from '../access/basePlan.service'
import { ForbiddenError } from '../../errors/AppError'
import { esSinComanda } from '../printing/printConfig.service'
import { anotarDuda, marcarPantallaViva, pantallaConocida, pantallasConectadas } from './pantallasVivas'

type Db = Prisma.TransactionClient | typeof prisma

type ProductoConEstacion = { printStationId: string | null; category: { printStationId: string | null } | null }

type PreparationInput = {
  serviceCourse?: { preparationVersion?: number; kind?: string } | null
  promotionRef?: { selections: Array<{ serviceCourse?: { preparationVersion?: number } | null }> }
}

/** Validate before creating new preparation rows; payment retries of an existing sale remain compatible. */
export async function assertPreparationAuthoringAccess(venueId: string, items: PreparationInput[]): Promise<void> {
  const requested = items.some(
    item =>
      item.serviceCourse?.preparationVersion === 1 ||
      item.promotionRef?.selections.some(selection => selection.serviceCourse?.preparationVersion === 1),
  )
  if (requested && !(await venueHasFeatureAccess(venueId, 'KITCHEN_DISPLAY'))) {
    // Planes libres B2-S2 (Codex b3 r2 #3): el plan que trae la pantalla de cocina; apagado o con la v1, «Pro» como siempre.
    const mensaje = await fraseDelCandado('KITCHEN_DISPLAY', venueId, {
      conPlan: plan => `La preparación por producto requiere ${plan}.`,
      retirada: 'La preparación por producto ya no se incluye en los planes.',
      escribenos: 'La preparación por producto no viene en tu plan. Escríbenos para agregarla.',
    })
    throw new ForbiddenError(mensaje, 'FEATURE_ACCESS_REQUIRED')
  }
}

/**
 * ¿El negocio atiende alguna estación ACTIVA con pantalla de cocina? (spec 2026-09-24, etapa 1).
 * `!= null` y no `!== null`: un doble de prueba que devuelve `undefined` cuenta como «no hay».
 */
export async function venueTienePantallaDeCocina(venueId: string, db: Db = prisma): Promise<boolean> {
  const estacion = await db.printStation.findFirst({
    where: { venueId, active: true, hasKitchenDisplay: true },
    select: { id: true },
  })
  return estacion != null
}

/**
 * ¿Lo que entra ahora a cocina se ve en una pantalla? Prendida Y con el plan que la trae (hz:nube0000:na45839e). Sólo lo lee el historial y
 * nunca lanza: si no se pudo saber, contesta que sí, y una comanda de más ahí es mejor que una que falta.
 */
export async function cocinaEnPantalla(venueId: string): Promise<boolean> {
  try {
    return (await venueTienePantallaDeCocina(venueId)) && (await venueHasFeatureAccess(venueId, 'KITCHEN_DISPLAY'))
  } catch (error) {
    logger.warn('[KDS] no se pudo saber si la cocina se ve en pantalla; la comanda cuenta en el historial', {
      venueId,
      error: error instanceof Error ? error.message : String(error),
    })
    return true
  }
}

/**
 * D6 de Flautas (Codex r8 #1 y r9 #1): la pantalla de [stationId] acaba de leer su tablero. Una estación que ya tiene marca
 * sólo la renueva (sin consulta). La primera vez (o tras 10 min sin leer) sólo entra si es una estación ACTIVA con pantalla de
 * ESTE negocio: un id cualquiera no ocupa lugar ni desplaza a una pantalla real. No se espera ni lanza (r6 #6: no puede tumbar
 * el tablero). Si la revisión falla NO se marca (nada sin comprobar entra al mapa) y se anota la duda: durante una ventana
 * la lista sale con `completo` falso y la caja no da a nadie por desconectado (r7 #5).
 */
export function registrarLecturaDelTablero(venueId: string, stationId: string, db: Db = prisma): void {
  if (pantallaConocida(venueId, stationId)) {
    marcarPantallaViva(venueId, stationId)
    return
  }
  db.printStation
    .findFirst({ where: { id: stationId, venueId, active: true, hasKitchenDisplay: true }, select: { id: true } })
    .then(estacion => {
      if (estacion != null) marcarPantallaViva(venueId, stationId)
    })
    .catch(error => {
      logger.warn('KDS: no se pudo revisar la estación de la pantalla; la lista de desconectadas queda en duda', {
        venueId,
        stationId,
        error: String(error),
      })
      anotarDuda()
    })
}

export interface PantallasDesconectadas {
  /** `false` = el negocio no tiene ninguna pantalla de cocina efectiva (casilla Y plan): la caja pregunta más despacio. */
  hayPantallas: boolean
  /** Ids de las estaciones con pantalla efectiva HOY. La caja sólo calla el «No salió» de una estación que esté aquí. */
  pantallas: string[]
  /** `false` justo después de arrancar el servidor: todavía no se puede dar a ninguna por desconectada. */
  completo: boolean
  /** Estaciones activas con pantalla cuya pantalla no ha pedido su tablero en la ventana. Vacío si `completo` es `false`. */
  desconectadas: Array<{ id: string; name: string }>
}

/**
 * D6 de Flautas (20-nov, opción B simplificada tras Codex r7): qué pantallas de cocina NO están conectadas a internet, decidido
 * SÓLO aquí. Las estaciones salen de la base (siempre al día, no de la copia de la caja) con la misma regla de «pantalla
 * efectiva» que `buildPrintConfig` (activa, con la casilla, con comanda y con el plan); las vivas, de `pantallasVivas` (la
 * última lectura de su tablero). La caja sólo enseña los nombres. Sólo lee; un negocio real tiene 1-5 estaciones.
 */
export async function pantallasDesconectadas(
  venueId: string,
  reloj: { ahora?: number; arranque?: number } = {},
  db: Db = prisma,
): Promise<PantallasDesconectadas> {
  const filas = await db.printStation.findMany({
    where: { venueId, active: true, hasKitchenDisplay: true },
    select: { id: true, name: true, sendsComanda: true },
    orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
    take: 100,
  })
  const conPantalla = filas.filter(f => !esSinComanda(f))
  if (conPantalla.length === 0 || !(await venueHasFeatureAccess(venueId, 'KITCHEN_DISPLAY'))) {
    return { hayPantallas: false, pantallas: [], completo: true, desconectadas: [] }
  }
  const { conectadas, completo } = pantallasConectadas(venueId, reloj.ahora, reloj.arranque)
  const vivas = new Set(conectadas)
  return {
    hayPantallas: true,
    pantallas: conPantalla.map(f => f.id),
    completo,
    desconectadas: completo ? conPantalla.filter(f => !vivas.has(f.id)).map(f => ({ id: f.id, name: f.name })) : [],
  }
}

export interface EstacionesDelNegocio {
  /** La MISMA regla que la print-config de la caja (`buildPrintConfig` → `routingConfigFrom`). */
  routing: RoutingConfig
  /** Estaciones activas con pantalla, con su «cuenta nueva». */
  screens: ScreenStation[]
  /** Estaciones «No lleva comanda»: siguen en `activeStationIds` (su ruteo resuelve ahí) pero nunca son pantalla ni default. */
  sinComanda: Set<string>
}

/** Las estaciones en UNA consulta. Un negocio real tiene 1-5; el tope es defensa. */
export async function estacionesDelNegocio(venueId: string, db: Db = prisma): Promise<EstacionesDelNegocio> {
  const filas = await db.printStation.findMany({
    where: { venueId },
    select: {
      id: true,
      active: true,
      isDefault: true,
      hasKitchenDisplay: true,
      kitchenDisplaySince: true,
      createdAt: true,
      sendsComanda: true,
    },
    orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
    take: 100,
  })
  const activas = filas.filter(f => f.active)
  // Mismo dominio que `buildPrintConfig`: una «No lleva comanda» nunca es default ni pantalla, aunque la fila diga otra cosa.
  const conComanda = activas.filter(f => !esSinComanda(f))
  return {
    routing: {
      defaultStationId: conComanda.find(f => f.isDefault)?.id ?? null,
      activeStationIds: new Set(activas.map(f => f.id)),
    },
    // Sin sello (no debería pasar tras el relleno de la migración): cuenta desde que se creó la estación.
    screens: conComanda.filter(f => f.hasKitchenDisplay).map(f => ({ id: f.id, since: f.kitchenDisplaySince ?? f.createdAt })),
    sinComanda: new Set(activas.filter(f => esSinComanda(f)).map(f => f.id)),
  }
}

/**
 * hz:nube0000:na59c6c6: ¿lo que se agrega a la cuenta de una cita se queda sin sello de cocina? Se decide UNA vez, al guardarlo, y queda en
 * `sentToKitchenAt`: con sello va en papel ahora y el cobro se lo salta; sin sello, la pantalla lo recibe al cobrar («No lleva comanda»: en
 * ninguna). [momento]: el sello, para que una pantalla prendida después no cuente (no enseña lo anterior). null = no es la cuenta de una cita.
 */
export async function esperaAlCobroEnLaCita(
  venueId: string,
  orderId: string,
  momento: Date,
): Promise<((p: ProductoConEstacion) => boolean) | null> {
  const cuenta = await prisma.order.findFirst({
    where: { id: orderId, venueId },
    select: { reservationId: true, source: true, tableId: true },
  })
  if (!cuenta || !esCuentaDeUnaLlegada(cuenta)) return null
  const { routing, screens, sinComanda } = await estacionesDelNegocio(venueId)
  // Como `buildPrintConfig`: sin el plan nadie puede abrir la pantalla.
  const conPlan = screens.length > 0 && (await venueHasFeatureAccess(venueId, 'KITCHEN_DISPLAY'))
  const pantallas = new Set(conPlan ? screens.filter(s => s.since <= momento).map(s => s.id) : [])
  return p => {
    const estacion = resolveStationId(
      { productStationId: p.printStationId, categoryStationId: p.category?.printStationId ?? null },
      routing,
    )
    return estacion === null ? pantallas.size > 0 : pantallas.has(estacion) || sinComanda.has(estacion)
  }
}

/**
 * Uber: su comanda (una por pedido, sin partir) va a la estación DEFAULT con pantalla, o a la primera con
 * pantalla. Así sólo esa pantalla puede avisarle a Uber «listo». Nunca lanza: si falla, la comanda nace
 * «Sin estación» (sale en todas) en vez de no nacer.
 */
export async function estacionDePantallaParaReparto(venueId: string): Promise<string | null> {
  try {
    const fila = await prisma.printStation.findFirst({
      where: { venueId, active: true, hasKitchenDisplay: true },
      orderBy: [{ isDefault: 'desc' }, { displayOrder: 'asc' }, { name: 'asc' }],
      select: { id: true },
    })
    return fila?.id ?? null
  } catch (error) {
    logger.warn('[KDS] no se pudo elegir la estación del pedido de reparto; sale «Sin estación»', {
      venueId,
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

/**
 * ¿Esta venta o ronda necesita comanda de pantalla? Se resuelve FUERA de la transacción de dinero y nunca
 * lanza: saber si hay pantalla no puede tumbar un cobro.
 *
 * 🔴 hz:ce654971:D5 (Codex r4 B12): si no se puede saber, contesta `true` («en duda, manda»). Antes contestaba `false` y la venta
 * se confirmaba sin marca ni aviso: se perdía el único aviso a cocina. De más no cuesta nada: el autor relee las estaciones cuando
 * la base conteste y, sin pantalla, limpia la marca sin armar nada.
 */
export async function debeMarcarCocina(venueId: string, options: { hasPreparation?: boolean; orderId?: string } = {}): Promise<boolean> {
  return (await consultarCocina(venueId, options)) !== false
}

/**
 * Lo mismo que `debeMarcarCocina`, distinguiendo la duda: `null` = no se pudo saber. Para quien AFIRMA algo con la respuesta
 * (la bitácora «comanda omitida» de una venta tardía, Codex r1 #2): en duda se marca, pero no se afirma que había cocina.
 */
export async function consultarCocina(
  venueId: string,
  options: { hasPreparation?: boolean; orderId?: string } = {},
): Promise<boolean | null> {
  try {
    if (await venueTienePantallaDeCocina(venueId)) return true
    const hasPreparation =
      options.hasPreparation ||
      (options.orderId &&
        (await prisma.orderItem.findFirst({
          where: { orderId: options.orderId, order: { venueId }, serviceCourse: { path: ['preparationVersion'], equals: 1 } },
          select: { id: true },
        })))
    return Boolean(hasPreparation) && (await venueHasFeatureAccess(venueId, 'KITCHEN_DISPLAY'))
  } catch (error) {
    logger.warn('[KDS] no se pudo saber si el negocio tiene pantalla; la venta deja la marca de cocina y el armado decide después', {
      venueId,
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}
