import { getAcceptingStatus, proximaHoraLimite, storeView } from './presence.service'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { cardMerchantStatus, cardOnlineAvailable } from './card/merchant'
import { getSettings, getSettingsWithSaved, storeRequirements, type CardAlertBeats } from './settings.service'
import { NO_ONE_VENUE_TYPES } from './constants'
import { estadoDeCajas, hayCajaCapazDePagados, hayCajaCapazDeSalidas } from './alLlegar/cajaSignal.service'
import { tarjetaAlLlegar } from './alLlegar/tarjetaAlLlegar'

/** D661 (D2): los latidos de la caja que avisa, cuando quien llama no los trae (el PUT). Una lectura chica de dos columnas. */
async function readCardAlertBeats(venueId: string): Promise<CardAlertBeats> {
  const row = await prisma.onlineOrderingSettings.findUnique({
    where: { venueId },
    select: { lastCardAlertPollAt: true, cardAlertFastPollAt: true },
  })
  return { lastCardAlertPollAt: row?.lastCardAlertPollAt ?? null, cardAlertFastPollAt: row?.cardAlertFastPollAt ?? null }
}

/**
 * Shake al salir (hz:a5bfc2b4:D1): ¿el negocio tiene clases? Basta una activa y sin borrar. Sin clases no hay salida para la que pedir, y avisar
 * que falta la caja sobra. Si la lectura falla, la vista sigue y es `true`: como si las tuviera.
 */
async function tieneClases(venueId: string): Promise<boolean> {
  try {
    const where = { venueId, type: 'CLASS' as const, active: true, deletedAt: null }
    return !!(await prisma.product.findFirst({ where, select: { id: true } }))
  } catch (error) {
    logger.warn('[OnlineOrdering] no se pudo leer si el negocio tiene clases; la vista de ajustes sigue', {
      venueId,
      error: error instanceof Error ? error.message : String(error),
    })
    return true
  }
}

/**
 * La vista de ajustes de la tienda en línea: ajustes + estado de la tienda (el mismo cálculo que `/info`) + qué falta para
 * encenderla (R18). Es UN solo armado para `GET` y `PUT /settings` del panel y para el MCP: el panel mete la respuesta del PUT en la
 * caché del GET, así que las dos tienen que verse igual (ronda final, C1).
 *
 * `preloaded`: los ajustes que quien llama ya tiene (lo que acaba de escribir el PUT, o lo que ya leyó el MCP), para no leerlos
 * dos veces y para que el estado salga de ESOS ajustes.
 */
