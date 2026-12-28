import { Prisma, type OnlineOrderingSettings } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { utcTs } from '@/utils/sqlDates'
import { BadRequestError, ConflictError } from '@/errors/AppError'
import { normalizeLegacyActivityActor } from '@/lib/activityAuditActor'
import { logAction } from '@/services/dashboard/activity-log.service'
import type { HorarioSemanal } from '@/services/delivery-channels/core/deliveryHours.service'
import { isValidOrderingHours } from './hours'
import { findCardMerchant } from './card/merchant'
import { FOLIO_DEVICE_WINDOW_MS } from './constants'
import type { FloorPauseMinutes, OnlineOrderingConfig, OnlineOrderingSettingsPatch } from './types'
import { emitStoreChanged } from './traySocket'
import { estadoDeCajas, hayCajaCapazDePagados, MENSAJE_NO_AL_LLEGAR_DEVICE } from './alLlegar/cajaSignal.service'

export const DEFAULT_CONFIG: OnlineOrderingConfig = {
  enabled: false,
  minOrderAmount: 0,
  defaultPrepMinutes: 15,
  acceptsPayAtPickup: true,
  // A (founder, 2-nov): la tarjeta viene PRENDIDA; cobra en cuanto el negocio tenga su Stripe listo (`findCardMerchant`).
  acceptsCardOnline: true,
  manualPause: false,
  pausedUntil: null,
  hours: null,
  // R37: toda fila nueva nace en «Mi equipo»; «Nadie» sólo lo pone quien lo manda.
  requiresAcceptance: true,
  // D661 (r1 #7): la tarjeta de «Nadie» viene APAGADA y sólo la prende el negocio (cobrar sin caja que lo abra no se hereda de nadie).
  cardOnlineNadie: false,
  // Pedir sin caja prendida: apagado de fábrica; lo prende el negocio.
  prepareOnArrival: false,
  // Shake al salir de clase (hz:a5bfc2b4:D1): piezas de la barra por ventana de 15 min de salida, entre todas las clientas.
  bebidasPorSalida: 6,
  // Tarjeta con la caja apagada (hz:be9ff982:D1): apagada de fábrica; sólo la prende el negocio con sus cuatro condiciones.
  cardAlLlegar: false,
}

export type OnlineOrderingSettingsRead = OnlineOrderingConfig & {
  lastInboxPollAt: Date | null
  lastToPayPollAt: Date | null
  /** D662 parte 2: último «Reanudar» (o paso a «Mi equipo»): la pausa sola sólo cuenta pedidos con hora límite posterior. */
  autoPauseResumedAt?: Date | null
  /** D662 v4: cuándo se guardó la fila (Prisma `@updatedAt`; Reanudar, pausar, ajustes y latidos la mueven). */
  updatedAt?: Date | null
  /** D662 v5 (Codex p2v5-r4 #5): la versión de la fila; la sube la base en cada UPDATE, en el orden en que se confirman. */
  version?: number | null
}

function rowToConfig(row: OnlineOrderingSettings): OnlineOrderingSettingsRead {
  return {
    enabled: row.enabled,
    minOrderAmount: Number(row.minOrderAmount),
    defaultPrepMinutes: row.defaultPrepMinutes,
    acceptsPayAtPickup: row.acceptsPayAtPickup,
    acceptsCardOnline: row.acceptsCardOnline,
    manualPause: row.manualPause,
    pausedUntil: row.pausedUntil ? row.pausedUntil.toISOString() : null,
    hours: (row.hours as unknown as HorarioSemanal | null) ?? null,
    requiresAcceptance: row.requiresAcceptance,
    cardOnlineNadie: row.cardOnlineNadie,
    // `?? false`: una fila leída de una réplica o mock anterior a la columna no es «prendido».
    prepareOnArrival: row.prepareOnArrival ?? false,
    bebidasPorSalida: row.bebidasPorSalida ?? DEFAULT_CONFIG.bebidasPorSalida,
    cardAlLlegar: row.cardAlLlegar ?? false,
    lastInboxPollAt: row.lastInboxPollAt ?? null,
    lastToPayPollAt: row.lastToPayPollAt ?? null,
    autoPauseResumedAt: row.autoPauseResumedAt ?? null,
    updatedAt: row.updatedAt ?? null,
    version: row.version ?? null,
  }
}

