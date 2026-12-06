// src/services/customer-display/posPollFingerprints.ts
import { Prisma, TerminalStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { fingerprintOf } from './canonicalHash'
import { getEffectiveDesign, peekEffectiveFingerprint } from './customerDisplayDesign.service'
import {
  POLL_BUDGET_MS,
  PollWorkSaturated,
  SingleFlightCache,
  dentroDelPlazo,
  esperarTodas,
  pollWorkLimiter,
  type PollWorkLimiter,
} from './pollWork'
import { NO_PROMOTIONS_FINGERPRINT, peekCarouselFingerprint, readCarouselCached } from './promotionCarousel.service'
import { planFingerprintPart, peekVenuePlanSnapshot, readVenuePlanSnapshot, type VenuePlanSnapshot } from './venuePlanSnapshot'
import { readVenueSignatures, type VenueSignatures } from './venueSignatures'
import { NOMBRE_DE_LA_PRINCIPAL, NOMBRE_DE_NINGUNA, cajaParaLaApp, type Caja } from '../shared/cajaDelAparato'
import { cajasDeLaSucursal, peekCajasDeLaSucursal, type CajasDeLaSucursal } from '../shared/cajasAbiertasEnMemoria'

/**
 * Las tres huellas del sobre del poll (spec §5.7.2, §5.7.4). Cada una en su propio aislamiento: si una falla, tarda o
 * no cabe en el tope, se OMITE (desconocida) y las demás salen. La entrega de la solicitud de inversión nunca espera.
 */

/**
 * Lo del APARATO que entra a la huella `settings` (DD3): lo que `/settings` le entrega de sí mismo. `config` y
 * `configOverrides` los pide el spec; lo demás es el bloque `deviceTerminal` del cuerpo. `Terminal.updatedAt` NO
 * sirve: los latidos lo mueven.
 */
export const SETTINGS_DEVICE_SELECT = {
  config: true,
  configOverrides: true,
  type: true,
  defaultWorkspace: true,
  fulfillmentAreaId: true,
  canIssueAreaTickets: true,
  canCheckoutAreaTickets: true,
  canDeliverAreaTickets: true,
  customerDisplayInverted: true,
} satisfies Prisma.TerminalSelect
export type SettingsDeviceRow = Prisma.TerminalGetPayload<{ select: typeof SETTINGS_DEVICE_SELECT }>

/**
 * Bloqueo de pantalla con PIN (30-nov): el ajuste del APARATO EXACTO. Va aparte de `SETTINGS_DEVICE_SELECT` a propósito: esas
 * columnas entran a la huella de toda fuente; éstas sólo con el candado prendido (`bloqueoDeLaHuella`), para que apagado la huella
 * sea idéntica a la de antes y ningún aparato refresque de más por el despliegue.
 */
export const SCREEN_LOCK_SELECT = { screenLockEnabled: true, screenLockMinutes: true } satisfies Prisma.TerminalSelect

/**
 * Varias cajas (hz:de3ca3e4:D1, Task 9): la ficha de caja del aparato y su versión guardada. Aparte de `SETTINGS_DEVICE_SELECT` por la
 * misma razón que el bloqueo: sólo entran a la huella si la app ya entiende las varias cajas (`cajaParaLaApp`).
 */
export const CAJA_DEL_APARATO_SELECT = { cashRegisterId: true, sinCaja: true, systemInfo: true } satisfies Prisma.TerminalSelect

/** La consulta que el poll ya hacía, ampliada (spec §5.7.4, 1): sigue siendo UNA consulta por poll. */
export const POLL_TERMINAL_SELECT = {
  id: true,
  status: true, // decide si el aparato es su propia fuente de ajustes (Codex r1 #9)
  customerDisplayRequest: true,
  customerDisplayRequestExpiresAt: true,
  customerDisplayDesignVersion: true,
  customerDisplayInstallationId: true,
  ...SETTINGS_DEVICE_SELECT,
  ...SCREEN_LOCK_SELECT,
  ...CAJA_DEL_APARATO_SELECT,
} satisfies Prisma.TerminalSelect
export type PollTerminal = Prisma.TerminalGetPayload<{ select: typeof POLL_TERMINAL_SELECT }>

const COLUMNAS_DEL_APARATO = Object.keys(SETTINGS_DEVICE_SELECT) as Array<keyof SettingsDeviceRow>

/**
 * 🔴 LA regla de `/settings` para elegir de dónde salen los ajustes (`tpvSettings.mobile.controller.ts:126-129`), UNA vez:
 * la terminal del propio aparato si está en uno de estos estados; si no, la primera `ACTIVE` del negocio en este orden. El
 * cuerpo de `/settings` usa estas MISMAS constantes (Task 10, R11).
 */
export const ESTADOS_DE_FUENTE_PROPIA: readonly TerminalStatus[] = [TerminalStatus.ACTIVE, TerminalStatus.INACTIVE]
export const ORDEN_DEL_RESPALDO: Prisma.TerminalOrderByWithRelationInput[] = [{ name: 'asc' }, { id: 'asc' }]

export type FuenteDeAjustes =
  | { propia: true; id: string; aparato: SettingsDeviceRow }
  | { propia: false; respaldo: { id: string; config: Prisma.JsonValue; configOverrides: Prisma.JsonValue } | null }

/**
 * Sin consultar nada en el caso normal (la fila del binding ya trae `status`); UNA consulta sólo si el aparato no es su
 * fuente. Con `limiter` (el poll, F1 de la Task 13) esa consulta ocupa SU lugar del tope y, sin lugar, no corre
 * (`PollWorkSaturated`); `/settings` la hace sin tope.
 */
export async function leerFuenteDeAjustes(
  venueId: string,
  aparato: { id: string; status: TerminalStatus } & SettingsDeviceRow,
  o: { limiter?: PollWorkLimiter } = {},
): Promise<FuenteDeAjustes> {
  if (ESTADOS_DE_FUENTE_PROPIA.includes(aparato.status)) {
    // Sólo las columnas de los ajustes: ni el `status` (lo mueve la vigilancia de latidos) ni la solicitud ni la instalación.
    const propio = Object.fromEntries(COLUMNAS_DEL_APARATO.map(c => [c, aparato[c]])) as SettingsDeviceRow
    return { propia: true, id: aparato.id, aparato: propio }
  }
  const leer = () =>
    prisma.terminal.findFirst({
      where: { venueId, status: TerminalStatus.ACTIVE },
      orderBy: ORDEN_DEL_RESPALDO,
      select: { id: true, config: true, configOverrides: true },
    })
  const respaldo = o.limiter ? o.limiter.intentar(leer) : leer()
  if (respaldo === null) throw new PollWorkSaturated()
  return { propia: false, respaldo: await respaldo }
}

/** La versión del PIN de la persona de la sesión, como la ve el POS. */
export interface PinDeSesion {
  /** «<id de StaffVenue>:<pinVersion>»; null si la persona no tiene fila en esta sucursal (p. ej. la dueña de la organización). */
  sessionPinVersion: string | null
  sessionHasPin: boolean
}

/**
 * Bloqueo de pantalla: la versión del PIN de quien tiene la sesión en esta sucursal. Una consulta por llave única. Con `limiter`
 * (el poll) ocupa SU lugar del tope y, sin lugar, no corre (`PollWorkSaturated`); `/settings` la hace sin tope.
 */
export async function leerPinDeSesion(
  venueId: string,
  staffId: string | null | undefined,
  o: { limiter?: PollWorkLimiter } = {},
): Promise<PinDeSesion> {
  if (!staffId) return { sessionPinVersion: null, sessionHasPin: false }
  const leer = () =>
    prisma.staffVenue.findUnique({
      where: { staffId_venueId: { staffId, venueId } },
      select: { id: true, pinVersion: true, pin: true },
    })
  const lectura = o.limiter ? o.limiter.intentar(leer) : leer()
  if (lectura === null) throw new PollWorkSaturated()
  const fila = await lectura
  return fila
    ? { sessionPinVersion: `${fila.id}:${fila.pinVersion}`, sessionHasPin: !!fila.pin }
    : { sessionPinVersion: null, sessionHasPin: false }
}

/** Lo que el candado aporta a la huella: nada si está apagado (la huella de siempre); prendido, minutos y PIN de la sesión. */
export function bloqueoDeLaHuella(
  aparato: { screenLockEnabled: boolean; screenLockMinutes: number },
  pin: PinDeSesion | undefined,
): BloqueoDeLaHuella | undefined {
  if (!aparato.screenLockEnabled || !pin) return undefined
  return { minutes: aparato.screenLockMinutes, sessionPinVersion: pin.sessionPinVersion, sessionHasPin: pin.sessionHasPin }
}
export interface BloqueoDeLaHuella {
  minutes: number
  sessionPinVersion: string | null
  sessionHasPin: boolean
}

/**
 * LA huella de ajustes: el poll y `/settings` la calculan con esta misma función y la misma fuente (Task 10). Cubre la
 * fuente EFECTIVA con su identidad (Codex r1 #9): cuando el aparato no es su propia fuente, la del respaldo. Con el bloqueo de
 * pantalla prendido, también su ajuste y la versión del PIN de la sesión (`bloqueo`); sin `bloqueo`, la de siempre.
 */
export function settingsFingerprint(i: {
  fuente: FuenteDeAjustes
  venue: VenueSignatures
  plan: VenuePlanSnapshot
  bloqueo?: BloqueoDeLaHuella
  /** La caja de la ficha, sólo si la app entiende las varias cajas (`cajaParaLaApp`); sin ella, la huella de siempre. */
  caja?: Caja
}): string {
  const f = i.fuente
  let fuente: Record<string, unknown>
  if (f.propia) {
    const aparato = f.aparato
    fuente = { propia: true, id: f.id, ...Object.fromEntries(COLUMNAS_DEL_APARATO.map(c => [c, aparato[c] ?? null])) }
  } else {
    const r = f.respaldo
    fuente = { propia: false, respaldo: r ? { id: r.id, config: r.config ?? null, configOverrides: r.configOverrides ?? null } : null }
  }
  return fingerprintOf({
    fuente,
    venue: i.venue,
    plan: planFingerprintPart(i.plan),
    ...(i.bloqueo ? { bloqueo: i.bloqueo } : {}),
    ...(i.caja ? { caja: i.caja } : {}),
  })
}

/**
 * ¿El servidor sabe qué entiende ESTE aparato en ESTE negocio? Si no —app vieja, primera vez, o recién mudada (el
 * traslado de F0-A borra versión e instalación a propósito)—, el poll pide un reporte YA, sin esperar las 24 h.
 */
export function capabilityReportRequested(t: {
  customerDisplayDesignVersion: number | null
  customerDisplayInstallationId: string | null
}): boolean {
  return t.customerDisplayDesignVersion == null || t.customerDisplayInstallationId == null
}

export interface PollFingerprints {
  customerDisplay?: string
  settings?: string
  promotions?: string
  /** Varias cajas: cambia al abrir o cerrar la caja de ESTE aparato (o al renombrarla), no la de otra. Sólo apps nuevas. */
  cajaDelAparato?: string
}

/** `cajaDelAparato` del sondeo: la caja del aparato y su gaveta abierta, si la hay. */
export interface CajaDelSondeo {
  id: string | null
  nombre: string
  ninguna: boolean
  abierta: { sesionId: string; abiertaPor: string; abiertaA: string } | null
}

/** Arma lo que el sondeo cuenta de la caja. Lanza si la caja de la ficha no aparece en la sucursal: la huella se omite. */
export function cajaDelSondeo(caja: Caja, cajas: CajasDeLaSucursal | null): CajaDelSondeo {
  if (caja.tipo === 'NINGUNA') return { id: null, nombre: NOMBRE_DE_NINGUNA, ninguna: true, abierta: null }
  if (!cajas) throw new Error('Faltan las cajas de la sucursal')
  const llave = caja.tipo === 'EXTRA' ? caja.id : 'PRINCIPAL'
  const nombre = caja.tipo === 'EXTRA' ? cajas.nombres.get(caja.id) : NOMBRE_DE_LA_PRINCIPAL
  if (nombre === undefined) throw new Error('La caja del aparato no es de esta sucursal')
  const s = cajas.abiertas.get(llave)
  return {
    id: caja.tipo === 'EXTRA' ? caja.id : null,
    nombre,
    ninguna: false,
    abierta: s ? { sesionId: s.sesionId, abiertaPor: s.abiertaPor, abiertaA: s.abiertaA.toISOString() } : null,
  }
}

export interface PollDeps {
  limiter: PollWorkLimiter
  plazoMs: number
  esperar?: (ms: number) => Promise<void>
  peekFicha: (venueId: string, terminalId: string) => string | undefined
  calcularFicha: (venueId: string, terminalId: string, limiter: PollWorkLimiter) => Promise<string>
  peekPlan: (venueId: string) => VenuePlanSnapshot | undefined
  leerPlan: (venueId: string, limiter: PollWorkLimiter) => Promise<VenuePlanSnapshot>
  leerFuente: (venueId: string, terminal: PollTerminal, limiter: PollWorkLimiter) => Promise<FuenteDeAjustes>
  leerFirmas: (venueId: string) => Promise<VenueSignatures | null>
  peekCarrusel: (venueId: string) => string | undefined
  leerCarrusel: (venueId: string, limiter: PollWorkLimiter) => Promise<string>
  leerPinDeSesion: (venueId: string, staffId: string | null | undefined, limiter: PollWorkLimiter) => Promise<PinDeSesion>
  /** Varias cajas: opcionales (sin ellas, las reales) para no tocar a quien ya arma sus dependencias. */
  peekCajas?: (venueId: string) => CajasDeLaSucursal | undefined
  leerCajas?: (venueId: string, limiter: PollWorkLimiter) => Promise<CajasDeLaSucursal>
}

/** Exportadas para las integraciones: `{ ...POLL_DEPS_REALES, plazoMs: 30_000 }` evita que la carga de la máquina omita una huella. */
export const POLL_DEPS_REALES: PollDeps = {
  limiter: pollWorkLimiter,
  plazoMs: POLL_BUDGET_MS,
  peekFicha: peekEffectiveFingerprint,
  calcularFicha: (venueId, terminalId, limiter) =>
    getEffectiveDesign(venueId, terminalId, { cache: true, limiter }).then(r => r.ficha.fingerprint),
  peekPlan: peekVenuePlanSnapshot,
  leerPlan: (venueId, limiter) => readVenuePlanSnapshot(venueId, { limiter }),
  leerFuente: (venueId, terminal, limiter) => leerFuenteDeAjustes(venueId, terminal, { limiter }),
  leerFirmas: readVenueSignatures,
  peekCarrusel: peekCarouselFingerprint,
  leerCarrusel: (venueId, limiter) => readCarouselCached(venueId, { limiter }).then(r => r.fingerprint),
  leerPinDeSesion: (venueId, staffId, limiter) => leerPinDeSesion(venueId, staffId, { limiter }),
  peekCajas: peekCajasDeLaSucursal,
  leerCajas: (venueId, limiter) => cajasDeLaSucursal(venueId, { limiter }),
}

type Fuente = keyof PollFingerprints

/**
 * 🔴 F1 (Task 13): las firmas del venue, UNA lectura en vuelo por venue con UN lugar del tope (`get` con `limiter`): 50
 * polls a la vez de un negocio son 1 lectura, no 8 lugares ocupados con la misma consulta mientras la ficha y el plan
 * esperan. `ttlMs: 0`: sólo se une a lo que sigue EN VUELO, nunca guarda un resultado (una escritura posterior sale en el
 * siguiente poll — el mismo argumento de la ventana de `refresh`). `maxEntradas: 1` porque lo guardado nunca se entrega.
 */
const firmasEnVuelo = new SingleFlightCache<VenueSignatures | null>({ ttlMs: 0, maxEntradas: 1 })

/** Una prueba que truena antes de soltar su lectura no deja a la siguiente unida a un vuelo que nunca termina. */
export function resetPollSignaturesForTests(): void {
  firmasEnVuelo.clearForTests()
}

/** Un `throw` síncrono de una dependencia se vuelve rechazo: así cae en `alFallar` como cualquier otro error. */
function llamar<T>(trabajo: () => Promise<T>): Promise<T> {
  try {
    return trabajo()
  } catch (error) {
    return Promise.reject(error)
  }
}

/**
 * `salidaDeLaCaja` (varias cajas): si la app las entiende y la huella `cajaDelAparato` llegó, aquí queda lo que la produjo, para que el
 * controlador lo entregue junto. Una app vieja nunca la recibe.
 */
export async function collectPollFingerprints(
  input: {
    venueId: string
    terminal: PollTerminal
    hasRequest: boolean
    staffId?: string | null
    salidaDeLaCaja?: { valor?: CajaDelSondeo }
  },
  deps: PollDeps = POLL_DEPS_REALES,
): Promise<PollFingerprints> {
  const { venueId, terminal, hasRequest, staffId } = input
  const caja = cajaParaLaApp(terminal)
  const version = terminal.customerDisplayDesignVersion
  // Decisión 1: sin versión reportada nadie leería la ficha ni las promociones. La de AJUSTES sí sale (bloqueo de pantalla,
  // 30-nov): una PC de WINDOWS de un solo monitor no reporta versión y tiene que enterarse de que le prendieron el candado.
  const conDiseno = version != null
  const conPromos = conDiseno && version >= 2

  // 1. Lo que ya está en caché: sin esperar nada.
  const huellas: PollFingerprints = {}
  const fichaGuardada = conDiseno ? deps.peekFicha(venueId, terminal.id) : undefined
  if (fichaGuardada) huellas.customerDisplay = fichaGuardada
  const planGuardado = deps.peekPlan(venueId)
  if (conPromos && planGuardado) {
    if (!planGuardado.grants.PROMOTIONS) huellas.promotions = NO_PROMOTIONS_FINGERPRINT
    else {
      const promos = deps.peekCarrusel(venueId)
      if (promos) huellas.promotions = promos
    }
  }

  // Varias cajas: con la caja sabida (o «Ninguna», que no lee nada) sale ya; si no, se lee con su lugar del tope.
  let valorDeLaCaja: CajaDelSondeo | undefined
  const tareaDeLaCaja = (cajas: CajasDeLaSucursal | null): string => {
    valorDeLaCaja = cajaDelSondeo(caja as Caja, cajas)
    return fingerprintOf(valorDeLaCaja)
  }
  let cajasPorLeer = false
  if (caja) {
    const guardadas = caja.tipo === 'NINGUNA' ? null : (deps.peekCajas ?? peekCajasDeLaSucursal)(venueId)
    if (caja.tipo === 'NINGUNA' || guardadas) {
      try {
        huellas.cajaDelAparato = tareaDeLaCaja(guardadas ?? null)
      } catch {
        // la caja de la ficha no es de esta sucursal: la huella se omite
      }
    } else cajasPorLeer = true
  }

  // 2. Lo que falta, arrancado a la vez. Cada lectura aplica el tope por dentro y sólo si de verdad consulta: la ficha y
  //    el carrusel con su plan, y las tres de `settings` (abajo). Nunca un lugar dentro de otro (Codex r1 #2).
  const tareas: Partial<Record<Fuente, Promise<string>>> = {}
  if (conDiseno && !huellas.customerDisplay) tareas.customerDisplay = llamar(() => deps.calcularFicha(venueId, terminal.id, deps.limiter))
  if (conPromos && !huellas.promotions) {
    tareas.promotions = llamar(async () => {
      const plan = await deps.leerPlan(venueId, deps.limiter)
      return plan.grants.PROMOTIONS ? deps.leerCarrusel(venueId, deps.limiter) : NO_PROMOTIONS_FINGERPRINT
    })
  }
  if (cajasPorLeer) {
    const leerCajas = deps.leerCajas ?? ((v: string, limiter: PollWorkLimiter) => cajasDeLaSucursal(v, { limiter }))
    tareas.cajaDelAparato = llamar(() => leerCajas(venueId, deps.limiter)).then(tareaDeLaCaja)
  }
  if (!hasRequest) {
    // `settings` lee tres cosas, cada una con SU lugar y sólo si consulta (F1): la fuente (casi nunca consulta: la fila del
    // binding ya la trae), las firmas (UNA lectura en vuelo por venue, `firmasEnVuelo`) y el plan (su caché). Sin lugar,
    // lo saturado no arranca y la huella se omite. `esperarTodas`: no se asienta con una lectura viva aunque otra falle.
    const fuente = llamar(() => deps.leerFuente(venueId, terminal, deps.limiter))
    const firmas = firmasEnVuelo.get(venueId, () => deps.leerFirmas(venueId), { limiter: deps.limiter })
    const plan = llamar(() => deps.leerPlan(venueId, deps.limiter))
    // Bloqueo de pantalla: el PIN de la sesión se lee SÓLO con el candado prendido (apagado no entra a la huella).
    const pin = terminal.screenLockEnabled ? llamar(() => deps.leerPinDeSesion(venueId, staffId, deps.limiter)) : Promise.resolve(undefined)
    tareas.settings = esperarTodas([fuente, firmas, plan, pin]).then(([fuenteLeida, firmasLeidas, planLeido, pinLeido]) => {
      if (!firmasLeidas) throw new Error('El negocio ya no existe')
      return settingsFingerprint({
        fuente: fuenteLeida,
        venue: firmasLeidas,
        plan: planLeido,
        bloqueo: bloqueoDeLaHuella(terminal, pinLeido),
        caja,
      })
    })
  }

  const alFallar = (fuente: Fuente, error: unknown) => {
    if (error instanceof PollWorkSaturated) return // el tope haciendo su trabajo, no un error
    logger.warn('[pantalla-del-cliente] una huella del poll no se pudo calcular; se omite', {
      fuente,
      venueId,
      error: error instanceof Error ? error.message : String(error),
    })
  }

  if (hasRequest) {
    // 🔴 Con solicitud de inversión no se espera NADA (spec §5.7.4): lo que arrancó termina para llenar su caché.
    // `alFallar` sólo reporta: si truena (M8), se descarta como en `dentroDelPlazo` — un rechazo sin manejar apaga el servidor.
    for (const [fuente, promesa] of Object.entries(tareas) as Array<[Fuente, Promise<string>]>) {
      promesa.catch(e => {
        try {
          alFallar(fuente, e)
        } catch {
          // descartado a propósito (ver arriba)
        }
      })
    }
    if (huellas.cajaDelAparato && input.salidaDeLaCaja) input.salidaDeLaCaja.valor = valorDeLaCaja
    return huellas
  }

  const llegaron = await dentroDelPlazo(tareas, deps.plazoMs, { esperar: deps.esperar, alFallar })
  const todas = { ...huellas, ...llegaron }
  if (todas.cajaDelAparato && input.salidaDeLaCaja) input.salidaDeLaCaja.valor = valorDeLaCaja
  return todas
}