export async function settingsView(
  venueId: string,
  preloaded?: Awaited<ReturnType<typeof getSettings>>,
  opts: { pestanaVieja?: boolean } = {},
) {
  // D662 (Codex p2-r7 #2, p2-r8 #4, p2v4-r1 #11): la hora en que se leyó el estado de la tienda viaja con él y se toma ANTES de leer nada:
  // toda respuesta con hora posterior a un cambio guardado ya lo trae (su lectura fue después). El panel se queda con la más nueva.
  const leidoEn = new Date()
  // R66: con `preloaded` (lo que acaba de escribir el PUT) siempre hay fila; si no, la misma lectura dice si existe.
  const read = preloaded ? null : await getSettingsWithSaved(venueId)
  const settings = preloaded ?? read!.settings
  const saved = preloaded ? true : read!.saved
  const clases = tieneClases(venueId) // junto con las demás lecturas
  const [state, requirements, merchantStatus, venue, siguiente, beats, offeredAtRead, cajas, dePagados, deSalidas] = await Promise.all([
    getAcceptingStatus(venueId, leidoEn, settings),
    storeRequirements(venueId),
    cardMerchantStatus(prisma, venueId),
    prisma.venue.findUnique({ where: { id: venueId }, select: { type: true, timezone: true } }),
    proximaHoraLimite(venueId, leidoEn).catch(() => null),
    read?.cardAlerts ?? readCardAlertBeats(venueId),
    // D661 (D2): la MISMA regla de `/info` y del borrador (una sola definición), sólo en «Nadie».
    settings.requiresAcceptance === false ? cardOnlineAvailable(settings, prisma, venueId) : Promise.resolve(false),
    // Pedir sin caja prendida (§3.9): ¿se puede prender? y qué cajas siguen con la app vieja (sólo aviso; nunca bloquean).
    // Codex M5: si la lectura de las cajas falla, la vista de ajustes no se cae (sin bloqueo ni aviso; prender lo vuelve a medir).
    estadoDeCajas(venueId, leidoEn, prisma, { conViejas: true }).catch(error => {
      logger.warn('[OnlineOrdering] no se pudo leer el estado de las cajas para «al llegar»; la vista de ajustes sigue sin él', {
        venueId,
        error: error instanceof Error ? error.message : String(error),
      })
      return { hayCapaz: true, viejas: [], hayMasViejas: false }
    }),
    // hz:be9ff982:D1: ¿hay una caja capaz de pagados vigente? (la lee también la regla de prender la casilla, con la tx del guardado). Si la
    // lectura falla, la vista de ajustes no se cae: `false` («aún no hay»); prender la casilla lo vuelve a medir.
    hayCajaCapazDePagados(venueId, leidoEn, prisma).catch(error => {
      logger.warn(
        '[OnlineOrdering] no se pudo leer la caja capaz de pagados para «tarjeta con la caja apagada»; la vista de ajustes sigue sin ella',
        {
          venueId,
          error: error instanceof Error ? error.message : String(error),
        },
      )
      return false
    }),
    // Shake al salir (hz:a5bfc2b4:D1): ¿alguna caja muestra lo pagado que espera su hora? La misma regla de la oferta. Aquí sólo sirve para
    // avisar que las clientas todavía no lo ven: si la lectura falla, `true`, porque un aviso falso confunde más que ninguno.
    hayCajaCapazDeSalidas(venueId, leidoEn, prisma).catch(error => {
      logger.warn('[OnlineOrdering] no se pudo leer si una caja muestra los pedidos para la salida de una clase; la vista sigue', {
        venueId,
        error: error instanceof Error ? error.message : String(error),
      })
      return true
    }),
  ])
  // D662 v5 (Codex p2v4-r5 #2): UNA sola foto por respuesta. Si el estado se armó con ajustes releídos (la lectura esperó y alguien
  // apagó, pausó o reanudó mientras tanto), el interruptor, la pausa temporal, la tarjeta y la versión salen de ESOS mismos ajustes.
  const usados = (state.ajustesUsados as typeof settings | undefined) ?? settings
  // D661 + D662 v5 (una sola foto): la tarjeta de «Nadie» sale de los MISMOS ajustes que el estado. La relectura de la pausa sola sólo
  // pasa en «Mi equipo»; si mientras esperaba el negocio cambió de modo o su tarjeta de «Nadie», se vuelve a medir con esos ajustes.
  const offeredNow =
    usados.requiresAcceptance === settings.requiresAcceptance && usados.cardOnlineNadie === settings.cardOnlineNadie
      ? offeredAtRead
      : usados.requiresAcceptance === false
        ? await cardOnlineAvailable(usados, prisma, venueId)
        : false
  // hz:be9ff982:D1 (Ruling 1): ¿la tienda ofrece la tarjeta con la caja apagada AHORA? La MISMA regla que `/info` y el borrador, con el estado y los
  // ajustes de esta foto. Si falla, la vista de ajustes no se cae: `false` («no se ofrece ahora») y un aviso en el log.
  // La tarjeta de ahora ya medida con esa misma foto (`offeredNow`) se le pasa: no se lee otra vez ni puede discrepar. El teléfono no se pasa
  // (aquí sólo hay si falta, no su valor): la regla lo lee.
  const ofrecidaAlLlegar = await tarjetaAlLlegar(state, venueId, venue?.timezone || 'America/Mexico_City', leidoEn, prisma, {
    cardOnlineAhora: offeredNow,
  }).then(
    r => r.permitido,
    error => {
      logger.warn(
        '[OnlineOrdering] no se pudo medir si se ofrece la tarjeta con la caja apagada; la vista de ajustes sigue con offeredNow en false',
        {
          venueId,
          error: error instanceof Error ? error.message : String(error),
        },
      )
      return false
    },
  )
  // D662 parte 2: `autoPauseResumedAt` es interno de la pausa sola; lo que el panel ve es `store.autoPausedAt`.
  // `cardAlLlegar` (el booleano guardado) se queda en `...config` como `cardOnlineNadie`; lo de la caja (`cajaCapaz`) sale aparte en `cardLlegada`.
  const { lastInboxPollAt, lastToPayPollAt, autoPauseResumedAt: _reanudada, updatedAt: _guardadoEn, version, ...config } = usados
  return {
    ...config,
    lastInboxPollAt: lastInboxPollAt ? lastInboxPollAt.toISOString() : null,
    lastToPayPollAt: lastToPayPollAt ? lastToPayPollAt.toISOString() : null,
    // R37: sólo una sugerencia para que el panel preseleccione; el servidor nunca elige «Nadie» solo.
    suggestedRequiresAcceptance: !(venue && NO_ONE_VENUE_TYPES.includes(venue.type)),
    // Campo nuevo y opcional: el panel preselecciona la sugerencia por giro sólo si el negocio nunca guardó.
    hasSavedSettings: saved,
    store: storeView(state, opts),
    /** Campo nuevo y opcional (D662): cuándo se leyó `store` (antes de leer nada). */
    storeReadAt: leidoEn.toISOString(),
    /**
     * Campo nuevo y opcional (D662 v4, Codex p2v4-r2 #5): la versión de los ajustes que se leyeron, un entero que la base sube en cada
     * guardado en el orden en que se confirman (Codex p2v5-r4 #5). El panel ordena sus lecturas por (esto, `storeReadAt`): la que leyó
     * una versión mayor gana aunque haya entrado antes.
     */
    // La versión de los ajustes que de verdad usó el estado (si los releyó tras esperar, la releída; Codex p2v4-r4 #5).
    storeVersion: state.versionDeAjustes ?? version ?? null,
    /** Campo nuevo y opcional (D662 v4): la hora límite más cercana de un pedido por aceptar; el panel vuelve a leer justo después. */
    storeNextDeadlineAt: siguiente ? siguiente.toISOString() : null,
    requirements,
    // Fase 2: el switch y el estado de la cuenta Stripe (el panel explica por qué no se puede prender).
    card: { enabled: !!usados.acceptsCardOnline, merchantStatus },
    // D661 (D2, nuevo y opcional): ¿la tarjeta de «No, entran solos» se ofrece AHORA? Sólo si una caja capaz recibió una respuesta
    // rápida en los últimos 90 s (Ruling 7); prendida y sin esa caja, la tienda no la ofrece.
    cardNadie: {
      enabled: usados.cardOnlineNadie === true,
      lastAlertAt: beats.lastCardAlertPollAt?.toISOString() ?? null,
      fastAlertAt: beats.cardAlertFastPollAt?.toISOString() ?? null,
      offeredNow,
    },
    /**
     * Campo nuevo y opcional (hz:be9ff982:D1): la tarjeta con la caja apagada, como `cardNadie` para `cardOnlineNadie`. `enabled` es la casilla
     * guardada (la misma de `cardAlLlegar`; apagar «al llegar» la deja en true y sólo deja de ofrecerse) y `cajaCapaz` dice si hay una caja
     * capaz de pagados vigente (`hayCajaCapazDePagados`: la señal por aparato y persona; prender la casilla exige que la haya).
     * `offeredNow` dice si la tienda la ofrece en este momento (`tarjetaAlLlegar(...).permitido`), como `cardNadie.offeredNow`.
     */
    cardLlegada: {
      enabled: usados.cardAlLlegar === true,
      cajaCapaz: dePagados,
      offeredNow: ofrecidaAlLlegar,
    },
    /**
     * Campo nuevo y opcional (hz:a5bfc2b4:D1): si alguna caja muestra lo ya pagado que espera la salida de una clase (en 7 días). Sin una, la
     * tienda no ofrece pedir para la salida, aunque `bebidasPorSalida` ya tenga su número. `hayClases`: si el negocio tiene alguna clase.
     */
    salidas: { cajaCapaz: deSalidas, hayClases: await clases },
    /** Campo nuevo y opcional (§3.9): por qué no se puede PRENDER «al llegar» (sin caja capaz en 7 días), o `null`. */
    alLlegarBloqueo: cajas.hayCapaz ? null : ('NO_AL_LLEGAR_DEVICE' as const),
    /** Campo nuevo y opcional (§3.9, F11): las cajas que cobran folios con la app vieja y cómo se actualiza cada una. */
    alLlegarCajasViejas: cajas.viejas,
    /** Campo nuevo y opcional (Codex C6): la lista trae a lo más 100 aparatos; `true` si quedaron más fuera. */
    alLlegarCajasViejasHayMas: cajas.hayMasViejas === true,
  }
}