/** Ajustes del venue; sin fila devuelve los defaults (apagado). `db`: la transacción de quien ya tomó sus candados (pedido guardado). */
export async function getSettings(venueId: string, db: Prisma.TransactionClient = prisma): Promise<OnlineOrderingSettingsRead> {
  return (await getSettingsWithSaved(venueId, db)).settings
}

/** D661 (D2): los latidos de la caja que avisa los pedidos pagados en línea (Ruling 7), de la misma fila. */
export interface CardAlertBeats {
  lastCardAlertPollAt: Date | null
  cardAlertFastPollAt: Date | null
}

/**
 * Igual que `getSettings` y además dice si la fila existe (R66: `saved` false = siguen los ajustes de fábrica), en UNA sola lectura.
 * D661 (D2): de esa misma lectura, los latidos de la caja que avisa (para el bloque `cardNadie` de la vista; no entran a los ajustes).
 */
export async function getSettingsWithSaved(
  venueId: string,
  db: Prisma.TransactionClient = prisma,
): Promise<{ settings: OnlineOrderingSettingsRead; saved: boolean; cardAlerts: CardAlertBeats }> {
  const row = await db.onlineOrderingSettings.findUnique({ where: { venueId } })
  return {
    settings: row ? rowToConfig(row) : { ...DEFAULT_CONFIG, lastInboxPollAt: null, lastToPayPollAt: null },
    saved: !!row,
    cardAlerts: { lastCardAlertPollAt: row?.lastCardAlertPollAt ?? null, cardAlertFastPollAt: row?.cardAlertFastPollAt ?? null },
  }
}

export interface VenueContact {
  address: string | null
  phone: string | null
}

type VenueContactFields = {
  address?: string | null
  city?: string | null
  state?: string | null
  zipCode?: string | null
  phone?: string | null
}

/** Domicilio y teléfono del negocio como los ve el comensal: partes no vacías unidas con «, »; en blanco ⇒ `null`. */
export function buildVenueContact(venue: VenueContactFields): VenueContact {
  const address = [venue.address, venue.city, venue.state, venue.zipCode]
    .map(part => part?.trim())
    .filter(Boolean)
    .join(', ')
  return { address: address || null, phone: venue.phone?.trim() || null }
}

export type StoreRequirement = 'address' | 'phone' | 'privacyNotice'

/**
 * R18: encender exige domicilio (la CALLE: ciudad, estado o CP solos no bastan), teléfono y aviso de privacidad PUBLICADO (LFPC
 * 76 Bis y LFPDPPP: el responsable frente al comensal es el restaurante). La plantilla de precarga no es un aviso publicado: «publicado»
 * ⇔ el negocio tiene al menos UNA versión propia (`getCurrentPrivacyNotice` devuelve `esPlantilla: false` justo entonces).
 *
 * r5: `db` es la conexión con la que se lee. `updateSettings` pasa su `tx`: leer con el cliente raíz mientras la transacción retiene
 * su conexión pedía una segunda por solicitud, y con el pool lleno de esperas del candado se atoraba hasta el timeout.
 */
export async function storeRequirements(
  venueId: string,
  db: Pick<Prisma.TransactionClient, 'venue' | 'privacyNoticeVersion'> = prisma,
): Promise<Record<StoreRequirement, boolean>> {
  const [venue, notice] = await Promise.all([
    db.venue.findUnique({ where: { id: venueId }, select: { address: true, phone: true } }),
    db.privacyNoticeVersion.findFirst({ where: { venueId }, select: { id: true } }),
  ])
  return { address: !!venue?.address?.trim(), phone: !!venue?.phone?.trim(), privacyNotice: !!notice }
}

const REQUIREMENT_LABEL: Record<StoreRequirement, string> = {
  address: 'el domicilio del negocio',
  phone: 'el teléfono del negocio',
  privacyNotice: 'el aviso de privacidad publicado',
}
/** «a», «a y b», «a, b y c» (el `lib` del tsconfig no trae `Intl.ListFormat`). */
const enLista = (xs: string[]): string => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} y ${xs[xs.length - 1]}`)

async function assertStoreRequirements(
  venueId: string,
  db: Pick<Prisma.TransactionClient, 'venue' | 'privacyNoticeVersion'>,
): Promise<void> {
  const met = await storeRequirements(venueId, db)
  const missing = (Object.keys(REQUIREMENT_LABEL) as StoreRequirement[]).filter(r => !met[r])
  if (missing.length === 0) return
  throw new BadRequestError(
    `Para encender la tienda ${missing.length === 1 ? 'falta' : 'faltan'} ${enLista(missing.map(r => REQUIREMENT_LABEL[r]))}.`,
    'STORE_REQUIREMENTS_MISSING',
    { missing },
  )
}

/** R16: el horario de reservas, si existe y es válido, para la PRIMERA fila de ajustes (`updateSettings` y el primer latido de folios). */
export async function preloadReservationHours(tx: Prisma.TransactionClient, venueId: string): Promise<Prisma.InputJsonValue | undefined> {
  const reservas = await tx.reservationSettings.findUnique({ where: { venueId }, select: { operatingHours: true } })
  return isValidOrderingHours(reservas?.operatingHours) ? (reservas!.operatingHours as unknown as Prisma.InputJsonValue) : undefined
}

/** Lo que falta para prender «Tarjeta con la caja apagada» (`CARD_AL_LLEGAR_REQUIRES`, `details.falta`), en llano para el panel y el MCP. */
const MENSAJE_CARD_AL_LLEGAR = {
  NADIE: 'Para cobrar con tarjeta al pedir con la caja apagada, la tienda debe estar en «No, entran solos».',
  AL_LLEGAR: 'Para cobrar con tarjeta al pedir con la caja apagada, prende antes «Pedir con la caja apagada».',
  TARJETA_NADIE: 'Para cobrar con tarjeta al pedir con la caja apagada, prende antes el pago con tarjeta de «No, entran solos».',
  CAJA: 'Ninguna caja puede recibir pedidos pagados todavía: actualiza la terminal o el POS y ábrelo una vez con alguien que pueda cobrar.',
} as const

/**
 * Qué falta para prender «Tarjeta con la caja apagada», sobre los ajustes como QUEDARÍAN: pide «Nadie», «pedir con la caja apagada», la
 * tarjeta de «Nadie» y una caja capaz de pagados vigente (`hayCajaCapazDePagados`: la señal por aparato y persona, con la hora del
 * servidor; sólo se consulta si lo anterior ya está cumplido). Dice UNA cosa, en ese orden; `null` si no falta nada. La decide el guardado
 * (con su `tx`, bajo el candado) y la adelanta la vista previa del MCP.
 */
export async function faltaParaCardAlLlegar(
  venueId: string,
  quedaria: Pick<OnlineOrderingConfig, 'requiresAcceptance' | 'prepareOnArrival' | 'cardOnlineNadie'>,
  db: Prisma.TransactionClient = prisma,
): Promise<ConflictError | null> {
  const falta =
    quedaria.requiresAcceptance !== false
      ? 'NADIE'
      : !quedaria.prepareOnArrival
        ? 'AL_LLEGAR'
        : !quedaria.cardOnlineNadie
          ? 'TARJETA_NADIE'
          : !(await hayCajaCapazDePagados(venueId, new Date(), db))
            ? 'CAJA'
            : null
  return falta ? new ConflictError(MENSAJE_CARD_AL_LLEGAR[falta], 'CARD_AL_LLEGAR_REQUIRES', { falta }) : null
}

/**
 * Todo lo que un cambio de ajustes puede rechazar, sobre lo que QUEDARÍA. `updateSettings` lo corre bajo su candado; la vista previa del
 * asistente, antes de pedir el «sí» (hz:3d4be3d8:D1). No escribe.
 */
export async function juzgarAjustes(db: Prisma.TransactionClient, venueId: string, rawPatch: OnlineOrderingSettingsPatch) {
  // R9: «Nadie» se paga en caja, así que en el mismo parche `requiresAcceptance:false` gana sobre `acceptsPayAtPickup:false`.
  const patch: OnlineOrderingSettingsPatch = rawPatch.requiresAcceptance === false ? { ...rawPatch, acceptsPayAtPickup: true } : rawPatch
  const existing = await db.onlineOrderingSettings.findUnique({ where: { venueId } })
  const current = existing ? rowToConfig(existing) : { ...DEFAULT_CONFIG, lastInboxPollAt: null, lastToPayPollAt: null }
  // R18: sólo al PASAR de apagada (o sin fila) a encendida; apagar, otros campos o repetir `enabled: true` nunca lo exigen. Se
  // decide sobre el estado leído bajo el candado; los requisitos son datos del negocio (fuera de este candado) pero se leen con
  // el `db` de quien llama (r5: nunca el cliente raíz aquí dentro) y si falta algo la transacción se deshace sin escribir.
  if (!current.enabled && patch.enabled === true) await assertStoreRequirements(venueId, db)
  // A (founder, 2-nov): el switch de tarjeta es la PREFERENCIA del negocio y viene prendido; prenderlo no exige Stripe (la tienda
  // ofrece tarjeta sólo con un comercio cobrable, `getInfo`). Lo que sí se exige es no dejar la tienda sin cómo cobrar.
  // R16: la primera vez, el horario arranca con el de reservas si existe y es válido. Sin horario la tienda abriría 24 h; la
  // casa ya decidió lo contrario para reparto (`deliveryHours.service.ts`: equivocarse hacia 24/7 mete pedidos de madrugada).
  // H5 (r2): con la validación de PEDIDOS (admite 22:00–02:00), no la de reparto, que descartaría un horario nocturno.
  const preloadHours = !existing && patch.hours === undefined ? await preloadReservationHours(db, venueId) : undefined

  const merged = {
    ...current,
    ...patch,
    hours: patch.hours !== undefined ? patch.hours : (current.hours ?? (preloadHours as unknown as HorarioSemanal | undefined) ?? null),
  }
  // Tienda híbrida, sobre el estado COMBINADO (lo leído bajo el candado + el parche). `=== false` y no `!`: una fila sin el campo no es «Nadie».
  if (merged.requiresAcceptance === false) {
    if (!merged.acceptsPayAtPickup) throw new BadRequestError('Con "Nadie" se paga en caja', 'PAY_AT_PICKUP_REQUIRED')
    if (merged.enabled && !merged.hours) {
      throw new BadRequestError('Pon tu horario: con "Nadie", los folios se cancelan al cierre', 'HOURS_REQUIRED')
    }
    // Sólo al ENTRAR a «Nadie» con la tienda encendida (encender, o pasar a «Nadie» ya encendida); quien ya está ahí no lo repite.
    const yaEstabaAsi = current.enabled && current.requiresAcceptance === false
    const hayLatido = !!current.lastToPayPollAt && Date.now() - current.lastToPayPollAt.getTime() <= FOLIO_DEVICE_WINDOW_MS
    if (merged.enabled && !yaEstabaAsi && !hayLatido) {
      throw new ConflictError('Ningún aparato puede cobrar folios todavía: actualiza la terminal o el POS', 'NO_FOLIO_DEVICE')
    }
  }
  // D661 (r1 #10): sólo al PRENDER la tarjeta de «Nadie», en cualquier modo (es el consentimiento para cuando esté en «Nadie»), exige
  // que una caja ACTUALIZADA haya avisado en la misma ventana que los folios. Apagarla o repetirla nunca lo pide. Lo que de verdad
  // protege al cobro es la regla del sondeo rápido (90 s) de `cardOnlineAvailable`; esto evita prender algo que hoy no tiene quién lo abra.
  if (patch.cardOnlineNadie === true && !current.cardOnlineNadie) {
    const avisoDeCaja = existing?.lastCardAlertPollAt
    if (!avisoDeCaja || Date.now() - avisoDeCaja.getTime() > FOLIO_DEVICE_WINDOW_MS) {
      throw new ConflictError(
        'Ninguna caja puede avisar los pedidos pagados en línea todavía: actualiza la terminal o el POS',
        'NO_CARD_ALERT_DEVICE',
      )
    }
  }

  // Pedir sin caja prendida (§3.9): sólo al PRENDER «al llegar» exige una caja capaz (app nueva con quien cobra y abre pedidos, en 7 días),
  // leída bajo el candado. Apagarlo o repetirlo nunca lo pide, y las cajas viejas nunca bloquean: sólo salen en el aviso de la vista.
  if (patch.prepareOnArrival === true && !current.prepareOnArrival && !(await estadoDeCajas(venueId, new Date(), db)).hayCapaz) {
    throw new ConflictError(MENSAJE_NO_AL_LLEGAR_DEVICE, 'NO_AL_LLEGAR_DEVICE')
  }

  // Tarjeta con la caja apagada (hz:be9ff982:D1): sólo al PRENDERLA, sobre lo que QUEDARÍA (lo leído bajo el candado + el parche).
  // Apagarla o repetirla nunca lo pide; apagar «al llegar» después la deja guardada (sólo deja de ofrecerse).
  if (patch.cardAlLlegar === true && !current.cardAlLlegar) {
    const falta = await faltaParaCardAlLlegar(venueId, merged, db)
    if (falta) throw falta
  }

  if (merged.enabled && !merged.acceptsPayAtPickup) {
    if (!merged.acceptsCardOnline) throw new BadRequestError('Activa al menos un medio de pago para recibir pedidos.', 'NO_PAYMENT_MODE')
    // Sólo tarjeta: se consulta Stripe al ENCENDER la tienda o al QUITAR pagar al recoger (R31: el panel manda sólo lo que cambió
    // —`buildPatch`— y el MCP lo que quiera; repetir los mismos valores con la cuenta caída no bloquea otros cambios, porque se
    // compara contra lo leído bajo el candado; la tienda ya se ve en pausa por sí sola).
    const llegaASoloTarjeta =
      (patch.enabled === true && !current.enabled) || (patch.acceptsPayAtPickup === false && current.acceptsPayAtPickup)
    if (llegaASoloTarjeta && !(await findCardMerchant(db, venueId))) {
      throw new BadRequestError(
        'Sin «Pagar al recoger» la tienda sólo cobraría con tarjeta, y tu cuenta de Stripe todavía no puede cobrar: déjalo prendido o conecta tu Stripe en Ligas de pago.',
        'NO_PAYMENT_MODE',
      )
    }
  }
  return { patch, existing, current, preloadHours }
}

/**
 * A6 (P1-05): leer, combinar, validar y escribir van en UNA transacción con el candado del negocio (`pg_advisory_xact_lock`, sin
 * Redis): dos cambios simultáneos («encender» y «quitar pagar al recoger») se serializan y el segundo valida sobre el primero, así
 * nunca queda encendida sin medio de pago. El candado cubre también la primera creación (sin fila todavía). La bitácora va después.
 */
export async function updateSettings(
  venueId: string,
  rawPatch: OnlineOrderingSettingsPatch,
  actorStaffId: string | null,
): Promise<OnlineOrderingSettingsRead> {
  const { row, bitacora, expresoLaTarjeta, cardFrom } = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'online-ordering-settings:' + venueId}))`

    const { patch, current, preloadHours } = await juzgarAjustes(tx, venueId, rawPatch)

    const data: Prisma.OnlineOrderingSettingsUncheckedUpdateInput = {}
    if (patch.enabled !== undefined) data.enabled = patch.enabled
    if (patch.minOrderAmount !== undefined) data.minOrderAmount = patch.minOrderAmount
    if (patch.defaultPrepMinutes !== undefined) data.defaultPrepMinutes = patch.defaultPrepMinutes
    if (patch.acceptsPayAtPickup !== undefined) data.acceptsPayAtPickup = patch.acceptsPayAtPickup
    if (patch.acceptsCardOnline !== undefined) data.acceptsCardOnline = patch.acceptsCardOnline
    if (patch.requiresAcceptance !== undefined) data.requiresAcceptance = patch.requiresAcceptance
    if (patch.cardOnlineNadie !== undefined) data.cardOnlineNadie = patch.cardOnlineNadie
    if (patch.prepareOnArrival !== undefined) data.prepareOnArrival = patch.prepareOnArrival
    if (patch.bebidasPorSalida !== undefined) data.bebidasPorSalida = patch.bebidasPorSalida
    if (patch.cardAlLlegar !== undefined) data.cardAlLlegar = patch.cardAlLlegar
    if (patch.manualPause !== undefined) data.manualPause = patch.manualPause
    if (patch.pausedUntil !== undefined) data.pausedUntil = patch.pausedUntil ? new Date(patch.pausedUntil) : null
    if (patch.hours !== undefined) data.hours = patch.hours === null ? Prisma.DbNull : (patch.hours as unknown as Prisma.InputJsonValue)

    const row = await tx.onlineOrderingSettings.upsert({
      where: { venueId },
      // D662 parte 2: una fila nueva nace con el corte de la pausa sola puesto (sin la gracia del despliegue; Codex p2-r5 #2).
      create: {
        ...(data as Prisma.OnlineOrderingSettingsUncheckedCreateInput),
        venueId,
        autoPauseResumedAt: new Date(),
        ...(preloadHours ? { hours: preloadHours } : {}),
      },
      update: data,
    })
    const bitacora = {
      changed: Object.keys(patch),
      patch: JSON.parse(JSON.stringify(patch)),
      ...(patch.requiresAcceptance !== undefined && patch.requiresAcceptance !== current.requiresAcceptance
        ? { requiresAcceptance: { de: current.requiresAcceptance, a: patch.requiresAcceptance } }
        : {}),
      ...(patch.cardOnlineNadie !== undefined && patch.cardOnlineNadie !== current.cardOnlineNadie
        ? { cardOnlineNadie: { de: current.cardOnlineNadie, a: patch.cardOnlineNadie } }
        : {}),
      // Codex M3: «Pedir con la caja apagada» deja su «de → a» como la tarjeta de «Nadie».
      ...(patch.prepareOnArrival !== undefined && patch.prepareOnArrival !== current.prepareOnArrival
        ? { prepareOnArrival: { de: current.prepareOnArrival, a: patch.prepareOnArrival } }
        : {}),
      ...(patch.bebidasPorSalida !== undefined && patch.bebidasPorSalida !== current.bebidasPorSalida
        ? { bebidasPorSalida: { de: current.bebidasPorSalida, a: patch.bebidasPorSalida } }
        : {}),
      // Tarjeta con la caja apagada: su «de → a», como la tarjeta de «Nadie».
      ...(patch.cardAlLlegar !== undefined && patch.cardAlLlegar !== current.cardAlLlegar
        ? { cardAlLlegar: { de: current.cardAlLlegar, a: patch.cardAlLlegar } }
        : {}),
      ...(preloadHours ? { horarioPrecargadoDeReservas: true } : {}),
    }
    // La tarjeta viene prendida para quien nunca expresó el switch, y eso se decide por esta entrada: va en la MISMA transacción,
    // para que el relleno nunca la adelante y no se pierda si falla. Lo demás sigue como auditoría de mejor esfuerzo, afuera.
    const expresoLaTarjeta = patch.acceptsCardOnline !== undefined
    if (expresoLaTarjeta) {
      const actor = normalizeLegacyActivityActor(actorStaffId, bitacora)
      await tx.activityLog.create({
        data: {
          staffId: actor.staffId,
          venueId,
          action: 'ONLINE_ORDERING_SETTINGS_UPDATED',
          entity: 'OnlineOrderingSettings',
          entityId: row.id,
          data: actor.data,
        },
      })
    }
    return { row, bitacora, expresoLaTarjeta, cardFrom: current.acceptsCardOnline }
  })

  if (!expresoLaTarjeta) {
    void logAction({
      staffId: actorStaffId,
      venueId,
      action: 'ONLINE_ORDERING_SETTINGS_UPDATED',
      entity: 'OnlineOrderingSettings',
      entityId: row.id,
      data: bitacora,
    })
  }

  if (row.acceptsCardOnline !== cardFrom) {
    void logAction({
      staffId: actorStaffId,
      venueId,
      action: 'ONLINE_ORDERING_CARD_TOGGLED',
      entity: 'OnlineOrderingSettings',
      entityId: row.id,
      data: { from: cardFrom, to: row.acceptsCardOnline },
    })
  }

  emitStoreChanged(venueId)
  return rowToConfig(row)
}

const noConfigurada = () =>
  new BadRequestError('La tienda en línea de este negocio todavía no está configurada.', 'ONLINE_ORDERING_NOT_CONFIGURED')

export async function exigirTiendaConfigurada(venueId: string): Promise<void> {
  if (!(await prisma.onlineOrderingSettings.count({ where: { venueId } }))) throw noConfigurada()
}

/**
 * R12: se frena la tienda 15, 30 o 60 minutos —o se reanuda con `null`— con el permiso `online-orders:pause` (D7, founder
 * 16-oct: gerente para arriba por default, otorgable; en el POS, con el PIN del gerente). Sólo toca `pausedUntil`; la pausa del
 * gerente (`manualPause`) sigue en ajustes, y la respuesta la incluye (M-8): reanudar con ella puesta deja la tienda frenada.
 * No crea la fila: pausar una tienda que nunca se configuró no tiene sentido (y crearla aquí se saltaría la precarga del horario).
 */
export async function pauseOnlineOrdering(
  venueId: string,
  minutes: FloorPauseMinutes | null,
  actorStaffId: string | null,
  now: Date = new Date(),
): Promise<{ pausedUntil: string | null; manualPause: boolean }> {
  const pausedUntil = minutes === null ? null : new Date(now.getTime() + minutes * 60_000)
  if (minutes !== null) {
    // Pausar 15/30/60 es UNA escritura simple, como antes de la pausa sola (Codex p2v5-r3 #8): una transacción interactiva pediría su
    // conexión con un tope de 2 s y, con el pool ocupado, fallaría antes de pausar. No toca `autoPauseResumedAt`: al vencer, la tienda
    // sigue pausada sola hasta «Reanudar».
    const r = await prisma.onlineOrderingSettings.updateMany({ where: { venueId }, data: { pausedUntil } })
    if (r.count === 0) throw noConfigurada()
  } else {
    // «Reanudar» quita la pausa temporal y sube el corte de la pausa sola en UNA instrucción sobre la MISMA fila (Codex p2v5-r2 #8 y
    // p2v5-r4 #4): nunca queda a medias y, sin transacción interactiva (tope de 2 s para conseguir conexión), espera como cualquier
    // escritura simple, igual que en develop. D662 parte 2 (v3): también quita la pausa sola (la del piso y la de las apps viejas, que
    // llaman igual): el corte sube a AHORA y desde aquí sólo cuentan los pedidos con hora límite posterior. Sólo sube: `GREATEST` ignora
    // el NULL de una fila sin corte propio. La versión (`version`) la sube la base, como en cualquier UPDATE.
    const filas = await prisma.$executeRaw`
      UPDATE "OnlineOrderingSettings"
      SET "pausedUntil" = NULL,
          "autoPauseResumedAt" = GREATEST("autoPauseResumedAt", ${utcTs(now)}),
          "updatedAt" = ${utcTs(now)}
      WHERE "venueId" = ${venueId}`
    if (filas === 0) throw noConfigurada()
  }
  const current = await prisma.onlineOrderingSettings.findUnique({ where: { venueId }, select: { manualPause: true } })
  void logAction({
    staffId: actorStaffId,
    venueId,
    action: minutes === null ? 'ONLINE_ORDERING_RESUMED' : 'ONLINE_ORDERING_PAUSED',
    entity: 'OnlineOrderingSettings',
    entityId: venueId,
    data: { minutes, pausedUntil: pausedUntil ? pausedUntil.toISOString() : null },
  })
  emitStoreChanged(venueId)
  return { pausedUntil: pausedUntil ? pausedUntil.toISOString() : null, manualPause: current?.manualPause ?? false }
}
